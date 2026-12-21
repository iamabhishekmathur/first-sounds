// Daily aggregates ("roll-up"), so years of play keep the sync document small. Pure functions.
//
// Raw detail is kept only where it is used:
//   - rounds: the last 30 per sound per stage, and the last 12 per reading word (mastery uses the
//     last 6; the Tracker's per-item figures the rest), plus any round younger than 3 days;
//   - sessions (lessons): the last 30 days.
// Anything older is folded into daily aggregates on the device, then pushed like everything else.
//
// doc.agg = { 'YYYY-MM-DD': { s1: { [item]: bucket }, s2: {...}, s3: {...} } }
//   bucket = [n, good, replays, helped, wrong, h0, c0, c1, ...]
//     n: rounds; good: good rounds (right first time, quick, not helped or interrupted, with the
//     threshold in use when it was rolled up); replays, helped, wrong: totals (wrong = wrong taps);
//     then, when any round had a usable answer time, a histogram of answer times: h0 is the index of
//     the first bin listed and c0, c1, ... the counts from there (see RT_BINS).
// doc.rolledTo = { s1: { [item]: t }, s2: {...}, s3: {...} }   the newest round time rolled up per item
// doc.lessonDays = { 'YYYY-MM-DD': [lessons, rounds, correct, checked, ms, planned, actual,
//                                   completed, early, abandoned, interrupted] }
// doc.sessionsTo = t   the newest session start rolled up
// After 30 days the per-item daily buckets are folded once more, so years of play stay small:
// doc.months = { 'YYYY-MM': { s1: { [item]: bucket }, ... } }   per item per month
// doc.days   = { 'YYYY-MM-DD': { s1: bucket, s2: bucket, s3: bucket } }   per day per stage (all items)
// doc.foldedTo = 'YYYY-MM-DD'   the last day folded (agg keeps only later days)
// doc.tries  = { 'YYYY-MM-DD' | 'YYYY-MM': { s1: tries, s2: tries, s3: tries } }   per day per stage
//   (folded into the month with the buckets, so days up to foldedTo have none), from the version
//   that stopped rewarding guesses on (older roll-ups have none):
//   tries = [n, checked, first, guessed, guesses, chance, pauses, est, h0, c0, c1, ...]
//     checked: rounds with a right or wrong answer; first: right first time; guessed: rounds with a
//     quick guess (est of them estimated, for rounds from before guesses were recorded: see
//     js/guess.js roundGuessed); guesses: quick-guess taps; chance: the sum of 1 / choices over the
//     checked rounds, x1000 (first-try accuracy by chance is chance / 1000 / checked); pauses:
//     listen-first pauses; then a histogram of first-try answer times like a bucket's.
//   Speed medians use only right-first-time, unhelped, uninterrupted answers. Older aggregate
//   buckets mixed every right answer in, so their histogram is used only when the bucket had no
//   wrong taps and nothing helped, and only on days without a tries row for that stage.
// Folding takes whole days, oldest first, so it is a prefix in the same way, and merges the same way.
//
// Never counting a round twice. A round is in exactly one place: raw (t > rolledTo of its item) or
// in an aggregate (t <= rolledTo). Rounds are rolled oldest first and only while they are already
// in the shared (server) doc, so every device rolls the same rounds in the same order: what one
// device has rolled for an item is a prefix (in time) of what another has, and each day's bucket on
// the device that rolled further contains the other's. Merging takes, per key, the larger watermark
// and the bucket with more rounds, never a sum, so two devices rolling at once, or the same roll-up
// pushed twice, can never double count. Raw rounds at or under the merged watermark are dropped.
// The 3-day minimum age keeps a round pushed late by a device that was offline for a little while
// from landing under a watermark (it would then be kept for mastery but missing from old charts:
// an undercount, never a double count). Sessions are rolled the same way, by start time.

import { isGoodRound, isInterrupted, isEligible, quickMs, quickKind, HISTORY_KEEP, WORD_HISTORY_KEEP } from './logic.js';
import { roundGuessed } from './guess.js';

/** Upper edges (ms) of the answer-time bins: 15 bins, narrower where answers usually are. */
export const RT_BINS = [1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000, 15000, 20000, 30000, 60000];
export const ROLL_KEEP = HISTORY_KEEP;
export const ROLL_MIN_AGE_MS = 3 * 864e5;
export const SESSION_DAYS = 30;
/** Per-item daily buckets are kept this many days (like raw lessons), then folded into months and day totals. */
export const FOLD_DAYS = 30;
const STAGES = ['s1', 's2', 's3'];
/** Hear it and See it offer 3 choices once a sound has this many eligible rounds (js/logic.js THREE_CHOICES_AFTER). */
const THREE_AFTER = 6;
const BUCKET_HEAD = 5;
const TRIES_HEAD = 8;
const LESSON_FIELDS = 11;

const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);

/* ---------- answer-time histograms ---------- */

export function binOf(rt) {
  const i = RT_BINS.findIndex((edge) => rt < edge);
  return i < 0 ? RT_BINS.length - 1 : i;
}

/** A dense histogram (array of RT_BINS.length counts) from answer times. */
export function histOf(values) {
  const h = new Array(RT_BINS.length).fill(0);
  for (const v of values || []) if (Number.isFinite(v) && v >= 0) h[binOf(v)] += 1;
  return h;
}

export function histAdd(a, b) {
  const out = new Array(RT_BINS.length).fill(0);
  for (let i = 0; i < out.length; i++) out[i] = num(a && a[i]) + num(b && b[i]);
  return out;
}

export const histCount = (h) => (h || []).reduce((n, x) => n + num(x), 0);

/**
 * The median of a histogram, interpolated inside its bin (the bins are about 20-30% wide, so the
 * estimate is within about 15% of the true median). null when empty.
 */
export function histMedian(h) {
  const total = histCount(h);
  if (!total) return null;
  const half = total / 2;
  let seen = 0;
  for (let i = 0; i < RT_BINS.length; i++) {
    const c = num(h[i]);
    if (!c) continue;
    if (seen + c >= half) {
      const lo = i ? RT_BINS[i - 1] : 0;
      const hi = RT_BINS[i];
      return Math.round(lo + ((half - seen) / c) * (hi - lo));
    }
    seen += c;
  }
  return RT_BINS[RT_BINS.length - 1];
}

/** Exact median of a list of numbers, or null. */
export function median(values) {
  const a = (values || []).filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}

/** Median of raw answer times plus histograms: exact without histograms, else from the bins. */
export function medianWith(values, hists = []) {
  const hs = hists.filter((x) => histCount(x) > 0);
  if (!hs.length) return median(values);
  return histMedian(hs.reduce(histAdd, histOf(values)));
}

/* ---------- buckets ---------- */

export function bucketHist(b) {
  const h = new Array(RT_BINS.length).fill(0);
  if (!Array.isArray(b) || b.length <= BUCKET_HEAD) return h;
  const start = num(b[BUCKET_HEAD]);
  for (let i = BUCKET_HEAD + 1; i < b.length; i++) {
    const k = start + i - BUCKET_HEAD - 1;
    if (k >= 0 && k < h.length) h[k] = num(b[i]);
  }
  return h;
}

/** { n, good, replays, helped, wrong, hist } from a stored bucket. */
export function readBucket(b) {
  const a = Array.isArray(b) ? b : [];
  return { n: num(a[0]), good: num(a[1]), replays: num(a[2]), helped: num(a[3]), wrong: num(a[4]), hist: bucketHist(a) };
}

export function writeBucket({ n, good, replays, helped, wrong, hist }) {
  const out = [n, good, replays, helped, wrong].map((x) => Math.max(0, Math.round(num(x))));
  const h = hist || [];
  let first = h.findIndex((c) => c > 0);
  if (first >= 0) {
    let last = h.length - 1;
    while (last > first && !h[last]) last--;
    out.push(first, ...h.slice(first, last + 1));
  }
  return out;
}

/**
 * A speed-usable answer time: right first time, not helped, not interrupted, not a practised round.
 * Rounds with a wrong tap (a guess, or a real mistake) never count, so guessing can never make
 * answers look faster.
 */
export const speedOk = (r) => isEligible(r) && r.c === 1 && !r.helped && typeof r.rt === 'number' && !isInterrupted(r);

/** Is an older aggregate bucket's histogram first-try only? (No wrong taps and nothing helped in it.) */
export const cleanHist = (b) => b.wrong === 0 && b.helped === 0;

/** Two buckets added (disjoint rounds). */
export function addBuckets(a, b) {
  const x = readBucket(a);
  const y = readBucket(b);
  return writeBucket({ n: x.n + y.n, good: x.good + y.good, replays: x.replays + y.replays, helped: x.helped + y.helped, wrong: x.wrong + y.wrong, hist: histAdd(x.hist, y.hist) });
}

function addRound(bucket, r, quick) {
  const x = readBucket(bucket);
  x.n += 1;
  if (isGoodRound(r, quick)) x.good += 1;
  x.replays += num(r.replays);
  if (r.helped) x.helped += 1;
  x.wrong += Array.isArray(r.wrong) ? r.wrong.length : 0;
  if (speedOk(r)) x.hist[binOf(r.rt)] += 1;
  return writeBucket(x);
}

/* ---------- tries: first tries, guesses and chance per day per stage ---------- */

/** { n, checked, first, guessed, guesses, chance (sum of 1/choices), pauses, est, hist } */
export function readTries(b) {
  const a = Array.isArray(b) ? b : [];
  const hist = new Array(RT_BINS.length).fill(0);
  if (a.length > TRIES_HEAD) {
    const start = num(a[TRIES_HEAD]);
    for (let i = TRIES_HEAD + 1; i < a.length; i++) {
      const k = start + i - TRIES_HEAD - 1;
      if (k >= 0 && k < hist.length) hist[k] = num(a[i]);
    }
  }
  return {
    n: num(a[0]), checked: num(a[1]), first: num(a[2]), guessed: num(a[3]), guesses: num(a[4]),
    chance: num(a[5]) / 1000, pauses: num(a[6]), est: num(a[7]), hist,
  };
}

/** Two tries rows added (disjoint rounds). */
export function addTriesRows(a, b) {
  const x = readTries(a);
  const y = readTries(b);
  const out = {};
  for (const k of ['n', 'checked', 'first', 'guessed', 'guesses', 'chance', 'pauses', 'est']) out[k] = x[k] + y[k];
  out.hist = histAdd(x.hist, y.hist);
  return writeTries(out);
}

export function writeTries(x) {
  const out = [x.n, x.checked, x.first, x.guessed, x.guesses, num(x.chance) * 1000, x.pauses, x.est].map((v) => Math.max(0, Math.round(num(v))));
  const h = x.hist || [];
  const first = h.findIndex((c) => c > 0);
  if (first >= 0) {
    let last = h.length - 1;
    while (last > first && !h[last]) last--;
    out.push(first, ...h.slice(first, last + 1));
  }
  return out;
}

/**
 * The number of choices a round had: `nc` when recorded; for older rounds 2 in Read it, and in Hear
 * it and See it 2 or 3 as the rules gave then (prior: the eligible rounds of the item before this
 * one; 3 from THREE_CHOICES_AFTER on), at least the distinct wrong taps + 1.
 */
export function choicesOf(r, stage, prior = 0) {
  if (Number(r && r.nc) >= 2) return Math.min(6, Number(r.nc));
  if (Number(stage) === 3) return 2;
  const distinct = new Set((Array.isArray(r && r.wrong) ? r.wrong : []).map((t) => (t && (t.w || t.g)) || '')).size;
  return Math.max(prior >= THREE_AFTER ? 3 : 2, Math.min(3, distinct + 1));
}

/** One round added to a tries row. prior: see choicesOf. */
export function addTry(row, r, stage, prior = 0) {
  const x = readTries(row);
  x.n += 1;
  if (isEligible(r)) {
    x.checked += 1;
    if (r.c) x.first += 1;
    x.chance += 1 / choicesOf(r, stage, prior);
    const g = roundGuessed(r);
    if (g.guessed) { x.guessed += 1; if (g.est) x.est += 1; }
    x.guesses += Number(r.guesses) > 0 ? Number(r.guesses) : g.guessed && g.est ? 1 : 0;
    if (r.lf) x.pauses += 1;
  }
  if (speedOk(r)) x.hist[binOf(r.rt)] += 1;
  return writeTries(x);
}

const lessonOf = (b) => Array.from({ length: LESSON_FIELDS }, (_, i) => num(Array.isArray(b) ? b[i] : 0));

function addLesson(row, s) {
  const x = lessonOf(row);
  const rounds = num(s.rounds);
  x[0] += 1;
  x[1] += rounds;
  x[2] += num(s.correct);
  x[3] += Math.max(0, rounds - num(s.practised));
  x[4] += Math.max(0, num(s.end) - num(s.start));
  x[5] += num(s.minutes);
  x[6] += num(s.actual);
  if (s.ended === 'completed') x[7] += 1;
  else if (s.ended === 'early' && s.reason === 'interrupted') x[10] += 1;
  else if (s.ended === 'early') x[8] += 1;
  else if (s.ended === 'abandoned') x[9] += 1;
  return x.map((v, i) => (i === 6 ? Math.round(v * 10) / 10 : Math.round(v)));
}

/** { lessons, rounds, correct, checked, ms, planned, actual, completed, early, abandoned, interrupted } */
export function readLessonDay(row) {
  const x = lessonOf(row);
  return { lessons: x[0], rounds: x[1], correct: x[2], checked: x[3], ms: x[4], planned: x[5], actual: x[6], completed: x[7], early: x[8], abandoned: x[9], interrupted: x[10] };
}

/* ---------- merging (commutative, idempotent) ---------- */

function moreRounds(x, y, size) {
  const nx = num(Array.isArray(x) ? x[0] : 0);
  const ny = num(Array.isArray(y) ? y[0] : 0);
  if (nx !== ny) return nx > ny ? x : y;
  const sx = JSON.stringify(x);
  const sy = JSON.stringify(y);
  if (size && sx.length !== sy.length) return sx.length > sy.length ? x : y;
  return sx >= sy ? x : y;
}

export function mergeAgg(a, b) {
  const out = {};
  for (const day of [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].sort()) {
    const da = (a && a[day]) || {};
    const db = (b && b[day]) || {};
    const d = {};
    for (const st of STAGES) {
      const xa = da[st] || {};
      const xb = db[st] || {};
      const m = {};
      for (const id of [...new Set([...Object.keys(xa), ...Object.keys(xb)])].sort()) {
        m[id] = xa[id] && xb[id] ? moreRounds(xa[id], xb[id], true) : xa[id] || xb[id];
      }
      if (Object.keys(m).length) d[st] = m;
    }
    if (Object.keys(d).length) out[day] = d;
  }
  return out;
}

/** Day totals: { day: { s1: bucket, ... } }, per key the bucket with more rounds. */
export function mergeDays(a, b) {
  const out = {};
  for (const day of [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].sort()) {
    const da = (a && a[day]) || {};
    const db = (b && b[day]) || {};
    const d = {};
    for (const st of STAGES) if (da[st] || db[st]) d[st] = da[st] && db[st] ? moreRounds(da[st], db[st], true) : da[st] || db[st];
    if (Object.keys(d).length) out[day] = d;
  }
  return out;
}

/** Tries rows: { day: { s1: tries, ... } }, per key the row with more rounds (never a sum). */
export const mergeTries = (a, b) => mergeDays(a, b);

export function mergeRolledTo(a, b) {
  const out = {};
  for (const st of STAGES) {
    const xa = (a && a[st]) || {};
    const xb = (b && b[st]) || {};
    const m = {};
    for (const id of [...new Set([...Object.keys(xa), ...Object.keys(xb)])].sort()) m[id] = Math.max(num(xa[id]), num(xb[id]));
    out[st] = m;
  }
  return out;
}

export function mergeLessonDays(a, b) {
  const out = {};
  for (const day of [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].sort()) {
    out[day] = a && a[day] && b && b[day] ? moreRounds(a[day], b[day], false) : (a && a[day]) || b[day];
  }
  return out;
}

/** The watermark of one item (rounds at or before it are in the aggregates). */
export const rolledOf = (rolledTo, st, id) => num(rolledTo && rolledTo[st] && rolledTo[st][id]);

/* ---------- rolling up ---------- */

/**
 * Folds old detail into the daily aggregates. doc: { progress, agg, rolledTo, sessions, lessonDays,
 * sessionsTo }. shared: the server doc as last fetched (only rounds and sessions it already has are
 * rolled). now: ms. Returns { doc, rolled: rounds rolled, sessions: sessions rolled }.
 */
export function rollUp(doc, { shared, now, keep = ROLL_KEEP, keepWords = WORD_HISTORY_KEEP, minAgeMs = ROLL_MIN_AGE_MS, sessionDays = SESSION_DAYS } = {}) {
  const progress = {};
  const agg = JSON.parse(JSON.stringify(doc.agg || {}));
  const months = JSON.parse(JSON.stringify(doc.months || {}));
  const days = JSON.parse(JSON.stringify(doc.days || {}));
  const tries = JSON.parse(JSON.stringify(doc.tries || {}));
  let foldedTo = typeof doc.foldedTo === 'string' ? doc.foldedTo : '';
  const rolledTo = mergeRolledTo(doc.rolledTo, {});
  const sharedIds = (st, id) => new Set(((shared && shared.progress && shared.progress[st] && shared.progress[st][id]) || []).map((r) => r && r.id));
  let rolled = 0;
  for (const st of STAGES) {
    const quick = quickMs(quickKind(Number(st.slice(1))));
    progress[st] = {};
    for (const [id, hist] of Object.entries((doc.progress && doc.progress[st]) || {})) {
      if (!Array.isArray(hist)) continue;
      const wm = rolledOf(rolledTo, st, id);
      const list = hist.filter((r) => r && (!wm || num(r.t) > wm)).sort((x, y) => num(x.t) - num(y.t) || (x.id < y.id ? -1 : 1));
      const inShared = sharedIds(st, id);
      const over = Math.max(0, list.length - (st === 's3' ? keepWords : keep));
      let k = 0;
      while (k < over && num(list[k].t) < now - minAgeMs && inShared.has(list[k].id) && typeof list[k].d === 'string') k++;
      let prior = wm ? THREE_AFTER : 0; // eligible rounds of the item before this one (for the choices it had)
      for (const r of list.slice(0, k)) {
        // First tries, guesses and chance per day per stage (a day already folded: its month).
        const td = (tries[foldedTo && r.d <= foldedTo ? r.d.slice(0, 7) : r.d] ||= {});
        td[st] = addTry(td[st], r, Number(st.slice(1)), prior);
        if (isEligible(r)) prior++;
        if (foldedTo && r.d <= foldedTo) {
          // A rarely played item: its round is from a day already folded, so it goes straight into
          // the month and the day's totals.
          const m = ((months[r.d.slice(0, 7)] ||= {})[st] ||= {});
          m[id] = addRound(m[id], r, quick);
          const t = (days[r.d] ||= {});
          t[st] = addRound(t[st], r, quick);
        } else {
          const day = (agg[r.d] ||= {});
          const stage = (day[st] ||= {});
          stage[id] = addRound(stage[id], r, quick);
        }
        rolledTo[st][id] = Math.max(rolledOf(rolledTo, st, id), num(r.t));
        rolled++;
      }
      if (list.length - k) progress[st][id] = list.slice(k);
    }
  }
  // Lessons older than sessionDays, oldest first, while they are in the shared doc.
  const lessonDays = { ...(doc.lessonDays || {}) };
  let sessionsTo = num(doc.sessionsTo);
  const sharedSes = new Set(((shared && shared.sessions) || []).map((x) => x && x.id));
  const ses = (doc.sessions || []).filter((x) => x && (!sessionsTo || num(x.start) > sessionsTo)).sort((x, y) => num(x.start) - num(y.start) || (x.id < y.id ? -1 : 1));
  let j = 0;
  while (j < ses.length && num(ses[j].start) < now - sessionDays * 864e5 && sharedSes.has(ses[j].id) && typeof ses[j].d === 'string') j++;
  for (const x of ses.slice(0, j)) {
    lessonDays[x.d] = addLesson(lessonDays[x.d], x);
    sessionsTo = Math.max(sessionsTo, num(x.start));
  }
  // Per-item daily buckets older than FOLD_DAYS: into the item's month and the day's stage totals.
  const before = new Date(now - FOLD_DAYS * 864e5).toISOString().slice(0, 10);
  let folded = 0;
  for (const day of Object.keys(agg).sort()) {
    if (day >= before) break;
    if (foldedTo && day <= foldedTo) { delete agg[day]; delete tries[day]; continue; }
    const month = day.slice(0, 7);
    for (const st of STAGES) {
      for (const [id, b] of Object.entries((agg[day] && agg[day][st]) || {})) {
        const m = ((months[month] ||= {})[st] ||= {});
        m[id] = m[id] ? addBuckets(m[id], b) : b;
        const t = (days[day] ||= {});
        t[st] = t[st] ? addBuckets(t[st], b) : b;
      }
    }
    delete agg[day];
    // The day's tries rows go into the month's (per stage), like the buckets.
    if (tries[day]) {
      const tm = (tries[month] ||= {});
      for (const [st, row] of Object.entries(tries[day])) tm[st] = tm[st] ? addTriesRows(tm[st], row) : row;
      delete tries[day];
    }
    foldedTo = day;
    folded++;
  }
  return { doc: { ...doc, progress, agg, rolledTo, sessions: ses.slice(j), lessonDays, sessionsTo, months, days, foldedTo, tries }, rolled, sessions: j, folded };
}

/* ---------- reading aggregates (for the Tracker) ---------- */

/**
 * Every daily bucket as { day, stage, id, ...readBucket } (optionally only some stages). With
 * `days` (the folded day totals), those come too, with id '*' (all items of that stage).
 */
export function aggRows(agg, stages = [1, 2, 3], days = null) {
  const out = [];
  for (const [day, d] of Object.entries(agg || {})) {
    for (const stage of stages) {
      for (const [id, b] of Object.entries((d && d[`s${stage}`]) || {})) out.push({ day, stage, id, ...readBucket(b) });
    }
  }
  for (const [day, d] of Object.entries(days || {})) {
    for (const stage of stages) if (d && d[`s${stage}`]) out.push({ day, stage, id: '*', ...readBucket(d[`s${stage}`]) });
  }
  return out;
}

/* ---------- checking input (server side) ---------- */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ITEM = /^[A-Za-z0-9_.:+-]{1,40}$/;
export const MAX_AGG_DAYS = 4000;

const cleanInts = (a, max) => (Array.isArray(a) ? a.slice(0, max).map((x) => Math.max(0, Math.min(1e9, Math.round(num(x))))) : null);

/** Well-formed aggregates only (any item id: aggregates never drop a child's history). */
export function cleanAgg(input, okId = () => true) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const day of Object.keys(input).filter((d) => DAY.test(d)).sort().slice(-MAX_AGG_DAYS)) {
    const d = input[day];
    if (!d || typeof d !== 'object') continue;
    const o = {};
    for (const st of STAGES) {
      if (!d[st] || typeof d[st] !== 'object') continue;
      const m = {};
      for (const [id, b] of Object.entries(d[st])) {
        if (!ITEM.test(id) || !okId(st, id)) continue;
        const v = cleanInts(b, BUCKET_HEAD + 1 + RT_BINS.length);
        if (v && v.length >= BUCKET_HEAD) m[id] = v;
      }
      if (Object.keys(m).length) o[st] = m;
    }
    if (Object.keys(o).length) out[day] = o;
  }
  return out;
}

/** Day totals: { day: { s1: bucket, ... } }. */
export function cleanDays(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const day of Object.keys(input).filter((d) => DAY.test(d)).sort().slice(-MAX_AGG_DAYS)) {
    const d = input[day];
    if (!d || typeof d !== 'object') continue;
    const o = {};
    for (const st of STAGES) {
      const v = cleanInts(d[st], BUCKET_HEAD + 1 + RT_BINS.length);
      if (v && v.length >= BUCKET_HEAD) o[st] = v;
    }
    if (Object.keys(o).length) out[day] = o;
  }
  return out;
}

/** Tries rows: { day: { s1: tries, ... } } (see the top of this file). */
export function cleanTries(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const day of Object.keys(input).filter((d) => DAY.test(d) || /^\d{4}-\d{2}$/.test(d)).sort().slice(-MAX_AGG_DAYS)) {
    const d = input[day];
    if (!d || typeof d !== 'object') continue;
    const o = {};
    for (const st of STAGES) {
      const v = cleanInts(d[st], TRIES_HEAD + 1 + RT_BINS.length);
      if (v && v.length >= TRIES_HEAD) o[st] = v;
    }
    if (Object.keys(o).length) out[day] = o;
  }
  return out;
}

/** Every daily tries row as { day, stage, ...readTries } (optionally only some stages; months left out). */
export function triesRows(tries, stages = [1, 2, 3]) {
  const out = [];
  for (const [day, d] of Object.entries(tries || {})) {
    if (!DAY.test(day)) continue;
    for (const stage of stages) if (d && d[`s${stage}`]) out.push({ day, stage, ...readTries(d[`s${stage}`]) });
  }
  return out;
}

/** Month buckets: like cleanAgg, keyed 'YYYY-MM'. */
export function cleanMonths(input, okId = () => true) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const m of Object.keys(input).filter((k) => /^\d{4}-\d{2}$/.test(k)).sort().slice(-600)) {
    const one = cleanAgg({ '2000-01-01': input[m] }, okId)['2000-01-01'];
    if (one) out[m] = one;
  }
  return out;
}

export function cleanRolledTo(input, okId = () => true) {
  const out = { s1: {}, s2: {}, s3: {} };
  if (!input || typeof input !== 'object') return out;
  for (const st of STAGES) {
    for (const [id, t] of Object.entries((input[st] && typeof input[st] === 'object') ? input[st] : {})) {
      if (ITEM.test(id) && okId(st, id) && Number.isFinite(Number(t)) && Number(t) > 0) out[st][id] = Number(t);
    }
  }
  return out;
}

export function cleanLessonDays(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const day of Object.keys(input).filter((d) => DAY.test(d)).sort().slice(-MAX_AGG_DAYS)) {
    const v = Array.isArray(input[day]) ? input[day].slice(0, LESSON_FIELDS).map((x) => Math.max(0, Math.min(1e12, num(x)))) : null;
    if (v && v.length) out[day] = v;
  }
  return out;
}
