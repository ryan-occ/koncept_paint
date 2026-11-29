import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';

// Serves a throwaway build in production mode, without a database (sync is kept in memory).
const PASSCODE = '615204';
const SESSION_SECRET = 'static-test-session-secret-not-a-real-credential';
const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
const SCRIPT = `console.log(${JSON.stringify('paint '.repeat(2000))});\n`;
let child;
let origin;
let dist;

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'paint-dist-'));
  await mkdir(join(dist, 'assets'));
  await writeFile(join(dist, 'index.html'), '<!doctype html><title>app</title><script type="module" src="/assets/app.js"></script>');
  await writeFile(join(dist, 'assets', 'app.js'), SCRIPT);
  await writeFile(join(dist, 'manifest.webmanifest'), '{"name":"Koncept Paint Booth"}');
  await writeFile(join(dist, 'sw.js'), 'self.addEventListener("fetch", () => {});');

  const env = { ...process.env, NODE_ENV: 'production', PASSCODE, SESSION_SECRET, PORT: '0', PAINT_DIST_DIR: dist };
  delete env.DATABASE_URL;
  delete env.PAINT_LIBRARY_KEY;
  child = spawn(process.execPath, [serverPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  origin = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`Server timed out.\n${out}`)), 15_000);
    const onData = (chunk) => {
      out += chunk;
      const match = out.match(/listening on http:\/\/0\.0\.0\.0:(\d+)/);
      if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Server exited ${code}.\n${out}`)); });
  });
});

after(async () => {
  child?.kill();
  if (dist) await rm(dist, { recursive: true, force: true });
});

function sessionCookie() {
  const expiresAt = Date.now() + 60 * 60 * 1000;
  const idleExpiresAt = Date.now() + 10 * 60 * 1000;
  const signature = createHmac('sha256', SESSION_SECRET)
    .update(`${expiresAt}:${idleExpiresAt}:${PASSCODE}`).digest('base64url');
  return `paint_session=${expiresAt}.${idleExpiresAt}.${signature}`;
}

const get = (path, headers = {}) => fetch(`${origin}${path}`, { headers });

/** A plain GET that leaves the body as sent (fetch would decompress it). */
const raw = (path, headers = {}) => new Promise((resolve, reject) => {
  const req = httpRequest(`${origin}${path}`, { headers }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on('error', reject);
  req.end();
});

test('the app page carries a content security policy, HSTS and the app marker', async () => {
  const response = await get('/', { Cookie: sessionCookie() });
  assert.equal(response.status, 200);
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(response.headers.get('x-paint-app'), '1');
  assert.match(response.headers.get('strict-transport-security'), /max-age=31536000/);
});

test('without a session the passcode page is served, without the app marker', async () => {
  const response = await get('/');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-paint-app'), null);
  assert.match(await response.text(), /Enter passcode/);
});

test('install files are public; the service worker is always revalidated', async () => {
  const manifest = await get('/manifest.webmanifest');
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get('content-type'), /manifest\+json/);
  const worker = await get('/sw.js');
  assert.equal(worker.status, 200);
  assert.equal(worker.headers.get('cache-control'), 'no-cache');
});

test('build files are compressed and revalidate with a 304', async () => {
  const cookie = sessionCookie();
  const response = await raw('/assets/app.js', { Cookie: cookie, 'Accept-Encoding': 'br, gzip' });
  assert.equal(response.status, 200);
  assert.equal(response.headers['content-encoding'], 'br');
  assert.match(response.headers.vary, /Accept-Encoding/);
  assert.ok(response.body.length < SCRIPT.length / 4, 'the script should shrink a lot');
  assert.equal(brotliDecompressSync(response.body).toString(), SCRIPT);

  const gz = await raw('/assets/app.js', { Cookie: cookie, 'Accept-Encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');

  const plain = await raw('/assets/app.js', { Cookie: cookie, 'Accept-Encoding': 'identity' });
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.body.toString(), SCRIPT);

  const etag = response.headers.etag;
  assert.ok(etag);
  const again = await raw('/assets/app.js', { Cookie: cookie, 'If-None-Match': etag });
  assert.equal(again.status, 304);
});

test('sync needs a session and merges what two browsers send', async () => {
  const post = (path, body, cookie) => fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal((await post('/api/sync/mixes', { items: [], deleted: {} })).status, 401);

  const cookie = sessionCookie();
  const mix = (n, savedAt) => ({ n, t: { white: 1 }, savedAt });
  await post('/api/sync/mixes', { items: [mix('Laptop red', 10)], deleted: {} }, cookie);
  const merged = await (await post('/api/sync/mixes', { items: [mix('Tablet blue', 20)], deleted: {} }, cookie)).json();
  assert.deepEqual(merged.items.map((m) => m.n), ['Tablet blue', 'Laptop red']);

  const removed = await (await post('/api/sync/mixes', { items: [], deleted: { 'Laptop red': Date.now() } }, cookie)).json();
  assert.deepEqual(removed.items.map((m) => m.n), ['Tablet blue']);

  assert.equal((await post('/api/sync/mixes', { items: [{ t: {} }], deleted: {} }, cookie)).status, 400);

  const first = await (await post('/api/sync/calibration', { value: { t: {}, checks: [] }, updatedAt: 50 }, cookie)).json();
  assert.equal(first.updatedAt, 50);
  const older = await (await post('/api/sync/calibration', { value: { t: {}, checks: [] }, updatedAt: 10 }, cookie)).json();
  assert.equal(older.updatedAt, 50, 'an older calibration does not replace a newer one');
});
