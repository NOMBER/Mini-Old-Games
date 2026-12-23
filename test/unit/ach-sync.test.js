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
