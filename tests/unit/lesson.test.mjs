// Lessons (js/lesson.js): block planning, timing, wiggle breaks, the effective lesson length and
// abandonment figures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  blockCount, planBlocks, nextBlock, blockCycle, usableStages, mixStages, blockOver, lessonFraction, stageFigures,
  WIGGLES, wiggleAt, effectiveLength, adaptLength, stoppedShort, countsForLength, abandonment, LESSON_LENGTHS,
} from '../../js/lesson.js';

const st = (n1, n2, n3, { solid = [0, 0, 0], work = [true, true, true] } = {}) => ({
  1: { n: n1, solid: solid[0], work: work[0] }, 2: { n: n2, solid: solid[1], work: work[1] }, 3: { n: n3, solid: solid[2], work: work[2] },
});
const stages = (plan) => plan.map((b) => b.stage);

test('blocks of about 5 minutes: 5 min is 1 block, 15 is 3, 30 is 6', () => {
  assert.deepEqual(LESSON_LENGTHS.map(blockCount), [1, 2, 3, 4, 6]);
  assert.equal(blockCount(7), 3, 'an unknown length: the default (15)');
});

test('planning: 5, 15 and 30 minutes without Read it', () => {
  const s = st(6, 4, 0, { solid: [3, 0, 0] });
  assert.deepEqual(planBlocks({ minutes: 5, stages: s }), [{ stage: 'mix', review: false }], 'one block: mixed, reaching both stages');
  assert.deepEqual(stages(planBlocks({ minutes: 15, stages: s })), [1, 2, 'mix']);
  assert.deepEqual(stages(planBlocks({ minutes: 30, stages: s })), [1, 2, 'mix', 1, 2, 'mix']);
  assert.equal(planBlocks({ minutes: 30, stages: s })[2].review, true, 'the mixed block is a review');
});

test('planning: 5, 15 and 30 minutes with Read it', () => {
  const s = st(10, 8, 5, { solid: [8, 3, 0] });
  assert.deepEqual(planBlocks({ minutes: 5, stages: s }), [{ stage: 'mix', review: false }]);
  assert.deepEqual(stages(planBlocks({ minutes: 15, stages: s })), [1, 2, 3]);
  assert.deepEqual(stages(planBlocks({ minutes: 30, stages: s })), [1, 2, 3, 'mix', 1, 2]);
  // A stage that is all solid is easier: it comes after the stages with new or learning material.
  const s2 = st(10, 8, 5, { solid: [10, 3, 0], work: [false, true, true] });
  assert.deepEqual(stages(planBlocks({ minutes: 20, stages: s2 })), [2, 3, 1, 'mix']);
});

test('a work block is always followed by a different stage or the mixed review (when there is more than one)', () => {
  for (const s of [st(6, 4, 0), st(6, 4, 3), st(6, 0, 0, { solid: [4, 0, 0] }), st(10, 8, 5, { work: [false, true, false], solid: [10, 3, 5] })]) {
    const plan = stages(planBlocks({ minutes: 30, stages: s }));
    for (let i = 1; i < plan.length; i++) assert.notEqual(plan[i], plan[i - 1], `${plan}`);
  }
});

test('a stage with fewer than 2 targets has no blocks; only one stage and nothing solid: that stage only', () => {
  assert.deepEqual(usableStages(st(4, 1, 1)), [1]);
  assert.deepEqual(stages(planBlocks({ minutes: 15, stages: st(4, 1, 1) })), [1, 1, 1], 'no mixed review yet: nothing solid');
  assert.deepEqual(stages(planBlocks({ minutes: 15, stages: st(4, 1, 0, { solid: [2, 0, 0] }) })), [1, 'mix', 1]);
  assert.deepEqual(blockCycle(st(1, 0, 0)), [1], 'fewer than 2 everywhere: still something to play');
  assert.deepEqual(blockCycle(st(0, 0, 0)), []);
  assert.equal(nextBlock({ stages: st(0, 0, 0) }), null);
  assert.deepEqual(mixStages(st(4, 3, 1)), [1, 2]);
});

test('the rotation is worked out again at each block (a stage that opens joins in)', () => {
  assert.deepEqual(nextBlock({ stages: st(6, 0, 0), prev: null, count: 3 }), { stage: 1, review: false });
  assert.deepEqual(nextBlock({ stages: st(6, 3, 0), prev: 1, count: 3 }), { stage: 2, review: false });
  assert.deepEqual(nextBlock({ stages: st(6, 3, 0), prev: 'mix', count: 3 }), { stage: 1, review: false });
});

test('a block ends at a round boundary once its time is up (or after n rounds with the test hook)', () => {
  assert.equal(blockOver({ elapsedMs: 299000, blockMs: 300000, rounds: 20 }), false);
  assert.equal(blockOver({ elapsedMs: 300000, blockMs: 300000, rounds: 20 }), true);
  assert.equal(blockOver({ elapsedMs: 900000, blockMs: 300000, rounds: 0 }), false, 'at least one round');
  assert.equal(blockOver({ elapsedMs: 0, blockMs: 300000, rounds: 4, blockRounds: 4 }), true);
  assert.equal(lessonFraction({ index: 1, count: 3, elapsedMs: 150000, blockMs: 300000 }), 0.5);
  assert.equal(lessonFraction({ index: 2, count: 3, elapsedMs: 999999, blockMs: 300000 }), 1);
  assert.equal(lessonFraction({ index: 0, count: 1, rounds: 5, blockRounds: 10 }), 0.5);
});

test('wiggle breaks: at least 15 prompts, in rotation; sounds only where they fit', () => {
  assert.ok(WIGGLES.length >= 15);
  const seen = new Set(Array.from({ length: WIGGLES.length }, (_, k) => wiggleAt(k, 7).text));
  assert.equal(seen.size, WIGGLES.length, 'every prompt before any repeats');
  assert.equal(wiggleAt(-1).text, WIGGLES.at(-1).text);
  for (const w of WIGGLES) {
    assert.ok(w.emoji && w.text.length < 70, w.text);
    if (w.sound) assert.match(w.text, new RegExp(`${w.sound}{2,}|${w.sound} ${w.sound}`), `${w.text} says its sound`);
  }
});

test('stageFigures: targets, solid and work per stage from the real rules', () => {
  const data = JSON.parse(readFileSync(new URL('../fixtures/sounds.sample.json', import.meta.url), 'utf8'));
  const recorded = new Set(['m', 's', 'a', 't']);
  const f = stageFigures({ data, recorded, progress: { s1: {}, s2: {} } });
  assert.deepEqual(f[1], { n: 4, solid: 0, work: true });
  assert.deepEqual(f[2], { n: 0, solid: 0, work: false });
  assert.equal(f[3].n, 0, 'reading not unlocked');
});

/* ---------- the effective lesson length ---------- */

let clock = 0;
const L = (d, ended, { minutes = 20, frac = ended === 'completed' ? 1 : 0.5, reason } = {}) => ({ id: `l${++clock}`, d, start: ++clock, minutes, ended, frac, ...(reason ? { reason } : {}) });

test('effective length: the adjustment, never above the choice or below 5', () => {
  assert.equal(effectiveLength(20, null), 20);
  assert.equal(effectiveLength(20, { minutes: 15 }), 15);
  assert.equal(effectiveLength(10, { minutes: 15 }), 10, 'never above the choice');
  assert.equal(effectiveLength(20, { minutes: 3 }), 20, 'not a length: ignored');
  assert.equal(effectiveLength(99, null), 15);
});

test('step down one when 2 of the last 3 counted lessons stopped short', () => {
  const r = adaptLength({ chosen: 20, lessons: [L('a', 'completed'), L('b', 'abandoned'), L('c', 'abandoned')], now: 500 });
  assert.equal(r.changed, true);
  assert.equal(r.minutes, 15);
  assert.deepEqual(r.adapt, { minutes: 15, at: 500, since: 500, why: 'stopped-early' });
  // Tired counts like abandoned; under 80% of the plan counts too.
  assert.equal(adaptLength({ chosen: 20, lessons: [L('a', 'early', { reason: 'tired' }), L('b', 'completed', { frac: 0.7 })] }).minutes, 15);
  // Only one short lesson of 3: no change.
  assert.equal(adaptLength({ chosen: 20, lessons: [L('a', 'abandoned'), L('b', 'completed'), L('c', 'completed')] }).changed, false);
  // 2 short lessons but not among the last 3.
  assert.equal(adaptLength({ chosen: 20, lessons: [L('a', 'abandoned'), L('a', 'abandoned'), L('b', 'completed'), L('c', 'completed'), L('d', 'completed')] }).changed, false);
});

test('"interrupted" early ends do not count at all', () => {
  const lessons = [L('a', 'abandoned'), L('b', 'early', { reason: 'interrupted' }), L('c', 'early', { reason: 'interrupted' }), L('d', 'completed')];
  assert.equal(adaptLength({ chosen: 20, lessons }).changed, false, 'counted: abandoned, completed');
  assert.equal(countsForLength(L('x', 'early', { reason: 'interrupted' })), false);
  assert.equal(countsForLength({ d: 'x' }), false, 'not ended: does not count');
  assert.equal(stoppedShort(L('x', 'early', { reason: 'tired' })), true);
});

test('never below 5 minutes', () => {
  const r = adaptLength({ chosen: 5, lessons: [L('a', 'abandoned'), L('b', 'abandoned'), L('c', 'abandoned')] });
  assert.equal(r.changed, false);
  assert.equal(r.minutes, 5);
  const s = adaptLength({ chosen: 20, adapt: { minutes: 5, at: 1, since: 0 }, lessons: [L('a', 'abandoned'), L('b', 'abandoned')] });
  assert.equal(s.minutes, 5);
});

test('steps follow the lengths: 30 -> 20 -> 15 -> 10 -> 5', () => {
  let adapt = null;
  const seen = [];
  for (let k = 0; k < 6; k++) {
    const r = adaptLength({ chosen: 30, adapt, lessons: [L(`d${k}`, 'abandoned'), L(`e${k}`, 'abandoned')].map((l) => ({ ...l, start: 1000 * (k + 1) + l.start })), now: 1000 * (k + 1) });
    adapt = r.adapt;
    seen.push(r.minutes);
  }
  assert.deepEqual(seen, [20, 15, 10, 5, 5, 5]);
});

test('after a change only later lessons count', () => {
  const lessons = [L('a', 'abandoned'), L('b', 'abandoned')];
  const after = lessons.at(-1).start + 1;
  const r = adaptLength({ chosen: 20, adapt: { minutes: 15, at: after, since: after }, lessons });
  assert.equal(r.changed, false, 'the lessons that caused the step do not count again');
});

test('step back up one after the last 3 lessons at the current length were completed, on 3 different days', () => {
  const adapt = { minutes: 10, at: 0, since: 0 };
  const done = (d) => L(d, 'completed', { minutes: 10 });
  const r = adaptLength({ chosen: 20, adapt, lessons: [done('2026-11-01'), done('2026-11-02'), done('2026-11-03')], now: 99 });
  assert.equal(r.changed, true);
  assert.equal(r.minutes, 15);
  assert.equal(r.adapt.why, 'stopped-early', 'still shorter than the choice');
  // One long day does not jump the length.
  assert.equal(adaptLength({ chosen: 20, adapt, lessons: [done('2026-11-01'), done('2026-11-01'), done('2026-11-01'), done('2026-11-02')] }).changed, false);
  // The latest lesson of each day counts: a day that ended badly breaks the run.
  assert.equal(adaptLength({ chosen: 20, adapt, lessons: [done('2026-11-01'), done('2026-11-02'), done('2026-11-03'), L('2026-11-03', 'early', { minutes: 10, reason: 'tired' })] }).changed, false);
  // Lessons at another length do not count towards stepping up.
  assert.equal(adaptLength({ chosen: 20, adapt, lessons: [done('2026-11-01'), done('2026-11-02'), L('2026-11-03', 'completed', { minutes: 20 })] }).changed, false);
  // Never above the parent's choice.
  const top = adaptLength({ chosen: 15, adapt: { minutes: 10, at: 0, since: 0 }, lessons: [done('a'), done('b'), done('c')] });
  assert.equal(top.minutes, 15);
  assert.equal(top.adapt.why, undefined, 'back at the choice');
  assert.equal(adaptLength({ chosen: 10, adapt, lessons: [done('a'), done('b'), done('c')] }).changed, false, 'already at the choice');
});

test('abandonment over 14 days: abandoned and tired lessons of the counted ones', () => {
  const today = '2026-11-17';
  const sessions = [
    { d: '2026-11-17', ended: 'completed' }, { d: '2026-11-16', ended: 'abandoned' }, { d: '2026-11-15', ended: 'early', reason: 'tired' },
    { d: '2026-11-14', ended: 'early', reason: 'interrupted' }, { d: '2026-11-01', ended: 'abandoned' }, { d: '2026-11-10' },
  ];
  assert.deepEqual(abandonment(sessions, today, 14), { lessons: 3, abandoned: 2, rate: 2 / 3 });
  assert.deepEqual(abandonment([], today), { lessons: 0, abandoned: 0, rate: null });
});
