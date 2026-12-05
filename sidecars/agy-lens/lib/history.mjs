#!/usr/bin/env node
/**
 * Multi-conversation token-usage scanner for Antigravity conversation databases.
 *
 * Pure Node.js ESM using built-in `node:sqlite` (zero Python or external
 * npm dependencies). Always opens databases read-only.
 *
 *   node lib/history.mjs --json [--cache PATH] [--vault DIR] [--root DIR[=label]]... [--days 365] [--pricing-file PATH]
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { POOLS, catalogDisplay, loadModelCatalog, modelPool } from './catalog.mjs';
import { normalizeObservations } from './quota.mjs';
import { calibratePoolWeights, calibratedCallCost } from './calibration.mjs';
import {
  Msg,
  cmpCode,
  defaultGeminiDir,
  expandHome,
  fileStamp,
  formatLocalIso,
  localDateKey,
  openReadOnlyDb,
  roundN,
  writeJsonAtomic,
} from './pb.mjs';
import { LONG_CONTEXT_THRESHOLD, costOf, costPartsOf, loadPricingFile, priceInfo } from './pricing.mjs';
import { quarantineCorruptFile, readJsonDurable, writeJsonDurable } from './vault.mjs';

export const CACHE_VERSION = 7;
export const ENUM_PREFIX = 'enum:';

const GEN_FIELDS = new Set([1, 3]); // chat_model, planner_config
const CHAT_FIELDS = new Set([4, 19, 21]); // usage, response_model, model_display_name
const PLANNER_FIELDS = new Set([28]); // model_name
const USAGE_FIELDS = new Set([2, 3, 5, 9]); // input, output, cache_read, thinking
const STEP_MD_FIELDS = new Set([1]); // created_at
const STEP_UI_OUTER = new Set([19]);
const STEP_UI_INNER = new Set([2]);

// --- per-database parsing ----------------------------------------------------

export const STEP_PLANNER_RESPONSE = 15;
export const MAX_CONVERSATIONS = 500;
export const DISPLAY_PREFIX = 'display:';
export const TITLE_MAX = 80;

export function fingerprint(dbPath) {
  let st;
  try {
    st = statSync(dbPath, { bigint: true });
  } catch {
    return null;
  }
  const fp = [String(st.mtimeNs), String(st.size), '0', '0'];
  try {
    const wst = statSync(`${dbPath}-wal`, { bigint: true });
    fp[2] = String(wst.mtimeNs);
    fp[3] = String(wst.size);
  } catch { /* no wal */ }
  return fp;
}

function sameFp(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === 4 && b.length === 4
    && a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

export function plannerTimestamps(conn) {
  let rows;
  try {
    rows = conn.prepare('SELECT metadata FROM steps WHERE step_type = ? ORDER BY idx').all(STEP_PLANNER_RESPONSE);
  } catch {
    return [];
  }
  const stamps = [];
  for (const row of rows) {
    const created = new Msg(row.metadata, STEP_MD_FIELDS).msg(1);
    const sec = created ? created.int(1) : 0;
    if (sec > 0) stamps.push(sec);
  }
  return stamps;
}

export function generationTime(stamps, i, fallbackTs) {
  if (!stamps.length) return fallbackTs;
  return i < stamps.length ? stamps[i] : stamps[stamps.length - 1];
}

export function generationTimestamps(conn, count, fallbackTs) {
  const stamps = plannerTimestamps(conn);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) out[i] = generationTime(stamps, i, fallbackTs);
  return out;
}

export function parseGeneration(data) {
  if (!data || data.length === 0) return null;
  const gen = new Msg(data, GEN_FIELDS);
  const chat = gen.msg(1, CHAT_FIELDS);
  const usage = chat ? chat.msg(4, USAGE_FIELDS) : null;
  if (!usage) return null;
  const planner = gen.msg(3, PLANNER_FIELDS);
  const model = (planner ? planner.str(28) : '') || chat.str(19);
  return [model, chat.str(21), usage.int(2), usage.int(3), usage.int(5), usage.int(9)];
}

function truncateTitle(raw) {
  const text = String(raw || '').trim().split(/\s+/).filter(Boolean).join(' ');
  if (!text) return null;
  const chars = Array.from(text);
  return chars.length <= TITLE_MAX ? text : `${chars.slice(0, TITLE_MAX - 1).join('')}…`;
}

export function firstUserText(conn) {
  let row;
  try {
    row = conn.prepare('SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx LIMIT 1').get();
  } catch {
    return null;
  }
  if (!row || !row.step_payload) return null;
  const ui = new Msg(row.step_payload, STEP_UI_OUTER).msg(19, STEP_UI_INNER);
  return ui ? truncateTitle(ui.str(2)) : null;
}

// ModelUsageStats: 1 model enum, 2 input, 3 output, 5 cache_read, 7 message id,
// 9 thinking, 11 response id.
const USAGE_ID_FIELDS = new Set([1, 2, 3, 5, 7, 9, 11]);
const STEP_USAGE_MD_FIELDS = new Set([1, 7, 8, 9, 28, 32]); // created_at, finished_generating_at, completed_at, usage, retries[].usage, completion stamp

const usageId = (u) => u.str(11) || u.str(7);

const MAX_STEP_SPAN_SEC = 6 * 3600;
function stepEndSec(md, createdSec) {
  for (const fn of [7, 8, 32]) {
    const m = md.msg(fn);
    const s = m ? m.int(1) : 0;
    if (s >= createdSec && s - createdSec <= (fn === 7 ? MAX_STEP_SPAN_SEC : 15 * 60)) return s;
  }
  return createdSec;
}

function stepUsages(md, createdSec) {
  const usages = [[md.msg(9, USAGE_ID_FIELDS), stepEndSec(md, createdSec)]];
  for (const retry of md.msgs(28)) {
    const ts = retry.msg(1)?.int(1);
    usages.push([retry.msg(2, USAGE_ID_FIELDS), Number.isFinite(ts) && ts >= createdSec ? ts : createdSec]);
  }
  return usages;
}

/**
 * Extracts exact timestamps per response/message ID from steps.metadata so
 * gen_metadata calls do not drift when step/generation counts diverge.
 */
export function stepUsageTimestamps(stepRows) {
  const map = new Map();
  for (const row of stepRows) {
    if (!row || !row.metadata) continue;
    const md = new Msg(row.metadata, STEP_USAGE_MD_FIELDS);
    const created = md.msg(1);
    const sec = created ? created.int(1) : 0;
    if (sec <= 0) continue;
    const usages = [md.msg(9, USAGE_ID_FIELDS)];
    for (const retry of md.msgs(28)) usages.push(retry.msg(2, USAGE_ID_FIELDS));
    for (const u of usages) {
      if (!u) continue;
      const id = usageId(u);
      if (id && !map.has(id)) map.set(id, sec);
    }
  }
  return map;
}

/**
 * Extracts step completion timestamps per response/message ID from steps.metadata
 * so quota segments can attribute long responses at settlement time.
 */
export function stepUsageEndTimestamps(stepRows) {
  const map = new Map();
  for (const row of stepRows) {
    if (!row || !row.metadata) continue;
    const md = new Msg(row.metadata, STEP_USAGE_MD_FIELDS);
    const created = md.msg(1);
    const sec = created ? created.int(1) : 0;
    if (sec <= 0) continue;
    for (const [u, endSec] of stepUsages(md, sec)) {
      if (!u) continue;
      const id = usageId(u);
      if (id && !map.has(id)) map.set(id, endSec);
    }
  }
  return map;
}

/**
 * Model calls recorded only in step metadata, not in gen_metadata: context
 * compaction / checkpoint summaries (CHECKPOINT steps) and their retries.
 * Records whose response id is already in gen_metadata are skipped.
 */
export function stepOnlyUsage(stepRows, seenIds, enumModels, fallbackModel, fallbackTs) {
  const calls = [];
  for (const row of stepRows) {
    if (!row || !row.metadata) continue;
    const md = new Msg(row.metadata, STEP_USAGE_MD_FIELDS);
    const created = md.msg(1);
    const sec = created ? created.int(1) : 0;
    for (const [u, endSec] of stepUsages(md, sec)) {
      if (!u) continue;
      const id = usageId(u);
      if (!id || seenIds.has(id)) continue;
      const inp = u.int(2);
      const out = u.int(3);
      const cache = u.int(5);
      const think = u.int(9);
      if (!(inp || out || cache || think)) continue;
      seenIds.add(id);
      const enumNum = u.int(1);
      let model;
      if (enumNum > 0 && enumModels.has(enumNum)) model = enumModels.get(enumNum);
      else if (enumNum > 0) model = `${ENUM_PREFIX}${enumNum}`;
      else model = fallbackModel || 'unknown';
      const ts = sec > 0 ? sec : fallbackTs;
      calls.push(sec > 0 && endSec > sec
        ? [ts, model, inp, out, cache, think, endSec]
        : [ts, model, inp, out, cache, think]);
    }
  }
  return calls;
}

export async function parseDb(dbPath) {
  const p = String(dbPath);
  const fallbackTs = statSync(p).mtimeMs / 1000;
  const conn = await openReadOnlyDb(p);
  let gens;
  let stamps;
  let firstInput;
  let stepRows = [];
  try {
    try {
      gens = conn.prepare('SELECT data FROM gen_metadata ORDER BY idx').all();
    } catch (err) {
      if (!String(err?.message || '').includes('no such table')) throw err;
      conn.prepare('SELECT 1 FROM sqlite_master LIMIT 1').all();
      return { calls: [], names: {}, enums: {}, first_input: null };
    }
    stamps = plannerTimestamps(conn);
    firstInput = firstUserText(conn);
    try {
      stepRows = conn.prepare('SELECT metadata FROM steps ORDER BY idx').all();
    } catch { /* no steps table */ }
  } finally {
    conn.close();
  }

  const idTimestamps = stepUsageTimestamps(stepRows);
  const idEnds = stepUsageEndTimestamps(stepRows);
  const calls = [];
  const names = Object.create(null);
  const seenIds = new Set();
  const enumModels = new Map();
  const modelCounts = new Map();
  for (let i = 0; i < gens.length; i += 1) {
    const g = parseGeneration(gens[i].data);
    const u = new Msg(gens[i].data, GEN_FIELDS).msg(1, CHAT_FIELDS)?.msg(4, USAGE_ID_FIELDS);
    const id = u ? usageId(u) : '';
    if (id) seenIds.add(id);
    if (!g) continue;
    let [model, display] = g;
    const [, , inp, out, cache, think] = g;
    if (!(inp || out || cache || think)) continue;
    if (model) {
      if (display) names[model] = display;
      if (u && u.int(1)) enumModels.set(u.int(1), model);
    } else {
      model = display ? DISPLAY_PREFIX + display : 'unknown';
    }
    modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
    const ts = (id && idTimestamps.has(id)) ? idTimestamps.get(id) : generationTime(stamps, i, fallbackTs);
    const endTs = (id && idEnds.has(id)) ? idEnds.get(id) : ts;
    calls.push(endTs > ts ? [ts, model, inp, out, cache, think, endTs] : [ts, model, inp, out, cache, think]);
  }
  let mainModel = null;
  for (const [m, n] of modelCounts) {
    if (mainModel === null || n > modelCounts.get(mainModel)) mainModel = m;
  }
  calls.push(...stepOnlyUsage(stepRows, seenIds, enumModels, mainModel, fallbackTs));
  return { calls, names: { ...names }, enums: Object.fromEntries(enumModels), first_input: firstInput };
}

function parseWorkspaceUris(raw) {
  if (typeof raw !== 'string') return [];
  const s = raw.trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) return arr.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean);
    } catch { /* fallback to scalar */ }
  }
  return [s];
}

function decodeFileUriPath(uri) {
  if (typeof uri !== 'string') return '';
  let s = uri.trim();
  if (!s) return '';
  if (s.startsWith('file://')) {
    s = s.slice(7);
    if (s.startsWith('/') && /^\/[a-zA-Z](?::|%3[aA])/.test(s)) s = s.slice(1);
  }
  try { s = decodeURIComponent(s); } catch { /* keep raw */ }
  s = s.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^\/[a-zA-Z]:/.test(s)) s = s.slice(1);
  return s;
}

function workspaceBasename(uri) {
  const p = decodeFileUriPath(uri);
  if (!p) return '';
  const idx = p.lastIndexOf('/');
  return idx >= 0 ? p.slice(idx + 1) : p;
}

function normalizeWorkspaceKey(uri) {
  const p = decodeFileUriPath(uri);
  if (!p) return '';
  return /^[a-zA-Z]:/.test(p) ? p.toLowerCase() : p;
}

function loadProjectNames(roots) {
  const dirs = [];
  const candidates = [join(defaultGeminiDir(), 'config', 'projects')];
  for (const [rawRoot] of roots) {
    const r = resolve(expandHome(rawRoot));
    candidates.push(join(dirname(r), 'config', 'projects'));
    candidates.push(join(dirname(dirname(r)), 'config', 'projects'));
  }
  const seenDirs = new Set();
  for (const d of candidates) {
    let rp;
    try {
      const st = statSync(d);
      if (!st.isDirectory()) continue;
      rp = realpathSync(d);
    } catch {
      continue;
    }
    if (seenDirs.has(rp)) continue;
    seenDirs.add(rp);
    dirs.push(rp);
  }
  const names = new Map();
  for (const dir of dirs) {
    let files;
    try { files = readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const obj = JSON.parse(readFileSync(join(dir, f), 'utf8'));
        if (!obj || typeof obj !== 'object' || obj.sidecar) continue;
        const pid = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : f.slice(0, -5);
        const name = typeof obj.name === 'string' ? obj.name.trim() : '';
        if (pid && name && !names.has(pid)) names.set(pid, name);
      } catch { /* ignore invalid project file */ }
    }
  }
  return names;
}

const summaryDbPath = (root) => join(dirname(resolve(expandHome(root))), 'conversation_summaries.db');
const parentTableQuery = 'SELECT conversation_id, parent_id FROM conversation_parents';

function readParentRows(conn, parents, query) {
  try {
    for (const row of conn.prepare(query).iterate()) {
      const id = row.conversation_id ? String(row.conversation_id) : '';
      const pid = row.parent_id ? String(row.parent_id).trim() : '';
      if (id && pid && pid !== id && !parents.has(id)) parents.set(id, pid);
    }
    return true;
  } catch (err) {
    // An absent optional table or column is a complete result for this schema.
    return /no such (?:table|column)\b/i.test(err?.message);
  }
}

async function loadParentLinks(roots) {
  const parents = new Map();
  let incomplete = false;
  for (const path of new Set(roots.map(([root]) => summaryDbPath(root)))) {
    try {
      if (!statSync(path, { throwIfNoEntry: false })) continue;
      const conn = await openReadOnlyDb(path);
      try {
        const summariesRead = readParentRows(conn, parents, "SELECT conversation_id, parent_conversation_id AS parent_id FROM conversation_summaries WHERE parent_conversation_id != ''");
        const parentsRead = readParentRows(conn, parents, parentTableQuery);
        if (!summariesRead || !parentsRead) incomplete = true;
      } finally {
        conn.close();
      }
    } catch { incomplete = true; }
  }
  return { parents, incomplete };
}

export async function loadTitles(roots) {
  const titles = new Map();
  const agents = new Map();
  const parents = new Map(); // conversation id -> parent conversation id (subagents)
  const projects = new Map(); // conversation id -> { id, name }
  const projectNames = loadProjectNames(roots);
  const pidBestName = new Map(); // pid -> { mtime, name }
  const rawProjRows = []; // { id, pid, firstWs, ftsName }
  const seen = new Set();
  for (const [root] of roots) {
    const p = summaryDbPath(root);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (!st.isFile()) continue;
    let rp;
    try { rp = realpathSync(p); } catch { rp = resolve(p); }
    if (seen.has(rp)) continue;
    seen.add(rp);
    try {
      const conn = await openReadOnlyDb(p);
      try {
        const cols = new Set(conn.prepare('PRAGMA table_info(conversation_summaries)').all().map((r) => r.name));
        const ftsProject = new Map();
        try {
          for (const frow of conn.prepare("SELECT conversation_id, project, workspace FROM conversations_fts WHERE project != '' OR workspace != ''").iterate()) {
            const fid = frow.conversation_id ? String(frow.conversation_id) : '';
            const pname = (frow.project && String(frow.project).trim()) || (frow.workspace && String(frow.workspace).trim()) || '';
            if (fid && pname && !ftsProject.has(fid)) ftsProject.set(fid, pname);
          }
        } catch { /* FTS table optional */ }
        const sel = ['conversation_id', 'title', 'preview', 'agent_name', 'parent_conversation_id', 'project_id', 'workspace_uris', 'last_modified_time']
          .map((c, i) => (cols.has(c) ? c : `'' AS c${i}`))
          .join(', ');
        for (const row of conn.prepare(`SELECT ${sel} FROM conversation_summaries`).iterate()) {
          const vals = Object.values(row);
          const cid = row.conversation_id ?? vals[0];
          const title = row.title ?? vals[1];
          const preview = row.preview ?? vals[2];
          const agent = row.agent_name ?? vals[3];
          const parent = row.parent_conversation_id ?? vals[4];
          const projectId = row.project_id ?? vals[5];
          const wsUris = row.workspace_uris ?? vals[6];
          const modTime = String(row.last_modified_time ?? vals[7] ?? '');
          if (!cid) continue;
          const id = String(cid);
          const t = truncateTitle(title || preview || '');
          if (t && !titles.has(id)) titles.set(id, t);
          const a = agent != null ? String(agent).trim() : '';
          if (a && !agents.has(id)) agents.set(id, a);
          const pid = parent != null ? String(parent).trim() : '';
          if (pid && pid !== id && !parents.has(id)) parents.set(id, pid);

          const rawPid = projectId != null ? String(projectId).trim() : '';
          const firstWs = parseWorkspaceUris(wsUris != null ? String(wsUris) : '')[0] || '';
          const ftsName = ftsProject.get(id) || '';
          if (rawPid && rawPid !== 'outside-of-project') {
            const cand = ftsName || workspaceBasename(firstWs);
            if (cand) {
              const prev = pidBestName.get(rawPid);
              if (!prev || (modTime && modTime >= prev.mtime)) pidBestName.set(rawPid, { mtime: modTime, name: cand });
            }
          }
          if (rawPid || firstWs) rawProjRows.push({ id, pid: rawPid, firstWs, ftsName });
        }
        // Newer builds also keep links in a dedicated table.
        readParentRows(conn, parents, parentTableQuery);
      } finally {
        conn.close();
      }
    } catch {
      continue;
    }
  }
  for (const r of rawProjRows) {
    if (projects.has(r.id)) continue;
    if (r.pid === 'outside-of-project') {
      projects.set(r.id, { id: 'outside-of-project', name: null });
    } else if (r.pid) {
      const name = projectNames.get(r.pid) || (pidBestName.get(r.pid)?.name) || r.pid.slice(0, 8);
      projects.set(r.id, { id: r.pid, name });
    } else if (r.firstWs) {
      const wsKey = normalizeWorkspaceKey(r.firstWs);
      if (wsKey) {
        const name = r.ftsName || workspaceBasename(r.firstWs) || null;
        projects.set(r.id, { id: `ws:${wsKey}`, name });
      }
    }
  }
  return [titles, agents, parents, projects, projectNames];
}

const isSafeConversationId = (id) => typeof id === 'string' && /^[a-z0-9_-]+$/i.test(id);
const subagentIndexes = new Map();
const MAX_SUBAGENT_INDEXES = 8;

async function buildSubagentIndex(roots, rootSet, cachePath, stamp) {
  const { parents, incomplete: parentsIncomplete } = await loadParentLinks(roots);
  const { dbs: cachedDbs, enums: cachedEnums, incomplete: cacheIncomplete } = loadCacheFile(cachePath);
  const enums = Object.create(null);
  for (const [k, v] of Object.entries(cachedEnums)) {
    if (typeof v === 'string' && v && !v.startsWith(ENUM_PREFIX)) enums[k] = v;
  }
  const archivedById = new Map();
  for (const [key, entry] of Object.entries(cachedDbs)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.enums && typeof entry.enums === 'object') {
      for (const [k, v] of Object.entries(entry.enums)) {
        if (typeof v === 'string' && v && !v.startsWith(ENUM_PREFIX)) enums[k] = v;
      }
    }
    if (!rootSet.has(normKey(dirname(key)))) continue;
    const base = basename(key);
    const stem = base.endsWith('.db') ? base.slice(0, -3) : base;
    if (!isSafeConversationId(stem)) continue;
    if (typeof entry.parent === 'string' && entry.parent && entry.parent !== stem && !parents.has(stem)) {
      parents.set(stem, entry.parent);
    }
    if (Array.isArray(entry.calls) && entry.calls.length) {
      const prev = archivedById.get(stem);
      if (!prev || rowCalls(entry) > rowCalls(prev)) archivedById.set(stem, entry);
    }
  }
  const kids = new Map();
  for (const [id, pid] of parents) {
    if (!isSafeConversationId(id) || !isSafeConversationId(pid)) continue;
    if (!kids.has(pid)) kids.set(pid, []);
    kids.get(pid).push(id);
  }
  // Only descendants can need a cached fallback if their live DB disappears.
  for (const id of archivedById.keys()) if (!parents.has(id)) archivedById.delete(id);
  return { stamp, kids, enums, archivedById, incomplete: parentsIncomplete || Boolean(cacheIncomplete) };
}

/**
 * Live subagent database paths plus archived subagent entries (when a subagent
 * DB was deleted from disk) and known model enum mappings below `conversationId`.
 */
export async function findSubagentSources(roots, conversationId, cachePath = null) {
  if (!isSafeConversationId(conversationId)) return { dbPaths: [], archivedEntries: [], enums: {}, sourceStamp: '', incomplete: false };
  const dirs = roots.map(([root]) => resolve(expandHome(root)));
  const cacheFile = cachePath ? resolve(expandHome(cachePath)) : null;
  const rootKeys = dirs.map(normKey);
  const indexKey = JSON.stringify([rootKeys, cacheFile && normKey(cacheFile)]);
  const stamps = [];
  for (const db of new Set(dirs.map(summaryDbPath))) {
    stamps.push(fileStamp(db, 'missing'), fileStamp(`${db}-wal`, 'missing'));
  }
  stamps.push(cacheFile ? fileStamp(cacheFile, 'missing') : 'missing');
  const stamp = stamps.join('|');
  let index = subagentIndexes.get(indexKey);
  if (index?.stamp !== stamp) {
    index = await buildSubagentIndex(roots, new Set(rootKeys), cacheFile, stamp);
  }
  if (!index.incomplete) {
    subagentIndexes.delete(indexKey);
    subagentIndexes.set(indexKey, index);
    if (subagentIndexes.size > MAX_SUBAGENT_INDEXES) subagentIndexes.delete(subagentIndexes.keys().next().value);
  }

  const { kids, enums, archivedById } = index;
  const dbPaths = [];
  const archivedEntries = [];
  const seen = new Set([conversationId]);
  const queue = [...(kids.get(conversationId) || [])];
  for (const id of queue) {
    if (seen.has(id)) continue;
    seen.add(id);
    let foundLive = false;
    for (const dir of dirs) {
      const p = join(dir, `${id}.db`);
      if (existsSync(p)) {
        dbPaths.push(p);
        foundLive = true;
        break;
      }
    }
    if (!foundLive && archivedById.has(id)) {
      archivedEntries.push(archivedById.get(id));
    }
    for (const child of kids.get(id) || []) queue.push(child);
  }
  return { dbPaths, archivedEntries, enums, sourceStamp: stamp, incomplete: index.incomplete };
}

/**
 * Database paths of every subagent conversation below `conversationId`
 * (children, grandchildren, ...) that still exist under `roots`.
 */
export async function findSubagentDbs(roots, conversationId) {
  const { dbPaths } = await findSubagentSources(roots, conversationId, null);
  return dbPaths;
}

// --- cache -------------------------------------------------------------------

// Older cache versions are still read so usage from conversations Antigravity has
// since deleted is not lost on upgrade; their live entries are re-parsed.
const READABLE_CACHE_VERSIONS = new Set([4, 5, 6, CACHE_VERSION]);
const normKey = (k) => (process.platform === 'win32' ? k.toLowerCase() : k);
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isValidLedger = (data) => isRecord(data) && data.version === 1 && isRecord(data.convs);
const isValidSnapshots = (data) => isRecord(data) && data.version === 1 && isRecord(data.pools)
  && Object.values(data.pools).every((pool) => isRecord(pool) && Object.values(pool).every(isRecord));

// currentVersion is true only when an existing, usable cache already has this schema.
export function loadCacheFile(cachePath) {
  const empty = { dbs: {}, legacy: {}, enums: {}, currentVersion: false, incomplete: false };
  if (!cachePath) return empty;
  const target = expandHome(cachePath);
  let contents;
  try {
    contents = readFileSync(target, 'utf8');
  } catch (err) {
    return { ...empty, incomplete: err?.code !== 'ENOENT' };
  }
  try {
    const data = JSON.parse(contents);
    if (isRecord(data) && READABLE_CACHE_VERSIONS.has(data.version) && isRecord(data.dbs)) {
      const legacy = isRecord(data.legacy) ? data.legacy : {};
      const enums = isRecord(data.enums) ? data.enums : {};
      if (data.version === CACHE_VERSION) return { dbs: data.dbs, legacy, enums, currentVersion: true, incomplete: false };
      const out = Object.create(null);
      for (const [k, v] of Object.entries(data.dbs)) {
        if (v && typeof v === 'object') out[k] = { ...v, stale: true };
      }
      return { dbs: out, legacy: {}, enums, currentVersion: false, incomplete: false };
    }
  } catch (err) {
    if (!(err instanceof SyntaxError)) return empty;
  }
  quarantineCorruptFile(target);
  return empty;
}

export function loadCache(cachePath) {
  return loadCacheFile(cachePath).dbs;
}

export const isCallRow = (r) => Array.isArray(r) && r.length >= 6 && Number.isFinite(r[0]) && typeof r[1] === 'string'
  && Number.isFinite(r[2]) && Number.isFinite(r[3]) && Number.isFinite(r[4]) && Number.isFinite(r[5])
  && (r.length < 8 || (Number.isSafeInteger(r[6]) && r[6] >= 0));

const rowCalls = (entry) => {
  let n = 0;
  for (const r of entry.calls) {
    if (isCallRow(r)) n += r.length >= 8 ? r[6] : 1;
  }
  return n;
};

const rowTokens = (entry) => entry.calls.reduce((sum, r) => isCallRow(r) ? sum + r[2] + r[3] + r[4] + r[5] : sum, 0);
const archiveMetadata = ['parent', 'agent', 'project_id', 'project_name', 'first_input', 'title', 'label'];
const cacheMetadata = ['title', 'parent', 'agent', 'project_id', 'project_name', 'archived'];

function archivedUsageChanged(previous, entry) {
  if (previous?.bucket_sec !== entry.bucket_sec || !Array.isArray(previous?.calls)) return true;
  if (previous.calls === entry.calls) return false;
  return previous.calls.length !== entry.calls.length
    || rowCalls(previous) !== rowCalls(entry)
    || rowTokens(previous) !== rowTokens(entry)
    || JSON.stringify(entry.calls) !== JSON.stringify(previous.calls);
}

// Keep the most complete usage and fill missing metadata even from a smaller scan.
function mergeArchive(previous, candidate) {
  if (!Array.isArray(previous?.calls)) return candidate;
  if (previous === candidate || !Array.isArray(candidate?.calls)) return previous;
  const delta = rowCalls(candidate) - rowCalls(previous);
  const tokenDelta = delta === 0 ? rowTokens(candidate) - rowTokens(previous) : 0;
  const betterUsage = delta > 0 || (delta === 0 && tokenDelta > 0);
  const finer = delta === 0 && tokenDelta === 0
    && candidate.bucket_sec === ARCHIVE_BUCKET_SEC && previous.bucket_sec !== ARCHIVE_BUCKET_SEC;
  const best = betterUsage || finer ? candidate : previous;
  const other = best === candidate ? previous : candidate;
  const additions = archiveMetadata.filter((k) => !best[k] && other[k]
    && (k !== 'project_name' || !best.project_id || best.project_id === other.project_id));
  if (!additions.length) return best;
  return { ...best, ...Object.fromEntries(additions.map((k) => [k, other[k]])) };
}

/**
 * Reads another history cache (older plugin builds, other installs, backups:
 * versions 3–7 share the call-row layout) and returns its entries for
 * conversation databases that no longer exist, as { key: entry }.
 */
export function readLegacyCache(filePath) {
  let data;
  try {
    data = JSON.parse(readFileSync(expandHome(filePath), 'utf8'));
  } catch {
    return {};
  }
  if (!data || typeof data !== 'object' || ![3, 4, 5, 6, CACHE_VERSION].includes(data.version) || !data.dbs || typeof data.dbs !== 'object' || Array.isArray(data.dbs)) {
    return {};
  }
  const out = Object.create(null);
  for (const [key, e] of Object.entries(data.dbs)) {
    if (!e || typeof e !== 'object' || !Array.isArray(e.calls)) continue;
    const calls = e.calls.filter(isCallRow);
    if (!calls.length || existsSync(key)) continue;
    out[resolve(key)] = {
      calls,
      names: e.names && typeof e.names === 'object' && !Array.isArray(e.names) ? e.names : {},
      first_input: typeof e.first_input === 'string' ? e.first_input : null,
      ...Object.fromEntries(archiveMetadata.filter((k) => typeof e[k] === 'string').map((k) => [k, e[k]])),
      ...(isRecord(e.enums) ? { enums: e.enums } : {}),
      ...(e.archived ? { archived: true } : {}),
      ...(e.bucket_sec === ARCHIVE_BUCKET_SEC ? { bucket_sec: ARCHIVE_BUCKET_SEC } : {}),
    };
  }
  return out;
}

const legacyStamp = (p) => {
  try {
    const st = statSync(p);
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return null;
  }
};

/**
 * History caches left by other plugin builds / installs and backups under
 * Antigravity's sidecar data folder (files named *history-cache.json, depth <= 4).
 */
export function findLegacyHistoryCaches(geminiDir = defaultGeminiDir(), maxDepth = 4) {
  const root = join(expandHome(geminiDir), 'antigravity', 'sidecar_data');
  const out = [];
  const walk = (dir, depth) => {
    let ents;
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < maxDepth) walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('history-cache.json')) {
        out.push(full);
      }
    }
  };
  walk(root, 0);
  return out.sort(cmpCode);
}

// --- weekly quota cycles ----------------------------------------------------

export const WEEK_SEC = 7 * 24 * 3600;
export const MIN_CYCLE_USED_FRACTION = 0.05;
export const MIN_DELTA_FINE_FRACTION = 0.03;
export const MIN_DELTA_COARSE_FRACTION = 0.05;

const SNAPSHOT_FIELDS = [
  'weekly_value_usd', 'observed_cost_usd', 'cycle_cost_usd', 'observed_calls', 'cycle_calls',
  'segments', 'segment_baseline_usd', 'daily_segments',
  'eval_used_fraction', 'external_used_fraction', 'used_fraction', 'cost_estimated', 'cost_partial',
];

function applyCycleSnapshots(snapshots, pk, cycles, nowMs, pricingSource, save = false) {
  let dirty = false;
  for (const cy of cycles) {
    const resetMs = Date.parse(cy.reset_time);
    if (cy.is_current || !(cy.ended_at || (resetMs && nowMs - resetMs >= 3600_000))) continue;
    const snap = snapshots.pools[pk]?.[cy.reset_time];
    if (save && cy.frozen) continue;
    const lostCalls = snap && cy.observed_calls < (snap.observed_calls || 0);
    if (!save && lostCalls && (snap.daily_segments || cy.cycle_calls < snap.cycle_calls)) {
      for (const field of SNAPSHOT_FIELDS) if (Object.hasOwn(snap, field)) cy[field] = snap[field];
      if (snap.daily_metrics) {
        cy.daily_segments = cy.daily_segments.map((day, i) => ({ ...day, ...snap.daily_metrics[i] }));
      }
      cy.frozen = true;
    } else if (save) {
      const values = Object.fromEntries(SNAPSHOT_FIELDS.map((field) => [field, cy[field]]));
      values.daily_segments = cy.daily_segments.map(publicCalendarBar);
      values.daily_metrics = cy.daily_segments.map(({ model_costs, concurrency_minutes, boundary_minutes }) => ({
        model_costs, concurrency_minutes, boundary_minutes,
      }));
      if (snap?.pricing_source === pricingSource && Object.keys(values).every((field) =>
        JSON.stringify(snap[field]) === JSON.stringify(values[field]))) continue;
      const pool = snapshots.pools[pk] ??= {};
      pool[cy.reset_time] = { ...values, frozen_at: new Date().toISOString(), pricing_source: pricingSource };
      dirty = true;
    }
  }
  return dirty;
}
const GAP_MIN_DURATION_MS = 2 * 3600_000;
const SETTLE_LAG_SEC = 90;
const BOUNDARY_LAG_CUR_SHARE = 0.20;
const BOUNDARY_LAG_NEXT_SHARE = 0.25;
const RAW_LAG_MERGE_MAX_DELTA = 0.20;
const DISP_MIN_DELTA = 0.04;
const DISP_MAX_TARGET_DELTA = 0.07;
const DISP_LOW_CONF_DELTA = 0.03;
const DISP_VALLEY_LOOKAHEAD = 0.015;
const isFineFraction = (rem) => Math.abs(rem * 100 - Math.round(rem * 100)) > 1e-4;
const WIN_KEYS = ['today', 'd7', 'd30', 'all'];
const emptyWinCost = () => ({ today: 0, d7: 0, d30: 0, all: 0 });

function localDayStartSec(dk) {
  if (!dk || dk.startsWith('0000-')) return -Infinity;
  const [y, m, d] = dk.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1).getTime() / 1000;
}

function addTuple4(dst, parts, cost) {
  dst[0] += parts ? parts[0] : 0;
  dst[1] += parts ? parts[1] : 0;
  dst[2] += parts ? parts[2] : 0;
  dst[3] += cost || 0;
}

function addConvModelTuple(convMap, cid, model, parts, cost) {
  let mMap = convMap.get(cid);
  if (!mMap) {
    mMap = new Map();
    convMap.set(cid, mMap);
  }
  let tup = mMap.get(model);
  if (!tup) {
    tup = [0, 0, 0, 0];
    mMap.set(model, tup);
  }
  addTuple4(tup, parts, cost);
}

function addModelWinTuple(modMap, model, winKeys, parts, cost) {
  let wObj = modMap.get(model);
  if (!wObj) {
    wObj = { today: [0, 0, 0, 0], d7: [0, 0, 0, 0], d30: [0, 0, 0, 0], all: [0, 0, 0, 0] };
    modMap.set(model, wObj);
  }
  for (const wk of winKeys) addTuple4(wObj[wk], parts, cost);
}

function mergeConvModelParts(dst, src) {
  for (const [cid, srcModels] of src) {
    let dstModels = dst.get(cid);
    if (!dstModels) {
      dstModels = new Map();
      dst.set(cid, dstModels);
    }
    for (const [m, tup] of srcModels) {
      let dTup = dstModels.get(m);
      if (!dTup) {
        dstModels.set(m, [...tup]);
      } else {
        dTup[0] += tup[0];
        dTup[1] += tup[1];
        dTup[2] += tup[2];
        dTup[3] += tup[3];
      }
    }
  }
}

function mergeModelWinParts(dst, src) {
  for (const [m, srcWin] of src) {
    let dstWin = dst.get(m);
    if (!dstWin) {
      dst.set(m, {
        today: [...srcWin.today],
        d7: [...srcWin.d7],
        d30: [...srcWin.d30],
        all: [...srcWin.all],
      });
    } else {
      for (const wk of WIN_KEYS) {
        const a = dstWin[wk];
        const b = srcWin[wk];
        a[0] += b[0];
        a[1] += b[1];
        a[2] += b[2];
        a[3] += b[3];
      }
    }
  }
}

function buildSettledDisplayRawSegments(src) {
  if (!Array.isArray(src) || src.length < 2) return [];
  const n = src.length;
  const sufMin = new Array(n);
  sufMin[n - 1] = src[n - 1].used;
  for (let i = n - 2; i >= 0; i -= 1) {
    sufMin[i] = Math.min(src[i].used, sufMin[i + 1]);
  }
  const settled = [];
  for (let i = 0; i < n; i += 1) {
    if (i > 0 && i < n - 1 && src[i].used > sufMin[i + 1] + 1e-6) continue;
    const prev = settled.at(-1);
    if (prev && src[i].ms === prev.ms) {
      Object.assign(prev, src[i]);
      continue;
    }
    if (prev && src[i].used <= prev.used + 1e-6) {
      // A conflicting reading at this same instant cannot extend the preceding plateau.
      if (Math.abs(src[i].used - prev.used) <= 1e-6 && src[i + 1]?.ms !== src[i].ms) prev.endMs = src[i].ms;
      continue;
    }
    const isValley = i === 0 || (i > 0 && src[i - 1].used > src[i].used + 1e-4);
    settled.push({ ...src[i], endMs: src[i].ms, isValley });
  }
  if (settled.length < 2) return [];

  const rawSegs = [];
  for (let i = 1; i < settled.length; i += 1) {
    const a = settled[i - 1];
    const b = settled[i];
    if (b.ms <= a.ms || b.used <= a.used) continue;
    const delta = roundN(b.used - a.used, 8);
    if (delta <= 0) continue;
    let rawObsCount = 0;
    for (const pt of src) {
      if (pt.ms > a.endMs && pt.ms < b.ms) rawObsCount += 1;
    }
    const blindGapMs = Math.max(0, b.ms - a.endMs);
    rawSegs.push({
      startSec: a.ms / 1000,
      activeStartSec: a.endMs / 1000,
      blindGapMs,
      isGap: blindGapMs >= GAP_MIN_DURATION_MS && rawObsCount === 0 && delta >= 0.005,
      inEvalWindow: true,
      fine: isFineFraction(a.rem) || isFineFraction(b.rem),
      costByModel: new Map(),
      records: [],
      endSec: b.ms / 1000,
      startInclusive: a.used <= 0,
      delta,
      endIsValley: Boolean(b.isValley),
      durationMs: b.ms - a.ms,
      rawObsCount,
      calls: 0,
      costUsd: 0,
      costPartial: false,
      costEstimated: false,
      modelUsd: new Map(),
      minConvs: new Map(),
      winCost: emptyWinCost(),
      convModelParts: new Map(),
      modelWinParts: new Map(),
    });
  }
  return rawSegs;
}

function boundaryLagRiskCost(leftSeg, rightSeg = null, lagSec = SETTLE_LAG_SEC) {
  let cost = 0;
  for (const r of leftSeg.records) {
    if (r.cost > 0 && leftSeg.endSec - r.qts <= lagSec) cost += r.cost;
  }
  for (const r of rightSeg?.records || []) {
    if (r.cost > 0 && Number.isFinite(r.startSec) && r.startSec < leftSeg.endSec) cost += r.cost;
  }
  return cost;
}

function mergeModelCosts(dst, src) {
  for (const [model, cost] of src) {
    const current = dst.get(model);
    if (!current) dst.set(model, { ...cost });
    else {
      current.in += cost.in;
      current.out += cost.out;
      current.cache += cost.cache;
      current.total += cost.total;
    }
  }
}

function mergeRawSegInto(dst, src) {
  if (src.endSec >= dst.endSec) dst.endIsValley = src.endIsValley;
  dst.startSec = Math.min(dst.startSec, src.startSec);
  dst.endSec = Math.max(dst.endSec, src.endSec);
  dst.durationMs = (dst.endSec - dst.startSec) * 1000;
  dst.delta = roundN(dst.delta + src.delta, 8);
  dst.calls += src.calls;
  dst.costUsd += src.costUsd;
  dst.costPartial ||= src.costPartial;
  dst.costEstimated ||= src.costEstimated;
  dst.isGap ||= src.isGap;
  dst.fine ||= src.fine;
  if (Number.isFinite(src.lastLegacySec)) dst.lastLegacySec = Math.max(dst.lastLegacySec ?? -Infinity, src.lastLegacySec);
  for (const record of src.records) dst.records.push(record);
  if (dst.costByModel) mergeModelCosts(dst.costByModel, src.costByModel);
  for (const [model, cost] of src.modelUsd) dst.modelUsd.set(model, (dst.modelUsd.get(model) || 0) + cost);
  for (const [minute, ids] of src.minConvs) {
    const members = dst.minConvs.get(minute);
    if (!members) dst.minConvs.set(minute, new Set(ids));
    else for (const id of ids) members.add(id);
  }
  for (const wk of WIN_KEYS) dst.winCost[wk] += src.winCost[wk];
  mergeConvModelParts(dst.convModelParts, src.convModelParts);
  mergeModelWinParts(dst.modelWinParts, src.modelWinParts);
}

// Assign settlement lag before calibration so the fit, cycle denominator and
// display all see the same local/external boundaries.
function settleSegmentCalls(cy) {
  const raw = cy._dispRawSegs;
  for (const seg of raw) {
    seg.startSec = seg.records.reduce((start, r) => Math.min(start, r.qts), seg.activeStartSec);
    seg.durationMs = (seg.endSec - seg.startSec) * 1000;
  }
  // Empty drops can settle a previous call or overlap the start of a later call.
  const withSpill = [];
  for (const [i, seg] of raw.entries()) {
    if (!seg.calls && seg.delta > 0) {
      const prev = withSpill.at(-1);
      const next = raw[i + 1];
      const short = seg.durationMs <= 20 * 60_000;
      const legacy = prev?.lastLegacySec <= seg.startSec && seg.endSec - prev.lastLegacySec <= 15 * 60;
      if (prev?.calls && (legacy || (short && prev.records.some((r) => seg.startSec - r.qts <= 20 * 60)))) {
        mergeRawSegInto(prev, seg);
        continue;
      }
      if (short && next?.calls && next.records.some((r) => r.startSec <= seg.endSec + 60)) {
        mergeRawSegInto(next, seg);
        continue;
      }
    }
    withSpill.push(seg);
  }
  // Both windows can have local calls while sharing a settlement boundary.
  const reconciled = [];
  for (const next of withSpill) {
    const cur = reconciled.at(-1);
    if (cur?.calls && next.calls && !cur.isGap && !next.isGap
      && next.endSec - cur.endSec <= 20 * 60 && roundN(cur.delta + next.delta, 8) <= RAW_LAG_MERGE_MAX_DELTA) {
      const lagRisk = boundaryLagRiskCost(cur, next);
      if (lagRisk > 0 && lagRisk >= BOUNDARY_LAG_NEXT_SHARE * (lagRisk + next.costUsd)) {
        mergeRawSegInto(cur, next);
        continue;
      }
    }
    reconciled.push(next);
  }
  for (const seg of reconciled) seg.isExternal = !seg.calls && seg.delta >= 0.005;
  cy._segments = cy._dispRawSegs = reconciled;
}

function finalizeCycleDisplaySegments(cy, effectiveUsed, effectiveCost, cal, isCurrent = false) {
  const newAcc = (raw) => {
    const modelUsd = new Map();
    if (raw.modelUsd) {
      for (const [m, v] of raw.modelUsd) modelUsd.set(m, v);
    }
    const minConvs = new Map();
    if (raw.minConvs) {
      for (const [mk, s] of raw.minConvs) minConvs.set(mk, new Set(s));
    }
    const convModelParts = new Map();
    if (raw.convModelParts) mergeConvModelParts(convModelParts, raw.convModelParts);
    const modelWinParts = new Map();
    if (raw.modelWinParts) mergeModelWinParts(modelWinParts, raw.modelWinParts);
    return {
      startSec: raw.startSec,
      endSec: raw.endSec,
      delta: raw.delta,
      durationMs: raw.durationMs,
      calls: raw.calls || 0,
      costUsd: raw.costUsd || 0,
      costPartial: Boolean(raw.costPartial),
      costEstimated: Boolean(raw.costEstimated),
      isExternal: Boolean(raw.isExternal),
      isGap: Boolean(raw.isGap),
      oneSample: Boolean(raw.oneSample),
      records: [...(raw.records || [])],
      modelUsd,
      minConvs,
      winCost: raw.winCost ? { ...raw.winCost } : emptyWinCost(),
      convModelParts,
      modelWinParts,
    };
  };

  const merged = [];
  if (!cy._dispRawSegs.length) {
    if (cy.observed_calls > 0 || effectiveUsed > 0) {
      const mUsd = new Map();
      for (const [m, mv] of cy._evalCostByModel || []) mUsd.set(m, mv.total);
      merged.push(newAcc({
        startSec: cy._evalStartSec,
        endSec: cy._evalObsSec,
        delta: effectiveUsed,
        records: cy._evalRecords,
        modelWinParts: cy._obsModelWinParts,
        durationMs: Math.max(0, (cy._evalObsSec - cy._evalStartSec) * 1000),
        calls: cy.observed_calls,
        costUsd: effectiveCost,
        costPartial: cy.cost_partial,
        isExternal: cy.observed_calls === 0 && effectiveUsed >= 0.005,
        isGap: false,
        oneSample: true,
        modelUsd: mUsd,
        minConvs: cy._evalConvs,
      }));
    }
  } else {
    const rawList = cy._dispRawSegs;
    const totalRawDelta = rawList.reduce((s, x) => s + x.delta, 0);
    const minDelta = Math.max(DISP_MIN_DELTA, Math.min(DISP_MAX_TARGET_DELTA, roundN((totalRawDelta || cy.used_fraction) / 10, 4)));
    const isSpecialRaw = (r) => r.isExternal || (r.isGap && r.delta >= DISP_LOW_CONF_DELTA);
    let cur = null;
    const flush = () => {
      if (!cur) return;
      const prev = merged.at(-1);
      if (prev && !prev.isExternal && cur.delta < DISP_LOW_CONF_DELTA) mergeRawSegInto(prev, cur);
      else merged.push(cur);
      cur = null;
    };

    for (let idx = 0; idx < rawList.length; idx += 1) {
      const raw = rawList[idx];
      if (isSpecialRaw(raw)) {
        flush();
        if (raw.isExternal && merged.at(-1)?.isExternal) mergeRawSegInto(merged.at(-1), raw);
        else merged.push(newAcc(raw));
        continue;
      }
      if (!cur) cur = newAcc(raw);
      else mergeRawSegInto(cur, raw);

      const startsAtReset = cy._startSec !== null && Math.abs(cur.startSec - cy._startSec) <= 60;
      const initResJump = startsAtReset && (cur.durationMs < 15 * 60_000 || cur.costUsd < 10);
      if (!initResJump && cur.delta >= minDelta) {
        let waitForValley = false;
        if (!raw.endIsValley) {
          let ahead = 0;
          for (let j = idx + 1; j < rawList.length; j += 1) {
            if (isSpecialRaw(rawList[j])) break;
            ahead += rawList[j].delta;
            if (ahead > DISP_VALLEY_LOOKAHEAD) break;
            if (rawList[j].endIsValley) {
              waitForValley = true;
              break;
            }
          }
        }
        let lagAmbiguous = false;
        const nextRaw = rawList[idx + 1];
        if (nextRaw && !isSpecialRaw(nextRaw) && nextRaw.endSec - cur.endSec <= 20 * 60
          && cur.delta < Math.max(minDelta * 3, 0.20)) {
          const lagRisk = boundaryLagRiskCost(cur, nextRaw);
          const curShare = cur.costUsd > 0 ? lagRisk / cur.costUsd : 0;
          const nextShare = lagRisk + nextRaw.costUsd > 0 ? lagRisk / (lagRisk + nextRaw.costUsd) : 0;
          lagAmbiguous = lagRisk > 0 && (curShare >= BOUNDARY_LAG_CUR_SHARE || nextShare >= BOUNDARY_LAG_NEXT_SHARE);
        }
        if (!waitForValley && !lagAmbiguous) {
          merged.push(cur);
          cur = null;
        }
      }
    }
    flush();
  }

  const mergedMeta = [];
  const segments = merged.map((seg, segIdx) => {
    let calibratedCost = seg.costUsd;
    if (cal.calibrated) {
      calibratedCost = 0;
      for (const [model, wins] of seg.modelWinParts) calibratedCost += calibratedCallCost(cal, model, ...wins.all.slice(0, 3));
    }
    const bar = {
      start_at: new Date(seg.startSec * 1000).toISOString(),
      end_at: new Date(seg.endSec * 1000).toISOString(),
      used_delta: seg.delta,
      cost_usd: seg.costUsd,
      calibrated_cost_usd: calibratedCost,
      external_delta: seg.isExternal ? seg.delta : 0,
      calls: seg.calls,
      cost_partial: seg.costPartial,
      is_gap: seg.isGap,
      one_sample: seg.oneSample,
    };
    calendarValue(bar, null);
    if (isCurrent && segIdx === merged.length - 1 && !seg.isExternal && seg.costUsd > 0
      && boundaryLagRiskCost(seg) / seg.costUsd >= BOUNDARY_LAG_CUR_SHARE) {
      bar.low_confidence = true;
    }
    calendarMetrics(bar, Object.fromEntries(seg.modelUsd), histogramOf(seg.minConvs));
    mergedMeta.push({
      records: seg.records,
      minConvs: seg.minConvs,
      startSec: seg.startSec,
      endSec: seg.endSec,
      delta: seg.delta,
      costUsd: seg.costUsd,
      isExternal: seg.isExternal,
      isGap: seg.isGap,
      lowConfidence: bar.low_confidence,
      winCost: seg.winCost,
      convModelParts: seg.convModelParts,
      modelWinParts: seg.modelWinParts,
    });
    return bar;
  });
  return { segments, mergedMeta };
}

function rateBar(bar, baseline) {
  const value = bar.implied_weekly_usd;
  bar.burn_ratio = value > 0 && baseline > 0 ? roundN(baseline / value, 2) : null;
  if (bar.burn_ratio === null || bar.kind === 'external') return;
  bar.kind = bar.low_confidence ? 'normal' : bar.burn_ratio >= 1.4 ? 'surge' : bar.burn_ratio <= 0.72 ? 'slow' : 'normal';
}

function calendarDay(d, offset = 0) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset);
}

// Use local calendar midnights, including 23/25-hour days. A call settling
// exactly at midnight belongs to the new day, even at a segment's right edge.
function dayIntervals(start, end, visit) {
  for (let d = calendarDay(new Date(start)); d <= end;) {
    const next = calendarDay(d, 1);
    if (+d < end || start === end) visit(localDateKey(d), Math.max(+d, start), Math.min(+next, end));
    d = next;
  }
}

function calendarMetrics(bar, models, histogram) {
  let maxCost = 0;
  bar.top_model = null;
  for (const [model, cost] of Object.entries(models)) {
    if (cost > maxCost) {
      bar.top_model = model;
      maxCost = cost;
    }
  }
  bar.top_model_pct = bar.cost_usd > 0 ? roundN(100 * maxCost / bar.cost_usd, 1) : 0;
  const levels = Object.keys(histogram).filter((n) => histogram[n] > 0).map(Number).sort((a, b) => a - b);
  const minutes = Object.values(histogram).reduce((sum, n) => sum + n, 0);
  let rank = Math.floor((minutes - 1) * 0.9);
  bar.peak_concurrency = levels.at(-1) || 0;
  bar.p90_concurrency = levels.find((level) => (rank -= histogram[level]) < 0) || 0;
}

function calendarValue(bar, base) {
  const local = bar.used_delta - bar.external_delta;
  bar.implied_weekly_usd = local > 1e-8 && bar.calibrated_cost_usd > 0
    ? roundN(bar.calibrated_cost_usd / local, 2) : null;
  bar.usd_per_pct = bar.implied_weekly_usd === null ? null : roundN(bar.implied_weekly_usd / 100, 2);
  bar.low_confidence = local > 1e-8 && (local < DISP_LOW_CONF_DELTA || bar.cost_partial);
  bar.kind = bar.implied_weekly_usd !== null ? 'normal'
    : bar.calls || local > 1e-8 ? 'unvalued' : bar.external_delta > 0 ? 'external' : 'idle';
  rateBar(bar, base);
}

function calendarSummary(children, start, end, base) {
  const bar = {
    start_at: new Date(start).toISOString(), end_at: new Date(end).toISOString(),
    used_delta: 0, external_delta: 0, cost_usd: 0, calibrated_cost_usd: 0,
    calls: 0, cost_partial: false, is_gap: false,
  };
  for (const child of children) {
    for (const k of ['used_delta', 'external_delta', 'cost_usd', 'calibrated_cost_usd', 'calls']) bar[k] += child[k];
    bar.cost_partial ||= child.cost_partial;
    bar.is_gap ||= child.is_gap;
  }
  calendarValue(bar, base);
  return bar;
}

function histogramOf(minutes) {
  const counts = {};
  for (const members of minutes.values()) counts[members.size] = (counts[members.size] || 0) + 1;
  return counts;
}

function cycleCalendarDays(cy, metadata, firstDayMs, nowMs, cal) {
  const days = new Map();
  const base = cy.segment_baseline_usd;
  function touch(date, start, end) {
    if (!days.has(date)) days.set(date, { start, end, segments: [], models: Object.create(null), minutes: new Map() });
    const day = days.get(date);
    day.start = Math.min(day.start, start);
    day.end = Math.max(day.end, end);
    return day;
  }
  const start = Math.max(firstDayMs, Date.parse(cy.cycle_start || cy.first_seen_at));
  const end = Math.min(nowMs, Date.parse(cy.ended_at || cy.reset_time));
  if (end >= start) dayIntervals(start, end, touch);

  for (const [i, seg] of cy.segments.entries()) {
    const meta = metadata[i];
    const a = Date.parse(seg.start_at);
    const b = Date.parse(seg.end_at);
    const pieces = new Map();
    function piece(date, from, to) {
      if (!pieces.has(date)) pieces.set(date, {
        from, to, calls: 0, cost: 0, calibrated: 0, partial: false,
        models: Object.create(null), minutes: new Map(),
      });
      return pieces.get(date);
    }
    const from = Math.max(firstDayMs, a);
    const to = Math.min(nowMs, b);
    if (from <= to) dayIntervals(from, to, piece);
    for (const { qts, model, parts, cost, n } of meta.records) {
      const at = qts * 1000;
      if (at < firstDayMs || at > nowMs) continue;
      const date = localDateKey(new Date(at));
      const p = piece(date, at, at);
      p.calls += n;
      p.partial ||= cost === null;
      if (parts) {
        p.cost += cost;
        p.calibrated += cal.calibrated ? calibratedCallCost(cal, model, ...parts) : cost;
        p.models[model] = (p.models[model] || 0) + cost;
      }
      const minute = Math.floor(qts / 60);
      p.minutes.set(minute, meta.minConvs.get(minute));
    }
    for (const [date, p] of pieces) {
      const day = touch(date, p.from, p.to);
      const share = seg.cost_usd > 0 ? p.cost / seg.cost_usd : seg.calls ? p.calls / seg.calls
        : b > a ? (p.to - p.from) / (b - a) : 1;
      if (!share && !p.calls) continue;
      const part = {
        start_at: new Date(p.from).toISOString(), end_at: new Date(p.to).toISOString(),
        used_delta: seg.used_delta * share, external_delta: seg.external_delta * share,
        cost_usd: p.cost, calibrated_cost_usd: p.calibrated, calls: p.calls,
        cost_partial: p.partial, is_gap: seg.is_gap, one_sample: seg.one_sample,
      };
      calendarValue(part, base);
      calendarMetrics(part, p.models, histogramOf(p.minutes));
      day.segments.push(part);
      for (const [m, v] of Object.entries(p.models)) day.models[m] = (day.models[m] || 0) + v;
      for (const [minute, members] of p.minutes) {
        if (!day.minutes.has(minute)) day.minutes.set(minute, new Set());
        for (const id of members) day.minutes.get(minute).add(id);
      }
    }
  }
  return [...days].sort(([a], [b]) => cmpCode(a, b)).map(([date, d]) => {
    const bar = calendarSummary(d.segments, d.start, d.end, base);
    const concurrency = histogramOf(d.minutes);
    const minutes = [...d.minutes.keys()].sort((a, b) => a - b);
    const edges = {};
    if (minutes.length) {
      for (const minute of [minutes[0], minutes.at(-1)]) edges[minute] = [...d.minutes.get(minute)];
    }
    calendarMetrics(bar, d.models, concurrency);
    // Two cycles can share a minute at reset. Only their boundary minutes
    // need conversation IDs to combine the concurrency histograms exactly.
    return { date, ...bar, segments: d.segments, model_costs: d.models, concurrency_minutes: concurrency, boundary_minutes: edges };
  });
}

function calendarRollup(children, base) {
  const bar = calendarSummary(children, children[0].start_at, children.at(-1).end_at, base);
  const models = Object.create(null);
  const histogram = {};
  const boundaries = new Map();
  for (const child of children) {
    for (const [m, v] of Object.entries(child.model_costs || {})) models[m] = (models[m] || 0) + v;
    for (const [k, n] of Object.entries(child.concurrency_minutes || {})) histogram[k] = (histogram[k] || 0) + n;
    for (const [minute, ids] of Object.entries(child.boundary_minutes || {})) {
      const previous = boundaries.get(minute);
      if (!previous) boundaries.set(minute, new Set(ids));
      else {
        histogram[previous.size]--;
        histogram[ids.length]--;
        for (const id of ids) previous.add(id);
        histogram[previous.size] = (histogram[previous.size] || 0) + 1;
      }
    }
  }
  calendarMetrics(bar, models, histogram);
  return { ...bar, model_costs: models, concurrency_minutes: histogram };
}

function publicCalendarBar({ model_costs, concurrency_minutes, boundary_minutes, ...bar }) {
  return bar;
}

function poolCalendar(cycles, baseline) {
  const byDay = new Map();
  const byWeek = new Map();
  for (const cy of [...cycles].reverse()) {
    for (const day of cy.daily_segments) {
      if (!byDay.has(day.date)) byDay.set(day.date, []);
      byDay.get(day.date).push(day);
    }
  }
  const daily = [];
  for (const date of [...byDay.keys()].sort()) {
    const children = byDay.get(date).sort((a, b) => cmpCode(a.start_at, b.start_at));
    const day = { date, ...calendarRollup(children, baseline), segments: children.flatMap((d) => d.segments) };
    daily.push(day);
    const d = new Date(localDayStartSec(date) * 1000);
    const monday = localDateKey(calendarDay(d, -((d.getDay() + 6) % 7)));
    if (!byWeek.has(monday)) byWeek.set(monday, []);
    byWeek.get(monday).push(day);
  }
  const weekly = [...byWeek].map(([week_start, days]) => ({
    week_start, week_end: localDateKey(calendarDay(new Date(localDayStartSec(week_start) * 1000), 6)),
    ...publicCalendarBar(calendarRollup(days, baseline)), days: days.map(publicCalendarBar),
  }));
  return { baseline_usd: baseline, daily: daily.map(publicCalendarBar), weekly };
}

function normalizeCycleObsPoints(rawObs, resetMs, fallbackObs) {
  return normalizeObservations(rawObs?.length ? rawObs : [fallbackObs], resetMs).map((p) => ({
    ms: Date.parse(p.observed_at), rem: p.remaining_fraction, used: p.used_fraction,
  }));
}

function pickBestDeltaPair(obsPoints, saturated) {
  if (!Array.isArray(obsPoints) || obsPoints.length < 2) return null;
  let bestUnsat = null;
  for (let i = 0; i < obsPoints.length; i += 1) {
    const a = obsPoints[i];
    for (let j = i + 1; j < obsPoints.length; j += 1) {
      const b = obsPoints[j];
      if (b.ms <= a.ms || b.rem <= 0 || b.used <= a.used) continue;
      const delta = roundN(b.used - a.used, 8);
      if (delta <= 0) continue;
      if (
        !bestUnsat
        || delta > bestUnsat.delta
        || (delta === bestUnsat.delta && (a.ms < bestUnsat.start.ms || (a.ms === bestUnsat.start.ms && b.ms < bestUnsat.end.ms)))
      ) {
        bestUnsat = { start: a, end: b, delta };
      }
    }
  }
  if (!saturated || (bestUnsat && bestUnsat.delta >= 0.2)) return bestUnsat;
  const firstSat = obsPoints.find((p) => p.rem <= 0);
  if (!firstSat) return bestUnsat;
  let minPre = null;
  for (const p of obsPoints) {
    if (p.ms >= firstSat.ms || p.used >= firstSat.used) continue;
    if (!minPre || p.used < minPre.used || (p.used === minPre.used && p.ms < minPre.ms)) {
      minPre = p;
    }
  }
  if (!minPre) return bestUnsat;
  const satDelta = roundN(1 - minPre.used, 8);
  if (satDelta > 0 && (!bestUnsat || satDelta > bestUnsat.delta)) {
    return { start: minPre, end: firstSat, delta: satDelta };
  }
  return bestUnsat;
}

/**
 * Prepares persistent per-pool quota cycles for single-pass accumulation
 * inside `scan()`. Uses known `[cycle_start, min(eval_obs_at, reset_time)]`
 * (preferring `peak_unsaturated` >= 20% on saturated cycles) when consecutive
 * reset timestamps establish `cycle_start`; otherwise evaluates using the
 * largest monotonic in-cycle sample delta `[eval_start_at, eval_obs_at]`.
 */
export function prepareQuotaCycles(quotaCycles) {
  const map = new Map();
  if (!quotaCycles || typeof quotaCycles !== 'object' || Array.isArray(quotaCycles)) return map;
  const poolsSrc = quotaCycles.pools && typeof quotaCycles.pools === 'object' && !Array.isArray(quotaCycles.pools)
    ? quotaCycles.pools
    : quotaCycles;
  for (const [pool, list] of Object.entries(poolsSrc)) {
    if (!Array.isArray(list) || !list.length) continue;
    const out = [];
    for (const cy of list) {
      if (!cy || typeof cy !== 'object') continue;
      const resetMs = Date.parse(cy.reset_time);
      if (!Number.isFinite(resetMs)) continue;
      const rem = typeof cy.remaining_fraction === 'number' && Number.isFinite(cy.remaining_fraction)
        ? Math.min(1, Math.max(0, cy.remaining_fraction))
        : (typeof cy.used_fraction === 'number' && Number.isFinite(cy.used_fraction)
          ? Math.min(1, Math.max(0, 1 - cy.used_fraction))
          : null);
      if (rem === null) continue;
      const used = roundN(1 - rem, 8);
      const obsParsed = Date.parse(cy.observed_at);
      const obsMs = Number.isFinite(obsParsed) ? Math.min(obsParsed, resetMs) : resetMs;
      const firstParsed = Date.parse(cy.first_seen_at);
      const firstMs = Number.isFinite(firstParsed) ? Math.min(firstParsed, obsMs) : obsMs;
      const sat = Boolean(cy.saturated) || rem <= 0;

      const startParsed = cy.cycle_start ? Date.parse(cy.cycle_start) : NaN;
      const startSource = typeof cy.cycle_start_source === 'string'
        ? cy.cycle_start_source
        : (Number.isFinite(startParsed) ? 'explicit' : 'unknown');
      const hasCycleStart = Number.isFinite(startParsed) && startParsed < resetMs && startSource !== 'unknown';
      const cycleStartMs = hasCycleStart ? startParsed : null;
      const cycleStartIso = hasCycleStart ? new Date(cycleStartMs).toISOString() : null;
      const cycleDurationMs = hasCycleStart
        ? (Number.isFinite(cy.cycle_duration_ms) && cy.cycle_duration_ms > 0 ? cy.cycle_duration_ms : (resetMs - cycleStartMs))
        : null;

      let valuationMethod;
      let evalStartMs;
      let evalObsMs;
      let evalUsed;
      let evalStartInclusive;
      let cycleSpanStartSec;
      let minUsedFraction = MIN_CYCLE_USED_FRACTION;

      const rawObsSeed = Array.isArray(cy.observations) && cy.observations.length
        ? cy.observations
        : [
            ...(cy.peak_unsaturated ? [cy.peak_unsaturated] : []),
            { observed_at: new Date(obsMs).toISOString(), remaining_fraction: rem, used_fraction: used },
          ];
      const baseObsPoints = normalizeCycleObsPoints(rawObsSeed, resetMs, {
        observed_at: new Date(obsMs).toISOString(),
        remaining_fraction: rem,
        used_fraction: used,
      });

      if (hasCycleStart) {
        valuationMethod = 'cycle';
        evalStartMs = cycleStartMs;
        evalObsMs = obsMs;
        evalUsed = used;
        evalStartInclusive = true;
        cycleSpanStartSec = cycleStartMs / 1000;
        const peak = cy.peak_unsaturated;
        if (sat && peak && typeof peak === 'object') {
          const pObsMs = Date.parse(peak.observed_at);
          const pUsed = typeof peak.used_fraction === 'number' && Number.isFinite(peak.used_fraction)
            ? Math.min(1, Math.max(0, peak.used_fraction))
            : (typeof peak.remaining_fraction === 'number' && Number.isFinite(peak.remaining_fraction)
              ? roundN(1 - Math.min(1, Math.max(0, peak.remaining_fraction)), 8)
              : NaN);
          if (Number.isFinite(pObsMs) && Number.isFinite(pUsed) && pUsed >= 0.2 && pUsed < 1) {
            evalObsMs = Math.min(pObsMs, resetMs);
            evalUsed = pUsed;
          }
        }
      } else {
        valuationMethod = 'delta';
        cycleSpanStartSec = firstMs / 1000;
        const best = pickBestDeltaPair(baseObsPoints, sat);
        if (best) {
          evalStartMs = best.start.ms;
          evalObsMs = best.end.ms;
          evalUsed = best.delta;
          evalStartInclusive = best.start.used <= 0;
          minUsedFraction = (isFineFraction(best.start.rem) || isFineFraction(best.end.rem))
            ? MIN_DELTA_FINE_FRACTION
            : MIN_DELTA_COARSE_FRACTION;
        } else {
          evalStartMs = firstMs;
          evalObsMs = obsMs;
          evalUsed = 0;
          evalStartInclusive = false;
          minUsedFraction = MIN_DELTA_COARSE_FRACTION;
        }
      }

      const segPoints = baseObsPoints.filter((p) => p.ms >= evalStartMs && p.ms <= evalObsMs);
      if (hasCycleStart && (!segPoints.length || segPoints[0].ms > cycleStartMs || segPoints[0].used > 0)) {
        segPoints.unshift({ ms: cycleStartMs, rem: 1, used: 0 });
      }
      const dispRawSegs = buildSettledDisplayRawSegments(segPoints);

      out.push({
        cycle_start: cycleStartIso,
        cycle_start_source: hasCycleStart ? startSource : 'unknown',
        cycle_duration_ms: cycleDurationMs,
        reset_time: new Date(resetMs).toISOString(),
        ended_at: null,
        first_seen_at: new Date(firstMs).toISOString(),
        observed_at: new Date(obsMs).toISOString(),
        eval_start_at: new Date(evalStartMs).toISOString(),
        eval_obs_at: new Date(evalObsMs).toISOString(),
        valuation_method: valuationMethod,
        remaining_fraction: rem,
        used_fraction: used,
        eval_used_fraction: evalUsed,
        saturated: sat,
        plan: typeof cy.plan === 'string' && cy.plan ? cy.plan : null,
        tier: typeof cy.tier === 'string' && cy.tier ? cy.tier : null,
        _startSec: hasCycleStart ? cycleStartMs / 1000 : null,
        _cycleSpanStartSec: cycleSpanStartSec,
        _resetSec: resetMs / 1000,
        _endSec: resetMs / 1000,
        _lastObsSec: obsMs / 1000,
        _rawEndedAtMs: cy.ended_at ? Date.parse(cy.ended_at) : NaN,
        _evalStartSec: evalStartMs / 1000,
        _evalStartInclusive: evalStartInclusive,
        _evalObsSec: evalObsMs / 1000,
        _minUsedFraction: minUsedFraction,
        _evalCostByModel: new Map(),
        _evalConvs: new Map(),
        _evalRecords: [],
        _segments: dispRawSegs,
        _dispRawSegs: dispRawSegs,
        _winCost: emptyWinCost(),
        _winObsCost: emptyWinCost(),
        _winTailCost: emptyWinCost(),
        _winPreCost: emptyWinCost(),
        _obsConvModelParts: new Map(),
        _obsModelWinParts: new Map(),
        _tailConvModelParts: new Map(),
        _tailModelWinParts: new Map(),
        _preConvModelParts: new Map(),
        _preModelWinParts: new Map(),
        observed_cost_usd: 0,
        cycle_cost_usd: 0,
        observed_calls: 0,
        cycle_calls: 0,
        cost_estimated: false,
        cost_partial: false,
      });
    }
    if (out.length) {
      out.sort((a, b) => b._resetSec - a._resetSec);
      for (let i = 0; i < out.length; i += 1) {
        const cy = out[i];
        let effEndMs = cy._resetSec * 1000;
        if (Number.isFinite(cy._rawEndedAtMs) && cy._rawEndedAtMs < effEndMs && (cy._startSec === null || cy._rawEndedAtMs > cy._startSec * 1000)) {
          effEndMs = cy._rawEndedAtMs;
        } else if (i > 0) {
          const newer = out[i - 1];
          const newerStartMs = newer._startSec !== null ? newer._startSec * 1000 : NaN;
          const newerFirstMs = Date.parse(newer.first_seen_at);
          const cyObsMs = Date.parse(cy.observed_at);
          const isValidBoundary = (ms) => (
            Number.isFinite(ms)
            && ms < effEndMs - 120_000
            && (cy._startSec === null || ms > cy._startSec * 1000)
            && ms >= cyObsMs - 120_000
          );
          const newerBoundMs = isValidBoundary(newerStartMs)
            ? newerStartMs
            : (isValidBoundary(newerFirstMs) ? newerFirstMs : NaN);
          if (Number.isFinite(newerBoundMs)) {
            effEndMs = newerBoundMs;
          }
        }
        if (effEndMs < cy._resetSec * 1000) {
          cy.ended_at = new Date(effEndMs).toISOString();
          cy._endSec = effEndMs / 1000;
          if (cy._startSec !== null) cy.cycle_duration_ms = Math.max(0, effEndMs - cy._startSec * 1000);
        }
        delete cy._rawEndedAtMs;
      }
      map.set(pool, out);
    }
  }
  return map;
}

export const ARCHIVE_BUCKET_SEC = 60;
export const ARCHIVE_LONG_THRESHOLD = LONG_CONTEXT_THRESHOLD;

/**
 * Antigravity keeps only its newest conversations on disk. When a database
 * disappears its calls are kept here, merged into one-minute settlement buckets per model
 * (rows: [ts, model, input, output, cache_read, thinking, calls, long_context]).
 * Long-context calls get their own bucket so tiered prices stay exact.
 */
export function archiveEntry(entry) {
  if (entry.archived) return entry;
  const buckets = new Map();
  for (const row of entry.calls) {
    if (!isCallRow(row)) continue;
    const [ts, model, inp, out, cache, think] = row;
    const n = row.length >= 8 ? row[6] : 1;
    const long = row.length >= 8 ? (row[7] ? 1 : 0) : (inp + cache > ARCHIVE_LONG_THRESHOLD ? 1 : 0);
    const qts = row.length === 7 && Number.isFinite(row[6]) && row[6] >= ts ? row[6] : ts;
    const bts = Math.floor(qts / ARCHIVE_BUCKET_SEC) * ARCHIVE_BUCKET_SEC;
    const k = `${bts}\u0000${model}\u0000${long}`;
    const b = buckets.get(k);
    if (b) {
      b[2] += inp; b[3] += out; b[4] += cache; b[5] += think; b[6] += n;
    } else {
      buckets.set(k, [bts, model, inp, out, cache, think, n, long]);
    }
  }
  const out = { ...entry, calls: Array.from(buckets.values()), archived: true };
  if (!entry.calls.some((row) => isCallRow(row) && row.length >= 8)) out.bucket_sec = ARCHIVE_BUCKET_SEC;
  delete out.fp;
  delete out.stale;
  return out;
}

export function saveCache(cachePath, dbs, legacy = null, enums = null) {
  if (!cachePath) return;
  try {
    const payload = { version: CACHE_VERSION, dbs };
    if (legacy && Object.keys(legacy).length) payload.legacy = legacy;
    if (enums && Object.keys(enums).length) payload.enums = enums;
    writeJsonAtomic(cachePath, payload);
  } catch { /* ignore */ }
}

// --- aggregation -------------------------------------------------------------

const TREE_SUM_FIELDS = ['input', 'output', 'cache_read', 'thinking', 'calls', 'd7_tokens'];

/**
 * Arranges conversations as parent -> subagent trees. Each conversation keeps
 * its own usage and gets `total`: itself plus every descendant (subagents of
 * subagents included). Parents referenced but without usage of their own become
 * placeholders via makePlaceholder(id). Returns conversations depth-first,
 * roots and siblings by latest activity in their subtree, cut to `cap`.
 */
export function buildConversationTree(convs, parentOf, cap, makePlaceholder) {
  const byId = new Map();
  for (const c of convs) if (!byId.has(c.id)) byId.set(c.id, c);
  // Placeholders for parents (and their ancestors) that have no usage themselves.
  for (const c of convs) {
    let pid = parentOf.get(c.id);
    const guard = new Set([c.id]);
    while (pid && !byId.has(pid) && !guard.has(pid)) {
      guard.add(pid);
      byId.set(pid, makePlaceholder(pid));
      pid = parentOf.get(pid);
    }
  }
  const parent = new Map();
  for (const id of byId.keys()) {
    const pid = parentOf.get(id);
    if (!pid || pid === id || !byId.has(pid)) continue;
    // Refuse links that would close a cycle.
    let p = pid;
    const seen = new Set([id]);
    let cyclic = false;
    while (p) {
      if (seen.has(p)) { cyclic = true; break; }
      seen.add(p);
      p = parent.get(p) || null;
    }
    if (!cyclic) parent.set(id, pid);
  }
  const kids = new Map();
  for (const [id, pid] of parent) {
    if (!kids.has(pid)) kids.set(pid, []);
    kids.get(pid).push(id);
  }

  const trackQuotaCost = convs.some((c) => Boolean(c && c._quotaCostByPool));
  const trackQuotaPct = convs.some((c) => Boolean(c && c._quotaPctByPool));
  const totals = new Map();
  const sumOf = (id) => {
    if (totals.has(id)) return totals.get(id);
    const c = byId.get(id);
    const t = {
      input: 0, output: 0, cache_read: 0, thinking: 0, calls: 0, d7_tokens: 0,
      est_cost_usd: null, cost_estimated: false, cost_partial: false,
      d7_by_pool: {}, cost_by_pool: {}, subagents: 0, _last: -Infinity, _models: new Map(),
      ...(trackQuotaCost ? { quota_cost_by_pool: {} } : {}),
      ...(trackQuotaPct ? { quota_pct_by_pool: {} } : {}),
    };
    const add = (x, models, n) => {
      for (const f of TREE_SUM_FIELDS) t[f] += x[f] || 0;
      if (x.est_cost_usd !== null && x.est_cost_usd !== undefined) t.est_cost_usd = (t.est_cost_usd ?? 0) + x.est_cost_usd;
      if (x.cost_estimated) t.cost_estimated = true;
      if (x.cost_partial) t.cost_partial = true;
      for (const [k, v] of Object.entries(x.d7_by_pool || {})) t.d7_by_pool[k] = (t.d7_by_pool[k] ?? 0) + v;
      for (const [k, v] of Object.entries(x.cost_by_pool || {})) t.cost_by_pool[k] = (t.cost_by_pool[k] ?? 0) + v;
      if (trackQuotaCost) {
        const qSrc = x._quotaCostByPool || x.quota_cost_by_pool || x.cost_by_pool || {};
        for (const [k, v] of Object.entries(qSrc)) t.quota_cost_by_pool[k] = (t.quota_cost_by_pool[k] ?? 0) + v;
      }
      if (trackQuotaPct) {
        const qpSrc = x._quotaPctByPool || x.quota_pct_by_pool || {};
        for (const [k, v] of Object.entries(qpSrc)) t.quota_pct_by_pool[k] = (t.quota_pct_by_pool[k] ?? 0) + v;
      }
      t._last = Math.max(t._last, x._last ?? -Infinity);
      for (const [m, v] of models) t._models.set(m, (t._models.get(m) || 0) + v);
      t.subagents += n;
    };
    const own = new Map();
    for (const cm of c._models.values()) own.set(cm.model, cm.input + cm.output + cm.cache_read);
    add(c, own, 0);
    for (const k of kids.get(id) || []) {
      const kt = sumOf(k);
      add(kt, kt._models, kt.subagents + 1);
    }
    totals.set(id, t);
    return t;
  };
  for (const id of byId.keys()) sumOf(id);

  const order = (ids) => ids.sort((a, b) => {
    const la = totals.get(a)._last;
    const lb = totals.get(b)._last;
    return lb !== la ? lb - la : cmpCode(a, b);
  });
  const out = [];
  const visit = (id, depth, rootId) => {
    const c = byId.get(id);
    const t = totals.get(id);
    let model = null;
    let best = -1;
    for (const [m, v] of t._models) if (v > best || (v === best && cmpCode(m, model) > 0)) { best = v; model = m; }
    c.parent_id = parent.get(id) || null;
    c.root_id = rootId;
    c.depth = depth;
    c.children = order([...(kids.get(id) || [])]);
    const { _models, ...rest } = t;
    c.total = {
      ...rest,
      d7_by_pool: { ...t.d7_by_pool },
      cost_by_pool: { ...t.cost_by_pool },
      ...(trackQuotaCost ? { quota_cost_by_pool: { ...t.quota_cost_by_pool } } : {}),
      ...(trackQuotaPct ? { quota_pct_by_pool: { ...t.quota_pct_by_pool } } : {}),
      model,
    };
    if (c.placeholder) {
      c._first = null;
      c._last = t._last;
    }
    out.push(c);
    for (const k of c.children) visit(k, depth + 1, rootId);
  };
  for (const id of order([...byId.keys()].filter((id) => !parent.has(id)))) visit(id, 0, id);
  if (out.length <= cap) return out;
  // Over the cap: keep top-level conversations first, then subagents level by
  // level, so no tree vanishes (each root's `total` still covers everything).
  const keep = new Set();
  const maxDepth = out.reduce((m, c) => Math.max(m, c.depth), 0);
  for (let d = 0; d <= maxDepth && keep.size < cap; d += 1) {
    for (const c of out) {
      if (keep.size >= cap) break;
      if (c.depth === d && (d === 0 || keep.has(c.parent_id))) keep.add(c.id);
    }
  }
  return out.filter((c) => keep.has(c.id));
}

export function defaultRoots(geminiDir = defaultGeminiDir()) {
  const base = expandHome(geminiDir);
  return [
    [join(base, 'antigravity', 'conversations'), 'desktop'],
    [join(base, 'antigravity-cli', 'conversations'), 'cli'],
  ];
}

export function parseRoot(spec) {
  const s = String(spec);
  const idx = s.lastIndexOf('=');
  if (idx >= 0) {
    const d = s.slice(0, idx);
    const label = s.slice(idx + 1);
    if (label && !label.includes('/') && !label.includes('\\')) {
      return [expandHome(d), label];
    }
  }
  return [expandHome(s), 'desktop'];
}

const emptyTotals = () => ({
  input: 0, output: 0, cache_read: 0, thinking: 0, calls: 0, conversations: 0,
  est_cost_usd: null, cost_estimated: false,
});

const emptyPools = () => ({ gemini: 0, claude_gpt: 0, other: 0 });

function dominantPool(primaryPool, ...maps) {
  for (const m of maps) {
    if (!m || typeof m !== 'object') continue;
    const keys = [...POOLS, ...Object.keys(m).filter((k) => !POOLS.includes(k)).sort()];
    let bestP = null;
    let bestVal = 0;
    for (const p of keys) {
      const val = m[p] || 0;
      if (val <= 0) continue;
      if (bestP === null || val > bestVal || (val === bestVal && p === primaryPool && bestP !== primaryPool)) {
        bestP = p;
        bestVal = val;
      }
    }
    if (bestP !== null) return bestP;
  }
  return primaryPool;
}

export async function scan(roots, {
  cachePath = null,
  vaultPath = null,
  cycleSnapshotsPath = null,
  days = 365,
  now = new Date(),
  stats = null,
  pricingFile = null,
  modelCatalogPath = null,
  maxConversations = MAX_CONVERSATIONS,
  quotaCycles = null,
  legacyCachePaths = [],
} = {}) {
  const t0 = performance.now();
  const totalDays = Math.max(1, Number(days) || 365);
  const cap = Math.max(0, Number.isFinite(maxConversations) ? maxConversations : MAX_CONVERSATIONS);
  const st = stats || {};
  st.hits = 0;
  st.misses = 0;

  const vaultRead = vaultPath ? readJsonDurable(vaultPath, isValidLedger) : null;
  const ledger = vaultRead?.data ?? { version: 1, convs: {} };
  const ledgerKeys = new Map(Object.keys(ledger.convs).map((k) => [normKey(k), k]));
  let ledgerDirty = false;
  const snapshots = cycleSnapshotsPath
    ? readJsonDurable(cycleSnapshotsPath, isValidSnapshots).data ?? { version: 1, pools: {} }
    : null;
  if (snapshots) snapshots.pools = Object.assign(Object.create(null), snapshots.pools);
  let snapDirty = false;

  const [customPrices, pricingSource, pricingFetchedAt] = loadPricingFile(pricingFile);
  const catalog = loadModelCatalog(modelCatalogPath);
  const { dbs: oldCache, legacy: oldLegacy, enums: oldEnums, currentVersion, incomplete: cacheIncomplete } = loadCacheFile(cachePath);
  let cacheDirty = false;
  if (cachePath && !currentVersion) cacheDirty = true;
  const newCache = Object.create(null);
  const sources = { desktop: 0, cli: 0 };
  let errors = 0;
  const perDb = [];

  for (const [rawRoot, label] of roots) {
    if (!(label in sources)) sources[label] = 0;
    const rootDir = expandHome(rawRoot);
    let entries;
    try {
      entries = readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const dbs = [];
    for (const ent of entries) {
      if (!ent.name.endsWith('.db')) continue;
      const full = join(rootDir, ent.name);
      try {
        if (ent.isFile() || (ent.isSymbolicLink() && statSync(full).isFile())) {
          dbs.push({ name: ent.name, stem: ent.name.slice(0, -3), path: full });
        }
      } catch { /* ignore */ }
    }
    dbs.sort((a, b) => cmpCode(a.path, b.path));

    for (const db of dbs) {
      const key = resolve(db.path);
      const fp = fingerprint(db.path);
      if (fp === null) {
        errors += 1;
        continue;
      }
      const cached = Object.prototype.hasOwnProperty.call(oldCache, key) ? oldCache[key] : null;
      const usable = cached && typeof cached === 'object' && Array.isArray(cached.calls) && !cached.archived;
      let entry;
      if (usable && cached.settlement_times && !cached.stale && sameFp(cached.fp, fp)) {
        st.hits += 1;
        entry = { ...cached };
      } else {
        st.misses += 1;
        try {
          const parsed = await parseDb(db.path);
          entry = { fp, label, ...parsed, settlement_times: true };
        } catch {
          errors += 1;
          // Keep the last good result (e.g. database briefly locked) instead of dropping its usage.
          if (!usable) continue;
          entry = { ...cached };
        }
      }
      newCache[key] = entry;
      sources[label] += 1;
      perDb.push([key, entry, label, db.stem]);
    }
  }

  // Recover deleted conversations from the ledger, current cache, then legacy caches.
  const rootLabels = new Map();
  for (const [rawRoot, label] of roots) rootLabels.set(normKey(resolve(expandHome(rawRoot))), label);
  const liveKeys = new Set(Object.keys(newCache).map(normKey));
  const archived = new Map(); // normKey -> [key, entry]
  const offerArchived = (key, cached) => {
    if (!Array.isArray(cached?.calls) || (!cached.calls.length && !(vaultPath && cached.archived))) return false;
    const nk = normKey(key);
    if (liveKeys.has(nk) || !rootLabels.has(normKey(dirname(key)))) return false;
    const prev = archived.get(nk);
    if (!prev && existsSync(key)) return false;
    if (!vaultPath && prev && rowCalls(prev[1]) >= rowCalls(cached)) return false;
    const candidate = archiveEntry(cached);
    const selected = vaultPath ? mergeArchive(prev?.[1], candidate) : candidate;
    if (prev && prev[1] === selected) return false;
    archived.set(nk, [prev ? prev[0] : key, selected]);
    return true;
  };
  for (const [key, entry] of Object.entries(ledger.convs)) offerArchived(key, entry);
  for (const [key, cached] of Object.entries(oldCache)) offerArchived(key, cached);

  const legacy = { ...oldLegacy };
  let importedCount = 0;
  const ownCache = cachePath ? normKey(resolve(expandHome(cachePath))) : null;
  for (const lp of legacyCachePaths || []) {
    const full = resolve(expandHome(lp));
    if (normKey(full) === ownCache) continue;
    const stamp = legacyStamp(full);
    if (stamp === null || legacy[full] === stamp) continue;
    for (const [key, entry] of Object.entries(readLegacyCache(full))) {
      if (offerArchived(key, entry)) importedCount += 1;
    }
    legacy[full] = stamp;
    cacheDirty = true;
  }

  for (const [key, selected] of archived.values()) {
    // Enrichment below must not mutate the ledger before its comparison.
    const entry = { ...selected };
    const dir = dirname(key);
    const label = typeof entry.label === 'string' && entry.label ? entry.label : rootLabels.get(normKey(dir));
    const base = key.slice(dir.length + 1);
    newCache[key] = entry;
    perDb.push([key, entry, label, base.endsWith('.db') ? base.slice(0, -3) : base]);
  }
  const archivedCount = archived.size;
  st.imported = importedCount;
  if (st.misses > 0 || importedCount > 0 || Object.keys(newCache).length !== Object.keys(oldCache).length) cacheDirty = true;

  // Subagent links & project tags (conversation_summaries) are stored on entries
  // too, so a conversation keeps its tree place and project after pruning.
  const [titles, agents, summaryParents, summaryProjects, projectNames] = perDb.length
    ? await loadTitles(roots)
    : [new Map(), new Map(), new Map(), new Map(), new Map()];
  const parentOf = new Map();
  const projectOf = new Map();
  for (const [key, entry, , stem] of perDb) {
    if (vaultPath) {
      const title = titles.get(stem);
      if (title) entry.title = title;
      else if (entry.title) titles.set(stem, entry.title);
    }
    const pid = summaryParents.get(stem);
    if (pid) entry.parent = pid;
    const agent = agents.get(stem);
    if (agent) entry.agent = agent;
    else if (vaultPath && entry.agent) agents.set(stem, entry.agent);
    const proj = summaryProjects.get(stem);
    if (proj) {
      entry.project_id = proj.id;
      if (proj.name) entry.project_name = proj.name;
      else delete entry.project_name;
    } else if (typeof entry.project_id === 'string' && entry.project_id) {
      const official = projectNames.get(entry.project_id);
      if (official) entry.project_name = official;
    }
    if (typeof entry.project_id === 'string' && entry.project_id) {
      projectOf.set(stem, {
        id: entry.project_id,
        name: typeof entry.project_name === 'string' && entry.project_name ? entry.project_name : null,
      });
    }
    if (typeof entry.parent === 'string' && entry.parent && entry.parent !== stem) parentOf.set(stem, entry.parent);
    if (!cacheDirty) {
      const previous = oldCache[key];
      cacheDirty = !Object.hasOwn(oldCache, key) || cacheMetadata.some((field) => entry[field] !== previous?.[field])
        || (Boolean(entry.archived) && archivedUsageChanged(previous, entry));
    }
    if (vaultPath) {
      const nk = normKey(key);
      const ledgerKey = ledgerKeys.get(nk) ?? key;
      const previous = ledger.convs[ledgerKey];
      const selected = mergeArchive(previous, archiveEntry(entry));
      if (selected !== previous) {
        ledger.convs[ledgerKey] = selected;
        ledgerKeys.set(nk, ledgerKey);
        ledgerDirty = true;
      }
    }
  }
  if (ledgerDirty) {
    const latest = readJsonDurable(vaultPath, isValidLedger)?.data;
    if (latest) {
      // Start with the latest disk entries so they win ties in mergeArchive.
      const merged = Object.create(null);
      for (const convs of [latest.convs, ledger.convs]) {
        for (const [key, entry] of Object.entries(convs)) {
          const nk = normKey(key);
          const ledgerKey = ledgerKeys.get(nk) ?? key;
          ledgerKeys.set(nk, ledgerKey);
          merged[ledgerKey] = mergeArchive(merged[ledgerKey], entry);
        }
      }
      ledger.convs = merged;
    }
    writeJsonDurable(vaultPath, ledger);
  }
  for (const [id, pid] of summaryParents) if (!parentOf.has(id)) parentOf.set(id, pid);
  for (const [id, proj] of summaryProjects) if (!projectOf.has(id)) projectOf.set(id, proj);

  const globalEnums = new Map();
  if (oldEnums && typeof oldEnums === 'object') {
    for (const [k, v] of Object.entries(oldEnums)) {
      if (typeof v === 'string' && v && !v.startsWith(ENUM_PREFIX)) globalEnums.set(String(k), v);
    }
  }
  for (const [, entry] of perDb) {
    if (entry.enums && typeof entry.enums === 'object') {
      for (const [k, v] of Object.entries(entry.enums)) {
        if (typeof v === 'string' && v && !v.startsWith(ENUM_PREFIX)) globalEnums.set(String(k), v);
      }
    }
  }

  if (!cacheDirty) {
    const keys = Object.keys(oldEnums);
    cacheDirty = globalEnums.size !== keys.length || keys.some((k) => globalEnums.get(k) !== oldEnums[k]);
  }
  if (cachePath && cacheDirty && !cacheIncomplete) saveCache(cachePath, newCache, legacy, Object.fromEntries(globalEnums));

  const parentIds = new Set(parentOf.values());
  const rootOf = (id) => {
    let cur = id;
    const seen = new Set([cur]);
    while (parentOf.has(cur)) {
      const p = parentOf.get(cur);
      if (!p || seen.has(p)) break;
      seen.add(p);
      cur = p;
    }
    return cur;
  };

  const todayKey = localDateKey(now);
  const firstCalendarDay = calendarDay(now, 1 - Math.max(totalDays, 3650));
  const firstCalendarKey = localDateKey(firstCalendarDay);
  const nowHour = now.getHours();
  const d7Key = localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6));
  const d30Key = localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29));
  const windows = [
    ['today', todayKey],
    ['d7', d7Key],
    ['d30', d30Key],
    ['all', '0000-01-01'],
  ];

  const totals = {
    today: emptyTotals(),
    d7: emptyTotals(),
    d30: emptyTotals(),
    all: emptyTotals(),
  };
  const convSets = { today: new Set(), d7: new Set(), d30: new Set(), all: new Set() };
  const byModel = new Map();
  const names = new Map();
  const daily = new Map();
  for (let i = 0; i < totalDays; i += 1) {
    const dk = localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (totalDays - 1) + i));
    daily.set(dk, [0, 0]);
  }
  const hourlyToday = Array.from({ length: 24 }, () => [0, 0]);
  const d7ByPool = emptyPools();
  const nowSec = now.getTime() / 1000;
  const cycleAccum = prepareQuotaCycles(quotaCycles);
  const poolGapAccum = new Map();
  for (const [pk, list] of cycleAccum.entries()) {
    poolGapAccum.set(
      pk,
      Array.from({ length: list.length + 1 }, () => ({
        winCost: emptyWinCost(),
        convModelParts: new Map(),
        modelWinParts: new Map(),
      })),
    );
  }
  const periodModelParts = new Map(); // pool -> Map<period, Map<model, [in, out, cache]>>
  const poolWinTotalCost = new Map(); // pool -> { today, d7, d30, all }
  const dtCache = new Map();
  const priceCache = new Map();
  const poolCache = new Map();

  for (const [, entry] of perDb) {
    if (entry.names && typeof entry.names === 'object') {
      for (const [mid, disp] of Object.entries(entry.names)) names.set(mid, disp);
    }
  }
  const byDisplay = new Map();
  for (const mid of Array.from(names.keys()).sort(cmpCode)) {
    const disp = names.get(mid);
    if (!byDisplay.has(disp)) byDisplay.set(disp, mid);
  }

  const convs = [];
  for (const [key, entry, label, stem] of perDb) {
    if (!Array.isArray(entry.calls) || !entry.calls.some(isCallRow)) continue;
    const conv = {
      id: stem,
      source: label,
      title: null,
      model: null,
      display_name: null,
      pool: 'other',
      first_at: null,
      last_at: null,
      input: 0,
      output: 0,
      cache_read: 0,
      thinking: 0,
      d7_tokens: 0,
      d7_by_pool: emptyPools(),
      cost_by_pool: emptyPools(),
      calls: 0,
      est_cost_usd: null,
      cost_partial: false,
      cost_estimated: false,
      is_subagent: false,
      archived: Boolean(entry.archived),
      by_model: [],
      _first: null,
      _last: -Infinity,
      _models: new Map(),
      _modelParts: new Map(),
      _first_input: entry.first_input ?? null,
    };
    convs.push(conv);

    const rootId = rootOf(stem);
    const convKey = (rootId !== stem || parentIds.has(stem)) ? rootId : key;

    for (const row of entry.calls) {
      if (!isCallRow(row)) continue;
      const [ts, rawModel, inp, out, cache, think] = row;
      // Archived rows are pre-aggregated: [.., calls, long_context].
      const n = row.length >= 8 ? row[6] : 1;
      const longCtx = row.length >= 8 ? Boolean(row[7]) : null;
      const qts = (row.length === 7 && Number.isFinite(row[6]) && row[6] >= ts) ? row[6] : ts;
      let model = rawModel;
      if (model.startsWith(ENUM_PREFIX)) {
        const resolved = globalEnums.get(model.slice(ENUM_PREFIX.length));
        model = resolved || 'unknown';
      }
      if (model.startsWith(DISPLAY_PREFIX)) {
        const disp = model.slice(DISPLAY_PREFIX.length);
        model = byDisplay.has(disp) ? byDisplay.get(disp) : disp;
        if (!names.has(model)) names.set(model, disp);
      }

      const sec = Math.trunc(ts);
      let dh = dtCache.get(sec);
      if (!dh) {
        const dt = new Date(ts * 1000);
        if (!Number.isNaN(dt.getTime()) && dt.getFullYear() >= 1970 && dt.getFullYear() <= 2100) {
          dh = [localDateKey(dt), dt.getHours()];
        } else {
          dh = [todayKey, nowHour];
        }
        dtCache.set(sec, dh);
      }
      const [dk, hour] = dh;

      let pinfo = priceCache.get(model);
      if (!pinfo) {
        pinfo = priceInfo(model, customPrices);
        priceCache.set(model, pinfo);
      }
      const [p, isEst] = pinfo;
      const parts = p !== null ? costPartsOf(p, inp, out, cache, longCtx) : null;
      const cost = p !== null ? costOf(p, inp, out, cache, longCtx) : null;

      let pool = poolCache.get(model);
      if (!pool) {
        pool = modelPool(model, catalog);
        poolCache.set(model, pool);
      }

      const settlementDay = qts === ts ? dk : localDateKey(new Date(qts * 1000));
      const matchedWins = [];
      for (const [w, start] of windows) {
        if (settlementDay >= start && (w === 'all' || settlementDay <= todayKey)) matchedWins.push(w);
      }

      const inD7 = dk >= d7Key && dk <= todayKey;
      conv.input += inp;
      conv.output += out;
      conv.cache_read += cache;
      conv.thinking += think;
      if (inD7) {
        const d7Tok = inp + out;
        conv.d7_tokens += d7Tok;
        conv.d7_by_pool[pool] = (conv.d7_by_pool[pool] ?? 0) + d7Tok;
        d7ByPool[pool] = (d7ByPool[pool] ?? 0) + d7Tok;
      }
      if (parts !== null) {
        conv.cost_by_pool[pool] = (conv.cost_by_pool[pool] ?? 0) + cost;
        let cmp = conv._modelParts.get(model);
        if (!cmp) {
          cmp = [pool, 0, 0, 0];
          conv._modelParts.set(model, cmp);
        }
        cmp[1] += parts[0];
        cmp[2] += parts[1];
        cmp[3] += parts[2];
        let pw = poolWinTotalCost.get(pool);
        if (!pw) {
          pw = emptyWinCost();
          poolWinTotalCost.set(pool, pw);
        }
        for (const w of matchedWins) pw[w] += cost;
      }
      const poolCycles = cycleAccum.get(pool);
      if (poolCycles) {
        let matchedCycle = false;
        for (const cy of poolCycles) {
          if (qts >= cy._cycleSpanStartSec && qts < cy._endSec) {
            matchedCycle = true;
            cy.cycle_calls += n;
            if (cost !== null) {
              cy.cycle_cost_usd += cost;
              for (const w of matchedWins) cy._winCost[w] += cost;
            }
            let creditedInCycle = false;
            const afterEvalStart = cy._evalStartInclusive ? qts >= cy._evalStartSec : qts > cy._evalStartSec;
            if (!cy._dispRawSegs.length && cy.eval_used_fraction > 0 && afterEvalStart && qts <= cy._evalObsSec) {
              cy.observed_calls += n;
              creditedInCycle = true;
              cy._evalRecords.push({ qts, startSec: ts, model, parts, cost, n });
              const mk = Math.floor(qts / 60);
              let cset = cy._evalConvs.get(mk);
              if (!cset) {
                cset = new Set();
                cy._evalConvs.set(mk, cset);
              }
              cset.add(conv.id);
              if (parts !== null && cost > 0) {
                addConvModelTuple(cy._obsConvModelParts, conv.id, model, parts, cost);
                addModelWinTuple(cy._obsModelWinParts, model, matchedWins, parts, cost);
              }
              if (parts !== null) {
                cy.observed_cost_usd += cost;
                for (const w of matchedWins) cy._winObsCost[w] += cost;
                if (isEst) cy.cost_estimated = true;
                let em = cy._evalCostByModel.get(model);
                if (!em) {
                  em = { in: 0, out: 0, cache: 0, total: 0 };
                  cy._evalCostByModel.set(model, em);
                }
                em.in += parts[0];
                em.out += parts[1];
                em.cache += parts[2];
                em.total += cost;
              } else {
                cy.cost_partial = true;
              }
            }
            if (cy._dispRawSegs.length) {
              for (let si = 0; si < cy._dispRawSegs.length; si += 1) {
                const seg = cy._dispRawSegs[si];
                const afterSegStart = seg.startInclusive ? qts >= seg.startSec : qts > seg.startSec;
                const beforeSegEnd = qts <= seg.endSec;
                if (afterSegStart && beforeSegEnd) {
                  creditedInCycle = true;
                  seg.calls += n;
                  seg.records.push({ qts, startSec: ts, model, parts, cost, n });
                  if (isEst) seg.costEstimated = true;
                  if (row.length >= 8 && entry.bucket_sec !== ARCHIVE_BUCKET_SEC) seg.lastLegacySec = Math.max(seg.lastLegacySec || 0, qts);
                  if (parts !== null) {
                    seg.costUsd += cost;
                    const sm = seg.costByModel.get(model) || { in: 0, out: 0, cache: 0, total: 0 };
                    sm.in += parts[0];
                    sm.out += parts[1];
                    sm.cache += parts[2];
                    sm.total += cost;
                    seg.costByModel.set(model, sm);
                    for (const w of matchedWins) seg.winCost[w] += cost;
                    seg.modelUsd.set(model, (seg.modelUsd.get(model) || 0) + cost);
                    if (cost > 0) {
                      addConvModelTuple(seg.convModelParts, conv.id, model, parts, cost);
                      addModelWinTuple(seg.modelWinParts, model, matchedWins, parts, cost);
                    }
                  } else {
                    seg.costPartial = true;
                  }
                  const mk = Math.floor(qts / 60);
                  let cset = seg.minConvs.get(mk);
                  if (!cset) {
                    cset = new Set();
                    seg.minConvs.set(mk, cset);
                  }
                  cset.add(conv.id);
                  break;
                }
              }
            }
            if (!creditedInCycle && parts !== null && cost > 0) {
              const lastCoveredSec = cy._dispRawSegs.length
                ? cy._dispRawSegs[cy._dispRawSegs.length - 1].endSec
                : cy._evalObsSec;
              if ((!cy._dispRawSegs.length && !(cy.eval_used_fraction > 0)) || qts > lastCoveredSec) {
                for (const w of matchedWins) cy._winTailCost[w] += cost;
                addConvModelTuple(cy._tailConvModelParts, conv.id, model, parts, cost);
                addModelWinTuple(cy._tailModelWinParts, model, matchedWins, parts, cost);
              } else {
                for (const w of matchedWins) cy._winPreCost[w] += cost;
                addConvModelTuple(cy._preConvModelParts, conv.id, model, parts, cost);
                addModelWinTuple(cy._preModelWinParts, model, matchedWins, parts, cost);
              }
            }
            break;
          }
        }
        if (!matchedCycle && parts !== null && cost > 0) {
          let g = poolCycles.length;
          for (let ci = 0; ci < poolCycles.length; ci += 1) {
            if (qts >= poolCycles[ci]._endSec) {
              g = ci;
              break;
            }
          }
          const gap = poolGapAccum.get(pool)[g];
          for (const w of matchedWins) gap.winCost[w] += cost;
          addConvModelTuple(gap.convModelParts, conv.id, model, parts, cost);
          addModelWinTuple(gap.modelWinParts, model, matchedWins, parts, cost);
        }
      }
      conv.calls += n;
      if (cost !== null) {
        conv.est_cost_usd = (conv.est_cost_usd ?? 0) + cost;
        if (isEst) conv.cost_estimated = true;
      } else {
        conv.cost_partial = true;
      }
      conv._first = conv._first === null ? ts : Math.min(conv._first, ts);
      conv._last = Math.max(conv._last, ts);

      let cm = conv._models.get(model);
      if (!cm) {
        cm = {
          model, display_name: null, input: 0, output: 0, cache_read: 0, thinking: 0,
          calls: 0, est_cost_usd: null, cost_estimated: false,
        };
        conv._models.set(model, cm);
      }
      cm.input += inp;
      cm.output += out;
      cm.cache_read += cache;
      cm.thinking += think;
      cm.calls += n;
      if (cost !== null) {
        cm.est_cost_usd = (cm.est_cost_usd ?? 0) + cost;
        if (isEst) cm.cost_estimated = true;
      }

      for (const [w, start] of windows) {
        if (dk >= start && (w === 'all' || dk <= todayKey)) {
          const t = totals[w];
          t.input += inp;
          t.output += out;
          t.cache_read += cache;
          t.thinking += think;
          t.calls += n;
          if (cost !== null) {
            t.est_cost_usd = (t.est_cost_usd ?? 0) + cost;
            if (isEst) t.cost_estimated = true;
          }
          convSets[w].add(convKey);
        }
      }

      let bm = byModel.get(model);
      if (!bm) {
        bm = {
          model, display_name: null, pool, input: 0, output: 0, cache_read: 0, thinking: 0,
          d7_tokens: 0, calls: 0, est_cost_usd: null, cost_estimated: false,
          periods: {},
        };
        for (const [w] of windows) {
          bm.periods[w] = {
            input: 0, output: 0, cache_read: 0, thinking: 0, calls: 0,
            est_cost_usd: null, cost_estimated: false, cost_partial: false,
          };
        }
        byModel.set(model, bm);
      }
      for (const [w, start] of windows) {
        if (dk >= start && (w === 'all' || dk <= todayKey)) {
          const pm = bm.periods[w];
          pm.input += inp;
          pm.output += out;
          pm.cache_read += cache;
          pm.thinking += think;
          pm.calls += n;
          if (parts !== null) {
            pm.est_cost_usd = (pm.est_cost_usd ?? 0) + cost;
            if (isEst) pm.cost_estimated = true;
            let pPoolMap = periodModelParts.get(pool);
            if (!pPoolMap) {
              pPoolMap = new Map();
              periodModelParts.set(pool, pPoolMap);
            }
            let pWinMap = pPoolMap.get(w);
            if (!pWinMap) {
              pWinMap = new Map();
              pPoolMap.set(w, pWinMap);
            }
            let pArr = pWinMap.get(model);
            if (!pArr) {
              pArr = [0, 0, 0];
              pWinMap.set(model, pArr);
            }
            pArr[0] += parts[0];
            pArr[1] += parts[1];
            pArr[2] += parts[2];
          } else {
            pm.cost_partial = true;
          }
        }
      }
      bm.input += inp;
      bm.output += out;
      bm.cache_read += cache;
      bm.thinking += think;
      if (inD7) bm.d7_tokens += inp + out;
      bm.calls += n;
      if (cost !== null) {
        bm.est_cost_usd = (bm.est_cost_usd ?? 0) + cost;
        if (isEst) bm.cost_estimated = true;
      }

      const slot = daily.get(dk);
      if (slot) {
        slot[0] += inp + out + cache;
        slot[1] += n;
      }
      if (dk === todayKey) {
        const hslot = hourlyToday[hour];
        hslot[0] += inp + out + cache;
        hslot[1] += n;
      }
    }
  }

  for (const [w] of windows) {
    const t = totals[w];
    t.conversations = convSets[w].size;
    if (t.est_cost_usd !== null) t.est_cost_usd = roundN(t.est_cost_usd, 4);
  }

  const models = Array.from(byModel.values());
  const calNames = new Map(names);
  for (const bm of models) {
    bm.display_name = names.get(bm.model) || catalogDisplay(bm.model, catalog);
    if (bm.display_name && !calNames.has(bm.model)) calNames.set(bm.model, bm.display_name);
    if (bm.est_cost_usd !== null) bm.est_cost_usd = roundN(bm.est_cost_usd, 4);
    for (const pm of Object.values(bm.periods)) {
      if (pm && pm.est_cost_usd !== null) pm.est_cost_usd = roundN(pm.est_cost_usd, 4);
    }
  }
  models.sort((a, b) => {
    const ta = a.input + a.output + a.cache_read;
    const tb = b.input + b.output + b.cache_read;
    if (tb !== ta) return tb - ta;
    return cmpCode(a.model, b.model);
  });

  const weeklyCyclesOut = { gemini: [], claude_gpt: [], other: [] };
  const quotaScales = Object.fromEntries(Object.keys(weeklyCyclesOut).map((pk) => [pk, { baseline_usd: null, daily: [], weekly: [] }]));
  const weeklyValueOut = { gemini: null, claude_gpt: null, other: null };
  const quotaCalibrationOut = {};
  const periodQuotaOut = { today: {}, d7: {}, d30: {}, all: {} };
  const convQuotaPctByPool = new Map();
  const modelPeriodQuotaPct = new Map();
  const winStarts = {
    today: localDayStartSec(todayKey),
    d7: localDayStartSec(d7Key),
    d30: localDayStartSec(d30Key),
    all: -Infinity,
  };
  const hasRecordedCycles = Array.from(cycleAccum.values()).some((l) => l.length > 0);
  const poolsWithQuota = new Set();
  const resolveAnchorWeeklyUsd = (outList, slotIdx, isCycleIdx = false) => {
    const n = outList.length;
    if (!n) return null;
    const valid = (i) => (i >= 0 && i < n && outList[i].weekly_value_usd > 0 ? outList[i].weekly_value_usd : null);
    if (!isCycleIdx) {
      if (slotIdx <= 0) {
        for (let i = 0; i < n; i += 1) { const v = valid(i); if (v !== null) return v; }
        return null;
      }
      if (slotIdx >= n) {
        for (let i = n - 1; i >= 0; i -= 1) { const v = valid(i); if (v !== null) return v; }
        return null;
      }
      for (let d = 0; d < n; d += 1) {
        const vHi = valid(slotIdx + d);
        if (vHi !== null) return vHi;
        const vLo = valid(slotIdx - 1 - d);
        if (vLo !== null) return vLo;
      }
      return null;
    }
    const selfVal = valid(slotIdx);
    if (selfVal !== null) return selfVal;
    for (let d = 1; d < n; d += 1) {
      const older = valid(slotIdx + d);
      if (older !== null) return older;
      const newer = valid(slotIdx - d);
      if (newer !== null) return newer;
    }
    return null;
  };
  const addConvQuotaPct = (cid, pk, pct) => {
    if (!(pct > 0)) return;
    let m = convQuotaPctByPool.get(cid);
    if (!m) {
      m = {};
      convQuotaPctByPool.set(cid, m);
    }
    m[pk] = (m[pk] || 0) + pct;
  };
  const addModelQuotaPct = (modelId, wk, pct) => {
    if (!(pct > 0)) return;
    let o = modelPeriodQuotaPct.get(modelId);
    if (!o) {
      o = emptyWinCost();
      modelPeriodQuotaPct.set(modelId, o);
    }
    o[wk] += pct;
  };

  for (const [pk, list] of cycleAccum.entries()) {
    for (const cy of list) {
      settleSegmentCalls(cy);
      if (!cy._dispRawSegs.length) continue;
      // Trailing calls beyond the last settled delta belong exclusively to the tail.
      let observedDelta = 0;
      for (const seg of cy._dispRawSegs) {
        observedDelta += seg.delta;
        cy.observed_calls += seg.calls;
        cy.observed_cost_usd += seg.costUsd;
        cy.cost_partial ||= seg.costPartial;
        cy.cost_estimated ||= seg.costEstimated;
        for (const wk of WIN_KEYS) cy._winObsCost[wk] += seg.winCost[wk];
        mergeModelCosts(cy._evalCostByModel, seg.costByModel);
      }
      cy.eval_used_fraction = roundN(observedDelta, 8);
    }
    const poolSegments = [];
    for (let i = 0; i < Math.min(6, list.length); i += 1) {
      poolSegments.push(...list[i]._segments);
    }
    const cal = calibratePoolWeights(poolSegments, { modelNames: calNames });
    if (cal.calibrated) {
      const periodCostUsd = { today: 0, d7: 0, d30: 0, all: 0 };
      const modelPeriodCost = {};
      const pPoolMap = periodModelParts.get(pk);
      if (pPoolMap) {
        for (const [w] of windows) {
          const pWinMap = pPoolMap.get(w);
          if (!pWinMap) continue;
          let wSum = 0;
          for (const [m, pArr] of pWinMap) {
            const cVal = calibratedCallCost(cal, m, pArr[0], pArr[1], pArr[2]);
            wSum += cVal;
            if (!modelPeriodCost[m]) modelPeriodCost[m] = { today: 0, d7: 0, d30: 0, all: 0 };
            modelPeriodCost[m][w] = roundN(cVal, 6);
          }
          periodCostUsd[w] = roundN(wSum, 6);
        }
      }
      cal.period_cost_usd = periodCostUsd;
      cal.model_period_cost = modelPeriodCost;
    }
    quotaCalibrationOut[pk] = cal;

    const segResults = [];
    const outList = list.map((cy, idx) => {
      const cyExtDelta = cy._segments.reduce((sum, s) => sum + (s.isExternal ? s.delta : 0), 0);
      const effectiveUsed = Math.max(0, roundN(cy.eval_used_fraction - cyExtDelta, 8));
      const effectiveCost = cy.observed_cost_usd;
      const evalMap = cy._evalCostByModel;
      let evalCostForWeekly = effectiveCost;
      if (cal.calibrated && evalMap.size > 0) {
        evalCostForWeekly = 0;
        for (const [m, mv] of evalMap) {
          evalCostForWeekly += calibratedCallCost(cal, m, mv.in, mv.out, mv.cache);
        }
      }

      const valid = effectiveUsed >= cy._minUsedFraction && evalCostForWeekly > 0;
      const isCurrent = idx === 0 && (cy._startSec !== null
        ? (nowSec >= cy._startSec && nowSec < cy._endSec)
        : (nowSec < cy._endSec));
      const { segments, mergedMeta } = finalizeCycleDisplaySegments(cy, effectiveUsed, effectiveCost, cal, isCurrent);
      segResults.push({ cy, mergedMeta });
      return {
        cycle_start: cy.cycle_start,
        cycle_start_source: cy.cycle_start_source,
        cycle_duration_ms: cy.cycle_duration_ms,
        reset_time: cy.reset_time,
        ended_at: cy.ended_at || null,
        first_seen_at: cy.first_seen_at,
        observed_at: cy.observed_at,
        eval_start_at: cy.eval_start_at,
        eval_obs_at: cy.eval_obs_at,
        valuation_method: cy.valuation_method,
        remaining_fraction: cy.remaining_fraction,
        used_fraction: cy.used_fraction,
        eval_used_fraction: effectiveUsed,
        external_used_fraction: roundN(cyExtDelta, 8),
        saturated: cy.saturated,
        is_current: isCurrent,
        observed_cost_usd: roundN(effectiveCost, 4),
        cycle_cost_usd: roundN(cy.cycle_cost_usd, 4),
        observed_calls: cy.observed_calls,
        cycle_calls: cy.cycle_calls,
        weekly_value_usd: valid ? roundN(evalCostForWeekly / effectiveUsed, 2) : null,
        prev_weekly_value_usd: null,
        change_pct: null,
        segment_baseline_usd: null,
        segments,
        cost_estimated: cy.cost_estimated,
        cost_partial: cy.cost_partial,
        plan: cy.plan,
        tier: cy.tier,
      };
    });
    if (snapshots) applyCycleSnapshots(snapshots, pk, outList, now.getTime(), pricingSource);
    const weightedMedian = (entries) => {
      if (!entries.length) return null;
      const sorted = [...entries].sort((a, b) => a.val - b.val);
      const totalW = sorted.reduce((s, e) => s + e.w, 0);
      if (totalW <= 0) return sorted[sorted.length >> 1].val;
      const half = totalW / 2;
      let acc = 0;
      for (const e of sorted) {
        acc += e.w;
        if (acc >= half) return e.val;
      }
      return sorted[sorted.length - 1].val;
    };
    const tiers = [[], [], [], []];
    const { plan, tier } = outList[0];
    const recent = outList.filter((cy) => (!plan || cy.plan === plan) && (!tier || cy.tier === tier)).slice(0, 4);
    for (const cy of recent) {
      for (const seg of cy.segments) {
        if (!seg || seg.kind === 'external' || !seg.implied_weekly_usd || seg.implied_weekly_usd <= 0) continue;
        const entry = { val: seg.implied_weekly_usd, w: Math.max(1e-4, seg.used_delta || 0) };
        if (!seg.is_gap && !seg.low_confidence) tiers[0].push(entry);
        if (!seg.is_gap) tiers[1].push(entry);
        if (!seg.low_confidence) tiers[2].push(entry);
        tiers[3].push(entry);
      }
    }
    const poolSegBaselineRaw = tiers.reduce((res, bucket) => res ?? weightedMedian(bucket), null);
    const poolSegBaseline = poolSegBaselineRaw !== null ? roundN(poolSegBaselineRaw, 2) : null;
    for (const [i, cy] of outList.entries()) {
      if (cy.frozen && Array.isArray(cy.daily_segments)) {
        cy.daily_segments = cy.daily_segments.filter((day) => day.date >= firstCalendarKey && day.date <= todayKey);
        continue;
      }
      const refBase = poolSegBaseline || cy.weekly_value_usd;
      cy.segment_baseline_usd = refBase || null;
      for (const seg of cy.segments) {
        rateBar(seg, refBase);
      }
      cy.daily_segments = cycleCalendarDays(cy, segResults[i].mergedMeta, firstCalendarDay.getTime(), now.getTime(), cal);
    }
    if (snapshots && applyCycleSnapshots(snapshots, pk, outList, now.getTime(), pricingSource, true)) snapDirty = true;
    quotaScales[pk] = poolCalendar(outList, poolSegBaseline || outList[0].weekly_value_usd);
    for (let i = 0; i < outList.length; i += 1) {
      const curVal = outList[i].weekly_value_usd;
      if (!curVal || curVal <= 0) continue;
      for (let j = i + 1; j < outList.length; j += 1) {
        const prevVal = outList[j].weekly_value_usd;
        if (prevVal && prevVal > 0) {
          outList[i].prev_weekly_value_usd = prevVal;
          outList[i].change_pct = roundN(((curVal - prevVal) / prevVal) * 100, 1);
          break;
        }
      }
    }

    const effTupleCost = (m, t4) => (cal.calibrated ? calibratedCallCost(cal, m, t4[0], t4[1], t4[2]) : t4[3]);
    const creditAtScale = (convModelParts, modelWinParts, pctPerEffUsd) => {
      if (!(pctPerEffUsd > 0)) return;
      for (const [cid, mMap] of convModelParts) {
        let sum = 0;
        for (const [m, t4] of mMap) sum += effTupleCost(m, t4);
        addConvQuotaPct(cid, pk, sum * pctPerEffUsd);
      }
      for (const [m, wObj] of modelWinParts) {
        for (const wk of WIN_KEYS) {
          const mc = effTupleCost(m, wObj[wk]);
          if (mc > 0) addModelQuotaPct(m, wk, mc * pctPerEffUsd);
        }
      }
    };
    const creditBucket = (convModelParts, modelWinParts, bucketUsedFrac) => {
      if (!(bucketUsedFrac > 0) || !convModelParts.size) return;
      let bucketEffCost = 0;
      for (const mMap of convModelParts.values()) {
        for (const [m, t4] of mMap) bucketEffCost += effTupleCost(m, t4);
      }
      if (bucketEffCost > 0) creditAtScale(convModelParts, modelWinParts, (bucketUsedFrac * 100) / bucketEffCost);
    };

    const winAgg = {
      today: { obs: 0, tail: 0, histEst: 0, histEstCost: 0, tracked: 0, partial: false, cycles: 0 },
      d7: { obs: 0, tail: 0, histEst: 0, histEstCost: 0, tracked: 0, partial: false, cycles: 0 },
      d30: { obs: 0, tail: 0, histEst: 0, histEstCost: 0, tracked: 0, partial: false, cycles: 0 },
      all: { obs: 0, tail: 0, histEst: 0, histEstCost: 0, tracked: 0, partial: false, cycles: 0 },
    };
    const cyObsByWin = Array.from({ length: outList.length }, () => emptyWinCost());
    for (let idx = 0; idx < outList.length; idx += 1) {
      const outCy = outList[idx];
      const { cy, mergedMeta } = segResults[idx];
      const obsUsed = outCy.saturated ? 1 : outCy.used_fraction;
      const cycleRate = (outCy.weekly_value_usd && outCy.weekly_value_usd > 0)
        ? outCy.weekly_value_usd
        : resolveAnchorWeeklyUsd(outList, idx, true);
      const tailCostAll = cy._winTailCost.all;
      const tailEffByWin = emptyWinCost();
      for (const [m, wObj] of cy._tailModelWinParts) {
        for (const wk of WIN_KEYS) tailEffByWin[wk] += effTupleCost(m, wObj[wk]);
      }
      const tailEffAll = tailEffByWin.all;
      const tailUsed = !outCy.saturated && tailEffAll > 0 && cycleRate > 0
        ? Math.max(0, Math.min(1 - obsUsed, tailEffAll / cycleRate))
        : 0;

      for (const wk of WIN_KEYS) {
        const ws = winStarts[wk];
        if (cy._endSec <= ws && cy._winCost[wk] <= 0) continue;
        let obsInW = 0;
        let partial = false;
        if (cy._cycleSpanStartSec >= ws) {
          obsInW = obsUsed;
        } else if (mergedMeta.length > 0 && cy._dispRawSegs.length > 0) {
          let segSumInW = 0;
          let totalSegDelta = 0;
          for (const mSeg of mergedMeta) {
            totalSegDelta += mSeg.delta;
            if (mSeg.startSec >= ws) {
              segSumInW += mSeg.delta;
            } else if (mSeg.endSec > ws) {
              partial = true;
              segSumInW += mSeg.costUsd > 0
                ? mSeg.delta * (mSeg.winCost[wk] / mSeg.costUsd)
                : mSeg.delta * ((mSeg.endSec - ws) / Math.max(1, mSeg.endSec - mSeg.startSec));
            }
          }
          obsInW = segSumInW;
          if (outCy.saturated && obsUsed > totalSegDelta + 1e-6) {
            const satExtra = obsUsed - totalSegDelta;
            if (cy._evalObsSec >= ws) {
              obsInW += satExtra;
            } else if (tailCostAll > 0) {
              partial = true;
              obsInW += satExtra * (cy._winTailCost[wk] / tailCostAll);
            } else if (cy._endSec > ws) {
              partial = true;
              obsInW += satExtra * ((cy._endSec - ws) / Math.max(1, cy._endSec - cy._evalObsSec));
            }
          }
        } else if (cy.observed_cost_usd > 0) {
          obsInW = obsUsed * (cy._winObsCost[wk] / cy.observed_cost_usd);
          partial = cy._winObsCost[wk] > 0 && cy._winObsCost[wk] < cy.observed_cost_usd;
        } else if (cy._evalObsSec > ws) {
          obsInW = obsUsed * ((cy._evalObsSec - ws) / Math.max(1, cy._evalObsSec - cy._cycleSpanStartSec));
          partial = true;
        }
        cyObsByWin[idx][wk] = obsInW;
        const tailInW = tailUsed > 0 && tailEffAll > 0 ? tailUsed * (tailEffByWin[wk] / tailEffAll) : 0;
        const wa = winAgg[wk];
        wa.obs += obsInW * 100;
        wa.tail += tailInW * 100;
        wa.tracked += cy._winCost[wk] - ((cycleRate > 0 || outCy.saturated) ? 0 : cy._winTailCost[wk]);
        if (partial) wa.partial = true;
        if (obsInW + tailInW > 0) wa.cycles += 1;
      }

      let creditedObsFrac = 0;
      if (cy._dispRawSegs.length > 0) {
        for (const mSeg of mergedMeta) {
          if (mSeg.isExternal || !(mSeg.delta > 0)) continue;
          creditedObsFrac += mSeg.delta;
          if (!mSeg.lowConfidence) {
            creditBucket(mSeg.convModelParts, mSeg.modelWinParts, mSeg.delta);
          } else if (cycleRate > 0) {
            creditAtScale(mSeg.convModelParts, mSeg.modelWinParts, 100 / cycleRate);
          } else {
            creditBucket(mSeg.convModelParts, mSeg.modelWinParts, mSeg.delta);
          }
        }
      } else if (outCy.eval_used_fraction > 0) {
        creditedObsFrac = outCy.eval_used_fraction;
        creditBucket(cy._obsConvModelParts, cy._obsModelWinParts, outCy.eval_used_fraction);
      } else if (cy._obsConvModelParts.size > 0 && cycleRate > 0) {
        creditAtScale(cy._obsConvModelParts, cy._obsModelWinParts, 100 / cycleRate);
      }
      if (cy._preConvModelParts.size > 0 && cycleRate > 0) {
        creditAtScale(cy._preConvModelParts, cy._preModelWinParts, 100 / cycleRate);
      }
      if (outCy.saturated) {
        const satExtra = Math.max(0, 1 - creditedObsFrac - outCy.external_used_fraction);
        if (satExtra > 0 && cy._tailConvModelParts.size > 0) {
          creditBucket(cy._tailConvModelParts, cy._tailModelWinParts, satExtra);
        }
      } else if (tailUsed > 0) {
        creditBucket(cy._tailConvModelParts, cy._tailModelWinParts, tailUsed);
      }
    }

    const gapList = poolGapAccum.get(pk) || [];
    for (let g = 0; g < gapList.length; g += 1) {
      const gap = gapList[g];
      if (gap.winCost.all <= 0 && !gap.convModelParts.size) continue;
      const anchorWeeklyUsd = resolveAnchorWeeklyUsd(outList, g, false);
      if (!(anchorWeeklyUsd > 0)) continue;
      const gapEffByWin = emptyWinCost();
      for (const [m, wObj] of gap.modelWinParts) {
        for (const wk of WIN_KEYS) gapEffByWin[wk] += effTupleCost(m, wObj[wk]);
      }
      const prevUnknown = g >= 1 && list[g - 1] && list[g - 1]._startSec === null;
      const prevOutCy = prevUnknown ? outList[g - 1] : null;
      const prevPreObsPct = prevOutCy
        ? Math.max(0, ((prevOutCy.saturated ? 1 : prevOutCy.used_fraction) - prevOutCy.eval_used_fraction - prevOutCy.external_used_fraction) * 100)
        : 0;
      for (const wk of WIN_KEYS) {
        if (gapEffByWin[wk] <= 0) continue;
        const rawGapPct = (gapEffByWin[wk] / anchorWeeklyUsd) * 100;
        const preDeductForWk = prevUnknown && cyObsByWin[g - 1] && cyObsByWin[g - 1][wk] > 0 ? prevPreObsPct : 0;
        const addPct = Math.max(0, rawGapPct - preDeductForWk);
        winAgg[wk].histEst += addPct;
        winAgg[wk].histEstCost += gap.winCost[wk];
        winAgg[wk].tracked += gap.winCost[wk];
      }
      const rawAllPct = gapEffByWin.all > 0 ? (gapEffByWin.all / anchorWeeklyUsd) * 100 : 0;
      const scaleFactor = prevUnknown && rawAllPct > 0 && prevPreObsPct > 0
        ? Math.max(0, rawAllPct - prevPreObsPct) / rawAllPct
        : 1;
      if (scaleFactor > 0) {
        creditAtScale(gap.convModelParts, gap.modelWinParts, (100 / anchorWeeklyUsd) * scaleFactor);
      }
    }

    for (const wk of WIN_KEYS) {
      const wa = winAgg[wk];
      const totalPct = roundN(wa.obs + wa.tail + wa.histEst, 2);
      if (totalPct <= 0) continue;
      poolsWithQuota.add(pk);
      periodQuotaOut[wk][pk] = {
        pct: totalPct,
        observed_pct: roundN(wa.obs, 2),
        tail_est_pct: roundN(wa.tail, 2),
        hist_est_pct: roundN(wa.histEst, 2),
        hist_est_cost_usd: roundN(wa.histEstCost, 2),
        untracked_cost_usd: roundN(Math.max(0, (poolWinTotalCost.get(pk)?.[wk] || 0) - wa.tracked), 2),
        exact: wa.tail < 0.05 && wa.histEst < 0.05 && !wa.partial,
        cycles: wa.cycles,
      };
    }

    weeklyCyclesOut[pk] = outList.map((cy) => ({ ...cy, daily_segments: cy.daily_segments.map(publicCalendarBar) }));
    const latestValid = outList.find((x) => x.weekly_value_usd !== null && x.weekly_value_usd > 0);
    weeklyValueOut[pk] = latestValid ? latestValid.weekly_value_usd : null;
  }
  if (snapDirty) writeJsonDurable(cycleSnapshotsPath, snapshots);

  if (hasRecordedCycles) {
    for (const bm of models) {
      const mp = modelPeriodQuotaPct.get(bm.model);
      if (!poolsWithQuota.has(bm.pool) && !mp) continue;
      for (const wk of WIN_KEYS) {
        if (bm.periods[wk]) bm.periods[wk].quota_pct = mp ? roundN(mp[wk], 4) : 0;
      }
      bm.quota_pct = mp ? roundN(mp.all, 4) : 0;
    }
  }

  const anyCalibrated = Object.values(quotaCalibrationOut).some((q) => q && q.calibrated);
  if (anyCalibrated || hasRecordedCycles) {
    for (const c of convs) {
      if (anyCalibrated) {
        const qbp = { ...c.cost_by_pool };
        const sumsByCalPool = new Map();
        for (const [m, cmp] of c._modelParts) {
          const [pk, cIn, cOut, cCache] = cmp;
          const cal = quotaCalibrationOut[pk];
          if (!cal || !cal.calibrated) continue;
          sumsByCalPool.set(pk, (sumsByCalPool.get(pk) || 0) + calibratedCallCost(cal, m, cIn, cOut, cCache));
        }
        for (const [pk, val] of sumsByCalPool) qbp[pk] = val;
        c._quotaCostByPool = qbp;
      }
      if (hasRecordedCycles) {
        c._quotaPctByPool = convQuotaPctByPool.get(c.id) || {};
      }
    }
  }

  const capped = buildConversationTree(convs, parentOf, cap, (id) => ({
    id,
    source: null,
    title: null,
    project_id: null,
    project_name: null,
    model: null,
    display_name: null,
    pool: 'other',
    first_at: null,
    last_at: null,
    input: 0,
    output: 0,
    cache_read: 0,
    thinking: 0,
    d7_tokens: 0,
    d7_by_pool: emptyPools(),
    cost_by_pool: emptyPools(),
    calls: 0,
    est_cost_usd: null,
    cost_partial: false,
    cost_estimated: false,
    is_subagent: false,
    archived: false,
    placeholder: true,
    by_model: [],
    _first: null,
    _last: -Infinity,
    _models: new Map(),
    _modelParts: new Map(),
    _first_input: null,
  }));
  const rootProjectOf = new Map();
  for (const c of capped) {
    const rid = c.root_id || rootOf(c.id);
    const ownProj = projectOf.get(c.id);
    if (ownProj && !rootProjectOf.has(rid)) rootProjectOf.set(rid, ownProj);
  }
  for (const c of capped) {
    const cmodels = Array.from(c._models.values());
    for (const cm of cmodels) {
      cm.display_name = names.get(cm.model) || catalogDisplay(cm.model, catalog);
      if (cm.est_cost_usd !== null) cm.est_cost_usd = roundN(cm.est_cost_usd, 4);
    }
    let bestModel = cmodels[0] || null;
    for (let i = 1; i < cmodels.length; i += 1) {
      const m = cmodels[i];
      const mt = m.input + m.output + m.cache_read;
      const bt = bestModel.input + bestModel.output + bestModel.cache_read;
      if (mt > bt || (mt === bt && cmpCode(m.model, bestModel.model) > 0)) bestModel = m;
    }
    // A conversation with no calls of its own (only subagents) takes its
    // subtree's main model, so the row still says what did the work.
    c.model = bestModel ? bestModel.model : (c.total && c.total.model) || null;
    c.display_name = c.model ? names.get(c.model) || catalogDisplay(c.model, catalog) : null;

    const primaryPool = poolCache.get(c.model) || modelPool(c.model, catalog);
    c.pool = dominantPool(primaryPool, c.cost_by_pool, c.total && c.total.cost_by_pool, c.d7_by_pool);

    cmodels.sort((a, b) => {
      const ta = a.input + a.output + a.cache_read;
      const tb = b.input + b.output + b.cache_read;
      if (tb !== ta) return tb - ta;
      return cmpCode(a.model, b.model);
    });
    c.by_model = cmodels;

    const agent = agents.get(c.id) || null;
    c.agent = agent;
    c.is_subagent = Boolean(c.parent_id) || Boolean(agent);
    c.title = titles.get(c.id) || c._first_input || (agent && agent !== 'self' ? `@${agent}` : null);
    const rid = c.root_id || c.id;
    const proj = projectOf.get(rid) || projectOf.get(c.id) || rootProjectOf.get(rid) || null;
    c.project_id = proj ? proj.id : null;
    c.project_name = proj && proj.name ? proj.name : null;
    if (c.total) {
      const tot = c.total;
      if (tot.est_cost_usd !== null) tot.est_cost_usd = roundN(tot.est_cost_usd, 4);
      for (const pk of Object.keys(tot.cost_by_pool)) tot.cost_by_pool[pk] = roundN(tot.cost_by_pool[pk], 6);
      if (tot.quota_cost_by_pool) {
        for (const pk of Object.keys(tot.quota_cost_by_pool)) tot.quota_cost_by_pool[pk] = roundN(tot.quota_cost_by_pool[pk], 6);
      }
      if (tot.quota_pct_by_pool) {
        for (const pk of Object.keys(tot.quota_pct_by_pool)) {
          if (tot.quota_pct_by_pool[pk] > 0) tot.quota_pct_by_pool[pk] = roundN(tot.quota_pct_by_pool[pk], 4);
          else delete tot.quota_pct_by_pool[pk];
        }
        if (!Object.keys(tot.quota_pct_by_pool).length) delete tot.quota_pct_by_pool;
      }
      tot.last_at = formatLocalIso(tot._last);
      delete tot._last;
      delete tot.model;
    }
    c.first_at = formatLocalIso(c._first);
    c.last_at = formatLocalIso(c._last);
    if (c.est_cost_usd !== null) c.est_cost_usd = roundN(c.est_cost_usd, 4);
    for (const pk of Object.keys(c.cost_by_pool)) c.cost_by_pool[pk] = roundN(c.cost_by_pool[pk], 6);
    if (hasRecordedCycles) {
      const qp = {};
      if (c._quotaPctByPool) {
        for (const [pk, val] of Object.entries(c._quotaPctByPool)) {
          if (val > 0) qp[pk] = roundN(val, 4);
        }
      }
      if (Object.keys(qp).length > 0) c.quota_pct_by_pool = qp;
    }
    delete c._first;
    delete c._last;
    delete c._models;
    delete c._modelParts;
    delete c._quotaCostByPool;
    delete c._quotaPctByPool;
    delete c._first_input;
  }

  const dailyOut = Array.from(daily.keys())
    .sort(cmpCode)
    .map((date) => {
      const [tokens, calls] = daily.get(date);
      return { date, tokens, calls };
    });

  return {
    totals,
    by_model: models,
    by_conversation: capped,
    daily: dailyOut,
    hourly_today: hourlyToday.map(([tokens, calls], hour) => ({ hour, tokens, calls })),
    d7_by_pool: d7ByPool,
    weekly_cycles: weeklyCyclesOut,
    quota_scales: quotaScales,
    weekly_value_usd: weeklyValueOut,
    period_quota: periodQuotaOut,
    quota_calibration: quotaCalibrationOut,
    pricing_source: pricingSource,
    pricing_fetched_at: pricingFetchedAt,
    sources,
    archived_conversations: archivedCount,
    ...(vaultPath ? { vault: {
      path: vaultPath, convs: Object.keys(ledger.convs).length, recovered: vaultRead.recovered, source: vaultRead.source,
    } } : {}),
    errors,
    scanned_at: formatLocalIso(Date.now() / 1000),
    elapsed_ms: Math.trunc(performance.now() - t0),
  };
}

// --- CLI ---------------------------------------------------------------------

export async function cliMain(argv) {
  let cachePath = null;
  let vaultDirectory = null;
  let days = 365;
  let pricingFile = null;
  let modelCatalogPath = null;
  const rawRoots = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') continue;
    if (a === '--cache' && i + 1 < argv.length) cachePath = argv[++i];
    else if (a === '--vault' && i + 1 < argv.length) vaultDirectory = resolve(expandHome(argv[++i]));
    else if (a === '--days' && i + 1 < argv.length) days = parseInt(argv[++i], 10) || 365;
    else if (a === '--pricing-file' && i + 1 < argv.length) pricingFile = argv[++i];
    else if (a === '--model-catalog' && i + 1 < argv.length) modelCatalogPath = argv[++i];
    else if (a === '--root' && i + 1 < argv.length) rawRoots.push(argv[++i]);
  }
  const roots = rawRoots.length ? rawRoots.map(parseRoot) : defaultRoots();
  const report = await scan(roots, {
    cachePath, days, pricingFile, modelCatalogPath,
    vaultPath: vaultDirectory && join(vaultDirectory, 'usage-ledger.json'),
    cycleSnapshotsPath: vaultDirectory && join(vaultDirectory, 'cycle-snapshots.json'),
  });
  process.stdout.write(`${JSON.stringify(report)}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cliMain(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
