import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { parseArgs } from '../bin/cli.mjs';
import { buildModelCatalog, isValidPoolSlug, writeModelCatalog } from '../sidecars/agy-lens/lib/catalog.mjs';
import { CACHE_VERSION, findSubagentDbs, findSubagentSources, scan } from '../sidecars/agy-lens/lib/history.mjs';
import { encodeVarint, writeJsonAtomic } from '../sidecars/agy-lens/lib/pb.mjs';
import { fetchHttpsJson } from '../sidecars/agy-lens/lib/pricing.mjs';
import {
  lsRequest,
  mergeQuotaObservation,
  normalizeQuotaCycles,
  parseQuotaSummary,
  recordQuotaCycles,
} from '../sidecars/agy-lens/lib/quota.mjs';
import { readShareAsset } from '../sidecars/agy-lens/lib/share-assets.mjs';
import { installReleaseUpdate } from '../sidecars/agy-lens/lib/updater.mjs';
import { readJsonDurable } from '../sidecars/agy-lens/lib/vault.mjs';
import {
  conversationRequest,
  isPoolActivelyRunning,
  isPoolPendingStart,
  loadWakeState,
  setPoolAutoWake,
  wakePoolCycle,
} from '../sidecars/agy-lens/lib/wake.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'agy-lens-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t, changes) {
  for (const [key, value] of Object.entries(changes)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function mockFs(t, name, fn) {
  const mock = t.mock.method(fs, name, fn);
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

for (const rpc of [lsRequest, conversationRequest]) {
  test(`${rpc.name} settles on an interrupted response or request`, async (t) => {
    setEnv(t, { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1234', ANTIGRAVITY_CSRF_TOKEN: 'test' });
    let req, res;
    t.mock.method(http, 'request', (_options, receive) => {
      res = Object.assign(new EventEmitter(), { statusCode: 200 });
      req = Object.assign(new EventEmitter(), { end: () => receive(res), destroy() {} });
      return req;
    });
    for (const event of ['aborted', 'close', 'request close']) {
      const pending = rpc('Test', {});
      res.emit('data', Buffer.from('{'));
      if (event === 'request close') req.emit('close');
      else res.emit(event);
      // A missing event handler must fail the assertion without hanging the suite.
      await assert.rejects(Promise.race([pending, new Promise((r) => setImmediate(r))]), /abort|clos/i);
    }
  });

  test(`${rpc.name} requires opt-in before opening a non-loopback connection`, async (t) => {
    setEnv(t, {
      ANTIGRAVITY_LS_ADDRESS: 'http://remote.invalid', ANTIGRAVITY_CSRF_TOKEN: 'test', AGY_LENS_ALLOW_REMOTE_LS: undefined,
    });
    const transport = t.mock.method(http, 'request', () => { throw new Error('transport reached'); });
    await assert.rejects(rpc('Test', {}), /loopback/i);
    assert.equal(transport.mock.callCount(), 0);
    process.env.AGY_LENS_ALLOW_REMOTE_LS = '1';
    await assert.rejects(rpc('Test', {}), /transport reached/);
  });
}

test('reserved pool names cannot change Object.prototype', () => {
  const before = Object.getOwnPropertyDescriptor(Object.prototype, 'auto');
  try {
    assert.throws(() => setPoolAutoWake(null, '__proto__', true), /invalid quota pool/i);
    assert.deepEqual(Object.getOwnPropertyDescriptor(Object.prototype, 'auto'), before);
    for (const slug of ['__proto__', 'constructor', 'prototype']) assert.equal(isValidPoolSlug(slug), false);
  } finally {
    if (before) Object.defineProperty(Object.prototype, 'auto', before);
    else delete Object.prototype.auto;
  }
});

test('auto-wake configuration reports write failures', (t) => {
  const file = join(tempDir(t), 'file');
  fs.writeFileSync(file, '');
  assert.throws(() => setPoolAutoWake(join(file, 'wake.json'), 'gemini', true));
});

const pendingQuota = { pools: [{
  category: 'gemini', models: [{ id: 'flash' }], limits: [{ kind: 'weekly', remaining_fraction: 1 }],
}] };

for (const skipped of ['disabled', 'latched', 'cooldown']) {
  test(`wake re-checks ${skipped} after quota refresh, before any RPC or state write`, async (t) => {
    const file = join(tempDir(t), 'wake.json');
    const state = setPoolAutoWake(file, 'gemini', true);
    const now = Date.now();
    const rpc = t.mock.fn(() => ({}));
    const persist = t.mock.fn();
    const result = await wakePoolCycle({
      poolCategory: 'gemini', wakeStatePath: file, nowFn: () => now, requestFn: rpc, writeStateFn: persist,
      refreshQuota: async (force) => {
        assert.equal(force, true);
        if (skipped === 'disabled') state.pools.gemini.auto = false;
        if (skipped === 'latched') state.pools.gemini.pending_latched = true;
        if (skipped === 'cooldown') state.pools.gemini.last_attempt_at = new Date(now - 1).toISOString();
        writeJsonAtomic(file, state);
        return pendingQuota;
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.skipped, skipped);
    assert.equal(rpc.mock.callCount(), 0);
    assert.equal(persist.mock.callCount(), 0);
  });
}

test('a successful create response without a conversation ID records only a failed attempt', async (t) => {
  const file = join(tempDir(t), 'wake.json');
  setPoolAutoWake(file, 'gemini', true);
  const rpc = t.mock.fn(() => ({}));
  const result = await wakePoolCycle({ poolCategory: 'gemini', wakeStatePath: file, quotaResult: pendingQuota, requestFn: rpc });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'missing_conversation_id');
  assert.deepEqual(rpc.mock.calls.map((c) => c.arguments[0]), ['CreateConversation']);
  const entry = loadWakeState(file).pools.gemini;
  assert.ok(entry.last_error);
  assert.ok(entry.last_attempt_at);
  assert.equal(entry.last_success_at, null);
});

test('out-of-range protobuf quota timestamps become null', () => {
  const { weekly } = parseQuotaSummary({ buckets: [{
    bucketId: 'gemini-weekly', remainingFraction: 1, resetTime: { seconds: 1e16, nanos: 0 },
  }] });
  assert.equal(weekly.gemini.reset_time, null);
});

test('invalid HTTPS redirects reject the pricing request', async (t) => {
  const req = new EventEmitter();
  let receive;
  t.mock.method(https, 'get', (_url, _options, cb) => { receive = cb; return req; });
  const pending = fetchHttpsJson('https://pricing.invalid/');
  try {
    receive({ statusCode: 302, headers: { location: 'https://[' }, resume() {} });
    await assert.rejects(Promise.race([pending, new Promise((r) => setImmediate(r))]), /invalid.*url/i);
  } finally {
    pending.catch(() => {});
    req.emit('error', new Error('fixture closed'));
  }
});

test('pricing destroys the redirect response and the non-2xx response at its destination', async (t) => {
  let receive;
  t.mock.method(https, 'get', (_url, _options, cb) => { receive = cb; return new EventEmitter(); });
  const pending = fetchHttpsJson('https://pricing.invalid/');
  const redirect = { statusCode: 302, headers: { location: '/next' }, destroy: t.mock.fn(), resume() {} };
  const unavailable = { statusCode: 503, headers: {}, destroy: t.mock.fn(), resume() {} };
  receive(redirect);
  receive(unavailable);
  await assert.rejects(pending, /HTTP 503/);
  assert.equal(redirect.destroy.mock.callCount(), 1);
  assert.equal(unavailable.destroy.mock.callCount(), 1);
});

test('model catalog preserves an identical file across cold and warm writes', (t) => {
  const file = join(tempDir(t), 'model-catalog.json');
  const models = { models: { flash: { maxTokens: 100 } } };
  const catalog = buildModelCatalog(models);
  const formatted = JSON.stringify(catalog, null, 2) + '\n';
  fs.writeFileSync(file, formatted);
  fs.utimesSync(file, 1000, 1000);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(writeModelCatalog(file, models), catalog);
    assert.equal(fs.readFileSync(file, 'utf8'), formatted);
  }
  fs.writeFileSync(file, formatted.replace('100', '101'));
  fs.utimesSync(file, 1000, 1000);
  writeModelCatalog(file, models);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), catalog);
  models.models.flash.maxTokens = 200;
  writeModelCatalog(file, models);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).flash.maxTokens, 200);
});

test('model catalog corrects a competing replacement made immediately after its own rename', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'model-catalog.json');
  const other = join(dir, 'other.json');
  const models = { models: { flash: { maxTokens: 100 } } };
  fs.writeFileSync(other, '{"flash":{"maxTokens":200}}');
  const rename = fs.renameSync;
  mockFs(t, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === file && fs.existsSync(other)) rename(other, file);
  });
  writeModelCatalog(file, models);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).flash.maxTokens, 200);
  writeModelCatalog(file, models);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), buildModelCatalog(models));
});

test('cleanup removes only expired managed temps and keeps five quarantines per target', async (t) => {
  const dir = tempDir(t);
  setEnv(t, { CONTEXT_PANEL_NO_SERVER: '1' });
  const { cleanDataDir } = await import('../sidecars/agy-lens/main.mjs');
  const nowMs = Date.UTC(2026, 0, 1);
  const cutoff = (nowMs - 3600_000) / 1000;
  const write = (name, mtime) => {
    const path = join(dir, name);
    fs.writeFileSync(path, '');
    fs.utimesSync(path, mtime, mtime);
  };
  const keep = ['unrelated.tmp', 'history-cache.json.tmp',
    'history-cache.jsonx.1.tmp', 'history-cache.json.bak1', 'update-cache.json.1.tmp'];
  for (const name of keep) write(name, cutoff - 1);
  write('quota-wake.json.boundary.tmp', cutoff);
  keep.push('quota-wake.json.boundary.tmp');
  write('history-cache.json.123.456.tmp', cutoff - 1);

  // The first five are newest by quarantine time. The legacy name has a recent ctime.
  const suffixes = ['legacy', '20000105000000', '20000104000000', '20000103000000',
    '20000102000000.10', '20000102000000.2', '20000101000000'];
  for (const base of ['history-cache.json', 'usage-ledger.json', 'other.json']) {
    for (const [i, suffix] of suffixes.entries()) {
      const name = `${base}.corrupt-${suffix}`;
      write(name, 1000 + i); // Original mtimes put the oldest quarantines first.
      if (base === 'other.json' || i < 5) keep.push(name);
    }
  }
  await cleanDataDir(dir, nowMs);
  assert.deepEqual(fs.readdirSync(dir).sort(), keep.sort());
});

test('failed atomic rename leaves the primary JSON intact and removes the temporary file', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'state.json');
  fs.writeFileSync(file, '{"old":true}');
  mockFs(t, 'renameSync', () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
  assert.throws(() => writeJsonAtomic(file, { old: false }), { code: 'EBUSY' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"old":true}');
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
});

test('EACCES on the primary uses the backup without quarantining the primary', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'state.json');
  fs.writeFileSync(file, '1');
  fs.writeFileSync(file + '.bak1', '2');
  const read = fs.readFileSync;
  mockFs(t, 'readFileSync', (path, ...args) => {
    if (path === file) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
    return read(path, ...args);
  });
  assert.deepEqual(readJsonDurable(file), { data: 2, source: 'bak1', recovered: true });
  assert.equal(read(file, 'utf8'), '1');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['state.json', 'state.json.bak1']);
});

// A stored ZIP exercises checksum verification, extraction and the real install plan.
function releaseZip(files) {
  const locals = [];
  const records = [];
  const entries = Object.entries(files);
  let offset = 0;
  for (const [rel, content] of entries) {
    const name = Buffer.from('agy-lens/' + rel);
    const data = Buffer.from(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    local.copy(record, 6, 4, 28);
    record.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    records.push(record, name);
    offset += local.length + name.length + data.length;
  }
  const central = Buffer.concat(records);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

function updateFixture(t) {
  const rootDir = tempDir(t);
  const sidecar = 'sidecars/agy-lens/';
  fs.mkdirSync(join(rootDir, sidecar, 'lib'), { recursive: true });
  fs.writeFileSync(join(rootDir, 'plugin.json'), '{"version":"1.0.0"}');
  fs.writeFileSync(join(rootDir, sidecar, 'main.mjs'), 'original main');
  const files = {
    'plugin.json': '{"name":"agy-lens","version":"2.0.0"}', 'package.json': '{}',
    [sidecar + 'sidecar.json']: '{}', [sidecar + 'main.mjs']: 'new main', [sidecar + 'web/index.html']: '',
    [sidecar + 'web/app.js']: '', [sidecar + 'lib/Model.mjs']: 'new model',
  };
  const zip = releaseZip(files);
  const sums = Buffer.from(createHash('sha256').update(zip).digest('hex') + '  agy-lens-v2.0.0.zip');
  setEnv(t, { AGY_LENS_NO_SELF_UPDATE: undefined });
  return {
    rootDir, dataDir: join(rootDir, 'data'), updateCachePath: null, targetVersion: '2.0.0',
    fetchBuffer: async (url) => url.endsWith('.zip') ? zip : sums,
  };
}

test('an incomplete rollback keeps a recoverable backup and reports its path', async (t) => {
  const options = updateFixture(t);
  const main = 'sidecars/agy-lens/main.mjs';
  const copy = fs.copyFileSync;
  mockFs(t, 'copyFileSync', (from, to) => {
    if (to === join(options.rootDir, main)) throw new Error('restore denied');
    return copy(from, to);
  });
  await assert.rejects(installReleaseUpdate({
    ...options,
    writeFile(dest, data, _seq, rel) {
      if (rel === 'plugin.json') throw new Error('install interrupted');
      fs.mkdirSync(dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
    },
  }), (err) => {
    const backups = fs.readdirSync(options.dataDir);
    assert.equal(backups.length, 1);
    const backup = join(options.dataDir, backups[0]);
    assert.ok(err.message.includes(backup));
    assert.match(err.message, /install interrupted/);
    assert.equal(fs.readFileSync(join(backup, main), 'utf8'), 'original main');
    assert.equal(fs.existsSync(join(options.rootDir, 'package.json')), false);
    return true;
  });
});

test('Windows case-only replacements survive obsolete-file cleanup', { skip: process.platform !== 'win32' }, async (t) => {
  const options = updateFixture(t);
  const lib = join(options.rootDir, 'sidecars/agy-lens/lib');
  fs.writeFileSync(join(lib, 'model.mjs'), 'old model');
  fs.writeFileSync(join(lib, 'obsolete.mjs'), 'obsolete');
  const result = await installReleaseUpdate(options);
  assert.equal(fs.readFileSync(join(lib, 'Model.mjs'), 'utf8'), 'new model');
  assert.equal(fs.existsSync(join(lib, 'obsolete.mjs')), false);
  assert.equal(result.files_removed, 1);
  assert.deepEqual(fs.readdirSync(options.dataDir), []);
});

test('share art accepts files inside its root and blocks traversal, directories and escaping links', (t) => {
  const dir = tempDir(t);
  const art = join(dir, 'art');
  const outside = join(dir, 'art-other');
  fs.mkdirSync(join(art, 'arenas', 'directory.png'), { recursive: true });
  fs.mkdirSync(join(art, 'characters'));
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, 'idle.png'), 'outside');
  fs.writeFileSync(join(art, 'arenas', 'ok.png'), 'inside');
  const link = join(art, 'characters', 'linked');
  try {
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    // Some Windows sandboxes deny even junctions. Supply the same realpath result.
    fs.mkdirSync(link);
    fs.copyFileSync(join(outside, 'idle.png'), join(link, 'idle.png'));
    const realpath = fs.realpathSync;
    mockFs(t, 'realpathSync', (p) => realpath(p === join(link, 'idle.png') ? join(outside, 'idle.png') : p));
  }
  assert.equal(readShareAsset(art, 'arenas/ok.png').data, Buffer.from('inside').toString('base64'));
  for (const path of ['../art-other/idle.png', 'characters/linked/idle.png', 'arenas/directory.png']) {
    assert.ok(readShareAsset(art, path).error, path);
  }
});

test('--days clamps safe integers and rejects unsafe or fractional inputs', () => {
  assert.equal(parseArgs(['--days=0']).days, 1);
  assert.equal(parseArgs(['--days', '-3']).days, 1);
  assert.equal(parseArgs(['--days', '3651']).days, 3650);
  for (const value of ['9007199254740992', '1.5', 'Infinity']) assert.throws(() => parseArgs(['--days', value]));
});

test('history ignores malformed archived rows and keeps valid usage', async (t) => {
  const dir = tempDir(t);
  setEnv(t, { ANTIGRAVITY_GEMINI_DIR: dir });
  const cachePath = join(dir, 'cache.json');
  const dbs = { [join(dir, 'child.db')]: { archived: true, calls: [null, 42, {}, [1000, 'model', 7, 3, 0, 0]] } };
  writeJsonAtomic(cachePath, { version: CACHE_VERSION, dbs });
  const { totals } = await scan([[dir, 'desktop']], { cachePath, days: 1 });
  assert.equal(totals.all.calls, 1);
  assert.equal(totals.all.input, 7);
});

test('history skips a full-hit cache write and persists changed parent metadata on a hit', async (t) => {
  const dir = tempDir(t);
  setEnv(t, { ANTIGRAVITY_GEMINI_DIR: dir });
  const root = join(dir, 'conversations');
  fs.mkdirSync(root);
  const child = join(root, 'child.db');
  new DatabaseSync(child).close();
  const roots = [[root, 'desktop']];
  const cachePath = join(dir, 'history-cache.json');
  const options = { cachePath, stats: {}, days: 1 };
  await scan(roots, options);
  assert.equal(options.stats.misses, 1);
  fs.utimesSync(cachePath, 1000, 1000);
  const stamp = fs.statSync(cachePath).mtimeMs;
  await scan(roots, options);
  assert.equal(options.stats.hits, 1);
  assert.equal(options.stats.misses, 0);
  assert.equal(fs.statSync(cachePath).mtimeMs, stamp);

  const summary = new DatabaseSync(join(dir, 'conversation_summaries.db'));
  try {
    summary.exec("CREATE TABLE conversation_summaries (conversation_id, parent_conversation_id); INSERT INTO conversation_summaries VALUES ('child', 'parent')");
  } finally { summary.close(); }
  await scan(roots, options);
  assert.equal(options.stats.hits, 1);
  assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).dbs[child].parent, 'parent');
});

test('history persists richer vault usage in an existing archive with identical metadata', async (t) => {
  const dir = tempDir(t);
  setEnv(t, { ANTIGRAVITY_GEMINI_DIR: dir });
  const key = join(dir, 'deleted.db');
  const cachePath = join(dir, 'history-cache.json');
  const vaultPath = join(dir, 'usage-ledger.json');
  const scanArchive = () => scan([[dir, 'desktop']], { cachePath, vaultPath, days: 1 });
  const entry = (calls, input, bucket = 900) => ({
    title: 'Deleted', archived: true, bucket_sec: bucket, calls: [[120, 'model', input, 0, 0, 0, calls, 0]],
  });
  writeJsonAtomic(cachePath, { version: CACHE_VERSION, dbs: { [key]: entry(1, 10) } });
  const finer = entry(2, 20, 60);
  const split = { ...finer, calls: [[60, 'model', 10, 0, 0, 0, 1, 0], [120, 'model', 10, 0, 0, 0, 1, 0]] };
  for (const richer of [entry(2, 10), entry(2, 20), finer, split]) {
    writeJsonAtomic(vaultPath, { version: 1, convs: { [key]: richer } });
    await scanArchive();
    assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, 'utf8')).dbs[key], richer);
  }
  fs.utimesSync(cachePath, 1000, 1000);
  const stamp = fs.statSync(cachePath).mtimeMs;
  await scanArchive();
  assert.equal(fs.statSync(cachePath).mtimeMs, stamp);
});

test('history merges a vault published by another process after the initial read', async (t) => {
  const dir = tempDir(t);
  setEnv(t, { ANTIGRAVITY_GEMINI_DIR: dir });
  const cachePath = join(dir, 'history-cache.json');
  const vaultPath = join(dir, 'usage-ledger.json');
  const staged = join(dir, 'external-ledger.json');
  const local = join(dir, 'local.db');
  const external = join(dir, 'external.db');
  const shared = join(dir, 'shared.db');
  const diskKey = process.platform === 'win32' ? shared.toUpperCase() : shared;
  const ours = { archived: true, title: 'From scan', calls: [[120, 'model', 7, 3, 0, 0, 1, 0]] };
  const theirs = { archived: true, agent: 'worker', calls: [[120, 'model', 9, 5, 0, 0, 2, 0]] };
  writeJsonAtomic(cachePath, { version: CACHE_VERSION, dbs: { [local]: ours, [shared]: ours } });
  writeJsonAtomic(vaultPath, { version: 1, convs: {} });
  writeJsonAtomic(staged, { version: 1, convs: { [external]: theirs, [diskKey]: theirs } });

  const read = fs.readFileSync;
  mockFs(t, 'readFileSync', (path, ...args) => {
    const contents = read(path, ...args);
    if (path === vaultPath && fs.existsSync(staged)) {
      execFileSync(process.execPath, ['-e', "require('node:fs').renameSync(process.argv[1], process.argv[2])", staged, vaultPath]);
    }
    return contents;
  });
  await scan([[dir, 'desktop']], { cachePath, vaultPath, days: 1 });
  const { convs } = JSON.parse(read(vaultPath, 'utf8'));
  assert.deepEqual(convs[external], theirs);
  assert.deepEqual(convs[local], ours);
  const sharedKeys = Object.keys(convs).filter((k) => k === shared || k === diskKey);
  assert.equal(sharedKeys.length, 1);
  assert.deepEqual(convs[sharedKeys[0]], { ...theirs, title: ours.title });
});

test('history writes a corrected input/output split with unchanged archive totals', async (t) => {
  const dir = tempDir(t);
  setEnv(t, { ANTIGRAVITY_GEMINI_DIR: dir });
  const key = join(dir, 'deleted.db');
  const cachePath = join(dir, 'history-cache.json');
  const vaultPath = join(dir, 'usage-ledger.json');
  const old = { archived: true, bucket_sec: 60, calls: [[120, 'model', 8, 2, 0, 0, 1, 0]] };
  const corrected = { ...old, calls: [[120, 'model', 2, 8, 0, 0, 1, 0]] };
  writeJsonAtomic(cachePath, { version: CACHE_VERSION, dbs: { [key]: old } });
  writeJsonAtomic(vaultPath, { version: 1, convs: { [key]: corrected } });
  await scan([[dir, 'desktop']], { cachePath, vaultPath, days: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, 'utf8')).dbs[key], corrected);
});

test('ancient cycle and segment starts keep the daily calendar within 3650 days', async () => {
  const now = new Date(2026, 0, 10, 12);
  const quotaCycles = { pools: { gemini: [{
    cycle_start: '2000-01-01T00:00:00Z', observed_at: now.toISOString(),
    reset_time: new Date(2026, 0, 11).toISOString(), remaining_fraction: 0.5,
  }] } };
  const { quota_scales } = await scan([], { days: 7, quotaCycles, now });
  const calendar = quota_scales.gemini.daily;
  assert.equal(calendar.at(-1).date, '2026-01-10');
  assert.ok(calendar.length <= 3650, `expanded to ${calendar.length} days`);
});

test('subagent index reuses unchanged sources and detects cache, summary DB and WAL changes', async (t) => {
  const dir = tempDir(t);
  setEnv(t, { ANTIGRAVITY_GEMINI_DIR: dir });
  const root = join(dir, 'conversations');
  fs.mkdirSync(root);
  const child = join(root, 'child.db');
  fs.writeFileSync(child, '');
  const cachePath = join(dir, 'history-cache.json');
  const dbs = { [child]: { calls: [[1000, 'model', 7, 3, 0, 0]] } };
  const writeCache = (model) => {
    writeJsonAtomic(cachePath, { version: CACHE_VERSION, dbs, enums: { 1: model } });
    fs.utimesSync(cachePath, 1000, 1000); // Same length and mtime across atomic replacements.
  };
  writeCache('one');
  let cacheReads = 0;
  const read = fs.readFileSync;
  mockFs(t, 'readFileSync', (path, ...args) => {
    if (path === cachePath) cacheReads++;
    return read(path, ...args);
  });
  const lookup = (id) => findSubagentSources([[root, 'desktop']], id, cachePath);
  const summary = new DatabaseSync(join(dir, 'conversation_summaries.db'));
  try {
    summary.exec("CREATE TABLE conversation_summaries (conversation_id, parent_conversation_id); INSERT INTO conversation_summaries VALUES ('child', 'parent')");
    const first = await lookup('parent');
    assert.deepEqual(first.dbPaths, [child]);
    assert.equal(cacheReads, 1);
    const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
    const parse = t.mock.method(JSON, 'parse');
    fs.unlinkSync(child);
    const warm = await lookup('parent');
    assert.deepEqual(warm.dbPaths, []);
    assert.deepEqual(warm.archivedEntries, [dbs[child]]);
    assert.equal(warm.sourceStamp, first.sourceStamp);
    await lookup('unrelated');
    assert.equal(cacheReads, 1);
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(parse.mock.callCount(), 0);

    writeCache('two');
    const changedCache = await lookup('parent');
    assert.notEqual(changedCache.sourceStamp, first.sourceStamp);
    assert.equal(changedCache.enums[1], 'two');

    summary.exec("CREATE TABLE conversation_parents (conversation_id, parent_id); INSERT INTO conversation_parents VALUES ('parent', 'grandparent')");
    const changedDb = await lookup('grandparent');
    assert.notEqual(changedDb.sourceStamp, changedCache.sourceStamp);
    assert.deepEqual(changedDb.archivedEntries, [dbs[child]]);

    summary.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    const beforeWal = await lookup('grandparent');
    summary.exec("UPDATE conversation_parents SET parent_id='another'");
    const changedWal = await lookup('another');
    assert.notEqual(changedWal.sourceStamp, beforeWal.sourceStamp);
    assert.deepEqual(changedWal.archivedEntries, [dbs[child]]);
  } finally { summary.close(); }
});

test('subagent lookup retries a locked summary with the same filesystem stamp', async (t) => {
  const dir = tempDir(t);
  const root = join(dir, 'conversations');
  fs.mkdirSync(root);
  const child = join(root, 'child.db');
  fs.writeFileSync(child, '');
  const lookup = () => findSubagentSources([[root, 'desktop']], 'parent');
  const summary = new DatabaseSync(join(dir, 'conversation_summaries.db'));
  try {
    summary.exec(`
      CREATE TABLE conversation_summaries (conversation_id);
      CREATE TABLE conversation_parents (conversation_id, parent_id);
      INSERT INTO conversation_parents VALUES ('child', 'parent');
      BEGIN EXCLUSIVE;
    `);
    const locked = await lookup();
    assert.deepEqual(locked.dbPaths, []);
    summary.exec('ROLLBACK');
    const recovered = await lookup();
    assert.equal(recovered.sourceStamp, locked.sourceStamp);
    assert.deepEqual(recovered.dbPaths, [child]);
    assert.equal(locked.incomplete, true);
    assert.equal(recovered.incomplete, false);
  } finally { summary.close(); }
});

test('subagent lookup retries an EACCES cache read with the same filesystem stamp', async (t) => {
  const dir = tempDir(t);
  const root = join(dir, 'conversations');
  const cachePath = join(dir, 'history-cache.json');
  const child = { archived: true, parent: 'parent', calls: [[120, 'model', 7, 3, 0, 0, 1, 0]] };
  writeJsonAtomic(cachePath, { version: CACHE_VERSION, dbs: { [join(root, 'child.db')]: child } });
  const read = fs.readFileSync;
  let cacheReads = 0;
  mockFs(t, 'readFileSync', (path, ...args) => {
    if (path === cachePath && ++cacheReads === 1) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
    return read(path, ...args);
  });
  const lookup = () => findSubagentSources([[root, 'desktop']], 'parent', cachePath);
  const denied = await lookup();
  const recovered = await lookup();
  assert.equal(recovered.sourceStamp, denied.sourceStamp);
  assert.deepEqual(denied.archivedEntries, []);
  assert.deepEqual(recovered.archivedEntries, [child]);
  assert.equal(denied.incomplete, true);
  assert.equal(recovered.incomplete, false);
  await lookup();
  assert.equal(cacheReads, 2);
});

test('subagent lookup accepts local slugs and ignores unsafe IDs from conversation summaries', async (t) => {
  const dir = tempDir(t);
  setEnv(t, { ANTIGRAVITY_GEMINI_DIR: dir });
  const root = join(dir, 'conversations');
  fs.mkdirSync(root);
  fs.writeFileSync(join(root, 'child-1.db'), '');
  fs.writeFileSync(join(dir, 'outside.db'), '');
  const db = new DatabaseSync(join(dir, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, parent_conversation_id TEXT)');
    const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)');
    for (const id of ['child-1', '../outside', '..\\outside']) insert.run(id, 'parent');
  } finally { db.close(); }
  assert.deepEqual(await findSubagentDbs([[root, 'desktop']], 'parent'), [join(root, 'child-1.db')]);
});

test('CLI summary and --db clean terminal text while --json retains the original model name', (t) => {
  const dir = tempDir(t);
  const conversations = join(dir, 'antigravity', 'conversations');
  fs.mkdirSync(conversations, { recursive: true });
  const file = join(conversations, 'example.db');
  const label = 'Test\x1b[31mModel\u009b0m\r\nName\x07';
  const field = (id, bytes) => Buffer.concat([encodeVarint(id * 8 + 2), encodeVarint(bytes.length), bytes]);
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE steps (idx, step_type, status, metadata, step_payload); CREATE TABLE gen_metadata (idx, data)');
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(field(1, field(21, Buffer.from(label))));
  } finally { db.close(); }
  const env = { ...process.env, ANTIGRAVITY_GEMINI_DIR: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: dir, ANTIGRAVITY_LS_ADDRESS: '' };
  const cli = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  assert.equal(JSON.parse(run('--json', '--db', file)).model, label);
  for (const args of [[], ['--db', file]]) {
    const output = run('--no-color', ...args);
    assert.match(output, /TestModel ?Name/);
    assert.doesNotMatch(output, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  }
});

test('sliding zero-usage reset_time collapses into one floating cycle until first consumption', () => {
  let ledger = mergeQuotaObservation(null, {
    fetched_at: '2026-12-01T06:08:00.000Z',
    weekly: { gemini: { remaining_fraction: 0.5, reset_time: '2026-12-08T06:08:20.000Z' } },
  }).ledger;

  // Early reset followed by 3 polls where reset_time slides forward by ~5m with 100% remaining
  for (const [fetchedAt, resetAt] of [
    ['2026-12-05T22:01:07.000Z', '2026-12-12T22:00:06.000Z'],
    ['2026-12-05T22:06:22.000Z', '2026-12-12T22:05:22.000Z'],
    ['2026-12-05T22:11:37.000Z', '2026-12-12T22:10:37.000Z'],
  ]) {
    ledger = mergeQuotaObservation(ledger, {
      fetched_at: fetchedAt,
      weekly: { gemini: { remaining_fraction: 1, reset_time: resetAt } },
    }).ledger;
  }

  assert.equal(ledger.pools.gemini.length, 2);
  assert.equal(ledger.pools.gemini[0].floating_reset, true);
  assert.equal(ledger.pools.gemini[0].reset_time, '2026-12-12T22:10:37.000Z');
  assert.equal(ledger.pools.gemini[1].ended_at, '2026-12-05T22:00:06.000Z');

  // First usage arrives with another slight reset_time shift -> locks the same cycle and clears floating_reset
  ledger = mergeQuotaObservation(ledger, {
    fetched_at: '2026-12-05T22:19:52.000Z',
    weekly: { gemini: { remaining_fraction: 0.998, reset_time: '2026-12-12T22:16:54.000Z' } },
  }).ledger;

  assert.equal(ledger.pools.gemini.length, 2);
  assert.equal(ledger.pools.gemini[0].floating_reset, undefined);
  assert.equal(ledger.pools.gemini[0].reset_time, '2026-12-12T22:16:54.000Z');
  assert.equal(ledger.pools.gemini[1].ended_at, '2026-12-05T22:00:06.000Z');
});

test('normalizeQuotaCycles prunes consecutive zero-usage phantom cycles but keeps genuinely expired ones', () => {
  const raw = {
    version: 2,
    pools: {
      gemini: [
        {
          reset_time: '2026-12-19T00:00:00.000Z',
          first_seen_at: '2026-12-12T00:05:00.000Z',
          observed_at: '2026-12-12T00:05:00.000Z',
          remaining_fraction: 0.95,
          used_fraction: 0.05,
        },
        // Genuinely expired zero-usage cycle: next.first_seen_at (Dec 12) >= cur.reset_time (Dec 11)
        {
          reset_time: '2026-12-11T00:00:00.000Z',
          first_seen_at: '2026-12-04T00:05:00.000Z',
          observed_at: '2026-12-04T00:05:00.000Z',
          remaining_fraction: 1,
          used_fraction: 0,
        },
        // Two 5-minute sliding phantom cycles inside Nov 25 -> Dec 2 window (expired before Dec 4)
        {
          reset_time: '2026-12-02T00:05:00.000Z',
          first_seen_at: '2026-11-25T00:06:00.000Z',
          observed_at: '2026-11-25T00:06:00.000Z',
          remaining_fraction: 1,
          used_fraction: 0,
        },
        {
          reset_time: '2026-12-02T00:00:00.000Z',
          first_seen_at: '2026-11-25T00:01:00.000Z',
          observed_at: '2026-11-25T00:01:00.000Z',
          remaining_fraction: 1,
          used_fraction: 0,
        },
      ],
    },
  };
  const norm = normalizeQuotaCycles(raw);
  assert.deepEqual(
    norm.pools.gemini.map((c) => c.reset_time),
    ['2026-12-19T00:00:00.000Z', '2026-12-11T00:00:00.000Z', '2026-12-02T00:05:00.000Z'],
  );
  assert.equal(norm.pools.gemini[2].floating_reset, true);
});

test('recordQuotaCycles persists healed ledger when phantom cycles are pruned', (t) => {
  const file = join(tempDir(t), 'quota-cycles.json');
  writeJsonAtomic(file, {
    version: 2,
    pools: {
      gemini: [
        {
          reset_time: '2026-12-12T22:05:22.000Z',
          first_seen_at: '2026-12-05T22:06:22.000Z',
          observed_at: '2026-12-05T22:06:22.000Z',
          remaining_fraction: 1,
          used_fraction: 0,
        },
        {
          reset_time: '2026-12-12T22:00:06.000Z',
          first_seen_at: '2026-12-05T22:01:07.000Z',
          observed_at: '2026-12-05T22:01:07.000Z',
          remaining_fraction: 1,
          used_fraction: 0,
        },
      ],
    },
  });
  recordQuotaCycles(file, {
    fetched_at: '2026-12-05T22:06:22.000Z',
    weekly: { gemini: { remaining_fraction: 1, reset_time: '2026-12-12T22:05:22.000Z' } },
  });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.pools.gemini.length, 1);
  assert.equal(saved.pools.gemini[0].floating_reset, true);
});

test('wake treats floating_reset pools as pending start and not actively running', () => {
  const floatingPool = {
    category: 'gemini',
    limits: [{ kind: 'weekly', remaining_fraction: 1, reset_time: '2026-12-12T22:05:22.000Z', floating_reset: true }],
  };
  assert.equal(isPoolPendingStart(floatingPool), true);
  assert.equal(isPoolActivelyRunning(floatingPool, Date.parse('2026-12-06T00:00:00.000Z')), false);
});
