import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { bundleWebApp } from '../sidecars/agy-lens/lib/web-bundle.mjs';
import { getJson, makeLoader, postJson } from '../sidecars/agy-lens/web/format.js';
import { createTranslator, normalizeLang } from '../sidecars/agy-lens/web/i18n.js';
import { createCleanupController, renderCleanupViewHtml } from '../sidecars/agy-lens/web/views/cleanup.js';
import { createOverviewController } from '../sidecars/agy-lens/web/views/overview.js';
import { createQuotaController, renderQuotaHtml } from '../sidecars/agy-lens/web/views/quota.js';
import { CLASS_STAGES } from '../sidecars/agy-lens/web/views/share-game.js';
import { encodeGif, encodeGifAsync } from '../sidecars/agy-lens/web/views/share-gif.js';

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
  assert.equal(onDisk.length, 18);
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

test('getJson enforces total deadline across res.json() when AbortSignal is ignored and makeLoader clears loading', async () => {
  const loader = makeLoader('/api/hang-body', 1000, {
    getJson: (path, query) => getJson(path, query, async () => ({
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
    }), { timeoutMs: 25 }),
    paint() {},
    keyOf: () => 'k1',
    onMeta() {},
    onSilent() {},
  });
  await loader.load();
  assert.equal(loader.loading, false);
  assert.equal(loader.manual, false);
  assert.match(loader.error, /Request timeout/);
});

test('makeLoader queues a forced refresh requested while a load is in flight', async () => {
  const calls = [];
  let resolveFirst;
  const loader = makeLoader('/api/queued', 1000, {
    getJson: (_path, query) => {
      calls.push(query);
      if (calls.length === 1) return new Promise((r) => { resolveFirst = r; });
      return Promise.resolve({ v: 2 });
    },
    paint() {},
    keyOf: (d) => String(d && d.v),
    onMeta() {},
    onSilent() {},
  });
  const first = loader.load({ refresh: false, silent: true });
  await loader.load({ refresh: true, silent: false });
  assert.equal(calls.length, 1);
  resolveFirst({ v: 1 });
  await first;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { refresh: 'true' });
  assert.deepEqual(loader.data, { v: 2 });
});

test('overview controller discards response when conversationId drifts without a second refresh', async () => {
  const origDoc = globalThis.document;
  globalThis.document = { hidden: false };
  try {
    let convId = 'conv-old';
    const resolvers = [];
    const pane = { innerHTML: '', querySelector: () => null };
    const ctrl = createOverviewController({
      pane,
      conversationId: 'conv-old',
      getConversationId: () => convId,
      getWorkspace: () => '/ws/1',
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
    convId = 'conv-new';
    resolvers[0].resolveFn({ model: 'stale-conv', used_tokens: 5, limit_tokens: 100, used_pct: 5, free_tokens: 95, categories: [] });
    await p1;

    assert.equal(resolvers.length, 2);
    assert.equal(resolvers[1].query.conversationId, 'conv-new');
    assert.equal(ctrl.getReport(), null);

    resolvers[1].resolveFn({ model: 'fresh-conv', used_tokens: 15, limit_tokens: 100, used_pct: 15, free_tokens: 85, categories: [] });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ctrl.getReport()?.model, 'fresh-conv');
  } finally {
    globalThis.document = origDoc;
  }
});

test('quota controller pauses wake polling when hidden, retries transient errors, and resumes onVisible', async () => {
  const origDoc = globalThis.document;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  globalThis.document = { hidden: false };
  globalThis.setTimeout = (fn, ms) => {
    const id = { fn, ms, cleared: false };
    scheduled.push(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    if (id && typeof id === 'object') id.cleared = true;
  };
  try {
    let wakeCalls = 0;
    const pane = { innerHTML: '', addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
    const ctrl = createQuotaController({
      pane,
      openKeys: new Set(),
      getTab: () => 'quota',
      getHistoryData: () => null,
      getT: () => createTranslator('en'),
      getLang: () => 'en',
      getJson: async (path) => {
        if (path === '/api/quota') {
          return { pools: [{ id: 'p1', category: 'gemini', remaining_fraction: 1, limits: [{ kind: 'weekly', remaining_fraction: 1, reset_time: null }] }] };
        }
        wakeCalls += 1;
        if (wakeCalls === 2) throw new Error('transient error');
        return { pools: { gemini: { auto: true, in_flight: wakeCalls < 3 } } };
      },
      keepScroll: (fn) => fn(),
      setMeta: () => {},
    });

    await ctrl.loader.load();
    await Promise.resolve();
    assert.equal(wakeCalls, 1);
    assert.equal(scheduled.length, 1);

    // Second wake GET fails transiently while in_flight: should schedule retry backoff.
    await scheduled.shift().fn();
    await Promise.resolve();
    assert.equal(wakeCalls, 2);
    assert.equal(scheduled.length, 1);

    // Hide document before retry fires: should pause polling without issuing GET #3.
    globalThis.document.hidden = true;
    await scheduled.shift().fn();
    assert.equal(wakeCalls, 2);
    assert.equal(scheduled.length, 0);

    // Becoming visible triggers onVisible() and finishes wake polling.
    globalThis.document.hidden = false;
    ctrl.onVisible();
    await new Promise((r) => origSetTimeout(r, 0));
    assert.equal(wakeCalls, 3);
  } finally {
    globalThis.document = origDoc;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test('encodeGifAsync honors AbortSignal and rejects early with GIF_TOO_LARGE on maxBytes', async () => {
  const makeFrame = (r) => ({
    rgba: new Uint8ClampedArray([r, 20, 30, 255, r + 1, 40, 60, 255, r + 2, 60, 90, 255, r + 3, 80, 120, 255]),
    delayCs: 10,
  });
  const frames = [makeFrame(10), makeFrame(50), makeFrame(90)];
  const syncBytes = encodeGif({ width: 2, height: 2, frames, scale: 1, dither: 'none' });
  const asyncBytes = await encodeGifAsync({ width: 2, height: 2, frames, scale: 1, dither: 'none' });
  assert.deepEqual(asyncBytes, syncBytes);

  const ac = new AbortController();
  const abortedPromise = encodeGifAsync({ width: 2, height: 2, frames, scale: 1, signal: ac.signal });
  ac.abort();
  await assert.rejects(abortedPromise, { code: 'ABORTED' });

  await assert.rejects(
    encodeGifAsync({ width: 2, height: 2, frames, scale: 1, maxBytes: 10 }),
    { code: 'GIF_TOO_LARGE' },
  );
});

test('getJson cleans up extSignal on sync fetchFn throw, aborts immediately, and reports Request timeout during res.json()', async () => {
  let removed = 0;
  const fakeSignal = {
    aborted: false,
    addEventListener() {},
    removeEventListener() { removed += 1; },
  };
  await assert.rejects(
    () => getJson('/api/sync-err', null, () => { throw new Error('sync boom'); }, { signal: fakeSignal }),
    /sync boom/,
  );
  assert.equal(removed, 1);

  const ac = new AbortController();
  const pending = getJson('/api/ignore-abort', null, () => new Promise(() => {}), { signal: ac.signal, timeoutMs: 5000 });
  ac.abort();
  await assert.rejects(Promise.race([pending, new Promise((r) => setTimeout(r, 50))]), { name: 'AbortError' });

  await assert.rejects(
    () => getJson('/api/json-abort-timeout', null, async (_u, init) => ({
      ok: true,
      status: 200,
      json: () => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
      }),
    }), { timeoutMs: 25 }),
    /Request timeout/,
  );
});

test('makeLoader preserves silent:true on queued forced refresh so error payload does not clobber data', async () => {
  let resolveSecond;
  let call = 0;
  const loader = makeLoader('/api/silent-queue', 0, {
    getJson: () => {
      call += 1;
      if (call === 1) return Promise.resolve({ ok: 1 });
      if (call === 2) return new Promise((r) => { resolveSecond = r; });
      return Promise.resolve({ error: 'failed' });
    },
    paint() {},
    keyOf: (d) => JSON.stringify(d),
    onMeta() {},
    onSilent() {},
  });
  await loader.load();
  const second = loader.load({ refresh: false, silent: true });
  await loader.load({ refresh: true, silent: true });
  resolveSecond({ ok: 2 });
  await second;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(call, 3);
  assert.deepEqual(loader.data, { ok: 2 });
});

test('quota controller retries on HTTP 200 error response and does not fire wake GET from onMeta when hidden', async () => {
  const origDoc = globalThis.document;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  globalThis.document = { hidden: false };
  globalThis.setTimeout = (fn, ms) => {
    const id = { fn, ms, cleared: false };
    scheduled.push(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    if (id && typeof id === 'object') id.cleared = true;
  };
  try {
    let wakeCalls = 0;
    let quotaCalls = 0;
    const pane = { innerHTML: '', addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
    const ctrl = createQuotaController({
      pane,
      openKeys: new Set(),
      getTab: () => 'quota',
      getHistoryData: () => null,
      getT: () => createTranslator('en'),
      getLang: () => 'en',
      getJson: async (path) => {
        if (path === '/api/quota') {
          quotaCalls += 1;
          return { pools: [{ id: 'p1', category: 'gemini', remaining_fraction: 1, limits: [{ kind: 'weekly', remaining_fraction: 1, reset_time: null }] }] };
        }
        wakeCalls += 1;
        if (wakeCalls === 2) return { error: 'failed' };
        return { pools: { gemini: { auto: true, in_flight: wakeCalls < 3 } } };
      },
      keepScroll: (fn) => fn(),
      setMeta: () => {},
    });

    await ctrl.loader.load();
    await Promise.resolve();
    assert.equal(wakeCalls, 1);
    assert.equal(scheduled.length, 1);

    // HTTP 200 { error: 'failed' } while in_flight schedules retry instead of dropping poll.
    await scheduled.shift().fn();
    await Promise.resolve();
    assert.equal(wakeCalls, 2);
    assert.equal(scheduled.length, 1);

    // Clear timer by firing while hidden, then trigger quota silent refresh (onMeta) while still hidden.
    globalThis.document.hidden = true;
    await scheduled.shift().fn();
    await ctrl.loader.load({ refresh: false, silent: true });
    assert.equal(quotaCalls, 2);
    assert.equal(wakeCalls, 2);
  } finally {
    globalThis.document = origDoc;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test('encodeGifAsync supports mid-encoding abort after frame 0', async () => {
  const makeFrame = (r) => ({
    rgba: new Uint8ClampedArray([r, 20, 30, 255, r + 1, 40, 60, 255, r + 2, 60, 90, 255, r + 3, 80, 120, 255]),
    delayCs: 10,
  });
  const frames = [makeFrame(10), makeFrame(50), makeFrame(90), makeFrame(130)];
  const origSetTimeout = globalThis.setTimeout;
  const ac = new AbortController();
  let yields = 0;
  globalThis.setTimeout = (fn, ms) => {
    yields += 1;
    if (yields === 3) ac.abort(); // Abort after frame 0 has been encoded, before frame 1
    return origSetTimeout(fn, ms);
  };
  try {
    await assert.rejects(
      encodeGifAsync({ width: 2, height: 2, frames, scale: 1, signal: ac.signal }),
      { code: 'ABORTED' },
    );
    assert.equal(yields, 3);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test('getJson short-circuits pre-aborted extSignal and normalizes header-timeout AbortError to Request timeout', async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  let called = 0;
  await assert.rejects(
    () => getJson('/api/never', null, () => { called += 1; return Promise.resolve({}); }, { signal: preAborted.signal }),
    { name: 'AbortError' },
  );
  assert.equal(called, 0);

  await assert.rejects(
    () => getJson('/api/header-abort-timeout', null, (_u, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
    }), { timeoutMs: 25 }),
    /Request timeout/,
  );
});

test('quota controller skips wake GET on onSilent when hidden or when backoff timer is pending', async () => {
  const origDoc = globalThis.document;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  globalThis.document = { hidden: false };
  globalThis.setTimeout = (fn, ms) => {
    const id = { fn, ms, cleared: false };
    scheduled.push(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    if (id && typeof id === 'object') id.cleared = true;
  };
  try {
    let wakeCalls = 0;
    let quotaRev = 1;
    const pane = { innerHTML: '', addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
    const ctrl = createQuotaController({
      pane,
      openKeys: new Set(),
      getTab: () => 'quota',
      getHistoryData: () => null,
      getT: () => createTranslator('en'),
      getLang: () => 'en',
      getJson: async (path) => {
        if (path === '/api/quota') {
          return { pools: [{ id: 'p1', category: 'gemini', remaining_fraction: quotaRev === 1 ? 1 : 0.5, limits: [{ kind: 'weekly', remaining_fraction: 1, reset_time: null }] }] };
        }
        wakeCalls += 1;
        if (wakeCalls === 2) throw new Error('transient error');
        return { pools: { gemini: { auto: true, in_flight: true } } };
      },
      keepScroll: (fn) => fn(),
      setMeta: () => {},
    });

    await ctrl.loader.load();
    await Promise.resolve();
    assert.equal(wakeCalls, 1);
    assert.equal(scheduled.length, 1);

    // Fail wake GET #2 to arm backoff timer #2
    await scheduled.shift().fn();
    await Promise.resolve();
    assert.equal(wakeCalls, 2);
    assert.equal(scheduled.length, 1);

    // Changed quota payload triggers onSilent while backoff timer is pending -> must NOT bypass backoff timer
    quotaRev = 2;
    await ctrl.loader.load({ refresh: false, silent: true });
    assert.equal(wakeCalls, 2);

    // Hidden onSilent when no timer is pending -> must NOT call wake GET either
    scheduled.shift();
    globalThis.document.hidden = true;
    quotaRev = 3;
    await ctrl.loader.load({ refresh: false, silent: true });
    assert.equal(wakeCalls, 2);
  } finally {
    globalThis.document = origDoc;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test('renderQuotaHtml displays floating_reset full weekly pool as pending start without countdown', () => {
  const t = createTranslator('en');
  const html = renderQuotaHtml({
    data: {
      pools: [{
        id: 'gemini',
        category: 'gemini',
        remaining_fraction: 1,
        limits: [{
          kind: 'weekly',
          remaining_fraction: 1,
          reset_time: '2026-12-12T22:05:22.000Z',
          floating_reset: true,
        }],
      }],
      fetched_at: '2026-12-05T22:06:22.000Z',
    },
    historyData: null,
    openKeys: new Set(),
    t,
    lang: 'en',
  });
  assert.ok(html.includes(t('resetPending')));
  assert.ok(html.includes('data-reset=""'));
});

test('renderCleanupViewHtml renders search, sort, presets, project chips, custom checkboxes, switch options, and escapes untrusted strings', () => {
  const t = createTranslator('en');
  const html = renderCleanupViewHtml({
    loading: false,
    error: '',
    projectFilter: 'all',
    sourceFilter: 'all',
    sort: 'recent',
    searchQuery: '',
    activePreset: '',
    limit: 16,
    selectedIds: new Set(['conv-old']),
    includeAgyHub: true,
    includeBackendSessions: true,
    includeOrphanHubRuns: false,
    purgeUsageLedger: false,
    previewLoading: false,
    confirming: true,
    executing: false,
    summary: {
      conversations: [
        { id: 'conv-cur', title: 'Active Chat', project_id: 'p1', project_name: 'proj-one', source: 'desktop', is_current: true, subagents: 0, agy_hub_runs: 0, total_bytes: 1024, last_at: '2026-12-06T00:00:00Z' },
        { id: 'conv-old', title: 'Old <img src=x onerror=alert(1)> Chat', project_id: 'p2', project_name: 'proj-<b>two</b>', source: 'cli', is_current: false, subagents: 2, agy_hub_runs: 3, total_bytes: 20480, last_at: '2026-12-01T00:00:00Z' },
      ],
      orphans: {
        count: 4,
        protected_count: 0,
        total_bytes: 40960,
        backend_sessions_count: 2,
        items: [{ run_id: 'r1', title: 'Orphan <script>run</script>', backend: 'codex', bytes: 40960, running: false }],
      },
    },
    preview: {
      ok: true,
      conversations: { live_count: 1, protected_count: 0 },
      agy_hub: { deletable_runs_count: 3, protected_runs_count: 0, backend_sessions_count: 1 },
      total_freed_bytes: 20480,
    },
  }, { openKeys: new Set(['cleanup:opts']), t, lang: 'en' });
  assert.match(html, /class="search-input"/);
  assert.match(html, /data-csort="recent"/);
  assert.match(html, /data-cleanup-preset="d7"/);
  assert.match(html, /data-cproj="p1"/);
  assert.doesNotMatch(html, /<select\b/);
  assert.match(html, /class="chk" data-cleanup-conv-id="conv-cur" disabled/);
  assert.match(html, /class="chk" data-cleanup-conv-id="conv-old" checked/);
  assert.match(html, /data-cleanup-orphans/);
  assert.match(html, /class="switch-track"/);
  assert.match(html, /aria-checked="false"[^>]*data-cleanup-opt="purgeUsageLedger"/);
  assert.match(html, /data-cleanup-confirm-exec/);
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'));
  assert.ok(!html.includes('<b>two</b>'));
  assert.ok(!html.includes('<script>run</script>'));
});

test('cleanup controller updates selection, summary, and dock in place without rebuilding #cleanup-body', async () => {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const timers = [];
  globalThis.setTimeout = (fn, ms) => {
    const id = { fn, ms, cleared: false };
    timers.push(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    if (id && typeof id === 'object') id.cleared = true;
  };

  try {
    const listeners = new Map();
    let bodyHtml = '';
    let bodyInnerHtmlWrites = 0;
    const bodyEl = {
      get innerHTML() { return bodyHtml; },
      set innerHTML(v) { bodyHtml = v; bodyInnerHtmlWrites += 1; },
    };
    const summaryEl = { textContent: '', hidden: true };
    const dockEl = { innerHTML: '' };
    const noticeEl = { innerHTML: '', hidden: true };

    const makeClassList = () => {
      const set = new Set();
      return {
        toggle(cls, force) {
          if (force === undefined) {
            if (set.has(cls)) { set.delete(cls); return false; }
            set.add(cls); return true;
          }
          if (force) set.add(cls);
          else set.delete(cls);
          return Boolean(force);
        },
        contains: (cls) => set.has(cls),
      };
    };

    const items = new Map();
    const checkboxes = new Map();
    for (const id of ['c1', 'c2']) {
      const item = { classList: makeClassList() };
      const chk = {
        checked: false,
        disabled: false,
        matches: (sel) => sel === '[data-cleanup-conv-id]',
        getAttribute: (attr) => (attr === 'data-cleanup-conv-id' ? id : null),
        closest: (sel) => (sel === '.cleanup-item' ? item : null),
      };
      items.set(id, item);
      checkboxes.set(id, chk);
    }

    let mounted = false;
    const pane = {
      addEventListener(ev, fn) { listeners.set(ev, fn); },
      querySelector(sel) {
        if (!mounted) return null;
        if (sel === '#cleanup-body') return bodyEl;
        if (sel === '#cleanup-summary') return summaryEl;
        if (sel === '#cleanup-dock') return dockEl;
        if (sel === '#cleanup-notice') return noticeEl;
        return null;
      },
      querySelectorAll(sel) {
        if (!mounted) return [];
        if (sel === '[data-cleanup-conv-id]') return Array.from(checkboxes.values());
        return [];
      },
    };

    const previewReqs = [];
    const ctrl = createCleanupController({
      pane,
      openKeys: new Set(),
      getHistoryView: () => 'cleanup',
      getConversationId: () => 'cur-0',
      getJson: async () => ({
        ok: true,
        conversations: [
          { id: 'c1', title: 'One', source: 'desktop', is_current: false, total_bytes: 1024, last_at: '2026-12-01T00:00:00Z' },
          { id: 'c2', title: 'Two', source: 'desktop', is_current: false, total_bytes: 2048, last_at: '2026-12-02T00:00:00Z' },
        ],
        orphans: { count: 0, protected_count: 0, total_bytes: 0, items: [] },
      }),
      postJson: (_path, body) => new Promise((resolveFn) => previewReqs.push({ body, resolveFn })),
      getT: () => createTranslator('en'),
      getLang: () => 'en',
      keepScroll: (fn) => fn(),
      onNeedFullPaint: () => {
        ctrl.renderHtml();
        mounted = true;
      },
    });

    ctrl.ensureLoaded();
    await new Promise((r) => origSetTimeout(r, 0));
    assert.equal(mounted, true);

    const change = listeners.get('change');
    assert.equal(typeof change, 'function');

    // Click #1: check c1 -> updates row, summary, dock in place with 0 #cleanup-body.innerHTML writes
    checkboxes.get('c1').checked = true;
    change({ target: checkboxes.get('c1') });
    assert.equal(bodyInnerHtmlWrites, 0);
    assert.equal(items.get('c1').classList.contains('is-selected'), true);
    assert.match(summaryEl.textContent, /1 selected/);
    assert.match(dockEl.innerHTML, /Calculating/);

    // Fire debounced preview #1
    const t1 = timers.find((x) => !x.cleared);
    assert.ok(t1);
    t1.fn();
    assert.equal(previewReqs.length, 1);
    assert.deepEqual(previewReqs[0].body.conversationIds, ['c1']);

    // Click #2 while preview #1 is still in flight: check c2
    checkboxes.get('c2').checked = true;
    change({ target: checkboxes.get('c2') });
    assert.equal(bodyInnerHtmlWrites, 0);
    assert.equal(items.get('c2').classList.contains('is-selected'), true);
    assert.match(summaryEl.textContent, /2 selected/);

    // Resolve stale preview #1 -> must be ignored
    previewReqs[0].resolveFn({
      ok: true,
      conversations: { live_count: 1, protected_count: 0 },
      agy_hub: { deletable_runs_count: 0, protected_runs_count: 0, backend_sessions_count: 0 },
      total_freed_bytes: 1024,
    });
    await Promise.resolve();
    assert.match(dockEl.innerHTML, /Calculating/);

    // Fire debounced preview #2 and resolve it
    const t2 = timers.slice(1).find((x) => !x.cleared);
    assert.ok(t2);
    t2.fn();
    assert.equal(previewReqs.length, 2);
    assert.deepEqual(previewReqs[1].body.conversationIds, ['c1', 'c2']);
    previewReqs[1].resolveFn({
      ok: true,
      conversations: { live_count: 2, protected_count: 0 },
      agy_hub: { deletable_runs_count: 0, protected_runs_count: 0, backend_sessions_count: 0 },
      total_freed_bytes: 3072,
    });
    await Promise.resolve();
    assert.equal(bodyInnerHtmlWrites, 0);
    assert.match(dockEl.innerHTML, /3\.0 KB/);

    // Uncheck both items -> clears preview immediately with 0 #cleanup-body.innerHTML writes
    checkboxes.get('c1').checked = false;
    change({ target: checkboxes.get('c1') });
    checkboxes.get('c2').checked = false;
    change({ target: checkboxes.get('c2') });
    assert.equal(bodyInnerHtmlWrites, 0);
    assert.equal(items.get('c1').classList.contains('is-selected'), false);
    assert.equal(items.get('c2').classList.contains('is-selected'), false);
    assert.doesNotMatch(summaryEl.textContent, /selected/);
    assert.match(dockEl.innerHTML, /Select conversations/);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});
