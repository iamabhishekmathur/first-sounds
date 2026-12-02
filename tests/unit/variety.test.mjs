// Less repetition: the new Auto thresholds, See it earlier, new sounds when Hear it is stuck, 3 choices
// sooner, picture rotation, no triple repeats, alternating blocks, the celebration rotation, and the
// grown-up card rule (js/logic.js, js/lesson.js, js/grownup.js).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as L from '../../js/logic.js';
import { planBlocks, blockCycle } from '../../js/lesson.js';
import {
  CELEBRATIONS, celebrationAt, showCard, helpedCount, cardLines, childName, hintLine, loadPrefs, savePrefs, CARD_LESSONS,
} from '../../js/grownup.js';
import { writeBucket } from '../../js/rollup.js';

const data = JSON.parse(readFileSync(new URL('../fixtures/sounds.sample.json', import.meta.url), 'utf8'));
const byId = new Map(data.sounds.map((s) => [s.id, s]));
const G1 = ['m', 's', 'a', 't'];
const ALL = new Set(data.sounds.map((s) => s.id));
afterEach(() => L.configureQuick(null));

/** n rounds spread over the given days, right first time, answered in rtMs. */
const rounds = (n, days, rtMs = 9000) => Array.from({ length: n }, (_, i) => ({ c: 1, d: days[i % days.length], rt: rtMs, id: `r${i}` }))
  .sort((x, y) => (x.d < y.d ? -1 : x.d > y.d ? 1 : 0));
const solid = (days = ['2026-11-01', '2026-11-02']) => rounds(6, days, 2000);

/* ---------- Auto ---------- */

test('Auto is 8 s for sounds and 10 s for reading; the presets are unchanged', () => {
  assert.deepEqual(L.QUICK_DEFAULT_MS, { sounds: 8000, reading: 10000 });
  assert.equal(L.quickFromSetting('auto', 'sounds'), 8000);
  assert.equal(L.quickFromSetting('auto', 'reading'), 10000);
  assert.deepEqual(L.QUICK_PRESETS.map((n) => L.quickFromSetting(n, 'sounds')), [3000, 5000, 8000, 12000]);
  // Re-evaluating existing rounds under the new Auto: 6-8 s answers now count as quick (status can only go up).
  const hist = rounds(6, ['2026-11-30', '2026-12-01'], 7500);
  assert.equal(L.soundStatus(hist, 5000), 'learning', 'under the old 5 s');
  assert.equal(L.soundStatus(hist), 'solid', 'under the new Auto');
  assert.equal(hist.length, 6, 'nothing is removed');
});

/* ---------- See it earlier ---------- */

test('See it: solid in Hear it, or at least 8 eligible Hear it rounds on at least 2 days', () => {
  const p = {
    s1: {
      m: solid(), // solid
      s: rounds(8, ['2026-11-01', '2026-11-02']), // 8 slow rounds, 2 days: in
      a: rounds(7, ['2026-11-01', '2026-11-02']), // 7: not yet
      t: rounds(12, ['2026-11-01']), // one day only: not yet
    },
    s2: {},
  };
  assert.equal(L.statusOf(p, 1, 's'), 'learning', 's is not solid (slow answers)');
  assert.deepEqual(G1.map((id) => L.seeItReady(p, id)), [true, true, false, false]);
  assert.deepEqual(L.candidates(data, new Set(G1), p, 2).map((x) => x.id), ['m', 's']);
  // Practised reading rounds never count; a sound never in Hear it is never in See it.
  const prac = { s1: { s: rounds(8, ['2026-11-01', '2026-11-02']).map((r, i) => (i < 1 ? { ...r, p: 1 } : r)) } };
  assert.equal(L.seeItReady(prac, 's'), false);
  assert.equal(L.seeItReady({ s1: {} }, 'm'), false);
  assert.deepEqual(L.practiceOf(p.s1.s), { rounds: 8, days: 2 });
});

/* ---------- new sounds when Hear it is stuck ---------- */

const D = ['2026-11-20', '2026-11-23', '2026-11-30', '2026-12-01'];

test('stuck: every learning sound has 10+ rounds on 3+ days and none became solid in the last 3 practice days', () => {
  const stuck = { s1: Object.fromEntries(G1.map((id) => [id, rounds(12, D)])) };
  assert.equal(L.introStuck(stuck, G1), true);
  // One learning sound with only 9 rounds: not stuck.
  assert.equal(L.introStuck({ s1: { ...stuck.s1, t: rounds(9, D) } }, G1), false);
  // 10 rounds on only 2 days: not stuck.
  assert.equal(L.introStuck({ s1: { ...stuck.s1, t: rounds(10, D.slice(0, 2)) } }, G1), false);
  // A sound that became solid on one of the last 3 practice days: progress is being made.
  const late = [...rounds(6, ['2026-11-20'], 9000), ...rounds(6, ['2026-11-30', '2026-12-01'], 2000)];
  assert.equal(L.soundStatus(late), 'solid');
  assert.equal(L.introStuck({ s1: { ...stuck.s1, t: late } }, G1), false);
  // A sound solid long before the window does not count as recent progress.
  const early = [...rounds(6, ['2026-11-01', '2026-11-02'], 2000), ...rounds(6, D, 2000)].map((r, i) => ({ ...r, id: `e${i}` }));
  assert.equal(L.introStuck({ s1: { ...stuck.s1, t: early } }, G1), true);
  // Nothing learning: not stuck (the normal rules introduce new sounds).
  assert.equal(L.introStuck({ s1: Object.fromEntries(G1.map((id) => [id, solid()])) }, G1), false);
});

test('stuck opens the next group (its first sound only, in order) even though group 1 is not all solid', () => {
  const rec = new Set([...G1, 'p', 'n', 'i', 'sh']);
  const stuck = { s1: Object.fromEntries(G1.map((id) => [id, rounds(12, D)])) };
  assert.deepEqual(L.candidates(data, rec, stuck, 1).map((x) => x.id), [...G1, 'p', 'n', 'i', 'sh']);
  const notStuck = { s1: { ...stuck.s1, t: rounds(4, D) } };
  assert.deepEqual(L.candidates(data, rec, notStuck, 1).map((x) => x.id), G1);
  // chooseTarget: 4 learning over a cap of 3: stuck still brings in the next sound (up to 6 learning).
  const cands = L.candidates(data, rec, stuck, 1);
  const r = L.chooseTarget({ cands, progress: stuck, stage: 1, rng: L.mulberry32(3), maxLearning: 3, maxNew: 2 });
  assert.deepEqual([r.sound.id, r.reason], ['p', 'new']);
  // Not stuck with the same cap: no new sound.
  const nsCands = [...G1, 'p'].map((id) => byId.get(id));
  for (let seed = 1; seed < 30; seed++) {
    const x = L.chooseTarget({ cands: nsCands, progress: notStuck, stage: 1, rng: L.mulberry32(seed), maxLearning: 3 });
    assert.notEqual(x.sound.id, 'p');
  }
  // The learning cap still applies: with 6 learning, nothing new even when stuck.
  const six = { s1: Object.fromEntries([...G1, 'p', 'n'].map((id) => [id, rounds(12, D)])) };
  const c6 = [...G1, 'p', 'n', 'i'].map((id) => byId.get(id));
  for (let seed = 1; seed < 30; seed++) {
    const x = L.chooseTarget({ cands: c6, progress: six, stage: 1, rng: L.mulberry32(seed), maxLearning: 4 });
    assert.notEqual(x.sound.id, 'i', 'at most 6 learning');
  }
  // Only Hear it is affected.
  const s2 = L.chooseTarget({ cands: nsCands, progress: { s2: notStuck.s1 }, stage: 2, rng: L.mulberry32(1), maxLearning: 3 });
  assert.notEqual(s2.sound.id, 'p');
});

/* ---------- 3 choices ---------- */

test('3 choices once a sound has 6 eligible rounds in the stage, even if slow (not solid)', () => {
  assert.equal(L.choiceCount(rounds(5, ['d1'], 20000)), 2);
  assert.equal(L.choiceCount(rounds(6, ['d1'], 20000)), 3);
  assert.equal(L.choiceCount([...rounds(5, ['d1'], 20000), { c: 1, d: 'd1', p: 1 }]), 2, 'practised rounds do not count');
  assert.equal(L.choiceCount([]), 2);
});

/* ---------- picture rotation and choice sets ---------- */

test('pictures rotate: every word of the target is the answer once before any repeats', () => {
  const target = byId.get('m');
  const own = L.wordsWithSound(data, 'm', 'start').map((w) => w.word);
  assert.ok(own.length >= 4);
  for (let seed = 1; seed < 6; seed++) {
    const rng = L.mulberry32(seed);
    let rot = null;
    const answers = [];
    for (let i = 0; i < own.length * 2; i++) {
      const choices = L.pickPictureChoices({ data, target, targetStatus: 'learning', n: 3, rng, usedAnswers: rot?.used?.m || [], avoidSet: rot?.last?.m || null });
      answers.push(choices.find((c) => c.correct).word);
      rot = L.noteChoices(rot, 'm', choices);
    }
    assert.equal(new Set(answers.slice(0, own.length)).size, own.length, `first cycle covers every picture: ${answers}`);
    assert.equal(new Set(answers.slice(own.length)).size, own.length, `second cycle too: ${answers}`);
  }
});

test('the exact same choice set never comes twice in a row for a sound (pictures and letters)', () => {
  // One word only: the answer has to repeat, the distractors must change.
  const one = { ...data, words: [...data.words.filter((w) => w.phonemes[0] !== 'm'), { word: 'moon', emoji: '🌙', phonemes: ['m', 'oo', 'n'] }] };
  const target = byId.get('m');
  const rng = L.mulberry32(4);
  let last = null;
  for (let i = 0; i < 40; i++) {
    const choices = L.pickPictureChoices({ data: one, target, targetStatus: 'learning', n: 2, rng, mode: 'anywhere', avoidSet: last });
    const key = L.choicesKey(choices);
    assert.notEqual(key, last, `round ${i}`);
    last = key;
  }
  let lastL = null;
  for (let i = 0; i < 40; i++) {
    const choices = L.pickLetterChoices({ data, target, targetStatus: 'learning', n: 2, rng, avoidSet: lastL });
    const key = L.choicesKey(choices);
    assert.notEqual(key, lastL);
    lastL = key;
  }
  assert.equal(L.choiceSetKey(['b', 'a']), L.choiceSetKey(['a', 'b']), 'order does not matter');
});

test('planRound uses the rotation', () => {
  const p = { s1: { m: rounds(3, ['d1']) }, s2: {} };
  let rot = null;
  const seen = [];
  const rng = L.mulberry32(9);
  for (let i = 0; i < 4; i++) {
    const r = L.planRound({ data, recorded: new Set(['m']), progress: p, rng, stage: 1, rotation: rot });
    seen.push(r.choices.find((c) => c.correct).word);
    rot = L.noteChoices(rot, r.target.id, r.choices);
  }
  assert.equal(new Set(seen).size, 4, `${seen}`);
});

/* ---------- never three in a row ---------- */

test('never the same target three times in a row', () => {
  const m = byId.get('m');
  const s = byId.get('s');
  const st = (x) => (x.id === 'm' ? 'learning' : 'not_started');
  assert.equal(L.avoidTriple({ sound: m, reason: 'learning' }, [m, s], ['m', 'm'], L.mulberry32(1), st).sound.id, 's');
  assert.equal(L.avoidTriple({ sound: m, reason: 'learning' }, [m, s], ['s', 'm'], L.mulberry32(1), st).sound.id, 'm', 'twice is fine');
  assert.equal(L.avoidTriple({ sound: m, reason: 'learning' }, [m], ['m', 'm']).sound.id, 'm', 'no other sound: nothing else to play');
  // Through chooseTarget, with a long played sequence: never 3 in a row when there is a choice.
  const cands = G1.map((id) => byId.get(id));
  const p = { s1: { m: rounds(3, ['d1']) } }; // m learning, the rest new; the per-lesson new limit reached
  const recent = [];
  for (let i = 0; i < 60; i++) {
    const r = L.chooseTarget({ cands, progress: p, stage: 1, rng: L.mulberry32(i + 1), newThisSession: 9, recent, lastId: recent.at(-1) ?? null });
    recent.push(r.sound.id);
    const n = recent.length;
    if (n >= 3) assert.ok(!(recent[n - 1] === recent[n - 2] && recent[n - 2] === recent[n - 3]), recent.join(','));
  }
});

/* ---------- blocks alternate ---------- */

test('blocks alternate whenever 2 stages have at least 2 targets each', () => {
  const st = (n1, n2, solid = 0) => ({ 1: { n: n1, solid, work: true }, 2: { n: n2, solid: 0, work: true }, 3: { n: 0, solid: 0, work: false } });
  const stages = (minutes, s) => planBlocks({ minutes, stages: s }).map((b) => b.stage);
  assert.deepEqual(stages(15, st(5, 5)), [1, 2, 1], 'nothing solid yet: Hear it and See it take turns');
  assert.deepEqual(stages(30, st(5, 2)), [1, 2, 1, 2, 1, 2]);
  assert.deepEqual(stages(15, st(5, 5, 2)), [1, 2, 'mix'], 'with solid sounds, the mixed review joins in');
  assert.deepEqual(stages(15, st(5, 1)), [1, 1, 1], 'See it with one target: no blocks of its own yet');
  assert.deepEqual(blockCycle(st(5, 5)), [1, 2]);
  for (const s of [st(5, 5), st(5, 2), st(5, 5, 2), st(2, 9, 2)]) {
    for (const m of [10, 15, 20, 30]) {
      const plan = stages(m, s);
      for (let i = 1; i < plan.length; i++) assert.notEqual(plan[i], plan[i - 1], `${m}: ${plan}`);
      assert.ok(plan.includes(2) || plan.includes('mix'), 'never a lesson of Hear it only');
    }
  }
});

/* ---------- celebrations ---------- */

test('about 6 calm celebrations, taking turns', () => {
  assert.equal(CELEBRATIONS.length, 6);
  assert.equal(new Set(CELEBRATIONS.map((c) => c.emoji)).size, 6, 'different pictures');
  for (let k = 0; k < 20; k++) assert.notEqual(celebrationAt(k).id, celebrationAt(k + 1).id, 'consecutive lessons differ');
  assert.equal(new Set(Array.from({ length: 6 }, (_, k) => celebrationAt(k + 3).id)).size, 6, 'all 6 before any repeats');
  assert.equal(celebrationAt(-1).id, CELEBRATIONS.at(-1).id);
  for (const c of CELEBRATIONS) {
    assert.ok(c.text.length < 110 && /^All done/.test(c.text), c.text);
    if (c.sound) assert.match(c.text, new RegExp(`${c.sound}{3}`), `${c.text} says the parent's sound`);
  }
});

/* ---------- the grown-up card and hints ---------- */

test('the grown-up card: the first 5 lessons on a device, until "helped" is used 3 times, unless turned off', () => {
  assert.equal(showCard({ shown: 0, helped: 0 }), true);
  assert.equal(showCard({ shown: CARD_LESSONS - 1, helped: 2 }), true);
  assert.equal(showCard({ shown: CARD_LESSONS, helped: 0 }), false, 'after 5 lessons');
  assert.equal(showCard({ shown: 0, helped: 3 }), false, 'helped used 3 times');
  assert.equal(showCard({ shown: 0, off: true }), false, "don't show again");
  assert.equal(showCard({ shown: 0, hints: false }), false, 'hints turned off');
});

test('helped is counted from raw rounds, readiness and the aggregates', () => {
  const bucket = writeBucket({ n: 4, good: 1, replays: 0, helped: 2, wrong: 0, hist: [] });
  const n = helpedCount({
    progress: { s1: { m: [{ c: 1, d: 'd', helped: 1 }, { c: 1, d: 'd' }] }, s3: { 'w:mat': [{ c: 1, d: 'd', helped: 1 }] } },
    readiness: [{ helped: 1 }, {}],
    rollup: { agg: { '2026-11-01': { s1: { m: bucket } } }, months: { '2026-09': { s2: { s: bucket } } }, days: { '2026-09-01': { s1: bucket } } },
  });
  assert.equal(n, 3 + 2 + 2);
  assert.equal(helpedCount({}), 0);
});

test('card and hint texts: no hard-coded name, TV and touch versions', () => {
  assert.equal(childName({}), 'your child');
  const tv = cardLines({ tv: true, name: 'your child' });
  assert.equal(tv[0], 'Let your child answer out loud, then press OK on the right picture.');
  assert.match(tv[1], /HOLD OK for 1 second/);
  assert.match(tv[2], /press Up to Stop and choose Tired or Interrupted/);
  const touch = cardLines({ tv: false });
  assert.match(touch[1], /PRESS AND HOLD the picture/);
  assert.match(touch[2], /hold Stop/);
  assert.equal(hintLine(true), 'Helped? Hold OK on the answer');
  assert.equal(hintLine(false), 'Helped? Press and hold the answer.');
});

test('device prefs: defaults, saved and read back, and storage that throws', () => {
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
  assert.deepEqual(loadPrefs(store), { shown: 0, off: false, hints: true, turn: null });
  savePrefs({ shown: 2, hints: false }, store);
  savePrefs({ turn: 4 }, store);
  assert.deepEqual(loadPrefs(store), { shown: 2, off: false, hints: false, turn: 4 });
  const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  assert.deepEqual(loadPrefs(broken), { shown: 0, off: false, hints: true, turn: null });
  assert.equal(savePrefs({ shown: 1 }, broken).shown, 1);
  assert.ok(ALL.size > 0);
});
