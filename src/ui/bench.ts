import { GROUNDS, PEARLS, TONERS } from '../data/toners.ts';
import { POWDER_GROUPS, POWDERS } from '../data/powders.ts';
import { PRESETS } from '../data/presets.ts';
import { finalColour, tonerHex } from '../color/mixing.ts';
import { linearToHex } from '../color/space.ts';
import { applicationGuide, layers, recipeText } from '../guide.ts';
import { buildSheet, renderSheet } from '../sheet.ts';
import { applyJob, renderTravel, travelHtml, usageHtml } from './job.ts';
import type { AngleMatchAnalysis } from '../color/solve.ts';
import { LIGHTS } from '../render/lighting-presets.ts';
import type { Booth } from '../render/booth.ts';
import type { Mix } from '../types.ts';
import { mergeMixes, parseMixBackup, serializeMixBackup } from './mix-backup.ts';
import { mixFingerprint } from '../share.ts';
import { showToast } from './toast.ts';
import { $, cal, changed, esc, loadMix, mix, onChange, storage, view } from './store.ts';

type Opt = [value: string, label: string];

/** Segmented control bound to a key on a state object. */
function seg<T extends object>(id: string, opts: Opt[], obj: T, key: keyof T, after?: () => void) {
  const el = $(id);
  el.innerHTML = opts.map(([v, l]) => `<button type="button" data-v="${v}" aria-pressed="${String(obj[key]) === v}">${l}</button>`).join('');
  el.onclick = (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b) return;
    (obj as Record<keyof T, unknown>)[key] = b.dataset.v;
    el.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    after?.();
    changed();
  };
}

let booth: Booth | null = null;
let copyText = '';
let printAngleAnalysis: AngleMatchAnalysis | null = null;
let printMixFingerprint = '';
let printCalibrationFingerprint = '';

function currentAngleAnalysis() {
  if (!printAngleAnalysis || mixFingerprint(mix, false) !== printMixFingerprint ||
      JSON.stringify(cal.t) !== printCalibrationFingerprint) return undefined;
  return printAngleAnalysis;
}

export function syncUI() {
  refreshShapes();
  seg('lightSeg', Object.entries(LIGHTS).map(([k, v]) => [k, v.label]), view, 'light', () => booth?.setLight(view.light));
  seg('spinSeg', [['on', 'Auto-rotate'], ['off', 'Hold']], view, 'spin', () => booth && (booth.autoRotate = view.spin === 'on'));
  seg('groundSeg', Object.entries(GROUNDS).map(([k, v]) => [k, v[0]]), mix, 'g');
  seg('fsSeg', [['fine', 'Fine'], ['medium', 'Medium'], ['coarse', 'Coarse']], mix, 'fs');
  seg('pearlSeg', Object.entries(PEARLS).map(([k, v]) => [k, v[0]]), mix, 'p');
  seg('finSeg', [['gloss', 'Gloss'], ['satin', 'Satin'], ['matte', 'Matte']], mix, 'fin');
  seg('tempSeg', [['cool', 'Under 25 °C'], ['warm', '25–32 °C'], ['hot', 'Over 32 °C']], view, 'temp');

  $('toners').innerHTML = TONERS.map((x) => `<div class="row"><i style="background:${tonerHex(x, cal)}"${cal.t[x.id] ? ' title="Calibrated from your test card"' : ''}></i><span>${x.n}</span>
    <div class="num"><button type="button" data-d="-1" data-id="${x.id}" aria-label="Less ${x.n}">−</button><input type="number" min="0" step="0.1" inputmode="decimal" data-id="${x.id}" value="${+(mix.t[x.id] || 0).toFixed(2)}" aria-label="${x.n} parts"><button type="button" data-d="1" data-id="${x.id}" aria-label="More ${x.n}">+</button></div><em id="pc_${x.id}"></em></div>`).join('');
  document.querySelectorAll<HTMLInputElement>('input[data-k]').forEach((i) => (i.value = String(mix[i.dataset.k as keyof Mix])));
  $<HTMLInputElement>('candy').value = mix.cd;
  for (const k of ['m1', 'm2'] as const) {
    const sel = $<HTMLSelectElement>(k);
    sel.innerHTML = '<option value="none">None</option>' + POWDER_GROUPS.map((g) => `<optgroup label="${g}">` +
      Object.entries(POWDERS).filter(([, p]) => p.group === g).map(([v, p]) => `<option value="${v}">${p.label}</option>`).join('') + '</optgroup>').join('');
    sel.value = mix[k];
  }
}

function update() {
  const { m, cov, rgb } = finalColour(mix, cal);
  const hex = linearToHex(rgb);
  $('sw').style.background = hex;
  $('swHex').textContent = hex.toUpperCase();
  const used = TONERS.filter((x) => mix.t[x.id] > 0);
  const nk = used.filter((x) => cal.t[x.id]?.hex).length, recent = cal.checks.slice(-5);
  $('swSub').textContent = (used.length && nk === used.length ? 'colour calibrated' : nk ? `${nk} of ${used.length} toners calibrated` : 'generic toners, uncalibrated') +
    (recent.length ? ` · recent ΔE ${(recent.reduce((a, c) => a + c.de, 0) / recent.length).toFixed(1)}` : '');

  for (const k of ['bc', 'fl', 'pa', 'cc', 'clr', 'peel'] as const) $('o_' + k).textContent = ['fl', 'pa', 'peel'].includes(k) ? mix[k] + '%' : String(mix[k]);
  $('o_m1l').textContent = mix.m1l + ' g/L';
  $('o_m2l').textContent = mix.m2l + ' g/L';
  $('o_mic').textContent = String(mix.mic);
  $('o_mv').textContent = mix.mv + ' L';

  const c = $('cover');
  c.textContent = m.tot ? `Hiding over ${GROUNDS[mix.g][0].toLowerCase()}: ${Math.round(cov * 100)}%${cov < 0.95 ? ' — ground will show through, add a coat or use a closer sealer' : ''}` : 'Add toner parts to build the base colour.';
  c.className = 'cover' + (m.tot && cov < 0.95 ? ' warn' : '');
  for (const x of TONERS) { const e = $('pc_' + x.id); if (e) e.textContent = mix.t[x.id] > 0 && m.tot ? Math.round((mix.t[x.id] / m.tot) * 100) + '%' : ''; }

  mix.n = $<HTMLInputElement>('mixName').value || 'Untitled mix';
  applyJob(mix);
  renderTravel(mix, cal);
  const batch = Math.max(0, +$<HTMLInputElement>('batch').value || 0);
  $('rTitle').textContent = mix.n;
  $('rBody').innerHTML = used.length ? used.map((x) => {
    const sh = mix.t[x.id] / m.tot;
    return `<tr><td>${x.n}</td><td class="n">${+mix.t[x.id].toFixed(2)}</td><td class="n">${(sh * 100).toFixed(1)}%</td><td class="n">${Math.round(sh * batch)} g</td></tr>`;
  }).join('') : '<tr><td colspan="4" style="color:var(--mute)">No toners yet — add parts on the mixing bench.</td></tr>';
  const L = layers(mix, cov), G = applicationGuide(mix, cov, m, view.temp);
  $('layers').innerHTML = L.map(([a, b]) => `<div class="layer"><b>${a}</b>${b}</div>`).join('');
  $('guide').innerHTML = G.map(([a, b]) => `<li><b>${a}</b>${b}</li>`).join('');
  copyText = recipeText(mix, rgb, used.map((x) => ({ n: x.n, parts: mix.t[x.id] })), m.tot, batch, L, G);
  booth?.apply(mix, rgb);
  updateDirty();
}

const SAVE_KEY = 'pbs-mixes';
let saved: Mix[] = storage.get(SAVE_KEY, []);
const savedListeners: (() => void)[] = [];
/** Called whenever the saved-mix list changes locally (save, delete, import, undo). */
export const onSavedChange = (f: () => void) => savedListeners.push(f);
export const getSavedMixes = () => saved;

function storeSaved(notify = true) {
  storage.set(SAVE_KEY, saved);
  drawSaved();
  updateDirty();
  if (notify) savedListeners.forEach((f) => f());
}

/** Replace the saved list with one merged from another device. */
export function setSavedMixes(next: Mix[]) {
  saved = next;
  storeSaved(false);
}

function drawSaved() {
  $('saved').innerHTML = saved.length ? saved.map((p, i) => `<span class="chip-wrap"><button class="chip" type="button" data-i="${i}"><i style="width:12px;height:12px;border-radius:3px;background:${p.hex}"></i>${esc(p.n)}</button><button class="chip-x" type="button" data-del="${i}" aria-label="Delete ${esc(p.n)}" title="Delete">×</button></span>`).join('')
    : '<span style="font-size:13px;color:var(--mute)">Nothing saved yet.</span>';
}

/** The dot beside the mix name: shown while this exact formula isn't saved under this name. */
function updateDirty() {
  const dot = document.getElementById('dirtyDot');
  if (!dot) return;
  const name = ($<HTMLInputElement>('mixName').value.trim() || 'Untitled mix');
  const fp = mixFingerprint({ ...mix, n: name });
  const match = saved.find((s) => s.n === name);
  const clean = !!match && mixFingerprint(match) === fp;
  dot.hidden = clean;
  dot.title = match ? 'Changed since it was saved' : 'Not saved yet';
  dot.setAttribute('aria-label', dot.title);
}

export function loadPreset(p: Mix, angleAnalysis?: AngleMatchAnalysis) {
  load(p);
  printAngleAnalysis = angleAnalysis ?? null;
  printMixFingerprint = angleAnalysis ? mixFingerprint(mix, false) : '';
  printCalibrationFingerprint = angleAnalysis ? JSON.stringify(cal.t) : '';
  $('printAngleNotice').textContent = '';
}

function load(p: Mix) {
  printAngleAnalysis = null;
  printMixFingerprint = '';
  printCalibrationFingerprint = '';
  $('printAngleNotice').textContent = '';
  restoreMix(p);
}

/** Put a mix on the bench without touching the photo-match print state (undo, redo, drafts, links). */
export function restoreMix(p: Mix) {
  loadMix(p);
  delete mix.hex;
  delete mix.savedAt;
  $<HTMLInputElement>('mixName').value = p.n;
  syncUI();
  changed();
}

/** PNG of the 3D preview, or null before the preview has started. */
export const snapshotPreview = () => booth?.snapshot() ?? null;

export function initBench(b: Booth | null) {
  booth = b;
  onChange(update);

  $('toners').addEventListener('input', (e) => {
    const i = (e.target as HTMLElement).closest('input');
    if (i) { mix.t[i.dataset.id!] = Math.max(0, parseFloat(i.value) || 0); changed(); }
  });
  $('toners').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b) return;
    const id = b.dataset.id!, cur = mix.t[id] || 0, d = +b.dataset.d!;
    const step = cur < 1 && (d < 0 || cur > 0) ? 0.1 : 1;
    mix.t[id] = Math.max(0, Math.round((cur + d * step) * 10) / 10);
    b.parentElement!.querySelector('input')!.value = String(mix.t[id]);
    changed();
  });
  document.querySelectorAll<HTMLInputElement>('input[data-k]').forEach((i) => i.addEventListener('input', () => {
    (mix as unknown as Record<string, number>)[i.dataset.k!] = +i.value;
    changed();
  }));
  $<HTMLInputElement>('candy').addEventListener('input', (e) => {
    mix.cd = (e.target as HTMLInputElement).value;
    if (!mix.cc) { mix.cc = 2; document.querySelector<HTMLInputElement>('[data-k=cc]')!.value = '2'; }
    changed();
  });
  for (const k of ['m1', 'm2'] as const) {
    $(k).addEventListener('change', (e) => {
      mix[k] = (e.target as HTMLSelectElement).value;
      const lk = `${k}l` as 'm1l' | 'm2l';
      if (mix[k] !== 'none' && !mix[lk]) { mix[lk] = 20; document.querySelector<HTMLInputElement>(`[data-k=${lk}]`)!.value = '20'; }
      if (mix[k] !== 'none' && !mix.mic) { mix.mic = 2; document.querySelector<HTMLInputElement>('[data-k=mic]')!.value = '2'; }
      changed();
    });
  }
  $('batch').addEventListener('input', changed);
  $('mixName').addEventListener('input', changed);
  $('copyBtn').addEventListener('click', async () => {
    const b = $('copyBtn');
    try { await navigator.clipboard.writeText(copyText); b.textContent = 'Copied'; } catch { b.textContent = 'Copy blocked'; }
    setTimeout(() => (b.textContent = 'Copy recipe'), 1600);
  });

  $('printBtn').addEventListener('click', () => {
    const batch = Math.max(0, +$<HTMLInputElement>('batch').value || 0) || 1000;
    const details = {
      jobNumber: $<HTMLInputElement>('sheetJobNumber').value,
      vehiclePanels: $<HTMLInputElement>('sheetVehicle').value,
      paintSystem: $<HTMLInputElement>('sheetPaintSystem').value,
      technician: $<HTMLInputElement>('sheetTechnician').value,
    };
    const angleAnalysis = currentAngleAnalysis();
    $('printAngleNotice').textContent = printAngleAnalysis && !angleAnalysis
      ? 'Photo angle comparison omitted because the mix or toner calibration changed after matching. Run the photo match again to print an updated comparison.'
      : '';
    let sheetHtml = renderSheet(buildSheet(mix, cal, view.temp, batch, new Date(), details, angleAnalysis));
    // The 3D preview goes before the layer build-up, as a picture of the intended look.
    const shot = snapshotPreview();
    const shotHtml = shot ? `<figure class="ps-shot"><img src="${shot}" alt="3D preview of ${esc(mix.n)}"><figcaption>On-screen preview: a picture of the look, not a colour standard.</figcaption></figure>` : '';
    if (shotHtml) sheetHtml = sheetHtml.includes('<h2>Layer build-up</h2>') ? sheetHtml.replace('<h2>Layer build-up</h2>', shotHtml + '<h2>Layer build-up</h2>') : sheetHtml + shotHtml;
    // Job quantities and colour travel go before the application guide.
    const extra = usageHtml(applyJob(mix)) + travelHtml(mix, cal);
    $('printSheet').innerHTML = sheetHtml.includes('<h2>Application guide</h2>') ? sheetHtml.replace('<h2>Application guide</h2>', extra + '<h2>Application guide</h2>') : sheetHtml + extra;
    const pageSize = $<HTMLSelectElement>('printPageSize').value;
    let pageStyle = document.getElementById('printPageStyle') as HTMLStyleElement | null;
    if (!pageStyle) {
      pageStyle = document.createElement('style');
      pageStyle.id = 'printPageStyle';
      document.head.append(pageStyle);
    }
    pageStyle.textContent = `@page { size: ${pageSize} portrait; margin: 12mm; }`;
    try { window.print(); } catch { $('printBtn').textContent = 'Printing blocked here: open the app in its own tab'; }
  });

  $('presets').innerHTML = PRESETS.map((p, i) => `<button class="chip" type="button" data-i="${i}">${p.n}</button>`).join('');
  $('presets').onclick = (e) => { const b = (e.target as HTMLElement).closest('button'); if (b) load(PRESETS[+b.dataset.i!]); };
  $('saved').onclick = (e) => {
    const t = e.target as HTMLElement, d = t.closest<HTMLElement>('[data-del]');
    if (d) {
      const index = +d.dataset.del!;
      const [removed] = saved.splice(index, 1);
      if (!removed) return;
      storeSaved();
      showToast(`Deleted “${removed.n}”.`, {
        label: 'Undo',
        run: () => {
          if (saved.some((x) => x.n === removed.n)) return;
          saved.splice(Math.min(index, saved.length), 0, { ...removed, savedAt: Date.now() });
          storeSaved();
          $('mixBackupMsg').textContent = `Restored “${removed.n}”.`;
        },
      });
      return;
    }
    const b = t.closest<HTMLElement>('button[data-i]');
    if (b) load(saved[+b.dataset.i!]);
  };
  let savedTimer = 0;
  $('saveBtn').onclick = () => {
    const n = $<HTMLInputElement>('mixName').value.trim() || 'Untitled mix';
    const p: Mix = { ...structuredClone(mix), n, hex: linearToHex(finalColour(mix, cal).rgb), savedAt: Date.now() };
    const i = saved.findIndex((x) => x.n === n);
    if (i >= 0) saved[i] = p; else saved.unshift(p);
    storeSaved();
    const b = $('saveBtn');
    b.textContent = i >= 0 ? 'Updated' : 'Saved';
    window.clearTimeout(savedTimer);
    savedTimer = window.setTimeout(() => (b.textContent = 'Save'), 1600);
  };

  $('exportMixesBtn').onclick = () => {
    const blob = new Blob([serializeMixBackup(saved)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `koncept-paint-mixes-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    $('mixBackupMsg').textContent = `Exported ${saved.length} saved mix${saved.length === 1 ? '' : 'es'}.`;
  };
  $('importMixesBtn').onclick = () => $<HTMLInputElement>('mixImportFile').click();
  $<HTMLInputElement>('mixImportFile').addEventListener('change', async (event) => {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    try {
      if (file.size > 5_000_000) throw new Error('Backup files must be smaller than 5 MB.');
      const now = Date.now();
      const imported = parseMixBackup(await file.text()).map((m) => ({ ...m, savedAt: now }));
      saved = mergeMixes(saved, imported);
      storeSaved();
      $('mixBackupMsg').textContent = `Imported ${imported.length} mix${imported.length === 1 ? '' : 'es'}. Matching names were updated.`;
    } catch (error) {
      $('mixBackupMsg').textContent = error instanceof Error ? error.message : 'Could not read this backup.';
    } finally {
      input.value = '';
    }
  });

  drawSaved();
  load(PRESETS[0]);
}

/** Preview shape buttons; "Your car" appears once a model is loaded. */
export function refreshShapes() {
  const opts: Opt[] = [['panel', 'Test panel'], ['sphere', 'Sphere'], ['car', 'Car']];
  if (view.hasCar) opts.push(['custom', 'Real car']);
  seg('shapeSeg', opts, view, 'shape', () => booth?.setShape(view.shape));
}

export function attachBooth(b: Booth) {
  booth = b;
  booth.autoRotate = view.spin === 'on';
  update();
}
