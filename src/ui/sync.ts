import type { Calibration, Mix } from '../types.ts';
import { getSavedMixes, onSavedChange, setSavedMixes } from './bench.ts';
import { isMix } from './mix-backup.ts';
import { $, cal, onCalSaved, parseCalibrationBackup, storage } from './store.ts';

/**
 * Keeps saved mixes and calibration the same in every browser signed in to this app.
 * The server merges: the newest save of a name wins, deletions are remembered, and the newest
 * calibration wins. Without the server (or offline) everything still works in this browser.
 */

const DELETED_KEY = 'pbs-mix-deleted';
const CAL_AT_KEY = 'pbs-cal-at';
const PUSH_DELAY = 800;
const PULL_EVERY = 30_000;

type MixSet = { items: Mix[]; deleted: Record<string, number> };
type CalDoc = { value: Calibration; updatedAt: number };

let deleted: Record<string, number> = storage.get(DELETED_KEY, {});
let known = new Set<string>();
let localVersion = 0;
let pushTimer = 0;
let lastSync = 0;
let running = false;
let again = false;

const status = (text: string) => { $('syncMsg').textContent = text; };

class SyncUnavailable extends Error {}

async function post<T>(path: string, body: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('offline');
  }
  // The dev server without the app server answers with the page itself: no sync there.
  if (response.status === 404 || !response.headers.get('content-type')?.includes('application/json')) throw new SyncUnavailable();
  const data = await response.json().catch(() => null) as (T & { error?: string }) | null;
  if (response.status === 401) throw new Error('signed-out');
  if (!response.ok || !data) throw new Error(data?.error ?? `failed (${response.status})`);
  return data;
}

/** Mixes saved before sync existed have no save time; give them old ones that keep their order. */
function stampLegacy(list: Mix[]) {
  let changed = false;
  const stamped = list.map((m, i) => {
    if (typeof m.savedAt === 'number') return m;
    changed = true;
    return { ...m, savedAt: list.length - i };
  });
  return { stamped, changed };
}

function noteLocalChange() {
  const names = new Set(getSavedMixes().map((m) => m.n));
  const now = Date.now();
  for (const name of known) if (!names.has(name)) deleted[name] = now;
  // A name saved again after it was deleted is live: its newer save time beats the deletion.
  known = names;
  storage.set(DELETED_KEY, deleted);
  localVersion++;
  schedule();
}

function schedule(delay = PUSH_DELAY) {
  window.clearTimeout(pushTimer);
  pushTimer = window.setTimeout(() => void syncNow(), delay);
}

async function syncMixes() {
  const version = localVersion;
  const { stamped, changed } = stampLegacy(getSavedMixes());
  if (changed) setSavedMixes(stamped);
  const merged = await post<MixSet>('/api/sync/mixes', { items: stamped, deleted });
  // Something changed here while the request was out: sync again instead of overwriting it.
  if (version !== localVersion) { again = true; return; }
  const items = merged.items.filter(isMix);
  deleted = merged.deleted ?? {};
  storage.set(DELETED_KEY, deleted);
  known = new Set(items.map((m) => m.n));
  if (JSON.stringify(items) !== JSON.stringify(getSavedMixes())) setSavedMixes(items);
}

async function syncCalibration() {
  const updatedAt = storage.get<number>(CAL_AT_KEY, 0);
  const doc = await post<CalDoc>('/api/sync/calibration', { value: cal, updatedAt });
  if (doc.updatedAt <= updatedAt) return;
  const value = parseCalibrationBackup(doc.value);
  if (!value) return;
  cal.t = value.t;
  cal.checks = value.checks;
  storage.set('pbs-cal', cal);
  storage.set(CAL_AT_KEY, doc.updatedAt);
  window.dispatchEvent(new Event('kp-cal-synced'));
}

export async function syncNow() {
  if (running) { again = true; return; }
  running = true;
  again = false;
  try {
    await syncMixes();
    await syncCalibration();
    lastSync = Date.now();
    status('Saved mixes and calibration sync across every device signed in to this app.');
  } catch (error) {
    if (error instanceof SyncUnavailable) status('Saved mixes and calibration are kept in this browser.');
    else if (error instanceof Error && error.message === 'signed-out') status('Sync paused: enter the passcode again to sync.');
    else status('Sync is unavailable right now. Changes are kept in this browser and sync when the app is reachable.');
  } finally {
    running = false;
    if (again) schedule(50);
  }
}

export function initSync() {
  known = new Set(getSavedMixes().map((m) => m.n));
  onSavedChange(noteLocalChange);
  onCalSaved(() => schedule());
  const pull = () => { if (!document.hidden && Date.now() - lastSync > PULL_EVERY) void syncNow(); };
  window.addEventListener('focus', pull);
  window.addEventListener('online', () => void syncNow());
  document.addEventListener('visibilitychange', pull);
  void syncNow();
}
