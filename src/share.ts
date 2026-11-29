import type { Mix } from './types.ts';
import { isMix } from './ui/mix-backup.ts';

/** Share links carry the whole paint system in the URL fragment, which is never sent to the server. */
export const SHARE_PREFIX = '#mix=';

const toBase64Url = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const fromBase64Url = (value: string) => {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
};

/** Encode a mix for a share link: zero toners, the cached colour and the save time are left out. */
export function encodeShare(mix: Mix): string {
  const { hex: _hex, savedAt: _savedAt, ...rest } = mix;
  const t = Object.fromEntries(Object.entries(mix.t).filter(([, parts]) => parts > 0));
  return toBase64Url(JSON.stringify({ ...rest, t }));
}

/** Decode a share fragment (with or without the `#mix=` prefix); null when it isn't a valid mix. */
export function decodeShare(fragment: string): Mix | null {
  const value = fragment.startsWith(SHARE_PREFIX) ? fragment.slice(SHARE_PREFIX.length) : fragment;
  if (!value || value.length > 8000 || !/^[\w-]+$/.test(value)) return null;
  try {
    const parsed: unknown = JSON.parse(fromBase64Url(value));
    return isMix(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** What identifies a formula: everything except the cached colour and save time. */
export function mixFingerprint(mix: Mix, withName = true): string {
  const { hex: _hex, savedAt: _savedAt, ...rest } = mix;
  const t = Object.fromEntries(Object.entries(mix.t).filter(([, parts]) => parts > 0).sort(([a], [b]) => a.localeCompare(b)));
  const fields: Record<string, unknown> = { ...rest, n: withName ? rest.n : '', t };
  return JSON.stringify(Object.keys(fields).sort().map((key) => [key, fields[key]]));
}
