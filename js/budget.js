// A hard daily safety net on server operations, per device, so the family stays on the Vercel Blob
// free plan (2,000 puts and lists a month) whatever happens. Counted in localStorage per calendar
// day (the device's local date); a new day starts from zero.
//   puts:   state pushes (PUT /api/state), at most 12 a day. Above it, changes stay on the device and
//           go out with the first push of the next day.
//   gets:   state fetches (GET /api/state, which lists), at most 10 a day. Above it, the last fetched
//           doc is used until tomorrow.
//   recs:   recording uploads, at most 60 a day (counted apart). Above it, a recording stays queued
//           on the device ("saved on this device; will upload tomorrow").
//   manual: the parent's "Sync now" button may go past the caps at most 3 times a day.

export const CAPS = { puts: 12, gets: 10, recs: 60, manual: 3 };
export const BUDGET_KEY = 'first-sounds-budget';

const fresh = (day) => ({ day, puts: 0, gets: 0, recs: 0, manual: 0 });

/** The counters for `today` (a stored record from another day starts again from zero). */
export function budgetFor(stored, today) {
  if (!stored || typeof stored !== 'object' || stored.day !== today) return fresh(today);
  const n = (x) => Math.max(0, Math.round(Number(x)) || 0);
  return { day: today, puts: n(stored.puts), gets: n(stored.gets), recs: n(stored.recs), manual: n(stored.manual) };
}

export const allows = (b, kind, caps = CAPS) => b[kind] < caps[kind];

/** ms until the next local midnight from `ms` (when the counters start again). */
export function msToMidnight(ms) {
  const d = new Date(ms);
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
  return Math.max(1000, next.getTime() - ms);
}

function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * now(): ms (a fake clock in tests). storage: { getItem, setItem } (localStorage; storage that
 * throws, as in private browsing, just keeps the counts in memory).
 */
export function createBudget({ now = () => Date.now(), storage = globalThis.localStorage, caps = CAPS, key = BUDGET_KEY } = {}) {
  let mem = null;
  const read = () => {
    const today = localDay(now());
    let stored = mem;
    try { const raw = storage && storage.getItem(key); if (raw) stored = JSON.parse(raw); } catch { /* memory only */ }
    return budgetFor(stored, today);
  };
  const write = (b) => {
    mem = b;
    try { storage && storage.setItem(key, JSON.stringify(b)); } catch { /* memory only */ }
  };
  return {
    caps,
    get state() { return read(); },
    allows(kind) { return allows(read(), kind, caps); },
    /** Counts one operation of `kind`. */
    spend(kind) { const b = read(); b[kind] += 1; write(b); return b; },
    msToTomorrow() { return msToMidnight(now()); },
  };
}
