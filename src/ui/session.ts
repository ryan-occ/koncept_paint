import { decodeShare, encodeShare, mixFingerprint, SHARE_PREFIX } from '../share.ts';
import type { Mix } from '../types.ts';
import { isMix } from './mix-backup.ts';
import { restoreMix } from './bench.ts';
import { showToast } from './toast.ts';
import { $, mix, onChange, storage } from './store.ts';

/**
 * The working mix between visits: an autosaved draft (so a reload or the idle lock never loses it),
 * undo/redo of every change, and share links that carry a mix in the URL fragment.
 */

const DRAFT_KEY = 'pbs-draft';
const HISTORY_LIMIT = 100;
const HISTORY_DELAY = 400;
const DRAFT_DELAY = 300;

const states: Mix[] = [];
let index = -1;
let restoring = false;
let historyTimer = 0;
let draftTimer = 0;

const current = (): Mix => structuredClone({ ...mix, n: $<HTMLInputElement>('mixName').value.trim() || 'Untitled mix' });

function saveDraft() {
  window.clearTimeout(draftTimer);
  storage.set(DRAFT_KEY, current());
}

/** Record the current mix as a new undo step, unless it matches the step we're on. */
function commit() {
  window.clearTimeout(historyTimer);
  historyTimer = 0;
  const now = current();
  if (index >= 0 && mixFingerprint(states[index]) === mixFingerprint(now)) { updateButtons(); return; }
  states.splice(index + 1);
  states.push(now);
  if (states.length > HISTORY_LIMIT) states.shift();
  index = states.length - 1;
  updateButtons();
}

function updateButtons() {
  const undo = document.getElementById('undoBtn') as HTMLButtonElement | null;
  const redo = document.getElementById('redoBtn') as HTMLButtonElement | null;
  if (undo) undo.disabled = index <= 0 && !historyTimer;
  if (redo) redo.disabled = index >= states.length - 1 || !!historyTimer;
}

function apply(target: Mix) {
  restoring = true;
  try { restoreMix(structuredClone(target)); } finally { restoring = false; }
  saveDraft();
  updateButtons();
}

export function undo() {
  if (historyTimer) commit();
  if (index <= 0) return;
  index--;
  apply(states[index]);
}

export function redo() {
  if (historyTimer) commit();
  if (index >= states.length - 1) return;
  index++;
  apply(states[index]);
}

/** Write the draft now, e.g. before the app locks. */
export function flushSession() {
  saveDraft();
}

export function shareUrl(value: Mix = current()) {
  return `${location.origin}${location.pathname}${SHARE_PREFIX}${encodeShare(value)}`;
}

/** Open a shared mix from the URL, or the draft from the last visit. Returns what was opened. */
function openStartupMix(): 'shared' | 'draft' | 'invalid-link' | null {
  if (location.hash.startsWith(SHARE_PREFIX)) {
    const shared = decodeShare(location.hash);
    // Drop the fragment so a reload opens the draft instead of the link again.
    history.replaceState(null, '', location.pathname + location.search);
    if (!shared) return 'invalid-link';
    restoreMix(shared);
    return 'shared';
  }
  const draft = storage.get<unknown>(DRAFT_KEY, null);
  if (isMix(draft)) {
    restoreMix(draft);
    return 'draft';
  }
  return null;
}

const typingText = (el: Element | null) => !!el && (el.matches('textarea, input:not([type]), input[type=text], input[type=search], input[type=number]') || (el as HTMLElement).isContentEditable);

export function initSession() {
  const opened = openStartupMix();
  if (opened === 'shared') showToast(`Opened the shared mix “${mix.n}”. Save it to keep it.`);
  if (opened === 'invalid-link') showToast('That share link is not a valid mix. Opened your last mix instead.');
  if (opened === 'invalid-link') {
    const draft = storage.get<unknown>(DRAFT_KEY, null);
    if (isMix(draft)) restoreMix(draft);
  }

  states.length = 0;
  states.push(current());
  index = 0;
  updateButtons();

  onChange(() => {
    window.clearTimeout(draftTimer);
    draftTimer = window.setTimeout(saveDraft, DRAFT_DELAY);
    if (restoring) return;
    window.clearTimeout(historyTimer);
    historyTimer = window.setTimeout(commit, HISTORY_DELAY);
    updateButtons();
  });
  // A share link opened in a tab that already shows the app only changes the fragment.
  window.addEventListener('hashchange', () => {
    if (!location.hash.startsWith(SHARE_PREFIX)) return;
    const shared = decodeShare(location.hash);
    history.replaceState(null, '', location.pathname + location.search);
    if (!shared) { showToast('That share link is not a valid mix.'); return; }
    restoreMix(shared);
    showToast(`Opened the shared mix “${mix.n}”. Save it to keep it.`);
  });
  window.addEventListener('pagehide', saveDraft);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveDraft(); });

  $('undoBtn').addEventListener('click', undo);
  $('redoBtn').addEventListener('click', redo);
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || typingText(document.activeElement)) return;
    const key = e.key.toLowerCase();
    if (key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if ((key === 'z' && e.shiftKey) || key === 'y') { e.preventDefault(); redo(); }
  });

  let shareTimer = 0;
  $('shareBtn').addEventListener('click', async () => {
    const button = $('shareBtn');
    const url = shareUrl();
    try {
      await navigator.clipboard.writeText(url);
      button.textContent = 'Link copied';
    } catch {
      button.textContent = 'Copy blocked';
      showToast('Copying was blocked. The link is in the address bar; copy it from there.', undefined, 9000);
      history.replaceState(null, '', url);
    }
    window.clearTimeout(shareTimer);
    shareTimer = window.setTimeout(() => (button.textContent = 'Share link'), 1600);
  });
}
