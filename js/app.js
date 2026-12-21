// Boot, shared state and navigation.
// Test hooks (URL parameters): ?data=<path to sounds json> ?reading=<path to reading json> ?today=YYYY-MM-DD ?seed=<int> ?db=<IndexedDB name>
// ?syncRetry=<ms> ?syncEvery=<ms> (alias ?syncDebounce; see js/sync.js)
// ?minuteMs=<ms> (how long a lesson "minute" lasts), ?breakMs=<ms> (wiggle break), ?blockRounds=<n>
// (each lesson block is n rounds instead of 5 minutes): see js/lesson.js

import { loadData } from './data.js';
import { loadReading } from './reading.js';
import { openStorage } from './storage.js';
import { createSync } from './sync.js';
import { withIds, cleanSettings, isWordId, LESSON_DEFAULT } from './syncdoc.js';
import { dayKey, mulberry32, configureQuick, quickFromSetting } from './logic.js';
import { createActiveClock } from './timing.js';
import { rollUp } from './rollup.js';
import { rollupOf } from './sync.js';
import { cleanAdapt } from './syncdoc.js';
import * as audio from './audio.js';
import * as game from './game.js';
import * as parent from './parent.js';
import * as tracker from './tracker-view.js';
import * as path from './course-view.js';
import * as tv from './tv.js';

export const DEFAULT_SETTINGS = { speakWords: true, lessonMinutes: LESSON_DEFAULT, quickSounds: 'auto', quickReading: 'auto' };

globalThis.__fsLog = [];
const params = new URLSearchParams(location.search);

const num = (k) => (params.has(k) ? Number(params.get(k)) : null);

/** Screens of the parent area (the rest are the child's). */
const PARENT_SCREENS = new Set(['welcome', 'tvSetup', 'parentMenu', 'studio', 'progress', 'settings', 'tracker', 'path']);

const screens = {
  welcome: parent.welcome,
  tvSetup: parent.tvSetup,
  parentMenu: parent.menu,
  studio: parent.studio,
  progress: parent.progressView,
  settings: parent.settings,
  tracker: tracker.trackerView,
  path: path.pathView,
  home: game.home,
};

const app = {
  params,
  data: null,
  report: null,
  reading: null, // { data, report } from data/reading.json, or { data: null, report } when missing or invalid
  store: null,
  settings: { ...DEFAULT_SETTINGS },
  progress: { s1: {}, s2: {}, s3: {} },
  readiness: [],
  blendOverride: null, // the parent's "ready to blend" switch: { on, at } (see js/syncdoc.js)
  sessions: [], // play sessions, for the parent's Tracker (see js/syncdoc.js)
  meta: { settingsAt: 0, resetAt: 0 }, // sync timestamps: last settings change, last progress reset
  recordings: new Map(),
  sync: null,
  session: null, // the lesson being played (js/game.js)
  suspended: null, // the lesson paused while the parent area is open
  stopDialog: null, // the Stop dialog while it is open: { keep(), end(reason), dismiss() } (js/game.js)
  picRotation: null, // which pictures each sound has shown lately, for variety (js/logic.js noteChoices)
  saveError: null,
  // Answer times and lesson lengths use an active clock: it stops while the page is hidden or the
  // parent area is open. timeSource can be replaced in tests (a fake clock).
  timeSource: () => performance.now(),
  clock: null,
  hiddenSeq: 0, // how many times the page was hidden (a round during which it changes is "interrupted")
  lessonOpts: { minuteMs: num('minuteMs'), breakMs: num('breakMs'), blockRounds: num('blockRounds'), idleMs: num('idleMs'), awayMs: num('awayMs') },
  lessonAdapt: null, // the effective lesson length (js/lesson.js adaptLength), synced
  rollup: null, // daily aggregates of older rounds and lessons (js/rollup.js), synced
  rng: params.has('seed') ? mulberry32(Number(params.get('seed')) || 1) : Math.random,

  today() { return params.get('today') || dayKey(new Date()); },
  recorded() { return new Set(this.recordings.keys()); },

  async save(key) {
    try {
      if (key === 'settings') {
        this.meta.settingsAt = Date.now();
        await this.store.setKV('meta', this.meta);
      }
      const value = { blend: this.blendOverride, adapt: this.lessonAdapt }[key];
      await this.store.setKV(key, key in { blend: 1, adapt: 1 } ? value : this[key]);
      this.saveError = null;
    } catch (e) { this.saveError = e.message || String(e); }
    this.sync?.changed(key);
  },

  /**
   * Folds old rounds and lessons into the daily aggregates (js/rollup.js). shared: the server doc
   * (only what it already has is rolled up); null without sync (this device's own data).
   */
  rollUp(shared) {
    const doc = { progress: this.progress, sessions: this.sessions, ...rollupOf(this) };
    const live = this.lesson();
    const r = rollUp(doc, { shared: shared || doc, now: Date.now() });
    if (!r.rolled && !r.sessions && !r.folded) return false;
    this.progress = { s1: r.doc.progress.s1 || {}, s2: r.doc.progress.s2 || {}, s3: r.doc.progress.s3 || {} };
    this.sessions = live ? [...r.doc.sessions.filter((x) => x.id !== live.record.id), ...this.sessions.filter((x) => x.id === live.record.id)] : r.doc.sessions;
    this.rollup = {
      agg: r.doc.agg, rolledTo: r.doc.rolledTo, lessonDays: r.doc.lessonDays, sessionsTo: r.doc.sessionsTo,
      months: r.doc.months, days: r.doc.days, foldedTo: r.doc.foldedTo, tries: r.doc.tries,
    };
    for (const k of ['progress', 'sessions', 'rollup']) this.store.setKV(k, this[k]).catch((e) => { this.saveError = e.message || String(e); });
    this.sync?.changed('rollup');
    return true;
  },

  /** The lesson in progress (playing, or paused in the parent area). */
  lesson() { return this.suspended || (this.session && this.session.live ? this.session : null); },

  async loadState() {
    const s = this.store;
    const safe = async (fn, fallback) => { try { return (await fn()) ?? fallback; } catch { return fallback; } };
    const meta = await safe(() => s.getKV('meta'), {});
    this.meta = { settingsAt: Number(meta.settingsAt) || 0, resetAt: Number(meta.resetAt) || 0 };
    const settings = await safe(() => s.getKV('settings'), {});
    this.settings = normaliseSettings(settings, this.meta.settingsAt);
    const progress = await safe(() => s.getKV('progress'), {});
    const readiness = await safe(() => s.getKV('readiness'), []);
    // Every round and readiness result gets a stable id (in memory; saved with the next change).
    // Stores from before reading have no s3.
    const ided = withIds({ s1: progress.s1 || {}, s2: progress.s2 || {}, s3: progress.s3 || {} }, readiness);
    this.progress = { s1: ided.progress.s1, s2: ided.progress.s2, s3: ided.progress.s3 };
    this.readiness = ided.readiness;
    const sessions = await safe(() => s.getKV('sessions'), []);
    this.sessions = Array.isArray(sessions) ? sessions.filter((x) => x && typeof x.id === 'string') : [];
    this.lessonAdapt = cleanAdapt(await safe(() => s.getKV('adapt'), null));
    const roll = await safe(() => s.getKV('rollup'), null);
    this.rollup = roll && typeof roll === 'object' ? roll : null;
    const blend = await safe(() => s.getKV('blend'), null);
    this.blendOverride = blend && typeof blend === 'object' && Number.isFinite(Number(blend.at)) ? { on: !!blend.on, at: Number(blend.at) } : null;
    // Sound recordings, and word recordings ("w:<word>") whether or not the word list loaded, so a
    // missing data/reading.json never makes a device forget (or re-download) them.
    const ids = new Set(this.data.sounds.map((x) => x.id));
    // A lesson that was being played when the page closed was abandoned (at its last answer).
    const open = await safe(() => s.getKV('lesson'), null);
    if (open && open.id) {
      const i = this.sessions.findIndex((x) => x.id === open.id && !x.ended);
      if (i >= 0) {
        this.sessions = this.sessions.map((x, k) => (k === i ? { ...x, ended: 'abandoned' } : x));
        await safe(() => s.setKV('sessions', this.sessions), null);
        this.pendingLengthCheck = true;
      }
      await safe(() => s.setKV('lesson', null), null);
    }
    const recs = await safe(() => s.allRecordings(), []);
    this.recordings = new Map(recs.filter((r) => (ids.has(r.id) || isWordId(r.id)) && r.data).map((r) => [r.id, r]));
  },

  go(name, opts) {
    // The TV has no microphone and makes no backups: no recording welcome, no studio.
    if (tv.TV && name === 'welcome') name = 'tvSetup';
    if (tv.TV && name === 'studio') name = 'parentMenu';
    const toParent = PARENT_SCREENS.has(name);
    const wasParent = PARENT_SCREENS.has(this.screen);
    // Going anywhere else closes the Stop dialog (a parent page redrawn by a sync keeps it).
    if (this.stopDialog && !(toParent && name === this.screen)) this.stopDialog.dismiss();
    audio.stop();
    // The gate during a lesson pauses it; the child screen (or Back) then carries on with it.
    if (toParent) game.suspendLesson(this);
    else if (name === 'home' && this.suspended) { this.screen = 'lesson'; game.resumeLesson(this); this.sync?.flush(); return; }
    this.session = null;
    this.screen = name;
    if (toParent && !wasParent) this.sync?.parentOpened(); // the parent area opens: push, and fetch if stale
    if (!toParent && wasParent) this.sync?.flush(); // leaving it: settings changed there are pushed now
    screens[name](this, opts || {});
  },

  onRecordingReplaced(id) { audio.forget(id); },

  /** A sync brought new data. Only screens that are safe to redraw are refreshed. */
  onSynced() {
    if (this.session) return; // never interrupt the child mid-game
    if (['home', 'parentMenu', 'progress', 'tracker', 'path'].includes(this.screen)) this.go(this.screen);
  },
};

/**
 * Settings with defaults and limits (js/syncdoc.js): never changed (settingsAt 0) means the defaults;
 * an older store's roundsPerSession becomes a lesson length.
 */
export function normaliseSettings(s, settingsAt = 0) {
  return { ...DEFAULT_SETTINGS, ...cleanSettings(s, settingsAt) };
}

/** The mastery rules read the quick-answer thresholds from the current settings. */
configureQuick(() => ({
  sounds: quickFromSetting(app.settings.quickSounds, 'sounds'),
  reading: quickFromSetting(app.settings.quickReading, 'reading'),
}));
app.clock = createActiveClock(() => app.timeSource());

/** Hidden time is left out of answer times and lesson lengths; a round that was hidden is "interrupted". */
function installVisibility() {
  let hiddenAt = 0;
  const sync = () => {
    if (document.visibilityState === 'hidden') {
      if (!app.clock.isPaused('hidden')) { app.hiddenSeq += 1; app.clock.pause('hidden'); hiddenAt = Date.now(); }
    } else {
      app.clock.resume('hidden');
      // Away for more than 10 minutes during a lesson: it was abandoned.
      if (hiddenAt) game.checkAbandon(app, { awayMs: Date.now() - hiddenAt });
      hiddenAt = 0;
    }
  };
  document.addEventListener('visibilitychange', sync);
  sync();
  // Any press or key keeps a lesson from counting as idle.
  for (const t of ['pointerdown', 'keydown']) document.addEventListener(t, () => game.noteInput(app), true);
}

function installGuards() {
  // iOS Safari: stop pinch zoom, double-tap zoom and rubber-band scrolling on the child screens.
  document.addEventListener('gesturestart', (e) => e.preventDefault());
  document.addEventListener('dblclick', (e) => e.preventDefault(), { passive: false });
  document.addEventListener('touchmove', (e) => {
    if (document.body.dataset.mode === 'child') e.preventDefault();
  }, { passive: false });
  document.addEventListener('contextmenu', (e) => {
    if (document.body.dataset.mode === 'child') e.preventDefault();
  });
}

async function boot() {
  installGuards();
  installVisibility();
  tv.navListeners.add(() => app.session?.timer?.move()); // D-pad moves during a round
  tv.install(app); // remote keys, Back (window.FirstSoundsTV_onBack) and focus; arrow keys only outside TV mode
  const url = params.get('data') || 'data/sounds.json';
  app.dataUrl = url;
  try {
    const { data, report } = await loadData(url);
    app.data = data;
    app.report = report;
  } catch (e) {
    parent.dataError(app, [e.message]);
    document.body.dataset.ready = 'error';
    return;
  }
  if (!app.report.ok) {
    parent.dataError(app, app.report.errors);
    document.body.dataset.ready = 'error';
    return;
  }
  // The reading words (stage 3) are optional: missing or invalid, the app runs without stage 3.
  app.reading = await loadReading(params.get('reading') || 'data/reading.json', app.data);
  app.store = await openStorage(params.get('db') || 'first-sounds');
  await app.loadState();
  if (app.pendingLengthCheck) { app.pendingLengthCheck = false; game.updateLengthAfterAbandon(app); }
  const every = num('syncEvery') ?? num('syncDebounce');
  app.sync = createSync(app, {
    retryMs: Number(params.get('syncRetry')) || 5000,
    ...(every != null ? { everyMs: every } : {}),
  });
  await app.sync.load();
  if (tv.TV) app.go(app.recordings.size === 0 && !app.sync.enabled ? 'tvSetup' : 'home'); // first run on the TV: the family code
  else app.go(app.recordings.size === 0 ? 'welcome' : 'home');
  document.body.dataset.ready = '1';
  app.sync.start(); // in the background: the app never waits for the network
}

globalThis.__fsApp = app; // for tests and debugging
boot();
