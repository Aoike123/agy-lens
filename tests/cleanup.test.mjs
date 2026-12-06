import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildCleanupSummary,
  executeCleanup,
  previewCleanup,
} from '../sidecars/agy-lens/lib/cleanup.mjs';
import { writeJsonAtomic } from '../sidecars/agy-lens/lib/pb.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'agy-lens-cleanup-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFixture(t) {
  const root = tempDir(t);
  const geminiDir = join(root, 'gemini');
  const agyDir = join(geminiDir, 'antigravity');
  const cliDir = join(geminiDir, 'antigravity-cli');
  const hubDir = join(agyDir, 'plugin_data', 'agy-hub');
  const dataDir = join(root, 'lens-data');
  fs.mkdirSync(join(agyDir, 'conversations'), { recursive: true });
  fs.mkdirSync(join(cliDir, 'conversations'), { recursive: true });
  fs.mkdirSync(join(hubDir, 'runs'), { recursive: true });
  fs.mkdirSync(join(hubDir, 'active'), { recursive: true });
  fs.mkdirSync(join(hubDir, 'pending'), { recursive: true });
  fs.mkdirSync(join(hubDir, 'approvals'), { recursive: true });
  fs.mkdirSync(join(hubDir, 'browser-profiles'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  return { root, geminiDir, agyDir, cliDir, hubDir, dataDir };
}

function writeConv(dir, id, bytes = 64) {
  fs.writeFileSync(join(dir, 'conversations', `${id}.db`), 'x'.repeat(bytes));
}

function writeHubRun(hubDir, rec, payloadBytes = 100) {
  fs.appendFileSync(join(hubDir, 'history.jsonl'), `${JSON.stringify(rec)}\n`, 'utf8');
  fs.writeFileSync(join(hubDir, 'runs', `${rec.run_id}.jsonl`), 'e'.repeat(payloadBytes));
  fs.writeFileSync(join(hubDir, 'runs', `${rec.run_id}.final.md`), 'ok');
}

test('executeCleanup deletes desktop parent + native subagent leaves-first, CLI DB, and cascades agy-hub runs', async (t) => {
  const { geminiDir, agyDir, cliDir, hubDir } = makeFixture(t);
  writeConv(agyDir, 'parent-1', 120);
  writeConv(agyDir, 'child-1', 80);
  fs.mkdirSync(join(agyDir, 'brain', 'parent-1'), { recursive: true });
  fs.writeFileSync(join(agyDir, 'brain', 'parent-1', 'note.md'), '12345');
  fs.mkdirSync(join(agyDir, 'annotations'), { recursive: true });
  fs.writeFileSync(join(agyDir, 'annotations', 'parent-1.pbtxt'), 'abc');
  writeConv(cliDir, 'cli-1', 50);
  writeConv(agyDir, 'keep-1', 40);

  writeHubRun(hubDir, {
    run_id: 'run-child-1',
    conversation_id: 'child-1',
    session_id: '11111111-1111-1111-1111-111111111111',
    backend: 'codex',
    title: 'Subagent run',
    timestamp: '2026-12-01T00:00:00Z',
    status: 'completed',
  }, 200);
  writeHubRun(hubDir, {
    run_id: 'run-keep-1',
    conversation_id: 'keep-1',
    session_id: '22222222-2222-2222-2222-222222222222',
    backend: 'codex',
    title: 'Keep run',
    timestamp: '2026-12-02T00:00:00Z',
    status: 'completed',
  }, 150);

  const approvalDir = join(hubDir, 'approvals', 'run-child-1');
  fs.mkdirSync(approvalDir, { recursive: true });
  fs.writeFileSync(join(approvalDir, 'req.json'), '{}');

  const deadProfile = join(hubDir, 'browser-profiles', 'run-child-1-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  fs.mkdirSync(deadProfile, { recursive: true });
  fs.writeFileSync(join(deadProfile, 'agy-hub-owner.json'), JSON.stringify({ pid: 99999999 }));

  writeJsonAtomic(join(hubDir, 'conversation-cache.json'), {
    'child-1': { title: 'Child' },
    'keep-1': { title: 'Keep' },
  });

  const historyData = {
    by_conversation: [
      { id: 'parent-1', source: 'desktop', title: 'Parent', children: ['child-1'], last_at: '2026-12-01T00:00:00Z' },
      { id: 'child-1', source: 'desktop', parent_id: 'parent-1', title: '@sub', children: [], last_at: '2026-12-01T00:00:00Z' },
      { id: 'cli-1', source: 'cli', title: 'CLI', children: [], last_at: '2026-12-01T00:00:00Z' },
      { id: 'keep-1', source: 'desktop', title: 'Keep', children: [], last_at: '2026-12-02T00:00:00Z' },
    ],
  };

  const pv = previewCleanup({
    geminiDir,
    hubDataDir: hubDir,
    historyData,
    currentConversationId: 'keep-1',
    conversationIds: ['parent-1', 'cli-1'],
  });
  assert.equal(pv.conversations.live_count, 3);
  assert.equal(pv.agy_hub.deletable_runs_count, 1);

  const rpcCalls = [];
  const res = await executeCleanup({
    geminiDir,
    hubDataDir: hubDir,
    historyData,
    currentConversationId: 'keep-1',
    conversationIds: ['parent-1', 'cli-1'],
    conversationRequestFn: async (method, body) => {
      rpcCalls.push([method, body.conversationId]);
      if (method === 'GetConversation') return { conversation: { id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } } };
      if (method === 'DeleteConversation') {
        fs.rmSync(join(agyDir, 'conversations', `${body.conversationId}.db`), { force: true });
        return {};
      }
      throw new Error('Unexpected method');
    },
  });

  assert.equal(res.ok, true);
  // Leaves-first order: child-1 before parent-1
  assert.deepEqual(rpcCalls, [
    ['GetConversation', 'child-1'],
    ['DeleteConversation', 'child-1'],
    ['GetConversation', 'parent-1'],
    ['DeleteConversation', 'parent-1'],
  ]);
  assert.deepEqual(res.deleted_conversations, ['child-1', 'cli-1', 'parent-1']);
  assert.deepEqual(res.deleted_hub_runs, ['run-child-1']);
  assert.equal(fs.existsSync(join(agyDir, 'brain', 'parent-1')), false);
  assert.equal(fs.existsSync(join(agyDir, 'annotations', 'parent-1.pbtxt')), false);
  assert.equal(fs.existsSync(join(cliDir, 'conversations', 'cli-1.db')), false);
  assert.equal(fs.existsSync(join(hubDir, 'runs', 'run-child-1.jsonl')), false);
  assert.equal(fs.existsSync(approvalDir), false);
  assert.equal(fs.existsSync(deadProfile), false);
  assert.equal(fs.existsSync(join(hubDir, 'runs', 'run-keep-1.jsonl')), true);

  const remainingHistory = fs.readFileSync(join(hubDir, 'history.jsonl'), 'utf8').trim().split(/\r?\n/);
  assert.equal(remainingHistory.length, 1);
  assert.equal(JSON.parse(remainingHistory[0]).run_id, 'run-keep-1');

  const convCache = JSON.parse(fs.readFileSync(join(hubDir, 'conversation-cache.json'), 'utf8'));
  assert.equal(Object.hasOwn(convCache, 'child-1'), false);
  assert.equal(Object.hasOwn(convCache, 'keep-1'), true);
});

test('protects currentConversationId (and its ancestors) from deletion', async (t) => {
  const { geminiDir, agyDir, hubDir } = makeFixture(t);
  writeConv(agyDir, 'cur-parent', 50);
  writeConv(agyDir, 'cur-child', 50);
  writeHubRun(hubDir, { run_id: 'run-cur', conversation_id: 'cur-parent', timestamp: '2026-12-01T00:00:00Z' });

  const historyData = {
    by_conversation: [
      { id: 'cur-parent', source: 'desktop', children: ['cur-child'] },
      { id: 'cur-child', source: 'desktop', parent_id: 'cur-parent', children: [] },
    ],
  };

  let rpcCount = 0;
  const res = await executeCleanup({
    geminiDir,
    hubDataDir: hubDir,
    historyData,
    currentConversationId: 'cur-child',
    conversationIds: ['cur-parent'],
    conversationRequestFn: async () => { rpcCount += 1; return {}; },
  });

  assert.equal(rpcCount, 0);
  assert.deepEqual(res.deleted_conversations, []);
  assert.equal(res.skipped_conversations.length, 2);
  assert.equal(fs.existsSync(join(agyDir, 'conversations', 'cur-parent.db')), true);
  assert.equal(fs.existsSync(join(hubDir, 'runs', 'run-cur.jsonl')), true);
});

test('skips RUN_STATE_RUNNING conversation and does not cascade-delete its agy-hub runs', async (t) => {
  const { geminiDir, agyDir, hubDir } = makeFixture(t);
  writeConv(agyDir, 'busy-1', 50);
  writeHubRun(hubDir, { run_id: 'run-busy-1', conversation_id: 'busy-1', timestamp: '2026-12-01T00:00:00Z' });

  const historyData = { by_conversation: [{ id: 'busy-1', source: 'desktop', children: [] }] };
  const res = await executeCleanup({
    geminiDir,
    hubDataDir: hubDir,
    historyData,
    conversationIds: ['busy-1'],
    conversationRequestFn: async (method) => {
      if (method === 'GetConversation') return { conversation: { id: 'busy-1', state: { runState: 'RUN_STATE_RUNNING' } } };
      throw new Error('DeleteConversation must not be called');
    },
  });

  assert.deepEqual(res.deleted_conversations, []);
  assert.deepEqual(res.skipped_conversations, [{ id: 'busy-1', reason: 'running' }]);
  assert.deepEqual(res.deleted_hub_runs, []);
  assert.equal(fs.existsSync(join(hubDir, 'runs', 'run-busy-1.jsonl')), true);
});

test('skips active (alive PID) and pending agy-hub runs', async (t) => {
  const { geminiDir, agyDir, hubDir } = makeFixture(t);
  writeConv(agyDir, 'conv-1', 50);
  writeHubRun(hubDir, { run_id: 'run-active', conversation_id: 'conv-1', timestamp: '2026-12-01T00:00:00Z' });
  writeHubRun(hubDir, { run_id: 'run-pending', conversation_id: 'conv-1', timestamp: '2026-12-01T00:01:00Z' });
  writeHubRun(hubDir, { run_id: 'run-done', conversation_id: 'conv-1', timestamp: '2026-12-01T00:02:00Z' });

  fs.writeFileSync(join(hubDir, 'active', 'run-active.json'), JSON.stringify({ owner_pid: process.pid }));
  fs.writeFileSync(join(hubDir, 'pending', 'run-pending.json'), JSON.stringify({ run_id: 'run-pending' }));

  const res = await executeCleanup({
    geminiDir,
    hubDataDir: hubDir,
    historyData: { by_conversation: [{ id: 'conv-1', source: 'desktop', children: [] }] },
    conversationIds: ['conv-1'],
    conversationRequestFn: async (method, body) => {
      if (method === 'DeleteConversation') fs.rmSync(join(agyDir, 'conversations', `${body.conversationId}.db`), { force: true });
      return { conversation: { state: { runState: 'RUN_STATE_IDLE' } } };
    },
  });

  assert.deepEqual(res.deleted_hub_runs, ['run-done']);
  assert.equal(res.skipped_hub_runs.length, 2);
  assert.equal(fs.existsSync(join(hubDir, 'runs', 'run-active.jsonl')), true);
  assert.equal(fs.existsSync(join(hubDir, 'runs', 'run-pending.jsonl')), true);
  assert.equal(fs.existsSync(join(hubDir, 'runs', 'run-done.jsonl')), false);
});

test('discovers and cleans orphan agy-hub runs while leaving standalone conversation_id="" runs intact', async (t) => {
  const { geminiDir, agyDir, hubDir } = makeFixture(t);
  writeConv(agyDir, 'live-1', 50);
  writeHubRun(hubDir, { run_id: 'run-orphan', conversation_id: 'deleted-long-ago', timestamp: '2026-11-20T00:00:00Z' }, 300);
  writeHubRun(hubDir, { run_id: 'run-standalone', conversation_id: '', timestamp: '2026-11-21T00:00:00Z' }, 200);
  writeHubRun(hubDir, { run_id: 'run-live', conversation_id: 'live-1', timestamp: '2026-12-01T00:00:00Z' }, 100);

  const summary = buildCleanupSummary({
    geminiDir,
    hubDataDir: hubDir,
    historyData: { by_conversation: [{ id: 'live-1', source: 'desktop', children: [] }] },
  });
  assert.equal(summary.orphans.count, 1);
  assert.equal(summary.orphans.items[0].run_id, 'run-orphan');

  const res = await executeCleanup({
    geminiDir,
    hubDataDir: hubDir,
    historyData: { by_conversation: [{ id: 'live-1', source: 'desktop', children: [] }] },
    conversationIds: [],
    includeOrphanHubRuns: true,
  });

  assert.deepEqual(res.deleted_hub_runs, ['run-orphan']);
  assert.equal(fs.existsSync(join(hubDir, 'runs', 'run-orphan.jsonl')), false);
  assert.equal(fs.existsSync(join(hubDir, 'runs', 'run-standalone.jsonl')), true);
  assert.equal(fs.existsSync(join(hubDir, 'runs', 'run-live.jsonl')), true);
});

test('cleans unreferenced Codex and DSH backend sessions while keeping sessions referenced by remaining runs', async (t) => {
  const { geminiDir, agyDir, hubDir } = makeFixture(t);
  writeConv(agyDir, 'conv-del', 50);
  writeConv(agyDir, 'conv-keep', 50);

  const sidUnrefCodex = 'aaaaaaaa-1111-2222-3333-444444444444';
  const sidUnrefDsh = 'session-bbbbbbbb-1111-2222-3333-444444444444';
  const sidSharedCodex = 'cccccccc-1111-2222-3333-444444444444';

  const codexSessDir = join(hubDir, 'homes', 'codex-accounts', 'acct-1', 'sessions', '2026', '12', '01');
  fs.mkdirSync(codexSessDir, { recursive: true });
  const unrefCodexFile = join(codexSessDir, `rollout-2026-12-01T00-00-00-${sidUnrefCodex}.jsonl`);
  const sharedCodexFile = join(codexSessDir, `rollout-2026-12-01T00-01-00-${sidSharedCodex}.jsonl`);
  fs.writeFileSync(unrefCodexFile, 'codex1');
  fs.writeFileSync(sharedCodexFile, 'codex2');

  const dshSlugDir = join(hubDir, 'isolated_homes', 'dsh', 'gw-1', 'sessions', '--proj--');
  const unrefDshDir = join(dshSlugDir, sidUnrefDsh);
  fs.mkdirSync(unrefDshDir, { recursive: true });
  fs.writeFileSync(join(unrefDshDir, 'session.v4.jsonl.zstd'), 'dsh1');

  writeHubRun(hubDir, { run_id: 'r1', conversation_id: 'conv-del', session_id: sidUnrefCodex, backend: 'codex' });
  writeHubRun(hubDir, { run_id: 'r2', conversation_id: 'conv-del', session_id: sidUnrefDsh, backend: 'dsh' });
  writeHubRun(hubDir, { run_id: 'r3', conversation_id: 'conv-del', session_id: sidSharedCodex, backend: 'codex' });
  writeHubRun(hubDir, { run_id: 'r4', conversation_id: 'conv-keep', session_id: sidSharedCodex, backend: 'codex' });

  const res = await executeCleanup({
    geminiDir,
    hubDataDir: hubDir,
    historyData: {
      by_conversation: [
        { id: 'conv-del', source: 'desktop', children: [] },
        { id: 'conv-keep', source: 'desktop', children: [] },
      ],
    },
    conversationIds: ['conv-del'],
    includeBackendSessions: true,
    conversationRequestFn: async (method, body) => {
      if (method === 'DeleteConversation') fs.rmSync(join(agyDir, 'conversations', `${body.conversationId}.db`), { force: true });
      return { conversation: { state: { runState: 'RUN_STATE_IDLE' } } };
    },
  });

  assert.equal(fs.existsSync(unrefCodexFile), false);
  assert.equal(fs.existsSync(unrefDshDir), false);
  assert.equal(fs.existsSync(dshSlugDir), false); // empty parent slug dir removed
  assert.equal(fs.existsSync(sharedCodexFile), true);
  assert.deepEqual(res.deleted_backend_sessions.sort(), [sidUnrefCodex, sidUnrefDsh].sort());
});

test('purgeUsageLedger preserves ledger/cache when false and removes purged IDs (keeping legacy/enums) when true', async (t) => {
  const { geminiDir, agyDir, hubDir, dataDir } = makeFixture(t);
  writeConv(agyDir, 'c-1', 50);
  writeConv(agyDir, 'c-2', 50);

  const cachePath = join(dataDir, 'history-cache.json');
  const vaultPath = join(dataDir, 'usage-ledger.json');
  const k1 = join(agyDir, 'conversations', 'c-1.db');
  const k2 = join(agyDir, 'conversations', 'c-2.db');
  writeJsonAtomic(cachePath, {
    version: 7,
    dbs: { [k1]: { calls: [] }, [k2]: { calls: [] } },
    legacy: { '/old/cache.json': '1:2' },
    enums: { '1': 'gemini-4-neon' },
  });
  writeJsonAtomic(vaultPath, {
    version: 1,
    convs: { [k1]: { archived: true, calls: [] }, [k2]: { archived: true, calls: [] } },
  });

  const historyData = {
    by_conversation: [
      { id: 'c-1', source: 'desktop', children: [] },
      { id: 'c-2', source: 'desktop', children: [] },
    ],
  };
  const rpc = async (method, body) => {
    if (method === 'DeleteConversation') fs.rmSync(join(agyDir, 'conversations', `${body.conversationId}.db`), { force: true });
    return { conversation: { state: { runState: 'RUN_STATE_IDLE' } } };
  };

  // First delete c-1 with purgeUsageLedger: false -> ledger & cache remain intact
  const res1 = await executeCleanup({
    geminiDir, hubDataDir: hubDir, historyData, cachePath, vaultPath,
    conversationIds: ['c-1'], purgeUsageLedger: false, conversationRequestFn: rpc,
  });
  assert.equal(res1.purged_ledger, false);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(cachePath, 'utf8')).dbs, k1), true);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(vaultPath, 'utf8')).convs, k1), true);

  // Now delete c-2 with purgeUsageLedger: true -> c-2 purged while legacy & enums stay intact
  const res2 = await executeCleanup({
    geminiDir, hubDataDir: hubDir, historyData, cachePath, vaultPath,
    conversationIds: ['c-2'], purgeUsageLedger: true, conversationRequestFn: rpc,
  });
  assert.equal(res2.purged_ledger, true);
  assert.equal(res2.purged_cache, 1);
  assert.equal(res2.purged_vault, 1);
  const cacheAfter = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  const vaultAfter = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
  assert.equal(Object.hasOwn(cacheAfter.dbs, k2), false);
  assert.deepEqual(cacheAfter.legacy, { '/old/cache.json': '1:2' });
  assert.deepEqual(cacheAfter.enums, { '1': 'gemini-4-neon' });
  assert.equal(Object.hasOwn(vaultAfter.convs, k2), false);
});
