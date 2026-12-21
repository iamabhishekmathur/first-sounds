// Listening, not guessing (js/guess.js), and what it adds to the Tracker, the aggregates and sync.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  coolDownMs, isQuickGuess, guessState, noteGuessRound, listenFirstDue, notePause, requeue, dueItem, dropItem,
  shuffleOrder, roundGuessed, playWaitMs, COOL_DOWN_MS, QUICK_GUESS_MS, LISTEN_FIRST_STREAK, LISTEN_FIRST_SPACING, REQUEUE_AFTER,
} from '../../js/guess.js';
import { mulberry32, planRound } from '../../js/logic.js';
import { planReading, validateReading } from '../../js/reading.js';
import {
  speedSummary, dailySpeed, speedRows, speedByBlock, guessDaily, guessSummary, tryCounts, lessonGuessRate, GUESS_ALERT,
} from '../../js/tracker.js';
import { rollUp, readTries, writeTries, addTry, choicesOf, mergeTries, cleanTries, writeBucket, histOf } from '../../js/rollup.js';
import { mergeDocs, emptyDoc, sanitiseCore, coreOf, canon, deltaDoc } from '../../js/syncdoc.js';
import { readFileSync } from 'node:fs';

const TODAY = '2026-12-21';
let n = 0;
const r = (d, extra = {}) => ({ c: 1, d, id: `g${++n}`, t: Date.parse(`${d}T10:00:00Z`) + n, rt: 3000, nc: 2, ...extra });

/* ---------- the rules ---------- */

test('cool-down: 1.5 s after the first wrong tap, 2.5 s after the second, 3.5 s from the third on', () => {
  assert.deepEqual(COOL_DOWN_MS, [1500, 2500, 3500]);
  assert.equal(coolDownMs(0), 0);
  assert.equal(coolDownMs(1), 1500);
  assert.equal(coolDownMs(2), 2500);
  assert.equal(coolDownMs(3), 3500);
  assert.equal(coolDownMs(7), 3500);
  assert.equal(coolDownMs(2, [100, 200]), 200, 'the schedule can be tuned');
  assert.equal(coolDownMs(5, [100, 200]), 200);
});

test('quick guess: a wrong tap within 1.5 s of the choices becoming active; right answers never are', () => {
  assert.equal(QUICK_GUESS_MS, 1500);
  assert.equal(isQuickGuess({ wrong: true, at: 10400, activeAt: 10000 }), true);
  assert.equal(isQuickGuess({ wrong: true, at: 11499, activeAt: 10000 }), true);
  assert.equal(isQuickGuess({ wrong: true, at: 11500, activeAt: 10000 }), false, 'at 1.5 s it is no longer quick');
  assert.equal(isQuickGuess({ wrong: true, at: 15000, activeAt: 10000 }), false);
  assert.equal(isQuickGuess({ wrong: false, at: 10100, activeAt: 10000 }), false, 'a quick right answer is fine');
  assert.equal(isQuickGuess({ wrong: true, at: 10100, activeAt: undefined }), false);
});

test('a sound that never ends (blocked audio) holds the choices for its length plus a margin, at most 6 s', () => {
  assert.equal(playWaitMs(400), 1600);
  assert.equal(playWaitMs(null), 2700);
  assert.equal(playWaitMs(60000), 6000);
});

test('listen-first: after 3 guessing rounds in a row, then not again within 5 rounds', () => {
  let st = guessState();
  let done = 0;
  const round = (guessed) => { st = noteGuessRound(st, guessed); done++; return listenFirstDue(st, done); };
  assert.equal(round(true), false);
  assert.equal(round(true), false);
  assert.equal(round(false), false, 'a round without a guess starts the count again');
  assert.equal(round(true), false);
  assert.equal(round(true), false);
  assert.equal(round(true), true, `${LISTEN_FIRST_STREAK} in a row`);
  st = notePause(st, done); // shown before round 7
  assert.equal(st.streak, 0);
  const pausedAt = done;
  // Three more guessing rounds come at rounds 7-9: too soon (within 5 of the last pause).
  assert.equal(round(true), false);
  assert.equal(round(true), false);
  assert.equal(round(true), false, 'only 3 rounds since the pause');
  assert.equal(round(true), false, 'only 4 rounds since the pause');
  assert.equal(done - pausedAt, 4);
  assert.equal(round(true), true, `${LISTEN_FIRST_SPACING} rounds since the pause, still guessing`);
  assert.equal(noteGuessRound(undefined, true).streak, 1);
});

test('requeue: an item answered after a wrong tap comes back at least 3 rounds later, once per lesson', () => {
  let q = null;
  q = requeue(q, { stage: 1, id: 'm', done: 4 });
  assert.deepEqual(q.items, [{ stage: 1, id: 'm', due: 4 + REQUEUE_AFTER }]);
  assert.equal(dueItem(q, 5, [1]), null);
  assert.equal(dueItem(q, 6, [1]), null);
  assert.deepEqual(dueItem(q, 7, [1]), { stage: 1, id: 'm', due: 7 }, 'after 3 other rounds');
  assert.equal(dueItem(q, 9, [2]), null, 'not in a block of another stage');
  assert.deepEqual(dueItem(q, 9, [1, 2]), { stage: 1, id: 'm', due: 7 }, 'a mixed block may play it');
  q = dropItem(q, { stage: 1, id: 'm' });
  assert.equal(q.items.length, 0);
  q = requeue(q, { stage: 1, id: 'm', done: 9 });
  assert.equal(q.items.length, 0, 'once per item per lesson');
  q = requeue(q, { stage: 2, id: 'm', done: 9 });
  assert.equal(q.items.length, 1, 'the same sound in another stage is another item');
});

test('a queued item is planned as that target ("again"), or not at all when it cannot be played', () => {
  const data = JSON.parse(readFileSync(new URL('../fixtures/sounds.sample.json', import.meta.url), 'utf8'));
  const recorded = new Set(['m', 's', 'a', 't']);
  const rng = mulberry32(3);
  for (let i = 0; i < 20; i++) {
    const round = planRound({ data, recorded, progress: { s1: {}, s2: {} }, rng, stage: 1, forceId: 's', lastId: 's' });
    assert.equal(round.target.id, 's');
    assert.equal(round.reason, 'again');
  }
  assert.equal(planRound({ data, recorded, progress: { s1: {}, s2: {} }, rng, stage: 1, forceId: 'zz' }), null);
  const reading = JSON.parse(readFileSync(new URL('../fixtures/reading.sample.json', import.meta.url), 'utf8'));
  assert.equal(validateReading(reading, data).ok, true);
  const all = new Set([...data.sounds.map((s) => s.id), ...reading.words.map((x) => `w:${x.word}`)]);
  const solid = (id) => Array.from({ length: 6 }, (_, k) => ({ c: 1, d: k < 3 ? '2026-11-01' : '2026-11-02', id: `${id}${k}`, t: k }));
  const progress = { s1: {}, s2: Object.fromEntries(data.sounds.map((s) => [s.id, solid(s.id)])), s3: {} };
  const any = planReading({ reading, progress, recorded: all, rng });
  assert.ok(any, 'a word is available');
  for (let i = 0; i < 10; i++) {
    const plan = planReading({ reading, progress, recorded: all, rng, forceId: any.word.id, lastId: any.word.id });
    assert.equal(plan.word.id, any.word.id);
    assert.equal(plan.reason, 'again');
  }
  assert.equal(planReading({ reading, progress, recorded: all, rng, forceId: 'w:nope' }), null);
});

test('reshuffle: a uniform permutation (the tapped spot is never a sure thing)', () => {
  const rng = mulberry32(5);
  const seen = new Map();
  for (let i = 0; i < 3000; i++) {
    const o = shuffleOrder(3, rng);
    assert.deepEqual([...o].sort(), [0, 1, 2]);
    seen.set(o.join(''), (seen.get(o.join('')) || 0) + 1);
  }
  assert.equal(seen.size, 6);
  for (const c of seen.values()) assert.ok(c > 400 && c < 600, `about a sixth each: ${c}`);
  const two = new Map();
  for (let i = 0; i < 1000; i++) { const k = shuffleOrder(2, rng).join(''); two.set(k, (two.get(k) || 0) + 1); }
  assert.ok(two.get('01') > 400 && two.get('10') > 400, 'with 2 choices, staying and swapping are as likely');
});

test('roundGuessed: recorded for new rounds, estimated for older ones', () => {
  assert.deepEqual(roundGuessed({ c: 0, nc: 2, guesses: 1, wrong: [{ w: 'x' }], rt: 9000 }), { guessed: true, known: true, est: false });
  assert.deepEqual(roundGuessed({ c: 0, nc: 3, wrong: [{ w: 'x' }], rt: 900 }), { guessed: false, known: true, est: false }, 'a slow wrong tap is not a guess');
  assert.deepEqual(roundGuessed({ c: 1, nc: 2, rt: 500 }), { guessed: false, known: true, est: false });
  // Older rounds: a wrong tap, and taps on average under 2 s apart.
  assert.equal(roundGuessed({ c: 0, wrong: [{ w: 'x' }], rt: 2500 }).guessed, true);
  assert.equal(roundGuessed({ c: 0, wrong: [{ w: 'x' }, { w: 'y' }], rt: 5900 }).guessed, true);
  assert.equal(roundGuessed({ c: 0, wrong: [{ w: 'x' }, { w: 'y' }], rt: 6000 }).guessed, false);
  assert.equal(roundGuessed({ c: 0, wrong: [{ w: 'x' }], rt: 4000 }).guessed, false);
  assert.equal(roundGuessed({ c: 0, wrong: [{ w: 'x' }], rt: 2500 }).est, true);
  assert.equal(roundGuessed({ c: 1, rt: 900 }).known, true);
  assert.equal(roundGuessed({ c: 0, d: 'x' }).known, false, 'before wrong taps were recorded');
  assert.equal(roundGuessed({ c: 0, wrong: [{ w: 'x' }] }).known, false, 'no answer time');
  assert.equal(roundGuessed({ c: 0, p: 1 }).known, false, 'practised reading rounds have no choices');
});

/* ---------- the Tracker ---------- */

test('speed medians use right-first-time, unhelped, uninterrupted rounds only', () => {
  const progress = {
    s1: {
      m: [
        r('2026-12-20', { rt: 4000 }), r('2026-12-20', { rt: 6000 }),
        r('2026-12-20', { c: 0, rt: 700, wrong: [{ w: 'x' }], guesses: 1 }), r('2026-12-20', { c: 0, rt: 800, wrong: [{ w: 'y' }] }),
        r('2026-12-20', { rt: 500, helped: 1 }), r('2026-12-20', { rt: 600, interrupted: 1 }),
      ],
    },
    s2: {},
  };
  const s = speedSummary({ progress, today: TODAY });
  assert.deepEqual(s[1].now, { median: 5000, rounds: 2 }, 'the fast guessing rounds do not make it look better');
  assert.equal(dailySpeed({ progress, today: TODAY, n: 2 }).at(-2)[1], 5000);
  const rows = speedRows(progress, 1);
  assert.equal(rows[0].median, 5000);
  assert.equal(rows[0].rounds, 2);
  // Through the lesson: raw rounds the same way.
  const start = Date.parse('2026-12-20T09:59:00Z');
  const ses = [{ id: 'L', d: '2026-12-20', start, end: start + 6e5, rounds: 6, ft: 1, blocks: [{ i: 0, stage: 1, start, end: start + 6e5 }] }];
  const withSes = { s1: { m: progress.s1.m.map((x) => ({ ...x, ses: 'L' })) }, s2: {} };
  assert.deepEqual(speedByBlock({ progress: withSes, sessions: ses, today: TODAY }).map((x) => [x.rounds, x.median]), [[2, 5000]]);
  // Aggregates: an older bucket with wrong taps is never used for speed; a clean one is; tries rows are.
  const dirty = { '2026-12-10': { s1: { m: writeBucket({ n: 3, good: 1, replays: 0, helped: 0, wrong: 2, hist: histOf([800, 900, 9000]) }) } } };
  assert.equal(dailySpeed({ progress: {}, agg: dirty, today: TODAY, n: 30 }).find((x) => x.d === '2026-12-10')[1], null);
  const clean = { '2026-12-10': { s1: { m: writeBucket({ n: 2, good: 2, replays: 0, helped: 0, wrong: 0, hist: histOf([3000, 3100]) }) } } };
  assert.ok(dailySpeed({ progress: {}, agg: clean, today: TODAY, n: 30 }).find((x) => x.d === '2026-12-10')[1] >= 3000);
  const tries = { '2026-12-10': { s1: addTry(null, r('2026-12-10', { rt: 7000 }), 1) } };
  const both = dailySpeed({ progress: {}, agg: clean, tries, today: TODAY, n: 30 }).find((x) => x.d === '2026-12-10');
  assert.equal(both.n[1], 1, 'on a day with a tries row, that row is the aggregate source (no double count)');
});

test('guessing rate per day and per lesson', () => {
  const progress = {
    s1: {
      m: [
        r('2026-12-20', { ses: 'A' }), r('2026-12-20', { c: 0, wrong: [{ w: 'x' }], guesses: 1, ses: 'A' }),
        r('2026-12-20', { c: 0, wrong: [{ w: 'x' }], ses: 'A' }), r('2026-12-20', { c: 0, wrong: [{ w: 'x' }], guesses: 2, ses: 'A' }),
        r('2026-12-21', { ses: 'B' }),
      ],
    },
  };
  const days = guessDaily({ progress, today: TODAY, n: 3 });
  assert.equal(days.at(-2).rate, 0.5, '2 of 4 rounds had a quick guess');
  assert.equal(days.at(-2).guessed, 2);
  assert.equal(days.at(-1).rate, 0);
  assert.equal(days[0].rate, null, 'no rounds: no rate');
  const lesson = lessonGuessRate({ id: 'A' }, progress);
  assert.deepEqual(lesson, { rate: 0.5, rounds: 4, est: false });
  assert.deepEqual(lessonGuessRate({ id: 'C', gk: 10, guessed: 3 }, progress), { rate: 0.3, rounds: 10, est: false }, 'from the lesson\'s own counts');
  assert.equal(lessonGuessRate({ id: 'Z' }, progress), null);
  const gs = guessSummary({ progress, today: TODAY });
  assert.equal(gs.now.rate, 0.4);
  assert.equal(gs.alert, false, 'too few rounds to say');
  const many = { s1: { m: Array.from({ length: 20 }, (_, i) => r('2026-12-19', i % 2 ? { c: 0, wrong: [{ w: 'x' }], guesses: 1 } : {})) } };
  assert.ok(guessSummary({ progress: many, today: TODAY }).now.rate > GUESS_ALERT);
  assert.equal(guessSummary({ progress: many, today: TODAY }).alert, true);
});

test('chance: 1/2 for 2 choices and 1/3 for 3, weighted by the rounds played', () => {
  const progress = { s1: { m: [r('2026-12-20', { nc: 2 }), r('2026-12-20', { nc: 3 }), r('2026-12-20', { nc: 3 }), r('2026-12-20', { nc: 3, p: 1 })] }, s3: { 'w:mat': [r('2026-12-20', { nc: 2 })] } };
  const d = guessDaily({ progress, today: TODAY, n: 2 }).at(-2);
  assert.equal(d.checked, 4, 'a practised round has no choices');
  assert.ok(Math.abs(d.chanceAcc - (0.5 + 1 / 3 + 1 / 3 + 0.5) / 4) < 1e-9);
  // Older rounds without nc: 2 while the sound has fewer than 6 earlier rounds, then 3; reading 2.
  const old = { s1: { s: Array.from({ length: 8 }, (_, i) => ({ c: 1, d: '2026-12-20', id: `o${i}`, t: i, rt: 2000 })) } };
  const od = guessDaily({ progress: old, today: TODAY, n: 2 }).at(-2);
  assert.ok(Math.abs(od.chanceAcc - (6 * 0.5 + 2 / 3) / 8) < 1e-9);
  // With a roll-up watermark, earlier rounds existed: 3 choices.
  const rolled = guessDaily({ progress: old, rolledTo: { s1: { s: 1 } }, today: TODAY, n: 2 }).at(-2);
  assert.ok(Math.abs(rolled.chanceAcc - 1 / 3) < 1e-9);
  assert.equal(choicesOf({ wrong: [{ w: 'a' }, { w: 'b' }] }, 1, 0), 3, 'two different wrong taps: there were 3 choices');
  assert.equal(choicesOf({}, 3, 99), 2, 'Read it checks have 2 pictures');
  // Rolled-up days count too, from their tries rows.
  const tries = { '2026-12-19': { s1: writeTries({ n: 10, checked: 10, first: 4, guessed: 5, guesses: 7, chance: 4, pauses: 1, est: 0, hist: [] }) } };
  const t = guessDaily({ progress: {}, tries, today: TODAY, n: 3 }).at(-3);
  assert.deepEqual([t.checked, t.first, t.guessed, t.known, t.pauses], [10, 4, 5, 10, 1]);
  assert.ok(Math.abs(t.chanceAcc - 0.4) < 1e-9);
  assert.equal(tryCounts(progress).get('1|2026-12-20').checked, 3);
});

/* ---------- aggregates and sync ---------- */

test('roll-up: rounds go into a tries row per day and stage, folded into its month after 30 days', () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  const hist = Array.from({ length: 36 }, (_, i) => ({
    c: i % 4 ? 1 : 0, d: '2026-12-01', id: `x${String(i).padStart(2, '0')}`, t: Date.parse('2026-12-01T10:00:00Z') + i, rt: 2000, nc: 2,
    ...(i % 4 ? {} : { wrong: [{ w: 'a' }], guesses: 1, lf: 1 }),
  }));
  const doc = { progress: { s1: { m: hist } }, sessions: [] };
  const out = rollUp(doc, { shared: doc, now }).doc;
  const row = readTries(out.tries['2026-12-01'].s1);
  assert.deepEqual([row.n, row.checked, row.first, row.guessed, row.guesses, row.pauses], [6, 6, 4, 2, 2, 2]);
  assert.ok(Math.abs(row.chance - 3) < 0.01);
  assert.equal(row.hist.reduce((a, b) => a + b, 0), 4, 'first tries only in the speed histogram');
  // 40 days later the day is folded into the month.
  const later = rollUp(out, { shared: out, now: now + 40 * 864e5 }).doc;
  assert.equal(later.tries['2026-12-01'], undefined);
  assert.equal(readTries(later.tries['2026-12'].s1).guessed, readTries(out.tries['2026-12-01'].s1).guessed + readTries(later.tries['2026-12'].s1).guessed - row.guessed);
});

test('syncdoc: new round, lesson, readiness and tries fields are kept; old docs stay valid; merges converge', () => {
  const ids = new Set(['m', 's']);
  const round = { c: 0, d: '2026-12-20', id: 'r1', t: 5, nc: 3, guesses: 2, lf: 1, again: 1, wrong: [{ w: 'x', s: 's' }], rt: 900, extra: 'no' };
  const ses = { id: 'L', d: '2026-12-20', start: 1, end: 9, rounds: 4, correct: 1, gk: 4, guessed: 9, pauses: 1, ft: 1 };
  const triesRow = writeTries({ n: 4, checked: 4, first: 1, guessed: 2, guesses: 3, chance: 1.5, pauses: 1, est: 0, hist: histOf([2000]) });
  const input = {
    progress: { s1: { m: [round, { c: 1, d: '2026-12-01', id: 'old', t: 1 }] } },
    sessions: [ses], readiness: [{ id: 'q', at: 3, correct: false, guess: 1 }],
    tries: { '2026-12-20': { s1: triesRow, s9: [1] }, '2026-11': { s2: triesRow }, nonsense: { s1: [1] } },
  };
  const out = sanitiseCore(input, ids);
  const kept = out.progress.s1.m[0];
  assert.deepEqual([kept.nc, kept.guesses, kept.lf, kept.again, kept.extra], [3, 2, 1, 1, undefined]);
  assert.deepEqual(out.progress.s1.m[1], { c: 1, d: '2026-12-01', id: 'old', t: 1 }, 'an old round is unchanged');
  assert.deepEqual([out.sessions[0].gk, out.sessions[0].guessed, out.sessions[0].pauses, out.sessions[0].ft], [4, 4, 1, 1], 'guessed is at most gk');
  assert.equal(out.readiness[0].guess, 1);
  assert.deepEqual(Object.keys(out.tries).sort(), ['2026-11', '2026-12-20']);
  assert.deepEqual(out.tries['2026-12-20'], { s1: triesRow });
  assert.deepEqual(cleanTries({ '2026-12-20': { s1: 'x' } }), {});
  // An old doc (no tries, rounds without the new fields) merges with a new one without loss.
  const old = { ...emptyDoc(), progress: { s1: { m: [{ c: 1, d: '2026-12-01', id: 'old', t: 1 }] }, s2: {}, s3: {} } };
  delete old.tries;
  const merged = mergeDocs(old, { ...emptyDoc(), ...out });
  assert.equal(merged.progress.s1.m.length, 2);
  assert.deepEqual(merged.tries['2026-12-20'], { s1: triesRow });
  assert.equal(canon(mergeDocs(old, out)), canon(mergeDocs(out, old)), 'commutative');
  // Tries rows merge like day totals: per key the row with more rounds, never a sum.
  const bigger = writeTries({ ...readTries(triesRow), n: 6, checked: 6 });
  assert.deepEqual(mergeTries({ d: { s1: triesRow } }, { d: { s1: bigger } }), { d: { s1: bigger } });
  // A push sends the tries rows the server lacks, and then nothing more.
  const local = { ...emptyDoc(), tries: { '2026-12-20': { s1: triesRow } } };
  const delta = deltaDoc(local, emptyDoc());
  assert.deepEqual(delta.tries, local.tries);
  const server = mergeDocs(emptyDoc(), sanitiseCore(delta, ids));
  assert.equal(deltaDoc(local, server), null);
  // Folded days are dropped from the merge (their month row has them).
  const folded = mergeDocs({ ...emptyDoc(), foldedTo: '2026-12-25', tries: { '2026-12-20': { s1: triesRow }, '2026-12': { s1: triesRow } } }, emptyDoc());
  assert.deepEqual(Object.keys(folded.tries), ['2026-12']);
  assert.ok(coreOf(merged).tries);
});
