// Daily aggregates (js/rollup.js) and the sync doc's new fields (js/syncdoc.js): roll-up
// correctness, two devices rolling up at once, old documents, and the size of a year of lessons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  rollUp, readBucket, writeBucket, histOf, histMedian, medianWith, median, binOf, RT_BINS, readLessonDay, addBuckets, FOLD_DAYS,
} from '../../js/rollup.js';
import { mergeDocs, emptyDoc, sanitiseCore, coreOf, canon, deltaDoc, knownIds, newId, cleanAdapt } from '../../js/syncdoc.js';
import { configureQuick } from '../../js/logic.js';

const DAY = 864e5;
const NOW = Date.parse('2026-11-17T12:00:00Z');
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
let k = 0;
const round = (t, extra = {}) => ({ c: 1, d: dayOf(t), id: `r${String(++k).padStart(5, '0')}`, t, rt: 2000, ...extra });
const doc = (over) => ({ ...emptyDoc(), ...over });
/** n rounds of item m, one an hour, the oldest `daysAgo` days ago. */
const hourly = (n, daysAgo, extra = () => ({})) => Array.from({ length: n }, (_, i) => round(NOW - daysAgo * DAY + i * 3600e3, extra(i)));
const count = (d) => Object.values(d.agg || {}).reduce((s, day) => s + Object.values(day).reduce((a, st) => a + Object.values(st).reduce((b, x) => b + readBucket(x).n, 0), 0), 0)
  + Object.values(d.months || {}).reduce((s, m) => s + Object.values(m).reduce((a, st) => a + Object.values(st).reduce((b, x) => b + readBucket(x).n, 0), 0), 0);
const rawCount = (d) => Object.values(d.progress).reduce((s, st) => s + Object.values(st).reduce((a, h) => a + h.length, 0), 0);

test('histograms: bins, medians interpolated within a bin, exact without histograms', () => {
  assert.equal(binOf(999), 0);
  assert.equal(binOf(1000), 1);
  assert.equal(binOf(200000), RT_BINS.length - 1);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 3);
  assert.equal(median([]), null);
  const h = histOf([1100, 1200, 1300, 1400]);
  assert.equal(histMedian(h), 1250);
  assert.equal(medianWith([5000, 1000, 3000]), 3000, 'exact');
  const est = medianWith([2100, 2200], [histOf([2300, 2400, 2450])]);
  assert.ok(est >= 2000 && est <= 2500, `${est}`);
  assert.equal(histMedian(histOf([])), null);
});

test('buckets: written compactly, read back, added', () => {
  const b = writeBucket({ n: 3, good: 2, replays: 1, helped: 1, wrong: 2, hist: histOf([2100, 2200, 4500]) });
  assert.deepEqual(b, [3, 2, 1, 1, 2, 3, 2, 0, 0, 1], 'n, good, replays, helped, wrong, first bin (2-2.5 s), counts up to 4-5 s');
  assert.deepEqual(readBucket(b).hist.slice(3, 7), [2, 0, 0, 1]);
  assert.deepEqual(writeBucket({ n: 1, good: 0, replays: 0, helped: 0, wrong: 1, hist: histOf([]) }), [1, 0, 0, 0, 1], 'no answer times: no histogram');
  assert.deepEqual(readBucket(addBuckets(b, b)), { n: 6, good: 4, replays: 2, helped: 2, wrong: 4, hist: readBucket(b).hist.map((x) => x * 2) });
});

test('roll-up: only rounds beyond the last 30 per item, older than 3 days and already in the shared doc', () => {
  configureQuick(() => ({ sounds: 3000, reading: 8000 }));
  const rounds = hourly(40, 10, (i) => ({ rt: i % 2 ? 4000 : 1500, ...(i === 1 ? { helped: 1, wrong: [{ w: 'x' }] } : {}), ...(i === 2 ? { replays: 2 } : {}) }));
  const d = doc({ progress: { s1: { m: rounds }, s2: {}, s3: {} } });
  const shared = doc({ progress: { s1: { m: rounds.slice(0, 7) }, s2: {}, s3: {} } }); // the server has the first 7
  const r = rollUp(d, { shared, now: NOW });
  assert.equal(r.rolled, 7, 'stops at the first round the server does not have yet');
  assert.equal(r.doc.progress.s1.m.length, 33);
  assert.equal(r.doc.rolledTo.s1.m, rounds[6].t);
  const b = readBucket(r.doc.agg[rounds[0].d].s1.m);
  assert.deepEqual([b.n, b.good, b.replays, b.helped, b.wrong], [7, 4, 2, 1, 1], 'good: the 4 quick ones (1.5 s; 4 s is slow here)');
  // With the whole history shared: rolled down to the last 30.
  const all = rollUp(d, { shared: d, now: NOW });
  assert.equal(all.rolled, 10);
  assert.deepEqual(all.doc.progress.s1.m.map((x) => x.id), rounds.slice(10).map((x) => x.id));
  // Too recent: nothing rolled (a device offline for a day can still push late rounds safely).
  const fresh = hourly(40, 1);
  assert.equal(rollUp(doc({ progress: { s1: { m: fresh } } }), { shared: doc({ progress: { s1: { m: fresh } } }), now: NOW }).rolled, 0);
  // Words keep 12.
  const w = hourly(20, 10);
  assert.equal(rollUp(doc({ progress: { s3: { 'w:mat': w } } }), { shared: doc({ progress: { s3: { 'w:mat': w } } }), now: NOW }).doc.progress.s3['w:mat'].length, 12);
  configureQuick(null);
});

test('roll-up then merge: every round is either raw or in the aggregates, never both', () => {
  const rounds = hourly(60, 20);
  const d = doc({ progress: { s1: { m: rounds } } });
  const rolled = rollUp(d, { shared: d, now: NOW }).doc;
  // The server still has the raw rounds; merging drops those under the watermark.
  const merged = mergeDocs(d, rolled);
  assert.equal(rawCount(merged) + count(merged), 60);
  assert.equal(rawCount(merged), 30);
  assert.equal(canon(mergeDocs(merged, merged)), canon(merged), 'idempotent');
  // The same roll-up pushed twice, or merged in any order: the same counts.
  assert.equal(count(mergeDocs(rolled, mergeDocs(rolled, d))), 30);
});

test('two devices rolling up at once never double count', () => {
  const rounds = hourly(70, 25);
  const server = doc({ progress: { s1: { m: rounds.slice(0, 60) } } });
  // Device A has all 70 (10 not pushed yet), device B the 60 the server has, plus 2 of its own.
  const own = hourly(2, 0.1);
  const a = mergeDocs(server, doc({ progress: { s1: { m: rounds } } }));
  const b = mergeDocs(server, doc({ progress: { s1: { m: own } } }));
  const ra = rollUp(a, { shared: server, now: NOW }).doc; // rolls the oldest 40 (keeps 30 of 70)
  const rb = rollUp(b, { shared: server, now: NOW }).doc; // rolls the oldest 32 (keeps 30 of 62)
  assert.equal(count(ra), 40);
  assert.equal(count(rb), 32);
  for (const m of [mergeDocs(ra, rb), mergeDocs(rb, ra), mergeDocs(mergeDocs(server, ra), rb), mergeDocs(rb, mergeDocs(ra, server))]) {
    const ids = new Set(Object.values(m.progress.s1).flat().map((x) => x.id));
    assert.equal(count(m) + ids.size, 72, 'all 72 rounds, each once');
    assert.equal(count(m), 40, 'the larger roll-up, not the sum');
  }
  assert.equal(canon(mergeDocs(ra, rb)), canon(mergeDocs(rb, ra)), 'commutative');
  // Both roll up again after merging: still each round once.
  const m = mergeDocs(ra, rb);
  const again = mergeDocs(rollUp(m, { shared: m, now: NOW }).doc, rollUp(m, { shared: m, now: NOW + DAY }).doc);
  assert.equal(count(again) + rawCount(again), 72);
});

test('lessons older than 30 days are rolled into lesson days, with how they ended', () => {
  const s = (daysAgo, ended, extra = {}) => ({ id: newId(), d: dayOf(NOW - daysAgo * DAY), start: NOW - daysAgo * DAY, end: NOW - daysAgo * DAY + 9e5, stages: [1], rounds: 90, correct: 80, minutes: 15, actual: 15, frac: 1, ended, ...extra });
  const sessions = [s(40, 'completed'), s(40, 'early', { reason: 'tired', actual: 7.5, frac: 0.5 }), s(39, 'early', { reason: 'interrupted' }), s(35, 'abandoned'), s(5, 'completed')];
  const d = doc({ sessions });
  const r = rollUp(d, { shared: d, now: NOW });
  assert.equal(r.sessions, 4);
  assert.deepEqual(r.doc.sessions.map((x) => x.id), [sessions[4].id]);
  const day40 = readLessonDay(r.doc.lessonDays[sessions[0].d]);
  assert.deepEqual([day40.lessons, day40.rounds, day40.planned, day40.actual, day40.completed, day40.early], [2, 180, 30, 22.5, 1, 1]);
  assert.equal(readLessonDay(r.doc.lessonDays[sessions[3].d]).abandoned, 1);
  // Merging with the server (which still has them raw) drops the rolled sessions and keeps the days.
  const m = mergeDocs(d, r.doc);
  assert.equal(m.sessions.length, 1);
  assert.equal(canon(m.lessonDays), canon(r.doc.lessonDays));
});

test('daily buckets older than 30 days fold into months and day totals', () => {
  const rounds = hourly(80, 60);
  const d = doc({ progress: { s1: { m: rounds } } });
  const r = rollUp(d, { shared: d, now: NOW });
  assert.ok(r.folded > 0);
  assert.ok(Object.keys(r.doc.agg).every((day) => day > r.doc.foldedTo));
  assert.equal(count(r.doc), 50, 'every rolled round once, in days or months');
  const totals = Object.values(r.doc.days).reduce((n, x) => n + readBucket(x.s1).n, 0);
  assert.equal(totals, count({ months: r.doc.months }), 'day totals match the months');
  // Merging with a device that has not folded yet: the folded days are dropped from agg, counts kept.
  const notFolded = rollUp(d, { shared: d, now: NOW - 40 * DAY }).doc;
  const m = mergeDocs(notFolded, r.doc);
  assert.ok(Object.keys(m.agg).every((day) => day > m.foldedTo));
  assert.equal(FOLD_DAYS, 30);
});

test('the doc: new fields merge, sanitise and travel in deltas; a reset clears aggregates before it', () => {
  const valid = new Set(['m', 's']);
  const d = doc({ progress: { s1: { m: hourly(45, 20) } } });
  const r = rollUp(d, { shared: d, now: NOW }).doc;
  const core = sanitiseCore({ ...coreOf(r), agg: { ...r.agg, 'bad-day': {}, '2026-01-01': { s1: { evil: [1], m: ['x'] }, s9: {} } }, lessonAdapt: { minutes: 15, at: 5, since: 5, why: 'stopped-early', x: 1 } }, valid);
  assert.equal(canon(core.agg), canon(mergeDocs(r, emptyDoc()).agg), 'bad keys and unknown items dropped');
  assert.deepEqual(core.lessonAdapt, { minutes: 15, at: 5, since: 5, why: 'stopped-early' });
  assert.equal(canon(sanitiseCore(coreOf(mergeDocs(r, emptyDoc())), valid)), canon(coreOf(mergeDocs(r, emptyDoc()))), 'stable: no endless re-pushing');
  // A delta carries what the server lacks, and nothing once it has it.
  const delta = deltaDoc(coreOf(r), coreOf(d));
  assert.ok(Object.keys(delta.agg).length > 0);
  assert.equal(delta.rolledTo.s1.m, r.rolledTo.s1.m);
  assert.equal(delta.progress.s1.m, undefined, 'no rounds it already has');
  assert.equal(deltaDoc(coreOf(r), coreOf(mergeDocs(d, r))), null);
  // A reset drops aggregates of days before it.
  const reset = mergeDocs(r, doc({ resetAt: NOW }));
  assert.deepEqual(reset.agg, {});
  // The lesson length adjustment: the later change wins.
  assert.deepEqual(mergeDocs(doc({ lessonAdapt: { minutes: 10, at: 9, since: 9 } }), doc({ lessonAdapt: { minutes: 20, at: 3, since: 3 } })).lessonAdapt, { minutes: 10, at: 9, since: 9 });
  assert.equal(cleanAdapt({ minutes: 7, at: 1 }), null);
});

test('sessions: the version that knows how it ended wins; new lesson fields are kept by the server', () => {
  const base = { id: 'L', d: '2026-11-17', start: 10, end: 99, stages: [1], rounds: 30, correct: 30, minutes: 15, actual: 12.34, frac: 0.8, blocks: [{ i: 0, stage: 'mix', start: 10, end: 50, rounds: 30, h: [1, 2, 3] }, { i: 1, stage: 'bad', start: 1, end: 2 }] };
  const ended = { ...base, ended: 'early', reason: 'tired' };
  assert.equal(mergeDocs(doc({ sessions: [base] }), doc({ sessions: [ended] })).sessions[0].ended, 'early');
  assert.equal(mergeDocs(doc({ sessions: [ended] }), doc({ sessions: [base] })).sessions[0].ended, 'early');
  const clean = sanitiseCore({ sessions: [{ ...ended, reason: 'bored', ended: 'early' }, { ...base, id: 'M', ended: 'nope', frac: 7 }] }, new Set()).sessions;
  assert.deepEqual(clean[0], { id: 'L', start: 10, end: 99, rounds: 30, correct: 30, d: '2026-11-17', stages: [1], minutes: 15, ended: 'early', actual: 12.3, frac: 0.8, blocks: [{ i: 0, stage: 'mix', start: 10, end: 50, rounds: 30, h: [1, 2, 3] }] });
  assert.equal(clean[1].ended, undefined);
  assert.equal(clean[1].frac, 1);
});

test('rounds and readiness keep their answer-time fields; old ones stay as they were', () => {
  const valid = new Set(['m']);
  const out = sanitiseCore({
    progress: { s1: { m: [
      { c: 1, d: '2026-11-17', id: 'a', t: 1, rt: 1234.6, replays: 2, moves: 3, helped: true, interrupted: 1, junk: 1 },
      { c: 1, d: '2026-11-17', id: 'b', t: 2, rt: -5, replays: 0, moves: 'x' },
      { c: 1, d: '2026-11-01', id: 'old', t: 0 },
    ] } },
    readiness: [{ id: 'q', at: 1, d: '2026-11-17', correct: true, rt: 900, helped: 1 }],
  }, valid);
  assert.deepEqual(out.progress.s1.m, [
    { c: 1, d: '2026-11-17', id: 'a', t: 1, rt: 1235, replays: 2, moves: 3, helped: 1, interrupted: 1 },
    { c: 1, d: '2026-11-17', id: 'b', t: 2 },
    { c: 1, d: '2026-11-01', id: 'old', t: 0 },
  ]);
  assert.deepEqual(out.readiness, [{ id: 'q', at: 1, d: '2026-11-17', correct: true, rt: 900, helped: 1 }]);
});

test('an old document without aggregates or lesson fields stays valid and merges without loss', () => {
  const old = { settings: { speakWords: true, roundsPerSession: 10 }, settingsAt: 4, progress: { s1: { m: hourly(5, 50) }, s2: {} }, resetAt: 0, readiness: [], sessions: [{ id: 'S', d: '2026-09-01', start: 1, end: 2, stages: [1], rounds: 5, correct: 5 }] };
  const clean = sanitiseCore(old, new Set(['m']));
  assert.deepEqual([clean.agg, clean.months, clean.days, clean.lessonDays, clean.foldedTo, clean.sessionsTo, clean.lessonAdapt], [{}, {}, {}, {}, '', 0, null]);
  assert.equal(clean.settings.lessonMinutes, 15, '10 rounds, the old default, becomes 15 minutes');
  const m = mergeDocs(old, emptyDoc());
  assert.equal(m.progress.s1.m.length, 5);
  assert.equal(m.sessions.length, 1);
  // A roll-up of an old doc: nothing beyond 30 rounds, so the rounds stay raw; the old session rolls up.
  const r = rollUp(m, { shared: m, now: NOW });
  assert.equal(r.rolled, 0);
  assert.equal(r.sessions, 1);
});

test('a simulated year of 30-minute daily lessons stays small and bounded', () => {
  const data = JSON.parse(readFileSync(new URL('../../data/sounds.json', import.meta.url), 'utf8'));
  const reading = JSON.parse(readFileSync(new URL('../../data/reading.json', import.meta.url), 'utf8'));
  const sounds = data.sounds.map((s) => s.id);
  const words = reading.words.map((w) => `w:${w.word}`);
  let seed = 1;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  let d = emptyDoc();
  const start = Date.parse('2025-11-17T17:00:00Z');
  const sizes = [];
  for (let day = 0; day < 365; day++) {
    const t0 = start + day * DAY;
    const dd = dayOf(t0);
    // The child's world grows: new sounds every few days, See it after a month, words after four.
    const pools = { 1: sounds.slice(0, Math.min(sounds.length, 5 + Math.floor(day / 6))), 2: sounds.slice(0, Math.max(0, Math.floor((day - 30) / 6))), 3: words.slice(0, Math.max(0, Math.floor((day - 120) / 2))) };
    const ses = newId();
    const progress = { s1: {}, s2: {}, s3: {} };
    const blocks = [];
    for (let b = 0; b < 6; b++) {
      const stage = pools[(b % 3) + 1].length >= 2 ? (b % 3) + 1 : 1;
      const pool = pools[stage];
      for (let i = 0; i < 30; i++) { // 6 blocks of 30 rounds: 180 rounds a day
        const lo = Math.max(0, pool.length - 6);
        const id = rnd() < 0.7 ? pool[lo + Math.floor(rnd() * (pool.length - lo))] : pool[Math.floor(rnd() * pool.length)];
        const r = { c: rnd() < 0.9 ? 1 : 0, d: dd, id: newId(), t: t0 + b * 330000 + i * 10000, ses, rt: Math.round(800 + rnd() * 6000) };
        if (rnd() < 0.2) r.replays = 1;
        if (rnd() < 0.3) r.moves = 1 + Math.floor(rnd() * 3);
        if (rnd() < 0.05) r.helped = 1;
        (progress[`s${stage}`][id] ||= []).push(r);
      }
      blocks.push({ i: b, stage, start: t0 + b * 330000, end: t0 + b * 330000 + 300000, rounds: 30, h: [2, 3, 5, 6, 4, 4, 3, 2, 1] });
    }
    const lesson = { id: ses, d: dd, start: t0, end: t0 + 2e6, stages: [1, 2, 3], rounds: 180, correct: 160, minutes: 30, actual: 30, frac: 1, ended: 'completed', blocks };
    d = mergeDocs(d, doc({ progress, sessions: [lesson] }));
    d = mergeDocs(rollUp(d, { shared: d, now: t0 + DAY }).doc, emptyDoc());
    if (day % 91 === 90) sizes.push(JSON.stringify(sanitiseCore(coreOf(d), knownIds(data, reading))).length);
  }
  const core = sanitiseCore(coreOf(d), knownIds(data, reading));
  const size = JSON.stringify(core).length;
  const parts = Object.fromEntries(Object.entries(core).map(([key, v]) => [key, JSON.stringify(v).length]));
  const aggregates = parts.agg + parts.months + parts.days + parts.lessonDays + parts.rolledTo + parts.tries;
  console.log(`# a year of 30-minute daily lessons: ${(size / 1024).toFixed(0)} KB (raw rounds ${(parts.progress / 1024).toFixed(0)} KB, raw lessons ${(parts.sessions / 1024).toFixed(0)} KB, aggregates ${(aggregates / 1024).toFixed(0)} KB); by quarter: ${sizes.map((x) => `${(x / 1024).toFixed(0)} KB`).join(', ')}`);
  assert.ok(size < 600 * 1024, `${size} bytes`);
  assert.ok(aggregates < 150 * 1024, `aggregates ${aggregates} bytes`);
  // Growth is bounded: what still grows in the 4th quarter is new words (a new item gets its own
  // raw window) and about 15 KB a quarter of aggregates.
  assert.ok(sizes[3] - sizes[2] < 100 * 1024, `growth in the 4th quarter: ${sizes[3] - sizes[2]}`);
  // Nothing played was lost: every round is raw or in an aggregate.
  const all = 365 * 180;
  assert.equal(rawCount(core) + count(core), all);
});
