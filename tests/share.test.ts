import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PRESETS } from '../src/data/presets.ts';
import { decodeShare, encodeShare, mixFingerprint, SHARE_PREFIX } from '../src/share.ts';

describe('share links', () => {
  it('round-trips every starting point', () => {
    for (const preset of PRESETS) {
      const decoded = decodeShare(SHARE_PREFIX + encodeShare(preset));
      assert.ok(decoded, preset.n);
      assert.equal(mixFingerprint(decoded), mixFingerprint(preset));
    }
  });

  it('keeps non-ASCII names', () => {
    const decoded = decodeShare(encodeShare({ ...PRESETS[0], n: 'Rosé · ΔE test' }));
    assert.equal(decoded?.n, 'Rosé · ΔE test');
  });

  it('leaves out zero toners, the cached colour and the save time', () => {
    const encoded = encodeShare({ ...PRESETS[0], t: { ...PRESETS[0].t, blue: 0 }, hex: '#123456', savedAt: 5 });
    const json = Buffer.from(encoded, 'base64url').toString('utf8');
    assert.ok(!json.includes('"blue"'));
    assert.ok(!json.includes('hex'));
    assert.ok(!json.includes('savedAt'));
  });

  it('rejects broken or tampered links', () => {
    assert.equal(decodeShare(''), null);
    assert.equal(decodeShare('#mix=not*base64'), null);
    assert.equal(decodeShare(Buffer.from('{"n":"x"}').toString('base64url')), null);
    const bad = Buffer.from(JSON.stringify({ ...PRESETS[0], bc: 99 })).toString('base64url');
    assert.equal(decodeShare(bad), null);
  });
});

describe('mix fingerprints', () => {
  it('ignore key order, zero toners, cached colour and save time', () => {
    const a = PRESETS[1];
    const reordered = Object.fromEntries(Object.entries(a).reverse()) as typeof a;
    assert.equal(mixFingerprint({ ...reordered, t: { ...a.t, blue: 0 }, hex: '#000000', savedAt: 1 }), mixFingerprint(a));
  });

  it('can ignore the name', () => {
    assert.equal(mixFingerprint({ ...PRESETS[1], n: 'Other' }, false), mixFingerprint(PRESETS[1], false));
    assert.notEqual(mixFingerprint({ ...PRESETS[1], n: 'Other' }), mixFingerprint(PRESETS[1]));
  });
});
