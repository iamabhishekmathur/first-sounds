// Shared setup for the browser tests: static server + Chromium with a fake microphone.
import { createRequire } from 'node:module';
import { startServer } from '../server.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

export const FIXTURE = 'tests/fixtures/sounds.sample.json';
export const READING_FIXTURE = 'tests/fixtures/reading.sample.json';
export const IPAD_LANDSCAPE = { width: 1180, height: 820 };

export const FAMILY_CODE = 'panda-kettle-moon-38';

/** Static server + fake sync API (family code FAMILY_CODE, sound and word ids from the fixtures). */
export async function setup() {
  const { server, port, api } = await startServer(0, { familyCode: FAMILY_CODE, dataFile: FIXTURE, readingFile: READING_FIXTURE });
  const browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=user-gesture-required'],
  });
  return {
    browser,
    api,
    base: `http://127.0.0.1:${port}/`,
    async close() { await browser.close(); server.close(); },
  };
}

/** A fresh, isolated context (own IndexedDB) with an iPad-landscape touch viewport (touch: false for the TV). */
// Tests run with reduced motion by default (looping animations make Playwright wait for stability);
// screenshots pass motion: 'no-preference'.
// The "For grown-ups" card before a lesson is skipped unless a test asks for it (card: true): it
// marks this device as having shown it already (only when nothing is stored yet).
export async function newPage(env, { viewport = IPAD_LANDSCAPE, scale = 1, mic = true, init, isMobile = false, motion = 'reduce', touch = true, card = false } = {}) {
  const context = await env.browser.newContext({
    viewport, deviceScaleFactor: scale, hasTouch: touch, isMobile, reducedMotion: motion,
    permissions: mic ? ['microphone'] : [],
    acceptDownloads: true,
  });
  if (!card) {
    await context.addInitScript(() => {
      try { if (!localStorage.getItem('first-sounds-grownup')) localStorage.setItem('first-sounds-grownup', JSON.stringify({ shown: 99, turn: 0 })); } catch { /* no storage */ }
    });
  }
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  return { context, page, errors };
}

export function url(env, params = {}) {
  const q = new URLSearchParams({ data: FIXTURE, reading: READING_FIXTURE, ...params });
  return `${env.base}index.html?${q}`;
}

export async function open(page, href) {
  await page.goto(href);
  await page.waitForFunction(() => document.body.dataset.ready);
}

/**
 * Seed IndexedDB through the app's own storage module, then reload. Settings are seeded as set by
 * the parent (settingsAt now) unless settingsAt is given (0: never changed). Recording ids may be
 * word ids ("w:mat"); words get a longer recording (durationMs: words).
 */
export async function seed(page, { recordings = [], progress, readiness, settings, settingsAt, blend, sessions, wordMs = 1800 } = {}) {
  await page.evaluate(async ({ recordings, progress, readiness, settings, settingsAt, blend, sessions, wordMs }) => {
    const { encodeWav } = await import('./js/audio.js');
    const app = globalThis.__fsApp;
    for (const id of recordings) {
      const rate = 24000;
      const ms = id.startsWith('w:') ? wordMs : 400;
      const s = new Float32Array(Math.round((rate * ms) / 1000));
      for (let i = 0; i < s.length; i++) s[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / rate);
      await app.store.putRecording({ id, data: encodeWav(s, rate), mime: 'audio/wav', durationMs: ms, trimmed: true, updatedAt: Date.now() });
    }
    if (progress) await app.store.setKV('progress', progress);
    if (readiness) await app.store.setKV('readiness', readiness);
    if (sessions) await app.store.setKV('sessions', sessions);
    if (blend) await app.store.setKV('blend', blend);
    if (settings) {
      await app.store.setKV('settings', settings);
      const meta = (await app.store.getKV('meta')) || {};
      await app.store.setKV('meta', { resetAt: 0, ...meta, settingsAt: settingsAt ?? Date.now() });
    }
  }, { recordings, progress, readiness, settings, settingsAt, blend, sessions, wordMs });
}

export async function storedState(page) {
  return page.evaluate(async () => {
    const app = globalThis.__fsApp;
    const recs = await app.store.allRecordings();
    return {
      progress: await app.store.getKV('progress'),
      readiness: await app.store.getKV('readiness'),
      settings: await app.store.getKV('settings'),
      recordings: recs.map((r) => ({ id: r.id, mime: r.mime, bytes: r.data.byteLength, trimmed: r.trimmed, durationMs: r.durationMs })),
    };
  });
}

export const log = (page) => page.evaluate(() => globalThis.__fsLog);

/** Press and hold the parent gate. */
export async function holdGate(page, ms = 2200) {
  const gate = await page.waitForSelector('[data-testid="gate"]');
  await gate.dispatchEvent('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true });
  await page.waitForTimeout(ms);
  // The gate may already be gone (screen changed), so dispatch on the handle, not a locator.
  await gate.evaluate((el) => el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, pointerType: 'touch', bubbles: true })));
}

/** History entries for seeding: n rounds, all correct unless given, spread over days. */
export function hist(days, correct = true) {
  return days.map((d) => ({ c: correct ? 1 : 0, d }));
}

export const GROUP1 = ['m', 's', 'a', 't'];

/**
 * Waits until the round's choices can be answered: the first play of the target sound has ended
 * (data-ready) and no sound or cool-down holds them (data-listen) and no listen-first pause is on.
 */
export async function waitChoices(page, timeout = 10000) {
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-screen="round"]');
    return !el || (el.dataset.ready === '1' && !el.dataset.listen && !el.dataset.pause);
  }, null, { timeout });
}

/** Answer the current round correctly and wait for the next screen. Returns round info. */
export async function answerRound(page, { wrongFirst = 0 } = {}) {
  const info = await page.evaluate(() => {
    const el = document.querySelector('[data-screen="round"]');
    return el ? { stage: el.dataset.stage, mode: el.dataset.mode, target: el.dataset.target } : null;
  });
  if (!info) return null;
  const sel = '.choice:not(.happy)';
  await waitChoices(page);
  for (let i = 0; i < wrongFirst; i++) {
    await page.locator(`${sel}:not([data-sound="${info.target}"])`).first().tap();
    await page.waitForTimeout(150);
    await waitChoices(page);
  }
  info.choices = await page.$$eval('.choice', (els) => els.map((e) => ({ sound: e.dataset.sound, word: e.dataset.word, text: e.textContent })));
  await page.locator(`.choice[data-sound="${info.target}"]`).tap();
  await page.waitForFunction(() => !document.querySelector('.round.resolved'), null, { timeout: 5000 });
  return info;
}

/**
 * Plays the lesson to its end: answers every round right first time, carries on from every wiggle
 * break and the readiness check (if it comes). Returns { rounds, breaks }.
 */
export async function playLesson(page, { max = 80 } = {}) {
  let rounds = 0;
  let breaks = 0;
  for (let i = 0; i < max; i++) {
    await page.waitForSelector('[data-screen="round"]:not(.resolved), [data-screen="break"], [data-screen="readiness"], [data-screen="done"], [data-screen="home"]', { timeout: 15000 });
    const s = await page.getAttribute('#app > section', 'data-screen');
    if (s === 'done' || s === 'home') return { rounds, breaks, end: s };
    if (s === 'break') {
      breaks++;
      const block = await page.getAttribute('[data-screen="break"]', 'data-block');
      await page.locator('[data-testid="break-skip"]').click();
      await page.waitForFunction((b) => document.querySelector('[data-screen="break"]')?.dataset.block !== b, block);
      continue;
    }
    if (s === 'readiness') {
      if (await page.getAttribute('[data-screen="readiness"]', 'data-phase') === '1') {
        await page.evaluate(() => document.querySelector('.prompt-link, [data-testid="ready-track"]')?.click());
        await page.waitForSelector('[data-screen="readiness"][data-phase="2"]');
      }
      await page.locator('.ready-row').first().click();
      await page.waitForSelector('[data-screen="round"], [data-screen="break"], [data-screen="done"]');
      continue;
    }
    if (await page.getAttribute('[data-screen="round"]', 'data-stage') === '3') {
      await readRound(page);
      rounds++;
      continue;
    }
    await answerRound(page);
    rounds++;
  }
  throw new Error('the lesson did not end');
}

/** A reading round, right first time (blend, say it fast, the right picture if there is a check). */
export async function readRound(page) {
  await page.locator('[data-testid="road"]').click();
  await page.waitForSelector('[data-testid="say-fast"]:not([hidden])', { timeout: 6000 });
  await page.locator('[data-testid="say-fast"]').click();
  await page.waitForSelector('.read-choices:not([hidden]) .choice, [data-screen="round"][data-phase="done"]', { timeout: 6000 });
  if (await page.locator('.read-choices:not([hidden]) .choice').count()) {
    await waitChoices(page);
    await page.locator('.read-choices .choice[data-correct="1"]').click();
  }
  await page.waitForFunction(() => !document.querySelector('.round.resolved, [data-phase="done"]'), null, { timeout: 8000 });
}
