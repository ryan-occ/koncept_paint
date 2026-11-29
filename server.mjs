import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import pg from 'pg';
import { createLibraryStore, validateLibraryBatch } from './library-store.mjs';
import { createSyncStore, validateCalibrationDoc, validateMixSet } from './sync-store.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
// PAINT_DIST_DIR lets tests serve a throwaway build.
const DIST = resolve(ROOT, process.env.PAINT_DIST_DIR ?? 'dist');
const COOKIE_NAME = 'paint_session';
const SESSION_SECONDS = 8 * 60 * 60;
const IDLE_TIMEOUT_MS = Number(process.env.AUTH_IDLE_TIMEOUT_MS ?? 30 * 60 * 1000);
const RATE_WINDOW_MS = Number(process.env.AUTH_RATE_WINDOW_MS ?? 15 * 60 * 1000);
const ADDRESS_LIMIT = 8;
const GLOBAL_LIMIT = 80;
const RATE_LIMIT_LOCK_ID = 1_209_941_643;
const { Pool } = pg;
const databasePool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, max: 4 })
  : null;
const libraryStore = createLibraryStore(databasePool);
const syncStore = createSyncStore(databasePool);
const LIBRARY_BODY_LIMIT = 512 * 1024;
const SYNC_BODY_LIMIT = 2 * 1024 * 1024;
/** Files anyone may fetch before entering the passcode: the logo and what installs the app. */
const PUBLIC_FILES = new Set(['/koncept-mark.png', '/favicon.png', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest', '/sw.js']);
/**
 * The app's own pages: scripts and styles only from this server. Inline style attributes are
 * used for colour swatches; images may be data or blob URLs (snapshots, photos, car textures).
 */
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
const LIBRARY_KEY_MIN_LENGTH = 32;

if (!Number.isSafeInteger(RATE_WINDOW_MS) || RATE_WINDOW_MS < 1000) {
  throw new Error('AUTH_RATE_WINDOW_MS must be an integer of at least 1000 milliseconds.');
}
if (!Number.isSafeInteger(IDLE_TIMEOUT_MS) || IDLE_TIMEOUT_MS < 1000 ||
    IDLE_TIMEOUT_MS > SESSION_SECONDS * 1000) {
  throw new Error('AUTH_IDLE_TIMEOUT_MS must be an integer between 1000 milliseconds and eight hours.');
}
const IDLE_TIMEOUT_TEXT = IDLE_TIMEOUT_MS < 60_000
  ? `${Math.ceil(IDLE_TIMEOUT_MS / 1000)} seconds`
  : IDLE_TIMEOUT_MS % 60_000 === 0
    ? `${IDLE_TIMEOUT_MS / 60_000} minutes`
    : `${(IDLE_TIMEOUT_MS / 60_000).toFixed(1)} minutes`;

const configured = () =>
  /^\d{6}$/.test(process.env.PASSCODE ?? '') && Boolean(process.env.SESSION_SECRET);

const sign = (expiresAt, idleExpiresAt) =>
  createHmac('sha256', process.env.SESSION_SECRET)
    .update(`${expiresAt}:${idleExpiresAt}:${process.env.PASSCODE}`)
    .digest('base64url');

function sessionCookie(request) {
  return request.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`));
}

function readSession(request) {
  if (!configured()) return false;
  const cookie = sessionCookie(request);
  if (!cookie) return false;

  const token = cookie.slice(COOKIE_NAME.length + 1);
  const [expiryText, idleExpiryText, supplied, extra] = token.split('.');
  const expiresAt = Number(expiryText);
  const idleExpiresAt = Number(idleExpiryText);
  const now = Date.now();
  if (extra !== undefined || !Number.isSafeInteger(expiresAt) ||
      !Number.isSafeInteger(idleExpiresAt) || expiresAt <= now ||
      expiresAt > now + SESSION_SECONDS * 1000 + 60_000 ||
      idleExpiresAt <= now || idleExpiresAt > Math.min(expiresAt, now + IDLE_TIMEOUT_MS + 60_000)) {
    return false;
  }

  const expectedBuffer = Buffer.from(sign(expiresAt, idleExpiresAt), 'base64url');
  const suppliedBuffer = Buffer.from(supplied ?? '', 'base64url');
  if (suppliedBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(suppliedBuffer, expectedBuffer)) return false;
  return { expiresAt };
}

function hasSession(request) {
  return Boolean(readSession(request));
}

function clientKey(request) {
  const forwarded = request.headers['x-forwarded-for'];
  const addresses = typeof forwarded === 'string' ? forwarded.split(',').map((value) => value.trim()) : [];
  const address = addresses.at(-1) || request.socket.remoteAddress || 'unknown';
  return `address:${createHmac('sha256', process.env.SESSION_SECRET).update(address).digest('hex')}`;
}

async function finishLoginAttempt(key, succeeded) {
  if (!databasePool) throw new Error('Shared login protection is unavailable.');

  const client = await databasePool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [RATE_LIMIT_LOCK_ID]);

    const { rows: [{ now: databaseNow }] } = await client.query('SELECT clock_timestamp() AS now');
    const nowDate = new Date(databaseNow);
    const now = nowDate.getTime();
    await client.query('DELETE FROM paint_login_attempts WHERE reset_at <= $1', [nowDate]);
    const result = await client.query(
      'SELECT bucket_key, failure_count, reset_at FROM paint_login_attempts WHERE bucket_key = ANY($1::text[])',
      [[key, 'global']],
    );
    const buckets = new Map(result.rows.map((row) => [
      row.bucket_key,
      { count: row.failure_count, resetAt: new Date(row.reset_at).getTime() },
    ]));
    const address = buckets.get(key);
    const global = buckets.get('global');
    const blockedUntil = address?.count >= ADDRESS_LIMIT
      ? address.resetAt
      : global?.count >= GLOBAL_LIMIT ? global.resetAt : 0;

    if (blockedUntil) {
      await client.query('COMMIT');
      return { blockedUntil };
    }

    if (succeeded) {
      await client.query('DELETE FROM paint_login_attempts WHERE bucket_key = $1', [key]);
    } else {
      const resetAt = new Date(now + RATE_WINDOW_MS);
      for (const bucketKey of [key, 'global']) {
        await client.query(
          `INSERT INTO paint_login_attempts (bucket_key, failure_count, reset_at)
           VALUES ($1, 1, $2)
           ON CONFLICT (bucket_key) DO UPDATE SET
             failure_count = CASE
               WHEN paint_login_attempts.reset_at <= $3 THEN 1
               ELSE paint_login_attempts.failure_count + 1
             END,
             reset_at = CASE
               WHEN paint_login_attempts.reset_at <= $3 THEN $2
               ELSE paint_login_attempts.reset_at
             END`,
          [bucketKey, resetAt, nowDate],
        );
      }
    }

    await client.query('COMMIT');
    return { blockedUntil: 0 };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original database error.
    }
    throw error;
  } finally {
    client.release();
  }
}

function secureHeaders(response) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'same-origin');
  response.setHeader('Cache-Control', 'no-store');
}

const isSecure = (request) => process.env.NODE_ENV === 'production' ||
  request.headers['x-forwarded-proto']?.split(',')[0].trim() === 'https';

/** Over HTTPS, tell browsers to keep using HTTPS for this host for a year. */
function transportHeaders(request, response) {
  if (isSecure(request)) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

function sendJson(response, status, value, headers = {}) {
  secureHeaders(response);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
  response.end(JSON.stringify(value));
}

function clearSessionCookie(request, response) {
  const secure = process.env.NODE_ENV === 'production' ||
    request.headers['x-forwarded-proto']?.split(',')[0].trim() === 'https';
  response.setHeader('Set-Cookie',
    `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure ? '; Secure' : ''}`);
}

const LOGIN_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>Enter passcode · Koncept Paint Booth</title>
   <style>
     *{box-sizing:border-box}
     body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#f3f1ed;color:#292724;font:16px/1.5 system-ui,sans-serif}
     main{width:min(100%,390px);padding:28px;background:#fffefa;border:1px solid #d9d5cf;border-radius:14px;box-shadow:0 16px 42px #34271e12}
     .brand{display:block;width:112px;height:90px;object-fit:contain;background:#fff;border-radius:4px;margin:0 auto 18px}
     h1{margin:0 0 8px;font-size:25px;line-height:1.15;letter-spacing:-.02em}
     h1 span{color:#fd5507}
     p{margin:0 0 20px;color:#68635e}
    label{display:block;margin-bottom:7px;font-weight:600}
     input{width:100%;height:52px;padding:0 14px;border:1px solid #c9c2b9;border-radius:8px;background:#fffefa;color:#292724;font:600 24px/1 system-ui,sans-serif;letter-spacing:.35em;text-align:center}
     input:focus{outline:2px solid #fd5507;outline-offset:2px;border-color:#fd5507}
     button{width:100%;min-height:46px;margin-top:14px;border:0;border-radius:8px;background:#fd5507;color:#24150e;font:600 15px system-ui,sans-serif;cursor:pointer;transition:background-color .15s ease,transform .15s ease}
     button:hover{background:#e94900}
     button:focus-visible{outline:2px solid #292724;outline-offset:3px}
     button:active{transform:translateY(1px)}
    button:disabled{opacity:.6;cursor:wait}
     #message{min-height:24px;margin:12px 0 0;color:#a32020}
     .setup{padding:12px;border-left:3px solid #fd5507;border-radius:4px;background:#f4ece5;color:#51483f}
     @media(max-width:480px){main{padding:24px}.brand{width:100px;height:80px;margin-bottom:14px}}
  </style>
</head>
<body>
   <main>
     <img class="brand" src="/koncept-mark.png" alt="Koncept official mark">
     <h1><span>Koncept</span> Paint Booth</h1>
    ${configured()
      ? `<p>Enter the six-digit passcode to continue. Your session locks after ${IDLE_TIMEOUT_TEXT} without activity and expires after eight hours.</p>
         <form id="unlock">
           <label for="passcode">Passcode</label>
           <input id="passcode" name="passcode" type="password" inputmode="numeric" pattern="[0-9]{6}" minlength="6" maxlength="6" autocomplete="current-password" required autofocus>
           <button id="submit" type="submit">Enter app</button>
           <p id="message" role="status" aria-live="polite"></p>
         </form>`
      : `<p class="setup">Access is not configured. Add a six-digit <strong>PASSCODE</strong> and a <strong>SESSION_SECRET</strong> in Replit Secrets, then restart the app.</p>`}
  </main>
  ${configured() ? `<script>
    const form = document.querySelector('#unlock');
    const input = document.querySelector('#passcode');
    const button = document.querySelector('#submit');
    const message = document.querySelector('#message');
    input.addEventListener('input', () => { input.value = input.value.replace(/[^0-9]/g, '').slice(0, 6); });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      button.disabled = true;
      message.textContent = '';
      try {
        const response = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ passcode: input.value })
        });
        const result = await response.json();
        if (response.ok) {
          // Keep a share link's #mix=... fragment through the passcode page.
          location.replace('/' + location.hash);
          return;
        }
        message.textContent = result.error || 'Unable to enter the app.';
      } catch {
        message.textContent = 'Could not reach the app. Try again.';
      } finally {
        button.disabled = false;
      }
    });
  </script>` : ''}
</body>
</html>`;

function sendLoginPage(request, response) {
  secureHeaders(response);
  if (sessionCookie(request)) clearSessionCookie(request, response);
  response.setHeader(
    'Content-Security-Policy',
     "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  );
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(request.method === 'HEAD' ? undefined : LOGIN_PAGE);
}

async function readJson(request, limit = 1024) {
  const length = Number(request.headers['content-length'] ?? 0);
  if (length > limit) throw Object.assign(new Error('Request is too large.'), { status: 413 });
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Request is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid request.'), { status: 400 });
  }
}

function setSessionCookie(request, response) {
  const expiresAt = Date.now() + SESSION_SECONDS * 1000;
  setActiveSessionCookie(request, response, expiresAt);
}

function setActiveSessionCookie(request, response, expiresAt) {
  const now = Date.now();
  const idleExpiresAt = Math.min(expiresAt, now + IDLE_TIMEOUT_MS);
  const secure = process.env.NODE_ENV === 'production' ||
    request.headers['x-forwarded-proto']?.split(',')[0].trim() === 'https';
  response.setHeader('Set-Cookie',
    `${COOKIE_NAME}=${expiresAt}.${idleExpiresAt}.${sign(expiresAt, idleExpiresAt)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, Math.ceil((idleExpiresAt - now) / 1000))}${secure ? '; Secure' : ''}`);
}

/** Compare a supplied key with the configured one without leaking its length or content. */
function libraryKeyMatches(supplied, expected) {
  const digest = (value) => createHmac('sha256', 'paint-library-key').update(value).digest();
  return timingSafeEqual(digest(supplied), digest(expected));
}

/**
 * Shared paint library.
 * - GET /api/library/export: for Koncept Kits, authorised by `Authorization: Bearer PAINT_LIBRARY_KEY`.
 * - GET/PUT /api/library and DELETE /api/library/:id: for this app's signed-in browser.
 */
async function handleLibrary(request, response, url) {
  try {
    if (url.pathname === '/api/library/export') {
      if (request.method !== 'GET') return sendJson(response, 405, { error: 'Method not allowed.' }, { Allow: 'GET' });
      const key = process.env.PAINT_LIBRARY_KEY?.trim() ?? '';
      if (key.length < LIBRARY_KEY_MIN_LENGTH) {
        return sendJson(response, 503, { error: 'Paint library sharing is not configured.' });
      }
      const header = request.headers.authorization ?? '';
      const supplied = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
      if (!supplied || !libraryKeyMatches(supplied, key)) {
        return sendJson(response, 401, { error: 'The paint library key is missing or wrong.' }, { 'WWW-Authenticate': 'Bearer' });
      }
      return sendJson(response, 200, { paints: await libraryStore.listShared() });
    }

    if (!hasSession(request)) {
      if (sessionCookie(request)) clearSessionCookie(request, response);
      return sendJson(response, 401, { error: 'Your session has ended. Enter the passcode again.' });
    }

    if (url.pathname === '/api/library') {
      if (request.method === 'GET') return sendJson(response, 200, { paints: await libraryStore.list() });
      if (request.method === 'PUT') {
        if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
          return sendJson(response, 415, { error: 'Send the paints as JSON.' });
        }
        const paints = validateLibraryBatch(await readJson(request, LIBRARY_BODY_LIMIT));
        await libraryStore.upsert(paints);
        return sendJson(response, 200, { saved: paints.length, paints: await libraryStore.list() });
      }
      return sendJson(response, 405, { error: 'Method not allowed.' }, { Allow: 'GET, PUT' });
    }

    const match = /^\/api\/library\/(\d{1,9})$/.exec(url.pathname);
    if (!match) return sendJson(response, 404, { error: 'Not found.' });
    if (request.method !== 'DELETE') return sendJson(response, 405, { error: 'Method not allowed.' }, { Allow: 'DELETE' });
    if (!(await libraryStore.remove(Number(match[1])))) return sendJson(response, 404, { error: 'That paint is not in the library.' });
    secureHeaders(response);
    response.writeHead(204).end();
  } catch (error) {
    if (error?.status) return sendJson(response, error.status, { error: error.message });
    console.error('Paint library request failed.', error?.message ?? error);
    return sendJson(response, 500, { error: 'The paint library is unavailable. Try again.' });
  }
}

/**
 * Saved mixes and calibration shared across this app's signed-in browsers.
 * POST /api/sync/mixes and POST /api/sync/calibration merge what the browser sends with what is
 * stored and answer with the result.
 */
async function handleSync(request, response, url) {
  try {
    if (!hasSession(request)) {
      if (sessionCookie(request)) clearSessionCookie(request, response);
      return sendJson(response, 401, { error: 'Your session has ended. Enter the passcode again.' });
    }
    const route = { '/api/sync/mixes': 'mixes', '/api/sync/calibration': 'calibration' }[url.pathname];
    if (!route) return sendJson(response, 404, { error: 'Not found.' });
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed.' }, { Allow: 'POST' });
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Send JSON.' });
    }
    const body = await readJson(request, SYNC_BODY_LIMIT);
    const result = route === 'mixes'
      ? await syncStore.syncMixes(validateMixSet(body))
      : await syncStore.syncCalibration(validateCalibrationDoc(body));
    return sendJson(response, 200, result);
  } catch (error) {
    if (error?.status) return sendJson(response, error.status, { error: error.message });
    console.error('Sync request failed.', error?.message ?? error);
    return sendJson(response, 500, { error: 'Sync is unavailable. Try again.' });
  }
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.glb': 'model/gltf-binary',
};
/** Worth compressing: text, and car models (their mesh data shrinks noticeably). */
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg', '.glb']);
const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
/** Built files never change while the server runs, so each is read and compressed once. */
const fileCache = new Map();

async function loadStatic(filePath) {
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error('Not a file');
  const cached = fileCache.get(filePath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached;
  const raw = await readFile(filePath);
  const ext = extname(filePath);
  const entry = {
    mtimeMs: info.mtimeMs,
    size: info.size,
    raw,
    etag: `"${createHash('sha1').update(raw).digest('base64url')}"`,
    type: CONTENT_TYPES[ext] ?? 'application/octet-stream',
    encoded: {},
  };
  if (COMPRESSIBLE.has(ext) && raw.length > 1024) {
    // Large files use a faster brotli level so the first request isn't slow.
    const quality = raw.length > 1_000_000 ? 5 : 11;
    const [br, gz] = await Promise.all([
      brotli(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
      gzipAsync(raw, { level: 6 }),
    ]);
    if (br.length < raw.length * 0.95) entry.encoded.br = br;
    if (gz.length < raw.length * 0.95) entry.encoded.gzip = gz;
  }
  fileCache.set(filePath, entry);
  return entry;
}

/** Send a built file with an ETag (so the browser can revalidate with a 304) and the best encoding it accepts. */
async function sendStatic(request, response, filePath, cacheControl) {
  const entry = await loadStatic(filePath);
  if (cacheControl) response.setHeader('Cache-Control', cacheControl);
  response.setHeader('ETag', entry.etag);
  response.setHeader('Vary', 'Accept-Encoding');
  const tags = request.headers['if-none-match']?.split(',').map((tag) => tag.trim().replace(/^W\//, ''));
  if (tags?.includes(entry.etag) || tags?.includes('*')) {
    response.writeHead(304).end();
    return;
  }
  const accepts = request.headers['accept-encoding'] ?? '';
  const encoding = /\bbr\b/.test(accepts) && entry.encoded.br ? 'br'
    : /\bgzip\b/.test(accepts) && entry.encoded.gzip ? 'gzip' : null;
  const body = encoding ? entry.encoded[encoding] : entry.raw;
  const headers = { 'Content-Type': entry.type, 'Content-Length': String(body.length) };
  if (encoding) headers['Content-Encoding'] = encoding;
  response.writeHead(200, headers);
  response.end(request.method === 'HEAD' ? undefined : body);
}

async function handleRequest(request, response, { dev, vite }) {
  secureHeaders(response);
  transportHeaders(request, response);
  let url;
  try {
    url = new URL(request.url ?? '/', 'http://app.local');
  } catch {
    response.writeHead(400).end('Invalid URL');
    return;
  }

  if (url.pathname === '/api/auth/status' && request.method === 'GET') {
    if (!configured()) return sendJson(response, 503, { configured: false, authenticated: false });
    const session = readSession(request);
    if (!session && sessionCookie(request)) clearSessionCookie(request, response);
    return sendJson(response, 200, {
      configured: true,
      authenticated: Boolean(session),
      idleTimeoutMs: IDLE_TIMEOUT_MS,
    });
  }

  if (url.pathname === '/api/auth/activity' && request.method === 'POST') {
    const session = readSession(request);
    if (!session) {
      if (sessionCookie(request)) clearSessionCookie(request, response);
      return sendJson(response, 401, { authenticated: false });
    }
    setActiveSessionCookie(request, response, session.expiresAt);
    return sendJson(response, 200, { authenticated: true });
  }

  if (url.pathname === '/api/auth/login' && request.method === 'POST') {
    if (!configured()) return sendJson(response, 503, { error: 'Passcode access is not configured.' });
    const key = clientKey(request);
    let failure;
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      failure = { status: 415, error: 'Use the passcode form to continue.' };
    } else {
      try {
        const body = await readJson(request);
        if (typeof body?.passcode !== 'string' || !/^\d{6}$/.test(body.passcode)) {
          failure = { status: 400, error: 'Enter a six-digit passcode.' };
        } else {
          const submitted = Buffer.from(body.passcode);
          const expected = Buffer.from(process.env.PASSCODE);
          if (submitted.length !== expected.length || !timingSafeEqual(submitted, expected)) {
            failure = { status: 401, error: 'That passcode did not match. Try again.' };
          }
        }
      } catch (error) {
        failure = { status: error.status ?? 400, error: error.message };
      }
    }

    let rateLimit;
    try {
      rateLimit = await finishLoginAttempt(key, !failure);
    } catch {
      return sendJson(response, 503, { error: 'Login protection is temporarily unavailable. Try again later.' });
    }
    if (rateLimit.blockedUntil) {
      const now = Date.now();
      return sendJson(response, 429, { error: 'Too many attempts. Wait before trying again.' }, {
        'Retry-After': String(Math.max(1, Math.ceil((rateLimit.blockedUntil - now) / 1000))),
      });
    }
    if (failure) return sendJson(response, failure.status, { error: failure.error });
    setSessionCookie(request, response);
    return sendJson(response, 200, { authenticated: true });
  }

  if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
    clearSessionCookie(request, response);
    return sendJson(response, 200, { authenticated: false });
  }

  if (url.pathname === '/api/library/export' || url.pathname === '/api/library' ||
      url.pathname.startsWith('/api/library/')) {
    return handleLibrary(request, response, url);
  }

  if (url.pathname.startsWith('/api/sync/')) return handleSync(request, response, url);

  if (url.pathname.startsWith('/api/')) return sendJson(response, 404, { error: 'Not found.' });
  if (!['GET', 'HEAD'].includes(request.method ?? '')) {
    return sendJson(response, 405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD' });
  }
  // The logo is on the passcode page, and the manifest, icons and service worker install the app:
  // none of them is sensitive, so they are served before login.
  if (PUBLIC_FILES.has(url.pathname)) {
    try {
      const filePath = resolve(dev ? resolve(ROOT, 'public') : DIST, url.pathname.slice(1));
      // The service worker must be rechecked on every visit so updates reach the browser.
      await sendStatic(request, response, filePath, url.pathname === '/sw.js' ? 'no-cache' : 'public, max-age=86400');
    } catch {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found.');
    }
    return;
  }
  if (!hasSession(request)) return sendLoginPage(request, response);

  if (dev) {
    vite.middlewares(request, response, (error) => {
      if (error) {
        console.error('Development server request failed.');
        if (!response.headersSent) {
          response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          response.end('Development server error.');
        } else if (!response.writableEnded) {
          response.end();
        }
      } else if (!response.writableEnded && !response.headersSent) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Not found.');
      }
    });
    return;
  }

  response.setHeader('Content-Security-Policy', APP_CSP);
  let filePath;
  try {
    const pathname = decodeURIComponent(url.pathname);
    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    filePath = resolve(DIST, relativePath);
  } catch {
    response.writeHead(400).end('Invalid path');
    return;
  }
  if (filePath !== DIST && !filePath.startsWith(`${DIST}${sep}`)) {
    response.writeHead(403).end('Forbidden');
    return;
  }
  try {
    // Hashed build assets never change; car models are large, so let the browser keep them.
    // Both sit behind the passcode, hence "private". Everything else revalidates by ETag.
    const rel = filePath.slice(DIST.length + 1).split(sep).join('/');
    const cacheControl = rel.startsWith('assets/') ? 'private, max-age=31536000, immutable'
      : rel.startsWith('models/') ? 'private, max-age=604800'
        : 'private, no-cache';
    // Marks the real app page, so the service worker never keeps the passcode page in its place.
    if (rel === 'index.html') response.setHeader('X-Paint-App', '1');
    await sendStatic(request, response, filePath, cacheControl);
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found.');
  }
}

export async function startServer({ dev = process.argv.includes('--dev') } = {}) {
  let vite;
  const server = createServer((request, response) => {
    void handleRequest(request, response, { dev, vite }).catch((error) => {
      console.error('Request failed.');
      if (!response.headersSent) {
        secureHeaders(response);
        response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Internal server error.');
      } else if (!response.writableEnded) {
        response.end();
      }
    });
  });

  if (dev) {
    const { createServer: createViteServer } = await import('vite');
    vite = await createViteServer({
      server: { middlewareMode: true, hmr: { server } },
    });
  }

  await libraryStore.init();
  await syncStore.init();
  const libraryKey = process.env.PAINT_LIBRARY_KEY?.trim() ?? '';
  if (libraryKey && libraryKey.length < LIBRARY_KEY_MIN_LENGTH) {
    console.error(`PAINT_LIBRARY_KEY must be at least ${LIBRARY_KEY_MIN_LENGTH} characters; Koncept Kits cannot read the library until it is.`);
  }

  const port = Number(process.env.PORT ?? 5000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT must be a valid TCP port.');
  }
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolveListen);
  });
  const actualPort = server.address()?.port;
  console.log(`Paint booth server listening on http://0.0.0.0:${actualPort}`);
  if (!configured()) {
    console.error('Configure PASSCODE (six digits) and SESSION_SECRET in Replit Secrets.');
  }

  const close = async () => {
    await vite?.close();
    await new Promise((resolveClose) => server.close(resolveClose));
    await databasePool?.end();
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  return { server, vite, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
