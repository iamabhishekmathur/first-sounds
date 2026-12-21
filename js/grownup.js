// Help for the grown-up who holds the remote: the "For grown-ups" card before a lesson, the quiet
// hint line on round screens, and the celebration at the end of a lesson. The rules are pure; the
// device-level state (how many cards this device has shown, "don't show again", the hint switch,
// the celebration turn) is kept in localStorage, never in the synced document.

import { readBucket } from './rollup.js';

/** The card shows for the first this many lessons on a device... */
export const CARD_LESSONS = 5;
/** ...or until "helped" has been used this many times (any device: it is counted from the rounds). */
export const CARD_HELPED = 3;

/** Should the "For grown-ups" card show before this lesson? */
export function showCard({ shown = 0, off = false, hints = true, helped = 0 }) {
  return !!hints && !off && Number(shown) < CARD_LESSONS && Number(helped) < CARD_HELPED;
}

/**
 * How many answers were marked "helped": raw rounds of every stage, readiness results, and the
 * daily and monthly aggregates (js/rollup.js; `days` holds the same rounds as `months`, so it is not
 * counted again).
 */
export function helpedCount({ progress = null, readiness = null, rollup = null } = {}) {
  let n = 0;
  for (const st of ['s1', 's2', 's3']) {
    for (const hist of Object.values((progress && progress[st]) || {})) {
      if (Array.isArray(hist)) n += hist.filter((r) => r && r.helped).length;
    }
  }
  n += (readiness || []).filter((r) => r && r.helped).length;
  for (const key of ['agg', 'months']) {
    for (const period of Object.values((rollup && rollup[key]) || {})) {
      for (const st of ['s1', 's2', 's3']) {
        for (const b of Object.values((period && period[st]) || {})) {
          try { n += readBucket(b).helped; } catch { /* a malformed bucket counts as none */ }
        }
      }
    }
  }
  return n;
}

/** The child's name for the grown-up texts. There is no name setting: "your child". */
export function childName(settings) {
  const n = settings && typeof settings.childName === 'string' ? settings.childName.trim() : '';
  return n || 'your child';
}

/** The three lines of the card (TV: the remote; touch: the screen). */
export function cardLines({ tv, name = 'your child' }) {
  const Name = name.charAt(0).toUpperCase() + name.slice(1);
  return tv
    ? [
      `Let ${name} answer out loud, then press OK on the right picture.`,
      'If they needed help, HOLD OK for 1 second instead of tapping. A small hand appears.',
      'To finish early, press Up to Stop and choose Tired or Interrupted.',
    ]
    : [
      `Let ${name} answer out loud, then ${name === 'your child' ? 'they tap' : `${Name} taps`} the right picture (or you do).`,
      'If they needed help, PRESS AND HOLD the picture for 1 second instead of tapping. A small hand appears.',
      'To finish early, press and hold Stop (top right) and choose Tired or Interrupted.',
    ];
}

/** The grown-up line during a listen-first pause (after rounds of quick guesses). */
export function listenFirstLine(name = 'your child') {
  return `Looks like guessing: have ${name} say the sound out loud first.`;
}

/** The quiet line on round screens. */
export const hintLine = (tv) => (tv ? 'Helped? Hold OK on the answer' : 'Helped? Press and hold the answer.');

/* ---------- celebrations at "all done" ---------- */

/**
 * Calm "all done" variants, taken in turn (one per lesson on a device). `sound`: a recording of the
 * parent's that plays with it (when recorded); `anim`: a gentle CSS animation (none under reduced
 * motion).
 */
export const CELEBRATIONS = [
  { id: 'flower', emoji: '🌻', anim: 'grow', text: 'All done for today. A cuddle and a chat about the pictures is a lovely way to finish.' },
  { id: 'rainbow', emoji: '🌈', anim: 'rise', text: 'All done! Can you remember one picture you saw today?' },
  { id: 'bee', emoji: '🐝', anim: 'buzz', sound: 'z', text: 'All done! Buzz like a happy bee together: zzz.' },
  { id: 'star', emoji: '⭐', anim: 'twinkle', text: 'All done! Twinkle your fingers like little stars.' },
  { id: 'cow', emoji: '🐮', anim: 'sway', sound: 'm', text: 'All done! Hum like a happy cow together: mmm.' },
  { id: 'balloon', emoji: '🎈', anim: 'float', text: 'All done! Float your arms up slowly like a balloon.' },
];

/** The k-th celebration in the rotation (consecutive lessons always differ). */
export function celebrationAt(k) {
  const n = CELEBRATIONS.length;
  return CELEBRATIONS[((Math.floor(Number(k) || 0) % n) + n) % n];
}

/* ---------- device-level state (localStorage) ---------- */

const KEY = 'first-sounds-grownup';

/** { shown, off, hints, turn } for this device; defaults when storage is blocked or empty. */
export function loadPrefs(storage = globalThis.localStorage) {
  const d = { shown: 0, off: false, hints: true, turn: null };
  try {
    const raw = storage && storage.getItem(KEY);
    if (!raw) return d;
    const v = JSON.parse(raw);
    return {
      shown: Math.max(0, Math.floor(Number(v.shown) || 0)),
      off: v.off === true,
      hints: v.hints !== false,
      turn: Number.isFinite(Number(v.turn)) && v.turn !== null ? Math.floor(Number(v.turn)) : null,
    };
  } catch { return d; }
}

export function savePrefs(patch, storage = globalThis.localStorage) {
  const next = { ...loadPrefs(storage), ...patch };
  try { storage && storage.setItem(KEY, JSON.stringify(next)); } catch { /* storage blocked: this lesson only */ }
  return next;
}
