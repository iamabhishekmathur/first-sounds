// Lessons of 5 to 30 minutes. Pure: no DOM, storage or clock (times come in as numbers).
//
// A lesson is a run of blocks of about 5 minutes of play, each ending at a round boundary, with a
// wiggle break of about 45 s between blocks (breaks come on top of the lesson length). Blocks
// rotate between the activities the child has: Hear it (1), See it (2), Read it (3, once unlocked)
// and a mixed review ('mix'). A stage with fewer than 2 targets has no blocks. Consecutive blocks
// differ whenever there is more than one activity, so new or learning material is always followed by
// another stage or the easier mixed review. A one-block lesson with several stages is one mixed
// block that is not review-only, so a 5-minute lesson still reaches every stage.

import { candidates, statusOf } from './logic.js';
import { availableWords, wordStatus } from './reading.js';
import { LESSON_LENGTHS, LESSON_DEFAULT } from './syncdoc.js';

export { LESSON_LENGTHS, LESSON_DEFAULT };
export const BLOCK_MINUTES = 5;
export const MINUTE_MS = 60 * 1000;
export const BREAK_MS = 45 * 1000;
/** The readiness bonus round comes once this share of the lesson is played (at most once a day). */
export const READINESS_AT = 0.5;
/** A stage needs at least this many targets (sounds, or words) to have blocks of its own. */
export const MIN_TARGETS = 2;
export const STAGE_ORDER = [1, 2, 3];

export function blockCount(minutes) {
  const m = LESSON_LENGTHS.includes(Number(minutes)) ? Number(minutes) : LESSON_DEFAULT;
  return Math.max(1, Math.round(m / BLOCK_MINUTES));
}

/**
 * What each stage has to offer now: { 1: { n, solid, work }, 2: {...}, 3: {...} }. n: targets
 * (sounds, or available words for stage 3 once reading is unlocked); work: any not solid yet.
 */
export function stageFigures({ data, recorded, progress, reading = null, readingUnlocked = false }) {
  const out = {};
  for (const stage of [1, 2]) {
    const c = candidates(data, recorded, progress, stage);
    const solid = c.filter((s) => statusOf(progress, stage, s.id) === 'solid').length;
    out[stage] = { n: c.length, solid, work: solid < c.length };
  }
  const words = reading && readingUnlocked ? availableWords(reading, progress, recorded) : [];
  const solid3 = words.filter((w) => wordStatus(progress, w.id) === 'solid').length;
  out[3] = { n: words.length, solid: solid3, work: solid3 < words.length };
  return out;
}

/** Stages with enough targets for blocks of their own, in stage order. */
export function usableStages(stages) {
  return STAGE_ORDER.filter((s) => ((stages && stages[s] && stages[s].n) || 0) >= MIN_TARGETS);
}

/**
 * The rotation of block activities: stages with new or learning material first (stage order), then
 * stages that are all solid, then the mixed review (once there are 2 solid items to review). So
 * whenever 2 stages have at least 2 targets each, blocks alternate between them (1, 2, 1, 2, ... or
 * 1, 2, mix, ... once something is solid), and a lesson is never all one stage.
 */
export function blockCycle(stages) {
  const usable = usableStages(stages);
  if (!usable.length) {
    // Fewer than 2 targets everywhere: play whatever there is, so the child is never stuck.
    const any = STAGE_ORDER.find((s) => stages && stages[s] && stages[s].n > 0);
    return any ? [any] : [];
  }
  const work = usable.filter((s) => stages[s].work);
  const easy = usable.filter((s) => !stages[s].work);
  const solidTotal = usable.reduce((n, s) => n + (stages[s].solid || 0), 0);
  const cycle = [...work, ...easy];
  if (solidTotal >= MIN_TARGETS) cycle.push('mix');
  return cycle;
}

/**
 * The next block: { stage: 1|2|3|'mix', review } after `prev` (the previous block's stage, or null
 * for the first). count: the lesson's number of blocks. The rotation is worked out again at each
 * block from what is available then, so a stage that opens during a lesson joins in.
 */
export function nextBlock({ stages, prev = null, count = 1 }) {
  const usable = usableStages(stages);
  if (count === 1 && usable.length >= 2) return { stage: 'mix', review: false };
  const cycle = blockCycle(stages);
  if (!cycle.length) return null;
  const at = prev == null ? -1 : cycle.indexOf(prev);
  const stage = cycle[(at + 1) % cycle.length];
  return { stage, review: stage === 'mix' };
}

/** The whole plan for a lesson, if nothing changed during it (for tests and the parent). */
export function planBlocks({ minutes, stages }) {
  const count = blockCount(minutes);
  const out = [];
  let prev = null;
  for (let i = 0; i < count; i++) {
    const b = nextBlock({ stages, prev, count });
    if (!b) break;
    out.push(b);
    prev = b.stage;
  }
  return out;
}

/** Stages a mixed block takes its rounds from, in turn (those with at least one target). */
export function mixStages(stages) {
  const usable = usableStages(stages);
  return usable.length ? usable : STAGE_ORDER.filter((s) => stages && stages[s] && stages[s].n > 0);
}

/**
 * Is the block over (checked at round boundaries)? By time; or, with the blockRounds test hook, by
 * rounds. A block always has at least one round.
 */
export function blockOver({ elapsedMs, blockMs, rounds, blockRounds = 0 }) {
  if (rounds < 1) return false;
  return blockRounds > 0 ? rounds >= blockRounds : elapsedMs >= blockMs;
}

/** How far through the lesson (0..1): whole blocks done plus the share of the current one. */
export function lessonFraction({ index, count, elapsedMs = 0, blockMs = 1, rounds = 0, blockRounds = 0 }) {
  const part = blockRounds > 0 ? rounds / blockRounds : elapsedMs / blockMs;
  return Math.max(0, Math.min(1, (index + Math.max(0, Math.min(1, part))) / Math.max(1, count)));
}

/* ---------- wiggle breaks ---------- */

/**
 * Movement games for the break between blocks: a picture, and one line for the parent. `sound`: a
 * sound id whose recording (in the parent's voice) plays with it, when the parent has recorded it.
 */
export const WIGGLES = [
  { emoji: '🐸', text: 'Hop like a frog 3 times.' },
  { emoji: '🐍', text: 'Hiss like a snake: sss.', sound: 's' },
  { emoji: '🦒', text: 'Stretch up tall like a giraffe.' },
  { emoji: '🐝', text: 'Buzz around like a bee: zzz.', sound: 'z' },
  { emoji: '🐘', text: 'Stomp like an elephant, 5 big steps.' },
  { emoji: '🐦', text: 'Flap your wings like a bird.' },
  { emoji: '🐄', text: 'Hum like a happy cow: mmm.', sound: 'm' },
  { emoji: '🐭', text: 'Tiptoe like a little mouse.' },
  { emoji: '🐧', text: 'Waddle like a penguin.' },
  { emoji: '🐶', text: 'Shake like a wet dog.' },
  { emoji: '🌬️', text: 'Blow like the wind: fff.', sound: 'f' },
  { emoji: '🐱', text: 'Stretch like a sleepy cat.' },
  { emoji: '🦁', text: 'Roar like a lion, then whisper like a mouse.' },
  { emoji: '🌻', text: 'Grow like a flower: curl up small, then reach for the sun.' },
  { emoji: '🐰', text: 'Jump like a bunny, then sit very still.' },
  { emoji: '🚂', text: 'Chug like a train around the room: ch ch ch.', sound: 'ch' },
];

/** The k-th wiggle in a rotation that starts at `offset` (so the breaks differ day to day). */
export function wiggleAt(k, offset = 0) {
  const n = WIGGLES.length;
  return WIGGLES[(((Math.floor(k) + Math.floor(offset)) % n) + n) % n];
}

/* ---------- how lessons end, and the effective lesson length ---------- */

/** A lesson with no input for this long (lesson minutes) is abandoned, at its last answer. */
export const IDLE_MINUTES = 5;
/** A lesson hidden (or closed) and not back within this long (minutes) is abandoned. */
export const AWAY_MINUTES = 10;
/** A counted lesson that completed less than this share of its plan is "short". */
export const SHORT_FRACTION = 0.8;

/** Does the lesson count for the effective length? An "interrupted" early end does not. */
export const countsForLength = (l) => !!(l && l.ended && !(l.ended === 'early' && l.reason === 'interrupted'));

/** Abandoned, ended early because the child was tired, or under 80% of its planned time. */
export const stoppedShort = (l) => l.ended === 'abandoned' || l.ended === 'early'
  || (l.frac != null && Number(l.frac) < SHORT_FRACTION);

const stepDown = (m) => [...LESSON_LENGTHS].reverse().find((x) => x < m) ?? LESSON_LENGTHS[0];
const stepUp = (m, ceiling) => Math.min(ceiling, LESSON_LENGTHS.find((x) => x > m) ?? m);

/** The length lessons run at now: the adjustment, never above the parent's choice or below 5. */
export function effectiveLength(chosen, adapt) {
  const c = LESSON_LENGTHS.includes(Number(chosen)) ? Number(chosen) : LESSON_DEFAULT;
  const a = adapt && LESSON_LENGTHS.includes(Number(adapt.minutes)) ? Number(adapt.minutes) : c;
  return Math.max(LESSON_LENGTHS[0], Math.min(c, a));
}

/**
 * The next effective lesson length, worked out after a lesson ends. lessons: sessions (any order);
 * only those that ended, started after adapt.since, and count (not "interrupted") are used.
 * - Step down one length when 2 of the last 3 counted lessons stopped short (abandoned, ended early
 *   as tired, or under 80% of the planned time). Never below 5 minutes.
 * - Step up one length when the last 3 lessons at the current length, on 3 different days (the
 *   latest lesson of each day), were all completed. Never above the parent's choice.
 * After a change only lessons after it count (since = now).
 * Returns { minutes, changed, why, adapt } where adapt is the value to store (unchanged if no change).
 */
export function adaptLength({ chosen, adapt = null, lessons = [], now = 0 }) {
  const current = effectiveLength(chosen, adapt);
  const c = effectiveLength(chosen, null);
  const since = adapt ? Number(adapt.since) || 0 : 0;
  const counted = (lessons || []).filter((l) => countsForLength(l) && Number(l.start) > since)
    .sort((x, y) => Number(x.start) - Number(y.start));
  const last3 = counted.slice(-3);
  if (current > LESSON_LENGTHS[0] && last3.filter(stoppedShort).length >= 2) {
    const minutes = stepDown(current);
    return { minutes, changed: true, why: 'stopped-early', adapt: { minutes, at: now, since: now, why: 'stopped-early' } };
  }
  if (current < c) {
    const byDay = new Map();
    for (const l of counted.filter((x) => Number(x.minutes) === current)) byDay.set(l.d, l); // the latest of each day
    const days = [...byDay.values()].slice(-3);
    if (days.length === 3 && days.every((l) => l.ended === 'completed' && !stoppedShort(l))) {
      const minutes = stepUp(current, c);
      const next = { minutes, at: now, since: now };
      if (minutes < c) next.why = 'stopped-early'; // still below the parent's choice
      return { minutes, changed: true, why: 'went-well', adapt: next };
    }
  }
  return { minutes: current, changed: false, why: adapt && adapt.why ? adapt.why : null, adapt };
}

/** Abandonment over the last `days` days: { lessons (counted), abandoned (incl. tired), rate | null }. */
export function abandonment(sessions, today, days = 14) {
  const from = new Date(Date.parse(`${today}T12:00:00Z`) - (days - 1) * 864e5).toISOString().slice(0, 10);
  const list = (sessions || []).filter((l) => l && typeof l.d === 'string' && l.d >= from && l.d <= today && countsForLength(l));
  const abandoned = list.filter((l) => l.ended === 'abandoned' || l.ended === 'early').length;
  return { lessons: list.length, abandoned, rate: list.length ? abandoned / list.length : null };
}
