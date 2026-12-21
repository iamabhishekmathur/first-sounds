// Child screens: home, lessons (blocks of Hear it, See it, Read it and mixed review, with a wiggle
// break between blocks), the readiness bonus round, and "all done".
// Nothing on these screens needs reading; the one line of small text is a prompt for the parent.
// The lesson rules (blocks, breaks, timing) are pure functions in js/lesson.js; answer times are
// measured with js/timing.js on the app's active clock (hidden and parent-area time left out).

import { h, mount, setMode, holdGate, icon } from './ui.js';
import {
  planRound, recordRound, amendRound, readinessEligible, planReadiness, canPlay, maxLearningFor, maxNewFor, noteChoices,
} from './logic.js';
import * as audio from './audio.js';
import { newId, MAX_WRONG_TAPS, LESSON_DEFAULT } from './syncdoc.js';
import { TV, focusDefault } from './tv.js';
import { readingUnlock, planReading, READ_STAGE } from './reading.js';
import { renderReading } from './read-round.js';
import { createRoundTimer, timingFields } from './timing.js';
import { attachHelpHold, showHelped } from './help.js';
import {
  blockCount, nextBlock, stageFigures, mixStages, blockOver, lessonFraction, wiggleAt, effectiveLength, adaptLength,
  MINUTE_MS, BLOCK_MINUTES, BREAK_MS, READINESS_AT, IDLE_MINUTES, AWAY_MINUTES,
} from './lesson.js';
import { histOf, speedOk } from './rollup.js';
import {
  showCard, helpedCount, childName, cardLines, hintLine, listenFirstLine, celebrationAt, CELEBRATIONS, loadPrefs, savePrefs,
} from './grownup.js';
import {
  coolDownMs, isQuickGuess, guessState, noteGuessRound, listenFirstDue, notePause, requeue, dueItem, dropItem,
  LISTEN_FIRST_PLAYS, LISTEN_FIRST_GAP_MS,
} from './guess.js';
import { createListenGate, quietCheck } from './listen.js';

const RESOLVE_DELAY = 2200;
/** Stop on a touch screen is a press and hold of this long (a toddler's tap does nothing). */
export const STOP_HOLD_MS = 1000;
const TAP = TV ? 'choose' : 'tap'; // the parent prompt's verb: the TV has a remote, not a touch screen

/** How the parent prompt names each position mode ("…tap the picture that <phrase>."). */
export const POSITION_PHRASE = { start: 'starts with this sound', end: 'ends with this sound', anywhere: 'has this sound in it' };

/** Stage 3 for this app's state: { unlocked, ready, available, ... } (js/reading.js). */
export function readingState(app) {
  return readingUnlock({
    reading: app.reading && app.reading.data, progress: app.progress, recorded: app.recorded(),
    readiness: app.readiness, override: app.blendOverride,
  });
}

/** Lesson timing, with the test hooks ?minuteMs, ?breakMs and ?blockRounds (see js/app.js). */
function lessonTiming(app) {
  const o = app.lessonOpts || {};
  const minuteMs = o.minuteMs > 0 ? o.minuteMs : MINUTE_MS;
  return {
    blockMs: BLOCK_MINUTES * minuteMs,
    breakMs: o.breakMs >= 0 && o.breakMs != null ? o.breakMs : Math.round((BREAK_MS * minuteMs) / MINUTE_MS),
    blockRounds: o.blockRounds > 0 ? o.blockRounds : 0,
    // Not scaled by ?minuteMs (short test lessons must not count as idle): ?idleMs and ?awayMs.
    idleMs: o.idleMs > 0 ? o.idleMs : IDLE_MINUTES * MINUTE_MS,
    awayMs: o.awayMs > 0 ? o.awayMs : AWAY_MINUTES * MINUTE_MS,
  };
}

/** Played time and the share of the lesson done, as of active-clock time `at`. */
function playedAt(s, at) {
  const b = s.block;
  const cur = b && !s.inBreak ? Math.max(0, at - b.startActive) : 0;
  const ms = s.playedMs + cur;
  const t = s.timing;
  const frac = !b ? 0 : s.inBreak ? (b.i + 1) / s.count
    : lessonFraction({ index: b.i, count: s.count, elapsedMs: cur, blockMs: t.blockMs, rounds: b.rounds, blockRounds: t.blockRounds });
  return { actual: Math.round((ms / (t.blockMs / BLOCK_MINUTES)) * 10) / 10, frac: Math.round(Math.min(1, frac) * 100) / 100 };
}

/** The effective lesson length after a lesson ended (js/lesson.js adaptLength), saved and synced. */
function updateLength(app) {
  const res = adaptLength({ chosen: app.settings.lessonMinutes, adapt: app.lessonAdapt, lessons: app.sessions, now: Date.now() });
  if (!res.changed) return;
  app.lessonAdapt = res.adapt;
  app.save('adapt');
}

/** After the start found a lesson closed mid-way (now recorded as abandoned). */
export function updateLengthAfterAbandon(app) { updateLength(app); }

/** The lesson has ended (any way): its record is final, the device forgets it was playing. */
function closeLesson(app, s, ended, reason = null) {
  s.live = false;
  const r = s.record;
  r.ended = ended;
  if (reason) r.reason = reason;
  saveRecord(app, s);
  app.store?.setKV('lesson', null).catch(() => {});
  app.sync?.setLesson?.(false);
  if (r.rounds) updateLength(app);
  if (!app.sync?.enabled) app.rollUp?.(null); // without sync, roll up on the device alone
}

function figures(app) {
  return stageFigures({
    data: app.data, recorded: app.recorded(), progress: app.progress,
    reading: app.reading && app.reading.data, readingUnlocked: readingState(app).unlocked,
  });
}

/** The lesson record (one session) saved into app.sessions, once it has a round. */
function saveRecord(app, s) {
  const r = s.record;
  if (!r.rounds) return;
  const copy = { ...r, stages: [...r.stages], blocks: r.blocks.map((b) => ({ ...b })) };
  app.sessions = [...(app.sessions || []).filter((x) => x.id !== r.id), copy];
  app.save('sessions');
}

/**
 * Adds a played round to the lesson record and its block, and saves both with the progress.
 * info (rounds with choices): { id: the sound or word, guessed: a quick guess in it, pause: a
 * listen-first pause came first, again: it was an item coming back }. A right answer after a wrong
 * tap queues the item to come back later in the lesson (js/guess.js requeue: once per item); a
 * round with a quick guess moves the lesson towards a listen-first pause.
 */
function noteSessionRound(app, s, stage, firstTry, t, practised = false, info = null) {
  const r = s.record;
  r.rounds += 1;
  s.lastAnswerActive = app.clock.now();
  if (firstTry) r.correct += 1;
  if (practised) r.practised = (r.practised || 0) + 1;
  if (info) {
    r.gk = (r.gk || 0) + 1;
    if (info.guessed) r.guessed = (r.guessed || 0) + 1;
    if (info.pause) r.pauses = (r.pauses || 0) + 1;
    s.guess = noteGuessRound(s.guess, info.guessed);
    if (!firstTry && info.id != null) s.queue = requeue(s.queue, { stage, id: info.id, done: s.done + 1 });
  }
  r.end = Math.max(r.start, t);
  if (!r.stages.includes(stage)) r.stages = [...r.stages, stage].sort();
  s.done += 1;
  if (info && listenFirstDue(s.guess, s.done)) s.listenFirstNext = true;
  if (s.block) {
    s.block.rounds += 1;
    s.blockRec.rounds = s.block.rounds;
    s.blockRec.end = Math.max(s.blockRec.start, t);
  }
  // Kept up to date, so a lesson that is abandoned (or whose page is closed) has them as of its last answer.
  Object.assign(r, playedAt(s, s.lastAnswerActive));
  app.save('progress');
  saveRecord(app, s);
  // The bar moves on with a right first try; after a wrong tap it is left to its regular update.
  if (firstTry || practised || !info) updateBars(app);
}

/* ---------- the lesson progress bar ---------- */

function fraction(app, s) {
  if (!s || s.over) return 1;
  const b = s.block;
  if (!b) return 0;
  if (s.inBreak) return Math.min(1, (b.i + 1) / s.count);
  const t = s.timing;
  return lessonFraction({ index: b.i, count: s.count, elapsedMs: app.clock.now() - b.startActive, blockMs: t.blockMs, rounds: b.rounds, blockRounds: t.blockRounds });
}

function lessonBar(app, s) {
  const pct = Math.round(fraction(app, s) * 100);
  const marks = Array.from({ length: s.count - 1 }, (_, i) => h('span', { class: 'lesson-mark', style: `left:${(((i + 1) / s.count) * 100).toFixed(2)}%` }));
  return h('div', {
    class: 'lesson-bar', 'data-testid': 'lesson-bar', role: 'progressbar', 'aria-label': 'How far through the lesson',
    'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'data-blocks': String(s.count),
  }, h('span', { class: 'lesson-fill', style: `width:${pct}%` }), marks);
}

/** Moves every bar on screen to where the lesson is now (after a round, and every few seconds). */
function updateBars(app) {
  const s = app.session;
  if (!s || !s.record) return;
  const pct = Math.round(fraction(app, s) * 100);
  for (const el of document.querySelectorAll('#app .lesson-bar')) {
    el.setAttribute('aria-valuenow', String(pct));
    const fill = el.querySelector('.lesson-fill');
    if (fill) fill.style.width = `${pct}%`;
  }
}

let barTimer = null;
function tickBars(app) {
  if (barTimer) return;
  barTimer = setInterval(() => {
    if (checkAbandon(app)) return;
    if (!app.session || !app.session.live) { if (!app.suspended) { clearInterval(barTimer); barTimer = null; } return; }
    updateBars(app);
  }, 2000);
}

function topbar(app, s) {
  const gate = holdGate(() => app.go('parentMenu'));
  const bar = s && s.record ? lessonBar(app, s) : h('div', { class: 'lesson-bar-slot' });
  const right = s && s.live && !s.over ? stopButton(app) : h('span', { class: 'topbar-spacer' });
  return h('div', { class: 'topbar' }, gate, bar, right);
}

function prompt(text, ...extra) {
  return h('p', { class: 'prompt' }, text, ...extra);
}

/* ---------- Stop: a grown-up control on every lesson screen ---------- */

/**
 * The Stop button, top right, next to the progress bar. TV: reached with Up from the top row of the
 * game (never by Left/Right, never the first focus: js/tv.js), OK opens the Stop dialog. Touch: press
 * and hold for a second while a ring fills; a tap does nothing. A keyboard press (Enter) also opens it.
 */
function stopButton(app) {
  const ring = '<svg viewBox="0 0 40 40" aria-hidden="true" class="stop-ring"><circle class="stop-track" cx="20" cy="20" r="16"/><circle class="stop-fill" cx="20" cy="20" r="16"/><rect x="14" y="14" width="12" height="12" rx="2"/></svg>';
  const btn = h('button', {
    class: 'stop', type: 'button', 'data-testid': 'stop', 'data-nav-top': '',
    'aria-label': TV ? 'Stop the lesson (for grown-ups)' : 'Stop the lesson (for grown-ups): press and hold for 1 second',
    style: `--hold:${STOP_HOLD_MS}ms`,
  }, h('span', { class: 'stop-icon', html: ring }), h('span', { class: 'stop-label' }, 'Stop'));
  let timer = null;
  const cancel = () => { clearTimeout(timer); timer = null; btn.classList.remove('holding'); };
  btn.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    e.preventDefault();
    cancel();
    btn.classList.add('holding');
    timer = setTimeout(() => { timer = null; btn.classList.remove('holding'); openStop(app); }, STOP_HOLD_MS);
  });
  for (const t of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(t, cancel);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  // A tap or click (detail >= 1) does nothing: only the hold. OK on the remote or Enter on a keyboard
  // clicks with detail 0, and opens the dialog straight away.
  btn.addEventListener('click', (e) => { e.preventDefault(); if (e.detail === 0) openStop(app); });
  return h('div', { class: 'stop-wrap' }, btn, h('span', { class: 'stop-hint', 'aria-hidden': 'true' }, 'hold'));
}

/**
 * The Stop dialog, for the Stop button and the parent area's "End lesson now": "Tired / lost
 * interest" (counts as abandoned for the lesson length), "Interrupted" (does not), "Keep playing"
 * (where focus starts; Back does the same). The lesson clock, and with it the answer time, is paused
 * while it is open, and the lesson waits: the next round does not start until it closes.
 */
export function openStop(app) {
  const s = app.lesson();
  if (!s || !s.live || app.stopDialog) return false;
  const fromParent = app.suspended === s;
  app.clock.pause('stop');
  audio.stop();
  let closed = false;
  const close = () => {
    if (closed) return false;
    closed = true;
    dialog.remove();
    if (app.stopDialog === ctl) app.stopDialog = null;
    app.clock.resume('stop');
    return true;
  };
  const keep = () => {
    if (!close()) return;
    if (fromParent) { app.go('home'); return; } // back into the lesson
    if (s.pendingNext && alive(app, s)) { s.pendingNext = false; next(app, s); return; }
    if (TV) focusDefault();
  };
  const end = (reason) => {
    if (!close()) return;
    endLessonEarly(app, reason);
    if (fromParent) app.sync?.flush();
  };
  const ctl = { keep, end, dismiss: close };
  const big = (testid, label, onclick, extra = {}) => h('button', { class: `stop-choice ${testid}`, type: 'button', 'data-testid': testid, onclick, ...extra }, label);
  const dialog = h('div', {
    class: 'modal stop-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'stop-title', 'data-testid': 'stop-dialog',
    onkeydown: (e) => { if (!TV && e.key === 'Escape') { e.preventDefault(); keep(); } },
  },
  h('div', { class: 'stop-card' },
    h('h2', { id: 'stop-title' }, 'Stop the lesson?'),
    h('p', { class: 'stop-sub' }, 'Everything played so far is kept, and your child sees "all done".'),
    h('div', { class: 'stop-choices', 'data-testid': 'end-why' },
      big('end-tired', 'Tired / lost interest', () => end('tired')),
      big('end-interrupted', 'Interrupted', () => end('interrupted')),
      big('keep-playing', 'Keep playing', () => keep(), { 'data-autofocus': '' })),
    h('p', { class: 'stop-note' }, '"Interrupted" (a phone call, dinner) does not count towards shortening lessons.')));
  app.stopDialog = ctl;
  document.getElementById('app').append(dialog);
  const first = dialog.querySelector('[data-testid="keep-playing"]');
  first.focus({ preventScroll: true });
  return true;
}

/** The grown-up hint line on round screens (unless turned off in Settings on this device). */
export function grownupHint() {
  if (!loadPrefs().hints) return null;
  return h('p', { class: 'grownup-hint', 'data-testid': 'grownup-hint' }, h('span', { class: 'gh-tag' }, 'Grown-ups'), ' ', hintLine(TV));
}

export function home(app) {
  setMode('child');
  const playable = canPlay(app.data, app.recorded(), app.progress);
  if (!playable && TV) { tvWaiting(app); return; }
  const body = playable
    ? h('button', { class: 'big-play', type: 'button', 'aria-label': 'Play', 'data-testid': 'play', 'data-autofocus': TV, onclick: () => startSession(app) }, icon('play'))
    : h('div', { class: 'home-wait', 'aria-hidden': 'true' }, '🎙️');
  mount(h('section', { class: 'screen child home', 'data-screen': 'home' },
    topbar(app, null),
    h('div', { class: 'home-center' }, body),
    prompt(playable
      ? (TV ? 'Press OK together to start.' : 'Tap the big button together to start.')
      : 'Record the group 1 sounds first: hold the corner button for 2 seconds to open the parent area.')));
}

/** TV, before the synced recordings are there: a calm note for the parent instead of the games. */
function tvWaiting(app) {
  const synced = app.sync && app.sync.enabled;
  const bar = topbar(app, null);
  bar.querySelector('.gate').dataset.autofocus = '';
  mount(h('section', { class: 'screen child home tv-wait', 'data-screen': 'home', 'data-waiting': '1' },
    bar,
    h('div', { class: 'home-center' },
      h('div', { class: 'home-wait', 'aria-hidden': 'true' }, '🌱'),
      h('p', { class: 'tv-wait-text', 'data-testid': 'tv-waiting' }, synced
        ? 'The games start once the group 1 sounds are recorded. Record them on the iPad or laptop: they arrive here by themselves.'
        : 'Enter your family code to load your recordings.')),
    prompt('For the parent area, hold OK on the gear for 3 seconds.')));
}

/** Is the "For grown-ups" card due before this lesson (js/grownup.js)? */
function cardDue(app) {
  const p = loadPrefs();
  return showCard({ ...p, helped: helpedCount({ progress: app.progress, readiness: app.readiness, rollup: app.rollup }) });
}

/**
 * The "For grown-ups" card, before the first round of the first lessons on this device (or until
 * "helped" has been used 3 times): how to answer, how to mark help, how to stop. One button.
 */
function grownupCard(app) {
  setMode('child');
  app.session = null; // a finished lesson ("play again") is over: Back goes home from the card
  app.screen = 'card';
  const prefs = savePrefs({ shown: loadPrefs().shown + 1 });
  let off = false;
  const lines = cardLines({ tv: TV, name: childName(app.settings) });
  const never = h('button', {
    class: 'card-never', type: 'button', role: 'checkbox', 'aria-checked': 'false', 'data-testid': 'card-never',
    onclick: () => { off = !off; never.setAttribute('aria-checked', String(off)); },
  }, h('span', { class: 'card-box', 'aria-hidden': 'true' }), 'Don\'t show again');
  const start = h('button', {
    class: 'card-start', type: 'button', 'data-testid': 'card-start', 'data-autofocus': '',
    onclick: () => {
      if (off) savePrefs({ off: true });
      app.screen = 'home';
      startSession(app, { card: false });
    },
  }, 'Start lesson');
  const art = TV
    ? h('div', { class: 'card-art', 'aria-hidden': 'true' },
      h('span', { class: 'card-ok' }, h('span', { html: '<svg viewBox="0 0 64 64" class="card-ring"><circle cx="32" cy="32" r="28"/></svg>' }), 'OK'),
      h('span', { class: 'card-art-text' }, 'hold 1 s'), h('span', { class: 'card-hand' }, '🤝'),
      h('span', { class: 'card-stop' }, '▲ Up: ', h('span', { class: 'card-stop-pill' }, '■ Stop')))
    : h('div', { class: 'card-art', 'aria-hidden': 'true' },
      h('span', { class: 'card-pic' }, h('span', { html: '<svg viewBox="0 0 64 64" class="card-ring"><circle cx="32" cy="32" r="28"/></svg>' }), h('span', { class: 'card-pic-emoji' }, '🍎'), h('span', { class: 'card-finger' }, '👆')),
      h('span', { class: 'card-art-text' }, 'hold 1 s'), h('span', { class: 'card-hand' }, '🤝'),
      h('span', { class: 'card-stop' }, 'hold ', h('span', { class: 'card-stop-pill' }, '■ Stop')));
  mount(h('section', { class: 'screen child grownup-card', 'data-screen': 'grownup-card', 'data-shown': String(prefs.shown) },
    h('div', { class: 'card-body' },
      h('h1', {}, 'For grown-ups'),
      art,
      h('ol', { class: 'card-lines' }, lines.map((l) => h('li', {}, l))),
      h('div', { class: 'card-actions' }, start, never))));
}

export function startSession(app, { card = true } = {}) {
  // This runs inside the tap, which is what unlocks audio and speech on iPad Safari.
  audio.unlock();
  if (card && cardDue(app)) { grownupCard(app); return; }
  // The effective length: the parent's choice, shortened while lessons keep stopping early.
  const minutes = effectiveLength(app.settings.lessonMinutes || LESSON_DEFAULT, app.lessonAdapt);
  const now = Date.now();
  const s = {
    minutes, count: blockCount(minutes), timing: lessonTiming(app), live: true, over: false,
    playedMs: 0, lastAnswerActive: app.clock.now(), lastInput: app.clock.now(),
    block: null, blockRec: null, inBreak: false, done: 0, mixTurn: 0,
    lastId: null, lastWord: null, lastWordId: null, recent: [], newCount: { 1: 0, 2: 0, 3: 0 }, pendingNext: false,
    maxLearning: maxLearningFor(minutes), maxNew: maxNewFor(minutes),
    readinessDone: false, timer: null, resume: null,
    guess: guessState(), listenFirstNext: false, queue: null,
  };
  // The lesson record for the parent's Tracker: one session, with its blocks. Saved from its first
  // played round on, and updated after every round; it is pushed with the progress at block ends.
  // ft: its block histograms hold right-first-time answers only (see blockHist).
  s.record = { id: newId(), d: app.today(), start: now, end: now, stages: [], rounds: 0, correct: 0, minutes, blocks: [], actual: 0, frac: 0, ft: 1 };
  app.session = s;
  // Remembered on this device until the lesson ends: if the page is closed meanwhile, the next start
  // records the lesson as abandoned (at its last answer).
  app.store?.setKV('lesson', { id: s.record.id }).catch(() => {});
  app.sync?.setLesson?.(true);
  tickBars(app);
  startBlock(app, s);
}

function alive(app, s) { return app.session === s; }

/** Pauses the lesson while the parent area is open (the gate). The round waits where it was. */
export function suspendLesson(app) {
  const s = app.session;
  if (!s || !s.live) return false;
  app.suspended = s;
  app.session = null;
  app.clock.pause('parent');
  return true;
}

/** Back from the parent area into the lesson: the same round (or the next one). */
export function resumeLesson(app) {
  const s = app.suspended;
  if (!s) return false;
  app.suspended = null;
  app.clock.resume('parent');
  app.session = s;
  app.screen = 'lesson';
  const go = s.resume || (() => next(app, s));
  s.resume = null;
  go();
  return true;
}

/**
 * "End lesson now" (parent menu): everything played is kept, and the child sees "all done".
 * reason: 'tired' (tired or lost interest: counts like an abandoned lesson for the lesson length)
 * or 'interrupted' (a phone call, dinner: does not count).
 */
export function endLessonEarly(app, reason = 'interrupted') {
  const s = app.suspended || app.session;
  if (!s || !s.live) return false;
  app.suspended = null;
  if (app.clock.isPaused('parent')) app.clock.resume('parent');
  app.session = s;
  app.screen = 'lesson';
  const now = Date.now();
  if (s.blockRec) s.blockRec.end = Math.max(s.blockRec.start, now);
  s.record.end = Math.max(s.record.end, now);
  Object.assign(s.record, playedAt(s, app.clock.now()));
  closeLesson(app, s, 'early', reason === 'tired' ? 'tired' : 'interrupted');
  done(app, s);
  return true;
}

/**
 * Abandoned: no input for 5 minutes, or the page hidden for more than 10. Recorded at the last
 * answer (its time, played minutes and share), and the child screen goes quietly back home.
 */
export function abandonLesson(app) {
  const s = app.suspended || app.session;
  if (!s || !s.live) return false;
  app.suspended = null;
  if (app.clock.isPaused('parent')) app.clock.resume('parent');
  closeLesson(app, s, 'abandoned');
  app.session = null;
  app.go(document.body.dataset.mode === 'child' ? 'home' : app.screen); // quietly home (or the parent page, redrawn)
  app.sync?.flush?.('lesson');
  return true;
}

/** Called every few seconds and when the page comes back: is the lesson idle or long away? */
export function checkAbandon(app, { awayMs = 0 } = {}) {
  const s = app.suspended || app.session;
  if (!s || !s.live) return false;
  const t = s.timing;
  if (awayMs > t.awayMs) return abandonLesson(app);
  if (app.session === s && !s.inBreak && app.clock.now() - s.lastInput > t.idleMs) return abandonLesson(app);
  return false;
}

/** Any press or key during a lesson (it is not idle). */
export function noteInput(app) {
  const s = app.session;
  if (s && s.live) s.lastInput = app.clock.now();
}

function startBlock(app, s) {
  if (!alive(app, s)) return;
  s.inBreak = false;
  const b = nextBlock({ stages: figures(app), prev: s.block ? s.block.stage : null, count: s.count });
  if (!b) { finishEmpty(app, s); return; }
  const i = s.block ? s.block.i + 1 : 0;
  s.block = { ...b, i, startActive: app.clock.now(), rounds: 0 };
  const now = Date.now();
  s.blockRec = { i, stage: b.stage, start: now, end: now, rounds: 0 };
  s.record.blocks.push(s.blockRec);
  next(app, s);
}

/** The block's answer times as a histogram (for "answer time through the lesson", kept with the lesson). */
function blockHist(app, s) {
  const b = s.blockRec;
  const rts = [];
  for (const st of ['s1', 's2', 's3']) {
    for (const hist of Object.values(app.progress[st] || {})) {
      for (const r of hist) {
        // Right first time only (never a round with a wrong tap or a guess), like every speed figure.
        if (r && r.ses === s.record.id && r.t >= b.start && r.t <= Date.now() && speedOk(r)) rts.push(r.rt);
      }
    }
  }
  const h = histOf(rts);
  let last = h.length - 1;
  while (last >= 0 && !h[last]) last--;
  return h.slice(0, last + 1);
}

/** Nothing can be played: "all done" if the lesson had rounds, else back home. */
function finishEmpty(app, s) {
  if (s.done) { closeLesson(app, s, 'completed'); done(app, s); return; }
  closeLesson(app, s, 'abandoned');
  app.go('home');
}

function endBlock(app, s) {
  const now = Date.now();
  s.playedMs += Math.max(0, app.clock.now() - s.block.startActive);
  s.inBreak = true; // the block is over (a break, or the end)
  s.blockRec.h = blockHist(app, s);
  s.blockRec.end = Math.max(s.blockRec.start, now);
  s.record.end = Math.max(s.record.end, now);
  if (s.block.i + 1 >= s.count) {
    Object.assign(s.record, { actual: playedAt(s, app.clock.now()).actual, frac: 1 });
    closeLesson(app, s, 'completed');
    done(app, s);
    return;
  }
  saveRecord(app, s);
  app.sync?.flush?.('block'); // one push per block: see js/sync.js
  wiggleBreak(app, s);
}

function next(app, s) {
  if (!alive(app, s)) return;
  if (app.stopDialog) { s.pendingNext = true; return; } // the Stop dialog is open: wait for it
  s.resume = null;
  s.timer = null;
  const b = s.block;
  const t = s.timing;
  if (blockOver({ elapsedMs: app.clock.now() - b.startActive, blockMs: t.blockMs, rounds: b.rounds, blockRounds: t.blockRounds })) {
    endBlock(app, s);
    return;
  }
  if (!s.readinessDone && fraction(app, s) >= READINESS_AT) {
    // The readiness bonus round, at most once a day, inside a block; it is not one of its rounds.
    s.readinessDone = true;
    if (readinessEligible({ data: app.data, recorded: app.recorded(), progress: app.progress, results: app.readiness, today: app.today() })) {
      readiness(app, s);
      return;
    }
  }
  // An item answered right only after a wrong tap comes back, a few rounds later, when this block
  // may play its stage.
  const due = dueItem(s.queue, s.done, b.stage === 'mix' ? mixStages(figures(app)) : [b.stage]);
  if (due) {
    s.queue = dropItem(s.queue, due);
    if (playStage(app, s, due.stage, false, due.id)) return;
  }
  let stage = b.stage;
  if (stage === 'mix') {
    const turn = mixStages(figures(app));
    stage = turn.length ? turn[s.mixTurn++ % turn.length] : 1;
  }
  if (playStage(app, s, stage, b.review)) return;
  // Nothing to play in that stage just now (for example only new words left and this lesson's
  // share used): another stage instead.
  for (const other of [2, 1, 3]) if (other !== stage && playStage(app, s, other, false)) return;
  finishEmpty(app, s);
}

function playStage(app, s, stage, review, forceId = null) {
  const more = { review, recent: s.recent, maxLearning: s.maxLearning, maxNew: s.maxNew, forceId };
  if (stage === READ_STAGE) {
    if (!readingState(app).unlocked) return false;
    const plan = planReading({
      reading: app.reading.data, progress: app.progress, recorded: app.recorded(), rng: app.rng,
      newThisSession: s.newCount[3], lastId: s.lastWordId, ...more,
    });
    if (!plan) return false;
    if (plan.reason === 'new') s.newCount[3] += 1;
    if (forceId) plan.again = true;
    s.lastWordId = plan.word.id;
    s.recent.push(plan.word.id);
    const ctx = {
      alive: () => alive(app, s),
      topbar: () => topbar(app, s),
      hint: () => grownupHint(),
      next: () => next(app, s),
      noteRound: (firstTry, t, practised, info) => noteSessionRound(app, s, READ_STAGE, firstTry, t, practised, info),
      rng: () => app.rng(),
    };
    const show = () => { s.resume = show; renderReading(app, s, plan, ctx); };
    show();
    return true;
  }
  const round = planRound({
    data: app.data, recorded: app.recorded(), progress: app.progress, rng: app.rng,
    lastId: s.lastId, lastWord: s.lastWord, newCount: s.newCount, stage, rotation: app.picRotation, ...more,
  });
  if (!round) return false;
  if (forceId) round.again = true;
  // Picture rotation and choice sets, kept for the page's life (so across lessons on the TV).
  app.picRotation = noteChoices(app.picRotation, round.target.id, round.choices);
  if (round.reason === 'new') s.newCount[round.stage] += 1;
  s.lastId = round.target.id;
  s.recent.push(round.target.id);
  const answer = round.choices.find((c) => c.correct);
  s.lastWord = answer.word || null;
  renderRound(app, s, round);
  return true;
}

/** Taps on the screen beside the answers count as "moves" (like D-pad moves on the TV). */
function countStrayTaps(screen, s, answers) {
  screen.addEventListener('pointerdown', (e) => {
    if (!s.timer || !(e.target instanceof Element)) return;
    if (e.target.closest(`${answers}, [data-testid="replay"], .gate, .stop-wrap, .speaker`)) return;
    s.timer.move();
  });
}

function renderRound(app, s, round) {
  setMode('child');
  const rec = app.recordings.get(round.target.id);
  const speak = (w) => audio.speakWord(w, app.settings.speakWords);
  const timer = createRoundTimer(app.clock, () => app.hiddenSeq);
  s.timer = timer;
  let wrongs = 0;
  let guesses = 0; // wrong taps within QUICK_GUESS_MS of the choices becoming active (js/guess.js)
  const wrongTaps = []; // what was tapped wrongly, for the Tracker's mix-ups
  let resolved = false;
  let answer = null; // { id, pressAt, helped } once answered
  // A listen-first pause before the choices (after rounds of quick guesses): the sound twice, then the choices.
  let pause = !!s.listenFirstNext;
  let pausing = false;
  if (pause) { s.listenFirstNext = false; s.guess = notePause(s.guess, s.done); }
  // The answer window opens at the end of the first play of the target sound (rt counts from there).
  let firstPlay = false;
  const playTarget = (delay = 0) => gate.play(
    (delay ? new Promise((r) => setTimeout(r, delay)) : Promise.resolve()).then(() => (alive(app, s) ? audio.playRecording(rec) : null)),
    (rec && rec.durationMs ? rec.durationMs : 0) + delay,
  );
  const playFirst = (delay = 0) => {
    if (firstPlay) return false;
    firstPlay = true;
    playTarget(delay).then(() => timer.start());
    return true;
  };
  const replay = () => {
    if (pausing) return;
    if (playFirst()) return;
    if (!resolved) timer.replay();
    playTarget();
  };

  const choiceEls = round.choices.map((ch) => {
    const inner = ch.kind === 'word'
      ? [h('span', { class: 'emoji', 'aria-hidden': 'true' }, ch.emoji)]
      : [h('span', { class: 'letter' }, ch.grapheme)];
    const el = h('button', {
      class: `choice choice-${ch.kind}`, type: 'button',
      'data-sound': ch.soundId, 'data-word': ch.word || null,
      'aria-label': ch.kind === 'word' ? ch.word : `letter ${ch.grapheme}`,
    }, ...inner);
    if (ch.kind === 'word' && app.settings.speakWords) {
      const sp = h('span', {
        class: 'speaker', role: 'button', 'aria-label': `say ${ch.word}`, 'data-testid': 'say-word',
        tabindex: TV ? '0' : null, 'data-nav-explicit': TV,
        onpointerdown: (e) => e.stopPropagation(),
        onclick: (e) => { e.stopPropagation(); speak(ch.word); },
      }, icon('speaker'));
      el.append(sp);
      if (TV) { el.__nav = { down: sp }; sp.__nav = { up: el }; } // on the remote: Down from a picture to its speaker
    }
    // Hold for about a second on the right answer: "answered with help" (before the click handler).
    attachHelpHold(el, { now: () => app.clock.now(), onHeld: (via, pressAt) => onHeld(el, ch, pressAt) });
    el.addEventListener('click', () => onTap(el, ch));
    return el;
  });
  const choicesBox = h('div', { class: `choices n${choiceEls.length}` }, choiceEls);

  function onHeld(el, ch, pressAt) {
    if (!ch.correct || !alive(app, s)) return false;
    if (!resolved) { if (gate.inert || pausing) return false; onTap(el, ch, { helped: true, at: pressAt }); return true; }
    // Already answered by this same press (OK on the remote answers on the way down): mark it.
    if (answer && !answer.helped && answer.pressAt >= pressAt) {
      answer.helped = true;
      app.progress = amendRound(app.progress, round.stage, round.target.id, answer.id, { helped: 1 });
      app.save('progress');
      showHelped(el);
      return true;
    }
    return false;
  }

  function onTap(el, ch, how = {}) {
    if (!alive(app, s)) return;
    if (resolved) { if (ch.kind === 'word') speak(ch.word); return; }
    // While the sound plays, during a cool-down and during a listen-first pause, a tap does nothing
    // (and is not a wrong tap).
    if (gate.inert || pausing) return;
    const at = how.at ?? app.clock.now();
    if (ch.correct) {
      resolved = true;
      gate.stop();
      const first = wrongs === 0;
      const m = timer.finish(at);
      s.timer = null;
      const extra = { id: newId(), t: Date.now(), ses: s.record.id, ...timingFields(m, how.helped), nc: round.choices.length };
      if (wrongTaps.length) extra.wrong = wrongTaps;
      if (guesses) extra.guesses = guesses;
      if (pause) extra.lf = 1;
      if (round.again) extra.again = 1;
      answer = { id: extra.id, pressAt: at, helped: !!how.helped };
      app.progress = recordRound(app.progress, round.stage, round.target.id, first, app.today(), extra);
      noteSessionRound(app, s, round.stage, first, extra.t, false, { id: round.target.id, guessed: guesses > 0, pause, again: !!round.again });
      if (how.helped) showHelped(el);
      screen.classList.add('resolved');
      screen.dataset.rt = String(m.rt);
      if (first) {
        // Right first time: the full happy response.
        el.classList.add('happy');
        audio.tone('happy');
      } else {
        // Right after a wrong tap: a quiet check, no tone; the item comes back later in the lesson.
        screen.dataset.late = '1';
        quietCheck(el);
      }
      if (ch.kind === 'word') setTimeout(() => alive(app, s) && speak(ch.word), 500);
      setTimeout(() => next(app, s), RESOLVE_DELAY);
      return;
    }
    wrongs += 1;
    if (isQuickGuess({ wrong: true, at, activeAt: gate.activeAt })) {
      guesses += 1;
      screen.dataset.guesses = String(guesses);
    }
    if (wrongTaps.length < MAX_WRONG_TAPS) {
      const tap = ch.kind === 'word' ? { w: ch.word } : { g: ch.grapheme };
      if (ch.soundId) tap.s = ch.soundId;
      wrongTaps.push(tap);
    }
    screen.dataset.wrongs = String(wrongs);
    el.classList.remove('wiggle');
    void el.offsetWidth; // restart the animation
    el.classList.add('wiggle');
    // No answer is ever shown: the sound plays again, the choices move to new places, and there is
    // a short cool-down (longer with each wrong tap) while the sound is heard.
    gate.coolDown(coolDownMs(wrongs));
    setTimeout(() => alive(app, s) && !resolved && playTarget(), 250);
    setTimeout(() => {
      if (!alive(app, s) || resolved) return;
      el.classList.remove('wiggle');
      gate.reshuffle(app.rng);
    }, reducedMotion() ? 0 : 520);
  }

  let lead;
  let text;
  if (round.mode === 'see-letter') {
    lead = h('button', {
      class: 'lead-letter', type: 'button', 'data-testid': 'replay', 'aria-label': 'hear the sound',
      onclick: () => { lead.classList.remove('invite'); replay(); },
    }, h('span', { class: 'letter' }, round.target.graphemes[0]));
    lead.classList.add('invite');
    text = `${TV ? 'Press OK on the letter' : 'Tap the letter'} to hear it, then find the picture that ${POSITION_PHRASE[round.position] || POSITION_PHRASE.start}.`;
  } else {
    lead = h('button', {
      class: 'replay', type: 'button', 'data-testid': 'replay', 'aria-label': 'hear the sound again',
      onclick: () => replay(),
    }, icon('speaker'));
    text = round.mode === 'hear'
      ? `Listen, then ${TAP} the picture that ${POSITION_PHRASE[round.position] || POSITION_PHRASE.start}.`
      : `Listen, then ${TAP} the letter that makes this sound.`;
  }

  const playArea = h('div', { class: 'play-area' }, h('div', { class: 'lead' }, lead), choicesBox);
  const promptArea = h('div', { class: 'prompt-area' }, prompt(text), grownupHint());
  const screen = h('section', {
    class: `screen child round mode-${round.mode}`,
    'data-screen': 'round', 'data-stage': String(round.stage), 'data-mode': round.mode, 'data-target': round.target.id,
    'data-position': round.position, 'data-choices': String(choiceEls.length),
  },
  topbar(app, s), playArea, promptArea);
  if (round.again) screen.dataset.again = '1';
  const gate = createListenGate({
    screen, box: choicesBox, choices: () => choiceEls, now: () => app.clock.now(),
    onActive: () => { if (firstPlay && !pausing) { timer.start(); screen.dataset.ready = '1'; } },
  });
  if (round.mode === 'see-letter') screen.dataset.ready = '1'; // nothing plays until the letter is pressed
  countStrayTaps(screen, s, '.choice, .lead-letter');

  /**
   * The listen-first pause: a calm big ear, the target sound twice, then the choices come back.
   * Nothing to press; the time is not part of the answer time (the timer starts after it). A Stop
   * dialog or the parent area holds it where it is.
   */
  async function listenFirst() {
    pausing = true;
    firstPlay = true; // the pause is the first play
    screen.dataset.pause = '1';
    playArea.classList.add('lf');
    const card = h('div', { class: 'listen-first', 'data-testid': 'listen-first', role: 'status', 'aria-label': 'Listen first' },
      h('span', { class: 'lf-ear', 'aria-hidden': 'true' }, '👂'));
    playArea.append(card);
    // The grown-up line (unless grown-up hints are turned off on this device).
    const line = loadPrefs().hints ? h('p', { class: 'grownup-hint lf-hint', 'data-testid': 'listen-first-hint' },
      h('span', { class: 'gh-tag' }, 'Grown-ups'), ' ', listenFirstLine(childName(app.settings))) : h('span');
    promptArea.append(line);
    log({ type: 'listen-first', target: round.target.id });
    const held = () => !alive(app, s) || app.stopDialog;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < LISTEN_FIRST_PLAYS; i++) {
      await wait(i ? LISTEN_FIRST_GAP_MS : 500);
      while (held()) { if (!app.lesson() || (app.lesson() !== s)) return; await wait(300); }
      await playTarget();
    }
    await wait(400);
    while (held()) { if (app.lesson() !== s) return; await wait(300); }
    pausing = false;
    delete screen.dataset.pause;
    playArea.classList.remove('lf');
    card.remove();
    line.remove();
    timer.start(); // the answer time starts now: the pause is not counted
    screen.dataset.ready = '1';
    log({ type: 'active' });
    if (TV) choiceEls[0].focus({ preventScroll: true });
  }

  mount(screen);
  // The choices are inert from the start until the first play has ended (it starts after a moment).
  if (pause && rec) listenFirst();
  else if (round.mode !== 'see-letter') playFirst(350);

  // Back from the parent area: the same round, with its sound again (the time away is not counted).
  s.resume = () => {
    if (resolved) { next(app, s); return; }
    setMode('child');
    s.timer = timer;
    mount(screen);
    if (pausing) return; // the listen-first pause carries on where it was
    if (round.mode !== 'see-letter') { if (firstPlay) playTarget(350); else playFirst(350); }
  };
}

const reducedMotion = () => !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const log = (entry) => { if (globalThis.__fsLog) globalThis.__fsLog.push({ ...entry, t: Date.now() }); };

/* ---------- wiggle break between blocks ---------- */

let wiggleTurn = null;

function wiggleBreak(app, s) {
  setMode('child');
  s.inBreak = true;
  if (wiggleTurn == null) wiggleTurn = Math.floor(app.rng() * 1000);
  const w = wiggleAt(wiggleTurn++);
  const total = s.timing.breakMs;
  const from = app.clock.now();
  let gone = false;
  const secs = h('span', { class: 'break-secs', 'data-testid': 'break-secs' }, String(Math.ceil(total / 1000)));
  const ring = h('span', { class: 'break-ring', 'aria-hidden': 'true', style: '--left:1' });
  const go = () => {
    if (gone || !alive(app, s)) return;
    gone = true;
    clearInterval(tick);
    startBlock(app, s);
  };
  const skip = h('button', {
    class: 'break-skip', type: 'button', 'data-testid': 'break-skip', 'data-autofocus': TV,
    'aria-label': `Wiggle break: ${w.text} ${TV ? 'Press OK' : 'Tap'} to carry on.`, onclick: go,
  }, h('span', { class: 'break-pic', 'aria-hidden': 'true' }, w.emoji), ring, secs);
  // While the Stop dialog is open the countdown is paused (the active clock), and it never moves on.
  const screen = h('section', { class: 'screen child wiggle-break', 'data-screen': 'break', 'data-block': String(s.block.i) },
    topbar(app, s),
    h('div', { class: 'break-center' }, skip),
    h('p', { class: 'prompt break-prompt', 'data-testid': 'break-prompt' }, h('strong', {}, 'Wiggle break! '), w.text, ` ${TV ? 'Press OK' : 'Tap'} to carry on.`));
  // A tap anywhere but the gear carries on too.
  screen.addEventListener('click', (e) => { if (e.target instanceof Element && !e.target.closest('.gate, .stop-wrap')) go(); });
  mount(screen);
  const tick = setInterval(() => {
    if (!alive(app, s)) { clearInterval(tick); return; }
    const left = Math.max(0, total - (app.clock.now() - from));
    secs.textContent = String(Math.ceil(left / 1000));
    ring.style.setProperty('--left', total ? (left / total).toFixed(3) : '0');
    if (left <= 0) go();
  }, total > 4000 ? 250 : 50);
  if (w.sound && app.recordings.has(w.sound)) setTimeout(() => alive(app, s) && !gone && audio.playRecording(app.recordings.get(w.sound)), 700);
  s.resume = () => { gone = true; clearInterval(tick); startBlock(app, s); }; // back from the parent area: carry on
}

/* ---------- readiness bonus round ---------- */

function readiness(app, s) {
  setMode('child');
  const plan = planReadiness(app.data, app.rng);
  const { a, b } = plan.pair;
  const word = (order) => (order === 'ab' ? a.name + b.name : b.name + a.name);
  const pic = (x) => h('span', { class: 'ready-pic', 'aria-label': x.name }, x.emoji);
  const pairEls = (order) => (order === 'ab' ? [pic(a), pic(b)] : [pic(b), pic(a)]);

  // Phase 1: show a then b; the parent slides the child's finger left to right.
  let advanced = false;
  const track = h('div', { class: 'ready-track', 'data-testid': 'ready-track' }, ...pairEls('ab'));
  const arrow = h('div', { class: 'ready-arrow', 'aria-hidden': 'true' }, icon('arrow'));
  const goPhase2 = () => {
    if (advanced || !alive(app, s)) return;
    advanced = true;
    track.classList.add('swiped');
    audio.tone('soft');
    setTimeout(() => phase2(), 700);
  };
  let startX = null;
  track.addEventListener('pointerdown', (e) => { startX = e.clientX; track.setPointerCapture?.(e.pointerId); });
  track.addEventListener('pointermove', (e) => {
    if (startX == null) return;
    const dx = e.clientX - startX;
    track.style.setProperty('--slide', `${Math.max(0, Math.min(1, dx / track.clientWidth))}`);
    if (dx > track.clientWidth * 0.35) goPhase2();
  });
  const endSlide = () => { startX = null; };
  track.addEventListener('pointerup', endSlide);
  track.addEventListener('pointercancel', endSlide);
  if (TV) {
    // No finger to slide on the TV: the parent points along the pictures, then presses OK.
    track.setAttribute('role', 'button');
    track.setAttribute('tabindex', '0');
    track.setAttribute('aria-label', `${word('ab')}: press OK`);
    track.dataset.autofocus = '';
    track.addEventListener('click', goPhase2);
  }

  mount(h('section', { class: 'screen child readiness', 'data-screen': 'readiness', 'data-phase': '1' },
    topbar(app, s),
    h('div', { class: 'ready-area' }, track, arrow),
    TV
      ? prompt(`Point at each picture from left to right and say: this is ${word('ab')}. Then press OK.`)
      : prompt(`Slide a finger left to right and say: this is ${word('ab')}.`,
        ' ', h('button', { class: 'prompt-link', type: 'button', onclick: goPhase2 }, 'next'))));

  function phase2() {
    if (!alive(app, s)) return;
    let answered = false;
    let result = null; // { id, pressAt, helped }
    // The answer time counts from when the question is shown.
    const timer = createRoundTimer(app.clock, () => app.hiddenSeq);
    timer.start();
    s.timer = timer;
    const choose = (row, order, how = {}) => {
      if (answered || !alive(app, s)) return;
      answered = true;
      const at = how.at ?? app.clock.now();
      const m = timer.finish(at);
      s.timer = null;
      const id = newId();
      result = { id, pressAt: at, helped: !!how.helped };
      const correct = order === plan.ask;
      const res = {
        id, d: app.today(), pair: `${a.name}+${b.name}`, asked: word(plan.ask), chose: word(order), correct, at: Date.now(),
        ...timingFields(m, how.helped),
      };
      // A wrong answer this soon after the question is a quick guess (js/guess.js).
      if (isQuickGuess({ wrong: !correct, at, activeAt: timer.startAt ?? timer.shownAt })) res.guess = 1;
      app.readiness = [...app.readiness, res];
      app.save('readiness');
      // One try: the happy response only for the right answer; otherwise the same quiet check as a
      // late answer (nothing scary, and the lesson moves on).
      if (correct) { row.classList.add('happy'); audio.tone('happy'); } else quietCheck(row);
      if (how.helped) showHelped(row);
      setTimeout(() => next(app, s), 1800);
    };
    const rows = plan.rows.map((order) => {
      const row = h('button', {
        class: 'ready-row', type: 'button', 'data-order': order, 'aria-label': word(order), 'data-autofocus': TV && order === plan.rows[0],
      }, ...pairEls(order));
      attachHelpHold(row, {
        now: () => app.clock.now(),
        onHeld: (via, pressAt) => {
          if (!alive(app, s)) return false;
          if (!answered) { choose(row, order, { helped: true, at: pressAt }); return true; }
          if (result && !result.helped && result.pressAt >= pressAt) {
            result.helped = true;
            app.readiness = app.readiness.map((r) => (r.id === result.id ? { ...r, helped: 1 } : r));
            app.save('readiness');
            showHelped(row);
            return true;
          }
          return false;
        },
      });
      row.addEventListener('click', () => choose(row, order));
      return row;
    });
    const screen = h('section', { class: 'screen child readiness', 'data-screen': 'readiness', 'data-phase': '2', 'data-ask': plan.ask },
      topbar(app, s),
      h('div', { class: 'ready-rows' }, rows),
      prompt(`Which one is ${word(plan.ask)}?`));
    countStrayTaps(screen, s, '.ready-row');
    mount(screen);
    s.resume = () => { if (answered) next(app, s); else { setMode('child'); s.timer = timer; mount(screen); } };
  }
  s.resume = () => readiness(app, s);
}

/* ---------- all done ---------- */

function done(app, s) {
  setMode('child');
  if (s.live) closeLesson(app, s, 'completed');
  s.over = true;
  s.inBreak = false;
  s.timer = null;
  s.resume = null;
  app.sync?.flush?.('lesson'); // the lesson's last push
  audio.tone('done');
  const again = h('button', {
    class: 'big-play again', type: 'button', 'aria-label': 'Play again', 'data-testid': 'play-again',
    onclick: () => startSession(app),
  }, icon('play'));
  const slot = h('div', { class: 'again-slot' });
  const bar = topbar(app, s);
  if (TV) bar.querySelector('.gate').dataset.autofocus = ''; // until "play again" appears
  // A different calm celebration each lesson, in turn (js/grownup.js); the turn is kept on the device.
  const prefs = loadPrefs();
  const turn = prefs.turn != null ? prefs.turn : Math.floor(app.rng() * CELEBRATIONS.length);
  const c = celebrationAt(turn);
  savePrefs({ turn: turn + 1 });
  mount(h('section', { class: `screen child done celebrate-${c.anim}`, 'data-screen': 'done', 'data-celebration': c.id },
    bar,
    h('div', { class: 'done-center' },
      h('div', { class: 'done-pic', 'aria-hidden': 'true' }, c.emoji),
      h('p', { class: 'done-text' }, 'all done'),
      slot),
    prompt(c.text)));
  if (c.sound && app.recordings.has(c.sound)) setTimeout(() => alive(app, s) && audio.playRecording(app.recordings.get(c.sound)), 1200);
  // No way to restart for 3 seconds, so the session has a calm ending.
  setTimeout(() => {
    if (!alive(app, s)) return;
    slot.append(again);
    if (TV && !document.activeElement?.closest('.gate.holding')) again.focus({ preventScroll: true });
  }, 3000);
}
