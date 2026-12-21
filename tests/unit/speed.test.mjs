// The Tracker's answer-time figures (js/tracker.js), lessons in the sessions list, and the reading
// of daily aggregates alongside raw rounds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  speedSummary, dailySpeed, speedRows, speedByBlock, speedTrend, recentSessions, dailyActivity, summary, abandonment,
} from '../../js/tracker.js';
import { writeBucket, histOf } from '../../js/rollup.js';

const TODAY = '2026-11-17';
let n = 0;
const r = (d, rt, extra = {}) => ({ c: 1, d, id: `r${++n}`, t: Date.parse(`${d}T10:00:00Z`) + n, rt, ...extra });

test('speedTrend: 15% either way', () => {
  assert.equal(speedTrend(850, 1000), 'faster');
  assert.equal(speedTrend(900, 1000), 'steady');
  assert.equal(speedTrend(1150, 1000), 'slower');
  assert.equal(speedTrend(null, 1000), null);
  assert.equal(speedTrend(1000, null), null);
});

test('summary: median answer time per stage, last 7 days against the 7 before; interrupted and old rounds left out', () => {
  const progress = {
    s1: {
      m: [r('2026-11-15', 2000), r('2026-11-16', 3000), r('2026-11-17', 4000), r('2026-11-17', 90000, { interrupted: 1 })],
      s: [r('2026-11-05', 5000), r('2026-11-06', 7000), { c: 1, d: '2026-11-06', id: 'old' }],
    },
    s2: { m: [r('2026-11-16', 1500)] },
    s3: { 'w:mat': [r('2026-11-17', 6000), r('2026-11-17', 1000, { p: 1 })] },
  };
  const s = speedSummary({ progress, today: TODAY });
  assert.deepEqual(s[1].now, { median: 3000, rounds: 3 });
  assert.deepEqual(s[1].prev, { median: 6000, rounds: 2 });
  assert.equal(s[1].trend, 'faster');
  assert.deepEqual(s[2].now, { median: 1500, rounds: 1 });
  assert.equal(s[2].trend, null);
  assert.deepEqual(s[3].now, { median: 6000, rounds: 1 }, 'practised reading rounds have no answer');
});

test('daily median per stage for 30 days, including days from the daily aggregates', () => {
  const progress = { s1: { m: [r('2026-11-17', 2000), r('2026-11-17', 4000)] }, s2: {} };
  // An older day, rolled up: 3 rounds between 1.5 and 2 s.
  const agg = { '2026-11-01': { s1: { m: writeBucket({ n: 3, good: 3, replays: 0, helped: 0, wrong: 0, hist: histOf([1600, 1700, 1800]) }) } } };
  // A day folded into day totals.
  const days = { '2026-10-20': { s2: writeBucket({ n: 2, good: 2, replays: 0, helped: 0, wrong: 0, hist: histOf([3200, 3300]) }) } };
  const series = dailySpeed({ progress, agg, days, today: TODAY, n: 30 });
  assert.equal(series.length, 30);
  assert.equal(series.at(-1)[1], 3000, 'raw only: exact');
  assert.equal(series.at(-1).n[1], 2);
  const nov1 = series.find((x) => x.d === '2026-11-01');
  assert.ok(nov1[1] >= 1500 && nov1[1] <= 2000, `from the histogram: ${nov1[1]}`);
  assert.equal(nov1.n[1], 3);
  const oct20 = series.find((x) => x.d === '2026-10-20');
  assert.ok(oct20[2] >= 3000 && oct20[2] <= 4000);
  assert.equal(series.find((x) => x.d === '2026-11-10')[1], null);
});

test('per sound and word: median of the last 6 usable rounds, trend, replays per round and helped share; slowest first', () => {
  const fast = [6000, 6000, 6000, 6000, 6000, 6000, 2000, 2000, 2000, 2000, 2000, 2000].map((x, i) => r('2026-11-1' + (i % 7), x, i === 11 ? { replays: 3, helped: 1 } : {}));
  const slow = [r('2026-11-16', 9000, { replays: 1 }), r('2026-11-17', 7000), r('2026-11-17', 120000, { interrupted: 1 })];
  const rows = speedRows({ s1: { m: fast, s: slow, a: [{ c: 1, d: '2026-11-01', id: 'x' }] } }, 1);
  assert.deepEqual(rows.map((x) => x.id), ['s', 'm'], 'a sound without answer times is not listed');
  const [s, m] = rows;
  assert.deepEqual([s.median, s.rounds, s.trend], [8000, 2, null]);
  assert.equal(s.replays, 1 / 3, 'over its rounds with answer times');
  assert.deepEqual([m.median, m.trend, m.before], [2000, 'faster', 6000]);
  assert.equal(m.helped, 1 / 6);
  assert.equal(m.replays, 0.5);
});

test('answer time through the lesson: by block, from rounds and from the histograms kept with blocks', () => {
  const start = Date.parse('2026-11-16T09:00:00Z');
  const sessions = [
    { id: 'A', d: '2026-11-16', start, end: start + 1e6, rounds: 6, blocks: [{ i: 0, stage: 1, start, end: start + 300000 }, { i: 1, stage: 2, start: start + 345000, end: start + 650000 }] },
    { id: 'B', d: '2026-11-17', start: start + 864e5, end: start + 864e5 + 1e6, rounds: 4, ft: 1, blocks: [{ i: 0, stage: 1, start: start + 864e5, end: start + 864e5 + 300000, h: histOf([1000, 1100]) }, { i: 1, stage: 1, start: start + 864e5 + 340000, end: start + 864e5 + 640000 }] },
    { id: 'old', d: '2026-11-01', start: start - 20 * 864e5, end: start - 20 * 864e5 + 1e5, rounds: 1 },
  ];
  const at = (ses, ms, rt) => ({ c: 1, d: 'x', id: `${ses}${ms}`, t: ms, ses, rt });
  const progress = {
    s1: { m: [at('A', start + 1000, 2000), at('A', start + 2000, 2200), at('B', start + 864e5 + 1000, 9999), at('B', start + 864e5 + 400000, 5000)] },
    s2: { m: [at('A', start + 400000, 4000), at('old', start - 20 * 864e5 + 10, 100)] },
  };
  const rows = speedByBlock({ progress, sessions, today: TODAY, days: 14 });
  assert.deepEqual(rows.map((x) => [x.block, x.label, x.rounds]), [[0, '0–5 min', 4], [1, '5–10 min', 2]]);
  assert.ok(rows[0].median >= 1000 && rows[0].median <= 2500, `block 0 from rounds and the histogram: ${rows[0].median}`);
  assert.ok(rows[1].median >= 4000 && rows[1].median <= 5000);
  // A lesson from before first-try-only histograms (no ft): its block histogram mixed in every
  // right answer, so its raw rounds are used instead.
  const mixed = sessions.map((x) => (x.id === 'B' ? { ...x, ft: undefined } : x));
  const rows2 = speedByBlock({ progress, sessions: mixed, today: TODAY, days: 14 });
  assert.deepEqual(rows2.map((x) => [x.block, x.rounds]), [[0, 3], [1, 2]], 'the old histogram is not used; the raw round is');
  // A session without blocks (from before lessons): 5-minute slices from its start.
  const plain = speedByBlock({ progress: { s1: { m: [at('P', start + 400000, 3000)] } }, sessions: [{ id: 'P', d: '2026-11-16', start, end: start + 5e5 }], today: TODAY });
  assert.deepEqual(plain.map((x) => [x.block, x.median]), [[1, 3000]]);
});

test('recent lessons show planned and actual minutes, completion, how they ended and their blocks', () => {
  const start = Date.parse('2026-11-17T08:00:00Z');
  const list = recentSessions([
    { id: 'L', d: TODAY, start, end: start + 9e5, rounds: 50, correct: 49, stages: [1, 2], minutes: 15, actual: 11.5, frac: 0.77, ended: 'early', reason: 'tired', blocks: [{ i: 0, stage: 1 }, { i: 1, stage: 'mix' }] },
    { id: 'O', d: '2026-11-10', start: start - 7 * 864e5, end: start - 7 * 864e5 + 3e5, rounds: 10, correct: 9, stages: [1] },
  ]);
  assert.deepEqual([list[0].planned, list[0].actual, list[0].frac, list[0].ended, list[0].reason, list[0].blocks], [15, 11.5, 0.77, 'early', 'tired', [1, 'mix']]);
  assert.deepEqual([list[1].planned, list[1].frac, list[1].ended, list[1].blocks], [null, null, null, []], 'an old session');
  assert.equal(abandonment([{ d: TODAY, ended: 'early', reason: 'tired' }], TODAY).rate, 1);
});

test('daily activity and the summary include lessons rolled up into the daily aggregates', () => {
  const lessonDays = { '2026-10-01': [1, 180, 170, 180, 1800000, 30, 29.5, 1, 0, 0, 0] };
  const daily = dailyActivity({ s1: {} }, [], lessonDays);
  assert.deepEqual(daily.get('2026-10-01'), { rounds: 180, correct: 170, checked: 180, sessions: 1, ms: 1800000 });
  const sm = summary({ data: { sounds: [], words: [] }, progress: { s1: {}, s2: {} }, sessions: [], readiness: [], today: TODAY, lessonDays });
  assert.equal(sm.hasPlay, true);
  assert.equal(sm.sessions, 1);
  assert.equal(sm.minutes, 30);
  assert.equal(sm.firstSession, '2026-10-01');
});
