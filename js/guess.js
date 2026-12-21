// Listening, not guessing. Pure rules (no DOM, no clock: times come in as numbers in active-clock ms).
//
// A three-year-old holding the remote found that tapping quickly until something happens wins: after
// two wrong taps the right answer used to glow. Now nothing ever reveals the answer, and listening is
// the easiest way to win:
//   - choices are inert while the target sound plays (the first play and every replay);
//   - after a wrong tap the target plays again, the choices reshuffle, and there is a short cool-down
//     (COOL_DOWN_MS, longer with each wrong tap in the round) during which taps are ignored and are
//     not recorded as wrong;
//   - only a right first try gets the big happy response; a right answer after a wrong tap gets a
//     quiet check, and the item comes back later in the lesson (once);
//   - a wrong tap within QUICK_GUESS_MS of the choices becoming active is a "quick guess". After
//     LISTEN_FIRST_STREAK rounds in a row with one, a calm listen-first pause plays the sound twice
//     before the choices come back (at most once every LISTEN_FIRST_SPACING rounds).

/** Cool-down after the 1st, 2nd and 3rd-or-later wrong tap of a round (ms). Tune here. */
export const COOL_DOWN_MS = [1500, 2500, 3500];
/** A wrong tap this soon after the choices became active is a quick guess (ms). */
export const QUICK_GUESS_MS = 1500;
/** Rounds in a row with at least one quick guess before the listen-first pause. */
export const LISTEN_FIRST_STREAK = 3;
/** At most one listen-first pause in this many rounds. */
export const LISTEN_FIRST_SPACING = 5;
/** How many times the listen-first pause plays the target sound. */
export const LISTEN_FIRST_PLAYS = 2;
/** A pause between the listen-first plays (ms). */
export const LISTEN_FIRST_GAP_MS = 700;
/** An item answered right after a wrong tap comes back after at least this many other rounds. */
export const REQUEUE_AFTER = 3;
/**
 * Estimating guesses in rounds from before they were recorded: a wrong tap, with taps that came on
 * average less than this far apart (rt / (wrong taps + 1)). The old screens played the sound again
 * after each wrong tap and made the child find the glowing answer, so taps were spaced a little
 * more than the first one came; 2 s per tap stands for a first wrong tap within about 1.5 s.
 */
export const ESTIMATE_TAP_MS = 2000;
/** If a sound never reports its end (blocked audio), the choices wake up after its length plus this. */
export const PLAY_SLACK_MS = 1200;
/** ...and never later than this after it started. */
export const PLAY_MAX_MS = 6000;

/** The cool-down after the n-th wrong tap of a round (n from 1). */
export function coolDownMs(n, schedule = COOL_DOWN_MS) {
  if (!(n >= 1)) return 0;
  return schedule[Math.min(n, schedule.length) - 1];
}

/**
 * Is a tap a quick guess? wrong: the tap was a wrong choice; at: when it was pressed; activeAt: when
 * the choices last became active (after the sound or a cool-down). Right answers are never guesses.
 */
export function isQuickGuess({ wrong, at, activeAt, within = QUICK_GUESS_MS }) {
  if (!wrong || !Number.isFinite(at) || !Number.isFinite(activeAt)) return false;
  return at - activeAt < within;
}

/** How long to wait for a sound before the choices wake up anyway (blocked or silent audio). */
export function playWaitMs(durationMs) {
  const d = Number(durationMs) > 0 ? Number(durationMs) : 1500;
  return Math.min(PLAY_MAX_MS, d + PLAY_SLACK_MS);
}

/* ---------- the listen-first pause (per lesson) ---------- */

/** A lesson's guessing state: { streak, lastPause (round count when the last pause came, or null) }. */
export function guessState() {
  return { streak: 0, lastPause: null };
}

/**
 * After a round: state with the streak updated. guessed: the round had at least one quick guess.
 * Rounds without choices (practised reading rounds) leave it as it was.
 */
export function noteGuessRound(state, guessed) {
  const s = state || guessState();
  return { ...s, streak: guessed ? s.streak + 1 : 0 };
}

/**
 * Is the listen-first pause due before the next round? done: rounds played in the lesson so far.
 * After LISTEN_FIRST_STREAK guessing rounds in a row, and not within LISTEN_FIRST_SPACING rounds of
 * the last pause.
 */
export function listenFirstDue(state, done, { streak = LISTEN_FIRST_STREAK, spacing = LISTEN_FIRST_SPACING } = {}) {
  const s = state || guessState();
  if (s.streak < streak) return false;
  return s.lastPause == null || done - s.lastPause >= spacing;
}

/** The state once the pause has been shown (before round number done + 1): the streak starts again. */
export function notePause(state, done) {
  return { ...(state || guessState()), streak: 0, lastPause: done };
}

/* ---------- items that come back later in the lesson ---------- */

const keyOf = (stage, id) => `${stage}:${id}`;

/**
 * A lesson's queue: { items: [{ stage, id, due }], seen: [keys queued once already] }. An item
 * answered right after a wrong tap in round number `done` (1-based: the rounds played including it)
 * is queued to come back once at least REQUEUE_AFTER other rounds have been played; once per item
 * per lesson. Returns the new queue (unchanged when the item was already queued in this lesson).
 */
export function requeue(queue, { stage, id, done, after = REQUEUE_AFTER }) {
  const q = queue || { items: [], seen: [] };
  const key = keyOf(stage, id);
  if (q.seen.includes(key)) return q;
  return { items: [...q.items, { stage, id, due: done + after }], seen: [...q.seen, key] };
}

/**
 * The first queued item that is due (done: rounds played so far) and allowed in this block
 * (stages: the stages the block may play now), or null.
 */
export function dueItem(queue, done, stages) {
  const q = queue || { items: [] };
  return q.items.find((x) => done >= x.due && stages.includes(x.stage)) || null;
}

/** The queue without one item (played, or no longer playable). */
export function dropItem(queue, item) {
  const q = queue || { items: [], seen: [] };
  return { ...q, items: q.items.filter((x) => !(x.stage === item.stage && x.id === item.id)) };
}

/* ---------- reshuffling ---------- */

/**
 * A new order for n choices after a wrong tap: a uniformly random permutation of 0..n-1 (it may
 * leave a choice where it was, so the spot that was just tapped is never a sure thing).
 */
export function shuffleOrder(n, rng = Math.random) {
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ---------- figures for the Tracker ---------- */

/**
 * Did a round have a quick guess? New rounds (with `nc`, the number of choices) say so in
 * `guesses`. Older rounds are estimated from their wrong taps and answer time: a wrong tap, and taps
 * that came on average less than ESTIMATE_TAP_MS apart (rt / (wrong taps + 1)). Returns
 * { guessed: bool, known: bool, est: bool }; known is false without enough information (no answer
 * time, or a practised reading round).
 */
export function roundGuessed(r) {
  if (!r || typeof r !== 'object' || r.p) return { guessed: false, known: false, est: false };
  if (r.nc != null) return { guessed: Number(r.guesses) > 0, known: true, est: false };
  const wrong = Array.isArray(r.wrong) ? r.wrong.length : 0;
  // No wrong taps: right first time is never a guess. A wrong first try without recorded taps is
  // from before wrong taps were recorded: unknown.
  if (!wrong) return { guessed: false, known: !!r.c, est: true };
  if (typeof r.rt !== 'number') return { guessed: false, known: false, est: true };
  return { guessed: r.rt / (wrong + 1) < ESTIMATE_TAP_MS, known: true, est: true };
}
