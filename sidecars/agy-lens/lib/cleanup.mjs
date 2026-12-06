// Cleanup engine for Antigravity conversations and linked agy-hub subagent runs.
// Pure Node.js ESM, zero external dependencies.

import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { defaultGeminiDir, expandHome, replaceFile, writeJsonAtomic } from './pb.mjs';
import { readJsonDurable, writeJsonDurable } from './vault.mjs';
import { conversationRequest } from './wake.mjs';

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const WIN_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
const CODEX_ROLLOUT_RE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const UUID_JSONL_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const PROFILE_DIR_RE = /^([a-z0-9_-]{1,64})-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const RUN_ARTIFACT_RE = /^(.+)\.(jsonl|final\.md|result\.json)$/;
const ACTIVE_GRACE_MS = 10 * 60 * 1000;
const ORPHAN_PREVIEW_CAP = 200;

export function isSafeId(raw) {
  const id = String(raw || '').trim();
  if (!id || id === '.' || id === '..' || id.includes('..')) return false;
  if (!SAFE_ID_RE.test(id)) return false;
  if (WIN_RESERVED_RE.test(id)) return false;
  return true;
}

export function isSafeConversationId(raw) {
  const id = String(raw || '').trim();
  if (!id || id === '.' || id === '..' || id.includes('..')) return false;
  if (!SAFE_CONV_ID_RE.test(id)) return false;
  if (WIN_RESERVED_RE.test(id)) return false;
  return true;
}

export function normPath(p) {
  const resolved = resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function resolveAgyHubDataDir(geminiDir = defaultGeminiDir(), env = process.env) {
  const explicit = env.AGY_HUB_DATA_DIR?.trim();
  if (explicit) return resolve(expandHome(explicit));
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (appDataDir) return join(resolve(expandHome(appDataDir)), 'plugin_data', 'agy-hub');
  return join(expandHome(geminiDir), 'antigravity', 'plugin_data', 'agy-hub');
}

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, Math.max(1, Math.floor(ms)));
}

function retryFileOperation(operation) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      operation();
      return;
    } catch (err) {
      const code = err?.code;
      if (attempt >= 4 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err;
      sleepSync(8 + attempt * 10);
    }
  }
}

function unlinkClaim(path) {
  try {
    retryFileOperation(() => unlinkSync(path));
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

/**
 * Ticket-directory file lock compatible with agy-hub/src/core/fs-atomic.ts#withFileLock.
 */
export function withAgyHubFileLock(targetPath, operation, timeoutMs = 5000) {
  const queue = `${resolve(targetPath)}.lock.d`;
  mkdirSync(queue, { recursive: true });
  const owner = `${process.pid}-${randomUUID()}`;
  let claim = join(queue, `${owner}.0`);
  writeFileSync(claim, '', { flag: 'wx', mode: 0o600 });
  try {
    const ticketOf = (name) => Number(name.split('.').at(-1));
    let ticket = 1;
    for (const name of readdirSync(queue)) {
      const priority = ticketOf(name);
      if (Number.isSafeInteger(priority)) ticket = Math.max(ticket, priority + 1);
    }
    const name = `${owner}.${ticket}`;
    const ready = join(queue, name);
    retryFileOperation(() => renameSync(claim, ready));
    claim = ready;

    const blocks = (other) => {
      const priority = ticketOf(other);
      if (priority > ticket || (priority === ticket && other >= name)) return false;
      const pid = Number(other.split('-')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(priority)) return false;
      if (processAlive(pid)) return true;
      unlinkClaim(join(queue, other));
      return false;
    };

    const deadline = Date.now() + Math.max(100, timeoutMs);
    while (readdirSync(queue).some(blocks)) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock: ${targetPath}`);
      sleepSync(4 + Math.floor(Math.random() * 10));
    }
    return operation();
  } finally {
    unlinkClaim(claim);
  }
}

export function atomicWriteText(targetPath, content) {
  const resolved = resolve(targetPath);
  mkdirSync(dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, content, 'utf8');
    replaceFile(tmpPath, resolved);
  } finally {
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }
}

function fileSizeSafe(p) {
  try {
    const st = lstatSync(p);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

export function dirBytesSync(dirPath) {
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let ents;
    try {
      ents = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of ents) {
      const full = join(cur, ent.name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) stack.push(full);
        else if (st.isFile()) total += st.size;
      } catch { /* ignore */ }
    }
  }
  return total;
}

function dbFamilyBytes(dbPath) {
  if (!dbPath) return 0;
  return fileSizeSafe(dbPath) + fileSizeSafe(`${dbPath}-wal`) + fileSizeSafe(`${dbPath}-shm`);
}

export function liveConversationFiles(geminiDir, convId) {
  if (!isSafeConversationId(convId)) {
    return { desktopDb: null, cliDb: null, live: false, source: null, bytes: 0 };
  }
  const base = expandHome(geminiDir);
  const agyDir = join(base, 'antigravity');
  const cliDir = join(base, 'antigravity-cli');
  const desktopCandidate = join(agyDir, 'conversations', `${convId}.db`);
  const cliCandidate = join(cliDir, 'conversations', `${convId}.db`);
  const desktopDb = existsSync(desktopCandidate) ? desktopCandidate : null;
  const cliDb = existsSync(cliCandidate) ? cliCandidate : null;

  let bytes = 0;
  if (desktopDb) {
    bytes += dbFamilyBytes(desktopDb);
    const brainDir = join(agyDir, 'brain', convId);
    if (existsSync(brainDir)) bytes += dirBytesSync(brainDir);
    bytes += fileSizeSafe(join(agyDir, 'annotations', `${convId}.pbtxt`));
    bytes += fileSizeSafe(join(agyDir, 'chapter_titles', `${convId}.pbtxt`));
    bytes += fileSizeSafe(join(agyDir, 'presence', `${convId}.lock`));
  }
  if (cliDb) {
    bytes += dbFamilyBytes(cliDb);
  }
  return {
    desktopDb,
    cliDb,
    live: Boolean(desktopDb || cliDb),
    source: desktopDb ? 'desktop' : (cliDb ? 'cli' : null),
    bytes,
  };
}

function removeDesktopResiduals(geminiDir, convId) {
  const agyDir = join(expandHome(geminiDir), 'antigravity');
  const brainDir = join(agyDir, 'brain', convId);
  const extras = [
    join(agyDir, 'annotations', `${convId}.pbtxt`),
    join(agyDir, 'chapter_titles', `${convId}.pbtxt`),
    join(agyDir, 'presence', `${convId}.lock`),
  ];
  let freed = 0;
  if (existsSync(brainDir)) {
    freed += dirBytesSync(brainDir);
    try { rmSync(brainDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  for (const p of extras) {
    if (!existsSync(p)) continue;
    freed += fileSizeSafe(p);
    try { rmSync(p, { force: true }); } catch { /* best-effort */ }
  }
  return freed;
}

function buildConversationGraph(byConversation) {
  const byId = new Map();
  const parentMap = new Map();
  const childrenMap = new Map();
  for (const c of Array.isArray(byConversation) ? byConversation : []) {
    if (!c || !c.id) continue;
    const id = String(c.id);
    byId.set(id, c);
    if (c.parent_id && String(c.parent_id) !== id) parentMap.set(id, String(c.parent_id));
    if (Array.isArray(c.children)) {
      childrenMap.set(id, c.children.map((x) => String(x)).filter((x) => x && x !== id));
    }
  }
  for (const [id, pid] of parentMap) {
    if (!childrenMap.has(pid)) childrenMap.set(pid, []);
    const arr = childrenMap.get(pid);
    if (!arr.includes(id)) arr.push(id);
  }
  return { byId, parentMap, childrenMap };
}

export function buildProtectedCurrentSet(currentConversationId, byConversation) {
  const protectedSet = new Set();
  const cur = typeof currentConversationId === 'string' ? currentConversationId.trim() : '';
  if (!cur) return protectedSet;
  const { parentMap, childrenMap } = buildConversationGraph(byConversation);
  protectedSet.add(cur);
  // Protect ancestors so deleting a parent cannot delete the active child chat.
  let p = parentMap.get(cur);
  while (p && !protectedSet.has(p)) {
    protectedSet.add(p);
    p = parentMap.get(p);
  }
  // Protect descendants so deleting a subagent isn't confused when checking current.
  const queue = [...(childrenMap.get(cur) || [])];
  while (queue.length > 0) {
    const id = queue.shift();
    if (!id || protectedSet.has(id)) continue;
    protectedSet.add(id);
    for (const child of childrenMap.get(id) || []) queue.push(child);
  }
  return protectedSet;
}

export function expandConversationSubtrees(rootIds, byConversation) {
  const { childrenMap } = buildConversationGraph(byConversation);
  const depthOf = new Map();
  const queue = [];
  for (const raw of rootIds || []) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!isSafeConversationId(id) || depthOf.has(id)) continue;
    depthOf.set(id, 0);
    queue.push(id);
  }
  while (queue.length > 0) {
    const cur = queue.shift();
    const nextDepth = (depthOf.get(cur) || 0) + 1;
    for (const child of childrenMap.get(cur) || []) {
      if (!isSafeConversationId(child) || depthOf.has(child)) continue;
      depthOf.set(child, nextDepth);
      queue.push(child);
    }
  }
  // Leaves-first (descending depth) so children are deleted before parents.
  return Array.from(depthOf.entries())
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .map(([id]) => id);
}

function mergeHubRunRecord(prev, raw) {
  const pick = (a, b) => (typeof b === 'string' && b.trim() ? b.trim() : (a || ''));
  return {
    run_id: pick(prev?.run_id, raw.run_id),
    conversation_id: pick(prev?.conversation_id, raw.conversation_id),
    session_id: raw.account_switched ? String(raw.session_id || '').trim() : pick(prev?.session_id, raw.session_id),
    parent_session_id: raw.account_switched ? String(raw.parent_session_id || '').trim() : pick(prev?.parent_session_id, raw.parent_session_id),
    previous_session_id: pick(prev?.previous_session_id, raw.previous_session_id),
    backend: pick(prev?.backend, raw.backend) || 'codex',
    gateway_id: pick(prev?.gateway_id, raw.gateway_id),
    codex_account_id: pick(prev?.codex_account_id, raw.codex_account_id),
    title: pick(prev?.title, raw.title) || pick(prev?.prompt_preview, raw.prompt_preview),
    timestamp: prev?.timestamp || (typeof raw.timestamp === 'string' ? raw.timestamp : ''),
    finished_at: pick(prev?.finished_at, raw.finished_at),
    status: pick(prev?.status, raw.status),
  };
}

function scanActiveAndPendingMarkers(hubDataDir, nowMs = Date.now()) {
  const activeRunIds = new Set();
  const pendingRunIds = new Set();

  const activeDir = join(hubDataDir, 'active');
  try {
    for (const ent of readdirSync(activeDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const runId = ent.name.slice(0, -5);
      const p = join(activeDir, ent.name);
      try {
        const st = statSync(p);
        const raw = JSON.parse(readFileSync(p, 'utf8'));
        const pid = raw?.owner_pid || raw?.pid;
        if (Number.isSafeInteger(pid) && pid > 0) {
          if (processAlive(pid)) activeRunIds.add(runId);
        } else if (nowMs - st.mtimeMs < ACTIVE_GRACE_MS) {
          activeRunIds.add(runId);
        }
      } catch {
        // Conservatively protect unreadable active markers created recently.
        try {
          if (nowMs - statSync(p).mtimeMs < ACTIVE_GRACE_MS) activeRunIds.add(runId);
        } catch { /* ignore */ }
      }
    }
  } catch { /* no active dir */ }

  const pendingDir = join(hubDataDir, 'pending');
  try {
    for (const ent of readdirSync(pendingDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      pendingRunIds.add(ent.name.slice(0, -5));
    }
  } catch { /* no pending dir */ }

  return { activeRunIds, pendingRunIds };
}

function isProfileAlive(profileDirPath) {
  try {
    const owner = JSON.parse(readFileSync(join(profileDirPath, 'agy-hub-owner.json'), 'utf8'));
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && processAlive(owner.pid)) {
      return true;
    }
  } catch { /* missing or invalid owner */ }
  return false;
}

function indexBrowserProfiles(hubDataDir) {
  const byPrefix = new Map(); // sanitizedPrefix -> Array<{ path, bytes, alive }>
  const profilesDir = join(hubDataDir, 'browser-profiles');
  let ents;
  try {
    ents = readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    return byPrefix;
  }
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const m = PROFILE_DIR_RE.exec(ent.name);
    if (!m) continue;
    const prefix = m[1];
    const full = join(profilesDir, ent.name);
    const alive = isProfileAlive(full);
    const bytes = alive ? 0 : dirBytesSync(full);
    if (!byPrefix.has(prefix)) byPrefix.set(prefix, []);
    byPrefix.get(prefix).push({ path: full, bytes, alive });
  }
  return byPrefix;
}

function indexRunArtifacts(hubDataDir) {
  const runsMap = new Map(); // runId -> { files: Array<{ path, bytes }>, bytes: number }
  const runsDir = join(hubDataDir, 'runs');
  try {
    for (const ent of readdirSync(runsDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const m = RUN_ARTIFACT_RE.exec(ent.name);
      if (!m) continue;
      const runId = m[1];
      const full = join(runsDir, ent.name);
      const bytes = fileSizeSafe(full);
      let entry = runsMap.get(runId);
      if (!entry) {
        entry = { files: [], bytes: 0 };
        runsMap.set(runId, entry);
      }
      entry.files.push({ path: full, bytes });
      entry.bytes += bytes;
    }
  } catch { /* no runs dir */ }

  const approvalsMap = new Map(); // runId -> { path, bytes }
  const approvalsDir = join(hubDataDir, 'approvals');
  try {
    for (const ent of readdirSync(approvalsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const full = join(approvalsDir, ent.name);
      approvalsMap.set(ent.name, { path: full, bytes: dirBytesSync(full) });
    }
  } catch { /* no approvals dir */ }

  return { runsMap, approvalsMap };
}

function indexBackendSessions(hubDataDir) {
  const sessions = new Map(); // sessionId -> Array<{ path, bytes, isDir, backend, parentDir? }>
  const addEntry = (sessionId, entry) => {
    if (!sessionId) return;
    if (!sessions.has(sessionId)) sessions.set(sessionId, []);
    sessions.get(sessionId).push(entry);
  };

  // Codex session trees: homes/codex/sessions, homes/codex-accounts/*/sessions, isolated_homes/codex/*/sessions
  const codexRoots = [join(hubDataDir, 'homes', 'codex', 'sessions')];
  for (const parent of [join(hubDataDir, 'homes', 'codex-accounts'), join(hubDataDir, 'isolated_homes', 'codex')]) {
    try {
      for (const ent of readdirSync(parent, { withFileTypes: true })) {
        if (ent.isDirectory()) codexRoots.push(join(parent, ent.name, 'sessions'));
      }
    } catch { /* ignore */ }
  }
  const walkCodex = (dir, depth) => {
    if (depth > 5) return;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walkCodex(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        const m = CODEX_ROLLOUT_RE.exec(ent.name) || UUID_JSONL_RE.exec(ent.name);
        if (m) addEntry(m[1], { path: full, bytes: fileSizeSafe(full), isDir: false, backend: 'codex' });
      }
    }
  };
  for (const root of codexRoots) walkCodex(root, 0);

  // DSH session trees: homes/dsh/sessions/<cwd-slug>/<session_id>/..., isolated_homes/dsh/*/sessions/<cwd-slug>/<session_id>/...
  const dshRoots = [join(hubDataDir, 'homes', 'dsh', 'sessions')];
  try {
    const isoDsh = join(hubDataDir, 'isolated_homes', 'dsh');
    for (const ent of readdirSync(isoDsh, { withFileTypes: true })) {
      if (ent.isDirectory()) dshRoots.push(join(isoDsh, ent.name, 'sessions'));
    }
  } catch { /* ignore */ }
  for (const root of dshRoots) {
    let slugs;
    try { slugs = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const slugEnt of slugs) {
      if (!slugEnt.isDirectory()) continue;
      const slugDir = join(root, slugEnt.name);
      let sessEnts;
      try { sessEnts = readdirSync(slugDir, { withFileTypes: true }); } catch { continue; }
      for (const se of sessEnts) {
        const full = join(slugDir, se.name);
        const sid = se.name.endsWith('.jsonl') ? se.name.slice(0, -6) : se.name;
        if (se.isDirectory()) {
          addEntry(sid, { path: full, bytes: dirBytesSync(full), isDir: true, backend: 'dsh', parentDir: slugDir });
        } else if (se.isFile()) {
          addEntry(sid, { path: full, bytes: fileSizeSafe(full), isDir: false, backend: 'dsh', parentDir: slugDir });
        }
      }
    }
  }

  return sessions;
}

function runDiskBytes(runId, { runsMap, approvalsMap, profileIndex }) {
  let bytes = 0;
  const r = runsMap.get(runId);
  if (r) bytes += r.bytes;
  const a = approvalsMap.get(runId);
  if (a) bytes += a.bytes;
  const prefix = runId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  for (const prof of profileIndex.get(prefix) || []) {
    if (!prof.alive) bytes += prof.bytes;
  }
  return bytes;
}

export function scanAgyHubState(hubDataDir, nowMs = Date.now()) {
  const dir = resolve(String(hubDataDir || ''));
  const historyPath = join(dir, 'history.jsonl');
  const runsDir = join(dir, 'runs');
  const available = existsSync(dir) && (existsSync(historyPath) || existsSync(runsDir));
  const runsById = new Map();
  if (existsSync(historyPath)) {
    try {
      const lines = readFileSync(historyPath, 'utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const trimmed = (i === 0 ? lines[i].replace(/^\uFEFF/, '') : lines[i]).trim();
        if (!trimmed) continue;
        let obj;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
        const runId = typeof obj.run_id === 'string' ? obj.run_id.trim() : '';
        if (!isSafeId(runId)) continue;
        runsById.set(runId, mergeHubRunRecord(runsById.get(runId), obj));
      }
    } catch { /* unreadable history.jsonl */ }
  }

  const { activeRunIds, pendingRunIds } = scanActiveAndPendingMarkers(dir, nowMs);
  const { runsMap, approvalsMap } = indexRunArtifacts(dir);
  const profileIndex = indexBrowserProfiles(dir);
  const backendSessions = indexBackendSessions(dir);

  return {
    available,
    dataDir: dir,
    historyPath,
    runsById,
    activeRunIds,
    pendingRunIds,
    runsMap,
    approvalsMap,
    profileIndex,
    backendSessions,
  };
}

function isHubRunProtected(runId, hubState) {
  return hubState.activeRunIds.has(runId) || hubState.pendingRunIds.has(runId);
}

function collectLinkedHubRuns(targetConvSet, hubState) {
  const linkedRunIds = new Set();
  const targetSessions = new Set();
  for (const [runId, rec] of hubState.runsById) {
    if (rec.conversation_id && targetConvSet.has(rec.conversation_id)) {
      linkedRunIds.add(runId);
      if (rec.session_id) targetSessions.add(rec.session_id);
      if (rec.previous_session_id) targetSessions.add(rec.previous_session_id);
    }
  }
  // Include continuation runs on the same session_id that aren't claimed by a different non-deleted conversation.
  for (const [runId, rec] of hubState.runsById) {
    if (linkedRunIds.has(runId)) continue;
    if (rec.conversation_id && !targetConvSet.has(rec.conversation_id)) continue;
    if (
      (rec.session_id && targetSessions.has(rec.session_id))
      || (rec.parent_session_id && targetSessions.has(rec.parent_session_id))
    ) {
      linkedRunIds.add(runId);
    }
  }
  return linkedRunIds;
}

function computeUnreferencedSessions(deletedRunIds, hubState) {
  const candidateSessionIds = new Set();
  const keptSessionIds = new Set();
  for (const [runId, rec] of hubState.runsById) {
    const dest = deletedRunIds.has(runId) ? candidateSessionIds : keptSessionIds;
    if (rec.session_id) dest.add(rec.session_id);
    if (rec.parent_session_id) dest.add(rec.parent_session_id);
    if (rec.previous_session_id) dest.add(rec.previous_session_id);
  }
  const sessions = [];
  let totalBytes = 0;
  for (const sid of candidateSessionIds) {
    if (keptSessionIds.has(sid)) continue;
    const entries = hubState.backendSessions.get(sid);
    if (!entries || !entries.length) continue;
    let bytes = 0;
    for (const ent of entries) bytes += ent.bytes;
    totalBytes += bytes;
    sessions.push({ session_id: sid, bytes, entries });
  }
  return { sessions, totalBytes };
}

function findOrphanHubRuns(geminiDir, protectedCurrentSet, hubState) {
  const liveCache = new Map();
  const isConvLive = (cid) => {
    if (!cid) return false;
    if (!liveCache.has(cid)) liveCache.set(cid, liveConversationFiles(geminiDir, cid).live);
    return liveCache.get(cid);
  };
  const orphans = [];
  for (const [runId, rec] of hubState.runsById) {
    if (!rec.conversation_id || protectedCurrentSet.has(rec.conversation_id)) continue;
    if (isConvLive(rec.conversation_id)) continue;
    const running = isHubRunProtected(runId, hubState);
    const bytes = runDiskBytes(runId, hubState);
    orphans.push({
      run_id: runId,
      conversation_id: rec.conversation_id,
      title: rec.title || runId,
      backend: rec.backend,
      timestamp: rec.timestamp || rec.finished_at || '',
      bytes,
      running,
    });
  }
  orphans.sort((a, b) => (b.bytes - a.bytes) || String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
  return orphans;
}

function convRootIdsFromHistory(historyData) {
  const all = Array.isArray(historyData?.by_conversation) ? historyData.by_conversation : [];
  const idSet = new Set(all.map((c) => c && c.id).filter(Boolean).map(String));
  return all.filter((c) => c && c.id && !(c.parent_id && idSet.has(String(c.parent_id))));
}

/**
 * Summarizes live Antigravity conversations (with disk size + linked agy-hub runs)
 * and orphan agy-hub runs for the cleanup modal.
 */
export function buildCleanupSummary({
  geminiDir = defaultGeminiDir(),
  hubDataDir = resolveAgyHubDataDir(geminiDir),
  historyData = null,
  currentConversationId = '',
  nowMs = Date.now(),
} = {}) {
  const curId = typeof currentConversationId === 'string' ? currentConversationId.trim() : '';
  const byConv = Array.isArray(historyData?.by_conversation) ? historyData.by_conversation : [];
  const protectedCurrentSet = buildProtectedCurrentSet(curId, byConv);
  const hubState = scanAgyHubState(hubDataDir, nowMs);

  const conversations = [];
  for (const top of convRootIdsFromHistory(historyData)) {
    const id = String(top.id);
    if (!isSafeConversationId(id)) continue;
    const subtree = expandConversationSubtrees([id], byConv);
    let agyBytes = 0;
    let liveCount = 0;
    let source = top.source || null;
    for (const sid of subtree) {
      const lf = liveConversationFiles(geminiDir, sid);
      if (lf.live) {
        liveCount += 1;
        agyBytes += lf.bytes;
        if (sid === id && lf.source) source = lf.source;
      }
    }
    if (liveCount === 0) continue;

    const subtreeSet = new Set(subtree);
    const linked = collectLinkedHubRuns(subtreeSet, hubState);
    let hubBytes = 0;
    let hubRunning = 0;
    for (const runId of linked) {
      if (isHubRunProtected(runId, hubState)) hubRunning += 1;
      hubBytes += runDiskBytes(runId, hubState);
    }
    const lastAt = top.total?.last_at || top.last_at || null;
    conversations.push({
      id,
      title: top.title || null,
      project_id: top.project_id || null,
      project_name: top.project_name || null,
      source,
      last_at: lastAt,
      subagents: Math.max(0, subtree.length - 1),
      live_nodes: liveCount,
      agy_bytes: agyBytes,
      agy_hub_runs: linked.size,
      agy_hub_running: hubRunning,
      agy_hub_bytes: hubBytes,
      total_bytes: agyBytes + hubBytes,
      is_current: protectedCurrentSet.has(id),
    });
  }
  conversations.sort((a, b) => (Date.parse(b.last_at || 0) || 0) - (Date.parse(a.last_at || 0) || 0) || b.total_bytes - a.total_bytes);

  const orphanList = findOrphanHubRuns(geminiDir, protectedCurrentSet, hubState);
  const deletableOrphanIds = new Set(orphanList.filter((o) => !o.running).map((o) => o.run_id));
  const orphanBackend = computeUnreferencedSessions(deletableOrphanIds, hubState);
  let orphanBytes = 0;
  let orphanProtected = 0;
  for (const o of orphanList) {
    if (o.running) orphanProtected += 1;
    else orphanBytes += o.bytes;
  }

  return {
    ok: true,
    hub_available: hubState.available,
    current_conversation_id: curId,
    conversations,
    orphans: {
      count: deletableOrphanIds.size,
      protected_count: orphanProtected,
      bytes: orphanBytes,
      backend_sessions_count: orphanBackend.sessions.length,
      backend_sessions_bytes: orphanBackend.totalBytes,
      total_bytes: orphanBytes + orphanBackend.totalBytes,
      items: orphanList.slice(0, ORPHAN_PREVIEW_CAP),
    },
  };
}

function normalizeIdList(raw, validator) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(raw) ? raw : []) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!id || seen.has(id) || !validator(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function planCleanupInternal({
  geminiDir,
  hubDataDir,
  historyData,
  currentConversationId,
  conversationIds,
  includeAgyHub,
  includeBackendSessions,
  includeOrphanHubRuns,
  orphanRunIds,
  nowMs,
}) {
  const byConv = Array.isArray(historyData?.by_conversation) ? historyData.by_conversation : [];
  const protectedCurrentSet = buildProtectedCurrentSet(currentConversationId, byConv);
  const hubState = scanAgyHubState(hubDataDir, nowMs);

  const requestedIds = normalizeIdList(conversationIds, isSafeConversationId);
  const expanded = expandConversationSubtrees(requestedIds, byConv);
  const protectedConvIds = [];
  const targetConvIds = [];
  for (const id of expanded) {
    if (protectedCurrentSet.has(id)) protectedConvIds.push(id);
    else targetConvIds.push(id);
  }

  const desktopIds = [];
  const cliIds = [];
  const absentIds = [];
  let agyBytes = 0;
  for (const id of targetConvIds) {
    const lf = liveConversationFiles(geminiDir, id);
    if (lf.desktopDb) desktopIds.push(id);
    if (lf.cliDb) cliIds.push(id);
    if (!lf.live) absentIds.push(id);
    agyBytes += lf.bytes;
  }

  const targetConvSet = new Set(targetConvIds);
  const linkedRunIds = includeAgyHub && targetConvSet.size > 0
    ? collectLinkedHubRuns(targetConvSet, hubState)
    : new Set();

  const orphanList = includeOrphanHubRuns ? findOrphanHubRuns(geminiDir, protectedCurrentSet, hubState) : [];
  const requestedOrphanSet = Array.isArray(orphanRunIds) ? new Set(normalizeIdList(orphanRunIds, isSafeId)) : null;
  const selectedOrphanIds = new Set();
  for (const o of orphanList) {
    if (requestedOrphanSet && !requestedOrphanSet.has(o.run_id)) continue;
    selectedOrphanIds.add(o.run_id);
  }

  const allCandidateRunIds = new Set([...linkedRunIds, ...selectedOrphanIds]);
  const deletableRunIds = new Set();
  const protectedHubRuns = [];
  let hubBytes = 0;
  for (const runId of allCandidateRunIds) {
    if (isHubRunProtected(runId, hubState)) {
      protectedHubRuns.push(runId);
    } else {
      deletableRunIds.add(runId);
      hubBytes += runDiskBytes(runId, hubState);
    }
  }

  const backendInfo = includeBackendSessions && deletableRunIds.size > 0
    ? computeUnreferencedSessions(deletableRunIds, hubState)
    : { sessions: [], totalBytes: 0 };

  return {
    hubState,
    protectedCurrentSet,
    requestedIds,
    targetConvIds,
    protectedConvIds,
    desktopIds,
    cliIds,
    absentIds,
    agyBytes,
    linkedRunIds,
    selectedOrphanIds,
    deletableRunIds,
    protectedHubRuns,
    hubBytes,
    backendInfo,
  };
}

/**
 * Dry-run preview of what will be deleted and freed.
 */
export function previewCleanup({
  geminiDir = defaultGeminiDir(),
  hubDataDir = resolveAgyHubDataDir(geminiDir),
  historyData = null,
  currentConversationId = '',
  conversationIds = [],
  includeAgyHub = true,
  includeBackendSessions = true,
  includeOrphanHubRuns = false,
  orphanRunIds = null,
  purgeUsageLedger = false,
  nowMs = Date.now(),
} = {}) {
  const plan = planCleanupInternal({
    geminiDir,
    hubDataDir,
    historyData,
    currentConversationId,
    conversationIds,
    includeAgyHub: Boolean(includeAgyHub),
    includeBackendSessions: Boolean(includeBackendSessions),
    includeOrphanHubRuns: Boolean(includeOrphanHubRuns),
    orphanRunIds,
    nowMs,
  });

  const liveConvCount = new Set([...plan.desktopIds, ...plan.cliIds]).size;
  const backendBytes = plan.backendInfo.totalBytes;
  const totalBytes = plan.agyBytes + plan.hubBytes + backendBytes;
  return {
    ok: true,
    conversations: {
      requested: plan.requestedIds.length,
      expanded_total: plan.targetConvIds.length,
      live_count: liveConvCount,
      desktop_count: plan.desktopIds.length,
      cli_count: plan.cliIds.length,
      already_absent_count: plan.absentIds.length,
      protected_count: plan.protectedConvIds.length,
      protected_ids: plan.protectedConvIds,
      bytes: plan.agyBytes,
    },
    agy_hub: {
      available: plan.hubState.available,
      linked_runs_count: [...plan.linkedRunIds].filter((id) => plan.deletableRunIds.has(id)).length,
      orphan_runs_count: [...plan.selectedOrphanIds].filter((id) => plan.deletableRunIds.has(id)).length,
      deletable_runs_count: plan.deletableRunIds.size,
      protected_runs_count: plan.protectedHubRuns.length,
      protected_run_ids: plan.protectedHubRuns,
      runs_bytes: plan.hubBytes,
      backend_sessions_count: plan.backendInfo.sessions.length,
      backend_sessions_bytes: backendBytes,
    },
    purge_usage_ledger: Boolean(purgeUsageLedger),
    total_freed_bytes: totalBytes,
  };
}

function readRunState(resp) {
  return resp?.conversation?.state?.runState
    || resp?.state?.runState
    || resp?.conversation?.state?.run_state
    || resp?.state?.run_state
    || '';
}

function isNotFoundRpcError(err) {
  const msg = String(err?.message || '');
  return /\bHTTP 404\b/i.test(msg) || /\bnot[_\s-]?found\b/i.test(msg);
}

function deleteHubRunArtifacts(runId, hubState) {
  let freed = 0;
  const r = hubState.runsMap.get(runId);
  if (r) {
    for (const f of r.files) {
      if (!existsSync(f.path)) continue;
      const sz = fileSizeSafe(f.path);
      rmSync(f.path, { force: true });
      freed += sz;
    }
  }
  const a = hubState.approvalsMap.get(runId);
  if (a && existsSync(a.path)) {
    const sz = dirBytesSync(a.path);
    rmSync(a.path, { recursive: true, force: true });
    freed += sz;
  }
  const prefix = runId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  for (const prof of hubState.profileIndex.get(prefix) || []) {
    if (prof.alive || isProfileAlive(prof.path) || !existsSync(prof.path)) continue;
    const sz = dirBytesSync(prof.path);
    rmSync(prof.path, { recursive: true, force: true });
    freed += sz;
  }
  return freed;
}

function rewriteHubHistoryAndCollectRemaining(historyPath, deletedRunIds) {
  const remainingSessionIds = new Set();
  const remainingConvIds = new Set();
  let removedLines = 0;
  if (!existsSync(historyPath) || deletedRunIds.size === 0) {
    return { remainingSessionIds, remainingConvIds, removedLines };
  }
  withAgyHubFileLock(historyPath, () => {
    if (!existsSync(historyPath)) return;
    const raw = readFileSync(historyPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const kept = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = (i === 0 ? line.replace(/^\uFEFF/, '') : line).trim();
      if (!trimmed) continue;
      let parsed = null;
      try { parsed = JSON.parse(trimmed); } catch { /* preserve malformed line verbatim */ }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rid = typeof parsed.run_id === 'string' ? parsed.run_id.trim() : '';
        if (rid && deletedRunIds.has(rid)) {
          removedLines += 1;
          continue;
        }
        for (const k of ['session_id', 'parent_session_id', 'previous_session_id']) {
          const sv = typeof parsed[k] === 'string' ? parsed[k].trim() : '';
          if (sv) remainingSessionIds.add(sv);
        }
        const cid = typeof parsed.conversation_id === 'string' ? parsed.conversation_id.trim() : '';
        if (cid) remainingConvIds.add(cid);
      }
      kept.push(line);
    }
    if (removedLines > 0) {
      atomicWriteText(historyPath, kept.length ? `${kept.join('\n')}\n` : '');
    }
  });
  return { remainingSessionIds, remainingConvIds, removedLines };
}

function pruneHubConversationCache(hubDataDir, convIdsToRemove) {
  const cachePath = join(hubDataDir, 'conversation-cache.json');
  if (!existsSync(cachePath) || convIdsToRemove.size === 0) return;
  withAgyHubFileLock(cachePath, () => {
    if (!existsSync(cachePath)) return;
    let obj;
    try {
      obj = JSON.parse(readFileSync(cachePath, 'utf8'));
    } catch {
      return;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    let changed = false;
    for (const cid of convIdsToRemove) {
      if (Object.hasOwn(obj, cid)) {
        delete obj[cid];
        changed = true;
      }
    }
    if (changed) atomicWriteText(cachePath, JSON.stringify(obj));
  });
}

function dbKeyStem(key) {
  const base = basename(String(key || ''));
  return base.endsWith('.db') ? base.slice(0, -3) : base;
}

function purgeAgyLensStores(convIdsToPurge, cachePath, vaultPath) {
  if (!convIdsToPurge.size) return { purged_cache: 0, purged_vault: 0 };
  let purgedCache = 0;
  let purgedVault = 0;

  if (cachePath && existsSync(cachePath)) {
    try {
      const raw = JSON.parse(readFileSync(cachePath, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.dbs && typeof raw.dbs === 'object') {
        let changed = false;
        for (const key of Object.keys(raw.dbs)) {
          if (convIdsToPurge.has(dbKeyStem(key))) {
            delete raw.dbs[key];
            purgedCache += 1;
            changed = true;
          }
        }
        if (changed) writeJsonAtomic(cachePath, raw);
      }
    } catch { /* best-effort */ }
  }

  if (vaultPath && existsSync(vaultPath)) {
    try {
      const { data } = readJsonDurable(
        vaultPath,
        (d) => d !== null && typeof d === 'object' && !Array.isArray(d) && d.version === 1 && d.convs && typeof d.convs === 'object',
      );
      if (data) {
        let changed = false;
        for (const key of Object.keys(data.convs)) {
          if (convIdsToPurge.has(dbKeyStem(key))) {
            delete data.convs[key];
            purgedVault += 1;
            changed = true;
          }
        }
        if (changed) writeJsonDurable(vaultPath, data);
      }
    } catch { /* best-effort */ }
  }

  return { purged_cache: purgedCache, purged_vault: purgedVault };
}

/**
 * Executes Antigravity conversation deletion, agy-hub cascade & orphan cleanup,
 * optional unreferenced backend session cleanup, and optional agy-lens ledger purge.
 */
export async function executeCleanup({
  geminiDir = defaultGeminiDir(),
  hubDataDir = resolveAgyHubDataDir(geminiDir),
  historyData = null,
  cachePath = null,
  vaultPath = null,
  currentConversationId = '',
  conversationIds = [],
  includeAgyHub = true,
  includeBackendSessions = true,
  includeOrphanHubRuns = false,
  orphanRunIds = null,
  purgeUsageLedger = false,
  conversationRequestFn = conversationRequest,
  nowMs = Date.now(),
} = {}) {
  const plan = planCleanupInternal({
    geminiDir,
    hubDataDir,
    historyData,
    currentConversationId,
    conversationIds,
    includeAgyHub: Boolean(includeAgyHub),
    includeBackendSessions: Boolean(includeBackendSessions),
    includeOrphanHubRuns: Boolean(includeOrphanHubRuns),
    orphanRunIds,
    nowMs,
  });

  const deletedConversations = [];
  const skippedConversations = plan.protectedConvIds.map((id) => ({ id, reason: 'current_protected' }));
  const failedConversations = [];
  const eligibleConvIdsForCascade = new Set();
  let freedAgyBytes = 0;

  for (const id of plan.targetConvIds) {
    const lf = liveConversationFiles(geminiDir, id);
    if (!lf.live) {
      eligibleConvIdsForCascade.add(id);
      continue;
    }
    let desktopOk = !lf.desktopDb;
    if (lf.desktopDb) {
      let alreadyMissingInLs = false;
      try {
        const info = await conversationRequestFn('GetConversation', { conversationId: id }, { timeoutMs: 8000 });
        const rs = readRunState(info);
        if (rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING') {
          skippedConversations.push({ id, reason: 'running' });
          continue;
        }
      } catch (err) {
        if (isNotFoundRpcError(err)) {
          alreadyMissingInLs = true;
        } else {
          failedConversations.push({ id, message: err?.message || String(err) });
          continue;
        }
      }

      if (!alreadyMissingInLs) {
        try {
          await conversationRequestFn('DeleteConversation', { conversationId: id }, { timeoutMs: 12000 });
        } catch (err) {
          if (!isNotFoundRpcError(err)) {
            failedConversations.push({ id, message: err?.message || String(err) });
            continue;
          }
        }
      }

      if (!existsSync(lf.desktopDb)) {
        const resBytes = removeDesktopResiduals(geminiDir, id);
        freedAgyBytes += (lf.bytes - resBytes) + resBytes;
        desktopOk = true;
      } else {
        failedConversations.push({ id, message: 'Conversation database still present after DeleteConversation' });
        continue;
      }
    }

    if (lf.cliDb) {
      const cliFreed = dbFamilyBytes(lf.cliDb);
      try {
        rmSync(lf.cliDb, { force: true });
        rmSync(`${lf.cliDb}-wal`, { force: true });
        rmSync(`${lf.cliDb}-shm`, { force: true });
        freedAgyBytes += cliFreed;
      } catch (err) {
        failedConversations.push({ id, message: err?.message || String(err) });
        continue;
      }
    }

    if (desktopOk || lf.cliDb) {
      deletedConversations.push(id);
      eligibleConvIdsForCascade.add(id);
    }
  }

  // Recompute agy-hub cascade strictly from conversations that succeeded (or were already absent).
  const cascadeLinkedRuns = includeAgyHub && eligibleConvIdsForCascade.size > 0
    ? collectLinkedHubRuns(eligibleConvIdsForCascade, plan.hubState)
    : new Set();
  const targetHubRunIds = new Set([...cascadeLinkedRuns, ...plan.selectedOrphanIds]);

  const liveMarkers = scanActiveAndPendingMarkers(plan.hubState.dataDir, Date.now());
  const deletedHubRuns = [];
  const skippedHubRuns = [];
  let freedHubBytes = 0;
  const candidateSessionIds = new Set();
  const deletedConvIdsForHub = new Set(eligibleConvIdsForCascade);

  for (const runId of targetHubRunIds) {
    if (liveMarkers.activeRunIds.has(runId) || liveMarkers.pendingRunIds.has(runId)) {
      skippedHubRuns.push({ run_id: runId, reason: 'running' });
      continue;
    }
    const rec = plan.hubState.runsById.get(runId);
    if (rec?.session_id) candidateSessionIds.add(rec.session_id);
    if (rec?.previous_session_id) candidateSessionIds.add(rec.previous_session_id);
    if (rec?.conversation_id) deletedConvIdsForHub.add(rec.conversation_id);
    freedHubBytes += deleteHubRunArtifacts(runId, plan.hubState);
    deletedHubRuns.push(runId);
  }

  const deletedRunSet = new Set(deletedHubRuns);
  const { remainingSessionIds, remainingConvIds } = rewriteHubHistoryAndCollectRemaining(
    plan.hubState.historyPath,
    deletedRunSet,
  );
  // Also include sessions from any kept runs that weren't in history.jsonl (if history.jsonl was absent).
  if (!existsSync(plan.hubState.historyPath)) {
    for (const [runId, rec] of plan.hubState.runsById) {
      if (deletedRunSet.has(runId)) continue;
      if (rec.session_id) remainingSessionIds.add(rec.session_id);
      if (rec.parent_session_id) remainingSessionIds.add(rec.parent_session_id);
      if (rec.previous_session_id) remainingSessionIds.add(rec.previous_session_id);
      if (rec.conversation_id) remainingConvIds.add(rec.conversation_id);
    }
  }

  for (const rc of remainingConvIds) deletedConvIdsForHub.delete(rc);
  pruneHubConversationCache(plan.hubState.dataDir, deletedConvIdsForHub);

  const deletedBackendSessions = [];
  let freedBackendBytes = 0;
  if (includeBackendSessions && candidateSessionIds.size > 0) {
    const emptySlugDirs = new Set();
    for (const sid of candidateSessionIds) {
      if (remainingSessionIds.has(sid)) continue;
      const entries = plan.hubState.backendSessions.get(sid);
      if (!entries || !entries.length) continue;
      for (const ent of entries) {
        if (!existsSync(ent.path)) continue;
        const sz = ent.isDir ? dirBytesSync(ent.path) : fileSizeSafe(ent.path);
        try {
          rmSync(ent.path, { recursive: ent.isDir, force: true });
          freedBackendBytes += sz;
          if (ent.parentDir) emptySlugDirs.add(ent.parentDir);
        } catch { /* best-effort */ }
      }
      deletedBackendSessions.push(sid);
    }
    for (const dir of emptySlugDirs) {
      try {
        if (readdirSync(dir).length === 0) rmdirSync(dir);
      } catch { /* ignore non-empty or missing */ }
    }
  }

  let ledgerResult = { purged_cache: 0, purged_vault: 0 };
  if (purgeUsageLedger && eligibleConvIdsForCascade.size > 0) {
    ledgerResult = purgeAgyLensStores(eligibleConvIdsForCascade, cachePath, vaultPath);
  }

  return {
    ok: true,
    deleted_conversations: deletedConversations,
    skipped_conversations: skippedConversations,
    failed_conversations: failedConversations,
    deleted_hub_runs: deletedHubRuns,
    skipped_hub_runs: skippedHubRuns,
    deleted_backend_sessions: deletedBackendSessions,
    freed_agy_bytes: freedAgyBytes,
    freed_hub_bytes: freedHubBytes + freedBackendBytes,
    freed_bytes: freedAgyBytes + freedHubBytes + freedBackendBytes,
    purged_ledger: Boolean(purgeUsageLedger),
    ...ledgerResult,
  };
}
