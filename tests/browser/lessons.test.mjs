// Lessons of 5 to 30 minutes and answer times: rt with a fake clock (touch and TV), the "answered
// with help" marker, blocks and wiggle breaks, the progress bar, ending early, abandonment and the
// effective lesson length, the Tracker's speed views, migration, the daily caps, and the write
// budget of a whole 30-minute lesson against the fake API.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, newPage, url, open, seed, holdGate, answerRound, playLesson, hist, waitChoices, GROUP1, FAMILY_CODE } from './helpers.mjs';

let env;
before(async () => { env = await setup(); });
after(async () => { await env.close(); });
beforeEach(() => { env.api.backend.blobs.clear(); env.api.familyCode = FAMILY_CODE; env.api.down = false; env.api.fail = null; });

const TODAY = '2026-11-10';
const FIVE = { speakWords: true, lessonMinutes: 5 };
const TV_VP = { viewport: { width: 1920, height: 1080 }, touch: false };
const screen = (page) => page.getAttribute('#app > section', 'data-screen');
const rounds = (page) => page.evaluate(() => Object.values(globalThis.__fsApp.progress.s1).flat().filter((r) => r.ses));

/** Replaces the app's time source with a fake one the test moves on (window.__advance(ms)). */
const fakeClock = (page) => page.evaluate(() => {
  let t = 1e6;
  globalThis.__fsApp.timeSource = () => t;
  window.__advance = (ms) => { t += ms; };
});

/** Makes the page look hidden or visible (document.visibilityState) and fires the event. */
const visibility = (page, state) => page.evaluate((s) => {
  if (!window.__visHooked) {
    window.__visHooked = true;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis || 'visible' });
  }
  window.__vis = s;
  document.dispatchEvent(new Event('visibilitychange'));
}, state);

async function device(params = {}, state = {}, ctx = {}) {
  const d = await newPage(env, ctx);
  const href = url(env, { seed: 3, today: TODAY, ...params });
  await open(d.page, href);
  await seed(d.page, { recordings: GROUP1, settings: FIVE, ...state });
  await open(d.page, href);
  return { ...d, href };
}

/** Waits until the answer window is open (the first play of the sound has ended). */
const answerOpen = (page) => page.waitForFunction(() => globalThis.__fsApp.session?.timer?.started === true);

/** On the TV: focus the right choice with Left/Right. */
async function focusRight(page) {
  const target = await page.getAttribute('[data-screen="round"]', 'data-target');
  await waitChoices(page);
  for (let i = 0; i < 4 && !(await page.evaluate((t) => document.activeElement.matches(`.choice[data-sound="${t}"]`), target)); i++) await page.keyboard.press('ArrowRight');
  return target;
}

test('rt with a fake clock, by touch: from the end of the first sound to the right answer; replays and stray taps counted', async () => {
  const { page, errors, context } = await device({ blockRounds: 3 });
  await fakeClock(page);
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"]');
  await answerOpen(page);
  await page.evaluate(() => window.__advance(1000));
  await page.tap('[data-testid="replay"]'); // a replay
  await page.tap('.prompt'); // a tap beside the answers (the parent's prompt line)
  await page.evaluate(() => window.__advance(1345));
  const target = await page.getAttribute('[data-screen="round"]', 'data-target');
  await page.tap(`.choice[data-sound="${target}"]`);
  await page.waitForSelector('.round.resolved');
  const [r] = await rounds(page);
  assert.equal(r.rt, 2345, 'exactly the fake time between the end of the sound and the answer');
  assert.equal(r.replays, 1);
  assert.equal(r.moves, 1);
  assert.equal(r.helped, undefined);
  assert.equal(r.interrupted, undefined);

  // Hidden part way: the hidden time is left out, and the round is marked interrupted.
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  await answerOpen(page);
  await page.evaluate(() => window.__advance(500));
  await visibility(page, 'hidden');
  await page.evaluate(() => window.__advance(30000));
  await visibility(page, 'visible');
  await page.evaluate(() => window.__advance(700));
  const t2 = await page.getAttribute('[data-screen="round"]', 'data-target');
  await page.tap(`.choice[data-sound="${t2}"]`);
  await page.waitForSelector('.round.resolved');
  const r2 = (await rounds(page))[1];
  assert.equal(r2.rt, 1200, '500 + 700: the 30 s hidden are not counted');
  assert.equal(r2.interrupted, 1);

  // The parent area during a round: its time is not counted, and the round carries on afterwards.
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  await answerOpen(page);
  await page.evaluate(() => window.__advance(400));
  await holdGate(page);
  await page.waitForSelector('[data-testid="lesson-card"]');
  await page.evaluate(() => window.__advance(60000));
  await page.tap('[data-testid="resume-lesson"]');
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  await page.evaluate(() => window.__advance(600));
  const t3 = await page.getAttribute('[data-screen="round"]', 'data-target');
  await page.tap(`.choice[data-sound="${t3}"]`);
  await page.waitForSelector('.round.resolved');
  const r3 = (await rounds(page))[2];
  assert.equal(r3.rt, 1000, 'the minute in the parent area is not counted');
  assert.equal(r3.interrupted, undefined);
  assert.deepEqual(errors, []);
  await context.close();
});

test('rt with a fake clock on the TV: D-pad moves are counted; the readiness check is timed from the question', async () => {
  const { page, errors, context } = await device({ tv: 1, blockRounds: 2 }, {
    progress: { s1: Object.fromEntries(GROUP1.map((id) => [id, hist(['2026-11-08', '2026-11-08', '2026-11-08', '2026-11-09', '2026-11-09', '2026-11-09'])])), s2: Object.fromEntries(GROUP1.map((id) => [id, hist(['2026-11-08', '2026-11-08', '2026-11-08', '2026-11-09', '2026-11-09', '2026-11-09'])])) },
  }, TV_VP);
  await fakeClock(page);
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-screen="round"]');
  if (await page.getAttribute('[data-screen="round"]', 'data-mode') === 'see-letter') {
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Enter'); // the letter plays the sound: the first play
    await page.keyboard.press('ArrowRight');
  }
  await answerOpen(page);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowLeft');
  await page.evaluate(() => window.__advance(1800));
  await focusRight(page);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.round.resolved');
  const all = await page.evaluate(() => [...Object.values(globalThis.__fsApp.progress.s1), ...Object.values(globalThis.__fsApp.progress.s2)].flat().filter((r) => r.ses));
  assert.equal(all[0].rt, 1800);
  assert.ok(all[0].moves >= 2, `moves: ${all[0].moves}`);
  // The readiness check comes half way (after 1 of 2 rounds): timed from the question.
  await page.waitForSelector('[data-screen="readiness"]', { timeout: 8000 });
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-screen="readiness"][data-phase="2"]');
  await page.evaluate(() => window.__advance(2500));
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ready-row.happy, .ready-row.quiet');
  const rd = await page.evaluate(() => globalThis.__fsApp.readiness.at(-1));
  assert.equal(rd.rt, 2500);
  assert.deepEqual(errors, []);
  await context.close();
});

test('hold OK on the TV marks the answer as helped (a small hand); a normal press does not; the gate is not involved', async () => {
  const { page, errors, context } = await device({ tv: 1, blockRounds: 3 }, {}, TV_VP);
  await page.keyboard.press('Enter');
  // A normal press.
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  await focusRight(page);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.round.resolved');
  await page.waitForTimeout(1300);
  assert.equal(await page.locator('[data-testid="helped-mark"]').count(), 0);
  // Held for about a second (the remote repeats keydown: only the first counts).
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  await focusRight(page);
  await page.keyboard.down('Enter');
  await page.waitForSelector('.round.resolved'); // answered on the way down, as before
  await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true })));
  await page.waitForSelector('[data-testid="helped-mark"]', { timeout: 3000 });
  await page.keyboard.up('Enter');
  assert.equal(await screen(page), 'round', 'no parent area');
  const rs = await rounds(page);
  assert.equal(rs.length, 2, 'one answer per press: no double activation');
  assert.deepEqual(rs.map((r) => r.helped || 0), [0, 1]);
  assert.deepEqual(errors, []);
  await context.close();
});

test('a long press on the answer (touch) marks it as helped; a tap does not', async () => {
  const { page, errors, context } = await device({ blockRounds: 3 });
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  await answerRound(page); // a tap
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  const target = await page.getAttribute('[data-screen="round"]', 'data-target');
  const el = page.locator(`.choice[data-sound="${target}"]`);
  await el.dispatchEvent('pointerdown', { pointerId: 3, pointerType: 'touch', isPrimary: true, button: 0 });
  await page.waitForSelector('[data-testid="helped-mark"]', { timeout: 3000 });
  assert.equal(await page.locator('.round.resolved').count(), 1, 'the hold answered');
  await el.dispatchEvent('pointerup', { pointerId: 3, pointerType: 'touch', isPrimary: true });
  await el.dispatchEvent('click'); // the click that follows the release is swallowed
  const rs = await rounds(page);
  assert.deepEqual(rs.map((r) => r.helped || 0), [0, 1]);
  assert.equal(rs.length, 2);
  assert.deepEqual(errors, []);
  await context.close();
});

test('a lesson moves through blocks with a wiggle break between them (skip by tap); the bar has a mark per block', async () => {
  const { page, errors, context } = await device({ blockRounds: 2, breakMs: 60000 }, { settings: { speakWords: true, lessonMinutes: 15 } });
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"]');
  assert.equal(await page.getAttribute('[data-testid="lesson-bar"]', 'data-blocks'), '3');
  assert.equal(await page.locator('.lesson-mark').count(), 2);
  assert.equal(await page.getAttribute('[data-testid="lesson-bar"]', 'aria-valuenow'), '0');
  await answerRound(page);
  assert.equal(await page.getAttribute('[data-testid="lesson-bar"]', 'aria-valuenow'), '17', 'half of the first of 3 blocks');
  await answerRound(page);
  await page.waitForSelector('[data-screen="break"]');
  assert.equal(await page.getAttribute('[data-testid="lesson-bar"]', 'aria-valuenow'), '33');
  assert.match(await page.textContent('[data-testid="break-prompt"]'), /Wiggle break!.*Tap to carry on/);
  const secs = Number(await page.textContent('[data-testid="break-secs"]'));
  assert.ok(secs > 50 && secs <= 60, `counts down from about 60 here: ${secs}`);
  await page.tap('[data-testid="break-skip"]');
  await page.waitForSelector('[data-screen="round"]');
  const lesson = await page.evaluate(() => globalThis.__fsApp.session.record);
  assert.deepEqual(lesson.blocks.map((b) => b.i), [0, 1]);
  const played = await playLesson(page);
  assert.deepEqual([played.breaks, played.end], [1, 'done']);
  const rec = (await page.evaluate(() => globalThis.__fsApp.sessions)).at(-1);
  assert.equal(rec.blocks.length, 3);
  assert.equal(rec.rounds, 6);
  assert.deepEqual([rec.minutes, rec.ended, rec.frac], [15, 'completed', 1]);
  assert.ok(rec.blocks.every((b) => b.rounds === 2 && b.end >= b.start));
  assert.deepEqual(errors, []);
  await context.close();
});

test('TV: the wiggle break with the remote: focus on it, OK carries on, Back does nothing; it also ends by itself', async () => {
  const { page, errors, context } = await device({ tv: 1, blockRounds: 1, breakMs: 1500 }, { settings: { speakWords: true, lessonMinutes: 10 } }, TV_VP);
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  await focusRight(page);
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-screen="break"]');
  assert.ok(await page.evaluate(() => document.activeElement.matches('[data-testid="break-skip"]')), 'focus on the break');
  assert.equal(await page.evaluate(() => globalThis.FirstSoundsTV_onBack()), true);
  assert.equal(await screen(page), 'break', 'Back is ignored during a lesson');
  await page.waitForSelector('[data-screen="round"]', { timeout: 5000 }); // counted down by itself
  assert.ok(await page.evaluate(() => document.activeElement.matches('.choice')), 'focus is never lost');
  assert.deepEqual(errors, []);
  await context.close();
});

test('end early from the parent area: asks why, saves everything, shows all done; the child cannot reach it', async () => {
  const { page, errors, context } = await device({ blockRounds: 4 }, { settings: { speakWords: true, lessonMinutes: 20 } });
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"]');
  assert.equal(await page.locator('[data-testid="end-lesson"]').count(), 0, 'not on the child screens');
  await answerRound(page);
  await answerRound(page);
  await holdGate(page);
  await page.waitForSelector('[data-testid="lesson-card"]');
  assert.match(await page.textContent('[data-testid="lesson-card"]'), /20-minute lesson, block 1 of 4, 2 rounds so far/);
  assert.match(await page.textContent('[data-testid="help-note"]'), /hold/);
  await page.tap('[data-testid="end-lesson"]');
  assert.match(await page.textContent('[data-testid="end-why"]'), /Tired \/ lost interest.*Interrupted/);
  await page.tap('[data-testid="end-interrupted"]');
  await page.waitForSelector('[data-screen="done"]');
  await page.waitForSelector('[data-testid="play-again"]', { timeout: 5000 });
  const rec = (await page.evaluate(() => globalThis.__fsApp.sessions)).at(-1);
  assert.deepEqual([rec.rounds, rec.ended, rec.reason, rec.minutes], [2, 'early', 'interrupted', 20]);
  assert.ok(rec.frac > 0 && rec.frac < 0.2, `${rec.frac}`);
  const stored = await page.evaluate(() => globalThis.__fsApp.store.getKV('sessions'));
  assert.equal(stored.at(-1).ended, 'early');
  assert.equal(await page.evaluate(() => globalThis.__fsApp.store.getKV('lesson')), null, 'no lesson open on this device');
  // Without a lesson in progress, the parent menu has no "end lesson" card.
  await holdGate(page);
  assert.equal(await page.locator('[data-testid="lesson-card"]').count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});

test('abandoned: idle for too long, or the page closed mid-lesson; two stopped lessons shorten the next ones', async () => {
  const { page, errors, context, href } = await device({ blockRounds: 6, idleMs: 1500 }, { settings: { speakWords: true, lessonMinutes: 20 } });
  // Idle: no input after a round.
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"]');
  await answerRound(page);
  await page.waitForSelector('[data-screen="home"]', { timeout: 8000 });
  let rec = (await page.evaluate(() => globalThis.__fsApp.sessions)).at(-1);
  assert.equal(rec.ended, 'abandoned');
  assert.equal(rec.rounds, 1);
  // Closed mid-lesson: the next start records it as abandoned, at its last answer.
  await open(page, href.replace('idleMs=1500', 'idleMs=600000'));
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"]');
  await answerRound(page);
  await answerRound(page);
  await page.waitForTimeout(300);
  await open(page, href.replace('idleMs=1500', 'idleMs=600000'));
  const all = await page.evaluate(() => globalThis.__fsApp.sessions);
  rec = all.at(-1);
  assert.deepEqual([rec.rounds, rec.ended], [2, 'abandoned']);
  // 2 of the last 3 lessons stopped early: lessons are now 15 minutes, and Settings says why.
  assert.deepEqual(await page.evaluate(() => globalThis.__fsApp.lessonAdapt && globalThis.__fsApp.lessonAdapt.minutes), 15);
  await holdGate(page);
  await page.tap('[data-testid="open-settings"]');
  assert.match(await page.textContent('[data-testid="effective-length"]'), /Lesson length: 15 min \(you chose 20; shortened because 2 of the last 3 lessons stopped early\)/);
  await page.tap('[data-testid="length-reset"]');
  await page.waitForSelector('[data-testid="effective-length"]');
  assert.match(await page.textContent('[data-testid="effective-length"]'), /Lesson length: 20 min\./);
  // The Tracker shows completion per lesson and the abandonment rate.
  await page.evaluate(() => globalThis.__fsApp.go('tracker'));
  assert.match(await page.textContent('[data-testid="stat-abandon"]'), /100%.*2 of 2 lessons/);
  assert.equal(await page.locator('[data-testid="completion"]').count(), 2);
  assert.match(await page.textContent('[data-testid="tracker-sessions"]'), /abandoned/);
  assert.deepEqual(errors, []);
  await context.close();
});

/* ---------- the Tracker's speed views ---------- */

test('the Tracker: answer speed summary and chart, the per-sound table, answer time through the lesson', async () => {
  const day = (n) => `2026-11-${String(n).padStart(2, '0')}`;
  const base = Date.parse('2026-11-01T09:00:00Z');
  let k = 0;
  const progress = { s1: {}, s2: {} };
  const sessions = [];
  for (let n = 1; n <= 10; n++) {
    const start = base + (n - 1) * 864e5;
    const id = `L${n}`;
    sessions.push({ id, d: day(n), start, end: start + 1.2e6, stages: [1, 2], rounds: 8, correct: 8, minutes: 15, actual: 15, frac: 1, ended: 'completed', blocks: [0, 1, 2].map((i) => ({ i, stage: i === 1 ? 2 : 1, start: start + i * 345000, end: start + i * 345000 + 300000, rounds: 3 })) });
    for (let j = 0; j < 8; j++) {
      const sid = GROUP1[j % 4];
      const stage = j % 3 === 1 ? 2 : 1;
      const block = Math.floor(j / 3);
      const rt = Math.round(6000 - n * 350 + block * 900 + (sid === 't' ? 2500 : 0));
      ((progress[`s${stage}`][sid]) ||= []).push({ c: 1, d: day(n), id: `r${++k}`, t: start + block * 345000 + (j % 3) * 60000, ses: id, rt, ...(j === 0 && n > 8 ? { helped: 1 } : {}), ...(j === 2 ? { replays: 1 } : {}) });
    }
  }
  const { page, errors, context } = await device({ today: day(10) }, { progress, sessions });
  await page.evaluate(() => globalThis.__fsApp.go('tracker'));
  await page.waitForSelector('[data-testid="tracker-speed"]');
  assert.match(await page.textContent('[data-testid="speed-note"]'), /Speed is the main signal/);
  assert.match(await page.textContent('[data-testid="stat-speed-1"]'), /Typical answer time, Hear it, last 7 days\d+\.\d s.*faster/);
  assert.equal(await page.locator('[data-testid="chart-speed"] svg').count(), 1);
  assert.match(await page.getAttribute('[data-testid="chart-speed"] svg', 'aria-label'), /Lower is better/);
  assert.equal(await page.locator('[data-testid="chart-blocks"] svg rect.tk-bar').count(), 3, 'three 5-minute blocks');
  const rows = await page.$$eval('[data-testid="tracker-speed-table"] tbody tr', (els) => els.map((e) => e.dataset.item));
  assert.equal(rows[0], 't', 'the slowest sound first');
  assert.match(await page.textContent('[data-testid="tracker-speed-table"]'), /faster/);
  assert.match(await page.textContent('[data-testid="stat-accuracy"]'), /see answer speed/);
  assert.deepEqual(errors, []);
  await context.close();
});

/* ---------- migration ---------- */

// The old lesson is 2 days old by the real clock: lessons older than 30 days are rolled into the
// daily aggregates on load (js/rollup.js), which would make this test depend on the date it runs.
const OLD_START = Date.now() - 2 * 864e5;
const OLD_DAY = new Date(OLD_START).toISOString().slice(0, 10);

test('migration: an old local store and an old server doc load without loss; old rounds keep their status', async () => {
  const days = ['2026-11-08', '2026-11-08', '2026-11-08', '2026-11-09', '2026-11-09', '2026-11-09'];
  const oldRounds = (p) => days.map((d, i) => ({ c: 1, d, id: `${p}${i}`, t: Date.parse(`${d}T09:00:00Z`) + i }));
  const oldDoc = { settings: { speakWords: false, roundsPerSession: 20 }, settingsAt: 30, progress: { s1: { s: oldRounds('S') }, s2: {} }, resetAt: 0, readiness: [], sessions: [{ id: 'old', d: OLD_DAY, start: OLD_START, end: OLD_START + 240000, stages: [1], rounds: 20, correct: 19 }] };
  await env.api.backend.put('state/push/0000000000001-old.json', Buffer.from(JSON.stringify(oldDoc)), 'application/json');
  const d = await newPage(env);
  const href = url(env, { seed: 2, today: TODAY, syncRetry: 300 });
  await open(d.page, href);
  await seed(d.page, { recordings: GROUP1, progress: { s1: { m: oldRounds('M') }, s2: {} }, settings: { speakWords: true, roundsPerSession: 6 }, settingsAt: 0 });
  await open(d.page, href);
  let app = await d.page.evaluate(() => ({ set: globalThis.__fsApp.settings, m: globalThis.__fsApp.progress.s1.m }));
  assert.deepEqual(app.set, { speakWords: true, lessonMinutes: 15, quickSounds: 'auto', quickReading: 'auto' }, 'never changed: 15 minutes');
  assert.equal(app.m.length, 6);
  await d.page.evaluate(() => globalThis.__fsApp.go('progress'));
  assert.equal(await d.page.textContent('[data-testid="s1-m"]'), 'solid', 'old rounds without answer times still count');
  await d.page.evaluate(() => globalThis.__fsApp.go('parentMenu'));
  await d.page.fill('[data-testid="sync-code"]', FAMILY_CODE);
  await d.page.tap('[data-testid="sync-enter"]');
  await d.page.waitForSelector('[data-testid="sync-status"][data-status="synced"]');
  app = await d.page.evaluate(() => ({ set: globalThis.__fsApp.settings, p: globalThis.__fsApp.progress, s: globalThis.__fsApp.sessions }));
  assert.deepEqual(app.set, { speakWords: false, lessonMinutes: 30, quickSounds: 'auto', quickReading: 'auto' }, 'the server\'s 20 rounds (chosen): 30 minutes');
  assert.deepEqual(app.p.s1.s.map((r) => r.id), oldDoc.progress.s1.s.map((r) => r.id));
  assert.equal(app.s[0].id, 'old');
  await d.page.evaluate(() => globalThis.__fsApp.go('progress'));
  assert.equal(await d.page.textContent('[data-testid="s1-s"]'), 'solid');
  const server = await env.api.readDoc();
  assert.equal(server.progress.s1.m.length, 6, 'the local rounds reached the server');
  assert.equal(server.settings.lessonMinutes, 30);
  assert.deepEqual(d.errors, []);
  await d.context.close();
});

/* ---------- sync: the daily caps and the write budget of a lesson ---------- */

test('the daily cap: over 12 pushes today, changes stay on the device; the sync card says so', async () => {
  const d = await newPage(env);
  const href = url(env, { seed: 2, today: TODAY, syncRetry: 300, blockRounds: 2 });
  await open(d.page, href);
  await seed(d.page, { recordings: GROUP1, settings: FIVE });
  await d.page.evaluate(async (code) => { await globalThis.__fsApp.store.setKV('sync', { code }); }, FAMILY_CODE);
  await open(d.page, href);
  await d.page.waitForFunction(() => globalThis.__fsApp.sync.status === 'synced');
  // Today's pushes used up (as counted in localStorage).
  await d.page.evaluate(() => { const b = globalThis.__fsApp.sync.budget; localStorage.setItem('first-sounds-budget', JSON.stringify({ ...b, puts: 12 })); });
  const puts = () => env.api.requests.filter((r) => r === 'PUT /api/state').length;
  const before = puts();
  await d.page.tap('[data-testid="play"]');
  const played = await playLesson(d.page);
  assert.equal(played.end, 'done');
  await d.page.waitForTimeout(800);
  assert.equal(puts(), before, 'nothing pushed over the cap');
  await holdGate(d.page);
  await d.page.waitForSelector('[data-testid="sync-budget"]');
  assert.match(await d.page.textContent('[data-testid="sync-budget"]'), /Server saves today: 12 of 12/);
  assert.equal(await d.page.getAttribute('[data-testid="sync-status"]', 'data-status'), 'capped');
  // "Sync now" may go past it.
  await d.page.tap('[data-testid="sync-now"]');
  await d.page.waitForFunction(() => globalThis.__fsApp.sync.status === 'synced');
  assert.equal(puts(), before + 1);
  assert.equal((await env.api.readDoc()).sessions.length, 1);
  await d.context.close();
});

test('write budget: a whole 30-minute lesson (accelerated) costs at most about 10 puts and 3 lists', async () => {
  const d = await newPage(env);
  // A lesson minute lasts 600 ms here: 6 blocks of "5 minutes" (3 s each) with breaks between them.
  const href = url(env, { seed: 4, today: TODAY, minuteMs: 600, syncRetry: 300 });
  await open(d.page, href);
  await seed(d.page, { recordings: GROUP1, settings: { speakWords: true, lessonMinutes: 30 } });
  await d.page.evaluate(async (code) => { await globalThis.__fsApp.store.setKV('sync', { code }); }, FAMILY_CODE);
  await open(d.page, href);
  await d.page.waitForFunction(() => globalThis.__fsApp.sync.status === 'synced');
  await d.page.waitForTimeout(500);
  const s0 = { ...env.api.backend.stats };
  await d.page.tap('[data-testid="play"]');
  const played = await playLesson(d.page, { max: 200 });
  await d.page.waitForTimeout(1500);
  const puts = env.api.backend.stats.put - s0.put;
  const lists = env.api.backend.stats.list - s0.list;
  const lesson = (await d.page.evaluate(() => globalThis.__fsApp.sessions)).at(-1);
  console.log(`# a 30-minute lesson (${lesson.blocks.length} blocks, ${played.rounds} rounds, ${played.breaks} breaks): ${puts} puts, ${lists} lists`);
  assert.equal(lesson.blocks.length, 6);
  assert.equal(played.breaks, 5);
  assert.ok(played.rounds > lesson.blocks.length, 'more rounds than pushes: no push per round');
  assert.ok(puts <= 10, `puts: ${puts}`);
  assert.ok(lists <= 3, `lists: ${lists}`);
  // Everything played reached the server.
  const server = await env.api.readDoc();
  const ids = new Set(Object.values(server.progress.s1).concat(Object.values(server.progress.s2 || {})).flat().map((r) => r.id));
  const local = await d.page.evaluate(() => [...Object.values(globalThis.__fsApp.progress.s1), ...Object.values(globalThis.__fsApp.progress.s2)].flat().map((r) => r.id));
  assert.ok(local.every((id) => ids.has(id)), 'every round is on the server');
  assert.equal(server.sessions.find((x) => x.id === lesson.id).ended, 'completed');
  await d.context.close();
});
