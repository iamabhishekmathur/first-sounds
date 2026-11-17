// The daily caps on server operations (js/budget.js) and how sync (js/sync.js) keeps to them, with a
// fake clock and a fake server: 12 state pushes, 10 state fetches and 60 recording uploads a day per
// device; over a cap, changes wait for the next day; "Sync now" may go past them 3 times a day.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBudget, budgetFor, msToMidnight, CAPS } from '../../js/budget.js';
import { createSync } from '../../js/sync.js';
import { emptyDoc, mergeDocs, sanitiseCore } from '../../js/syncdoc.js';

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m };
}
const at = (s) => new Date(s).getTime(); // local time, like the device

test('the caps', () => {
  assert.deepEqual(CAPS, { puts: 12, gets: 10, recs: 60, manual: 3 });
});

test('counting per local day, and starting again the next day', () => {
  let now = at('2026-11-17T09:00:00');
  const storage = memStorage();
  const b = createBudget({ now: () => now, storage });
  for (let i = 0; i < 12; i++) { assert.equal(b.allows('puts'), true, `push ${i + 1}`); b.spend('puts'); }
  assert.equal(b.allows('puts'), false, 'the 13th push waits');
  assert.equal(b.allows('gets'), true, 'the other counts are separate');
  for (let i = 0; i < 60; i++) b.spend('recs');
  assert.equal(b.allows('recs'), false);
  // Kept across a reload (the same storage).
  assert.equal(createBudget({ now: () => now, storage }).allows('puts'), false);
  // Just before midnight: still today.
  now = at('2026-11-17T23:59:00');
  assert.equal(b.allows('puts'), false);
  assert.ok(b.msToTomorrow() <= 60 * 1000);
  // After midnight: a new day.
  now = at('2026-11-18T00:00:05');
  assert.equal(b.allows('puts'), true);
  assert.equal(b.allows('recs'), true);
  assert.deepEqual(b.state, { day: '2026-11-18', puts: 0, gets: 0, recs: 0, manual: 0 });
});

test('broken or blocked storage: counts in memory; a stored record from another day starts from zero', () => {
  const b = createBudget({ now: () => at('2026-11-17T09:00:00'), storage: { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } } });
  b.spend('gets');
  assert.equal(b.state.gets, 1);
  assert.deepEqual(budgetFor({ day: '2026-11-16', puts: 12 }, '2026-11-17'), { day: '2026-11-17', puts: 0, gets: 0, recs: 0, manual: 0 });
  assert.equal(budgetFor({ day: '2026-11-17', puts: 'x' }, '2026-11-17').puts, 0);
  assert.ok(msToMidnight(at('2026-11-17T12:00:00')) === 12 * 3600e3);
});

/* ---------- sync keeps to the caps ---------- */

/** A fake server (the same merge rules) and fetch, counting requests. */
function fakeServer() {
  let doc = emptyDoc();
  const reqs = [];
  const fetch = async (url, { method, body } = {}) => {
    const path = String(url).replace(/^api\//, '');
    reqs.push(`${method} ${path.split('?')[0]}`);
    const json = (x) => ({ ok: true, status: 200, json: async () => x, headers: new Map() });
    if (path === 'state' && method === 'GET') return json({ ...doc, recordings: {} });
    if (path === 'state' && method === 'PUT') {
      const core = sanitiseCore(JSON.parse(body), new Set(['m', 's']));
      doc = mergeDocs(doc, core);
      return json({ ...core, recordings: {} });
    }
    return { ok: false, status: 404 };
  };
  return { fetch, reqs, get doc() { return doc; } };
}

function fakeApp() {
  const kv = new Map();
  return {
    settings: { speakWords: true, lessonMinutes: 15, quickSounds: 'auto', quickReading: 'auto' },
    meta: { settingsAt: 0, resetAt: 0 },
    progress: { s1: {}, s2: {}, s3: {} }, readiness: [], sessions: [], blendOverride: null, lessonAdapt: null, rollup: null,
    recordings: new Map(),
    store: { getKV: async (k) => kv.get(k), setKV: async (k, v) => { kv.set(k, v); }, putRecording: async () => {} },
  };
}

test('sync: at most 12 state pushes a day; the rest waits for the first push of the next day', async () => {
  const server = fakeServer();
  const realFetch = globalThis.fetch;
  globalThis.fetch = server.fetch;
  try {
    let now = at('2026-11-17T08:00:00');
    const budget = createBudget({ now: () => now, storage: memStorage() });
    const app = fakeApp();
    const sync = createSync(app, { budget, retryMs: 1e9 });
    globalThis.__lastSync = sync;
    await sync.save('code');
    await sync.flush(); // the first cycle fetches the doc once
    let t = 1;
    const play = () => { app.progress = { ...app.progress, s1: { m: [...(app.progress.s1.m || []), { c: 1, d: '2026-11-17', id: `r${t}`, t: t++ }] } }; sync.changed('progress'); };
    for (let i = 0; i < 20; i++) { play(); await sync.flush(); }
    const puts = server.reqs.filter((r) => r === 'PUT state').length;
    assert.equal(puts, 12, '12 pushes, then the cap');
    assert.equal(server.reqs.filter((r) => r === 'GET state').length, 1, 'pushes do not fetch');
    assert.equal(server.doc.progress.s1.m.length, 11, 'the first push was the settings; the rounds after the cap wait on the device');
    assert.equal(sync.status, 'capped');
    assert.equal(sync.dirty, true);
    assert.equal(sync.budget.puts, 12);
    // "Sync now" goes past the cap, 3 times a day.
    for (let i = 0; i < 5; i++) { play(); await sync.now(); }
    assert.equal(server.reqs.filter((r) => r === 'PUT state').length, 15, '3 extra pushes by the parent');
    assert.equal(server.reqs.filter((r) => r === 'GET state').length, 6, 'each "Sync now" fetches (within the 10 a day)');
    assert.equal(sync.budget.manual, 3);
    assert.ok(server.doc.progress.s1.m.length < 25, 'the 4th and 5th "Sync now" are held too');
    // The next day: the first push sends everything that waited.
    now = at('2026-11-18T00:01:00');
    await sync.flush();
    assert.equal(server.doc.progress.s1.m.length, 25, 'everything arrived');
    assert.equal(sync.status, 'synced');
    assert.equal(sync.budget.puts, 1);
  } finally {
    globalThis.fetch = realFetch;
    await globalThis.__lastSync?.forget();
  }
});

test('sync: at most 10 state fetches a day, then the cached doc; recordings over 60 a day wait in a queue', async () => {
  const server = fakeServer();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes('recording') && opts.method === 'PUT') {
      server.reqs.push('PUT recording');
      const id = new URL(`http://x/${url}`).searchParams.get('id');
      const updatedAt = Number(opts.headers['x-updated-at']);
      return { ok: true, status: 200, json: async () => ({ stored: true, recording: { updatedAt, mime: 'audio/wav', durationMs: 1, trimmed: true, version: `${updatedAt}-${id}` } }), headers: new Map() };
    }
    return server.fetch(url, opts);
  };
  try {
    let now = at('2026-11-17T08:00:00');
    const budget = createBudget({ now: () => now, storage: memStorage() });
    const app = fakeApp();
    const sync = createSync(app, { budget, retryMs: 1e9 });
    globalThis.__lastSync = sync;
    await sync.save('code');
    // A full sync (start, back to the foreground, online) fetches: 14 of them, 10 fetch.
    for (let i = 0; i < 14; i++) await sync.start();
    const gets = () => server.reqs.filter((r) => r === 'GET state').length;
    assert.equal(gets(), 10, 'then the cached doc until tomorrow');
    assert.equal(sync.status, 'synced', 'nothing waits: using the cached doc is fine');
    // Recordings: 61 new ones, 60 go up today.
    budget.spend('recs'); // one already uploaded today
    for (let i = 0; i < 60; i++) app.recordings.set(`s${i}`, { id: `s${i}`, data: new ArrayBuffer(50), mime: 'audio/wav', updatedAt: 5 + i, durationMs: 1 });
    await sync.flush();
    assert.equal(server.reqs.filter((r) => r === 'PUT recording').length, 59);
    assert.equal(sync.isQueued('s59') || sync.isQueued('s0'), true, 'one waits for tomorrow');
    assert.equal(sync.status, 'capped');
    now = at('2026-11-18T07:00:00');
    await sync.flush();
    assert.equal(server.reqs.filter((r) => r === 'PUT recording').length, 60, 'uploaded the next day');
  } finally {
    globalThis.fetch = realFetch;
    await globalThis.__lastSync?.forget();
  }
});
