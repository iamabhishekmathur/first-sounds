// Optional sync with the family's server storage (see api/ and README). IndexedDB stays the local
// cache: the app never waits for the network, and every change is saved locally first. Once a
// device has the family code, each sync cycle pulls the server doc, merges it into local state
// (js/syncdoc.js rules), downloads newer recordings, uploads newer local ones and pushes the merged
// state back. Failures are retried with a backoff; the status is shown in the parent area only.
//
// Write budget. The Blob store allows 2,000 puts and lists a month, so progress, sessions and
// settings are not pushed per round. They are pushed (one PUT /api/state each, with only what the
// server has not seen: see deltaDoc in js/syncdoc.js):
//   - at the end of each lesson block and at the end of the lesson (js/game.js calls flush());
//   - when the page is hidden or unloaded (a keepalive request);
//   - when the parent area opens, and when the parent leaves it (settings changed there);
//   - otherwise at most once every 5 minutes, as a safety net (not while a lesson is being played:
//     its blocks push at least every 5 minutes or so).
// Recordings, resets and imports still sync at once. The state is fetched (a GET lists) on start,
// on return to the foreground, when the browser comes back online and when the parent area opens
// (at most once a minute); pushes reuse the last fetched doc, so a lesson lists nothing.
//
// On top of that, a hard daily cap per device (js/budget.js): 12 state pushes, 10 state fetches and
// 60 recording uploads a day; over a cap, changes wait on the device for the next day. The parent's
// "Sync now" may go past the caps 3 times a day.
//
// Test hooks: ?syncRetry=<ms> (first retry delay), ?syncEvery=<ms> (safety-net interval; the old
// ?syncDebounce is read the same way).

import { mergeDocs, coreOf, canon, normaliseCode, cleanSettings, deltaDoc, emptyDoc, cleanAdapt } from './syncdoc.js';
import { createBudget, CAPS } from './budget.js';

export const SYNC_KEY = 'sync'; // IndexedDB kv key for { code }; never included in backups

export const STATUS_TEXT = {
  off: 'Not syncing',
  syncing: 'Syncing…',
  synced: 'Synced',
  offline: 'Offline: changes are kept on this device and will sync later',
  'wrong-code': 'The family code was not accepted',
  error: 'The server could not be reached: will try again',
  capped: 'Daily server limit reached: changes are kept on this device and sync tomorrow',
};

class ApiError extends Error {
  constructor(status, network = false) { super(network ? 'network' : `http ${status}`); this.status = status; this.network = network; }
}

/** The app's local state as a sync doc. */
export function docFromApp(app) {
  const recordings = {};
  for (const [id, r] of app.recordings) {
    recordings[id] = { updatedAt: r.updatedAt || 0, mime: r.mime, durationMs: r.durationMs, trimmed: !!r.trimmed };
  }
  return {
    settings: {
      speakWords: app.settings.speakWords, lessonMinutes: app.settings.lessonMinutes,
      quickSounds: app.settings.quickSounds, quickReading: app.settings.quickReading,
    },
    settingsAt: app.meta.settingsAt || 0,
    progress: { s1: app.progress.s1 || {}, s2: app.progress.s2 || {}, s3: app.progress.s3 || {} },
    resetAt: app.meta.resetAt || 0,
    readiness: app.readiness,
    sessions: app.sessions || [],
    blendOverride: app.blendOverride || null,
    lessonAdapt: app.lessonAdapt || null,
    ...rollupOf(app),
    recordings,
  };
}

/** The app's daily aggregates (js/rollup.js), as doc fields. */
export function rollupOf(app) {
  const r = app.rollup || {};
  return {
    agg: r.agg || {}, rolledTo: r.rolledTo || { s1: {}, s2: {}, s3: {} }, lessonDays: r.lessonDays || {}, sessionsTo: Number(r.sessionsTo) || 0,
    months: r.months || {}, days: r.days || {}, foldedTo: typeof r.foldedTo === 'string' ? r.foldedTo : '', tries: r.tries || {},
  };
}

// Opening the parent area fetches the server doc only if the last one is older than this: the Blob
// store's monthly operation allowance counts every listing (see api/_lib/core.js).
const FRESH_MS = 60 * 1000;
/** The safety net: anything not yet pushed is pushed at most this long after it changed. */
export const EVERY_MS = 5 * 60 * 1000;
/** A keepalive request body must stay under 64 KB; a bigger push uses a normal request. */
const KEEPALIVE_MAX = 60 * 1024;

export function createSync(app, { base = 'api/', retryMs = 5000, everyMs = EVERY_MS, freshMs = FRESH_MS, budget = createBudget() } = {}) {
  let code = null;
  let known = null; // the last server doc and when it was fetched: { doc, at }
  let full = true; // the next cycle fetches the server doc whatever its age
  let status = 'off';
  let lastSynced = 0;
  let running = null;
  let again = false;
  let timer = null;
  let retryTimer = null;
  let retryDelay = retryMs;
  let changes = 0; // local changes so far (progress, sessions, settings...); pushed once `pushed` catches up
  let pushed = 0;
  let lessonOn = false;
  let safety = null;
  const listeners = new Set();
  const stats = { puts: 0, gets: 0, keepalive: 0 };
  const dirty = () => changes > pushed;
  const queued = new Set(); // recordings waiting for tomorrow (over the daily upload cap)
  let capped = false; // something waits for tomorrow's allowance
  let tomorrow = null;
  let manualNext = false; // the parent pressed "Sync now": this cycle may go past the caps
  const log = (type, extra = {}) => { (globalThis.__fsLog || []).push({ type, ...extra }); };

  function setStatus(s) {
    if (status === s) return;
    status = s;
    log('sync-status', { status: s });
    for (const fn of listeners) { try { fn(s); } catch { /* ignore */ } }
  }

  // A request that hangs (a stalled mobile connection) is abandoned, so the cycle ends, a retry is
  // scheduled and later triggers (foreground, online) are not stuck behind it.
  async function api(method, path, { body, headers = {}, raw = false, withCode = code, timeoutMs = 30000, keepalive = false } = {}) {
    const ctl = typeof AbortController !== 'undefined' && !keepalive ? new AbortController() : null;
    const timer = ctl && setTimeout(() => ctl.abort(), timeoutMs);
    try {
      let res;
      try {
        res = await fetch(`${base}${path}`, { method, body, headers: { 'x-family-code': withCode, ...headers }, cache: 'no-store', signal: ctl?.signal, keepalive });
      } catch {
        throw new ApiError(0, true);
      }
      if (!res.ok) throw new ApiError(res.status);
      return raw ? res : await res.json();
    } catch (e) {
      throw e instanceof ApiError ? e : new ApiError(0, true);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Merge a server doc into the app's state and the local cache. Synchronous up to the writes. */
  async function applyDoc(server) {
    const local = docFromApp(app);
    const merged = mergeDocs(local, server);
    const writes = [];
    if (canon(merged.progress) !== canon(local.progress)) {
      app.progress = merged.progress;
      writes.push(app.store.setKV('progress', app.progress));
    }
    if (canon(merged.readiness) !== canon(local.readiness)) {
      app.readiness = merged.readiness;
      writes.push(app.store.setKV('readiness', app.readiness));
    }
    if (canon(merged.sessions) !== canon(local.sessions)) {
      app.sessions = merged.sessions;
      writes.push(app.store.setKV('sessions', app.sessions));
    }
    if (canon(merged.blendOverride) !== canon(local.blendOverride)) {
      app.blendOverride = merged.blendOverride;
      writes.push(app.store.setKV('blend', app.blendOverride));
    }
    if (canon(cleanAdapt(merged.lessonAdapt)) !== canon(cleanAdapt(local.lessonAdapt))) {
      app.lessonAdapt = merged.lessonAdapt;
      writes.push(app.store.setKV('adapt', app.lessonAdapt));
    }
    const roll = {
      agg: merged.agg, rolledTo: merged.rolledTo, lessonDays: merged.lessonDays, sessionsTo: merged.sessionsTo,
      months: merged.months, days: merged.days, foldedTo: merged.foldedTo, tries: merged.tries,
    };
    if (canon(roll) !== canon(rollupOf(app))) {
      app.rollup = roll;
      writes.push(app.store.setKV('rollup', app.rollup));
    }
    if (merged.settings && (canon(merged.settings) !== canon(local.settings) || merged.settingsAt !== local.settingsAt)) {
      app.settings = { ...app.settings, ...cleanSettings(merged.settings, merged.settingsAt) };
      app.meta.settingsAt = merged.settingsAt;
      writes.push(app.store.setKV('settings', app.settings));
    }
    if (merged.resetAt !== local.resetAt || merged.settingsAt !== local.settingsAt) {
      app.meta.resetAt = merged.resetAt;
      app.meta.settingsAt = merged.settingsAt;
      writes.push(app.store.setKV('meta', app.meta));
    }
    await Promise.all(writes.map((p) => p.catch((e) => { app.saveError = e.message || String(e); })));
    return writes.length > 0;
  }

  async function download(id, meta) {
    const v = meta.version ? `&v=${encodeURIComponent(meta.version)}` : '';
    const res = await api('GET', `recording?id=${encodeURIComponent(id)}${v}`, { raw: true });
    const data = await res.arrayBuffer();
    const rec = {
      id, data,
      mime: (res.headers.get('content-type') || meta.mime || 'audio/wav').split(';')[0],
      durationMs: Number(res.headers.get('x-duration-ms')) || meta.durationMs || 0,
      trimmed: res.headers.get('x-trimmed') === '1',
      updatedAt: Number(res.headers.get('x-updated-at')) || meta.updatedAt,
    };
    const cur = app.recordings.get(id);
    if (cur && (cur.updatedAt || 0) >= rec.updatedAt) return false; // re-recorded here meanwhile
    try { await app.store.putRecording(rec); } catch (e) { app.saveError = e.message || String(e); }
    app.recordings.set(id, rec);
    app.onRecordingReplaced?.(id);
    log('sync-download', { id });
    return true;
  }

  async function upload(rec) {
    const out = await api('PUT', `recording?id=${encodeURIComponent(rec.id)}`, {
      body: rec.data,
      headers: { 'content-type': rec.mime || 'audio/wav', 'x-updated-at': String(rec.updatedAt || Date.now()), 'x-duration-ms': String(Math.round(rec.durationMs || 0)), 'x-trimmed': rec.trimmed ? '1' : '0' },
    });
    log('sync-upload', { id: rec.id, stored: out.stored });
    return out.recording;
  }

  async function cycle(manual = false) {
    setStatus('syncing');
    const allowed = (kind) => manual || budget.allows(kind);
    let held = false; // something had to wait for tomorrow's allowance
    // A push reuses the last fetched doc (of any age: the server merges every push into the rest).
    let fetchNow = full || !known;
    full = false;
    if (fetchNow && !allowed('gets')) {
      // Over today's fetches: the last fetched doc until tomorrow (or nothing to compare against).
      if (!known) { capped = true; return false; }
      fetchNow = false;
    }
    let server;
    let changed = false;
    if (fetchNow) {
      stats.gets += 1;
      budget.spend('gets');
      server = await api('GET', 'state');
      known = { doc: server, at: Date.now() };
      changed = await applyDoc(server);
      // Fold old detail into the daily aggregates, from what the server already has.
      if (app.rollUp?.(server)) changed = true;
    } else {
      server = known.doc;
    }
    const remote = { ...(server.recordings || {}) };
    const ids = [...new Set([...app.recordings.keys(), ...Object.keys(remote)])];
    // Every recording that is newer here than on the server is the upload queue. One that fails
    // does not hold up the others; the cycle then fails as a whole, so it is retried with the rest.
    let failed = null;
    for (const id of ids) {
      const l = app.recordings.get(id);
      const s = remote[id];
      try {
        if (s && (!l || s.updatedAt > (l.updatedAt || 0))) {
          if (await download(id, s)) changed = true;
        } else if (l && l.data && (!s || (l.updatedAt || 0) > s.updatedAt)) {
          if (!allowed('recs')) { queued.add(id); held = true; continue; }
          budget.spend('recs');
          const meta = await upload(l);
          queued.delete(id);
          if (meta) remote[id] = meta;
        } else queued.delete(id);
      } catch (e) {
        if (e.status === 401) throw e;
        failed = failed || e;
        log('sync-item-error', { id, status: e.status || 0 });
      }
    }
    const seq = changes;
    const want = deltaDoc(coreOf(docFromApp(app)), coreOf(server));
    if (want && !allowed('puts')) {
      held = true;
      log('sync-capped', { kind: 'puts' });
    } else if (want) {
      stats.puts += 1;
      budget.spend('puts');
      const stored = await api('PUT', 'state', { body: JSON.stringify(want), headers: { 'content-type': 'application/json' } });
      if (await applyDoc(stored)) changed = true;
      // The server now has at least what was sent, merged with what it had.
      known = { doc: { ...mergeDocs(server, stored), recordings: remote }, at: known ? known.at : Date.now() };
      log('sync-push', { size: JSON.stringify(want).length });
      pushed = Math.max(pushed, seq);
    } else {
      if (known) known = { ...known, doc: { ...known.doc, recordings: remote } };
      pushed = Math.max(pushed, seq);
    }
    capped = held;
    if (!dirty()) { clearTimeout(safety); safety = null; }
    if (failed) throw failed;
    return changed;
  }

  /** Over a cap: try again just after midnight, when the day's allowance starts again. */
  function waitForTomorrow() {
    if (tomorrow) return;
    tomorrow = setTimeout(() => { tomorrow = null; run(); }, budget.msToTomorrow() + 60 * 1000);
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = null; run(); }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 5 * 60 * 1000);
  }

  /**
   * Runs one sync cycle (or queues another one if a cycle is already running). fetch: false lets a
   * progress push reuse a recently fetched server doc; everything else fetches it.
   */
  function run(fetch = true) {
    if (fetch !== false) full = true;
    if (!code) return Promise.resolve(status);
    clearTimeout(timer);
    timer = null;
    if (running) { again = true; return running; }
    running = (async () => {
      try {
        do {
          again = false;
          const manual = manualNext;
          manualNext = false;
          const changed = await cycle(manual);
          lastSynced = Date.now();
          retryDelay = retryMs;
          clearTimeout(retryTimer);
          setStatus(capped ? 'capped' : 'synced');
          if (capped) waitForTomorrow();
          if (changed) app.onSynced?.();
        } while (again && code);
      } catch (e) {
        full = true; // after a failure, start from the server's doc again
        if (e.status === 401) { setStatus('wrong-code'); }
        else {
          setStatus(e.network || (typeof navigator !== 'undefined' && navigator.onLine === false) ? 'offline' : 'error');
          scheduleRetry();
        }
        log('sync-error', { status: e.status || 0 });
      } finally {
        running = null;
      }
      return status;
    })();
    return running;
  }

  /** The safety net: a push at most everyMs after an unpushed change (never during a lesson). */
  function armSafety() {
    if (safety || lessonOn || !dirty() || !code) return;
    safety = setTimeout(() => { safety = null; if (dirty() && !lessonOn) run(false); }, everyMs);
  }

  /**
   * The page is going away (hidden, or unloading): push what is new with a keepalive request, which
   * the browser finishes even after the page is gone. No GET: only what the last known server doc
   * lacks is sent, so the body stays small.
   */
  function pushAway() {
    if (!code || !dirty() || !budget.allows('puts')) return;
    const want = deltaDoc(coreOf(docFromApp(app)), known ? coreOf(known.doc) : null);
    const seq = changes;
    if (!want) { pushed = Math.max(pushed, seq); return; }
    const body = JSON.stringify(want);
    stats.puts += 1;
    stats.keepalive += 1;
    budget.spend('puts');
    log('sync-keepalive', { size: body.length });
    api('PUT', 'state', { body, headers: { 'content-type': 'application/json' }, keepalive: body.length < KEEPALIVE_MAX })
      .then((stored) => {
        const doc = mergeDocs(known ? known.doc : emptyDoc(), stored);
        known = { doc: { ...doc, recordings: known ? known.doc.recordings : {} }, at: known ? known.at : 0 };
        pushed = Math.max(pushed, seq);
      })
      .catch(() => { /* still unpushed: the next sync sends it */ });
  }

  const sync = {
    get status() { return status; },
    /** Requests this device has made: { puts, gets, keepalive } (for tests and debugging). */
    get stats() { return { ...stats }; },
    get dirty() { return dirty(); },
    /** Today's counts and caps: { day, puts, gets, recs, manual } and CAPS. */
    get budget() { return budget.state; },
    caps: CAPS,
    /** A recording saved here that waits for tomorrow's upload allowance. */
    isQueued: (id) => queued.has(id),
    get lastSynced() { return lastSynced; },
    get enabled() { return !!code; },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    async load() {
      try {
        const cfg = await app.store.getKV(SYNC_KEY);
        if (cfg && typeof cfg.code === 'string' && cfg.code) code = cfg.code;
      } catch { /* no saved code */ }
      if (code) setStatus('synced');
    },

    /**
     * Checks a code with the server and, if accepted, saves it and syncs.
     * Returns 'ok', 'wrong-code', 'empty' or 'offline' (offline: saved, will sync later).
     */
    async enter(input) {
      const c = normaliseCode(input);
      if (!c) return 'empty';
      try {
        await api('GET', 'state', { withCode: c });
      } catch (e) {
        if (e.status === 401) return 'wrong-code';
        await this.save(c);
        setStatus('offline');
        scheduleRetry();
        return 'offline';
      }
      await this.save(c);
      await run();
      return status === 'synced' ? 'ok' : status;
    },

    async save(c) {
      code = c;
      retryDelay = retryMs;
      try { await app.store.setKV(SYNC_KEY, { code: c }); } catch { /* kept for this session */ }
    },

    async forget() {
      code = null;
      clearTimeout(timer);
      clearTimeout(retryTimer);
      clearTimeout(safety);
      clearTimeout(tomorrow);
      safety = null;
      tomorrow = null;
      try { await app.store.setKV(SYNC_KEY, null); } catch { /* ignore */ }
      setStatus('off');
    },

    /**
     * Something changed locally. Recordings, resets and imports sync at once; progress, sessions,
     * readiness, settings and the blend switch wait for the next push (see the top of this file).
     */
    changed(kind) {
      if (!code) return;
      if (kind === 'recording' || kind === 'reset' || kind === 'import') { run(); return; }
      changes += 1;
      armSafety();
    },

    /** Push what is new now, reusing the last fetched server doc (a lesson block or the lesson ended). */
    flush() {
      if (!code) return Promise.resolve(status);
      return run(false);
    },

    /** The parent area opened: push, and fetch the server doc if the last one is over a minute old. */
    parentOpened() {
      if (!code) return Promise.resolve(status);
      return run(!known || Date.now() - known.at > freshMs);
    },

    /** A lesson is being played (true) or not: the safety net waits for its blocks meanwhile. */
    setLesson(on) {
      lessonOn = !!on;
      if (lessonOn) { clearTimeout(safety); safety = null; } else armSafety();
    },

    /** The page is hidden or unloading. */
    away: () => pushAway(),

    /** The parent's "Sync now": may go past today's caps, at most 3 times a day. */
    now() {
      if (budget.allows('manual')) { budget.spend('manual'); manualNext = true; }
      return run();
    },

    start() {
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') run();
          else pushAway();
        });
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('pagehide', () => pushAway());
        window.addEventListener('online', () => { retryDelay = retryMs; run(); });
        window.addEventListener('pageshow', (e) => { if (e.persisted) run(); });
      }
      return run();
    },
  };
  return sync;
}
