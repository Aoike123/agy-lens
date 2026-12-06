// Sidecar backend for the Agy Lens (agy-lens) panel.
//
// Serves the web panel from web/ and exposes local-only JSON endpoints:
// - /api/report   context breakdown, speed stats, and session usage via lib/context.mjs
//                 (using live model catalog limits when available).
// - /api/quota    model quota pools from the app's language server via lib/quota.mjs
//                 (GetUserStatus / GetAvailableModels / RetrieveUserQuotaSummary).
// - /api/history  token usage across all conversations via lib/history.mjs.
// - /api/pricing  opt-in public model pricing sync (LiteLLM / OpenRouter,
//                 cached 24h in DATA_DIR/pricing-cache.json) via lib/pricing.mjs.
//
// Pure helpers are re-exported for unit tests. Set CONTEXT_PANEL_NO_SERVER=1 to
// import this module without starting the SidecarApp server.

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModelCatalog, writeModelCatalog } from './lib/catalog.mjs';
import { buildCleanupSummary, executeCleanup, previewCleanup, resolveAgyHubDataDir } from './lib/cleanup.mjs';
import { buildReport, workspacePath } from './lib/context.mjs';
import { defaultRoots, findLegacyHistoryCaches, findSubagentSources, scan as scanHistoryNative } from './lib/history.mjs';
import { containedRealPath, defaultDataDir, defaultGeminiDir, fileStamp, hasNodeSqlite } from './lib/pb.mjs';
import { vaultDir } from './lib/vault.mjs';
import {
  loadPricingFile,
  parseLiteLLMPricing,
  parseOpenRouterPricing,
  readPricingMeta,
  syncPricing,
} from './lib/pricing.mjs';
import {
  LS_METADATA,
  fetchQuota,
  inferLimit,
  loadQuotaCycles,
  lsRequest,
  mergeQuotaObservation,
  parseQuota,
  parseQuotaSummary,
  recordQuotaCycles,
  redact,
} from './lib/quota.mjs';
import {
  checkForUpdate,
  compareSemver,
  detectInstallMode,
  extractZipEntries,
  installReleaseUpdate,
  isAllowedUpdateUrl,
  parseGithubRelease,
  parseManifestRelease,
  parseSha256Sums,
  readCurrentVersion,
  readUpdateMeta,
} from './lib/updater.mjs';
import { bundleWebApp, computeWebJsStamp } from './lib/web-bundle.mjs';
import { copyShareFileToClipboard, copyShareGifToClipboard, listShareAssets, loadShareProfile, readShareAsset, shareProfilePayload, updateShareProfile } from './lib/share-assets.mjs';
import {
  buildWakePayload,
  conversationRequest,
  isPoolActivelyRunning,
  isPoolPendingStart,
  loadWakeState,
  pickCheapestWakeModel,
  rankWakeModels,
  reconcileWakeState,
  setPoolAutoWake,
  wakePoolCycle,
} from './lib/wake.mjs';

export {
  buildCleanupSummary,
  buildModelCatalog,
  buildWakePayload,
  bundleWebApp,
  checkForUpdate,
  compareSemver,
  computeWebJsStamp,
  conversationRequest,
  detectInstallMode,
  executeCleanup,
  extractZipEntries,
  inferLimit,
  installReleaseUpdate,
  isAllowedUpdateUrl,
  isPoolActivelyRunning,
  isPoolPendingStart,
  loadQuotaCycles,
  loadWakeState,
  mergeQuotaObservation,
  parseGithubRelease,
  parseLiteLLMPricing,
  parseManifestRelease,
  parseOpenRouterPricing,
  parseQuota,
  parseQuotaSummary,
  parseSha256Sums,
  pickCheapestWakeModel,
  previewCleanup,
  rankWakeModels,
  readCurrentVersion,
  readUpdateMeta,
  reconcileWakeState,
  recordQuotaCycles,
  redact,
  resolveAgyHubDataDir,
  setPoolAutoWake,
  wakePoolCycle,
};

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, '../..');
const WEB_DIR = join(HERE, 'web');
const SHARE_ART_DIR = join(HERE, 'share-art');
const DATA_DIR = defaultDataDir();
const CATALOG_PATH = join(DATA_DIR, 'model-catalog.json');
const CATALOG_TTL_MS = 10 * 60 * 1000;
const QUOTA_RAW_PATH = join(DATA_DIR, 'quota-raw.json');
const QUOTA_CYCLES_PATH = join(DATA_DIR, 'quota-cycles.json');
const WAKE_STATE_PATH = join(DATA_DIR, 'quota-wake.json');
const QUOTA_TTL_MS = 60 * 1000;
const HISTORY_CACHE_PATH = join(DATA_DIR, 'history-cache.json');
const VAULT_DIR = vaultDir(DATA_DIR);
const USAGE_LEDGER_PATH = join(VAULT_DIR, 'usage-ledger.json');
const CYCLE_SNAPSHOTS_PATH = join(VAULT_DIR, 'cycle-snapshots.json');
const HISTORY_TTL_MS = 60 * 1000;
const PRICING_PATH = join(DATA_DIR, 'pricing-cache.json');
const MANAGED_DATA_BASENAMES = [
  HISTORY_CACHE_PATH, USAGE_LEDGER_PATH, QUOTA_CYCLES_PATH, QUOTA_RAW_PATH,
  CATALOG_PATH, PRICING_PATH, CYCLE_SNAPSHOTS_PATH, WAKE_STATE_PATH,
].map((path) => basename(path));
const UPDATE_CACHE_PATH = join(DATA_DIR, 'update-cache.json');
const SHARE_PROFILE_PATH = join(DATA_DIR, 'share-profile.json');
const SHARE_EXPORT_DIR = join(DATA_DIR, 'share-exports');
const CURRENT_VERSION = readCurrentVersion(PLUGIN_ROOT);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET query parameters arrive as strings; JSON bodies as booleans.
export function truthy(v) {
  return v === true || v === 1 || (typeof v === 'string' && /^(1|true|yes)$/i.test(v.trim()));
}

// --- language server catalog --------------------------------------------------

let catalogFetchedAt = 0;
let startupCatalogReady = null;

async function refreshCatalog(force = false) {
  if (!force && Date.now() - catalogFetchedAt < CATALOG_TTL_MS && existsSync(CATALOG_PATH)) return;
  catalogFetchedAt = Date.now();
  try {
    const resp = await lsRequest('GetAvailableModels', { metadata: LS_METADATA });
    if (writeModelCatalog(CATALOG_PATH, resp, null)) catalogFetchedAt = Date.now();
  } catch (err) {
    console.error('[agy-lens] model catalog unavailable, using built-in limits:', err.message);
  }
}

// --- quota cache --------------------------------------------------------------

let quotaCache = null; // { at, result }
let quotaInFlight = null;
const wakeInFlight = new Set();

function wakePricingModels() {
  return existsSync(PRICING_PATH) ? loadPricingFile(PRICING_PATH)[0] : {};
}

function wakeStatusPayload() {
  return buildWakePayload(loadWakeState(WAKE_STATE_PATH), quotaCache ? quotaCache.result : null, {
    inFlightPools: wakeInFlight,
    customPrices: wakePricingModels(),
  });
}

function scheduleAutoWake(quotaResult) {
  if (!quotaResult || quotaResult.error || !Array.isArray(quotaResult.pools)) return;
  const st = reconcileWakeState(WAKE_STATE_PATH, quotaResult);
  for (const pool of quotaResult.pools) {
    if (!pool || !pool.category || !isPoolPendingStart(pool)) continue;
    const entry = st.pools[pool.category];
    if (!entry || !entry.auto || entry.pending_latched) continue;
    if (wakeInFlight.has(pool.category)) continue;
    wakePoolCycle({
      poolCategory: pool.category,
      wakeStatePath: WAKE_STATE_PATH,
      quotaResult,
      refreshQuota: async (force) => {
        const fresh = await quota(force, { skipAutoWake: true });
        historyCache = null;
        return fresh;
      },
      customPrices: wakePricingModels(),
      inFlightPools: wakeInFlight,
    }).catch((err) => {
      console.error('[agy-lens] auto-wake failed:', err?.message || err);
    });
  }
}

async function quota(refresh, { skipAutoWake = false } = {}) {
  if (!refresh && quotaCache && Date.now() - quotaCache.at < QUOTA_TTL_MS) return quotaCache.result;
  if (!quotaInFlight) {
    quotaInFlight = fetchQuota({
      forceRaw: Boolean(refresh),
      catalogPath: CATALOG_PATH,
      quotaRawPath: QUOTA_RAW_PATH,
      quotaCyclesPath: QUOTA_CYCLES_PATH,
      onCatalogWritten: () => { catalogFetchedAt = Date.now(); },
    })
      .then((result) => {
        // Errors are cached for the same TTL so a broken LS isn't hammered;
        // refresh:true bypasses the cache.
        quotaCache = { at: Date.now(), result };
        if (!skipAutoWake) scheduleAutoWake(result);
        return result;
      })
      .finally(() => { quotaInFlight = null; });
  }
  return quotaInFlight;
}

// --- pricing cache ------------------------------------------------------------

let pricingInFlight = null;

async function pricing({ refresh = false, sync = false } = {}) {
  const meta = readPricingMeta(PRICING_PATH);
  if (!refresh && !(sync && meta.stale)) return meta;
  if (!pricingInFlight) {
    pricingInFlight = syncPricing(PRICING_PATH)
      .then((res) => {
        if (res && !res.error) {
          historyCache = null;
          reportCache.clear();
          reportInFlight.clear();
          reportGenerations.clear();
        }
        return res;
      })
      .finally(() => { pricingInFlight = null; });
  }
  return pricingInFlight;
}

// --- update check & self-update -----------------------------------------------

let updateInFlight = null;
let updateInstallInFlight = null;
let updateInstallProgress = null;

async function updateStatus({ refresh = false } = {}) {
  const mode = detectInstallMode(PLUGIN_ROOT);
  if (!refresh) {
    const meta = readUpdateMeta(UPDATE_CACHE_PATH, CURRENT_VERSION);
    if (!meta.stale || truthy(process.env.AGY_LENS_NO_UPDATE_CHECK)) {
      return truthy(process.env.AGY_LENS_NO_UPDATE_CHECK) ? { ...meta, ...mode, disabled: true } : { ...meta, ...mode };
    }
  }
  if (!updateInFlight) {
    updateInFlight = checkForUpdate({
      updateCachePath: UPDATE_CACHE_PATH,
      currentVersion: CURRENT_VERSION,
      force: Boolean(refresh),
    }).finally(() => { updateInFlight = null; });
  }
  const res = await updateInFlight;
  return { ...res, ...mode };
}

async function installUpdate(targetVersion = null) {
  const mode = detectInstallMode(PLUGIN_ROOT);
  if (!mode.can_self_update) {
    return {
      ok: false,
      error: 'unsupported',
      message: `Self-update is unavailable (${mode.install_mode})`,
      ...mode,
    };
  }
  if (!updateInstallInFlight) {
    updateInstallProgress = {
      active: true,
      stage: 'checking',
      version: targetVersion ? String(targetVersion).replace(/^v/i, '') : null,
      loaded: 0,
      total: null,
      files_done: 0,
      files_total: 0,
      pct: 2,
      updated_at: Date.now(),
    };
    updateInstallInFlight = installReleaseUpdate({
      rootDir: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      updateCachePath: UPDATE_CACHE_PATH,
      currentVersion: CURRENT_VERSION,
      targetVersion,
      onProgress: (p) => {
        updateInstallProgress = { active: true, ...p, updated_at: Date.now() };
      },
    })
      .then((res) => {
        updateInstallProgress = {
          ...(updateInstallProgress || {}),
          active: Boolean(res && res.ok && res.updated && res.restarting),
          stage: res && res.updated ? 'restarting' : 'done',
          version: (res && res.version) || (updateInstallProgress && updateInstallProgress.version) || null,
          pct: 100,
          updated_at: Date.now(),
        };
        return res;
      })
      .catch((err) => {
        updateInstallProgress = {
          ...(updateInstallProgress || {}),
          active: false,
          stage: 'error',
          error: err?.message || String(err),
          updated_at: Date.now(),
        };
        throw err;
      })
      .finally(() => { updateInstallInFlight = null; });
  }
  return updateInstallInFlight;
}

// --- history cache ------------------------------------------------------------

let historyCache = null; // { at, pricingStamp, catalogStamp, cSig, result }
let historyInFlight = null;
let historyScanTail = Promise.resolve();

async function scanHistory(quotaCycles = null) {
  if (!(await hasNodeSqlite())) {
    throw new Error('Node.js built-in SQLite (node:sqlite) is unavailable. Requires Node.js 22.5+.');
  }
  const pricingFile = existsSync(PRICING_PATH) ? PRICING_PATH : null;
  const modelCatalogPath = existsSync(CATALOG_PATH) ? CATALOG_PATH : null;
  return await scanHistoryNative(defaultRoots(defaultGeminiDir()), {
    cachePath: HISTORY_CACHE_PATH,
    vaultPath: USAGE_LEDGER_PATH,
    cycleSnapshotsPath: CYCLE_SNAPSHOTS_PATH,
    pricingFile,
    modelCatalogPath,
    quotaCycles,
    legacyCachePaths: findLegacyHistoryCaches(defaultGeminiDir()),
  });
}

// Persistent official weekly quota cycle ledger enriched with the current live
// (or cached) quota response. Never waits long on the language server.
async function currentQuotaCycles(refresh = false) {
  let q = null;
  try {
    q = await Promise.race([quota(Boolean(refresh)), new Promise((r) => { setTimeout(() => r(null), 3000).unref?.(); })]);
  } catch { /* quota unavailable */ }
  const ledger = loadQuotaCycles(QUOTA_CYCLES_PATH, QUOTA_RAW_PATH);
  return q && !q.error ? mergeQuotaObservation(ledger, q).ledger : ledger;
}

const cyclesSig = (ledger) => {
  const pools = (ledger && ledger.pools) || {};
  return JSON.stringify(Object.keys(pools).sort().map((pk) => {
    const cycles = Array.isArray(pools[pk]) ? pools[pk] : [];
    return [pk, cycles.map((c) => {
      const observations = Array.isArray(c.observations) ? c.observations : [];
      const peak = c.peak_unsaturated;
      return [
        c.cycle_start || '', c.cycle_start_source || '', c.ended_at || '', c.reset_time,
        c.observed_at, c.remaining_fraction, Boolean(c.saturated), c.first_seen_at || '',
        c.tier || '', c.plan || '', observations.map((obs) => [obs?.observed_at, obs?.remaining_fraction]),
        peak ? [peak.observed_at || '', peak.remaining_fraction, peak.used_fraction] : null,
      ];
    })];
  }));
};

async function history(refresh) {
  const quotaCycles = await currentQuotaCycles(refresh);
  const pricingStamp = fileStamp(PRICING_PATH);
  const catalogStamp = fileStamp(CATALOG_PATH);
  const cSig = cyclesSig(quotaCycles);
  const sig = `${pricingStamp}|${catalogStamp}|${cSig}`;
  if (!refresh && historyInFlight?.sig === sig) return historyInFlight.promise;
  if (!refresh && historyCache && historyCache.pricingStamp === pricingStamp && historyCache.catalogStamp === catalogStamp && historyCache.cSig === cSig && Date.now() - historyCache.at < HISTORY_TTL_MS) {
    return historyCache.result;
  }
  const flight = { sig, promise: null };
  flight.promise = historyScanTail.then(async () => {
    mkdirSync(DATA_DIR, { recursive: true });
    await (startupCatalogReady ?? refreshCatalog(false));
    const scanPricingStamp = fileStamp(PRICING_PATH);
    const scanCatalogStamp = fileStamp(CATALOG_PATH);
    flight.sig = `${scanPricingStamp}|${scanCatalogStamp}|${cSig}`;
    const result = await scanHistory(quotaCycles);
    historyCache = { at: Date.now(), pricingStamp: scanPricingStamp, catalogStamp: scanCatalogStamp, cSig, result };
    return result;
  }).finally(() => {
    if (historyInFlight === flight) historyInFlight = null;
  });
  historyInFlight = flight;
  // The queue advances on both success and failure.
  historyScanTail = flight.promise.then(() => {}, () => {});
  return flight.promise;
}

// --- report cache -------------------------------------------------------------

const reportCache = new Map(); // conversationId + workspace -> { key, report }
const reportInFlight = new Map();
const reportGenerations = new Map(); // Only slots with an outstanding build need a generation.
const MAX_CACHED_REPORTS = 32;

function cacheReport(cacheSlot, entry) {
  reportCache.delete(cacheSlot);
  reportCache.set(cacheSlot, entry);
  if (reportCache.size > MAX_CACHED_REPORTS) reportCache.delete(reportCache.keys().next().value);
  return entry.report;
}

async function report(conversationId, workspaceUri) {
  if (!UUID.test(conversationId || '')) {
    return { error: 'no-conversation' };
  }
  const conversationsDir = join(defaultGeminiDir(), 'antigravity', 'conversations');
  const db = join(conversationsDir, `${conversationId}.db`);
  const workspace = workspacePath(workspaceUri);
  const cacheSlot = `${conversationId}\0${workspace}`;
  if (!existsSync(db)) {
    const prefix = `${conversationId}\0`;
    for (const slots of [reportCache, reportGenerations, reportInFlight]) {
      for (const key of slots.keys()) if (key.startsWith(prefix)) slots.delete(key);
    }
    return { error: 'no-database' };
  }
  await (startupCatalogReady ?? refreshCatalog());
  let subagentDbPaths = [];
  let archivedSubagents = [];
  let enumMap = null;
  let sourceStamp = '';
  let incomplete = true;
  try {
    const found = await findSubagentSources(defaultRoots(defaultGeminiDir()), conversationId, HISTORY_CACHE_PATH);
    subagentDbPaths = found.dbPaths;
    archivedSubagents = found.archivedEntries;
    enumMap = found.enums;
    sourceStamp = found.sourceStamp || '';
    incomplete = found.incomplete;
  } catch { /* summaries unavailable: own usage only */ }
  const subStamps = subagentDbPaths.map((p) => `${p}:${fileStamp(p)}/${fileStamp(`${p}-wal`)}`).join(',');
  const key = [fileStamp(db), fileStamp(`${db}-wal`), fileStamp(CATALOG_PATH), fileStamp(PRICING_PATH), subStamps, sourceStamp].join('|');
  const cached = reportCache.get(cacheSlot);
  if (cached?.key === key) return cacheReport(cacheSlot, cached);

  const flightKey = `${cacheSlot}\0${key}${incomplete ? '\0incomplete' : ''}`;
  if (reportInFlight.has(flightKey)) return reportInFlight.get(flightKey);
  const generation = Symbol();
  reportGenerations.set(cacheSlot, generation);
  const promise = (async () => {
    if (!(await hasNodeSqlite())) {
      throw new Error('Node.js built-in SQLite (node:sqlite) is unavailable. Requires Node.js 22.5+.');
    }
    const parsed = await buildReport({
      dbPath: db, conversationId, workspace, subagentDbPaths, archivedSubagents, enumMap,
      modelCatalogPath: existsSync(CATALOG_PATH) ? CATALOG_PATH : null,
      pricingFile: existsSync(PRICING_PATH) ? PRICING_PATH : null,
    });
    const result = { ...parsed, updatedAt: new Date().toISOString() };
    if (!incomplete && reportGenerations.get(cacheSlot) === generation) cacheReport(cacheSlot, { key, report: result });
    return result;
  })().finally(() => {
    if (reportInFlight.get(flightKey) === promise) reportInFlight.delete(flightKey);
    if (reportGenerations.get(cacheSlot) === generation) reportGenerations.delete(cacheSlot);
  });
  reportInFlight.set(flightKey, promise);
  return promise;
}

// --- static assets & server ---------------------------------------------------

export const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  Pragma: 'no-cache',
};

export const STATIC_HEADERS = {
  ...NO_CACHE_HEADERS,
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// Appends ?v=<stamp> to local asset href/src attributes (e.g. styles.css,
// app.js) so WebViews cannot pair a newly served HTML shell with stale JS/CSS.
export function stampAssetUrls(html, stamps) {
  let out = String(html);
  for (const [asset, raw] of Object.entries(stamps || {})) {
    if (!raw || raw === '-') continue;
    const v = encodeURIComponent(String(raw));
    const escaped = asset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`((?:^|\\s)(?:href|src)=)(["'])((?:\\.?\\/)?${escaped})(?:\\?[^"']*)?\\2`, 'g');
    out = out.replace(re, (_, attr, quote, path) => `${attr}${quote}${path}?v=${v}${quote}`);
  }
  return out;
}

function stripAppModuleType(html) {
  return String(html).replace(/<script\b([^>]*)>/gi, (tag, attrs) => {
    if (!/\bsrc\s*=\s*(?:"[^"]*\bapp\.js(?:\?[^"]*)?"|'[^']*\bapp\.js(?:\?[^"]*)?')/i.test(attrs)) {
      return tag;
    }
    const cleaned = attrs.replace(/\s+\btype\s*=\s*(?:"module"|'module'|module\b)/gi, '');
    return `<script${cleaned}>`;
  });
}

export function renderIndexHtml(webDir = WEB_DIR) {
  const indexPath = containedRealPath(webDir, join(webDir, 'index.html'));
  const html = stripAppModuleType(readFileSync(indexPath, 'utf8'));
  return stampAssetUrls(html, {
    'styles.css': fileStamp(join(webDir, 'styles.css')),
    'app.js': computeWebJsStamp(webDir),
  });
}

let webBundleCache = null; // { webDir, stamp, code }

export function getBundledAppJs(webDir = WEB_DIR) {
  const resolvedDir = resolve(webDir);
  containedRealPath(resolvedDir, join(resolvedDir, 'app.js'));
  const stamp = computeWebJsStamp(resolvedDir);
  if (stamp !== '-' && webBundleCache && webBundleCache.webDir === resolvedDir && webBundleCache.stamp === stamp) {
    return webBundleCache.code;
  }
  const code = bundleWebApp(resolvedDir, 'app.js');
  if (stamp !== '-') {
    webBundleCache = { webDir: resolvedDir, stamp, code };
  }
  return code;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function collectWebRoutes(dir, prefix = '') {
  const routes = [];
  if (!existsSync(dir)) return routes;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    const rel = prefix ? posix.join(prefix, ent.name) : ent.name;
    if (ent.isDirectory()) {
      routes.push(...collectWebRoutes(abs, rel));
    } else if (ent.isFile()) {
      const mime = MIME_TYPES[extname(ent.name).toLowerCase()];
      if (mime) routes.push([`/${rel}`, abs, mime]);
    }
  }
  return routes;
}

function quarantineOrder(suffix, st) {
  // quarantineCorruptFile emits UTC YYYYMMDDhhmmss and a numeric suffix on collision.
  const match = /^corrupt-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d+))?$/.exec(suffix);
  if (match) {
    const [, year, month, day, hour, minute, second, sequence = '0'] = match;
    const time = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
    if (Number.isFinite(time)) return { time, sequence: Number(sequence) };
  }
  return { time: st.ctimeMs || st.mtimeMs, sequence: 0 };
}

export async function cleanDataDir(dir = DATA_DIR, nowMs = Date.now()) {
  const cutoff = nowMs - 3600_000;
  const corruptByBase = new Map();
  const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const file of files) {
    if (!file.isFile()) continue;
    const base = MANAGED_DATA_BASENAMES.find((name) => file.name.startsWith(`${name}.`));
    if (!base) continue;
    const suffix = file.name.slice(base.length + 1);
    const tmp = suffix.endsWith('.tmp');
    if (!tmp && !suffix.startsWith('corrupt-')) continue;
    const path = join(dir, file.name);
    try {
      const st = await stat(path);
      if (tmp) {
        if (st.mtimeMs < cutoff) await unlink(path);
      } else {
        if (!corruptByBase.has(base)) corruptByBase.set(base, []);
        corruptByBase.get(base).push({ path, ...quarantineOrder(suffix, st) });
      }
    } catch { /* file unavailable */ }
  }
  for (const group of corruptByBase.values()) {
    group.sort((a, b) => b.time - a.time || b.sequence - a.sequence);
    for (const { path } of group.slice(5)) await unlink(path).catch(() => {});
  }
}

if (!truthy(process.env.CONTEXT_PANEL_NO_SERVER)) {
  const { Response, SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();

  const staticRoutes = [['/', join(WEB_DIR, 'index.html'), 'text/html; charset=utf-8'], ...collectWebRoutes(WEB_DIR)];
  for (const [routePath, absPath, contentType] of staticRoutes) {
    app.page(routePath, (req) => {
      if (req?.method === 'OPTIONS') {
        return new Response('', { status: 204, headers: STATIC_HEADERS });
      }
      try {
        let body;
        if (routePath === '/' || routePath === '/index.html') {
          body = renderIndexHtml(WEB_DIR);
        } else if (routePath === '/app.js') {
          body = getBundledAppJs(WEB_DIR);
        } else {
          body = readFileSync(containedRealPath(WEB_DIR, absPath), 'utf8');
        }
        return new Response(body, {
          contentType,
          headers: STATIC_HEADERS,
        });
      } catch {
        return new Response('Not found', { status: 404, headers: STATIC_HEADERS });
      }
    });
  }

  app.api('/api/report', async (data) => {
    try {
      return await report(data.conversationId, data.workspace);
    } catch (err) {
      return { error: 'failed', message: err.message };
    }
  }, 'GET');

  app.api('/api/quota', async (data) => {
    try {
      return await quota(truthy(data?.refresh));
    } catch (err) {
      return { pools: [], weekly: {}, plan: null, tier: null, fetched_at: new Date().toISOString(), error: 'failed', message: err.message };
    }
  }, 'GET');

  app.api('/api/quota/wake', async () => {
    try {
      return wakeStatusPayload();
    } catch (err) {
      return { pools: {}, error: 'failed', message: err.message };
    }
  }, 'GET');

  app.api('/api/quota/wake/config', async (data) => {
    try {
      const pool = typeof data?.pool === 'string' ? data.pool.trim() : '';
      const auto = truthy(data?.auto);
      setPoolAutoWake(WAKE_STATE_PATH, pool, auto);
      if (auto && quotaCache && quotaCache.result && !quotaCache.result.error) {
        scheduleAutoWake(quotaCache.result);
      }
      return { ok: true, wake: wakeStatusPayload() };
    } catch (err) {
      return { ok: false, error: 'failed', message: err.message, wake: wakeStatusPayload() };
    }
  }, 'POST');

  app.api('/api/history', async (data) => {
    try {
      return await history(truthy(data?.refresh));
    } catch (err) {
      return { error: 'failed', message: err.message };
    }
  }, 'GET');

  let cleanupInFlight = null;

  app.api('/api/history/cleanup/summary', async (data) => {
    try {
      const historyData = await history(false);
      return buildCleanupSummary({
        geminiDir: defaultGeminiDir(),
        hubDataDir: resolveAgyHubDataDir(defaultGeminiDir()),
        historyData,
        currentConversationId: typeof data?.currentConversationId === 'string' ? data.currentConversationId.trim() : '',
      });
    } catch (err) {
      return { ok: false, error: 'failed', message: err.message };
    }
  }, 'GET');

  app.api('/api/history/cleanup/preview', async (data) => {
    try {
      const historyData = await history(false);
      return previewCleanup({
        geminiDir: defaultGeminiDir(),
        hubDataDir: resolveAgyHubDataDir(defaultGeminiDir()),
        historyData,
        currentConversationId: typeof data?.currentConversationId === 'string' ? data.currentConversationId.trim() : '',
        conversationIds: Array.isArray(data?.conversationIds) ? data.conversationIds : [],
        includeAgyHub: data?.includeAgyHub === undefined ? true : truthy(data.includeAgyHub),
        includeBackendSessions: data?.includeBackendSessions === undefined ? true : truthy(data.includeBackendSessions),
        includeOrphanHubRuns: truthy(data?.includeOrphanHubRuns),
        orphanRunIds: Array.isArray(data?.orphanRunIds) ? data.orphanRunIds : null,
        purgeUsageLedger: truthy(data?.purgeUsageLedger),
      });
    } catch (err) {
      return { ok: false, error: 'failed', message: err.message };
    }
  }, 'POST');

  app.api('/api/history/cleanup/execute', async (data) => {
    if (cleanupInFlight) {
      return { ok: false, error: 'in_flight', message: 'Cleanup already in progress' };
    }
    cleanupInFlight = (async () => {
      try {
        const historyData = await history(false);
        const res = await executeCleanup({
          geminiDir: defaultGeminiDir(),
          hubDataDir: resolveAgyHubDataDir(defaultGeminiDir()),
          historyData,
          cachePath: HISTORY_CACHE_PATH,
          vaultPath: USAGE_LEDGER_PATH,
          currentConversationId: typeof data?.currentConversationId === 'string' ? data.currentConversationId.trim() : '',
          conversationIds: Array.isArray(data?.conversationIds) ? data.conversationIds : [],
          includeAgyHub: data?.includeAgyHub === undefined ? true : truthy(data.includeAgyHub),
          includeBackendSessions: data?.includeBackendSessions === undefined ? true : truthy(data.includeBackendSessions),
          includeOrphanHubRuns: truthy(data?.includeOrphanHubRuns),
          orphanRunIds: Array.isArray(data?.orphanRunIds) ? data.orphanRunIds : null,
          purgeUsageLedger: truthy(data?.purgeUsageLedger),
        });
        historyCache = null;
        for (const id of res.deleted_conversations || []) {
          const prefix = `${id}\0`;
          for (const slots of [reportCache, reportGenerations, reportInFlight]) {
            for (const key of slots.keys()) if (key.startsWith(prefix)) slots.delete(key);
          }
        }
        return res;
      } catch (err) {
        return { ok: false, error: 'failed', message: err.message };
      } finally {
        cleanupInFlight = null;
      }
    })();
    return cleanupInFlight;
  }, 'POST');

  app.api('/api/pricing', async (data) => {
    try {
      return await pricing({ refresh: truthy(data?.refresh), sync: truthy(data?.sync) });
    } catch (err) {
      return { ...readPricingMeta(PRICING_PATH), error: 'failed', message: err.message };
    }
  }, 'GET');

  app.api('/api/update', async (data) => {
    try {
      return await updateStatus({ refresh: truthy(data?.refresh) });
    } catch (err) {
      return {
        ...readUpdateMeta(UPDATE_CACHE_PATH, CURRENT_VERSION),
        ...detectInstallMode(PLUGIN_ROOT),
        error: 'failed',
        message: err.message,
      };
    }
  }, 'GET');

  app.api('/api/share-asset', async (data) => {
    try {
      if (truthy(data?.list)) return { files: listShareAssets(SHARE_ART_DIR) };
      return readShareAsset(SHARE_ART_DIR, data?.path);
    } catch (err) {
      return { error: 'failed', message: err.message };
    }
  }, 'GET');

  app.api('/api/share-profile', async () => {
    try {
      return shareProfilePayload(loadShareProfile(SHARE_PROFILE_PATH));
    } catch (err) {
      return { error: 'failed', message: err.message };
    }
  }, 'GET');

  app.api('/api/share-profile', async (data) => {
    try {
      return updateShareProfile(SHARE_PROFILE_PATH, { nickname: data?.nickname, gender: data?.gender });
    } catch (err) {
      return { ok: false, error: 'failed', message: err.message };
    }
  }, 'POST');

  app.api('/api/share-copy-gif', async (data) => {
    try {
      return await copyShareGifToClipboard(SHARE_EXPORT_DIR, { data: data?.data, filename: data?.filename });
    } catch (err) {
      return { ok: false, error: 'failed', message: err.message };
    }
  }, 'POST');

  app.api('/api/share-copy-file', async (data) => {
    try {
      return await copyShareFileToClipboard(SHARE_EXPORT_DIR, { data: data?.data, filename: data?.filename, kind: data?.kind });
    } catch (err) {
      return { ok: false, error: 'failed', message: err.message };
    }
  }, 'POST');

  app.api('/api/update/progress', async () => (
    updateInstallProgress || { active: false, stage: 'idle', pct: 0 }
  ), 'GET');

  app.api('/api/update/install', async (data) => {
    try {
      const res = await installUpdate(data?.version || null);
      if (res && res.ok && res.updated && res.restarting) {
        setTimeout(() => { process.exit(0); }, 300);
      }
      return res;
    } catch (err) {
      return {
        ok: false,
        error: 'install_failed',
        message: err?.message || String(err),
        ...detectInstallMode(PLUGIN_ROOT),
      };
    }
  }, 'POST');

  await app.run();
  setTimeout(() => { cleanDataDir().catch(() => {}); }, 5000).unref();
  startupCatalogReady = quota(false)
    .then((result) => { if (result?.error) return refreshCatalog(); }, () => refreshCatalog())
    .finally(() => { startupCatalogReady = null; });
  const QUOTA_BG_POLL_MS = 5 * 60 * 1000;
  const quotaBgTimer = setInterval(() => { quota(false).catch(() => {}); }, QUOTA_BG_POLL_MS);
  quotaBgTimer.unref?.();
}
