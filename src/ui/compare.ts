import { verdict } from '../color/calibration.ts';
import { finalColour } from '../color/mixing.ts';
import { deltaE2000, linearToHex, toLab } from '../color/space.ts';
import { ANGLES, colourTravel } from '../color/travel.ts';
import { GROUNDS, TONERS } from '../data/toners.ts';
import { POWDERS } from '../data/powders.ts';
import type { Mix } from '../types.ts';
import { isMix } from './mix-backup.ts';
import { restoreMix } from './bench.ts';
import { $, cal, esc, mix, onChange, storage } from './store.ts';

/** A/B comparison: pin one mix as A, keep working on B, and see how far apart they are. */

const PIN_KEY = 'pbs-compare';
let pinned: Mix | null = null;

const currentMix = (): Mix => ({ ...structuredClone(mix), n: $<HTMLInputElement>('mixName').value.trim() || 'Untitled mix' });

/** The differences a painter would act on, in plain words. At most five. */
export function mixDifferences(a: Mix, b: Mix): string[] {
  const out: string[] = [];
  const parts = (m: Mix) => {
    const total = Object.values(m.t).reduce((s, v) => s + (v || 0), 0) || 1;
    return (id: string) => ((m.t[id] || 0) / total) * 100;
  };
  const pa = parts(a), pb = parts(b);
  for (const toner of TONERS) {
    const x = pa(toner.id), y = pb(toner.id);
    if (Math.abs(x - y) >= 0.5) out.push(`${toner.n} ${x.toFixed(1)}% → ${y.toFixed(1)}%`);
  }
  if (a.g !== b.g) out.push(`Ground ${GROUNDS[a.g][0].toLowerCase()} → ${GROUNDS[b.g][0].toLowerCase()}`);
  if (a.bc !== b.bc) out.push(`Base coats ${a.bc} → ${b.bc}`);
  if (a.fl !== b.fl || a.fs !== b.fs) out.push(`Flake ${a.fl}% ${a.fs} → ${b.fl}% ${b.fs}`);
  if (a.p !== b.p || a.pa !== b.pa) out.push(`Pearl ${a.p} ${a.pa}% → ${b.p} ${b.pa}%`);
  for (const k of ['m1', 'm2'] as const) {
    const l = `${k}l` as 'm1l' | 'm2l';
    if (a[k] !== b[k] || a[l] !== b[l]) {
      const label = (id: string) => (POWDERS[id]?.label ?? 'none').replace(/\s*\(.*\)$/, '');
      out.push(`${k === 'm1' ? 'Face' : 'Flop'} powder ${label(a[k])} ${a[l]} g/L → ${label(b[k])} ${b[l]} g/L`);
    }
  }
  if (a.mic !== b.mic) out.push(`Mid-coats ${a.mic} → ${b.mic}`);
  if (a.cd !== b.cd || a.cc !== b.cc) out.push(`Candy ${a.cc ? a.cd.toUpperCase() : 'none'} ×${a.cc} → ${b.cc ? b.cd.toUpperCase() : 'none'} ×${b.cc}`);
  if (a.clr !== b.clr || a.fin !== b.fin) out.push(`Clear ${a.clr} ${a.fin} → ${b.clr} ${b.fin}`);
  return out.length > 5 ? [...out.slice(0, 4), `+${out.length - 4} more changes`] : out;
}

function render() {
  const box = $('compareBox');
  const pinBtn = $('pinBtn');
  pinBtn.textContent = pinned ? 'Re-pin A' : 'Compare';
  pinBtn.title = pinned ? 'Replace A with the current mix' : 'Pin the current mix as A and compare your changes against it';
  if (!pinned) { box.hidden = true; box.innerHTML = ''; return; }

  const b = currentMix();
  const rgbA = finalColour(pinned, cal).rgb, rgbB = finalColour(b, cal).rgb;
  const de = deltaE2000(toLab(rgbA), toLab(rgbB));
  const ta = colourTravel(pinned, cal), tb = colourTravel(b, cal);
  const angleDe = ANGLES.map((angle, i) => ({ angle, de: deltaE2000(ta[i].lab, tb[i].lab) }));
  const diffs = mixDifferences(pinned, b);

  box.hidden = false;
  box.innerHTML = `<div class="cmp-head">
      <div class="cmp-sw"><i style="background:${linearToHex(rgbA)}"></i><span><b>A</b> ${esc(pinned.n)}</span></div>
      <div class="cmp-sw"><i style="background:${linearToHex(rgbB)}"></i><span><b>B</b> ${esc(b.n)} <small>(on the bench)</small></span></div>
      <div class="cmp-de"><b>ΔE ${de.toFixed(1)}</b><small>${verdict(de)}</small></div>
      <div class="cmp-actions"><button class="chip" type="button" id="cmpSwap" title="Put A on the bench and pin the current mix as A">Swap A and B</button><button class="chip" type="button" id="cmpClear">Stop comparing</button></div>
    </div>
    <div class="cmp-angles" aria-label="ΔE2000 by viewing angle">${angleDe.map((x) => `<span>${x.angle}° <b>${x.de.toFixed(1)}</b></span>`).join('')}</div>
    <p class="cmp-diff">${diffs.length ? diffs.map(esc).join(' · ') : 'Same formula.'}</p>`;
  $('cmpSwap').onclick = () => {
    const a = pinned!;
    pinned = b;
    storage.set(PIN_KEY, pinned);
    restoreMix(structuredClone(a));
  };
  $('cmpClear').onclick = () => {
    pinned = null;
    storage.set(PIN_KEY, null);
    render();
  };
}

export function initCompare() {
  const stored = storage.get<unknown>(PIN_KEY, null);
  pinned = isMix(stored) ? stored : null;
  $('pinBtn').addEventListener('click', () => {
    pinned = currentMix();
    storage.set(PIN_KEY, pinned);
    render();
  });
  let queued = 0;
  onChange(() => {
    if (!pinned || queued) return;
    queued = requestAnimationFrame(() => { queued = 0; render(); });
  });
  render();
}
