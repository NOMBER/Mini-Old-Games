'use strict';
// Optional OBSIGAMA sync (off by default). Thin wrapper around the bundled @obsigama/sdk
// (src/obsigama/sdk, MIT). The game itself makes no network requests: the SDK hands results to the
// locally installed OBSIGAMA plugin, if any. Every call here is wrapped so the game never breaks.
const { Notice, Setting } = require('obsidian');
const { SClient, addConnectSetting, pluginFileStorage } = require('./sdk/index');
const manifest = require('./obsigama-manifest.json');

// Totals accumulated before the SDK existed (backfill). Idempotent: the SDK keeps maxima.
function totals(stats) {
  const out = { runs: 0, playtime_ms: 0, wins: 0 }, best = {};
  for (const [id, g] of Object.entries((stats && stats.games) || {})) {
    if (!g || !g.played) continue;
    out[id + '.runs'] = g.played; out[id + '.best'] = g.best || 0; out[id + '.wins'] = g.wins || 0;
    out.runs += g.played; out.playtime_ms += g.totalTime || 0; out.wins += g.wins || 0;
    if (g.best > 0) best[id] = g.best;
  }
  return { stats: out, best, achievements: (stats && stats.ach) || {} };
}

// Finished sessions waiting for a confirmed SDK write (Stage IV-A.5D). Small local journal next to the SDK file:
// the complete result is written here first (with a stable operation id, its time and its account), then handed to the
// SDK, and removed once the SDK confirmed its own write. After a crash or a failed write the same result is handed
// over again (same id: the SDK and the server count it once). data.json keeps its format.
const journals = new WeakMap();
function journalFor(client) { return journals.get(client) || null; }
function makeJournal(plugin) {
  const store = pluginFileStorage(plugin, 'obsigama-sessions.json');
  const j = { store, pending: {}, accounts: {}, chain: Promise.resolve(), lastError: null };
  j.save = () => {
    const copy = JSON.parse(JSON.stringify({ v: 1, pending: j.pending, accounts: j.accounts }));
    const w = j.chain.then(() => store.save(copy));
    j.chain = w.then(() => { j.lastError = null; }, (e) => { j.lastError = String((e && e.message) || e); });
    return w;
  };
  return j;
}

async function initObsigama(plugin) {
  try {
    const client = await SClient.create({ plugin, manifest });
    const j = makeJournal(plugin);
    try {
      const raw = await j.store.load();
      if (raw && raw.v === 1 && raw.pending && typeof raw.pending === 'object') j.pending = raw.pending;
      if (raw && raw.v === 1 && raw.accounts && typeof raw.accounts === 'object') j.accounts = raw.accounts;
    } catch (e) { console.warn('[mini-games] OBSIGAMA session journal could not be read', e); }
    journals.set(client, j);
    // results journaled before a crash or a failed write go to the SDK first (same id, same data)
    await retryPending(client);
    try { client.importTotals(totals(plugin.stats)); } catch (e) { console.warn('[mini-games] OBSIGAMA backfill failed', e); }
    client.on('badge', (b) => {
      try { new Notice((plugin.settings && plugin.settings.language === 'ru' ? 'Значок OBSIGAMA: ' : 'OBSIGAMA badge: ') + b.name, 6000); } catch (e) { /* */ }
    });
    return client;
  } catch (e) { console.warn('[mini-games] OBSIGAMA SDK init failed', e); return null; }
}

async function complete(client, id) {
  const j = journalFor(client);
  const p = j && j.pending[id];
  if (!p) return false;
  const r = await client.endRun({ opId: id, at: p.at, acct: p.acct, durationMs: p.durationMs, stats: p.stats, scores: p.scores, achievements: p.achievements });
  if (r && r.saved) {
    delete j.pending[id];
    await j.save().catch(() => {}); // if this fails the entry is repeated later: a duplicate, never a second count
    return true;
  }
  if (r && r.conflict) console.warn('[mini-games] OBSIGAMA: a different result was already stored for ' + id);
  return false;
}
function retryPending(client) {
  const j = journalFor(client);
  if (!j) return Promise.resolve();
  return Promise.all(Object.keys(j.pending).map((id) => complete(client, id).catch((e) => { console.warn('[mini-games] OBSIGAMA retry', e); return false; }))).then(() => undefined);
}

// One finished or abandoned run = one operation (called only from MiniGamesPlugin.recordSession).
// Returns a promise: true once the SDK confirmed the result on disk.
function accountAchievements(j, acct, gameId, r, at, ctx) {
  if (!j || !acct || !ctx || !ctx.engine || !ctx.recordSession || !ctx.emptyStats || !ctx.game) return null;
  try {
    if (!j.accounts[acct] || typeof j.accounts[acct] !== 'object') {
      j.accounts[acct] = ctx.emptyStats(ctx.games || [ctx.game], at);
    }
    const as = j.accounts[acct];
    if (!as.games || typeof as.games !== 'object') as.games = {};
    if (!as.games[gameId]) as.games[gameId] = ctx.emptyStats([ctx.game], at).games[gameId];
    ctx.recordSession(as, ctx.game, r, ctx.now || at);
    return ctx.engine.onSession(as, gameId, r, ctx.now || at);
  } catch (e) {
    console.warn('[mini-games] OBSIGAMA per-account achievement check failed', e);
    return null;
  }
}

function sendSession(client, gameId, r, fresh, ctx) {
  if (!client) return Promise.resolve(false);
  try {
    r = r || {};
    const score = Math.max(0, Math.round(r.score || 0)), ms = Math.max(0, Math.round(r.ms || 0)), win = r.win === true ? 1 : 0;
    const j = journalFor(client);
    const at = Date.now();
    let acct = null;
    if (j) { try { acct = client.accountForNewEvents(); } catch (e) { acct = null; } }
    // Stage IV-A.7: evaluate achievements on the active account's own play so account B can earn an achievement
    // account A already unlocked on this device, without inheriting any of account A's stats.
    const acctFresh = accountAchievements(j, acct, gameId, r, at, ctx);
    const achList = (acctFresh != null ? acctFresh : (fresh || [])).map((a) => a.id);
    const result = {
      durationMs: ms,
      stats: { runs: 1, playtime_ms: ms, wins: win, [gameId + '.runs']: 1, [gameId + '.best']: score, [gameId + '.wins']: win },
      scores: score > 0 ? { [gameId]: score } : {},
      achievements: achList
    };
    if (!j) { // a client made without initObsigama (tests): one plain call, as before
      const p = client.endRun(result);
      if (p && typeof p.catch === 'function') p.catch((e) => console.warn('[mini-games] OBSIGAMA endRun failed', e));
      return Promise.resolve(p).then((x) => !!(x && x.saved), () => false);
    }
    const id = 'mog:' + gameId + ':' + at.toString(36) + ':' + Math.random().toString(36).slice(2, 10);
    j.pending[id] = Object.assign({ game: gameId, at, acct }, result);
    return j.save().then(
      () => complete(client, id).then((ok) => { if (!ok) scheduleRetry(client); return ok; }),
      (e) => { console.warn('[mini-games] OBSIGAMA session journal write failed; retried later', e); scheduleRetry(client); return false; }
    ).then((ok) => { void retryOthers(client, id); return ok; }, (e) => { console.warn('[mini-games] OBSIGAMA endRun failed', e); return false; });
  } catch (e) { console.warn('[mini-games] OBSIGAMA endRun failed', e); return Promise.resolve(false); }
}
// other entries that waited (earlier failures) get another try after each new session
function retryOthers(client, except) {
  const j = journalFor(client);
  if (!j) return Promise.resolve();
  const ids = Object.keys(j.pending).filter((id) => id !== except);
  if (!ids.length) return Promise.resolve();
  return j.save().then(() => Promise.all(ids.map((id) => complete(client, id).catch(() => false))), () => undefined).then(() => undefined);
}
const timers = new WeakMap();
function scheduleRetry(client) {
  if (timers.get(client)) return;
  try {
    const h = setTimeout(() => { timers.delete(client); const j = journalFor(client); if (!j) return;
      j.save().then(() => retryPending(client)).then(() => { if (Object.keys(j.pending).length) scheduleRetry(client); }, () => scheduleRetry(client)); }, 30000);
    timers.set(client, h);
  } catch (e) { /* no timers */ }
}
function shutdown(client) { const h = client && timers.get(client); if (h) { clearTimeout(h); timers.delete(client); } }
function pendingSessions(client) { const j = journalFor(client); return j ? Object.keys(j.pending).length : 0; }

/**
 * One aggregate OBSIGAMA status for the Achievements tab header (Stage IV-A.6I). The SDK knows the sync state of all
 * results together, not per achievement, so no achievement gets its own "synced" mark.
 *   null       sync is off (nothing shown)
 *   'signin'   OBSIGAMA missing, not configured or signed out: nothing can be synced now
 *   'connect'  signed in, but this game is not allowed for the account yet (or was denied)
 *   'pending'  results wait (offline, queued, unassigned, sending)
 *   'error'    the last attempt failed, will retry
 *   'partial'  everything queued is sent, but this device has achievements/progress not in the account
 *              (earned before connecting or under another account; "Import local progress" in settings)
 *   'synced'   everything of this device that belongs to the account is with OBSIGAMA
 */
function achSyncState(client) {
  try {
    if (!client || !client.isConnectEnabled()) return null;
    const s = client.getStatus();
    if (s.state === 'no-platform' || s.state === 'not-configured' || s.state === 'signed-out') return 'signin';
    if (s.state === 'needs-link' || s.state === 'link-denied') return 'connect';
    if (pendingSessions(client) > 0 || s.unassigned > 0) return 'pending';
    if (s.state === 'error') return 'error';
    if (s.state === 'synced') return s.importable > 0 ? 'partial' : 'synced';
    return 'pending';
  } catch (e) { return null; }
}

function addSettings(containerEl, client, lang) {
  if (!client) return null;
  try {
    new Setting(containerEl).setName('OBSIGAMA').setHeading();
    return addConnectSetting(containerEl, client, Setting, { lang: lang === 'ru' ? 'ru' : 'en' });
  } catch (e) { console.warn('[mini-games] OBSIGAMA settings failed', e); return null; }
}

module.exports = { initObsigama, sendSession, addSettings, totals, manifest, retryPending, pendingSessions, achSyncState, shutdown };
