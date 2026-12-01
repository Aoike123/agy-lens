import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { CACHE_VERSION, scan } from '../sidecars/agy-lens/lib/history.mjs';
import { encodeVarint } from '../sidecars/agy-lens/lib/pb.mjs';
import { loadQuotaCycles, recordQuotaCycles } from '../sidecars/agy-lens/lib/quota.mjs';
import { readJsonDurable, vaultDir, writeJsonDurable } from '../sidecars/agy-lens/lib/vault.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-vault-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));

test('vault directory honors a trimmed override and falls back to the data directory', (t) => {
  const dir = tempDir(t);
  const original = process.env.AGY_LENS_VAULT_DIR;
  try {
    process.env.AGY_LENS_VAULT_DIR = '  ';
    assert.equal(vaultDir(dir), join(dir, 'vault'));
    process.env.AGY_LENS_VAULT_DIR = `  ${dir}  `;
    assert.equal(vaultDir(dir), dir);
  } finally {
    if (original === undefined) delete process.env.AGY_LENS_VAULT_DIR;
    else process.env.AGY_LENS_VAULT_DIR = original;
  }
});

test('durable reads quarantine bad primaries and validate backups in order', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'data.json');
  const validate = (v) => v?.version === 1;
  const good = { version: 1 };
  writeFileSync(file, '{"broken');
  writeFileSync(file + '.bak1', JSON.stringify(good));
  assert.deepEqual(readJsonDurable(file, validate), { data: good, source: 'bak1', recovered: true });
  const corrupt = readdirSync(dir).filter((name) => /^data\.json\.corrupt-\d{14}/.test(name));
  assert.equal(corrupt.length, 1);
  assert.equal(readFileSync(join(dir, corrupt[0]), 'utf8'), '{"broken');
  assert.equal(existsSync(file), false);

  writeFileSync(file, '{"version":2}');
  writeFileSync(file + '.bak1', 'false');
  writeFileSync(file + '.bak2', 'broken');
  writeFileSync(file + '.bak3', JSON.stringify(good));
  assert.deepEqual(readJsonDurable(file, validate), { data: good, source: 'bak3', recovered: true });
  assert.equal(readdirSync(dir).filter((name) => name.includes('.corrupt-')).length, 2);
  assert.equal(readJsonDurable(file, validate).source, 'bak3');
  rmSync(file + '.bak3');
  assert.deepEqual(readJsonDurable(file, validate), { data: null, source: 'empty', recovered: false });
});

test('durable writes rotate three generations and respect the backup interval', (t) => {
  const file = join(tempDir(t), 'vault', 'data.json');
  for (let v = 1; v <= 5; v++) writeJsonDurable(file, v, { minBackupIntervalMs: 0 });
  const generations = () => ['', '.bak1', '.bak2', '.bak3'].map((suffix) => json(file + suffix));
  assert.deepEqual(generations(), [5, 4, 3, 2]);
  writeJsonDurable(file, 6);
  assert.deepEqual(generations(), [6, 4, 3, 2]);
  writeFileSync(file, 'broken');
  writeJsonDurable(file, 7, { minBackupIntervalMs: 0 });
  assert.deepEqual(generations(), [7, 4, 3, 2]);
  assert.deepEqual(readJsonDurable(file), { data: 7, source: 'primary', recovered: false });
});

function field(n, value) {
  if (typeof value === 'number') return Buffer.concat([encodeVarint(n * 8), encodeVarint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([encodeVarint(n * 8 + 2), encodeVarint(bytes.length), bytes]);
}

const model = 'claude-opus-4-6';
const start = Date.parse('2026-11-01T00:00:00Z');
const day = 86400_000;
const iso = (days) => new Date(start + days * day).toISOString();

test('quota cycles recover the previous observation from bak1 and preserve the corrupt primary', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'quota-cycles.json');
  const record = (days, remaining) => recordQuotaCycles(file, {
    fetched_at: iso(days),
    weekly: { gemini: { remaining_fraction: remaining, reset_time: iso(7) } },
  });
  const first = record(1, 0.8);
  assert.equal(first.pools.gemini[0].remaining_fraction, 0.8);
  record(2, 0.5);
  assert.equal(json(file).pools.gemini[0].remaining_fraction, 0.5);
  assert.deepEqual(json(file + '.bak1'), first);

  writeFileSync(file, '{"broken');
  assert.deepEqual(loadQuotaCycles(file), first);
  assert.deepEqual(json(file), first);
  const corrupt = readdirSync(dir).filter((name) => name.startsWith('quota-cycles.json.corrupt-'));
  assert.equal(corrupt.length, 1);
  assert.equal(readFileSync(join(dir, corrupt[0]), 'utf8'), '{"broken');
});

function createConversation(path, days) {
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);'
      + 'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB)');
    const usage = Buffer.concat([field(1, 42), field(2, 10000), field(3, 2000), field(5, 3000), field(9, 120)]);
    const chat = Buffer.concat([field(4, usage), field(21, 'Claude Opus')]);
    const generation = Buffer.concat([field(1, chat), field(3, field(28, model))]);
    const step = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
    step.run(0, 14, null, field(19, field(2, 'First message')));
    for (const [i, d] of days.entries()) {
      step.run(i + 1, 15, field(1, field(1, (start + d * day) / 1000)), null);
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(i, generation);
    }
  } finally {
    db.close();
  }
}

function scanFixture(t) {
  const dir = tempDir(t);
  const prev = process.env.ANTIGRAVITY_GEMINI_DIR;
  process.env.ANTIGRAVITY_GEMINI_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prev;
  });
  const root = join(dir, 'app', 'conversations');
  mkdirSync(root, { recursive: true });
  return {
    dir, roots: [[root, 'desktop']], root, db: join(root, 'X.db'),
    summary: join(dir, 'app', 'conversation_summaries.db'),
    opts: {
      now: new Date(iso(10)), cachePath: join(dir, 'history-cache.json'),
      vaultPath: join(dir, 'vault', 'usage-ledger.json'),
      cycleSnapshotsPath: join(dir, 'vault', 'cycle-snapshots.json'),
    },
  };
}

test('ledger preserves deleted SQLite usage and summary metadata across cache corruption', async (t) => {
  const { dir, roots, db, summary, opts } = scanFixture(t);
  createConversation(db, [1, 1]);
  const summaries = new DatabaseSync(summary);
  try {
    summaries.exec('CREATE TABLE conversation_summaries (conversation_id, title, parent_conversation_id, agent_name, project_id);'
      + "INSERT INTO conversation_summaries VALUES ('X', 'Official title', 'Parent', 'Helper', 'Project')");
  } finally {
    summaries.close();
  }
  const first = await scan(roots, opts);
  assert.deepEqual(first.vault, { path: opts.vaultPath, convs: 1, source: 'empty', recovered: false });
  const archived = json(opts.vaultPath).convs[db];
  assert.deepEqual(archived.calls, [[(start + day) / 1000, model, 20000, 4000, 6000, 240, 2, 0]]);
  assert.equal(archived.archived, true);
  assert.equal(archived.first_input, 'First message');
  assert.equal(archived.enums['42'], model);
  assert.equal(archived.names[model], 'Claude Opus');
  assert.equal(archived.parent, 'Parent');
  assert.equal(archived.agent, 'Helper');
  assert.equal(archived.project_id, 'Project');
  assert.equal(archived.project_name, 'Project');

  rmSync(db);
  rmSync(summary);
  writeFileSync(opts.cachePath, 'broken cache');
  utimesSync(opts.vaultPath, new Date(start), new Date(start));
  const second = await scan(roots, opts);
  assert.equal(second.vault.source, 'primary');
  assert.equal(second.archived_conversations, 1);
  assert.equal(statSync(opts.vaultPath).mtimeMs, start);
  assert.equal(readdirSync(dir).filter((n) => n.startsWith('history-cache.json.corrupt-')).length, 1);
  assert.deepEqual(second.totals.all, first.totals.all);
  const x = second.by_conversation.find((conv) => conv.id === 'X');
  assert.equal(x.parent_id, 'Parent');
  assert.equal(x.project_id, 'Project');
  assert.equal(x.agent, 'Helper');
  assert.equal(x.title, 'Official title');
});

test('archived cache migration keeps the richer usage and fills missing metadata', async (t) => {
  const { roots, db, opts } = scanFixture(t);
  const row = [(start + day) / 1000, model, 100, 0, 0, 0, 2, 0];
  const entry = { archived: true, calls: [row], first_input: 'First', label: 'desktop' };
  const cache = (e) => writeFileSync(opts.cachePath, JSON.stringify({ version: CACHE_VERSION, dbs: { [db]: e } }));
  cache(entry);
  await scan(roots, opts);
  assert.deepEqual(json(opts.vaultPath).convs[db], entry);
  const richerRow = [...row];
  richerRow[5] = 15;
  cache({ archived: true, calls: [richerRow] });
  await scan(roots, opts);
  cache({ archived: true, calls: [[...row.slice(0, 6), 1, 0]], parent: 'Parent' });
  await scan(roots, opts);
  const merged = json(opts.vaultPath).convs[db];
  assert.deepEqual(merged.calls, [richerRow]);
  assert.equal(merged.first_input, 'First');
  assert.equal(merged.label, 'desktop');
  assert.equal(merged.parent, 'Parent');
});

test('cycle snapshots honor the one-hour grace period and explicit early endings', async (t) => {
  const { roots, db, opts } = scanFixture(t);
  createConversation(db, [1]);
  const cycle = { cycle_start: iso(0), reset_time: iso(7), observed_at: iso(5), remaining_fraction: 0.5 };
  opts.quotaCycles = { pools: { claude_gpt: [cycle] } };
  opts.vaultPath = null;
  opts.now = new Date(start + 7 * day + 3600_000 - 1);
  const grace = await scan(roots, opts);
  assert.equal('vault' in grace, false);
  assert.ok(grace.weekly_cycles.claude_gpt[0].weekly_value_usd > 0);
  assert.equal(existsSync(opts.cycleSnapshotsPath), false);
  opts.now = new Date(opts.now.getTime() + 1);
  await scan(roots, opts);
  assert.ok(json(opts.cycleSnapshotsPath).pools.claude_gpt[iso(7)]);

  rmSync(opts.cycleSnapshotsPath);
  opts.now = new Date(iso(6));
  cycle.ended_at = iso(6);
  await scan(roots, opts);
  assert.ok(json(opts.cycleSnapshotsPath).pools.claude_gpt[iso(7)]);
});

test('settled cycle freezes after data loss before weekly comparisons and baselines', async (t) => {
  const { roots, db, root, opts } = scanFixture(t);
  createConversation(db, [1, 1]);
  createConversation(join(root, 'current.db'), [8]);
  opts.quotaCycles = { pools: { claude_gpt: [
    { cycle_start: iso(7), reset_time: iso(14), observed_at: iso(9), remaining_fraction: 0.5 },
    { cycle_start: iso(0), reset_time: iso(7), observed_at: iso(6), remaining_fraction: 0.5 },
  ] } };
  const first = await scan(roots, opts);
  const [current, settled] = first.weekly_cycles.claude_gpt;
  assert.ok(current.weekly_value_usd > 0);
  assert.ok(settled.weekly_value_usd > 0);
  assert.equal(settled.observed_calls, 2);
  const pool = json(opts.cycleSnapshotsPath).pools.claude_gpt;
  assert.deepEqual(Object.keys(pool), [iso(7)]);
  assert.equal(pool[iso(7)].weekly_value_usd, settled.weekly_value_usd);
  assert.equal(pool[iso(7)].pricing_source, first.pricing_source);
  assert.ok(Number.isFinite(Date.parse(pool[iso(7)].frozen_at)));

  utimesSync(opts.cycleSnapshotsPath, new Date(start), new Date(start));
  await scan(roots, opts);
  assert.equal(statSync(opts.cycleSnapshotsPath).mtimeMs, start);
  assert.equal(json(opts.cycleSnapshotsPath).pools.claude_gpt[iso(7)].frozen_at, pool[iso(7)].frozen_at);

  for (const path of [db, opts.cachePath, opts.vaultPath]) rmSync(path);
  const recalculated = await scan(roots, { ...opts, cycleSnapshotsPath: null });
  assert.equal(recalculated.weekly_cycles.claude_gpt[1].observed_calls, 0);
  const second = await scan(roots, opts);
  const [latest, frozen] = second.weekly_cycles.claude_gpt;
  assert.equal(frozen.frozen, true);
  for (const field of Object.keys(pool[iso(7)]).filter((k) => !['pricing_source', 'frozen_at'].includes(k))) {
    assert.equal(frozen[field], settled[field], field);
  }
  assert.deepEqual(frozen.segments, recalculated.weekly_cycles.claude_gpt[1].segments);
  assert.equal(latest.prev_weekly_value_usd, settled.weekly_value_usd);
  assert.equal(latest.change_pct, current.change_pct);
  assert.deepEqual(json(opts.cycleSnapshotsPath).pools.claude_gpt, pool);

  opts.quotaCycles.pools.claude_gpt.shift();
  const historical = await scan(roots, opts);
  assert.equal(historical.weekly_value_usd.claude_gpt, settled.weekly_value_usd);
  assert.equal(historical.weekly_cycles.claude_gpt[0].segment_baseline_usd, settled.weekly_value_usd);
});
