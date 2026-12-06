// Shared pure formatting, pool/weekly quota math, and loader helpers for Agy Lens.
// Pure ES module: zero DOM or browser global references so it runs in Node.js 24+.

import { createTranslator } from './i18n.js';

export const CHEV = '<svg class="chev" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>';
export const CLOSE_ICON = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
export const CAL_POOLS = ['gemini', 'claude_gpt'];
const POOL_ORDER = ['gemini', 'claude_gpt', 'claude_opus', 'claude_sonnet'];

export function knownQuotaPools(...maps) {
  const extra = new Set();
  let hasOther = false;
  for (const m of maps) {
    if (!m || typeof m !== 'object') continue;
    for (const k of Object.keys(m)) {
      if (!k) continue;
      if (k === 'other') {
        const v = m[k];
        if (Array.isArray(v) ? v.length > 0 : Boolean(v)) hasOther = true;
      } else if (!POOL_ORDER.includes(k)) {
        extra.add(k);
      }
    }
  }
  const out = [...POOL_ORDER];
  for (const k of [...extra].sort()) out.push(k);
  if (hasOther) out.push('other');
  return out;
}

export function formatPoolName(pk, dict) {
  if (dict && typeof dict === 'object' && Object.hasOwn(dict, pk) && dict[pk]) {
    return dict[pk];
  }
  const raw = String(pk || '').replace(/^custom_/, '');
  if (!raw) return '';
  return raw.split('_').filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

let poolNameOverrides = {};

function normalizePoolNameMap(map) {
  const out = {};
  if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
  for (const key of Object.keys(map).sort()) {
    if (!/^[a-z0-9_]+$/.test(key)) continue;
    const raw = map[key];
    if (typeof raw !== 'string') continue;
    const val = raw.trim();
    if (val) out[key] = val;
  }
  return out;
}

export function setPoolNameOverrides(map) {
  const next = normalizePoolNameMap(map);
  if (JSON.stringify(next) === JSON.stringify(poolNameOverrides)) return false;
  poolNameOverrides = next;
  return true;
}

export function getPoolNameOverrides() {
  return { ...poolNameOverrides };
}

export function poolNameDict(t, compact = false) {
  const base = typeof t === 'function' ? t(compact ? 'poolCompact' : 'poolShort') : null;
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(poolNameOverrides)) {
    out[k] = compact ? v.replace(/\s*\/\s*/g, '/') : v;
  }
  return out;
}

export function poolNameOverridesFromQuota(data) {
  if (!data || data.error || !Array.isArray(data.pools)) return null;
  const out = {};
  for (const p of data.pools) {
    if (!p || p.kind === 'tab' || typeof p.category !== 'string' || !/^[a-z0-9_]+$/.test(p.category)) continue;
    if (typeof p.short_label !== 'string') continue;
    const val = p.short_label.trim();
    if (val && !Object.hasOwn(out, p.category)) out[p.category] = val;
  }
  return out;
}
export const TABS = ['overview', 'quota', 'history'];
export const PERIODS = ['today', 'd7', 'd30', 'all'];
export const CYCLE_SCALES = ['cycle', 'day', 'week'];
export const DRILL_SCALES = ['segment', 'day'];
export const CYCLE_PERIODS = ['month', 'm3', 'all'];
export const HISTORY_VIEWS = ['totals', 'sessions', 'list', 'cleanup'];
export const CLEANUP_SORTS = ['recent', 'size'];
export const SESSION_PERIODS = ['all', 'd30', 'd7', 'today'];
export const LIST_SORTS = ['recent', 'tokens', 'calls'];
export const SOURCE_FILTERS = ['all', 'desktop', 'cli'];
export const QUOTA_STALE_MS = 60 * 1000;
export const HISTORY_STALE_MS = 60 * 1000;
export const CONV_VISIBLE = 8;
export const MODEL_VISIBLE = 5;

const DEFAULT_T = createTranslator('en');

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[c]));

export const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
export const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
export const newTok = (x) => num(x && x.input) + num(x && x.output);
export const allTok = (x) => newTok(x) + num(x && x.cache_read);
export const isSubagent = (c) => Boolean(c && (c.is_subagent || String(c.title || '').startsWith('@')));

function resolveLoc(langOrLocale) {
  if (langOrLocale === 'zh-CN' || langOrLocale === 'zh') return 'zh-CN';
  return 'en';
}

export function fmtTok(n) {
  n = num(n);
  if (n >= 1e9) { const v = n / 1e9; return Number.isInteger(v) ? `${v}B` : `${v.toFixed(1)}B`; }
  if (n >= 1e6) { const v = n / 1e6; return Number.isInteger(v) ? `${v}M` : `${v.toFixed(1)}M`; }
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

export const fmtInt = (n, lang = 'en') => num(n).toLocaleString(resolveLoc(lang));
export const fmtTps = (v) => (isNum(v) ? v.toFixed(1) : '—');
export const fmtSec = (v) => (isNum(v) ? `${v.toFixed(2)}s` : '—');

export function fmtPctNum(p) {
  if (!isNum(p) || p <= 0) return '0%';
  if (p < 0.1) return '<0.1%';
  if (p >= 100) return `${Math.round(p)}%`;
  const s = p.toFixed(1);
  return `${s.endsWith('.0') ? s.slice(0, -2) : s}%`;
}

export function fmtDeltaPct(p) {
  if (!isNum(p)) return '';
  const r = Math.round(p * 10) / 10;
  if (r === 0) return '0%';
  const sign = r > 0 ? '+' : '-';
  const abs = Math.abs(r);
  if (abs >= 100) return `${sign}${Math.round(abs)}%`;
  const s = abs.toFixed(1);
  return `${sign}${s.endsWith('.0') ? s.slice(0, -2) : s}%`;
}

export const deltaLevel = (p) => (!isNum(p) ? '' : p <= -10 ? 'crit' : p < 0 ? 'warn' : p > 0 ? 'ok' : '');

export function fmtCycleSpan(startIso, endIso, lang = 'en') {
  const a = startIso ? parseDate(startIso) : null;
  const b = endIso ? parseDate(endIso) : null;
  if (!a && !b) return '—';
  const loc = resolveLoc(lang);
  const opts = lang === 'zh' ? { month: 'numeric', day: 'numeric' } : { month: 'short', day: 'numeric' };
  const fb = b ? b.toLocaleDateString(loc, opts) : '?';
  if (!a) return lang === 'zh' ? `至 ${fb}` : `→ ${fb}`;
  const fa = a.toLocaleDateString(loc, opts);
  return `${fa} – ${fb}`;
}

export function fmtCycleDuration(ms, lang = 'en') {
  if (!isNum(ms) || ms <= 0) return '';
  const hours = ms / 3600000;
  if (hours < 48) {
    const h = Math.max(1, Math.round(hours));
    return lang === 'zh' ? `${h}小时` : `${h}h`;
  }
  const days = hours / 24;
  const rounded = Math.round(days);
  const val = Math.abs(days - rounded) <= 0.05 ? String(rounded) : days.toFixed(1).replace(/\.0$/, '');
  return lang === 'zh' ? `${val}天` : `${val}d`;
}

export function fmtUsd(v) {
  if (!isNum(v)) return '';
  if (v > 0 && v < 0.01) return '<$0.01';
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtCost(v, { estimated = false, partial = false } = {}) {
  if (!isNum(v)) return '';
  const prefix = partial ? '≥' : (estimated ? '≈' : '');
  return `${prefix}${fmtUsd(v)}`;
}

export function pricingSourceName(src, t = DEFAULT_T) {
  if (src === 'litellm') return 'LiteLLM';
  if (src === 'openrouter') return 'OpenRouter';
  return t('pricingBuiltin');
}

export function pricingTip(src, fetchedAt, { partial = false } = {}, t = DEFAULT_T, lang = t.lang || 'en') {
  const parts = [t('pricingSrc', pricingSourceName(src, t))];
  if (fetchedAt) parts.push(fmtTime(fetchedAt, true, lang));
  parts.push(t('pricingEstNote'));
  if (partial) parts.push(t('pricingPartialNote'));
  return parts.join(' · ');
}

export const budgetLevel = (ratio) => (ratio >= 0.95 ? 'crit' : ratio >= 0.8 ? 'warn' : '');

export function parseDate(iso) {
  const d = new Date(iso);
  return iso && !Number.isNaN(d.getTime()) ? d : null;
}

export const tsOf = (iso) => {
  const d = parseDate(iso);
  return d ? d.getTime() : -Infinity;
};

export function fmtTime(iso, withDate = false, lang = 'en') {
  const d = parseDate(iso);
  if (!d) return '—';
  const opts = { hour: '2-digit', minute: '2-digit' };
  if (withDate) Object.assign(opts, { month: 'short', day: 'numeric' });
  return d.toLocaleString(resolveLoc(lang), opts);
}

export function fmtAgo(iso, lang = 'en', nowMs = Date.now()) {
  const d = parseDate(iso);
  if (!d) return '—';
  const loc = resolveLoc(lang);
  const sec = Math.round((d.getTime() - nowMs) / 1000);
  const rtf = new Intl.RelativeTimeFormat(loc, { numeric: 'auto' });
  const a = Math.abs(sec);
  if (a < 60) return rtf.format(Math.round(sec), 'second');
  if (a < 3600) return rtf.format(Math.round(sec / 60), 'minute');
  if (a < 86400) return rtf.format(Math.round(sec / 3600), 'hour');
  if (a < 86400 * 30) return rtf.format(Math.round(sec / 86400), 'day');
  return d.toLocaleDateString(loc, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function fmtDuration(ms, tOrUnits = DEFAULT_T, lang) {
  if (!isNum(ms)) return '—';
  const isFn = typeof tOrUnits === 'function';
  const u = isFn ? tOrUnits('dur') : (tOrUnits || DEFAULT_T('dur'));
  const resolvedLang = lang || (isFn && tOrUnits.lang) || 'en';
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const sp = resolvedLang === 'zh' ? '' : ' ';
  if (d) return `${d}${u.d}${sp}${h}${u.h}`;
  if (h) return `${h}${u.h}${sp}${m}${u.m}`;
  if (m) return `${m}${u.m}${sp}${sec}${u.s}`;
  return `${sec}${u.s}`;
}

export const errorBox = (title, msg) => `<div class="error" role="alert"><b>${esc(title)}</b>${msg ? esc(msg) : ''}</div>`;

export const parseDay = (s) => {
  const [y, m, d] = String(s).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
};

export const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function periodCutoff(p, now = new Date()) {
  if (p === 'all') return -Infinity;
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (p === 'today') return base.getTime();
  if (p === 'd7') { base.setDate(base.getDate() - 6); return base.getTime(); }
  if (p === 'd30') { base.setDate(base.getDate() - 29); return base.getTime(); }
  return -Infinity;
}

export function makeHeatScale(values) {
  const nz = values.filter((v) => v > 0).sort((a, b) => a - b);
  if (!nz.length) return () => 0;
  const q = (p) => nz[Math.min(nz.length - 1, Math.floor(p * nz.length))];
  const cuts = [q(0.25), q(0.5), q(0.75)];
  return (v) => (v <= 0 ? 0 : v <= cuts[0] ? 1 : v <= cuts[1] ? 2 : v <= cuts[2] ? 3 : 4);
}

// The CLI's cell allocation: at least one cell per non-empty segment, scaled down on overflow.
export function gridCells(segments, limit, total) {
  let counts = segments.map((n) => (!n || !limit ? 0 : Math.max(1, Math.floor(n / limit * total))));
  const used = counts.reduce((a, b) => a + b, 0);
  if (used > total) counts = counts.map((c) => Math.floor(c * total / used));
  return [...counts, total - counts.reduce((a, b) => a + b, 0)];
}

export function clampPct(v) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n * 10) / 10 : null;
}

export function inferPool(id) {
  const s = String(id || '').toLowerCase();
  if (s.includes('claude') || s.includes('anthropic') || s.includes('gpt') || s.includes('openai') || /(?:^|[^a-z0-9])(?:opus|sonnet|haiku)(?:$|[^a-z0-9])/.test(s)) return 'claude_gpt';
  if (s.includes('gemini') || s.includes('orchestrator')) return 'gemini';
  return 'other';
}

export const fraction = (v) => (isNum(v) ? Math.min(1, Math.max(0, v)) : null);
export const levelOf = (f) => (f == null ? 'unknown' : f < 0.05 ? 'crit' : f < 0.2 ? 'warn' : '');
export const pctText = (f) => {
  if (f == null) return '—';
  const p = f * 100;
  if (p <= 1e-4) return '0%';
  if (p >= 100 - 1e-4 && p <= 100 + 1e-4) return '100%';
  if (p < 0.1) return '<0.1%';
  if (p < 10) {
    const s = p.toFixed(1);
    return `${s.endsWith('.0') ? s.slice(0, -2) : s}%`;
  }
  if (p > 99 && p < 100) {
    const s = Math.min(99.9, Math.round(p * 10) / 10).toFixed(1);
    return `${s.endsWith('.0') ? s.slice(0, -2) : s}%`;
  }
  return `${Math.round(p)}%`;
};
export const isUnlimited = (l) => l.kind === 'none' || ((!l.kind || l.kind === 'unknown') && !l.reset_time && l.f != null && l.f >= 1);

export function resetText(iso, t = DEFAULT_T, lang = t.lang || 'en', nowMs = Date.now()) {
  const d = parseDate(iso);
  if (!d) return t('noReset');
  const left = d.getTime() - nowMs;
  return left <= 0 ? t('resetPassed') : t('resetIn', fmtDuration(left, t, lang));
}

export function liveWeeklyEntry(quotaData, pool) {
  const w = quotaData && !quotaData.error && quotaData.weekly;
  const e = w && w[pool];
  if (!e || !isNum(e.remaining_fraction)) return null;
  const f = Math.min(1, Math.max(0, e.remaining_fraction));
  const left = Math.round(f * 1000) / 10;
  return { left, used: Math.round((100 - left) * 10) / 10, reset_time: e.reset_time || null, live: true };
}

export const effectiveWeekly = (quotaData, pool) => liveWeeklyEntry(quotaData, pool);
export const hasAnyWeekly = (quotaData) => {
  const w = quotaData && !quotaData.error && quotaData.weekly;
  if (!w || typeof w !== 'object') return false;
  return knownQuotaPools(w).some((k) => liveWeeklyEntry(quotaData, k) != null);
};
export const hasAnyWeeklyValue = (weeklyValueUsd) => (
  Boolean(weeklyValueUsd && typeof weeklyValueUsd === 'object')
  && knownQuotaPools(weeklyValueUsd).some((k) => num(weeklyValueUsd[k]) > 0)
);

/** Size an USD spend against a pool's implied 100% weekly quota value (unclamped). */
export function costWeeklyPct(costUsd, pool, weeklyValueUsd) {
  const val = num(weeklyValueUsd && weeklyValueUsd[pool]);
  if (!isNum(costUsd) || costUsd <= 0 || val <= 0) return null;
  return (costUsd / val) * 100;
}

/** Effective quota weight multiplier for one model inside a calibrated pool (1 when uncalibrated). */
export function modelQuotaMultiplier(modelId, pool, quotaCalibration) {
  const cal = quotaCalibration && pool && quotaCalibration[pool];
  if (!cal || !cal.calibrated) return 1;
  const mw = modelId && cal.models && cal.models[modelId];
  if (mw && isNum(mw.multiplier) && mw.multiplier >= 0) return mw.multiplier;
  return 1;
}

/** Exact (or multiplier-scaled) quota-equivalent spend for one period model row. */
export function calibratedModelPeriodCost(m, period, quotaCalibration) {
  if (!m || !isNum(m.est_cost_usd)) return null;
  const pool = m.pool || inferPool(m.model || m.display_name);
  const cal = quotaCalibration && pool && quotaCalibration[pool];
  if (cal && cal.calibrated) {
    const exact = period && m.model && cal.model_period_cost && cal.model_period_cost[m.model];
    if (exact && isNum(exact[period])) return exact[period];
    return m.est_cost_usd * modelQuotaMultiplier(m.model, pool, quotaCalibration);
  }
  return m.est_cost_usd;
}

/** Resolve quota-equivalent pool cost map for a conversation or subtree. */
export function convQuotaCostByPool(c, quotaCalibration = null) {
  if (!c || typeof c !== 'object') return null;
  if (c.quota_cost_by_pool && typeof c.quota_cost_by_pool === 'object') return c.quota_cost_by_pool;
  if (c.total && !num(c.total.subagents) && c.total.quota_cost_by_pool && typeof c.total.quota_cost_by_pool === 'object') {
    return c.total.quota_cost_by_pool;
  }
  const base = c.cost_by_pool && typeof c.cost_by_pool === 'object' ? c.cost_by_pool : null;
  const hasCal = Boolean(
    quotaCalibration && typeof quotaCalibration === 'object'
    && Object.values(quotaCalibration).some((q) => q && q.calibrated),
  );
  if (hasCal && Array.isArray(c.by_model) && c.by_model.length) {
    const out = { ...(base || {}) };
    const sums = new Map();
    for (const m of c.by_model) {
      if (!m) continue;
      const costVal = isNum(m.est_cost_usd) ? m.est_cost_usd : (isNum(m.cost_usd) ? m.cost_usd : null);
      if (!isNum(costVal)) continue;
      const pk = m.pool || inferPool(m.model || m.display_name);
      const cal = quotaCalibration[pk];
      if (!cal || !cal.calibrated) continue;
      sums.set(pk, (sums.get(pk) || 0) + costVal * modelQuotaMultiplier(m.model, pk, quotaCalibration));
    }
    for (const [pk, val] of sums) out[pk] = val;
    return out;
  }
  return base;
}

/** Estimate a model's total spend as % of one weekly quota of its pool. */
export function modelWeeklyLabel(m, { compact = true, weeklyValueUsd = null, quotaCalibration = null, t = DEFAULT_T } = {}) {
  if (m && isNum(m.quota_pct) && m.quota_pct > 0) {
    return t('ofPoolQuota', fmtPctNum(m.quota_pct));
  }
  const pool = (m && m.pool) || inferPool((m && m.ids && m.ids[0]) || (m && m.model) || (m && m.name));
  const qCost = m && isNum(m.quota_cost_usd)
    ? m.quota_cost_usd
    : (m && isNum(m.est_cost_usd)
      ? m.est_cost_usd * modelQuotaMultiplier((m.ids && m.ids[0]) || m.model, pool, quotaCalibration)
      : null);
  const pct = costWeeklyPct(qCost, pool, weeklyValueUsd);
  if (pct != null) return t('ofPoolQuota', fmtPctNum(pct));
  return compact ? '' : t('weeklyPending');
}

/** Label for one pool row inside conversation/session detail: time-locked quota % or spend ÷ pool weekly value. */
export function poolRowLabel(c, pk, { weeklyValueUsd = null, quotaCalibration = null, t = DEFAULT_T } = {}) {
  if (c && c.quota_pct_by_pool && isNum(c.quota_pct_by_pool[pk]) && c.quota_pct_by_pool[pk] > 0) {
    return t('ofPoolQuota', fmtPctNum(c.quota_pct_by_pool[pk]));
  }
  const qPools = convQuotaCostByPool(c, quotaCalibration);
  const pct = costWeeklyPct(qPools && qPools[pk], pk, weeklyValueUsd);
  return pct != null ? t('ofPoolQuota', fmtPctNum(pct)) : '';
}

/**
 * A conversation seen with all its subagents: own fields replaced by the
 * subtree totals from the backend (`total`). Conversations without subagents
 * are returned as-is.
 */
export function withSubtree(c) {
  if (!c || !c.total || !num(c.total.subagents)) return c;
  const tot = c.total;
  let pool = c.pool || 'other';
  if (tot.cost_by_pool && typeof tot.cost_by_pool === 'object') {
    let bestPool = null;
    let bestCost = 0;
    for (const pk of Object.keys(tot.cost_by_pool)) {
      const v = num(tot.cost_by_pool[pk]);
      if (v > bestCost || (v > 0 && v === bestCost && pk === pool)) {
        bestCost = v;
        bestPool = pk;
      }
    }
    if (bestPool) pool = bestPool;
  }
  return {
    ...c,
    pool,
    input: tot.input,
    output: tot.output,
    cache_read: tot.cache_read,
    thinking: tot.thinking,
    calls: tot.calls,
    d7_tokens: tot.d7_tokens,
    d7_by_pool: tot.d7_by_pool,
    cost_by_pool: tot.cost_by_pool,
    quota_cost_by_pool: tot.quota_cost_by_pool || null,
    ...(tot.quota_pct_by_pool ? { quota_pct_by_pool: tot.quota_pct_by_pool } : {}),
    est_cost_usd: tot.est_cost_usd,
    cost_estimated: tot.cost_estimated,
    cost_partial: tot.cost_partial,
    last_at: tot.last_at || c.last_at,
    self: c,
  };
}

/** Per-pool weekly quota share breakdown, sorted by highest % quota impact first. */
export function convWeeklyBreakdown(c, weeklyValueUsd, quotaCalibration = null) {
  if (!c || typeof c !== 'object') return [];
  const pctMap = (c.quota_pct_by_pool && typeof c.quota_pct_by_pool === 'object') ? c.quota_pct_by_pool : null;
  const qPools = convQuotaCostByPool(c, quotaCalibration) || {};
  const rawPools = (c.cost_by_pool && typeof c.cost_by_pool === 'object') ? c.cost_by_pool : qPools;
  const primary = c.pool || '';
  const allPools = new Set([
    ...(pctMap ? Object.keys(pctMap) : []),
    ...Object.keys(qPools),
  ]);
  const items = [];
  for (const pk of allPools) {
    const locked = pctMap && isNum(pctMap[pk]) && pctMap[pk] > 0 ? pctMap[pk] : null;
    const pct = locked != null ? locked : costWeeklyPct(qPools[pk], pk, weeklyValueUsd);
    if (pct != null && pct > 0) {
      items.push({ pool: pk, cost: num(rawPools[pk]), pct });
    }
  }
  items.sort((a, b) => (
    (b.pct - a.pct)
    || (b.cost - a.cost)
    || ((b.pool === primary ? 1 : 0) - (a.pool === primary ? 1 : 0))
    || a.pool.localeCompare(b.pool)
  ));
  return items;
}

/** Active cost_by_pool keys ordered by highest weekly quota impact first, then USD cost. */
export function sortActivePools(c, weeklyValueUsd, quotaCalibration = null) {
  const rawPools = (c && c.cost_by_pool) || {};
  const pctMap = (c && c.quota_pct_by_pool && typeof c.quota_pct_by_pool === 'object') ? c.quota_pct_by_pool : null;
  const qPools = convQuotaCostByPool(c, quotaCalibration) || rawPools;
  const primary = (c && c.pool) || '';
  return Object.keys(rawPools)
    .filter((k) => num(rawPools[k]) > 0)
    .sort((a, b) => {
      const pa = pctMap && isNum(pctMap[a]) && pctMap[a] > 0 ? pctMap[a] : costWeeklyPct(qPools[a], a, weeklyValueUsd);
      const pb = pctMap && isNum(pctMap[b]) && pctMap[b] > 0 ? pctMap[b] : costWeeklyPct(qPools[b], b, weeklyValueUsd);
      const wa = pa != null ? pa : -1;
      const wb = pb != null ? pb : -1;
      return (wb - wa)
        || (num(rawPools[b]) - num(rawPools[a]))
        || ((b === primary ? 1 : 0) - (a === primary ? 1 : 0))
        || a.localeCompare(b);
    });
}

/**
 * Estimate a conversation's (or subtree's) size relative to one official
 * weekly quota: uses time-locked per-cycle `quota_pct_by_pool` when available,
 * falling back to `quota_pool_cost / pool_weekly_value_usd` for legacy fixtures.
 */
export function convWeeklyLabel(c, { compact = true, weeklyValueUsd = null, quotaCalibration = null, t = DEFAULT_T } = {}) {
  if (!c) return compact ? '' : t('weeklyPending');
  const items = convWeeklyBreakdown(c, weeklyValueUsd, quotaCalibration);
  if (items.length === 1) {
    return t('ofPoolQuota', fmtPctNum(items[0].pct));
  }
  if (items.length >= 2) {
    const pc = poolNameDict(t, true);
    const hasDict = Object.keys(pc).length > 0;
    if (!compact && hasDict) {
      return items.map((x) => `${formatPoolName(x.pool, pc)} ${fmtPctNum(x.pct)}`).join(' · ');
    }
    const top = items[0];
    if (hasDict) {
      const named = t('ofNamedPoolQuota', formatPoolName(top.pool, pc), fmtPctNum(top.pct));
      if (named && named !== 'ofNamedPoolQuota') return named;
    }
    return t('ofPoolQuota', fmtPctNum(top.pct));
  }
  const primary = (c && c.pool) || inferPool((c && c.model) || (c && c.display_name));
  const rawUsd = c.est_cost_usd;
  const qUsd = isNum(rawUsd)
    ? rawUsd * modelQuotaMultiplier(c.model, primary, quotaCalibration)
    : rawUsd;
  const direct = primary && primary !== 'other' ? costWeeklyPct(qUsd, primary, weeklyValueUsd) : null;
  if (direct != null) return t('ofPoolQuota', fmtPctNum(direct));
  return compact ? '' : t('weeklyPending');
}

/** Slice by_model rows to a given period (`today` | `d7` | `d30` | `all`), dropping unused models. */
export function sliceModelsForPeriod(list, period = 'all') {
  const out = [];
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || typeof m !== 'object') continue;
    const p = m.periods && typeof m.periods === 'object' && m.periods[period] && typeof m.periods[period] === 'object'
      ? m.periods[period]
      : null;
    if (!p) {
      out.push(m);
      continue;
    }
    const input = num(p.input);
    const output = num(p.output);
    const cacheRead = num(p.cache_read);
    const calls = num(p.calls);
    if (calls <= 0 && input + output + cacheRead <= 0) continue;
    const hasCost = Object.prototype.hasOwnProperty.call(p, 'est_cost_usd');
    const estCost = hasCost ? p.est_cost_usd : (period === 'all' ? m.est_cost_usd : null);
    const estFlag = Object.prototype.hasOwnProperty.call(p, 'cost_estimated') ? Boolean(p.cost_estimated) : Boolean(m.cost_estimated);
    const partFlag = Object.prototype.hasOwnProperty.call(p, 'cost_partial') ? Boolean(p.cost_partial) : Boolean(m.cost_partial);
    const hasQuotaPct = Object.prototype.hasOwnProperty.call(p, 'quota_pct');
    out.push({
      ...m,
      input,
      output,
      cache_read: cacheRead,
      thinking: Object.prototype.hasOwnProperty.call(p, 'thinking') ? num(p.thinking) : num(m.thinking),
      calls,
      est_cost_usd: estCost,
      ...(hasQuotaPct ? { quota_pct: p.quota_pct } : {}),
      cost_estimated: estFlag,
      cost_partial: partFlag,
    });
  }
  return out;
}

/** Aggregate estimated USD cost per quota pool for the given period from sliced models. */
export function periodCostByPool(byModel, period = 'all', quotaCalibration = null) {
  const cost_by_pool = {};
  const sliced = sliceModelsForPeriod(byModel, period);
  for (const m of sliced) {
    const pk = m.pool || inferPool(m.model || m.display_name);
    if (isNum(m.est_cost_usd) && m.est_cost_usd > 0) {
      cost_by_pool[pk] = num(cost_by_pool[pk]) + m.est_cost_usd;
    }
  }
  if (!quotaCalibration) return { cost_by_pool };
  const quota_cost_by_pool = {};
  for (const [pk, rawCost] of Object.entries(cost_by_pool)) {
    const cal = quotaCalibration[pk];
    if (cal && cal.calibrated && cal.period_cost_usd && isNum(cal.period_cost_usd[period])) {
      quota_cost_by_pool[pk] = cal.period_cost_usd[period];
    } else if (cal && cal.calibrated) {
      let sum = 0;
      for (const m of sliced) {
        const mpk = m.pool || inferPool(m.model || m.display_name);
        if (mpk === pk && isNum(m.est_cost_usd)) sum += calibratedModelPeriodCost(m, period, quotaCalibration);
      }
      quota_cost_by_pool[pk] = sum;
    } else {
      quota_cost_by_pool[pk] = rawCost;
    }
  }
  return { cost_by_pool, quota_cost_by_pool };
}

/** Per-pool estimated weekly quota usage (%) for the given period, sorted by highest impact. */
export function periodWeeklySummary(byModel, period, weeklyValueUsd, quotaCalibration = null) {
  const agg = periodCostByPool(byModel, period, quotaCalibration);
  const qMap = agg.quota_cost_by_pool || agg.cost_by_pool;
  const rawMap = agg.cost_by_pool;
  const items = [];
  for (const [pk, qCost] of Object.entries(qMap)) {
    const pct = costWeeklyPct(qCost, pk, weeklyValueUsd);
    if (pct != null && pct > 0) {
      items.push({ pool: pk, cost: num(rawMap[pk]), pct });
    }
  }
  items.sort((a, b) => (b.pct - a.pct) || (b.cost - a.cost) || a.pool.localeCompare(b.pool));
  return items;
}

/** Per-pool official-cycle quota consumption (%) for a time period (`today` | `d7` | `d30` | `all`), sorted by highest impact. */
export function periodQuotaSummary(periodQuota, period, byModel, weeklyValueUsd, quotaCalibration = null) {
  const agg = periodCostByPool(byModel, period, quotaCalibration);
  const rawMap = agg.cost_by_pool;
  if (periodQuota && typeof periodQuota === 'object' && periodQuota[period] && typeof periodQuota[period] === 'object') {
    const items = [];
    for (const [pk, info] of Object.entries(periodQuota[period])) {
      if (!info || !isNum(info.pct) || info.pct <= 0) continue;
      items.push({
        pool: pk,
        pct: info.pct,
        observed_pct: isNum(info.observed_pct) ? info.observed_pct : info.pct,
        tail_est_pct: isNum(info.tail_est_pct) ? info.tail_est_pct : 0,
        hist_est_pct: isNum(info.hist_est_pct) ? info.hist_est_pct : 0,
        hist_est_cost_usd: isNum(info.hist_est_cost_usd) ? info.hist_est_cost_usd : 0,
        untracked_cost_usd: isNum(info.untracked_cost_usd) ? info.untracked_cost_usd : 0,
        exact: Boolean(info.exact),
        cycles: isNum(info.cycles) ? info.cycles : 0,
        cost: num(rawMap[pk]),
      });
    }
    items.sort((a, b) => (b.pct - a.pct) || (b.cost - a.cost) || a.pool.localeCompare(b.pool));
    return items;
  }
  return periodWeeklySummary(byModel, period, weeklyValueUsd, quotaCalibration).map((x) => ({
    ...x,
    observed_pct: x.pct,
    tail_est_pct: 0,
    hist_est_pct: 0,
    hist_est_cost_usd: 0,
    untracked_cost_usd: 0,
    exact: false,
    cycles: 0,
  }));
}

/** Merge duplicate display names so raw model variants never clutter inline rows. */
export function mergeModels(list, { period = null, quotaCalibration = null } = {}) {
  const map = new Map();
  for (const m of Array.isArray(list) ? list : []) {
    if (!m) continue;
    const name = String(m.display_name || m.model || '?').trim();
    let g = map.get(name);
    if (!g) {
      g = {
        name,
        ids: [],
        pool: m.pool || inferPool(m.model || name),
        input: 0,
        output: 0,
        cache_read: 0,
        thinking: 0,
        calls: 0,
        d7_tokens: null,
        est_cost_usd: null,
        quota_cost_usd: null,
        quota_pct: null,
        cost_estimated: false,
        cost_partial: false,
      };
      map.set(name, g);
    }
    if (m.model && !g.ids.includes(m.model)) g.ids.push(m.model);
    g.input += num(m.input);
    g.output += num(m.output);
    g.cache_read += num(m.cache_read);
    g.thinking += num(m.thinking);
    g.calls += num(m.calls);
    if (isNum(m.d7_tokens)) g.d7_tokens = (g.d7_tokens || 0) + m.d7_tokens;
    if (isNum(m.quota_pct)) g.quota_pct = (g.quota_pct || 0) + m.quota_pct;
    if (isNum(m.est_cost_usd)) {
      g.est_cost_usd = (g.est_cost_usd || 0) + m.est_cost_usd;
      const qVal = quotaCalibration ? calibratedModelPeriodCost(m, period, quotaCalibration) : m.est_cost_usd;
      g.quota_cost_usd = (g.quota_cost_usd || 0) + (isNum(qVal) ? qVal : m.est_cost_usd);
    } else if (num(m.calls) > 0) {
      g.cost_partial = true;
    }
    if (m.cost_estimated) g.cost_estimated = true;
    if (m.cost_partial) g.cost_partial = true;
  }
  return [...map.values()].sort((a, b) => allTok(b) - allTok(a) || newTok(b) - newTok(a));
}

async function fetchJsonWithTimeout(url, init, fetchFn, { timeoutMs = 15000, signal: extSignal = null } = {}) {
  const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  let onExtAbort = null;
  let timedOut = false;
  let extAborted = false;
  const makeAbortErr = () => {
    if (extSignal?.reason instanceof Error) return extSignal.reason;
    const err = new Error('Request aborted');
    err.name = 'AbortError';
    return err;
  };
  let extAbortPromise = null;
  if (extSignal) {
    if (extSignal.aborted) {
      extAborted = true;
      if (ac) try { ac.abort(extSignal.reason); } catch { /* ignore */ }
      extAbortPromise = Promise.reject(makeAbortErr());
    } else {
      extAbortPromise = new Promise((_, reject) => {
        onExtAbort = () => {
          extAborted = true;
          if (ac) try { ac.abort(extSignal.reason); } catch { /* ignore */ }
          reject(makeAbortErr());
        };
        extSignal.addEventListener('abort', onExtAbort, { once: true });
      });
    }
    extAbortPromise.catch(() => {});
  }
  const timeoutPromise = ms > 0
    ? new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        if (ac) try { ac.abort(); } catch { /* ignore */ }
        reject(new Error('Request timeout'));
      }, ms);
    })
    : null;
  if (timeoutPromise) timeoutPromise.catch(() => {});
  const racers = [timeoutPromise, extAbortPromise].filter(Boolean);
  try {
    if (extSignal?.aborted) throw makeAbortErr();
    const reqInit = ac ? { ...(init || {}), signal: ac.signal } : init;
    const fetchPromise = Promise.resolve(reqInit ? fetchFn(url, reqInit) : fetchFn(url));
    fetchPromise.catch(() => {});
    let res;
    try {
      res = racers.length
        ? await Promise.race([fetchPromise, ...racers])
        : await fetchPromise;
    } catch (err) {
      if (timedOut) throw new Error('Request timeout');
      if (extAborted || extSignal?.aborted) throw makeAbortErr();
      throw err;
    }
    let payload = null;
    try {
      const jsonPromise = Promise.resolve(res.json());
      jsonPromise.catch(() => {});
      payload = await (racers.length ? Promise.race([jsonPromise, ...racers]) : jsonPromise);
    } catch {
      if (timedOut) throw new Error('Request timeout');
      if (extAborted || extSignal?.aborted) throw makeAbortErr();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      throw new Error('Invalid JSON response');
    }
    if (!res.ok) {
      throw new Error((payload && (payload.message || payload.error)) || `HTTP ${res.status}`);
    }
    return payload;
  } finally {
    if (timer) clearTimeout(timer);
    if (extSignal && onExtAbort) extSignal.removeEventListener('abort', onExtAbort);
  }
}

export async function getJson(path, query, fetchFn, opts = {}) {
  if (typeof fetchFn !== 'function') throw new Error('fetch function required');
  const qs = new URLSearchParams(query || {}).toString();
  const url = qs ? `${path}?${qs}` : path;
  return fetchJsonWithTimeout(url, null, fetchFn, { timeoutMs: 15000, ...opts });
}

export async function postJson(path, body, fetchFn, opts = {}) {
  if (typeof fetchFn !== 'function') throw new Error('fetch function required');
  return fetchJsonWithTimeout(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  }, fetchFn, { timeoutMs: 30000, ...opts });
}

export function makeLoader(path, staleMs, { getJson: getJsonFn, paint, keyOf, onMeta, onSilent, onBusyChange }) {
  const safePaint = () => {
    try {
      paint();
    } catch (err) {
      console.error('[agy-lens] render error:', err);
    }
  };
  const st = { data: null, lastKey: '', loading: false, manual: false, error: null, loadedAt: 0 };
  let pendingForce = null;
  st.load = async ({ refresh = false, silent = false } = {}) => {
    if (st.loading) {
      if (refresh) {
        if (!pendingForce) pendingForce = { silent: Boolean(silent) };
        else if (!silent) pendingForce.silent = false;
      }
      return;
    }
    const bg = silent && Boolean(st.data);
    st.loading = true;
    st.manual = !bg;
    if (!bg) st.error = null;
    if (onBusyChange) onBusyChange();
    if (!bg) safePaint();
    try {
      const data = await getJsonFn(path, refresh ? { refresh: 'true' } : null);
      if (!data || typeof data !== 'object') throw new Error('invalid response');
      st.loadedAt = Date.now();
      if (bg && data.error && st.data && !st.data.error) return;
      const nextKey = keyOf(data);
      const changed = nextKey !== st.lastKey || Boolean(st.error);
      st.data = data;
      st.lastKey = nextKey;
      st.error = null;
      if (bg) {
        if (changed) onSilent(data);
        else onMeta(data);
      }
    } catch (err) {
      if (!bg) st.error = (err && err.message) || String(err);
    } finally {
      st.loading = false;
      st.manual = false;
      if (onBusyChange) onBusyChange();
      if (!bg) safePaint();
      if (pendingForce) {
        const next = pendingForce;
        pendingForce = null;
        void st.load({ refresh: true, silent: next.silent });
      }
    }
  };
  st.open = () => {
    if (!st.data) {
      if (!st.loading) st.load({ refresh: false, silent: false });
      else safePaint();
    } else {
      safePaint();
      if (!st.loading && Date.now() - st.loadedAt > staleMs) st.load({ refresh: false, silent: true });
    }
  };
  return st;
}
