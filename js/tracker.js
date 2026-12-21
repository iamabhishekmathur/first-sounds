// Figures for the parent's Tracker. Pure functions only: no DOM, no storage, no clock (today comes
// in as 'YYYY-MM-DD'). The screen (js/tracker-view.js) only renders what these return.
//
// Sources: rounds in progress (the last HISTORY_KEEP per sound per stage; newer rounds carry the id of
// their session and their wrong taps), sessions (recorded since the Tracker exists) and readiness
// results. Per-day counts use a session's own totals for its rounds, plus every round that belongs to
// no known session (rounds played before sessions were recorded), so nothing is counted twice.

import {
  soundStatus, historyOf, introOrder, soundModes, targetEligibleIds, readinessPassedDays, HISTORY_KEEP,
} from './logic.js';
import {
  speedOk, cleanHist, medianWith, median, histOf, aggRows, readLessonDay, triesRows, choicesOf, rolledOf,
} from './rollup.js';
import { roundGuessed } from './guess.js';
import { abandonment } from './lesson.js';

export { abandonment };

export const READINESS_DAYS_NEEDED = 3;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (d) => typeof d === 'string' && DAY.test(d);

/* ---------- dates ---------- */

export function addDays(day, n) {
  const t = Date.parse(`${day}T12:00:00Z`) + n * 864e5;
  return new Date(t).toISOString().slice(0, 10);
}

/** The n days ending with `today`, oldest first. */
export function dayRange(today, n) {
  return Array.from({ length: n }, (_, i) => addDays(today, i - n + 1));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "10 Nov" */
export function shortDay(d) {
  if (!isDay(d)) return String(d ?? '');
  return `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]}`;
}

/** "today", "yesterday", "3 days ago" (up to a week), else "10 Nov". */
export function relativeDay(d, today) {
  if (!isDay(d)) return '';
  const diff = Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${d}T12:00:00Z`)) / 864e5);
  if (diff === 0) return 'today';
  if (diff === 1) return 'yesterday';
  if (diff > 1 && diff < 7) return `${diff} days ago`;
  return shortDay(d);
}

/* ---------- rounds and days ---------- */

/**
 * Every kept round as { stage, sound, c, d, t, id, ses, wrong, p }, oldest first. Stage 3 (reading)
 * rounds have a word id ("w:mat") as `sound`.
 */
export function allRounds(progress, stages = [1, 2, 3]) {
  const out = [];
  for (const stage of stages) {
    for (const [sound, hist] of Object.entries((progress && progress[`s${stage}`]) || {})) {
      if (!Array.isArray(hist)) continue;
      for (const r of hist) if (r && typeof r === 'object') out.push({ stage, sound, ...r });
    }
  }
  return out.sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0));
}

export function hasAnyPlay(progress, sessions) {
  return (sessions || []).length > 0 || allRounds(progress).length > 0;
}

/**
 * Activity per calendar day: Map day -> { rounds, correct, checked, sessions, ms }.
 * A session counts with its own totals; a round counts by itself only if it has no known session.
 * checked: rounds with a right or wrong answer (practised reading rounds have none), for accuracy.
 */
export function dailyActivity(progress, sessions, lessonDays = null) {
  const map = new Map();
  // Lessons older than 30 days are in the daily aggregates (js/rollup.js), with their totals.
  for (const [d, row] of Object.entries(lessonDays || {})) {
    if (!isDay(d)) continue;
    const x = readLessonDay(row);
    if (!map.has(d)) map.set(d, { rounds: 0, correct: 0, checked: 0, sessions: 0, ms: 0 });
    const y = map.get(d);
    y.sessions += x.lessons;
    y.rounds += x.rounds;
    y.correct += x.correct;
    y.checked += x.checked;
    y.ms += x.ms;
  }
  const at = (d) => {
    if (!map.has(d)) map.set(d, { rounds: 0, correct: 0, checked: 0, sessions: 0, ms: 0 });
    return map.get(d);
  };
  const known = new Set();
  for (const s of sessions || []) {
    if (!s || !s.id) continue;
    known.add(s.id);
    const d = isDay(s.d) ? s.d : null;
    if (!d) continue;
    const x = at(d);
    const rounds = Number(s.rounds) || 0;
    x.sessions += 1;
    x.rounds += rounds;
    x.correct += Number(s.correct) || 0;
    x.checked += Math.max(0, rounds - (Number(s.practised) || 0));
    x.ms += Math.max(0, (Number(s.end) || 0) - (Number(s.start) || 0));
  }
  for (const r of allRounds(progress)) {
    if (r.ses && known.has(r.ses)) continue;
    if (!isDay(r.d)) continue;
    const x = at(r.d);
    x.rounds += 1;
    if (!r.p) x.checked += 1;
    if (r.c) x.correct += 1;
  }
  return map;
}

/** First-try accuracy over the days from..to (inclusive): { rounds, correct, acc } (acc null: no rounds). */
export function accuracyBetween(daily, from, to) {
  let rounds = 0;
  let correct = 0;
  for (const [d, x] of daily) {
    if (d >= from && d <= to) { rounds += x.checked ?? x.rounds; correct += x.correct; }
  }
  return { rounds, correct, acc: rounds ? correct / rounds : null };
}

export function daysPractisedBetween(daily, from, to) {
  let n = 0;
  for (const [d, x] of daily) if (d >= from && d <= to && x.rounds > 0) n++;
  return n;
}

/** Daily rounds and first-try accuracy for the n days ending today, oldest first. */
export function dailySeries(progress, sessions, today, n = 30, lessonDays = null) {
  const daily = dailyActivity(progress, sessions, lessonDays);
  return dayRange(today, n).map((d) => {
    const x = daily.get(d) || { rounds: 0, correct: 0, checked: 0 };
    const checked = x.checked ?? x.rounds;
    return { d, rounds: x.rounds, correct: x.correct, acc: checked ? x.correct / checked : null };
  });
}

/* ---------- status over time ---------- */

/**
 * A sound's status at the end of `day`, from its kept history. Exact when at least 6 kept rounds are
 * on or before the day. If the history may have been cut (HISTORY_KEEP rounds kept) and fewer than
 * 6 kept rounds are that old, the status of the oldest kept rounds is used.
 */
export function statusOnDay(history, day) {
  const hist = (history || []).filter((r) => r && isDay(r.d));
  const upTo = hist.filter((r) => r.d <= day);
  if (upTo.length < 6 && hist.length >= HISTORY_KEEP && upTo.length < hist.length) {
    return soundStatus(hist.slice(0, 6));
  }
  return soundStatus(upTo);
}

/** Count of solid target sounds per stage at the end of each of the n days: [{ d, s1, s2 }]. */
export function solidOverTime(data, progress, today, n = 30) {
  const ids = [...targetEligibleIds(data)];
  return dayRange(today, n).map((d) => ({
    d,
    s1: ids.filter((id) => statusOnDay(historyOf(progress, 1, id), d) === 'solid').length,
    s2: ids.filter((id) => statusOnDay(historyOf(progress, 2, id), d) === 'solid').length,
  }));
}

/* ---------- summary ---------- */

export function summary({ data, progress, sessions, readiness, today, lessonDays = null }) {
  const daily = dailyActivity(progress, sessions, lessonDays);
  const list = (sessions || []).filter((s) => s && s.id);
  const old = Object.entries(lessonDays || {}).map(([d, row]) => ({ d, ...readLessonDay(row) }));
  const ms = list.reduce((n, s) => n + Math.max(0, (Number(s.end) || 0) - (Number(s.start) || 0)), 0) + old.reduce((n, x) => n + x.ms, 0);
  const ids = [...targetEligibleIds(data)];
  const solid = {};
  for (const stage of [1, 2]) {
    const st = ids.map((id) => soundStatus(historyOf(progress, stage, id)));
    solid[stage] = { solid: st.filter((x) => x === 'solid').length, learning: st.filter((x) => x === 'learning').length, total: ids.length };
  }
  const firstSession = [...list.map((s) => s.d), ...old.filter((x) => x.lessons).map((x) => x.d)].filter(isDay).sort()[0] || null;
  return {
    hasPlay: hasAnyPlay(progress, list) || old.length > 0,
    days7: daysPractisedBetween(daily, addDays(today, -6), today),
    days30: daysPractisedBetween(daily, addDays(today, -29), today),
    sessions: list.length + old.reduce((n, x) => n + x.lessons, 0),
    minutes: Math.round(ms / 60000),
    firstSession,
    acc7: accuracyBetween(daily, addDays(today, -6), today),
    accPrev7: accuracyBetween(daily, addDays(today, -13), addDays(today, -7)),
    solid,
    readiness: { passedDays: readinessPassedDays(readiness), needed: READINESS_DAYS_NEEDED, tried: (readiness || []).length },
  };
}

/* ---------- sessions ---------- */

const pad = (n) => String(n).padStart(2, '0');

export function timeOfDay(ms) {
  const h = new Date(ms).getHours();
  return h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening';
}

/** The newest n sessions, newest first, with display fields. Local time of day from the device clock. */
export function recentSessions(sessions, n = 10) {
  return (sessions || []).filter((s) => s && s.id && Number.isFinite(s.start))
    .sort((a, b) => b.start - a.start || (a.id < b.id ? 1 : -1))
    .slice(0, n)
    .map((s) => {
      const t = new Date(s.start);
      const ms = Math.max(0, (Number(s.end) || s.start) - s.start);
      return {
        id: s.id, d: s.d, rounds: Number(s.rounds) || 0, correct: Number(s.correct) || 0, stages: s.stages || [],
        clock: `${pad(t.getHours())}:${pad(t.getMinutes())}`, part: timeOfDay(s.start), minutes: ms / 60000,
        planned: Number(s.minutes) || null, actual: s.actual != null ? Number(s.actual) : null,
        frac: s.frac != null ? Number(s.frac) : s.ended === 'completed' ? 1 : null,
        ended: s.ended || null, reason: s.reason || null,
        blocks: Array.isArray(s.blocks) ? s.blocks.map((b) => b.stage) : [],
      };
    });
}

/** "under 1 min", "3 min" */
export function lengthText(minutes) {
  if (!(minutes >= 1)) return 'under 1 min';
  return `${Math.round(minutes)} min`;
}

/* ---------- sounds ---------- */

const acc = (list) => (list.length ? list.filter((r) => r.c).length / list.length : null);

/** 'up' | 'down' | 'steady', comparing the last 4 rounds with the 4 before; null under 8 rounds. */
export function trendOf(history) {
  const h = history || [];
  if (h.length < 8) return null;
  const diff = acc(h.slice(-4)) - acc(h.slice(-8, -4));
  return diff >= 0.25 ? 'up' : diff <= -0.25 ? 'down' : 'steady';
}

/**
 * One row per sound: group, mode (null: not a target, with the word counts that explain why), the
 * status and last-6 result of each stage, days practised, last practised, and a trend for the stage
 * being worked on (See it once Hear it is solid and See it has started).
 */
export function soundRows(data, progress, recorded = new Set(), agg = null) {
  const modes = soundModes(data);
  const aggDays = new Map(); // sound -> days in the daily aggregates (older rounds)
  for (const b of aggRows(agg, [1, 2])) { if (!aggDays.has(b.id)) aggDays.set(b.id, new Set()); aggDays.get(b.id).add(b.day); }
  return introOrder(data).map((s, order) => {
    const m = modes.get(s.id);
    const stages = {};
    const days = new Set();
    let last = null;
    for (const stage of [1, 2]) {
      const hist = historyOf(progress, stage, s.id);
      const last6 = hist.slice(-6);
      stages[stage] = {
        status: soundStatus(hist), rounds: hist.length,
        last6: { correct: last6.filter((r) => r.c).length, total: last6.length },
      };
      for (const r of hist) {
        if (!isDay(r.d)) continue;
        days.add(r.d);
        if (!last || r.d > last) last = r.d;
      }
    }
    for (const d of aggDays.get(s.id) || []) { days.add(d); if (!last || d > last) last = d; }
    const focus = stages[1].status === 'solid' && stages[2].rounds > 0 ? 2 : 1;
    const fh = historyOf(progress, focus, s.id);
    return {
      id: s.id, grapheme: s.graphemes[0], say: s.say, group: s.group, order,
      mode: m ? m.mode : null, counts: m ? { start: m.start, end: m.end, anywhere: m.anywhere } : null,
      target: !!(m && m.mode), recorded: recorded.has(s.id),
      stages, days: days.size, last, focus,
      recent: fh.slice(-8).map((r) => (r.c ? 1 : 0)), trend: trendOf(fh),
    };
  });
}

/**
 * "Needs attention first": learning sounds by lowest recent accuracy, then sounds ready to start
 * See it, then solid sounds, then sounds not started, then sounds that are not targets.
 * Returns [rank, accuracy key].
 */
export function attentionKey(row) {
  if (!row.target) return [5, 0];
  const learning = [1, 2].filter((st) => row.stages[st].status === 'learning');
  if (learning.length) {
    const a = Math.min(...learning.map((st) => { const l = row.stages[st].last6; return l.total ? l.correct / l.total : 0; }));
    return [0, a];
  }
  const s1 = row.stages[1].status;
  const s2 = row.stages[2].status;
  if (s1 === 'solid' && s2 === 'not_started') return [1, 0];
  if (s1 === 'solid' && s2 === 'solid') return [2, 0];
  return [3, 0];
}

export const SORTS = {
  attention: 'Needs attention first',
  group: 'Group order',
  recent: 'Most recently practised',
  days: 'Most days practised',
};

export function sortRows(rows, by = 'attention') {
  const list = [...rows];
  if (by === 'group') return list.sort((a, b) => a.order - b.order);
  if (by === 'recent') return list.sort((a, b) => (b.last || '').localeCompare(a.last || '') || a.order - b.order);
  if (by === 'days') return list.sort((a, b) => b.days - a.days || a.order - b.order);
  return list.sort((a, b) => {
    const ka = attentionKey(a);
    const kb = attentionKey(b);
    return ka[0] - kb[0] || ka[1] - kb[1] || a.order - b.order;
  });
}

/* ---------- mix-ups ---------- */

/**
 * The most common confusions from recorded wrong taps: [{ target, sound, word, grapheme, count, examples }].
 * `sound` is the sound the wrongly tapped picture or letter stands for; for a picture in an
 * "anywhere" round it is null and the word itself is the mix-up. A choice tapped twice in one round
 * counts once.
 */
export function mixUps(progress, limit = 8) {
  const map = new Map();
  let rounds = 0;
  for (const r of allRounds(progress, [1, 2])) { // reading mix-ups are word pictures: not sound mix-ups
    if (!Array.isArray(r.wrong) || !r.wrong.length) continue;
    rounds++;
    const seen = new Set();
    for (const tap of r.wrong) {
      if (!tap) continue;
      const key = tap.s ? `s:${tap.s}` : tap.w ? `w:${tap.w}` : tap.g ? `g:${tap.g}` : null;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const k = `${r.sound}>${key}`;
      if (!map.has(k)) map.set(k, { target: r.sound, sound: tap.s || null, word: tap.s ? null : tap.w || null, grapheme: tap.s ? null : tap.g || null, count: 0, examples: new Set() });
      const x = map.get(k);
      x.count++;
      if (tap.w) x.examples.add(tap.w);
      if (tap.g) x.examples.add(tap.g);
    }
  }
  const list = [...map.values()].map((x) => ({ ...x, examples: [...x.examples] }))
    .sort((a, b) => b.count - a.count || a.target.localeCompare(b.target) || String(a.sound || a.word || a.grapheme).localeCompare(String(b.sound || b.word || b.grapheme)));
  return { list: list.slice(0, limit), total: list.length, rounds };
}

/* ---------- recordings ---------- */

/**
 * recordings: Map or object id -> { trimmed }. Returns which sounds still need recording (game
 * targets first) and which recordings could not be trimmed.
 */
export function recordingStatus(data, recordings) {
  const get = (id) => (recordings instanceof Map ? recordings.get(id) : recordings && recordings[id]);
  const eligible = targetEligibleIds(data);
  const order = introOrder(data);
  const missing = order.filter((s) => !get(s.id));
  return {
    total: order.length,
    recorded: order.length - missing.length,
    missingTargets: missing.filter((s) => eligible.has(s.id)).map((s) => s.id),
    missingOther: missing.filter((s) => !eligible.has(s.id)).map((s) => s.id),
    untrimmed: order.filter((s) => get(s.id) && !get(s.id).trimmed).map((s) => s.id),
  };
}

/* ---------- answer times ---------- */

/*
 * When an adult holds the remote and only presses the right answer, nearly every round is right
 * first time, so accuracy says little. Answer time (rt) is the main signal: it should fall as the
 * child learns. Speed figures use rounds with an answer time that were not interrupted (hidden part
 * way, or over 60 s). Older days come from the daily aggregates' histograms (js/rollup.js); a median
 * that includes them is estimated from the bins, one from raw rounds alone is exact.
 */

export const SPEED_STAGES = [1, 2, 3];
const TREND_RATIO = 0.15;

/**
 * Raw speed-usable rounds and aggregate histograms per stage and day. Speed counts right-first-time
 * answers only (speedOk): never a round with a wrong tap or a guess, never a helped or interrupted
 * one. From the aggregates: the tries rows (first tries only by construction), and older buckets only
 * when they had no wrong taps and nothing helped, on days without a tries row for that stage.
 */
function speedSources(progress, agg, days = null, tries = null) {
  const raw = new Map(); // `${stage}|${day}` -> [rt]
  for (const r of allRounds(progress)) {
    if (!speedOk(r) || !isDay(r.d)) continue;
    const k = `${r.stage}|${r.d}`;
    if (!raw.has(k)) raw.set(k, []);
    raw.get(k).push(r.rt);
  }
  const hists = new Map(); // `${stage}|${day}` -> [hist]
  const add = (k, hist) => { if (!hists.has(k)) hists.set(k, []); hists.get(k).push(hist); };
  const withTries = new Set();
  for (const t of triesRows(tries)) { withTries.add(`${t.stage}|${t.day}`); add(`${t.stage}|${t.day}`, t.hist); }
  for (const b of aggRows(agg, [1, 2, 3], days)) {
    const k = `${b.stage}|${b.day}`;
    if (!withTries.has(k) && cleanHist(b)) add(k, b.hist);
  }
  return { raw, hists };
}

function medianOver(src, stage, days) {
  const values = [];
  const hs = [];
  for (const d of days) {
    values.push(...(src.raw.get(`${stage}|${d}`) || []));
    hs.push(...(src.hists.get(`${stage}|${d}`) || []));
  }
  const rounds = values.length + hs.reduce((n, h) => n + h.reduce((a, b) => a + b, 0), 0);
  return { median: rounds ? medianWith(values, hs) : null, rounds };
}

/** 'faster' | 'slower' | 'steady' comparing a median with an earlier one (null without both). */
export function speedTrend(now, before) {
  if (now == null || before == null || !before) return null;
  const r = now / before;
  return r <= 1 - TREND_RATIO ? 'faster' : r >= 1 + TREND_RATIO ? 'slower' : 'steady';
}

/** Typical (median) answer time per stage, the last 7 days against the 7 before. */
export function speedSummary({ progress, agg = null, days = null, tries = null, today }) {
  const src = speedSources(progress, agg, days, tries);
  const out = {};
  for (const stage of SPEED_STAGES) {
    const now = medianOver(src, stage, dayRange(today, 7));
    const prev = medianOver(src, stage, dayRange(addDays(today, -7), 7));
    out[stage] = { now, prev, trend: speedTrend(now.median, prev.median) };
  }
  return out;
}

/** Daily median answer time per stage for the n days ending today: [{ d, 1, 2, 3, n: { 1, 2, 3 } }]. */
export function dailySpeed({ progress, agg = null, days = null, tries = null, today, n = 30 }) {
  const src = speedSources(progress, agg, days, tries);
  return dayRange(today, n).map((d) => {
    const row = { d, n: {} };
    for (const stage of SPEED_STAGES) {
      const m = medianOver(src, stage, [d]);
      row[stage] = m.median;
      row.n[stage] = m.rounds;
    }
    return row;
  });
}

/**
 * Per sound or word, for one stage: the median answer time of its last 6 usable rounds, the trend
 * against the 6 before, replays per round and the share marked "helped" (both over its last 6
 * rounds with answer times). Slowest first. Only items with answer times are listed.
 */
export function speedRows(progress, stage) {
  const out = [];
  for (const [id, hist] of Object.entries((progress && progress[`s${stage}`]) || {})) {
    if (!Array.isArray(hist)) continue;
    const usable = hist.filter(speedOk);
    if (!usable.length) continue;
    const last = usable.slice(-6);
    const prev = usable.slice(-12, -6);
    const timed = hist.filter((r) => r && !r.p && typeof r.rt === 'number').slice(-6);
    const med = median(last.map((r) => r.rt));
    const before = prev.length >= 3 ? median(prev.map((r) => r.rt)) : null;
    out.push({
      id, stage, median: med, rounds: last.length, trend: speedTrend(med, before), before,
      replays: timed.length ? timed.reduce((n, r) => n + (Number(r.replays) || 0), 0) / timed.length : 0,
      helped: timed.length ? timed.filter((r) => r.helped).length / timed.length : 0,
      recent: last.map((r) => r.rt),
    });
  }
  return out.sort((a, b) => b.median - a.median || a.id.localeCompare(b.id));
}

/**
 * "Answer time through the lesson": the median answer time in each 5-minute block of the lessons
 * of the last `days` days (block 0 is the first 5 minutes). Lessons with blocks use them (and the
 * answer-time histogram kept with each block); older sessions without blocks use 5-minute slices of
 * their rounds. [{ block, label, median, rounds }].
 */
export function speedByBlock({ progress, sessions, today, days = 14 }) {
  const from = addDays(today, -(days - 1));
  const list = (sessions || []).filter((s) => s && s.id && isDay(s.d) && s.d >= from && s.d <= today);
  const byId = new Map(list.map((s) => [s.id, s]));
  const values = new Map(); // block -> [rt]
  const hists = new Map(); // block -> [hist]
  const add = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  const withHist = new Set();
  for (const s of list) {
    // Only histograms of right-first-time answers (ft): older lessons' mixed in every right answer,
    // so their raw rounds are used instead (when still kept).
    if (!s.ft) continue;
    for (const b of s.blocks || []) {
      if (Array.isArray(b.h) && b.h.length) { add(hists, b.i, b.h); withHist.add(`${s.id}|${b.i}`); }
    }
  }
  for (const r of allRounds(progress)) {
    if (!speedOk(r) || !r.ses || !byId.has(r.ses)) continue;
    const s = byId.get(r.ses);
    let i;
    if (Array.isArray(s.blocks) && s.blocks.length) {
      const b = s.blocks.find((x) => r.t >= x.start && r.t <= x.end + 1000) || s.blocks.filter((x) => r.t >= x.start).pop();
      if (!b) continue;
      i = b.i;
    } else i = Math.max(0, Math.floor((r.t - s.start) / 300000));
    if (withHist.has(`${s.id}|${i}`)) continue; // already in that block's histogram
    add(values, i, r.rt);
  }
  const blocks = [...new Set([...values.keys(), ...hists.keys()])].sort((a, b) => a - b);
  return blocks.map((i) => {
    const v = values.get(i) || [];
    const hs = (hists.get(i) || []).map((h) => [...h, ...new Array(Math.max(0, 15 - h.length)).fill(0)]);
    const rounds = v.length + hs.reduce((n, h) => n + h.reduce((a, b) => a + b, 0), 0);
    return { block: i, label: `${i * 5}–${(i + 1) * 5} min`, median: rounds ? medianWith(v, hs) : null, rounds };
  });
}

/** A histogram of a list of answer times (re-exported for the screen's tests). */
export { histOf };

/* ---------- guessing and chance ---------- */

/*
 * A child tapping without listening still gets about half of 2-choice rounds and a third of
 * 3-choice rounds right first time. So first-try accuracy is shown against chance (weighted by the
 * rounds actually played), and the share of rounds with a quick guess (a wrong tap within 1.5 s of
 * the choices becoming active: js/guess.js) is shown per day and per lesson. Rounds from before
 * guesses were recorded are estimated (roundGuessed). Sources: raw rounds, plus the tries rows of
 * rolled-up rounds (js/rollup.js).
 */

/** Guessing above this share of rounds over the last 7 days puts a sentence at the top. */
export const GUESS_ALERT = 0.3;

const emptyTry = () => ({ checked: 0, first: 0, chance: 0, guessed: 0, known: 0, est: 0, pauses: 0 });

/** Per day per stage: Map `${stage}|${day}` -> { checked, first, chance, guessed, known, est, pauses }. */
export function tryCounts(progress, tries = null, rolledTo = null) {
  const map = new Map();
  const at = (k) => { if (!map.has(k)) map.set(k, emptyTry()); return map.get(k); };
  for (const stage of [1, 2, 3]) {
    for (const [id, hist] of Object.entries((progress && progress[`s${stage}`]) || {})) {
      if (!Array.isArray(hist)) continue;
      // Rounds before the kept ones (rolled up) count as earlier play: 3 choices by then.
      let prior = rolledOf(rolledTo, `s${stage}`, id) ? 6 : 0;
      const sorted = hist.filter((r) => r && typeof r === 'object').sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0));
      for (const r of sorted) {
        if (r.p) continue;
        const elig = prior;
        prior++;
        if (!isDay(r.d)) continue;
        const x = at(`${stage}|${r.d}`);
        x.checked += 1;
        if (r.c) x.first += 1;
        x.chance += 1 / choicesOf(r, stage, elig);
        const g = roundGuessed(r);
        if (g.known) { x.known += 1; if (g.guessed) { x.guessed += 1; if (g.est) x.est += 1; } }
        if (r.lf) x.pauses += 1;
      }
    }
  }
  for (const t of triesRows(tries)) {
    const x = at(`${t.stage}|${t.day}`);
    x.checked += t.checked;
    x.first += t.first;
    x.chance += t.chance;
    x.known += t.checked;
    x.guessed += t.guessed;
    x.est += t.est;
    x.pauses += t.pauses;
  }
  return map;
}

function sumTries(map, days, stages = [1, 2, 3]) {
  const out = emptyTry();
  for (const d of days) {
    for (const st of stages) {
      const x = map.get(`${st}|${d}`);
      if (!x) continue;
      for (const k of Object.keys(out)) out[k] += x[k];
    }
  }
  return {
    ...out,
    acc: out.checked ? out.first / out.checked : null,
    chanceAcc: out.checked ? out.chance / out.checked : null,
    rate: out.known ? out.guessed / out.known : null,
  };
}

/**
 * First tries against chance, and the guessing rate, per day for the n days ending today:
 * [{ d, checked, first, acc, chanceAcc, known, guessed, rate, est, pauses }]. chanceAcc is what
 * tapping without listening would score with the choices actually played that day (1/2 for each
 * 2-choice round, 1/3 for each 3-choice round, averaged over the rounds).
 */
export function guessDaily({ progress, tries = null, rolledTo = null, today, n = 30 }) {
  const map = tryCounts(progress, tries, rolledTo);
  return dayRange(today, n).map((d) => ({ d, ...sumTries(map, [d]) }));
}

/** The same over the last 7 days against the 7 before, and whether to show the guessing sentence. */
export function guessSummary({ progress, tries = null, rolledTo = null, today }) {
  const map = tryCounts(progress, tries, rolledTo);
  const now = sumTries(map, dayRange(today, 7));
  const prev = sumTries(map, dayRange(addDays(today, -7), 7));
  return { now, prev, alert: now.rate != null && now.rate > GUESS_ALERT && now.known >= 10 };
}

/**
 * The guessing rate of one lesson: from its own counts (gk rounds with choices, guessed of them),
 * else from its kept rounds (estimated for rounds from before guesses were recorded). null: unknown.
 */
export function lessonGuessRate(session, progress) {
  if (!session) return null;
  if (Number(session.gk) > 0) return { rate: Number(session.guessed || 0) / Number(session.gk), rounds: Number(session.gk), est: false };
  let known = 0;
  let guessed = 0;
  let est = false;
  for (const r of allRounds(progress)) {
    if (r.ses !== session.id) continue;
    const g = roundGuessed(r);
    if (!g.known) continue;
    known++;
    if (g.guessed) guessed++;
    if (g.est) est = true;
  }
  return known ? { rate: guessed / known, rounds: known, est } : null;
}
