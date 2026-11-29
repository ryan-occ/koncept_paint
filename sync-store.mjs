/**
 * Saved mixes and toner calibration shared by every browser signed in with the passcode.
 * Stored in Postgres when DATABASE_URL is set, otherwise in memory (lost on restart).
 *
 * Mixes merge by name: the newest save wins, and a deletion (a "tombstone" with its time)
 * removes a mix saved before it. Calibration is one document: the newest one wins.
 */

export const SYNC_LIMITS = Object.freeze({
  mixes: 500,
  mixName: 120,
  mixChars: 6000,
  tombstones: 1000,
  tombstoneDays: 180,
  calibrationChars: 200_000,
});

export class SyncInputError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTime = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8.64e15;
const savedAt = (mix) => (isTime(mix.savedAt) ? mix.savedAt : 0);

/** Validate a mix set from the browser: { items: Mix[], deleted: { [name]: time } }. */
export function validateMixSet(body) {
  if (!isRecord(body) || !Array.isArray(body.items) || !isRecord(body.deleted ?? {})) {
    throw new SyncInputError('Send saved mixes as { items, deleted }.');
  }
  if (body.items.length > SYNC_LIMITS.mixes) throw new SyncInputError(`Sync at most ${SYNC_LIMITS.mixes} mixes.`);
  const items = body.items.map((item) => {
    if (!isRecord(item) || typeof item.n !== 'string' || !item.n.trim() || item.n.length > SYNC_LIMITS.mixName) {
      throw new SyncInputError(`Each mix needs a name of 1 to ${SYNC_LIMITS.mixName} characters.`);
    }
    if (!isRecord(item.t) || JSON.stringify(item).length > SYNC_LIMITS.mixChars) {
      throw new SyncInputError(`${item.n}: the mix is missing its toners or is too large.`);
    }
    if (item.savedAt !== undefined && !isTime(item.savedAt)) throw new SyncInputError(`${item.n}: invalid save time.`);
    return structuredClone(item);
  });
  const deleted = {};
  const entries = Object.entries(body.deleted ?? {});
  if (entries.length > SYNC_LIMITS.tombstones * 2) throw new SyncInputError('Too many deleted mixes in one sync.');
  for (const [name, time] of entries) {
    if (name.length > SYNC_LIMITS.mixName || !isTime(time)) throw new SyncInputError('Invalid deleted-mix entry.');
    deleted[name] = time;
  }
  return { items, deleted };
}

/** Merge two mix sets. Pure: neither input is changed. */
export function mergeMixSets(a, b, now = Date.now()) {
  const deleted = { ...a.deleted };
  for (const [name, time] of Object.entries(b.deleted)) deleted[name] = Math.max(deleted[name] ?? 0, time);

  const byName = new Map();
  for (const mix of [...a.items, ...b.items]) {
    const previous = byName.get(mix.n);
    if (!previous || savedAt(mix) > savedAt(previous)) byName.set(mix.n, mix);
  }
  const items = [...byName.values()]
    .filter((mix) => !(mix.n in deleted) || savedAt(mix) > deleted[mix.n])
    .sort((x, y) => savedAt(y) - savedAt(x))
    .slice(0, SYNC_LIMITS.mixes)
    .map((mix) => structuredClone(mix));

  // Forget old deletions, and keep only the newest ones.
  const oldest = now - SYNC_LIMITS.tombstoneDays * 86_400_000;
  const kept = Object.entries(deleted)
    .filter(([, time]) => time >= oldest)
    .sort(([, x], [, y]) => y - x)
    .slice(0, SYNC_LIMITS.tombstones);
  return { items, deleted: Object.fromEntries(kept) };
}

/** Validate calibration from the browser: { value: { t, checks }, updatedAt }. */
export function validateCalibrationDoc(body) {
  if (!isRecord(body) || !isRecord(body.value) || !isRecord(body.value.t) || !Array.isArray(body.value.checks) ||
      !isTime(body.updatedAt)) {
    throw new SyncInputError('Send calibration as { value: { t, checks }, updatedAt }.');
  }
  if (JSON.stringify(body.value).length > SYNC_LIMITS.calibrationChars) throw new SyncInputError('The calibration is too large.');
  return { value: structuredClone(body.value), updatedAt: body.updatedAt };
}

/** The newer calibration wins; on a tie the stored one stays. */
export const mergeCalibration = (stored, incoming) =>
  !stored || incoming.updatedAt > stored.updatedAt ? incoming : stored;

const EMPTY_MIXES = { items: [], deleted: {} };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS paint_sync (
  doc_key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

function postgresStore(pool) {
  /** Read, merge and write one document inside a transaction, so two devices can't overwrite each other. */
  async function mergeInto(key, merge) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO paint_sync (doc_key, value) VALUES ($1, $2) ON CONFLICT (doc_key) DO NOTHING', [key, 'null']);
      const { rows } = await client.query('SELECT value FROM paint_sync WHERE doc_key = $1 FOR UPDATE', [key]);
      const next = merge(rows[0]?.value ?? null);
      await client.query('UPDATE paint_sync SET value = $2, updated_at = now() WHERE doc_key = $1', [key, JSON.stringify(next)]);
      await client.query('COMMIT');
      return next;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* keep the original error */ }
      throw error;
    } finally {
      client.release();
    }
  }
  return {
    kind: 'postgres',
    init: async () => { await pool.query(SCHEMA); },
    syncMixes: (incoming) => mergeInto('mixes', (stored) => mergeMixSets(stored ?? EMPTY_MIXES, incoming)),
    syncCalibration: (incoming) => mergeInto('calibration', (stored) => mergeCalibration(stored, incoming)),
  };
}

function memoryStore() {
  const docs = new Map();
  return {
    kind: 'memory',
    init: async () => {},
    async syncMixes(incoming) {
      const next = mergeMixSets(docs.get('mixes') ?? EMPTY_MIXES, incoming);
      docs.set('mixes', next);
      return structuredClone(next);
    },
    async syncCalibration(incoming) {
      const next = mergeCalibration(docs.get('calibration') ?? null, incoming);
      docs.set('calibration', next);
      return structuredClone(next);
    },
  };
}

export function createSyncStore(pool) {
  return pool ? postgresStore(pool) : memoryStore();
}
