import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createSyncStore, mergeCalibration, mergeMixSets, SYNC_LIMITS, validateCalibrationDoc, validateMixSet,
} from '../sync-store.mjs';

const mix = (n, savedAt, extra = {}) => ({ n, t: { white: 1 }, savedAt, ...extra });
const NOW = 1_800_000_000_000;

describe('saved-mix sync merge', () => {
  it('keeps the newest save of each name, newest first', () => {
    const merged = mergeMixSets(
      { items: [mix('Red', 10, { bc: 1 }), mix('Blue', 30)], deleted: {} },
      { items: [mix('Red', 20, { bc: 2 }), mix('Green', 5)], deleted: {} },
      NOW,
    );
    assert.deepEqual(merged.items.map((m) => m.n), ['Blue', 'Red', 'Green']);
    assert.equal(merged.items.find((m) => m.n === 'Red').bc, 2);
  });

  it('removes a mix deleted after it was saved, and keeps one saved again later', () => {
    const deletedAt = NOW - 1000;
    const gone = mergeMixSets({ items: [mix('Red', NOW - 5000)], deleted: {} }, { items: [], deleted: { Red: deletedAt } }, NOW);
    assert.deepEqual(gone.items, []);
    assert.equal(gone.deleted.Red, deletedAt);

    const back = mergeMixSets({ items: [mix('Red', NOW - 10)], deleted: {} }, { items: [], deleted: { Red: deletedAt } }, NOW);
    assert.deepEqual(back.items.map((m) => m.n), ['Red']);
  });

  it('treats mixes without a save time as older than any deletion', () => {
    const merged = mergeMixSets({ items: [{ n: 'Old', t: {} }], deleted: {} }, { items: [], deleted: { Old: NOW - 1 } }, NOW);
    assert.deepEqual(merged.items, []);
  });

  it('forgets deletions older than the retention window', () => {
    const old = NOW - (SYNC_LIMITS.tombstoneDays + 1) * 86_400_000;
    const merged = mergeMixSets({ items: [], deleted: { Ancient: old, Recent: NOW - 1 } }, { items: [], deleted: {} }, NOW);
    assert.deepEqual(Object.keys(merged.deleted), ['Recent']);
  });

  it('does not change its inputs', () => {
    const a = { items: [mix('Red', 1)], deleted: {} };
    const copy = structuredClone(a);
    mergeMixSets(a, { items: [mix('Red', 2)], deleted: { Blue: 3 } }, NOW);
    assert.deepEqual(a, copy);
  });
});

describe('sync input validation', () => {
  it('accepts a normal mix set', () => {
    assert.deepEqual(validateMixSet({ items: [mix('Red', 1)], deleted: { Blue: 2 } }).deleted, { Blue: 2 });
  });

  it('rejects malformed mixes and oversize sets', () => {
    assert.throws(() => validateMixSet({ items: [{ t: {} }], deleted: {} }), /name/);
    assert.throws(() => validateMixSet({ items: [{ n: 'x', t: {}, savedAt: -1 }], deleted: {} }), /save time/);
    assert.throws(() => validateMixSet({ items: [], deleted: { x: 'soon' } }), /deleted-mix/);
    assert.throws(() => validateMixSet({ items: Array.from({ length: SYNC_LIMITS.mixes + 1 }, (_, i) => mix(`m${i}`, i)), deleted: {} }), /at most/);
    assert.throws(() => validateMixSet({ items: [mix('Big', 1, { pad: 'x'.repeat(SYNC_LIMITS.mixChars) })], deleted: {} }), /too large/);
  });

  it('validates calibration documents', () => {
    assert.equal(validateCalibrationDoc({ value: { t: {}, checks: [] }, updatedAt: 5 }).updatedAt, 5);
    assert.throws(() => validateCalibrationDoc({ value: { t: {} }, updatedAt: 5 }), /calibration/);
    assert.throws(() => validateCalibrationDoc({ value: { t: {}, checks: [] } }), /calibration/);
  });
});

describe('calibration merge and the in-memory store', () => {
  it('keeps the newer calibration, and the stored one on a tie', () => {
    const stored = { value: { t: { a: 1 }, checks: [] }, updatedAt: 10 };
    assert.equal(mergeCalibration(stored, { value: { t: {}, checks: [] }, updatedAt: 9 }), stored);
    assert.equal(mergeCalibration(stored, { value: { t: {}, checks: [] }, updatedAt: 10 }), stored);
    assert.equal(mergeCalibration(stored, { value: { t: {}, checks: [] }, updatedAt: 11 }).updatedAt, 11);
    assert.equal(mergeCalibration(null, stored), stored);
  });

  it('merges what two browsers send', async () => {
    const store = createSyncStore(null);
    await store.init();
    await store.syncMixes({ items: [mix('Red', 1)], deleted: {} });
    const merged = await store.syncMixes({ items: [mix('Blue', 2)], deleted: {} });
    assert.deepEqual(merged.items.map((m) => m.n), ['Blue', 'Red']);
    const cal = await store.syncCalibration({ value: { t: {}, checks: [] }, updatedAt: 0 });
    assert.equal(cal.updatedAt, 0);
  });
});
