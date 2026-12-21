// The sync document and its merge rules. Pure functions, shared by the app (js/sync.js) and the
// server functions (api/_lib/core.js), so both sides merge in exactly the same way.
//
// doc = {
//   settings:   { speakWords, lessonMinutes, quickSounds, quickReading } | null,  settingsAt: ms
//               (last writer wins). settingsAt 0 means "never changed": the defaults then apply.
//               Documents from before lessons have { speakWords, roundsPerSession } instead: they
//               are read as a lesson length (see minutesFromRounds) and quick answers on Auto.
//   progress:   { s1: { [soundId]: [round] }, s2: {...}, s3: { [wordId]: [round] } },  resetAt: ms
//               (union of rounds by id; s3 is reading, keyed by word id "w:<word>")
//   blendOverride: { on: bool, at: ms } | null    the parent's "ready to blend" switch (last writer wins)
//   readiness:  [ { id, d, pair, asked, chose, correct, at } ]              (union by id)
//   sessions:   [ session ]                                                (union by id)
//   recordings: { [soundId]: { updatedAt, mime, durationMs, trimmed, size } } (last writer wins)
// }
// round = { c: 1|0, d: 'YYYY-MM-DD', id, t: ms, ses?: session id, wrong?: [tap], p?: 1,
//           rt?: ms, replays?: n, moves?: n, helped?: 1, interrupted?: 1,
//           nc?: choices, guesses?: n, lf?: 1, again?: 1 }
//   nc: how many choices the round had (every round from the version that stopped rewarding
//   guesses has it; js/guess.js); guesses: wrong taps within 1.5 s of the choices becoming active;
//   lf: a listen-first pause came before the choices; again: the item came back in the lesson
//   because it was answered right only after a wrong tap.
//   p: 1 marks a reading round with no picture check ("practised"): it never counts for mastery.
//   rt: answer time in ms (from when the child could first answer to the right answer, hidden and
//   parent-area time left out); replays: target sound replayed; moves: D-pad moves or taps beside the
//   answers; helped: the adult marked the answer as given with help (hold OK); interrupted: hidden
//   during the round, or rt over 60 s. Rounds from before answer times have none of these.
//   tap = { w: word } (a picture) or { g: grapheme } (a letter), plus s: the sound it stands for
//   (absent for a picture in an "anywhere" round). Rounds played before sessions have neither.
// session = { id, d: 'YYYY-MM-DD', start: ms, end: ms, stages: [1|2|3], rounds, correct, practised?,
//             minutes?, blocks?: [{ i, stage: 1|2|3|'mix', start: ms, end: ms, rounds }], early?: 1 }
//   practised: how many of its rounds were practised reading rounds (no right or wrong answer).
//   A lesson is one session: minutes is its planned length, blocks its parts of about 5 minutes,
//   early: 1 when the parent ended it early. Sessions from before lessons have none of these.
// readiness result = { id, d, pair, asked, chose, correct, at, rt?, moves?, helped?, interrupted?, guess? }
//   guess: 1 when the answer was wrong and came within 1.5 s of the question.
//   A session grows while it is played (same id), so of two versions the one with more rounds wins.
//   ended: 'completed' | 'early' | 'abandoned'; reason: 'tired' | 'interrupted' (early only);
//   actual: minutes played (blocks only, breaks and pauses left out); frac: share of the lesson
//   completed (0 to 1). Each block may carry h: its answer-time histogram (js/rollup.js RT_BINS).
//   guessed: rounds with a quick guess, of gk rounds with choices; pauses: listen-first pauses;
//   ft: 1 when the block histograms hold right-first-time answers only (older ones mixed in every
//   right answer, so the Tracker uses the raw rounds instead).
// lessonAdapt = { minutes, at: ms, since: ms, why? } | null   the effective lesson length (js/lesson.js
//   adaptLength): last writer wins; lessons started after `since` count towards the next change.
// agg, rolledTo, lessonDays, sessionsTo, months, days, foldedTo, tries: aggregates of older rounds
// and lessons (js/rollup.js).
// A progress reset is a tombstone: rounds, readiness results and sessions older than resetAt are dropped.
// Documents written before sessions (or reading) existed simply have none: every field is optional on input.

import { WORD_HISTORY_KEEP, QUICK_PRESETS, RAW_CAP } from './logic.js';
import {
  mergeAgg, mergeRolledTo, mergeLessonDays, mergeDays, rolledOf, cleanAgg, cleanRolledTo, cleanLessonDays, cleanDays, cleanMonths,
  mergeTries, cleanTries,
} from './rollup.js';

export const STAGES = ['s1', 's2', 's3'];
/** Sessions kept (newest): about a year of daily play, a few tens of KB. */
export const SESSION_KEEP = 500;
export const MAX_WRONG_TAPS = 8;
export { WORD_HISTORY_KEEP };
/** At most this many words with reading rounds are kept (the doc stays well under its size limit). */
export const MAX_WORDS = 1000;

/* ---------- settings ---------- */

/** Lesson lengths offered (minutes), and the default. */
export const LESSON_LENGTHS = [5, 10, 15, 20, 30];
export const LESSON_DEFAULT = 15;

/**
 * The lesson length for a "rounds per session" setting from before lessons (4 to 20 rounds, about
 * 6 rounds a minute, so at most about 3 minutes). Converting at 6 a minute would make every value
 * 5 minutes, so the mapping keeps the parent's intent instead: shorter than the old default stays
 * short, the old default becomes the new default, longer becomes longer.
 *   4-6 rounds: 5 min, 7-9: 10 min, 10-12: 15 min, 13-16: 20 min, 17-20: 30 min.
 */
export function minutesFromRounds(rounds) {
  const n = Math.round(Number(rounds));
  if (!Number.isFinite(n)) return LESSON_DEFAULT;
  if (n <= 6) return 5;
  if (n <= 9) return 10;
  if (n <= 12) return 15;
  if (n <= 16) return 20;
  return 30;
}

/** A quick-answer setting: 'auto' or one of the presets in seconds. */
export function cleanQuick(v) {
  const n = Number(v);
  return v !== 'auto' && QUICK_PRESETS.includes(n) ? n : 'auto';
}

/**
 * Settings as stored and used: speakWords (default on), lessonMinutes (5, 10, 15, 20 or 30; default
 * 15), quickSounds and quickReading ('auto' or 3, 5, 8, 12 seconds). A family that never changed its
 * settings (settingsAt 0) gets the defaults, so a new default reaches them although their devices
 * sent the old one. An older document's roundsPerSession becomes a lesson length.
 */
export function cleanSettings(s, settingsAt = 0) {
  const src = s && typeof s === 'object' ? s : {};
  const changed = Number(settingsAt) > 0;
  let minutes = LESSON_DEFAULT;
  if (LESSON_LENGTHS.includes(Number(src.lessonMinutes))) minutes = Number(src.lessonMinutes);
  else if (src.roundsPerSession != null && Number.isFinite(Number(src.roundsPerSession))) minutes = minutesFromRounds(src.roundsPerSession);
  return {
    speakWords: src.speakWords !== false,
    lessonMinutes: changed ? minutes : LESSON_DEFAULT,
    quickSounds: changed ? cleanQuick(src.quickSounds) : 'auto',
    quickReading: changed ? cleanQuick(src.quickReading) : 'auto',
  };
}

/* ---------- word ids (reading) ---------- */

/** Reading words are plain lowercase letters; their ids live in their own namespace ("w:mat"). */
export const WORD_RE = /^[a-z]{1,20}$/;
export const WORD_ID_RE = /^w:[a-z]{1,20}$/;
export const wordId = (word) => `w:${word}`;
export const isWordId = (id) => typeof id === 'string' && WORD_ID_RE.test(id);

/**
 * The ids the server accepts: every sound id of sounds.json, plus "w:<word>" for each well-formed
 * word of reading.json (if there is one). Sound ids never contain ":", so the two cannot collide.
 */
export function knownIds(soundsData, readingData = null) {
  const ids = new Set(((soundsData && soundsData.sounds) || []).map((s) => s.id).filter((id) => typeof id === 'string' && !id.includes(':')));
  const words = readingData && Array.isArray(readingData.words) ? readingData.words : [];
  for (const w of words) if (w && WORD_RE.test(w.word)) ids.add(wordId(w.word));
  return ids;
}

export function emptyDoc() {
  return {
    settings: null, settingsAt: 0, progress: { s1: {}, s2: {}, s3: {} }, resetAt: 0, readiness: [], sessions: [], blendOverride: null,
    lessonAdapt: null, agg: {}, rolledTo: { s1: {}, s2: {}, s3: {} }, lessonDays: {}, sessionsTo: 0,
    months: {}, days: {}, foldedTo: '', tries: {}, recordings: {},
  };
}

/** A random id: 12 hex characters (ids from older versions have 18; both are fine). */
export function newId() {
  const b = new Uint8Array(6);
  globalThis.crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Family codes are compared after this, so "Tiger Lamp Rose 42" and "tiger-lamp-rose-42" match. */
export function normaliseCode(code) {
  return String(code ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
// For entries without a time: the earliest moment of that calendar day in any time zone (UTC+14),
// so such an entry always sorts before rounds played later that day.
const dayTime = (d) => { const t = Date.parse(`${d}T00:00:00Z`); return Number.isFinite(t) ? t - 14 * 3600e3 : 0; };

function hashStr(s) {
  // Small stable hash (FNV-1a) for ids of entries made before rounds had ids.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
}

/**
 * Gives every round and readiness result a stable id and time. Entries recorded before sync existed
 * get a deterministic id, so the same old data on two devices (for example via a backup) dedupes.
 */
export function withIds(progress, readiness) {
  const p = { ...(progress || {}) };
  for (const st of STAGES) {
    const stage = {};
    for (const [sid, hist] of Object.entries((progress && progress[st]) || {})) {
      if (!Array.isArray(hist)) continue;
      stage[sid] = hist.map((r, i) => (r && r.id && Number.isFinite(r.t) ? r : {
        ...r,
        id: r && r.id ? r.id : `L${st}-${sid}-${i}-${r && r.d}-${r && r.c}`,
        t: r && Number.isFinite(r.t) ? r.t : dayTime(r && r.d) + i,
      }));
    }
    p[st] = stage;
  }
  const rd = (Array.isArray(readiness) ? readiness : []).map((r, i) => (r && r.id && Number.isFinite(r.at) ? r : {
    ...r,
    id: r && r.id ? r.id : `L${hashStr(JSON.stringify([r && r.d, r && r.pair, r && r.asked, r && r.chose, r && r.correct, r && r.at, i]))}`,
    at: r && Number.isFinite(r.at) ? r.at : dayTime(r && r.d) + i,
  }));
  return { progress: p, readiness: rd };
}

const byTimeThenId = (ta) => (a, b) => (a[ta] - b[ta]) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function unionById(a, b) {
  const map = new Map();
  for (const x of a || []) if (x && x.id) map.set(x.id, x);
  for (const x of b || []) if (x && x.id && !map.has(x.id)) map.set(x.id, x);
  return [...map.values()];
}

/** Of two versions of one session, the more complete one (more rounds, then later end) wins. */
function newerSession(x, y) {
  const rx = num(x.rounds);
  const ry = num(y.rounds);
  if (rx !== ry) return rx > ry ? x : y;
  const ex = num(x.end);
  const ey = num(y.end);
  if (!!x.ended !== !!y.ended) return x.ended ? x : y; // how it ended is known: the final version
  if (ex !== ey) return ex > ey ? x : y;
  return canon(x) >= canon(y) ? x : y;
}

export function mergeSessions(a, b) {
  const map = new Map();
  for (const x of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    if (!x || !x.id) continue;
    const cur = map.get(x.id);
    map.set(x.id, cur ? newerSession(cur, x) : x);
  }
  return [...map.values()];
}

/** Canonical JSON (sorted keys), used for tie-breaks and change detection. */
export function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/**
 * Merges two docs without losing data. Commutative: merge(a, b) equals merge(b, a).
 * - rounds: union by id, minus those before the latest reset or already in the daily aggregates,
 *   oldest first, at most RAW_CAP per item (the device's roll-up keeps the last 30, see js/rollup.js)
 * - aggregates: per key the larger watermark and the bucket with more rounds (never a sum)
 * - readiness: union by id, minus those before the latest reset, oldest first
 * - sessions: union by id (the version with more rounds wins), minus those started before the
 *   latest reset, oldest first, the last SESSION_KEEP
 * - settings and each recording: the newer timestamp wins (ties broken deterministically)
 */
export function mergeDocs(a, b) {
  a = a || emptyDoc();
  b = b || emptyDoc();
  const resetAt = Math.max(num(a.resetAt), num(b.resetAt));
  // A reset drops the aggregates of everything before it too.
  const keepAgg = (d) => (resetAt ? Object.fromEntries(Object.entries(d || {}).filter(([day]) => Date.parse(`${day}T23:59:59Z`) + 14 * 3600e3 >= resetAt)) : d);
  const foldedTo = [str(a.foldedTo, 10) || '', str(b.foldedTo, 10) || ''].sort().pop();
  const notFolded = (d) => (foldedTo ? Object.fromEntries(Object.entries(d || {}).filter(([day]) => day > foldedTo)) : d);
  const agg = mergeAgg(notFolded(keepAgg(a.agg)), notFolded(keepAgg(b.agg)));
  const keepMonths = (d) => (resetAt ? Object.fromEntries(Object.entries(d || {}).filter(([m]) => Date.parse(`${m}-01T00:00:00Z`) + 32 * 864e5 >= resetAt)) : d);
  const months = mergeAgg(keepMonths(a.months), keepMonths(b.months));
  const days = mergeDays(keepAgg(a.days), keepAgg(b.days));
  // Tries rows: days after foldedTo (folded days are in their month's row), and the months.
  const triesOf = (d) => Object.fromEntries(Object.entries(d || {}).filter(([k]) => (k.length === 7
    ? !resetAt || Date.parse(`${k}-01T00:00:00Z`) + 32 * 864e5 >= resetAt
    : (!foldedTo || k > foldedTo) && (!resetAt || Date.parse(`${k}T23:59:59Z`) + 14 * 3600e3 >= resetAt))));
  const tries = mergeTries(triesOf(a.tries), triesOf(b.tries));
  const lessonDays = mergeLessonDays(keepAgg(a.lessonDays), keepAgg(b.lessonDays));
  const rolledTo = mergeRolledTo(a.rolledTo, b.rolledTo);
  const sessionsTo = Math.max(num(a.sessionsTo), num(b.sessionsTo));

  const progress = {};
  for (const st of STAGES) {
    const pa = (a.progress && a.progress[st]) || {};
    const pb = (b.progress && b.progress[st]) || {};
    const out = {};
    for (const sid of [...new Set([...Object.keys(pa), ...Object.keys(pb)])].sort()) {
      // Rounds already in the daily aggregates (at or before the item's watermark) are dropped.
      const wm = rolledOf(rolledTo, st, sid);
      const list = unionById(pa[sid], pb[sid]).filter((r) => num(r.t) >= resetAt && (!wm || num(r.t) > wm)).sort(byTimeThenId('t')).slice(-RAW_CAP);
      if (list.length) out[sid] = list;
    }
    progress[st] = out;
  }

  const readiness = unionById(a.readiness, b.readiness).filter((r) => num(r.at) >= resetAt).sort(byTimeThenId('at'));
  const sessions = mergeSessions(a.sessions, b.sessions).filter((x) => num(x.start) >= resetAt && (!sessionsTo || num(x.start) > sessionsTo))
    .sort(byTimeThenId('start')).slice(-SESSION_KEEP);

  let settings;
  let settingsAt;
  if (!a.settings || !b.settings) {
    settings = a.settings || b.settings || null;
    settingsAt = a.settings ? num(a.settingsAt) : b.settings ? num(b.settingsAt) : 0;
  } else {
    const ta = num(a.settingsAt);
    const tb = num(b.settingsAt);
    const pickA = ta !== tb ? ta > tb : canon(a.settings) >= canon(b.settings);
    settings = pickA ? a.settings : b.settings;
    settingsAt = Math.max(ta, tb);
  }
  // Always in the current shape: an older document's rounds become a lesson length, and never
  // changed (settingsAt 0) means the defaults.
  if (settings) settings = cleanSettings(settings, settingsAt);

  const blendOverride = newerOverride(a.blendOverride, b.blendOverride);
  const lessonAdapt = newerAdapt(a.lessonAdapt, b.lessonAdapt);

  const recordings = {};
  const ra = a.recordings || {};
  const rb = b.recordings || {};
  for (const id of [...new Set([...Object.keys(ra), ...Object.keys(rb)])].sort()) {
    const x = ra[id];
    const y = rb[id];
    if (!x || !y) { recordings[id] = x || y; continue; }
    const tx = num(x.updatedAt);
    const ty = num(y.updatedAt);
    recordings[id] = tx !== ty ? (tx > ty ? x : y) : (canon(x) >= canon(y) ? x : y);
  }

  return { settings, settingsAt, progress, resetAt, readiness, sessions, blendOverride, lessonAdapt, agg, rolledTo, lessonDays, sessionsTo, months, days, foldedTo, tries, recordings };
}

/** A well-formed lessonAdapt, or null. */
export function cleanAdapt(x) {
  if (!x || typeof x !== 'object' || !LESSON_LENGTHS.includes(Number(x.minutes)) || !Number.isFinite(Number(x.at))) return null;
  const o = { minutes: Number(x.minutes), at: Math.max(0, num(x.at)), since: Math.max(0, num(x.since)) };
  if (typeof x.why === 'string' && x.why.length <= 40) o.why = x.why;
  return o;
}

/** The effective lesson length: the later change wins (ties: deterministic). */
function newerAdapt(x, y) {
  const a = cleanAdapt(x);
  const b = cleanAdapt(y);
  if (!a || !b) return a || b;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return canon(a) >= canon(b) ? a : b;
}

/** The parent's "ready to blend" switch: the later change wins (ties: on wins). */
function newerOverride(x, y) {
  const ok = (o) => o && typeof o === 'object' && Number.isFinite(Number(o.at));
  if (!ok(x)) return ok(y) ? { on: !!y.on, at: num(y.at) } : null;
  if (!ok(y)) return { on: !!x.on, at: num(x.at) };
  const tx = num(x.at);
  const ty = num(y.at);
  const w = tx !== ty ? (tx > ty ? x : y) : (x.on ? x : y);
  return { on: !!w.on, at: num(w.at) };
}

/** The parts of a doc a client sends with PUT /api/state (recordings travel separately). */
export function coreOf(doc) {
  const d = doc || emptyDoc();
  return {
    settings: d.settings || null, settingsAt: num(d.settingsAt), progress: d.progress || { s1: {}, s2: {}, s3: {} },
    resetAt: num(d.resetAt), readiness: d.readiness || [], sessions: d.sessions || [], blendOverride: d.blendOverride || null,
    lessonAdapt: d.lessonAdapt || null, agg: d.agg || {}, rolledTo: d.rolledTo || { s1: {}, s2: {}, s3: {} },
    lessonDays: d.lessonDays || {}, sessionsTo: num(d.sessionsTo),
    months: d.months || {}, days: d.days || {}, foldedTo: typeof d.foldedTo === 'string' ? d.foldedTo : '',
    tries: d.tries || {},
  };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9_.:+-]{1,120}$/;
const str = (x, max) => (typeof x === 'string' && x.length <= max ? x : null);

/**
 * Server-side input check: keeps only well-formed entries for known sound ids, so a buggy or hostile
 * client cannot store arbitrary data. Returns a core doc (no recordings).
 */
export function sanitiseCore(input, validIds) {
  const d = input && typeof input === 'object' ? input : {};
  const out = coreOf(emptyDoc());
  if (d.settings && typeof d.settings === 'object') {
    out.settingsAt = Math.max(0, num(d.settingsAt));
    out.settings = cleanSettings(d.settings, out.settingsAt);
  }
  out.resetAt = Math.max(0, num(d.resetAt));
  const bo = d.blendOverride;
  if (bo && typeof bo === 'object' && Number.isFinite(Number(bo.at)) && Number(bo.at) >= 0) out.blendOverride = { on: !!bo.on, at: num(bo.at) };
  for (const st of STAGES) {
    const stage = (d.progress && d.progress[st]) || {};
    if (typeof stage !== 'object') continue;
    let words = 0;
    for (const [sid, hist] of Object.entries(stage)) {
      if (!Array.isArray(hist)) continue;
      if (st === 's3') {
        // Reading: any well-formed word id, so a change to the word list never drops a child's
        // rounds (bounded by MAX_WORDS). Sound stages: known sound ids only.
        if (!isWordId(sid) || ++words > MAX_WORDS) continue;
      } else if (!validIds.has(sid) || isWordId(sid)) continue;
      const list = hist.slice(-RAW_CAP).filter((r) => r && typeof r === 'object' && typeof r.id === 'string' && ID.test(r.id)
        && Number.isFinite(r.t) && typeof r.d === 'string' && (DAY.test(r.d) || r.d.length <= 20))
        .map(cleanRound);
      if (list.length) out.progress[st][sid] = list;
    }
  }
  out.readiness = (Array.isArray(d.readiness) ? d.readiness : []).slice(-2000)
    .filter((r) => r && typeof r === 'object' && typeof r.id === 'string' && ID.test(r.id) && Number.isFinite(r.at))
    .map((r) => {
      const o = { id: r.id, at: r.at };
      for (const [k, max] of [['d', 20], ['pair', 80], ['asked', 80], ['chose', 80]]) if (str(r[k], max) != null) o[k] = r[k];
      if ('correct' in r) o.correct = !!r.correct;
      if (r.guess) o.guess = 1;
      return Object.assign(o, cleanTiming(r));
    });
  out.sessions = (Array.isArray(d.sessions) ? d.sessions : []).slice(-SESSION_KEEP * 2).map(cleanSession).filter(Boolean);
  out.lessonAdapt = cleanAdapt(d.lessonAdapt);
  // Aggregates: sound stages for known sounds, reading for any well-formed word id (like rounds).
  const okId = (st, id) => (st === 's3' ? isWordId(id) : validIds.has(id) && !isWordId(id));
  out.agg = cleanAgg(d.agg, okId);
  out.rolledTo = cleanRolledTo(d.rolledTo, okId);
  out.lessonDays = cleanLessonDays(d.lessonDays);
  out.sessionsTo = Math.max(0, num(d.sessionsTo));
  out.months = cleanMonths(d.months, okId);
  out.days = cleanDays(d.days);
  out.foldedTo = typeof d.foldedTo === 'string' && DAY.test(d.foldedTo) ? d.foldedTo : '';
  out.tries = cleanTries(d.tries);
  return out;
}

const count = (x) => Math.min(10000, Math.max(0, Math.round(num(x))));
/** Answer times are kept up to this (anything over 60 s is interrupted anyway). */
export const RT_MAX = 3600 * 1000;

/** The answer-time fields of a round or readiness result (all optional; older ones have none). */
function cleanTiming(r) {
  const o = {};
  if (typeof r.rt === 'number' && Number.isFinite(r.rt) && r.rt >= 0) o.rt = Math.min(RT_MAX, Math.round(r.rt));
  if (r.replays != null && count(r.replays) > 0) o.replays = Math.min(1000, count(r.replays));
  if (r.moves != null && count(r.moves) > 0) o.moves = Math.min(1000, count(r.moves));
  if (r.helped) o.helped = 1;
  if (r.interrupted) o.interrupted = 1;
  return o;
}

/** A round as stored: the fields a client writes, nothing else. Older rounds have no ses or wrong. */
function cleanRound(r) {
  const o = { c: r.c ? 1 : 0, d: r.d, id: r.id, t: r.t };
  if (typeof r.ses === 'string' && ID.test(r.ses)) o.ses = r.ses;
  if (r.p) { o.p = 1; o.c = 0; }
  if (Array.isArray(r.wrong)) {
    const taps = r.wrong.slice(0, MAX_WRONG_TAPS).map((x) => {
      if (!x || typeof x !== 'object') return null;
      const tap = {};
      if (str(x.w, 40) != null) tap.w = x.w;
      else if (str(x.g, 12) != null) tap.g = x.g;
      else return null;
      // Any well-formed id is kept (not only known sounds), so a client and the server always agree.
      if (typeof x.s === 'string' && ID.test(x.s)) tap.s = x.s;
      return tap;
    }).filter(Boolean);
    if (taps.length) o.wrong = taps;
  }
  // Since the version that stopped rewarding guesses (older rounds have none of these).
  const nc = Math.round(num(r.nc));
  if (nc >= 2 && nc <= 6) o.nc = nc;
  if (r.guesses != null && count(r.guesses) > 0) o.guesses = Math.min(1000, count(r.guesses));
  if (r.lf) o.lf = 1;
  if (r.again) o.again = 1;
  return Object.assign(o, cleanTiming(r));
}

function cleanSession(x) {
  if (!x || typeof x !== 'object' || typeof x.id !== 'string' || !ID.test(x.id)) return null;
  if (!Number.isFinite(x.start) || !Number.isFinite(x.end)) return null;
  const o = { id: x.id, start: x.start, end: Math.max(x.start, x.end), rounds: count(x.rounds), correct: count(x.correct) };
  if (typeof x.d === 'string' && DAY.test(x.d)) o.d = x.d;
  o.stages = Array.isArray(x.stages) ? [...new Set(x.stages.filter((v) => v === 1 || v === 2 || v === 3))].sort() : [];
  o.correct = Math.min(o.correct, o.rounds);
  if (x.practised != null && count(x.practised) > 0) o.practised = Math.min(count(x.practised), o.rounds - o.correct);
  if (LESSON_LENGTHS.includes(Number(x.minutes))) o.minutes = Number(x.minutes);
  if (SESSION_ENDS.includes(x.ended)) o.ended = x.ended;
  if (o.ended === 'early' && (x.reason === 'tired' || x.reason === 'interrupted')) o.reason = x.reason;
  if (x.actual != null && Number.isFinite(Number(x.actual))) o.actual = Math.min(600, Math.max(0, Math.round(Number(x.actual) * 10) / 10));
  if (x.frac != null && Number.isFinite(Number(x.frac))) o.frac = Math.min(1, Math.max(0, Math.round(Number(x.frac) * 100) / 100));
  if (x.gk != null && count(x.gk) > 0) {
    o.gk = Math.min(count(x.gk), o.rounds);
    o.guessed = Math.min(count(x.guessed), o.gk);
  }
  if (x.pauses != null && count(x.pauses) > 0) o.pauses = Math.min(1000, count(x.pauses));
  if (x.ft) o.ft = 1;
  if (Array.isArray(x.blocks)) {
    const blocks = x.blocks.slice(0, MAX_BLOCKS).map(cleanBlock).filter(Boolean);
    if (blocks.length) o.blocks = blocks;
  }
  return o;
}

/** Blocks kept per lesson (a 30-minute lesson has 6). */
export const MAX_BLOCKS = 24;
export const BLOCK_STAGES = [1, 2, 3, 'mix'];
export const SESSION_ENDS = ['completed', 'early', 'abandoned'];

function cleanBlock(b) {
  if (!b || typeof b !== 'object' || !BLOCK_STAGES.includes(b.stage)) return null;
  if (!Number.isFinite(b.start) || !Number.isFinite(b.end)) return null;
  const i = Math.round(num(b.i));
  if (!(i >= 0 && i < 100)) return null;
  const o = { i, stage: b.stage, start: b.start, end: Math.max(b.start, b.end) };
  if (b.rounds != null) o.rounds = count(b.rounds);
  if (Array.isArray(b.h) && b.h.length) o.h = b.h.slice(0, 16).map(count);
  return o;
}

/**
 * What `local` has that `base` (the server doc as last seen) lacks, as a core doc for PUT
 * /api/state, or null when there is nothing to send. The server merges every push into the rest
 * (unions by id, last writer wins), so a push only needs the new parts: rounds, readiness results
 * and sessions it has not seen (or a session that grew), and settings, the reset time and the
 * ready-to-blend switch when they are newer. A small push also fits a keepalive request.
 */
export function deltaDoc(local, base) {
  const l = coreOf(local);
  if (!base) return hasContent(l) ? l : null;
  const b = coreOf(base);
  const out = coreOf(emptyDoc());
  let any = false;
  const resetAt = Math.max(l.resetAt, b.resetAt);
  if (l.settings && (!b.settings || l.settingsAt > b.settingsAt || (l.settingsAt === b.settingsAt && canon(l.settings) !== canon(b.settings)))) {
    out.settings = l.settings;
    out.settingsAt = l.settingsAt;
    any = true;
  }
  if (l.resetAt > b.resetAt) { out.resetAt = l.resetAt; any = true; }
  for (const st of STAGES) {
    const lp = l.progress[st] || {};
    const bp = b.progress[st] || {};
    for (const [sid, hist] of Object.entries(lp)) {
      if (!Array.isArray(hist)) continue;
      const seen = new Set((Array.isArray(bp[sid]) ? bp[sid] : []).map((r) => r && r.id));
      const fresh = hist.filter((r) => r && r.id && !seen.has(r.id) && num(r.t) >= resetAt);
      if (fresh.length) { out.progress[st][sid] = fresh; any = true; }
    }
  }
  const seenR = new Set((b.readiness || []).map((r) => r && r.id));
  out.readiness = (l.readiness || []).filter((r) => r && r.id && !seenR.has(r.id) && num(r.at) >= resetAt);
  if (out.readiness.length) any = true;
  const baseSes = new Map((b.sessions || []).filter((x) => x && x.id).map((x) => [x.id, x]));
  out.sessions = (l.sessions || []).filter((x) => {
    if (!x || !x.id || num(x.start) < resetAt) return false;
    const y = baseSes.get(x.id);
    return !y || (canon(x) !== canon(y) && newerSession(y, x) === x);
  });
  if (out.sessions.length) any = true;
  const bo = newerOverride(l.blendOverride, b.blendOverride);
  if (l.blendOverride && canon(bo) !== canon(b.blendOverride)) { out.blendOverride = l.blendOverride; any = true; }
  const la = newerAdapt(l.lessonAdapt, b.lessonAdapt);
  if (l.lessonAdapt && canon(la) !== canon(cleanAdapt(b.lessonAdapt))) { out.lessonAdapt = l.lessonAdapt; any = true; }
  // Aggregates: what is new or larger here (the merge takes the larger, so sending more is safe).
  const ag = mergeAgg(l.agg, b.agg);
  for (const [day, d] of Object.entries(ag)) {
    for (const [st, m] of Object.entries(d)) {
      for (const [id, v] of Object.entries(m)) {
        const bv = b.agg[day] && b.agg[day][st] && b.agg[day][st][id];
        if (canon(v) !== canon(bv)) { ((out.agg[day] ||= {})[st] ||= {})[id] = v; any = true; }
      }
    }
  }
  for (const st of STAGES) {
    for (const [id, t] of Object.entries((l.rolledTo && l.rolledTo[st]) || {})) {
      if (num(t) > rolledOf(b.rolledTo, st, id)) { out.rolledTo[st][id] = num(t); any = true; }
    }
  }
  const ld = mergeLessonDays(l.lessonDays, b.lessonDays);
  for (const [day, v] of Object.entries(ld)) if (canon(v) !== canon(b.lessonDays[day])) { out.lessonDays[day] = v; any = true; }
  if (l.sessionsTo > b.sessionsTo) { out.sessionsTo = l.sessionsTo; any = true; }
  const mo = mergeAgg(l.months, b.months);
  for (const [m, d] of Object.entries(mo)) {
    for (const [st, x] of Object.entries(d)) {
      for (const [id, v] of Object.entries(x)) {
        const bv = b.months[m] && b.months[m][st] && b.months[m][st][id];
        if (canon(v) !== canon(bv)) { ((out.months[m] ||= {})[st] ||= {})[id] = v; any = true; }
      }
    }
  }
  const dd = mergeDays(l.days, b.days);
  for (const [day, d] of Object.entries(dd)) {
    for (const [st, v] of Object.entries(d)) {
      const bv = b.days[day] && b.days[day][st];
      if (canon(v) !== canon(bv)) { (out.days[day] ||= {})[st] = v; any = true; }
    }
  }
  if (l.foldedTo > b.foldedTo) { out.foldedTo = l.foldedTo; any = true; }
  const tr = mergeTries(l.tries, b.tries);
  for (const [day, d] of Object.entries(tr)) {
    for (const [st, v] of Object.entries(d)) {
      const bv = b.tries[day] && b.tries[day][st];
      if (canon(v) !== canon(bv)) { (out.tries[day] ||= {})[st] = v; any = true; }
    }
  }
  return any ? out : null;
}

function hasContent(d) {
  return !!(d.settings || d.resetAt || d.blendOverride || d.lessonAdapt || d.sessionsTo || d.foldedTo || Object.keys(d.agg || {}).length || Object.keys(d.tries || {}).length || (d.readiness || []).length || (d.sessions || []).length
    || STAGES.some((st) => Object.keys(d.progress[st] || {}).length));
}
