// Scheduling and mastery. Pure functions only: no DOM, no storage, no clock.
// Randomness comes in as `rng` (a function returning [0,1)) and dates as 'YYYY-MM-DD' strings.

// Rounds kept per sound per stage. Mastery looks at the last 6 only; the rest feeds the parent's
// Tracker (per-sound days practised and trends). Bounded so the sync doc stays small.
export const HISTORY_KEEP = 30;
/** Reading rounds kept per word (stage 3): words are many, so fewer than per sound. */
export const WORD_HISTORY_KEEP = 12;
/**
 * Raw rounds kept per item before the daily roll-up (js/rollup.js) folds the older ones into the
 * aggregates: the roll-up keeps HISTORY_KEEP (words: WORD_HISTORY_KEEP); this only bounds the doc
 * if a device never rolls up.
 */
export const RAW_CAP = 400;
/** A sound needs at least this many words with it in a position to be tested in that position. */
export const MIN_WORDS_FOR_MODE = 4;
export const MIN_WORDS_FOR_TARGET = MIN_WORDS_FOR_MODE;
/** Position modes, in the order children develop the skill. */
export const POSITION_MODES = ['start', 'end', 'anywhere'];
export const REVIEW_SHARE = 0.25;
export const MAX_LEARNING_BEFORE_NEW = 3;
export const MAX_NEW_PER_SESSION = 2;
/** The scheduler scales with the lesson: at most this many learning items before a new one. */
export const MAX_LEARNING_CAP = 6;
/** Quick-answer presets offered in Settings (seconds); "Auto" is the other choice. */
export const QUICK_PRESETS = [3, 5, 8, 12];
/**
 * What Auto means (ms): 8 s for sounds (Hear it, See it), 10 s for reading. An adult presses OK on
 * the remote after the child has answered out loud, so a quick answer takes longer than a tap.
 */
export const QUICK_DEFAULT_MS = { sounds: 8000, reading: 10000 };
/** A round slower than this (or hidden part way) is "interrupted": left out of speed figures. */
export const RT_INTERRUPT_MS = 60000;

/* ---------- small helpers ---------- */

export function dayKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Deterministic PRNG for tests and reproducible sessions. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick(list, rng) {
  return list[Math.floor(rng() * list.length)];
}

export function shuffle(list, rng) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const soundById = (data) => new Map(data.sounds.map((s) => [s.id, s]));
export const displayGrapheme = (sound) => sound.graphemes[0];

export function wordsStartingWith(data, id) {
  return data.words.filter((w) => w.phonemes[0] === id);
}

export const lastPhoneme = (w) => w.phonemes[w.phonemes.length - 1];

/** Does the word have sound `id` in position `mode` ('start' | 'end' | 'anywhere')? */
/**
 * Is phoneme index i of the word an unstressed reduced vowel (schwa)? The data lists them in the
 * optional `reduced` field. Such a position is not the vowel the parent recorded ("uh" in "apple" is
 * not the u of "sun"), so it never makes a word a right answer and never counts towards a mode.
 */
export const isReduced = (word, i) => Array.isArray(word.reduced) && word.reduced.includes(i);

/** Indices of the word's phonemes that are full (not reduced) sounds. */
const fullAt = (word, i) => !isReduced(word, i);

/**
 * Does the word have sound `id` in position `mode` ('start' | 'end' | 'anywhere'), counting only
 * full (not reduced) positions? Used for right answers and modes. Distractors use the stricter
 * "contains the sound at all" (see pickPictureChoices).
 */
export function hasSoundAt(word, id, mode) {
  const last = word.phonemes.length - 1;
  if (mode === 'end') return word.phonemes[last] === id && fullAt(word, last);
  if (mode === 'anywhere') return word.phonemes.some((p, i) => p === id && fullAt(word, i));
  return word.phonemes[0] === id && fullAt(word, 0);
}

/**
 * The sound a word "represents" when position `mode` is tested: its first or last sound (none for
 * 'anywhere', or when that position is a reduced vowel).
 */
export function soundAt(word, mode) {
  if (mode === 'anywhere') return null;
  const i = mode === 'end' ? word.phonemes.length - 1 : 0;
  return fullAt(word, i) ? word.phonemes[i] : null;
}

/** The phoneme at the tested position whatever its stress (for the confusable rule and grouping). */
const phonemeAt = (word, mode) => (mode === 'end' ? lastPhoneme(word) : word.phonemes[0]);

export function wordsWithSound(data, id, mode) {
  return data.words.filter((w) => hasSoundAt(w, id, mode));
}

const modeCache = new WeakMap();

/**
 * Each sound's position mode, worked out from the words (never from the sound id):
 * 'start' if at least 4 words start with it, otherwise 'end' if at least 4 end with it, otherwise
 * 'anywhere' if at least 4 contain it, otherwise null (not a game target).
 * Returns Map id -> { mode, start, end, anywhere } (the counts explain the choice to the parent).
 */
export function soundModes(data) {
  const cached = modeCache.get(data);
  if (cached && cached.words === data.words && cached.sounds === data.sounds) return cached.map;
  const count = () => new Map();
  const start = count();
  const end = count();
  const any = count();
  const inc = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  for (const w of data.words) {
    if (!Array.isArray(w.phonemes) || !w.phonemes.length) continue;
    // Only full (not reduced) positions count.
    const last = w.phonemes.length - 1;
    if (fullAt(w, 0)) inc(start, w.phonemes[0]);
    if (fullAt(w, last)) inc(end, w.phonemes[last]);
    for (const p of new Set(w.phonemes.filter((_, i) => fullAt(w, i)))) inc(any, p);
  }
  const map = new Map();
  for (const s of data.sounds) {
    const c = { start: start.get(s.id) || 0, end: end.get(s.id) || 0, anywhere: any.get(s.id) || 0 };
    const mode = c.start >= MIN_WORDS_FOR_MODE ? 'start' : c.end >= MIN_WORDS_FOR_MODE ? 'end' : c.anywhere >= MIN_WORDS_FOR_MODE ? 'anywhere' : null;
    map.set(s.id, { mode, ...c });
  }
  modeCache.set(data, { words: data.words, sounds: data.sounds, map });
  return map;
}

/** The position mode of one sound, or null when it is not a game target. */
export function positionMode(data, id) {
  const m = soundModes(data).get(id);
  return m ? m.mode : null;
}

/** Sounds usable as targets in stages 1 and 2: those with a position mode. */
export function targetEligibleIds(data) {
  return new Set([...soundModes(data)].filter(([, m]) => m.mode).map(([id]) => id));
}

/** Sounds in group order, then file order. */
export function introOrder(data) {
  return data.sounds
    .map((s, i) => ({ s, i }))
    .sort((x, y) => x.s.group - y.s.group || x.i - y.i)
    .map((x) => x.s);
}

/* ---------- mastery ---------- */

/*
 * Quick answers. A round is "good" when it is right first time (no wrong taps), not marked as
 * helped, not interrupted, and answered within the quick-answer threshold. The threshold comes from
 * Settings ('auto' or 3/5/8/12 s, separately for sounds and reading). The app tells these rules
 * where to read it with configureQuick; without that, the defaults apply. Kept in one place so every
 * rule (mastery, unlocking, choices, reading, the Learning path, the Tracker) uses the same one.
 */
let quickSource = null;

/** fn() -> { sounds: ms, reading: ms }; null restores the defaults. */
export function configureQuick(fn) { quickSource = typeof fn === 'function' ? fn : null; }

/**
 * The threshold Auto stands for. For now the default for its kind. HOOK: an adaptive threshold
 * (for example from the child's own recent answer times) would be worked out here, from `rounds`.
 */
export function autoQuickMs(kind, rounds = null) { // eslint-disable-line no-unused-vars
  return QUICK_DEFAULT_MS[kind] || QUICK_DEFAULT_MS.sounds;
}

/** A Settings value ('auto' or seconds) as a threshold in ms. */
export function quickFromSetting(value, kind) {
  const n = Number(value);
  return value !== 'auto' && QUICK_PRESETS.includes(n) ? n * 1000 : autoQuickMs(kind);
}

/** The threshold in use for 'sounds' (stages 1 and 2) or 'reading' (stage 3), in ms. */
export function quickMs(kind) {
  let v = null;
  try { v = quickSource ? Number(quickSource()[kind]) : null; } catch { v = null; }
  return v > 0 ? v : autoQuickMs(kind);
}

export const quickKind = (stage) => (Number(stage) === 3 ? 'reading' : 'sounds');

/** Hidden part way through, or slower than 60 s: left out of speed figures and never "good". */
export const isInterrupted = (r) => !!(r && (r.interrupted || (typeof r.rt === 'number' && r.rt > RT_INTERRUPT_MS)));

/** Rounds that count for mastery: all but practised reading rounds (no picture check). */
export const isEligible = (r) => !!(r && typeof r === 'object' && !r.p);

/**
 * A good round. Rounds from before answer times (no rt) count by the old rule: right first time.
 */
export function isGoodRound(r, quick = quickMs('sounds')) {
  if (!isEligible(r) || !r.c) return false;
  if (r.helped || isInterrupted(r)) return false;
  if (typeof r.rt !== 'number') return true;
  return r.rt <= quick;
}

/**
 * history: [{ c: 1|0 (first-tap correct), d: 'YYYY-MM-DD', rt?, helped?, interrupted? }], oldest first.
 * Solid: at least 5 good rounds among the last 6 eligible ones, across at least 2 calendar days.
 */
export function soundStatus(history, quick = quickMs('sounds')) {
  const elig = (history || []).filter(isEligible);
  if (elig.length === 0) return 'not_started';
  const last = elig.slice(-6);
  if (last.length < 6) return 'learning';
  const good = last.filter((r) => isGoodRound(r, quick)).length;
  const days = new Set(last.map((r) => r.d)).size;
  return good >= 5 && days >= 2 ? 'solid' : 'learning';
}

export function historyOf(progress, stage, id) {
  return (progress && progress[`s${stage}`] && progress[`s${stage}`][id]) || [];
}

export function statusOf(progress, stage, id) {
  return soundStatus(historyOf(progress, stage, id), quickMs(quickKind(stage)));
}

/**
 * Returns a new progress object with one round appended (immutably).
 * extra: more fields for the round, such as { id, t } (a unique round id and time, used by sync).
 */
export function recordRound(progress, stage, id, correct, day, extra = null) {
  const key = `s${stage}`;
  const base = progress || {};
  const prevStage = base[key] || {};
  const hist = [...(prevStage[id] || []), { c: correct ? 1 : 0, d: day, ...(extra || {}) }].slice(-RAW_CAP);
  return { ...base, [key]: { ...prevStage, [id]: hist } };
}

/** A new progress object with fields of one recorded round changed (by its id), for "helped". */
export function amendRound(progress, stage, id, roundId, patch) {
  const key = `s${stage}`;
  const hist = historyOf(progress, stage, id);
  if (!hist.some((r) => r && r.id === roundId)) return progress;
  return { ...progress, [key]: { ...progress[key], [id]: hist.map((r) => (r && r.id === roundId ? { ...r, ...patch } : r)) } };
}

/** A sound gets 3 choices once it has this many eligible rounds in the stage (even if not solid). */
export const THREE_CHOICES_AFTER = 6;

/**
 * 2 choices for a sound's first rounds; 3 once it has at least 6 eligible rounds in the stage, or is
 * "going well" (solid, or 3 of the last 4 good).
 */
export function choiceCount(history, quick = quickMs('sounds')) {
  const elig = (history || []).filter(isEligible);
  if (elig.length >= THREE_CHOICES_AFTER) return 3;
  if (soundStatus(history, quick) === 'solid') return 3;
  const last4 = elig.slice(-4);
  return last4.length === 4 && last4.filter((r) => isGoodRound(r, quick)).length >= 3 ? 3 : 2;
}

/* ---------- what is available ---------- */

/**
 * Groups the child may play. The first group is always open. A later group opens once
 * every target-eligible sound of the previous group is recorded and solid in stage 1.
 * A group the child has already played in (stage 1 history for one of its sounds, or for a sound of
 * a later group) stays open, so a change to the data that adds targets to an earlier group (for
 * example sounds that became targets through position modes) never locks the child out again.
 */
export function unlockedGroups(data, recorded, progress) {
  const eligible = targetEligibleIds(data);
  const groups = [...new Set(data.sounds.map((s) => s.group))].sort((a, b) => a - b);
  const played = (g) => data.sounds.some((s) => s.group >= g && historyOf(progress, 1, s.id).length > 0);
  const open = new Set();
  for (let i = 0; i < groups.length; i++) {
    if (i === 0) { open.add(groups[0]); continue; }
    const prev = data.sounds.filter((s) => s.group === groups[i - 1] && eligible.has(s.id));
    const prevDone = prev.every((s) => recorded.has(s.id) && statusOf(progress, 1, s.id) === 'solid');
    if (!prevDone && !played(groups[i])) break;
    open.add(groups[i]);
  }
  return open;
}

/* ---------- See it earlier, and new sounds when the child is stuck ---------- */

/** A sound enters See it after this many eligible Hear it rounds, on at least SEE_EARLY_DAYS days. */
export const SEE_EARLY_ROUNDS = 8;
export const SEE_EARLY_DAYS = 2;
/** "Stuck": every learning sound has had this many eligible Hear it rounds, on this many days... */
export const STUCK_ROUNDS = 10;
export const STUCK_DAYS = 3;
/** ...and none became solid in the last this many practice days (days with Hear it rounds). */
export const STUCK_RECENT_DAYS = 3;

/** Eligible rounds and the number of different days they were played on. */
export function practiceOf(history) {
  const elig = (history || []).filter(isEligible);
  return { rounds: elig.length, days: new Set(elig.map((r) => r.d)).size };
}

/**
 * Has the sound heard enough to meet its letter in See it? Solid in Hear it, or at least 8 eligible
 * Hear it rounds on at least 2 different days. Hearing still comes first: a sound never reaches
 * See it before it has had real Hear it practice.
 */
export function seeItReady(progress, id) {
  if (statusOf(progress, 1, id) === 'solid') return true;
  const p = practiceOf(historyOf(progress, 1, id));
  return p.rounds >= SEE_EARLY_ROUNDS && p.days >= SEE_EARLY_DAYS;
}

/** The status a history had at the end of `day` (only rounds up to that day count). */
export function statusAsOf(history, day, quick = quickMs('sounds')) {
  return soundStatus((history || []).filter((r) => r && r.d <= day), quick);
}

/**
 * Is Hear it stuck? `ids`: the sounds of Hear it (stage 1 candidates). Stuck when at least one is
 * learning, every learning one has at least 10 eligible rounds across at least 3 different days, and
 * none became solid in the last 3 practice days (days with any Hear it round among `ids`). Then the
 * next sound in order may come in, even from the next group (see candidates and chooseTarget).
 */
export function introStuck(progress, ids, quick = quickMs('sounds')) {
  const hist = (id) => historyOf(progress, 1, id);
  const learning = ids.filter((id) => soundStatus(hist(id), quick) === 'learning');
  if (!learning.length) return false;
  if (!learning.every((id) => { const p = practiceOf(hist(id)); return p.rounds >= STUCK_ROUNDS && p.days >= STUCK_DAYS; })) return false;
  const days = [...new Set(ids.flatMap((id) => hist(id).filter(isEligible).map((r) => r.d)))].sort();
  if (days.length < STUCK_RECENT_DAYS) return false;
  const before = days[days.length - STUCK_RECENT_DAYS - 1] || ''; // the last practice day before the window
  // A sound that is solid now but was not at the end of `before` became solid within the window.
  return !ids.some((id) => soundStatus(hist(id), quick) === 'solid' && statusAsOf(hist(id), before, quick) !== 'solid');
}

/** Target candidates for a stage, in introduction order. */
export function candidates(data, recorded, progress, stage) {
  const eligible = targetEligibleIds(data);
  if (stage === 1) {
    const open = unlockedGroups(data, recorded, progress);
    const usable = (s) => eligible.has(s.id) && recorded.has(s.id);
    const list = introOrder(data).filter((s) => usable(s) && open.has(s.group));
    if (introStuck(progress, list.map((s) => s.id), quickMs('sounds'))) {
      // Stuck: the next group opens too (its sounds still come in one at a time, in order, within
      // the learning cap). Once one of them has been played, the group stays open by the rule above.
      const groups = [...new Set(data.sounds.map((s) => s.group))].sort((a, b) => a - b);
      const nextGroup = groups.find((g) => !open.has(g) && introOrder(data).some((s) => s.group === g && usable(s)));
      if (nextGroup != null) return introOrder(data).filter((s) => usable(s) && (open.has(s.group) || s.group === nextGroup));
    }
    return list;
  }
  return introOrder(data).filter((s) => eligible.has(s.id) && recorded.has(s.id) && seeItReady(progress, s.id));
}

/**
 * The parent needs only the first group recorded (its target-eligible sounds) to start. A child who
 * has already played keeps playing while any recorded target is available, even if a data change
 * made a not-yet-recorded sound of group 1 a target.
 */
export function canPlay(data, recorded, progress = null) {
  const eligible = targetEligibleIds(data);
  const first = Math.min(...data.sounds.map((s) => s.group));
  const needed = data.sounds.filter((s) => s.group === first && eligible.has(s.id));
  if (needed.length > 0 && needed.every((s) => recorded.has(s.id))) return true;
  const playedBefore = progress && Object.values(progress.s1 || {}).some((h) => Array.isArray(h) && h.length);
  return !!playedBefore && candidates(data, recorded, progress, 1).length > 0;
}

export function groupProgress(data, recorded) {
  const groups = [...new Set(data.sounds.map((s) => s.group))].sort((a, b) => a - b);
  return groups.map((g) => {
    const sounds = introOrder(data).filter((s) => s.group === g);
    return { group: g, sounds, recorded: sounds.filter((s) => recorded.has(s.id)).length, total: sounds.length };
  });
}

/* ---------- choosing a target ---------- */

/** Learning items allowed at once before a new one comes in: 3 + 1 per 10 lesson minutes, at most 6. */
export function maxLearningFor(minutes) {
  const m = Number(minutes) || 0;
  return Math.min(MAX_LEARNING_CAP, MAX_LEARNING_BEFORE_NEW + Math.floor(m / 10));
}

/** New items per lesson per stage: about 1 per 5 minutes (at least 1). */
export function maxNewFor(minutes) {
  return Math.max(1, Math.round((Number(minutes) || 0) / 5));
}

/**
 * Picks from `list`, spreading practice: never `lastId` when there is a choice, and only among the
 * half least recently played in this lesson (`recent`: ids played, most recent last).
 */
export function pickSpread(list, rng, recent = [], lastId = null) {
  const pool = list.length > 1 ? list.filter((s) => (s.id ?? s) !== lastId) : list;
  if (pool.length <= 1) return pool[0];
  const seen = (x) => recent.lastIndexOf(x.id ?? x);
  const ranked = shuffle(pool, rng).sort((a, b) => seen(a) - seen(b));
  return pick(ranked.slice(0, Math.ceil(ranked.length / 2)), rng);
}

/**
 * Mostly "learning" sounds, about a quarter review of solid ones. A new sound is introduced only
 * when no more than `maxLearning` are learning (3 by default) and at most `maxNew` per session per
 * stage (2 by default); lessons pass values scaled to their length. review: a mixed review block,
 * which prefers solid sounds and brings in nothing new while anything else is left.
 * Returns { sound, reason: 'review' | 'new' | 'learning' } or null.
 */
export function chooseTarget({
  cands, progress, stage, rng, lastId = null, newThisSession = 0,
  maxLearning = MAX_LEARNING_BEFORE_NEW, maxNew = MAX_NEW_PER_SESSION, review = false, recent = [],
}) {
  if (!cands.length) return null;
  const st = (s) => statusOf(progress, stage, s.id);
  const learning = cands.filter((s) => st(s) === 'learning');
  const solid = cands.filter((s) => st(s) === 'solid');
  const fresh = cands.filter((s) => st(s) === 'not_started');
  const notLast = (list) => (list.length > 1 ? list.filter((s) => s.id !== lastId) : list);
  const chosen = pickTarget();
  return chosen && avoidTriple(chosen, cands, recent, rng, st);

  function pickTarget() {
    if (review) {
      if (solid.length && (solid.length > 1 || !learning.length || solid[0].id !== lastId)) return { sound: pickSpread(solid, rng, recent, lastId), reason: 'review' };
      if (learning.length) return { sound: pick(notLast(learning), rng), reason: 'learning' };
      if (solid.length) return { sound: solid[0], reason: 'review' };
      return { sound: fresh[0], reason: 'new' };
    }

    // Stuck in Hear it (see introStuck): the next sound may come in although more are learning, up
    // to MAX_LEARNING_CAP learning at once.
    const stuck = stage === 1 && fresh.length > 0 && learning.length > maxLearning
      && introStuck(progress, cands.map((s) => s.id));
    const roomForNew = learning.length <= maxLearning || (stuck && learning.length < MAX_LEARNING_CAP);
    const canIntroduce = fresh.length > 0 && roomForNew && newThisSession < maxNew;
    const r = rng();
    if (solid.length && (r < REVIEW_SHARE || (!learning.length && !canIntroduce))) {
      return { sound: pickSpread(solid, rng, recent, lastId), reason: 'review' };
    }
    if (canIntroduce) return { sound: notLast(fresh)[0], reason: 'new' };
    if (learning.length) return { sound: pick(notLast(learning), rng), reason: 'learning' };
    // Only not-started sounds remain but the per-session limit is reached: keep playing them anyway.
    return { sound: notLast(fresh)[0], reason: 'new' };
  }
}

/**
 * Never the same target three times in a row: when the last two of `recent` are the chosen sound
 * and any other candidate exists, another one is played (a learning or solid one before a new one).
 */
export function avoidTriple(chosen, cands, recent = [], rng = Math.random, st = () => 'learning') {
  const id = chosen.sound.id;
  const n = recent.length;
  if (n < 2 || recent[n - 1] !== id || recent[n - 2] !== id) return chosen;
  const others = cands.filter((s) => s.id !== id);
  if (!others.length) return chosen;
  const started = others.filter((s) => st(s) !== 'not_started');
  const sound = started.length ? pick(started, rng) : others[0];
  const status = st(sound);
  return { sound, reason: status === 'solid' ? 'review' : status === 'not_started' ? 'new' : 'learning' };
}

/* ---------- distractors ---------- */

/**
 * Sound ids a distractor must not start with / be:
 * - the target itself and any sound displaying the same grapheme (e.g. th_unvoiced / th_voiced);
 * - while the target is not solid, its confusable sounds (both directions).
 */
export function blockedIds(data, target, targetStatus) {
  const blocked = new Set([target.id]);
  for (const s of data.sounds) {
    if (displayGrapheme(s) === displayGrapheme(target)) blocked.add(s.id);
  }
  if (targetStatus !== 'solid') {
    for (const c of target.confusable || []) blocked.add(c);
    for (const s of data.sounds) if ((s.confusable || []).includes(target.id)) blocked.add(s.id);
  }
  return blocked;
}

function confusableSet(data, target) {
  const set = new Set(target.confusable || []);
  for (const s of data.sounds) if ((s.confusable || []).includes(target.id)) set.add(s.id);
  return set;
}

/**
 * Picture choices for position `mode` (default: the target's own mode). The answer has the target in
 * that position. Each distractor:
 * - never contains the target sound (or a sound shown with the same letters) anywhere in its
 *   phonemes, in every mode;
 * - has, in the tested position, none of the blocked sounds (its grapheme twin, and its confusable
 *   sounds while the target is not solid; for 'anywhere' no blocked sound anywhere in the word);
 * - has a different sound in the tested position from the other distractors.
 * Returns [{ kind:'word', word, emoji, soundId, correct, position }] in random order. soundId is the
 * sound the picture stands for in this round (the target for the answer; a distractor's first or
 * last sound; null for an 'anywhere' distractor, which stands for no single sound).
 */
export function pickPictureChoices({
  data, target, targetStatus, n, rng, avoidWord = null, mode = null, usedAnswers = [], avoidSet = null,
}) {
  // A position with no words for this sound (only when asked for explicitly) falls back to anywhere.
  let position = mode || positionMode(data, target.id) || 'start';
  if (!wordsWithSound(data, target.id, position).length) position = 'anywhere';
  const own = wordsWithSound(data, target.id, position);
  if (!own.length) return [];
  const ownPool = own.length > 1 ? own.filter((w) => w.word !== avoidWord) : own;
  // Picture rotation: the target's words take turns, so a picture comes back only once the others
  // have been the answer (usedAnswers: this rotation's answers so far, see noteChoices).
  const unused = ownPool.filter((w) => !usedAnswers.includes(w.word));
  const answer = pick(unused.length ? unused : ownPool, rng);
  const blocked = blockedIds(data, target, targetStatus);
  const clear = (w) => (position === 'anywhere'
    ? !w.phonemes.some((p) => blocked.has(p))
    : !blocked.has(phonemeAt(w, position)));
  // Sounds shown with the same letters as the target (th_unvoiced / th_voiced) are kept out of the
  // whole word too, like the target itself.
  const twins = new Set(data.sounds.filter((x) => displayGrapheme(x) === displayGrapheme(target)).map((x) => x.id));
  const pool = data.words.filter((w) => !w.phonemes.some((p) => twins.has(p)) && clear(w) && w.emoji !== answer.emoji);
  const keyOf = (w) => (position === 'end' ? lastPhoneme(w) : w.phonemes[0]);
  const byKey = new Map();
  for (const w of pool) byKey.set(keyOf(w), [...(byKey.get(keyOf(w)) || []), w]);

  let keys = shuffle([...byKey.keys()], rng);
  if (targetStatus === 'solid' && rng() < 0.5) {
    // Review rounds may be harder: put a confusable sound first when one is available.
    const conf = confusableSet(data, target);
    const isConf = (k) => (position === 'anywhere' ? byKey.get(k).some((w) => w.phonemes.some((p) => conf.has(p))) : conf.has(k));
    keys = [...keys.filter(isConf), ...keys.filter((k) => !isConf(k))];
  }
  const pickDistractors = () => {
    const out = [];
    const usedEmoji = new Set([answer.emoji]);
    for (const k of keys) {
      if (out.length >= n - 1) break;
      const options = byKey.get(k).filter((w) => !usedEmoji.has(w.emoji));
      if (!options.length) continue;
      const w = pick(options, rng);
      usedEmoji.add(w.emoji);
      out.push(w);
    }
    return out;
  };
  let distractors = pickDistractors();
  // Never the exact same set as this sound's previous round (a few more tries, when there is a choice).
  for (let tries = 0; tries < 6 && avoidSet && choiceSetKey([answer, ...distractors].map((w) => w.word)) === avoidSet; tries++) {
    keys = shuffle(keys, rng);
    distractors = pickDistractors();
  }
  const toChoice = (w, correct) => ({
    kind: 'word', word: w.word, emoji: w.emoji, soundId: correct ? target.id : soundAt(w, position), correct, position,
  });
  return shuffle([toChoice(answer, true), ...distractors.map((w) => toChoice(w, false))], rng);
}

/**
 * Letter choices: the target's grapheme plus n-1 others, all displaying different graphemes.
 * Prefers distractor sounds the parent has recorded (familiar to the family), falls back to any.
 */
export function pickLetterChoices({ data, target, targetStatus, n, rng, preferIds = new Set(), avoidSet = null }) {
  const blocked = blockedIds(data, target, targetStatus);
  const pool = data.sounds.filter((s) => !blocked.has(s.id));
  const pickOnce = () => {
    let ordered = [
      ...shuffle(pool.filter((s) => preferIds.has(s.id)), rng),
      ...shuffle(pool.filter((s) => !preferIds.has(s.id)), rng),
    ];
    if (targetStatus === 'solid' && rng() < 0.5) {
      const conf = confusableSet(data, target);
      ordered = [...ordered.filter((s) => conf.has(s.id)), ...ordered.filter((s) => !conf.has(s.id))];
    }
    const used = new Set([displayGrapheme(target)]);
    const out = [];
    for (const s of ordered) {
      if (out.length >= n - 1) break;
      if (used.has(displayGrapheme(s))) continue;
      used.add(displayGrapheme(s));
      out.push(s);
    }
    return out;
  };
  let picked = pickOnce();
  for (let tries = 0; tries < 6 && avoidSet && choiceSetKey([target, ...picked].map(displayGrapheme)) === avoidSet; tries++) picked = pickOnce();
  const toChoice = (s, correct) => ({ kind: 'letter', grapheme: displayGrapheme(s), soundId: s.id, correct });
  return shuffle([toChoice(target, true), ...picked.map((s) => toChoice(s, false))], rng);
}

/* ---------- variety: picture rotation and choice sets ---------- */

/** A choice set as a string, whatever its order (words, or the letters shown). */
export function choiceSetKey(items) {
  return [...items].map(String).sort().join('|');
}

/** The key of a round's choices (as returned by pickPictureChoices or pickLetterChoices). */
export const choicesKey = (choices) => choiceSetKey(choices.map((c) => (c.kind === 'word' ? c.word : c.grapheme)));

/**
 * The rotation state after a round: { used: { [targetId]: [answer words] }, last: { [targetId]: key } }.
 * The answer word joins the target's rotation; when it was already in it (every picture has had its
 * turn), a new rotation starts with it. Pure: returns a new object.
 */
export function noteChoices(rotation, targetId, choices) {
  const rot = rotation || {};
  const used = { ...(rot.used || {}) };
  const last = { ...(rot.last || {}), [targetId]: choicesKey(choices) };
  const answer = choices.find((c) => c.correct);
  if (answer && answer.kind === 'word') {
    const prev = used[targetId] || [];
    used[targetId] = prev.includes(answer.word) ? [answer.word] : [...prev, answer.word];
  }
  return { used, last };
}

/* ---------- planning a round ---------- */

function hasWork(cands, progress, stage) {
  return cands.some((s) => statusOf(progress, stage, s.id) !== 'solid');
}

/**
 * Plan the next round. Returns null when nothing is playable.
 * stage: play this stage (1 or 2) only (a lesson block); null lets the rules pick, as before.
 * review, maxLearning, maxNew, recent: see chooseTarget. forceId: play this target (reason 'again').
 * { stage: 1|2, mode: 'hear'|'see-letter'|'pick-letter', position: 'start'|'end'|'anywhere', target, reason, choices }
 */
export function planRound({
  data, recorded, progress, rng, lastId = null, lastWord = null, newCount = { 1: 0, 2: 0 },
  stage: only = null, review = false, maxLearning, maxNew, recent = [], rotation = null, forceId = null,
}) {
  const c1 = only === 2 ? [] : candidates(data, recorded, progress, 1);
  const c2 = only === 1 ? [] : candidates(data, recorded, progress, 2);
  if (!c1.length && !c2.length) return null;
  let stage;
  if (!c2.length) stage = 1;
  else if (!c1.length) stage = 2;
  else {
    const w1 = hasWork(c1, progress, 1);
    const w2 = hasWork(c2, progress, 2);
    const p2 = w2 ? (w1 ? 0.5 : 0.8) : 0.3;
    stage = rng() < p2 ? 2 : 1;
  }
  // An item coming back later in the lesson (answered right only after a wrong tap): that target,
  // or nothing when it is no longer playable in this stage.
  const forced = forceId ? (stage === 1 ? c1 : c2).find((x) => x.id === forceId) : null;
  if (forceId && !forced) return null;
  const chosen = forced ? { sound: forced, reason: 'again' } : chooseTarget({
    cands: stage === 1 ? c1 : c2, progress, stage, rng, lastId, newThisSession: newCount[stage] || 0,
    review, recent, ...(maxLearning != null ? { maxLearning } : {}), ...(maxNew != null ? { maxNew } : {}),
  });
  const target = chosen.sound;
  const targetStatus = statusOf(progress, stage, target.id);
  const n = choiceCount(historyOf(progress, stage, target.id));
  const position = positionMode(data, target.id) || 'start';
  const base = { stage, target, reason: chosen.reason, targetStatus, position };
  const vary = {
    usedAnswers: (rotation && rotation.used && rotation.used[target.id]) || [],
    avoidSet: (rotation && rotation.last && rotation.last[target.id]) || null,
  };
  if (stage === 1) {
    return { ...base, mode: 'hear', choices: pickPictureChoices({ data, target, targetStatus, n, rng, avoidWord: lastWord, mode: position, ...vary }) };
  }
  if (rng() < 0.5) {
    return { ...base, mode: 'see-letter', choices: pickPictureChoices({ data, target, targetStatus, n, rng, avoidWord: lastWord, mode: position, ...vary }) };
  }
  return { ...base, mode: 'pick-letter', choices: pickLetterChoices({ data, target, targetStatus, n, rng, preferIds: recorded, avoidSet: vary.avoidSet }) };
}

/* ---------- readiness check ---------- */

/** First group solid in stage 2, pairs exist, and not already done today. */
export function readinessEligible({ data, recorded, progress, results, today }) {
  if (!data.readinessPairs || !data.readinessPairs.length) return false;
  if ((results || []).some((r) => r.d === today)) return false;
  const eligible = targetEligibleIds(data);
  const first = Math.min(...data.sounds.map((s) => s.group));
  const sounds = data.sounds.filter((s) => s.group === first && eligible.has(s.id));
  return sounds.length > 0
    && sounds.every((s) => recorded.has(s.id) && statusOf(progress, 2, s.id) === 'solid');
}

/** ask 'ab' means "which one is <a><b>?"; rows is the stacked display order (top first). */
export function planReadiness(data, rng) {
  const pair = pick(data.readinessPairs, rng);
  const ask = rng() < 0.5 ? 'ab' : 'ba';
  const rows = shuffle(['ab', 'ba'], rng);
  return { pair, ask, rows };
}

export function readinessPassedDays(results) {
  return new Set((results || []).filter((r) => r.correct).map((r) => r.d)).size;
}

export function readinessByDate(results) {
  const map = new Map();
  for (const r of results || []) map.set(r.d, [...(map.get(r.d) || []), r]);
  return [...map.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([d, list]) => ({ d, list, passed: list.some((r) => r.correct) }));
}
