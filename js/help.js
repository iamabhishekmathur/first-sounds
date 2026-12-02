// The optional "answered with help" marker. Holding OK (keyboard or remote) or pressing and holding
// (touch, mouse) on an answer for about a second marks the round as helped and shows a small, calm
// hand for a moment. A normal press does exactly what it did before. The parent gate is a different
// control (the gear) and is never involved; a key held down repeats keydown, which is ignored.

import { h } from './ui.js';
import { isOK } from './tv.js';

export const HELP_HOLD_MS = 1000;

/**
 * el: an answer button. onHeld(via, pressAt) is called once the press has lasted HELP_HOLD_MS
 * ('pointer' or 'key'; pressAt: now() when it began). When it returns true for a pointer hold, the
 * click that follows the release is swallowed (the hold already answered).
 */
export function attachHelpHold(el, { now = () => performance.now(), onHeld, ms = HELP_HOLD_MS }) {
  let timer = null;
  let swallow = false;
  const end = () => { clearTimeout(timer); timer = null; };
  const begin = (via) => {
    end();
    swallow = false;
    const pressAt = now();
    timer = setTimeout(() => {
      timer = null;
      let answered = false;
      try { answered = onHeld(via, pressAt) === true; } catch { /* the marker is optional */ }
      if (answered && via === 'pointer') swallow = true;
    }, ms);
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || e.target.closest('.speaker')) return;
    begin('pointer');
  });
  for (const t of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(t, end);
  el.addEventListener('keydown', (e) => {
    if (e.target !== el || !isOK(e) || e.repeat) return; // a held key repeats keydown: only the first counts
    begin('key');
  });
  el.addEventListener('keyup', (e) => { if (isOK(e)) end(); });
  el.addEventListener('blur', end);
  // Registered before the screen's own click handler, so it runs first.
  el.addEventListener('click', (e) => {
    if (!swallow) return;
    swallow = false;
    e.stopImmediatePropagation();
  });
  return { cancel: end };
}

/** How long the "Marked: with help" confirmation stays (ms). */
export const HELPED_SHOW_MS = 2600;

/**
 * The confirmation on an answer marked as helped: the small hand and a short "Marked: with help"
 * label, so the grown-up can see the hold worked. It fades after a moment.
 */
export function showHelped(el) {
  if (!el || el.querySelector('.helped-mark')) return;
  const mark = h('span', { class: 'helped-mark', 'data-testid': 'helped-mark', role: 'status' },
    h('span', { class: 'helped-hand', 'aria-hidden': 'true' }, '🤝'),
    h('span', { class: 'helped-label', 'data-testid': 'helped-label' }, 'Marked: with help'));
  el.append(mark);
  setTimeout(() => mark.remove(), HELPED_SHOW_MS);
}

/** One line for the parent, used in Settings and in the parent menu. */
export function helpLine(tv) {
  return tv
    ? 'If your child needed help with an answer, hold OK on it for about a second: the round is marked "helped" (a small hand shows) and does not count as a quick answer. A normal press works as usual.'
    : 'If your child needed help with an answer, press and hold it (or hold OK on a keyboard) for about a second: the round is marked "helped" (a small hand shows) and does not count as a quick answer. A normal tap works as usual.';
}
