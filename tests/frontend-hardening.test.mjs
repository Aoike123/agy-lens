import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { bundleWebApp } from '../sidecars/agy-lens/lib/web-bundle.mjs';
import { getJson, makeLoader, postJson } from '../sidecars/agy-lens/web/format.js';
import { createTranslator, normalizeLang } from '../sidecars/agy-lens/web/i18n.js';
import { createOverviewController } from '../sidecars/agy-lens/web/views/overview.js';
import { createQuotaController, renderQuotaHtml } from '../sidecars/agy-lens/web/views/quota.js';
import { CLASS_STAGES } from '../sidecars/agy-lens/web/views/share-game.js';

function collectJsFiles(dir) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectJsFiles(abs));
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(abs);
  }
  return out;
}

test('getJson rejects on non-2xx HTTP status, malformed JSON, and timeouts', async () => {
  await assert.rejects(
    () => getJson('/api/err', null, async () => ({ ok: false, status: 502, json: async () => ({ message: 'bad gateway' }) })),
    /bad gateway/,
  );
  await assert.rejects(
    () => getJson('/api/bad-json', null, async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } })),
    /Invalid JSON response/,
  );
  await assert.rejects(
    () => getJson('/api/hang', null, () => new Promise(() => {}), { timeoutMs: 25 }),
    /Request timeout/,
  );
  const okData = await postJson('/api/ok', { a: 1 }, async (_u, init) => {
    assert.equal(init.method, 'POST');
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  assert.deepEqual(okData, { ok: true });
});

test('makeLoader clears loading flag even if paint throws on malformed payload', async () => {
  const loader = makeLoader('/api/quota', 1000, {
    getJson: async () => ({ pools: [null] }),
    paint: () => { throw new Error('paint boom'); },
    keyOf: () => 'k1',
    onMeta() {},
    onSilent() {},
  });
  await loader.load();
  assert.equal(loader.loading, false);
  assert.equal(loader.manual, false);
});

test('i18n fixes pluralization for moreChildren, periodQuotaUntracked, and normalizeLang', () => {
  const tEn = createTranslator('en');
  const tZh = createTranslator('zh');
  assert.equal(tEn('moreChildren', 1), '1 more subagent not listed');
  assert.equal(tEn('moreChildren', 3), '3 more subagents not listed');
  assert.match(tZh('periodQuotaUntracked', '$1.00'), /^未计入 \$1\.00/);
  assert.match(tEn('periodQuotaUntracked', '$1.00'), /^Excludes \$1\.00/);
  assert.equal(normalizeLang('zh-CN'), 'zh');
  assert.equal(normalizeLang('zh_TW'), 'zh');
  assert.equal(normalizeLang('en-US'), 'en');
});

test('quota renderQuotaHtml escapes baseline_usd and tolerates null pool entries', () => {
  const html = renderQuotaHtml({
    data: {
      pools: [null, { id: 'g', category: 'gemini', remaining_fraction: 0.4, limits: [] }],
      fetched_at: '2026-12-05T08:00:00Z',
    },
    historyData: {
      weekly_cycles: {
        gemini: [{ cycle_id: 'c1', start_at: '2026-11-28T00:00:00Z', end_at: '2026-12-05T00:00:00Z', spent_usd: 4 }],
      },
      quota_scales: {
        gemini: { baseline_usd: '10"><img src=x onerror=alert(1)>', daily: [], weekly: [] },
      },
    },
    cycleScale: 'day',
    openKeys: new Set(),
    t: createTranslator('en'),
    lang: 'en',
  });
  assert.ok(!html.includes('onerror=alert(1)>'));
  assert.ok(html.includes('data-ref-val="0"'));
});

test('overview controller discards stale workspace response and re-fetches latest workspace', async () => {
  const origDoc = globalThis.document;
  globalThis.document = { hidden: false };
  try {
    let workspace = '/ws/a';
    let convId = 'conv-1';
    const resolvers = [];
    const pane = { innerHTML: '', querySelector: () => null };
    const ctrl = createOverviewController({
      pane,
      conversationId: 'conv-1',
      getConversationId: () => convId,
      getWorkspace: () => workspace,
      getTab: () => 'overview',
      getHistoryLoader: () => null,
      getQuotaLoader: () => null,
      openKeys: new Set(),
      getT: () => createTranslator('en'),
      getLang: () => 'en',
      getJson: (_path, query) => new Promise((resolveFn) => resolvers.push({ query, resolveFn })),
      keepScroll: (fn) => fn(),
      onSpinChange: () => {},
    });

    const p1 = ctrl.refresh();
    workspace = '/ws/b';
    convId = 'conv-2';
    ctrl.resetCache();
    await ctrl.refresh();

    assert.equal(resolvers.length, 1);
    assert.equal(resolvers[0].query.workspace, '/ws/a');

    // Resolve stale response from /ws/a; should be ignored and trigger a follow-up request for /ws/b
    resolvers[0].resolveFn({ model: 'old', used_tokens: 10, limit_tokens: 100, used_pct: 10, free_tokens: 90, categories: [] });
    await p1;

    assert.equal(resolvers.length, 2);
    assert.equal(resolvers[1].query.workspace, '/ws/b');
    assert.equal(resolvers[1].query.conversationId, 'conv-2');

    resolvers[1].resolveFn({ model: 'new', used_tokens: 20, limit_tokens: 100, used_pct: 20, free_tokens: 80, categories: [] });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ctrl.getReport()?.model, 'new');
  } finally {
    globalThis.document = origDoc;
  }
});

test('overview controller preserves slow same-session response across overlapping polls', async () => {
  const origDoc = globalThis.document;
  globalThis.document = { hidden: false };
  try {
    const resolvers = [];
    const pane = { innerHTML: '', querySelector: () => null };
    const ctrl = createOverviewController({
      pane,
      conversationId: 'conv-same',
      getConversationId: () => 'conv-same',
      getWorkspace: () => '/ws/same',
      getTab: () => 'overview',
      getHistoryLoader: () => null,
      getQuotaLoader: () => null,
      openKeys: new Set(),
      getT: () => createTranslator('en'),
      getLang: () => 'en',
      getJson: () => new Promise((resolveFn) => resolvers.push(resolveFn)),
      keepScroll: (fn) => fn(),
      onSpinChange: () => {},
    });

    const p1 = ctrl.refresh();
    await ctrl.refresh();
    await ctrl.refresh();

    assert.equal(resolvers.length, 1);
    resolvers[0]({ model: 'slow-same', used_tokens: 42, limit_tokens: 100, used_pct: 42, free_tokens: 58, categories: [] });
    await p1;

    assert.equal(resolvers.length, 1);
    assert.equal(ctrl.getReport()?.model, 'slow-same');
  } finally {
    globalThis.document = origDoc;
  }
});

test('quota controller isolates concurrent pool wake toggles and resyncs after in-flight GET', async () => {
  const listeners = new Map();
  const pane = {
    innerHTML: '',
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const wakeGets = [];
  const wakePosts = new Map();
  const ctrl = createQuotaController({
    pane,
    openKeys: new Set(),
    getTab: () => 'quota',
    getHistoryData: () => null,
    getT: () => createTranslator('en'),
    getLang: () => 'en',
    getJson: (path) => {
      if (path === '/api/quota') {
        return Promise.resolve({
          pools: [
            { id: 'p1', category: 'gemini', remaining_fraction: 1, limits: [{ kind: 'weekly', remaining_fraction: 1, reset_time: null }] },
            { id: 'p2', category: 'claude_gpt', remaining_fraction: 1, limits: [{ kind: 'weekly', remaining_fraction: 1, reset_time: null }] },
          ],
          fetched_at: '2026-12-05T08:00:00Z',
        });
      }
      if (path === '/api/quota/wake') {
        return new Promise((resolveFn) => wakeGets.push(resolveFn));
      }
      return Promise.resolve({});
    },
    postJson: (path, body) => {
      assert.equal(path, '/api/quota/wake/config');
      return new Promise((resolveFn) => wakePosts.set(body.pool, resolveFn));
    },
    keepScroll: (fn) => fn(),
    setMeta: () => {},
    onBusyChange: () => {},
    onDataChange: () => {},
  });

  await ctrl.loader.load();
  assert.equal(wakeGets.length, 1); // Initial GET /api/quota/wake is now in flight

  const click = listeners.get('click');
  assert.equal(typeof click, 'function');
  const makeTarget = (pk) => ({
    closest: (sel) => (sel === '[data-wake-toggle]' ? { getAttribute: (a) => (a === 'data-wake-toggle' ? pk : null) } : null),
  });

  // Trigger concurrent toggles for gemini and claude_gpt while initial GET is in flight
  click({ target: makeTarget('gemini') });
  click({ target: makeTarget('claude_gpt') });
  assert.equal(wakePosts.size, 2);

  // Resolve gemini first (auto: true), then claude_gpt second with a STALE snapshot showing gemini.auto: false
  wakePosts.get('gemini')({ ok: true, wake: { pools: { gemini: { auto: true }, claude_gpt: { auto: false } } } });
  await new Promise((r) => setTimeout(r, 0));
  wakePosts.get('claude_gpt')({ ok: true, wake: { pools: { gemini: { auto: false }, claude_gpt: { auto: true } } } });
  await new Promise((r) => setTimeout(r, 0));

  // Neither pool should have been overwritten by the other's stale snapshot
  assert.match(pane.innerHTML, /aria-checked="true" data-wake-toggle="gemini"/);
  assert.match(pane.innerHTML, /aria-checked="true" data-wake-toggle="claude_gpt"/);
  // Stale in-flight GET finishes; must be discarded AND trigger a fresh resync GET
  wakeGets[0]({ pools: { gemini: { auto: false }, claude_gpt: { auto: false } } });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(wakeGets.length, 2);

  // Authoritative resync GET resolves
  wakeGets[1]({ pools: { gemini: { auto: true }, claude_gpt: { auto: true } } });
  await new Promise((r) => setTimeout(r, 0));
  assert.match(pane.innerHTML, /aria-checked="true" data-wake-toggle="gemini"/);
  assert.match(pane.innerHTML, /aria-checked="true" data-wake-toggle="claude_gpt"/);
});

test('share-game novice stages exclude unreachable late stage', () => {
  assert.deepEqual(CLASS_STAGES.novice, ['starter-male', 'starter-female']);
});

test('web-bundle bundles all web js modules and executes cleanly in VM', () => {
  const webDir = resolve('sidecars/agy-lens/web');
  const onDisk = collectJsFiles(webDir);
  assert.equal(onDisk.length, 17);
  const code = bundleWebApp(webDir, 'app.js');
  const ctx = {
    window: { location: { search: '' }, addEventListener() {}, sidecar: { fetch: async () => ({ ok: true, json: async () => ({}) }) } },
    document: { getElementById: () => null, addEventListener() {}, querySelectorAll: () => [], hidden: false },
    location: { search: '' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { language: 'en' },
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(code, ctx);
});
