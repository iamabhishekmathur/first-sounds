// The choices' listening gate, shared by Hear it / See it rounds (js/game.js) and the Read it picture
// check (js/read-round.js). The rules and the numbers are in js/guess.js; this is the screen side:
//   - while the target sound plays, the choices are inert: a tap or OK does nothing;
//   - after a wrong tap: a cool-down (the choices dim a little and a small ear shows), the choices
//     reshuffle their places (a gentle slide, none under reduced motion) and, on the TV, focus goes
//     to the first choice;
//   - it remembers when the choices last became active, for quick-guess detection.
// Inert choices stay focusable (aria-disabled, not disabled), so the TV focus is never lost.

import { h } from './ui.js';
import { TV } from './tv.js';
import { playWaitMs, shuffleOrder } from './guess.js';

const reduced = () => !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const log = (entry) => { if (globalThis.__fsLog) globalThis.__fsLog.push({ ...entry, t: Date.now() }); };

/**
 * screen: the round's section (gets data-listen="play" | "cool" while inert); box: the element that
 * holds the choices; choices(): the choice elements; now(): the active clock; onActive(at): called
 * each time the choices become active again.
 */
export function createListenGate({ screen, box, choices, now, onActive = () => {} }) {
  let playing = 0; // sounds in flight (a replay may overlap the one before)
  let coolUntil = null; // wall-clock ms
  let coolTimer = null;
  let activeAt = now();
  let shuffles = 0;
  const ear = h('span', { class: 'listen-ear', 'aria-hidden': 'true', 'data-testid': 'listen-ear' }, '👂');
  box.append(ear);

  const inert = () => playing > 0 || coolUntil != null;
  function paint() {
    const state = coolUntil != null ? 'cool' : playing > 0 ? 'play' : '';
    if (state) screen.dataset.listen = state; else delete screen.dataset.listen;
    for (const el of choices()) {
      if (state) el.setAttribute('aria-disabled', 'true'); else el.removeAttribute('aria-disabled');
    }
  }
  function wake() {
    paint();
    if (inert()) return;
    activeAt = now();
    log({ type: 'active' });
    onActive(activeAt);
  }

  return {
    get inert() { return inert(); },
    get activeAt() { return activeAt; },
    get shuffles() { return shuffles; },
    /** The choices have just appeared (the Read it pictures): active from now, unless inert. */
    wake,
    /**
     * The choices are inert until `promise` (a sound playing) settles, or until the sound's length
     * plus a margin has passed (a blocked or silent sound never holds the round up). Returns a
     * promise that settles with it.
     */
    play(promise, durationMs) {
      playing += 1;
      paint();
      let done = false;
      return new Promise((resolve) => {
        const end = () => {
          if (done) return;
          done = true;
          clearTimeout(safety);
          playing = Math.max(0, playing - 1);
          wake();
          resolve();
        };
        const safety = setTimeout(end, playWaitMs(durationMs));
        Promise.resolve(promise).catch(() => {}).then(end);
      });
    },
    /** Inert for ms from now (the cool-down after a wrong tap). */
    coolDown(ms) {
      clearTimeout(coolTimer);
      coolUntil = Date.now() + ms;
      paint();
      coolTimer = setTimeout(() => { coolUntil = null; coolTimer = null; wake(); }, ms);
    },
    /** Everything stops (the round is answered): the choices are no longer dimmed. */
    stop() {
      clearTimeout(coolTimer);
      coolUntil = null;
      playing = 0;
      paint();
    },
    /** Moves the choices to new places (rng: the app's), with a gentle slide; TV focus to the first. */
    reshuffle(rng) {
      const els = choices();
      const order = shuffleOrder(els.length, rng);
      shuffles += 1;
      screen.dataset.shuffles = String(shuffles);
      const before = new Map(els.map((el) => [el, el.getBoundingClientRect()]));
      const next = order.map((i) => els[i]);
      for (const el of next) box.insertBefore(el, ear);
      screen.dataset.order = next.map((el) => el.dataset.word || el.dataset.sound || '').join(',');
      log({ type: 'shuffle', order: screen.dataset.order });
      if (!reduced()) {
        for (const el of next) {
          const a = before.get(el);
          const b = el.getBoundingClientRect();
          const dx = a.left - b.left;
          const dy = a.top - b.top;
          // Every card lifts a little, so a shuffle that leaves a card in place still shows.
          el.classList.remove('shuffling');
          el.style.transition = 'none';
          el.style.transform = `translate(${dx}px, ${dy}px)`;
        }
        void box.offsetWidth;
        for (const el of next) {
          el.style.transition = '';
          el.style.transform = '';
          el.classList.add('shuffling');
          setTimeout(() => el.classList.remove('shuffling'), 700);
        }
      }
      if (TV) next[0].focus({ preventScroll: true });
      return next;
    },
  };
}

/** The quiet acknowledgement of a right answer after a wrong tap: a soft check, no tone, no dance. */
export function quietCheck(el) {
  el.classList.add('quiet');
  if (!el.querySelector('.quiet-check')) el.append(h('span', { class: 'quiet-check', 'aria-hidden': 'true', 'data-testid': 'quiet-check' }, '✓'));
}
