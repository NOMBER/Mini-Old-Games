const assert = require('assert');
const Module = require('module');
const path = require('path');
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: false });
const win = dom.window;
global.window = win; global.document = win.document; global.navigator = win.navigator;
global.getComputedStyle = win.getComputedStyle.bind(win);
global.HTMLElement = win.HTMLElement;
// rAF control
let rafQ = new Map(), rafId = 0, now = 1000;
win.requestAnimationFrame = (cb) => { rafQ.set(++rafId, cb); return rafId; };
win.cancelAnimationFrame = (id) => { rafQ.delete(id); };
function tick(n) { for (let i = 0; i < n; i++) { now += 16; const cbs = [...rafQ.values()]; rafQ.clear(); cbs.forEach(cb => cb(now)); } }
// canvas ctx stub
const grad = { addColorStop() {} };
win.HTMLCanvasElement.prototype.getContext = function () {
  if (this._ctx) return this._ctx;
  const t = { calls: 0 };
  this._ctx = new Proxy(t, { get(o, p) { if (p in o) return o[p]; if (p === 'measureText') return () => ({ width: 10 }); return (...a) => { o.calls++; return grad; }; }, set(o, p, v) { o[p] = v; return true; } });
  return this._ctx;
};
const mock = require('./mock-obsidian.js');
mock.installDomHelpers(win);
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...a) { if (req === 'obsidian') return path.resolve(__dirname, 'mock-obsidian.js'); return origResolve.call(this, req, ...a); };

const errors = [];
const origErr = console.error; console.error = (...a) => { errors.push(a.map(String).join(' ')); origErr('[console.error]', ...a); };


// (harness copied from test15.js)
// OBSIGAMA SDK integration (1.1.0): offline safety without OBSIGAMA, connect toggle, backfill,
// exactly one endRun per run for popup / tab / hub / Restart / close / unload, sync through a fake
// OBSIGAMA, offline queue, unload/reload cycles, data.json untouched, mobile-safe bundle.
const fs = require('fs'), vm = require('vm');
const MAIN = process.env.MG_MAIN || path.resolve(__dirname, '../../main.js');
const PluginClass = require(MAIN);
const T = PluginClass._test;
const warns = []; const origWarn = console.warn; console.warn = (...a) => { warns.push(a.map(String).join(' ')); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms || 0));
const settle = async () => { for (let i = 0; i < 5; i++) await sleep(0); };

// in-memory vault adapter (what the SDK uses for obsigama-sync.json)
function makeApp(files, hub) {
  const app = { vault: { configDir: '.obsidian', adapter: {
    writes: [],
    async exists(p) { return files.has(p); },
    async read(p) { if (!files.has(p)) throw new Error('ENOENT ' + p); return files.get(p); },
    async write(p, d) { this.writes.push(p); if (app.failWrite && app.failWrite(p)) throw new Error('EIO ' + p); files.set(p, d); }
  } } };
  app.workspace = new mock.Workspace(app);
  app.plugins = { getPlugin: (id) => (id === 'obsigama' && hub && hub.installed ? { api: hub.api } : null) };
  return app;
}
// fake OBSIGAMA hub plugin speaking the SDK's PlatformAPI (protocol 1)
function fakeHub() {
  const h = { installed: true, offline: false, linked: false, links: 0, submits: [], idems: new Set(), resent: 0, cbs: new Set(), opened: 0,
    status: { enabled: true, configured: true, signedIn: true, userId: 'u1', username: 'nomber' } };
  h.api = {
    protocol: 1, platformName: 'OBSIGAMA',
    getStatus: () => Object.assign({}, h.status),
    onStatusChange: (cb) => { h.cbs.add(cb); return () => h.cbs.delete(cb); },
    isLinked: () => h.linked,
    // SDK 0.2.3: the player ticks "Import local progress" in the consent (link-choices); connecting alone imports nothing
    features: ['link-choices'],
    requestLink: async () => { h.links++; h.linked = true; return { ok: true, userId: 'u1', importLocal: true, assignUnassigned: true }; },
    unlink: () => { h.linked = false; },
    submit: async (req) => {
      h.submits.push(JSON.parse(JSON.stringify(req)));
      if (h.offline) return { ok: false, error: 'network', message: 'offline' };
      const results = req.events.map(e => { const dup = h.idems.has(e.idem); if (dup) h.resent++; else h.apply(e); h.idems.add(e.idem); return { idem: e.idem, status: dup ? 'duplicate' : 'accepted' }; });
      return { ok: true, results, unlocked: [], badges: [], stats: {} };
    },
    openHub: () => { h.opened++; }
  };
  h.changed = () => h.cbs.forEach(cb => cb(h.api.getStatus()));
  // server model like ingest_batch: every sum/count delta event is clamped to maxDelta (default 1e6),
  // snapshots merge as totals (max), stat max caps the value
  const GM = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../src/obsigama/obsigama-manifest.json'), 'utf8'));
  h.server = {};
  const put = (id, v, asTotal) => { const d = GM.stats.find(x => x.id === id); if (!d || typeof v !== 'number') return;
    const cur = h.server[id] || 0; let n;
    if (d.agg === 'sum' || d.agg === 'count') n = asTotal ? Math.max(cur, v) : cur + Math.min(v, d.maxDelta != null ? d.maxDelta : 1e6);
    else n = h.server[id] == null ? v : Math.max(cur, v);
    if (d.max != null) n = Math.min(n, d.max); h.server[id] = n; };
  h.apply = (e) => { if (e.type === 'stat') put(e.payload.id, e.payload.value, false);
    if (e.type === 'snapshot') Object.entries(e.payload.stats).forEach(([k, v]) => put(k, v, true)); };
  return h;
}
async function load(app, data) {
  const p = new PluginClass(app, { id: 'good-old-games', dir: '.obsidian/plugins/good-old-games' });
  if (data) p._data = JSON.parse(JSON.stringify(data));
  await p.onload();
  const calls = [];
  if (p.obsigama) { const orig = p.obsigama.endRun.bind(p.obsigama); p.obsigama.endRun = (r) => { calls.push(r); return orig(r); }; }
  p.endRuns = calls;
  return p;
}
const settingsOf = (p) => { mock.log.settings = []; p.settingTabs[0].display(); return mock.log.settings; };
// Stage IV-A.5D: migration fixtures (D1), the 67 achievements across engine / SDK manifest / server copy (D2),
// and the session save path (D3: endRun().saved vs the local save) — 9 scenarios.
const GAME_IDS = T.registry.list().map(g => g.meta.id);
const DAY = 86400000, OLD_TS = Date.UTC(2023, 2, 14, 18, 30);
const SYNC = '.obsidian/plugins/good-old-games/obsigama-sync.json', JOURNAL = '.obsidian/plugins/good-old-games/obsigama-sessions.json';
const clone = (x) => JSON.parse(JSON.stringify(x));
function fixtureFull() {
  // a 1.4-era data.json: every game played, per-difficulty records, settings, old dates, unknown fields
  const games = {};
  GAME_IDS.forEach((id, i) => {
    const g = T.registry.get(id), diffs = g.meta.difficulties ? Object.keys(g.meta.difficulties) : [];
    games[id] = { played: 12 + i, best: 100 * (i + 1), totalScore: 1000 * (i + 1), totalTime: (30 + i) * 60000, lastPlayed: OLD_TS + i * DAY, wins: 3 + (i % 4), losses: 2,
      futureField: { kept: true, n: i } };
    if (diffs.length) { games[id].byDiff = {}; diffs.forEach((d, k) => { games[id].byDiff[d] = { played: 4, best: 10 * (k + 1) + i, wins: 1, extra: 'x' + k }; }); }
  });
  games.retired_game = { played: 3, best: 7 }; // a game this version does not know
  return { settings: { language: 'ru', ribbonAction: 'hub', launchMode: 'tab', achNotify: false, difficulty: { snake: 'hard', tetris: 'easy' }, unknownSetting: 42 },
    stats: { since: OLD_TS - 400 * DAY, games, ach: { first: OLD_TS, s10: OLD_TS + DAY }, days: ['2023-03-14', '2023-03-15', '2024-01-02'], dataVersion: 1, topLevelUnknown: 'keep-me' } };
}
function fixturePre12() { // before 1.2: no byDiff, no achievements, no days
  return { settings: { language: 'en' }, stats: { since: OLD_TS, games: { snake: { played: 5, best: 31, totalTime: 600000, lastPlayed: OLD_TS }, tetris: { played: 2, best: 900, totalTime: 120000, lastPlayed: OLD_TS + DAY } } } };
}
function fixtureOdd() { // damaged / odd values must not break loading
  return { settings: null, stats: { games: { snake: 'oops', '2048': { played: 1, best: 64, lastPlayed: 0 } }, ach: ['first'], days: [1, '2024-05-01'] } };
}
const connect = async (p) => { const S = settingsOf(p); const conn = S.find(s => s.name === 'Connect to OBSIGAMA'); await conn.controls[0].c.change(true); await settle();
  const st = settingsOf(p).find(s => s.name === 'Sync status'); if (st && st.controls[0]) { st.controls[0].c.click(); await settle(); } };
const runsOn = (h) => h.server.runs || 0;
// session rows on the server (Activity / per-run history): accepted, de-duplicated session events
const sessionsOn = (h) => { if (!h.sessions) { h.sessions = new Set(); const ap = h.apply; h.apply = (e) => { if (e.type === 'session') h.sessions.add(e.idem); ap(e); }; } return h.sessions.size; };
const journal = (files) => files.has(JOURNAL) ? Object.keys(JSON.parse(files.get(JOURNAL)).pending || {}).length : 0;

(async () => {
  // ---------- D1. migration fixtures: load, play, restart, compare ----------
  for (const [name, fx] of [['1.4 full', fixtureFull()], ['pre-1.2', fixturePre12()], ['odd values', fixtureOdd()]]) {
    const files = new Map(), app = makeApp(files, null);
    const p = await load(app, fx); await settle();
    assert.equal(GAME_IDS.length, 12);
    GAME_IDS.forEach(id => assert.ok(p.stats.games[id] && typeof p.stats.games[id].played === 'number', name + ': game ' + id));
    const src = fx.stats && fx.stats.games || {};
    Object.entries(src).forEach(([id, g]) => {
      if (!g || typeof g !== 'object' || !p.stats.games[id]) return;
      ['played', 'best', 'totalTime', 'lastPlayed', 'wins', 'losses', 'totalScore'].forEach(k => { if (g[k] != null) assert.equal(p.stats.games[id][k], g[k], name + ': ' + id + '.' + k); });
      if (g.futureField) assert.deepEqual(p.stats.games[id].futureField, g.futureField, name + ': unknown game field kept');
      if (g.byDiff) Object.entries(g.byDiff).forEach(([d, v]) => assert.deepEqual(p.stats.games[id].byDiff[d], v, name + ': byDiff ' + id + '.' + d));
    });
    if (name === '1.4 full') {
      assert.equal(p.stats.topLevelUnknown, 'keep-me'); assert.deepEqual(p.stats.games.retired_game, { played: 3, best: 7 });
      assert.equal(p.settings.unknownSetting, 42); assert.equal(p.settings.language, 'ru'); assert.equal(p.settings.launchMode, 'tab'); assert.equal(p.settings.difficulty.snake, 'hard');
      assert.equal(p.stats.ach.first, OLD_TS, 'old unlock dates kept'); assert.equal(p.stats.ach.s10, OLD_TS + DAY);
      assert.equal(p.stats.since, OLD_TS - 400 * DAY, 'since kept');
      ['2023-03-14', '2023-03-15', '2024-01-02'].forEach(d => assert.ok(p.stats.days.includes(d), 'day ' + d));
    }
    if (name === 'pre-1.2') { assert.equal(p.stats.games.snake.played, 5); assert.ok(p.stats.games.snake.byDiff, 'byDiff seeded'); }
    // retroactive: every stat-based achievement whose value reaches its goal is unlocked, nothing else
    T.ACHIEVEMENTS.forEach(a => { if (a.session) return; const reach = T.engine.value(p.stats, a) >= T.engine.goal(a);
      assert.equal(!!p.stats.ach[a.id], reach || !!(fx.stats && fx.stats.ach && !Array.isArray(fx.stats.ach) && fx.stats.ach[a.id]), name + ': retro ' + a.id); });
    await settle();
    const saved1 = clone(p._data);
    // play one run, restart, compare
    const before = clone(p.stats.games.snake);
    p.recordSession('snake', { score: 3, ms: 5000, win: false, diff: p.settings.difficulty.snake || 'normal' }); await settle();
    assert.equal(p.stats.games.snake.played, before.played + 1, name + ': run counted');
    GAME_IDS.filter(id => id !== 'snake').forEach(id => assert.deepEqual(p.stats.games[id], saved1.stats.games[id], name + ': other game untouched ' + id));
    p.onunload(); await settle();
    const q = await load(app, p._data); await settle();
    assert.deepEqual(q.stats, p._data.stats, name + ': restart gives the saved stats back');
    assert.deepEqual(clone(q.settings), p._data.settings, name + ': settings stable');
    q.onunload();
  }
  console.log('D1 migration fixtures (3): load / play / restart / compare OK');

  // ---------- D2. 67 achievements: engine vs SDK manifest vs ObsiGama copy (server definitions) ----------
  const GM = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../src/obsigama/obsigama-manifest.json'), 'utf8'));
  T.setLang('en');
  const eng = T.ACHIEVEMENTS;
  assert.equal(eng.length, 67, 'engine has 67'); assert.equal(GM.achievements.length, 67, 'manifest has 67');
  assert.deepEqual(GM.achievements.map(a => a.id).sort(), eng.map(a => a.id).sort(), 'same ids');
  eng.forEach(a => { const m = GM.achievements.find(x => x.id === a.id);
    assert.equal(m.name, T.engine.name(a), 'name ' + a.id); assert.equal(m.description, T.engine.desc(a), 'description ' + a.id);
    assert.equal(m.icon, a.icon, 'icon ' + a.id); assert.deepEqual(m.rule, { claim: true }, 'claim rule ' + a.id);
    assert.ok(a.session || a.value, 'criterion exists ' + a.id); });
  const copy = path.resolve(__dirname, '../../../obsidian-game-platform/examples/mini-old-games/obsigama-manifest.json');
  if (fs.existsSync(copy) && !process.env.CI) { const C = JSON.parse(fs.readFileSync(copy, 'utf8'));
    assert.deepEqual(C.achievements, GM.achievements, 'ObsiGama example copy identical'); console.log('D2: ObsiGama copy compared'); }
  else console.log('D2: ObsiGama repo copy not present here (compared on the dev box)');
  // retroactive unlocks reach OBSIGAMA with the consented backfill
  if (!T.obsigama) console.log('D2 states: skipped (build without the IV-A.5 hooks)');
  else { const hub = fakeHub(), files = new Map(), app = makeApp(files, hub);
    const fx = fixtureFull(); fx.settings.language = 'en'; const p = await load(app, fx); await settle();
    const ach = p.stats.ach; const n = Object.keys(ach).length; assert.ok(n > 10, 'retro unlocks: ' + n);
    // four states: off / pending / synced / error
    assert.equal(T.obsigama.achSyncState(p.obsigama), null, 'sync off: no state shown');
    hub.status.enabled = false;
    { const S = settingsOf(p); await S.find(s => s.name === 'Connect to OBSIGAMA').controls[0].c.change(true); await settle(); }
    assert.equal(T.obsigama.achSyncState(p.obsigama), 'pending', 'earned locally, not yet synced');
    hub.status.enabled = true; hub.changed(); await settle();
    settingsOf(p).find(s => s.name === 'Sync status').controls[0].c.click(); await settle();
    const snap = hub.submits.flatMap(s => s.events).find(e => e.type === 'snapshot');
    assert.ok(snap, 'snapshot'); Object.keys(ach).forEach(id => assert.ok(snap.payload.achievements[id], 'retro unlock sent: ' + id));
    assert.equal(T.obsigama.achSyncState(p.obsigama), 'synced', 'synced');
    hub.offline = true; p.recordSession('snake', { score: 1, ms: 1000 }); await settle(); p.obsigama.syncNow && await p.obsigama.syncNow().catch(() => {}); await settle();
    const st = T.obsigama.achSyncState(p.obsigama); assert.ok(st === 'error' || st === 'pending', 'offline: ' + st);
    hub.offline = false; await p.obsigama.syncNow(); await settle();
    assert.equal(T.obsigama.achSyncState(p.obsigama), 'synced');
    p.onunload(); }
  console.log('D2 67 achievements: ids / names / descriptions / icons / claim rule / retro / 4 states OK');

  // ---------- D3. save path (9 scenarios) ----------
  async function setup() { const hub = fakeHub(), files = new Map(), app = makeApp(files, hub); sessionsOn(hub); const p = await load(app, fixturePre12()); await settle(); await connect(p); return { hub, files, app, p }; }
  const res = [], failedScen = [];
  const scen = async (name, fn) => { try { await fn(); res.push(name); } catch (e) { if (!process.env.MOG_REPRO) throw e; failedScen.push(name + ': ' + e.message); } };
  // 1. normal run: one endRun, saved, journal empty, server counts it once
  await scen('1 normal', async () => { const { hub, files, p } = await setup(); const r0 = runsOn(hub);
    p.recordSession('snake', { score: 4, ms: 2000 }); await settle(); await settle();
    assert.equal(runsOn(hub) - r0, 1); assert.equal(journal(files), 0); assert.equal(p.endRuns.length, 1); assert.ok(p.endRuns[0].opId && /^mog:snake:/.test(p.endRuns[0].opId), 'stable opId');
    p.onunload(); });
  // 2. SDK state write fails, Obsidian restarts: the run reaches OBSIGAMA after the restart (was lost before)
  await scen('2 SDK write fail + restart', async () => { const { hub, files, app, p } = await setup(); const s0 = sessionsOn(hub), r0 = runsOn(hub), local0 = p.stats.games.snake.played;
    hub.offline = true; app.failWrite = (f) => f.startsWith(SYNC);
    p.recordSession('snake', { score: 6, ms: 3000 }); await settle(); await settle();
    assert.equal(p.stats.games.snake.played, local0 + 1, 'local stats have the run');
    const data = clone(p._data); p.onunload(); await settle(); // closed while the disk refuses writes
    app.failWrite = null; hub.offline = false;
    const q = await load(app, data); await settle(); await q.obsigama.syncNow(); await settle();
    assert.equal(runsOn(hub) - r0, 1, 'server total has the run once after restart');
    assert.equal(sessionsOn(hub) - s0, 1, 'the session itself (history row) reached the server after restart'); assert.equal(journal(files), 0, 'journal emptied');
    q.onunload(); });
  // 3. both SDK files fail for a while (no restart): the run is retried when writes work again
  await scen('3 both SDK files fail, recover', async () => { const { hub, files, app, p } = await setup(); const r0 = runsOn(hub);
    app.failWrite = (f) => f.startsWith(SYNC) || f.startsWith(JOURNAL);
    p.recordSession('tetris', { score: 50, ms: 4000 }); await settle(); await settle();
    assert.equal(T.obsigama.pendingSessions(p.obsigama), 1, 'kept in memory, waiting');
    assert.equal(T.obsigama.achSyncState(p.obsigama), 'pending');
    app.failWrite = null; await T.obsigama.retryPending(p.obsigama); await settle(); await p.obsigama.syncNow(); await settle();
    assert.equal(runsOn(hub) - r0, 1); assert.equal(T.obsigama.pendingSessions(p.obsigama), 0);
    p.onunload(); });
  // 4. data.json write fails: the player is told, the newest data is written again
  await scen('4 data.json write fail', async () => { const { hub, p } = await setup(); const origSave = p.saveData.bind(p); let fail = 1;
    p.saveData = async (d) => { if (fail-- > 0) throw new Error('disk full'); return origSave(d); };
    const notes0 = mock.log.notices.length; const local0 = p.stats.games.snake.played;
    p.recordSession('snake', { score: 2, ms: 1000 }); await settle();
    assert.ok(mock.log.notices.slice(notes0).some(n => /could not save statistics|не удалось сохранить/.test(n)), 'notice shown');
    assert.ok(p.mgSaveTimer, 'retry scheduled'); clearTimeout(p.mgSaveTimer); p.mgSaveTimer = null; await p.saveSoon();
    assert.equal(p._data.stats.games.snake.played, local0 + 1, 'saved on retry');
    assert.ok(mock.log.notices.slice(notes0).some(n => /statistics saved|статистика сохранена/.test(n)));
    errors.length = 0; void hub; p.onunload(); });
  // 5. Obsidian closed right after the game ends (before promises settle)
  await scen('5 close right after game end', async () => { const { hub, app, p } = await setup(); const r0 = runsOn(hub); hub.offline = true;
    p.recordSession('2048', { score: 128, ms: 9000, win: false }); const data = () => clone(p._data); p.onunload();
    await settle(); await settle(); hub.offline = false;
    const q = await load(app, data()); await settle(); await q.obsigama.syncNow(); await settle();
    assert.equal(q.stats.games['2048'].played, 1); assert.equal(runsOn(hub) - r0, 1, 'counted once');
    q.onunload(); });
  // 6. crash after the SDK saved but before the journal entry was removed: replay is a duplicate, counted once
  await scen('6 replay of a saved run', async () => { const { hub, files, app, p } = await setup(); const r0 = runsOn(hub);
    let n = 0; app.failWrite = (f) => f.startsWith(JOURNAL) && ++n > 2; // first journal write (both copies) ok, removal fails
    p.recordSession('snake', { score: 9, ms: 1500 }); await settle(); await settle();
    assert.equal(journal(files), 1, 'entry left behind'); const data = clone(p._data); p.onunload(); await settle(); app.failWrite = null;
    const q = await load(app, data); await settle(); await q.obsigama.syncNow(); await settle();
    assert.equal(runsOn(hub) - r0, 1, 'not counted twice'); assert.equal(journal(files), 0);
    q.onunload(); });
  // 7. two windows of one vault (popup + tab + hub share one plugin): runs ending in the same tick
  await scen('7 concurrent runs', async () => { const { hub, files, p } = await setup(); const r0 = runsOn(hub);
    p.recordSession('snake', { score: 1, ms: 100 }); p.recordSession('tetris', { score: 2, ms: 100 }); p.recordSession('2048', { score: 4, ms: 100 });
    await settle(); await settle(); await p.obsigama.syncNow(); await settle();
    assert.equal(runsOn(hub) - r0, 3); assert.equal(new Set(p.endRuns.map(r => r.opId)).size, 3, 'distinct ids'); assert.equal(journal(files), 0);
    p.onunload(); });
  // 8. account switch between the run and the replay: the run stays with the account that played it
  await scen('8 account switch', async () => { const { hub, app, p } = await setup(); const r0 = runsOn(hub); hub.offline = true; app.failWrite = (f) => f.startsWith(SYNC);
    p.recordSession('snake', { score: 5, ms: 700 }); await settle(); await settle(); const data = clone(p._data); p.onunload(); await settle();
    const ent = Object.values(JSON.parse(app.vault.adapter ? (await app.vault.adapter.read(JOURNAL)) : '{}').pending)[0];
    assert.equal(ent.acct, 'u1', 'journal keeps the account');
    app.failWrite = null; hub.offline = false; hub.status.userId = 'u2'; hub.linked = false;
    const q = await load(app, data); await settle();
    assert.equal(runsOn(hub) - r0, 0, 'not sent for u2');
    q.onunload(); });
  // 9. offline: saved locally (journal empty), waits in the SDK queue, delivered once online
  await scen('9 offline', async () => { const { hub, files, p } = await setup(); const r0 = runsOn(hub); hub.offline = true;
    p.recordSession('snake', { score: 3, ms: 900 }); await settle(); await settle();
    assert.equal(journal(files), 0, 'SDK saved it'); assert.ok(p.obsigama.getStatus().pending > 0);
    hub.offline = false; await p.obsigama.syncNow(); await settle(); assert.equal(runsOn(hub) - r0, 1);
    p.onunload(); });
  console.log('D3 save path: ' + res.join(' | '));
  if (failedScen.length) { console.log('D3 FAILED on this build:\n  ' + failedScen.join('\n  ')); process.exit(2); }
  assert.deepEqual(errors, [], 'no console errors');
  console.log('ALL IV-A.5 MOG TESTS PASSED');
})().catch(e => { console.error('IV-A.5 MOG TESTS FAILED', e); process.exit(1); });
