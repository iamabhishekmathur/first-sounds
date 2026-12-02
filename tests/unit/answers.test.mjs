// Answer times (js/timing.js), quick answers and mastery (js/logic.js), the helped marker, and the
// scheduler scaling with the lesson length.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createActiveClock, createRoundTimer, measure, timingFields, RT_INTERRUPT_MS } from '../../js/timing.js';
import {
  isGoodRound, isInterrupted, soundStatus, statusOf, choiceCount, recordRound, amendRound, configureQuick,
  quickFromSetting, quickMs, autoQuickMs, maxLearningFor, maxNewFor, chooseTarget, pickSpread, mulberry32,
  QUICK_DEFAULT_MS,
} from '../../js/logic.js';
import { wordStatus } from '../../js/reading.js';

afterEach(() => configureQuick(null));

/** A controllable time source. */
function fakeTime(start = 1000) {
  let t = start;
  const src = () => t;
  src.advance = (ms) => { t += ms; };
  return src;
}

/* ---------- rt capture ---------- */

test('the active clock leaves out hidden and parent-area time, and the two can overlap', () => {
  const time = fakeTime();
  const c = createActiveClock(time);
  const a = c.now();
  time.advance(1000);
  c.pause('hidden');
  time.advance(5000); // hidden: not counted
  c.pause('parent');
  time.advance(2000);
  c.resume('hidden'); // still paused for the parent area
  time.advance(3000);
  assert.equal(c.now() - a, 1000);
  c.resume('parent');
  time.advance(500);
  assert.equal(c.now() - a, 1500);
  assert.equal(c.paused, false);
  c.resume('parent'); // resuming twice changes nothing
  assert.equal(c.now() - a, 1500);
});

test('rt counts from when the child can first answer (start), else from when the round was shown', () => {
  const time = fakeTime();
  const clock = createActiveClock(time);
  const t = createRoundTimer(clock);
  time.advance(1200); // the target sound plays
  t.start();
  time.advance(2300);
  assert.deepEqual(t.finish(), { rt: 2300, replays: 0, moves: 0, interrupted: false });
  // Answered before the first play ended: from when it was shown.
  const u = createRoundTimer(clock);
  time.advance(700);
  assert.equal(u.finish().rt, 700);
  // start() only counts the first time.
  const v = createRoundTimer(clock);
  v.start();
  time.advance(400);
  v.start();
  time.advance(600);
  assert.equal(v.finish().rt, 1000);
});

test('rt: replays and D-pad moves are counted; a given press time is used for the answer', () => {
  const time = fakeTime();
  const clock = createActiveClock(time);
  const t = createRoundTimer(clock);
  t.start();
  t.replay(); t.replay(); t.move(); t.move(); t.move();
  time.advance(1500);
  const pressAt = clock.now();
  time.advance(1000); // a hold for "helped": the answer is when the press began
  assert.deepEqual(t.finish(pressAt), { rt: 1500, replays: 2, moves: 3, interrupted: false });
  assert.equal(t.finish(clock.now(), { replays: 5 }).replays, 5, 'reading passes its own replay count');
});

test('rt: hidden time is excluded, and a round hidden part way is interrupted', () => {
  const time = fakeTime();
  const clock = createActiveClock(time);
  let hidden = 0;
  const t = createRoundTimer(clock, () => hidden);
  t.start();
  time.advance(1000);
  hidden += 1; clock.pause('hidden');
  time.advance(60000);
  clock.resume('hidden');
  time.advance(500);
  assert.deepEqual(t.finish(), { rt: 1500, replays: 0, moves: 0, interrupted: true });
  // The parent area is excluded but does not interrupt.
  const u = createRoundTimer(clock, () => hidden);
  u.start();
  clock.pause('parent'); time.advance(90000); clock.resume('parent');
  time.advance(800);
  assert.deepEqual(u.finish(), { rt: 800, replays: 0, moves: 0, interrupted: false });
});

test('rt over 60 s is interrupted; the pure rule matches the timer', () => {
  assert.equal(measure({ shownAt: 0, startAt: 100, answerAt: 100 + RT_INTERRUPT_MS }).interrupted, false);
  assert.equal(measure({ shownAt: 0, startAt: 100, answerAt: 101 + RT_INTERRUPT_MS }).interrupted, true);
  assert.equal(measure({ shownAt: 50, answerAt: 30 }).rt, 0, 'never negative');
  assert.equal(measure({ shownAt: 0, startAt: 10, answerAt: 20, hidden: true }).interrupted, true);
});

test('timingFields: only what is there; helped as 1', () => {
  assert.deepEqual(timingFields({ rt: 900, replays: 0, moves: 0, interrupted: false }), { rt: 900 });
  assert.deepEqual(timingFields({ rt: 900, replays: 2, moves: 1, interrupted: true }, true), { rt: 900, replays: 2, moves: 1, helped: 1, interrupted: 1 });
});

/* ---------- good rounds and mastery ---------- */

const R = (d, extra = {}) => ({ c: 1, d, ...extra });
const DAYS6 = ['2026-11-08', '2026-11-08', '2026-11-08', '2026-11-09', '2026-11-09', '2026-11-09'];

test('a good round: right first time, quick, not helped, not interrupted; old rounds without rt count when right', () => {
  assert.equal(isGoodRound(R('d', { rt: 4000 }), 5000), true);
  assert.equal(isGoodRound(R('d', { rt: 5000 }), 5000), true, 'at the threshold');
  assert.equal(isGoodRound(R('d', { rt: 5001 }), 5000), false, 'too slow');
  assert.equal(isGoodRound({ c: 0, d: 'd', rt: 900 }, 5000), false, 'a wrong tap first');
  assert.equal(isGoodRound(R('d', { rt: 900, helped: 1 }), 5000), false, 'helped');
  assert.equal(isGoodRound(R('d', { rt: 900, interrupted: 1 }), 5000), false, 'interrupted');
  assert.equal(isGoodRound(R('d'), 5000), true, 'old round, right first time');
  assert.equal(isGoodRound({ c: 0, d: 'd' }, 5000), false, 'old round, not right first time');
  assert.equal(isGoodRound(R('d', { p: 1 }), 5000), false, 'a practised reading round never counts');
  assert.equal(isInterrupted({ rt: 60001 }), true);
});

test('solid: 5 good among the last 6 eligible rounds over 2 days; thresholds apply to new rounds only', () => {
  const quick = DAYS6.map((d) => R(d, { rt: 2000 }));
  assert.equal(soundStatus(quick, 5000), 'solid');
  assert.equal(soundStatus(quick, 1500), 'learning', 'a lower threshold: not quick enough');
  const twoSlow = DAYS6.map((d, i) => R(d, { rt: i < 2 ? 9000 : 2000 }));
  assert.equal(soundStatus(twoSlow, 5000), 'learning', '4 good of 6');
  const oneSlow = DAYS6.map((d, i) => R(d, { rt: i === 0 ? 9000 : 2000 }));
  assert.equal(soundStatus(oneSlow, 5000), 'solid', '5 good of 6');
  assert.equal(soundStatus(DAYS6.map((d) => R(d, { rt: 1000 })).map((r) => ({ ...r, d: '2026-11-08' })), 5000), 'learning', 'one day only');
  // Migration: a sound made solid by old rounds (no rt) stays solid.
  assert.equal(soundStatus(DAYS6.map((d) => R(d)), 1000), 'solid');
  // Mixed old and new rounds.
  const mixed = [...DAYS6.slice(0, 3).map((d) => R(d)), ...DAYS6.slice(3).map((d) => R(d, { rt: 3000 }))];
  assert.equal(soundStatus(mixed, 5000), 'solid');
  assert.equal(soundStatus(mixed, 2000), 'learning');
  // Helped and interrupted rounds are eligible but not good.
  const helped = DAYS6.map((d, i) => R(d, { rt: 1000, ...(i < 2 ? { helped: 1 } : {}) }));
  assert.equal(soundStatus(helped, 5000), 'learning');
  const hidden = DAYS6.map((d, i) => R(d, { rt: 1000, ...(i === 5 ? { interrupted: 1 } : {}) }));
  assert.equal(soundStatus(hidden, 5000), 'solid', 'one interrupted round of 6');
});

test('the thresholds come from the settings: Auto is the default (8 s sounds, 10 s reading), with a hook', () => {
  assert.equal(quickFromSetting('auto', 'sounds'), 8000);
  assert.equal(quickFromSetting('auto', 'reading'), 10000);
  assert.equal(quickFromSetting(3, 'sounds'), 3000);
  assert.equal(quickFromSetting(5, 'sounds'), 5000, 'the presets are unchanged');
  assert.equal(quickFromSetting(8, 'reading'), 8000);
  assert.equal(quickFromSetting('12', 'reading'), 12000);
  assert.equal(quickFromSetting(7, 'sounds'), 8000, 'not a preset: Auto');
  assert.equal(autoQuickMs('reading'), QUICK_DEFAULT_MS.reading);
  assert.equal(quickMs('sounds'), 8000, 'nothing configured: the default');
  const slow9 = { s1: { m: DAYS6.map((d) => R(d, { rt: 9000 })) }, s3: { 'w:mat': DAYS6.map((d) => R(d, { rt: 9000 })) } };
  assert.equal(statusOf(slow9, 1, 'm'), 'learning', '9 s is slow for a sound (8 s)');
  assert.equal(statusOf(slow9, 3, 'w:mat'), 'solid', 'but quick for reading (10 s)');
  assert.equal(wordStatus(slow9, 'w:mat'), 'solid');
  const slow7 = { s1: { m: DAYS6.map((d) => R(d, { rt: 7000 })) } };
  assert.equal(statusOf(slow7, 1, 'm'), 'solid', '7 s answers (an adult pressing OK) are quick under the new Auto');
  configureQuick(() => ({ sounds: 5000, reading: 5000 }));
  assert.equal(statusOf(slow7, 1, 'm'), 'learning', 'the 5 s preset still means 5 s');
  configureQuick(() => ({ sounds: 12000, reading: 5000 }));
  assert.equal(statusOf(slow9, 1, 'm'), 'solid');
  assert.equal(wordStatus(slow9, 'w:mat'), 'learning');
  configureQuick(() => { throw new Error('broken'); });
  assert.equal(quickMs('sounds'), 8000, 'a broken source falls back to the default');
});

test('3 choices once going well uses good rounds too', () => {
  assert.equal(choiceCount([R('a', { rt: 1000 }), R('a', { rt: 1000 }), R('a', { rt: 1000 }), R('a', { rt: 9000 })], 5000), 3);
  assert.equal(choiceCount([R('a', { rt: 1000 }), R('a', { rt: 9000 }), R('a', { rt: 1000 }), R('a', { rt: 9000 })], 5000), 2);
});

/* ---------- the helped marker ---------- */

test('helped: a recorded round can be marked as helped (hold OK after a normal press), and then is not good', () => {
  let p = recordRound({ s1: {}, s2: {} }, 1, 'm', true, '2026-11-10', { id: 'r1', t: 5, rt: 1200 });
  p = recordRound(p, 1, 'm', true, '2026-11-10', { id: 'r2', t: 6, rt: 1300 });
  const q = amendRound(p, 1, 'm', 'r2', { helped: 1 });
  assert.deepEqual(q.s1.m.map((r) => r.helped || 0), [0, 1]);
  assert.equal(p.s1.m[1].helped, undefined, 'immutable');
  assert.equal(isGoodRound(q.s1.m[1], 5000), false);
  assert.equal(isGoodRound(q.s1.m[0], 5000), true);
  assert.equal(amendRound(p, 1, 'm', 'nope', { helped: 1 }), p, 'an unknown round changes nothing');
});

/* ---------- the scheduler scales with the lesson ---------- */

test('learning items at once: 3 + 1 per 10 minutes, at most 6; new items: about 1 per 5 minutes', () => {
  assert.deepEqual([5, 10, 15, 20, 30, 60].map(maxLearningFor), [3, 4, 4, 5, 6, 6]);
  assert.deepEqual([5, 10, 15, 20, 30].map(maxNewFor), [1, 2, 3, 4, 6]);
});

test('chooseTarget: more new sounds in a longer lesson, never the same target twice in a row', () => {
  const cands = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => ({ id }));
  const learningHist = [R('2026-11-09', { rt: 9000 })];
  const progress = { s1: { a: learningHist, b: learningHist, c: learningHist, d: learningHist } };
  const rng = mulberry32(3);
  // 4 learning: a 5-minute lesson (max 3 learning) brings nothing new; a 10-minute one (max 4) does.
  for (let i = 0; i < 20; i++) assert.notEqual(chooseTarget({ cands, progress, stage: 1, rng, maxLearning: maxLearningFor(5), maxNew: maxNewFor(5) }).reason, 'new');
  const reasons = Array.from({ length: 20 }, () => chooseTarget({ cands, progress, stage: 1, rng, maxLearning: maxLearningFor(10), maxNew: maxNewFor(10) }).reason);
  assert.ok(reasons.includes('new'));
  // The per-lesson cap.
  assert.notEqual(chooseTarget({ cands, progress, stage: 1, rng, maxLearning: 6, maxNew: 2, newThisSession: 2 }).reason, 'new');
  // Never the same target twice in a row (when there is a choice).
  let last = null;
  for (let i = 0; i < 40; i++) {
    const t = chooseTarget({ cands, progress, stage: 1, rng, lastId: last, maxLearning: 6, maxNew: 6 }).sound.id;
    assert.notEqual(t, last);
    last = t;
  }
});

test('review is spread: solid items played least recently in the lesson come first', () => {
  const solid = DAYS6.map((d) => R(d, { rt: 1000 }));
  const ids = ['a', 'b', 'c', 'd'];
  const cands = ids.map((id) => ({ id }));
  const progress = { s1: Object.fromEntries(ids.map((id) => [id, solid])) };
  const rng = mulberry32(9);
  const recent = [];
  let last = null;
  for (let i = 0; i < 16; i++) {
    const t = chooseTarget({ cands, progress, stage: 1, rng, lastId: last, review: true, recent }).sound.id;
    recent.push(t);
    last = t;
  }
  const counts = ids.map((id) => recent.filter((x) => x === id).length);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 2, `spread evenly: ${counts}`);
  assert.equal(pickSpread([{ id: 'x' }, { id: 'y' }], rng, ['y', 'x'], 'x').id, 'y', 'never the last one');
});

test('a review block prefers solid items, and brings nothing new while anything else is left', () => {
  const solid = DAYS6.map((d) => R(d, { rt: 1000 }));
  const cands = [{ id: 'a' }, { id: 'b' }, { id: 'n' }];
  const progress = { s1: { a: solid, b: [R('2026-11-09', { rt: 9000 })] } };
  const rng = mulberry32(1);
  const got = new Set(Array.from({ length: 20 }, (_, i) => chooseTarget({ cands, progress, stage: 1, rng, review: true, lastId: i % 2 ? 'a' : null }).sound.id));
  assert.ok(!got.has('n'), 'nothing new in a review block');
});
