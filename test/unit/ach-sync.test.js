'use strict';
// IV-A.6 I: one honest OBSIGAMA status for the Achievements tab (never "synced" when off or signed out).
const test = require('node:test'); const assert = require('node:assert');
const Module = require('module'); const orig = Module._load;
Module._load = function (req, ...rest) { if (req === 'obsidian') return { Setting: class {}, Notice: class {} }; return orig.call(this, req, ...rest); };
const path = require('path'); const os = require('os'); const fs = require('fs');
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mog-')), 'obsigama.cjs');
require('esbuild').buildSync({ entryPoints: [path.join(__dirname, '../../src/obsigama/index.js')], bundle: true, platform: 'node', format: 'cjs', external: ['obsidian'], outfile: out, logLevel: 'silent' });
const { achSyncState } = require(out);
Module._load = orig;
const client = (state, extra = {}, connect = true) => ({ isConnectEnabled: () => connect, getStatus: () => ({ state, pending: 0, unassigned: 0, importable: 0, ...extra }) });
test('achievement sync status: one aggregate state per account situation', () => {
  assert.equal(achSyncState(null), null);
  assert.equal(achSyncState(client('synced', {}, false)), null, 'sync off: nothing shown');
  for (const s of ['signed-out', 'not-configured', 'no-platform']) assert.equal(achSyncState(client(s)), 'signin', s);
  assert.equal(achSyncState(client('needs-link')), 'connect');
  assert.equal(achSyncState(client('link-denied')), 'connect');
  assert.equal(achSyncState(client('pending', { pending: 2 })), 'pending');
  assert.equal(achSyncState(client('platform-disabled')), 'pending', 'offline: waits');
  assert.equal(achSyncState(client('synced', { unassigned: 1 })), 'pending', 'unassigned results are not synced');
  assert.equal(achSyncState(client('error', { pending: 1 })), 'error');
  assert.equal(achSyncState(client('synced', { importable: 3 })), 'partial', 'local achievements not in the account');
  assert.equal(achSyncState(client('synced')), 'synced');
});

test('IV-A.7: account B gets none of A records/achievements without import, and can independently earn achievements A already earned', async () => {
  const { initObsigama, sendSession } = require(out);
  const { setup } = require('../../src/core/plugin-core');
  const { registry, engine } = setup(require('../../src/games/index'));
  const statsMod = require('../../src/core/stats');
  const files = new Map();
  const adapter = { async exists(n) { return files.has(n); }, async read(n) { return files.get(n); }, async write(n, d) { files.set(n, d); } };
  const st = { enabled: true, configured: true, signedIn: true, userId: 'uA', username: 'Alice', accountKey: 'srv:uA' };
  const links = new Set(); const sent = []; const listeners = new Set();
  const api = {
    protocol: 1, platformName: 'ObsiGama', features: ['batched-events', 'link-choices'],
    getStatus: () => ({ ...st }), onStatusChange: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    isLinked: (g) => links.has(st.accountKey + '|' + g),
    requestLink: async (req) => { links.add(st.accountKey + '|' + req.gameId); return { ok: true, userId: st.userId, importLocal: false, assignUnassigned: false }; },
    unlink: () => {}, openHub: () => {},
    submit: async (req) => {
      sent.push({ user: st.accountKey, events: JSON.parse(JSON.stringify(req.events)) });
      return { ok: true, results: req.events.map((e) => ({ idem: e.idem, status: 'accepted' })), unlocked: [], badges: [], stats: {} };
    },
  };
  const stats = statsMod.emptyStats(registry.list());
  const plugin = {
    app: { vault: { adapter, configDir: '.obsidian' }, plugins: { getPlugin: (id) => (id === 'obsigama' ? { api } : null) } },
    manifest: { id: 'good-old-games', dir: '.obsidian/plugins/good-old-games' },
    stats, settings: { language: 'en' }, register() {},
  };
  const c = await initObsigama(plugin);
  await c.setConnect(true);
  const play = async (gameId, r) => {
    const now = Date.now(); const g = registry.get(gameId);
    statsMod.recordSession(stats, g, r, now);
    const fresh = engine.onSession(stats, gameId, r, now);
    await sendSession(c, gameId, r, fresh, { game: g, engine, recordSession: statsMod.recordSession, emptyStats: statsMod.emptyStats, games: registry.list(), now });
    await c.syncNow();
  };
  for (let i = 0; i < 10; i++) await play('snake', { score: 30, ms: 5000, win: false });
  const aAchs = sent.filter((b) => b.user === 'srv:uA').flatMap((b) => b.events).filter((e) => e.type === 'achievement').map((e) => e.payload.id);
  assert.ok(aAchs.includes('first') && aAchs.includes('s10') && aAchs.includes('sn_score30'));

  // Switch to B without import
  Object.assign(st, { userId: 'uB', username: 'Bobby', accountKey: 'srv:uB' });
  listeners.forEach((cb) => cb());
  await c.syncNow();
  assert.equal(sent.filter((b) => b.user === 'srv:uB').length, 0, 'B receives nothing before playing');

  // B plays 1 Snake game (score 30) on the same device
  await play('snake', { score: 30, ms: 5000, win: false });
  const bAchs = sent.filter((b) => b.user === 'srv:uB').flatMap((b) => b.events).filter((e) => e.type === 'achievement').map((e) => e.payload.id);
  assert.ok(bAchs.includes('first'), 'B independently earns first');
  assert.ok(bAchs.includes('sn_score30'), 'B independently earns sn_score30');
  assert.ok(!bAchs.includes('s10'), 'B does not inherit A ten-session achievement');
  c.destroy();
});
