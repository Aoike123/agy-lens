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
import { isValidPoolSlug } from '../sidecars/agy-lens/lib/catalog.mjs';
import { CACHE_VERSION, findSubagentDbs, scan } from '../sidecars/agy-lens/lib/history.mjs';
import { encodeVarint, writeJsonAtomic } from '../sidecars/agy-lens/lib/pb.mjs';
import { fetchHttpsJson } from '../sidecars/agy-lens/lib/pricing.mjs';
import { lsRequest, parseQuotaSummary } from '../sidecars/agy-lens/lib/quota.mjs';
import { readShareAsset } from '../sidecars/agy-lens/lib/share-assets.mjs';
import { installReleaseUpdate } from '../sidecars/agy-lens/lib/updater.mjs';
import { readJsonDurable } from '../sidecars/agy-lens/lib/vault.mjs';
import { conversationRequest, loadWakeState, setPoolAutoWake, wakePoolCycle } from '../sidecars/agy-lens/lib/wake.mjs';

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
