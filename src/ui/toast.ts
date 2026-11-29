/** One short message at the bottom of the screen, optionally with an action such as Undo. */

let timer = 0;

export function showToast(text: string, action?: { label: string; run: () => void }, ms = 6000) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.append(el);
  }
  const host = el;
  host.replaceChildren();
  const message = document.createElement('span');
  message.textContent = text;
  host.append(message);
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chip';
    button.textContent = action.label;
    button.onclick = () => { hideToast(); action.run(); };
    host.append(button);
  }
  host.hidden = false;
  window.clearTimeout(timer);
  timer = window.setTimeout(hideToast, ms);
}

export function hideToast() {
  const el = document.getElementById('toast');
  if (el) el.hidden = true;
  window.clearTimeout(timer);
}
