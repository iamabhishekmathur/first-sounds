// Answer times. Pure: the time source is passed in (performance.now in the app, a fake in tests).
//
// The app keeps one "active" clock: it stops while the page is hidden or the parent area is open, so
// neither counts towards an answer time or towards a lesson's length. Each round has a timer on it:
//   shown    the round is on screen
//   start()  the child can first answer (Hear it and See it: the end of the first play of the target
//            sound; Read it: the pictures appear, after the stretched word and the fast version;
//            readiness: the question is shown). A press before that counts from `shown`.
//   finish() the right answer: { rt, replays, moves, interrupted }
// A round is interrupted when the page was hidden at any time during it, or when rt is over 60 s.

import { RT_INTERRUPT_MS } from './logic.js';

export { RT_INTERRUPT_MS };

/**
 * A clock that runs only while nothing pauses it. pause(key) / resume(key) nest by key ('hidden',
 * 'parent'), so the parent area and a hidden page can overlap. now() is in ms of active time.
 */
export function createActiveClock(source) {
  const keys = new Set();
  let pausedAt = null;
  let pausedTotal = 0;
  return {
    now() {
      const t = source();
      return t - pausedTotal - (pausedAt != null ? t - pausedAt : 0);
    },
    pause(key) {
      if (!keys.size) pausedAt = source();
      keys.add(key);
    },
    resume(key) {
      if (!keys.delete(key) || keys.size) return;
      if (pausedAt != null) pausedTotal += source() - pausedAt;
      pausedAt = null;
    },
    get paused() { return keys.size > 0; },
    isPaused(key) { return keys.has(key); },
  };
}

/**
 * clock: an active clock; hiddenSeq(): how many times the page has been hidden so far (a round
 * during which it changes was interrupted). seq0: the count when the round began (default: now).
 */
export function createRoundTimer(clock, hiddenSeq = () => 0, { seq0 = hiddenSeq() } = {}) {
  const shownAt = clock.now();
  let startAt = null;
  let replays = 0;
  let moves = 0;
  return {
    shownAt,
    get started() { return startAt != null; },
    get startAt() { return startAt; },
    start() { if (startAt == null) startAt = clock.now(); },
    replay() { replays += 1; },
    move() { moves += 1; },
    get replays() { return replays; },
    get moves() { return moves; },
    /** at: when the answer was pressed (active ms), default now. */
    finish(at = clock.now(), more = {}) {
      return measure({ shownAt, startAt, answerAt: at, replays: more.replays ?? replays, moves, hidden: hiddenSeq() !== seq0 });
    },
  };
}

/** The rules, as one pure function: rt from start (or shown), interruption by hiding or over 60 s. */
export function measure({ shownAt, startAt = null, answerAt, replays = 0, moves = 0, hidden = false }) {
  const from = startAt != null ? startAt : shownAt;
  const rt = Math.max(0, Math.round(answerAt - from));
  return { rt, replays, moves, interrupted: !!hidden || rt > RT_INTERRUPT_MS };
}

/** The fields stored on a round (or readiness result) for a measured answer. */
export function timingFields(m, helped = false) {
  const o = { rt: m.rt };
  if (m.replays) o.replays = m.replays;
  if (m.moves) o.moves = m.moves;
  if (helped) o.helped = 1;
  if (m.interrupted) o.interrupted = 1;
  return o;
}
