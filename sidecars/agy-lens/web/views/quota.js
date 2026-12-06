// Quota tab renderer, countdown ticker, and loader controller for Agy Lens.

import {
  CHEV,
  CLOSE_ICON,
  CYCLE_PERIODS,
  CYCLE_SCALES,
  DRILL_SCALES,
  deltaLevel,
  errorBox,
  esc,
  fmtCost,
  fmtCycleDuration,
  fmtCycleSpan,
  fmtDeltaPct,
  fmtInt,
  fmtPctNum,
  fmtTime,
  fmtUsd,
  formatPoolName,
  fraction,
  isNum,
  isUnlimited,
  knownQuotaPools,
  levelOf,
  makeLoader,
  num,
  parseDate,
  parseDay,
  pctText,
  poolNameDict,
  QUOTA_STALE_MS,
  resetText,
  tsOf,
} from '../format.js';

export const RESET_RETRY_MS = 3000;

export function quotaKey(d) {
  if (!d || typeof d !== 'object') return '';
  const { fetched_at: _f, ...rest } = d;
  return JSON.stringify(rest);
}

export function quotaMetaHtml(data, { t, lang }) {
  if (!data || data.error) return '';
  return [data.tier || data.plan, t('autoTag'), data.fetched_at ? fmtTime(data.fetched_at, false, lang) : '']
    .filter(Boolean).map(esc).join(' · ');
}

// Dedupe by display name (case-insensitive), keeping the first id seen.
export function dedupeModels(list) {
  const seen = new Set();
  const out = [];
  for (const m of Array.isArray(list) ? list : []) {
    if (!m) continue;
    const name = String(m.display_name || m.id || '').trim();
    const k = name.toLowerCase();
    if (!name || seen.has(k)) continue;
    seen.add(k);
    out.push({ id: m.id || '', name, levels: Array.isArray(m.levels) ? m.levels : [] });
  }
  return out;
}

export function poolLimits(p, lang = 'en') {
  if (!p || typeof p !== 'object') return [];
  const raw = Array.isArray(p.limits) && p.limits.length
    ? p.limits
    : [{ remaining_fraction: p.remaining_fraction, reset_time: p.reset_time, floating_reset: p.floating_reset }];
  return raw
    .filter((l) => l && typeof l === 'object')
    .map((l) => ({
      kind: l.kind || '',
      inferred: !!l.inferred,
      f: fraction(l.remaining_fraction),
      reset_time: l.reset_time || null,
      floating_reset: !!l.floating_reset,
      label: (lang === 'zh' ? l.label_zh : l.label) || l.label || '',
    }));
}

export function limitLabel(l, single, t) {
  const kinds = t('limitKinds');
  let name;
  if (l.kind && kinds[l.kind] && l.kind !== 'unknown') name = kinds[l.kind];
  else if (l.label) name = l.label;
  else name = single ? t('limit') : kinds.unknown;
  return l.inferred && l.kind !== 'none' ? `≈${name}` : name;
}

// Luminous Google-tonal semantic stops aligned with Overview's dot grid palette.
// 68%–100% stays cohesive in emerald green so healthy bars never clash on screen.
const QUOTA_COLOR_STOPS = [
  [0.0, [242, 95, 92]],
  [0.2, [245, 132, 52]],
  [0.42, [249, 171, 0]],
  [0.68, [70, 198, 126]],
  [1.0, [56, 194, 124]],
];

const toHexByte = (n) => Math.round(n).toString(16).padStart(2, '0');

/** Map remaining quota fraction [0..1] to a luminous coral-red -> amber -> emerald-green hex color. */
export function quotaColor(f) {
  if (!isNum(f)) return '#38c27c';
  const x = Math.min(1, Math.max(0, f));
  for (let i = 1; i < QUOTA_COLOR_STOPS.length; i += 1) {
    const [x0, c0] = QUOTA_COLOR_STOPS[i - 1];
    const [x1, c1] = QUOTA_COLOR_STOPS[i];
    if (x <= x1) {
      const t = x1 > x0 ? (x - x0) / (x1 - x0) : 0;
      const r = c0[0] + t * (c1[0] - c0[0]);
      const g = c0[1] + t * (c1[1] - c0[1]);
      const b = c0[2] + t * (c1[2] - c0[2]);
      return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
    }
  }
  const last = QUOTA_COLOR_STOPS[QUOTA_COLOR_STOPS.length - 1][1];
  return `#${toHexByte(last[0])}${toHexByte(last[1])}${toHexByte(last[2])}`;
}

export function meterHtml(f, name) {
  const on = f == null ? 0 : (f > 0 ? Math.max(1, Math.round(f * 20)) : 0);
  const color = quotaColor(f);
  let dots = '';
  for (let i = 0; i < 20; i += 1) {
    dots += i < on ? '<i class="on"></i>' : '<i></i>';
  }
  return `<div class="meter" style="--mc:${color}" role="progressbar" aria-label="${esc(name)}" aria-valuemin="0" aria-valuemax="100"${f != null ? ` aria-valuenow="${Math.round(f * 100)}"` : ''}>${dots}</div>`;
}

export function poolWeeklyValuationHtml(category, l, historyData, t, lang) {
  if (!l || l.kind !== 'weekly' || !historyData || historyData.error) return '';
  const cyclesMap = historyData.weekly_cycles && typeof historyData.weekly_cycles === 'object' ? historyData.weekly_cycles : {};
  const weeklyValueUsd = historyData.weekly_value_usd && typeof historyData.weekly_value_usd === 'object' ? historyData.weekly_value_usd : {};
  const list = Array.isArray(cyclesMap[category]) ? cyclesMap[category] : [];
  const lResetMs = l.reset_time ? tsOf(l.reset_time) : -Infinity;
  const curCy = list.find((cy) => {
    if (!cy) return false;
    const cyResetMs = cy.reset_time ? tsOf(cy.reset_time) : -Infinity;
    if (Number.isFinite(lResetMs) && Number.isFinite(cyResetMs)) {
      return Math.abs(cyResetMs - lResetMs) <= 120_000;
    }
    if (!cy.is_current) return false;
    if (!l.reset_time && l.f != null && l.f >= 1 && num(cy.used_fraction) > 0) return false;
    return true;
  }) || null;
  const refVal = num(weeklyValueUsd[category]);

  if (curCy && isNum(curCy.weekly_value_usd) && curCy.weekly_value_usd > 0) {
    const estStr = fmtUsd(curCy.weekly_value_usd);
    const dStr = fmtDeltaPct(curCy.change_pct);
    const dLvl = deltaLevel(curCy.change_pct);
    const dTip = isNum(curCy.prev_weekly_value_usd) ? t('deltaTip', fmtUsd(curCy.prev_weekly_value_usd)) : '';
    const deltaHtml = dStr ? `<span class="wdelta${dLvl ? ` ${dLvl}` : ''}"${dTip ? ` title="${esc(dTip)}"` : ''}>${esc(dStr)}</span>` : '';
    let leftTxt;
    if (curCy.valuation_method === 'delta') {
      const obsCostStr = fmtCost(curCy.observed_cost_usd, { estimated: !!curCy.cost_estimated, partial: !!curCy.cost_partial }) || '$0.00';
      leftTxt = t('deltaSpent', obsCostStr);
    } else {
      const spentStr = fmtCost(curCy.cycle_cost_usd || curCy.observed_cost_usd, { estimated: !!curCy.cost_estimated, partial: !!curCy.cost_partial }) || '$0.00';
      leftTxt = t('cycleSpent', spentStr);
    }
    return `<div class="wbudget-val num"><span>${esc(leftTxt)}</span><span>${esc(t('weeklyEstValue', estStr))}${deltaHtml}</span></div>`;
  }
  if (curCy && (curCy.valuation_method === 'delta' || num(curCy.used_fraction) > 0)) {
    const spentVal = curCy.cycle_cost_usd || curCy.observed_cost_usd;
    const leftTxt = spentVal > 0
      ? t('cycleSpent', fmtCost(spentVal, { estimated: !!curCy.cost_estimated, partial: !!curCy.cost_partial }) || '$0.00')
      : t('cycleLowUsage');
    const rightVal = refVal > 0 ? t('weeklyPrevRef', fmtUsd(refVal)) : t('weeklyEstimating');
    return `<div class="wbudget-val num"><span>${esc(leftTxt)}</span><span>${esc(rightVal)}</span></div>`;
  }
  if (refVal > 0) {
    return `<div class="wbudget-val num"><span>${esc(t('weeklyPrevRef', fmtUsd(refVal)))}</span></div>`;
  }
  return '';
}

const BAR_ROWS_MIN = 3;
const BAR_ROWS_MAX = 12;
const BAR_ASPECT_RATIO = 0.29;
const BAR_COLS_MONTH = 10;
const BAR_COLS_M3 = 14;
const BAR_COLS_ALL_MIN = 24;
const BAR_COLS_ALL_MAX = 52;
const EARLY_CYCLE_MS = 6.5 * 86400_000;

const POOL_COLORS = {
  gemini: 'var(--c-agent)',
  claude_gpt: 'var(--c-tool)',
  claude_opus: 'var(--c-custom)',
  claude_sonnet: 'var(--c-sysmsg)',
};
const EXTRA_POOL_COLORS = ['var(--c-user)', 'var(--c-custom)', 'var(--c-sysmsg)', 'var(--c-system)'];

function poolColor(pk, idx) {
  return POOL_COLORS[pk] || EXTRA_POOL_COLORS[idx % EXTRA_POOL_COLORS.length];
}

function toLocalDay(iso) {
  const d = parseDate(iso);
  return d ? new Date(d.getFullYear(), d.getMonth(), d.getDate()) : null;
}

function isEarlyResetCycle(cy) {
  if (!cy || !cy.ended_at) return false;
  const resetMs = tsOf(cy.reset_time);
  const endedMs = tsOf(cy.ended_at);
  if (Number.isFinite(resetMs) && Number.isFinite(endedMs) && resetMs - endedMs > 3600_000) return true;
  return isNum(cy.cycle_duration_ms) && cy.cycle_duration_ms > 0 && cy.cycle_duration_ms < EARLY_CYCLE_MS;
}

function resolveAnchorDay(historyData, cyclesMap, orderedPools, anchorIso) {
  const daily = Array.isArray(historyData && historyData.daily) ? historyData.daily : [];
  if (daily.length) {
    const last = parseDay(daily[daily.length - 1].date);
    if (!Number.isNaN(last.getTime())) return last;
  }
  const scanned = historyData && historyData.scanned_at ? toLocalDay(historyData.scanned_at) : null;
  if (scanned) return scanned;
  const fetched = anchorIso ? toLocalDay(anchorIso) : null;
  if (fetched) return fetched;
  let latest = null;
  for (const pk of orderedPools) {
    for (const cy of cyclesMap[pk] || []) {
      for (const iso of [cy && cy.observed_at, cy && cy.cycle_start, cy && cy.ended_at, cy && cy.reset_time]) {
        const d = iso ? toLocalDay(iso) : null;
        if (d && (!latest || d.getTime() > latest.getTime())) latest = d;
      }
    }
  }
  if (latest) return latest;
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function cycleHeatLevel(val, maxVal) {
  if (!isNum(val) || val <= 0 || !isNum(maxVal) || maxVal <= 0) return 0;
  const r = val / maxVal;
  return r >= 0.85 ? 4 : r >= 0.6 ? 3 : r >= 0.35 ? 2 : 1;
}

function cycleRangeStats(cyclesList, allList) {
  let maxInRange = 0;
  let totalVal = 0;
  let valuedCount = 0;
  let early = 0;
  for (const cy of cyclesList) {
    if (isEarlyResetCycle(cy)) early += 1;
    if (isNum(cy.weekly_value_usd) && cy.weekly_value_usd > 0) {
      maxInRange = Math.max(maxInRange, cy.weekly_value_usd);
      totalVal += cy.weekly_value_usd;
      valuedCount += 1;
    }
  }
  const allMax = Math.max(0, ...allList.map((cy) => (isNum(cy.weekly_value_usd) && cy.weekly_value_usd > 0 ? cy.weekly_value_usd : 0)));
  const count = Array.isArray(cyclesList) ? cyclesList.length : cyclesList.size;
  return {
    count,
    early,
    maxVal: maxInRange > 0 ? maxInRange : allMax,
    totalVal,
    valuedCount,
  };
}

function cycleDiffFooter(summary, summaryTip, t) {
  const leg = '<span class="cy-leg">'
    + `<span class="cy-leg-item"><span class="cell diff-shrink"></span><span>${esc(t('cycleLegShrink'))}</span></span>`
    + `<span class="cy-leg-item"><span class="cell diff-grow"></span><span>${esc(t('cycleLegGrow'))}</span></span>`
    + '</span>';
  return `<div class="heat-foot"><span class="num"${summaryTip ? ` title="${esc(summaryTip)}"` : ''}>${esc(summary)}</span>${leg}</div>`;
}

function liveWeeklyMapFromQuota(data) {
  const out = {};
  if (!data || data.error) return out;
  if (data.weekly && typeof data.weekly === 'object') {
    for (const [pk, entry] of Object.entries(data.weekly)) {
      if (entry && isNum(entry.remaining_fraction)) {
        out[pk] = { remaining_fraction: entry.remaining_fraction, reset_time: entry.reset_time || null };
      }
    }
  }
  for (const p of Array.isArray(data.pools) ? data.pools : []) {
    if (!p || !p.category || out[p.category]) continue;
    const lims = Array.isArray(p.limits) ? p.limits : [];
    const wk = lims.find((l) => l && l.kind === 'weekly' && isNum(l.remaining_fraction));
    if (wk) {
      out[p.category] = { remaining_fraction: wk.remaining_fraction, reset_time: wk.reset_time || null };
    }
  }
  return out;
}

const snapZero = (v) => (Math.abs(v) < 1e-6 ? 0 : Math.max(0, v));

export function cycleQuotaSummary(cyclesList, liveWeekly = null) {
  if (!Array.isArray(cyclesList) || !cyclesList.length) return null;
  let count = 0;
  let usedPct = 0;
  let hasCurrent = false;
  let currentRemPct = 0;
  let closedCount = 0;
  let closedUsedPct = 0;
  const liveResetMs = liveWeekly && liveWeekly.reset_time ? tsOf(liveWeekly.reset_time) : -Infinity;
  const liveRem = liveWeekly && isNum(liveWeekly.remaining_fraction) ? fraction(liveWeekly.remaining_fraction) : null;

  for (const cy of cyclesList) {
    if (!cy || typeof cy !== 'object') continue;
    let usedFrac = null;
    let remFrac = null;
    if (cy.is_current && liveRem != null && Number.isFinite(liveResetMs)) {
      const cyResetMs = cy.reset_time ? tsOf(cy.reset_time) : -Infinity;
      if (Number.isFinite(cyResetMs) && Math.abs(cyResetMs - liveResetMs) <= 120_000) {
        remFrac = liveRem;
        usedFrac = 1 - liveRem;
      }
    }
    if (usedFrac === null) {
      if (cy.saturated === true) {
        usedFrac = 1;
        remFrac = 0;
      } else if (isNum(cy.used_fraction)) {
        usedFrac = fraction(cy.used_fraction);
        remFrac = isNum(cy.remaining_fraction) ? fraction(cy.remaining_fraction) : (1 - usedFrac);
      } else if (isNum(cy.remaining_fraction)) {
        remFrac = fraction(cy.remaining_fraction);
        usedFrac = 1 - remFrac;
      }
    }
    if (usedFrac === null) continue;
    const u = usedFrac * 100;
    const r = Math.max(0, Math.min(100 - u, remFrac * 100));
    count += 1;
    usedPct += u;
    if (cy.is_current) {
      hasCurrent = true;
      currentRemPct += r;
    } else {
      closedCount += 1;
      closedUsedPct += u;
    }
  }
  if (!count) return null;
  const totalPct = count * 100;
  const used = snapZero(Math.min(totalPct, usedPct));
  const curRem = hasCurrent ? snapZero(Math.min(totalPct - used, currentRemPct)) : null;
  const pastUnused = snapZero(totalPct - used - (curRem ?? 0));
  const closedUtilPct = closedCount > 0 ? snapZero((closedUsedPct / (closedCount * 100)) * 100) : null;
  return {
    count,
    totalPct,
    usedPct: used,
    hasCurrent,
    currentRemPct: curRem,
    closedCount,
    pastUnusedPct: pastUnused,
    closedUtilPct,
  };
}

function cycleQuotaStripHtml(qStats, t, lang) {
  if (!qStats || !qStats.count) return '';
  const usedStr = fmtPctNum(qStats.usedPct);
  const totalStr = fmtPctNum(qStats.totalPct);
  const curStr = qStats.hasCurrent ? fmtPctNum(qStats.currentRemPct) : '—';
  const unusedStr = qStats.closedCount > 0 ? fmtPctNum(qStats.pastUnusedPct) : '—';
  const tipParts = [t('cycleQuotaTip', fmtInt(qStats.count, lang), totalStr, usedStr)];
  if (qStats.hasCurrent) tipParts.push(t('cycleQuotaTipCur', curStr));
  if (qStats.closedCount > 0) {
    tipParts.push(t('cycleQuotaTipPast', unusedStr, fmtInt(qStats.closedCount, lang), fmtPctNum(qStats.closedUtilPct)));
  }
  const tip = tipParts.join(' · ');
  const unusedCls = qStats.closedCount > 0
    ? (qStats.closedUtilPct <= 60 ? ' is-warn' : (qStats.pastUnusedPct < 5 ? ' is-ok' : ''))
    : ' dim';
  const unusedTitle = qStats.closedCount === 0 ? ` title="${esc(t('cycleQuotaNoPastTip'))}"` : '';
  const usedW = Math.min(100, Math.max(0, (qStats.usedPct / qStats.totalPct) * 100));
  const curW = qStats.hasCurrent
    ? Math.min(100 - usedW, Math.max(0, (qStats.currentRemPct / qStats.totalPct) * 100))
    : 0;
  return `<div class="cy-quota num" title="${esc(tip)}">`
    + '<div class="cy-q-grid">'
    + `<div class="cy-q-item"><div class="cy-q-lbl">${esc(t('cycleQuotaUsedTotal'))}</div><div class="cy-q-val"><b>${esc(usedStr)}</b><span class="dim"> / ${esc(totalStr)}</span></div></div>`
    + `<div class="cy-q-item"><div class="cy-q-lbl">${esc(t('cycleQuotaCurLeft'))}</div><div class="cy-q-val${qStats.hasCurrent ? '' : ' dim'}"><b>${esc(curStr)}</b></div></div>`
    + `<div class="cy-q-item"${unusedTitle}><div class="cy-q-lbl">${esc(t('cycleQuotaPastUnused'))}</div><div class="cy-q-val${unusedCls}"><b>${esc(unusedStr)}</b></div></div>`
    + '</div>'
    + `<div class="cy-q-bar" aria-hidden="true">${usedW > 0 ? `<span class="cy-q-used" style="width:${usedW.toFixed(2)}%"></span>` : ''}${curW > 0 ? `<span class="cy-q-cur" style="width:${curW.toFixed(2)}%"></span>` : ''}</div>`
    + '</div>';
}

function fmtAxisUsd(v) {
  if (!isNum(v) || v <= 0) return '0';
  if (v >= 1000) return `$${(v / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (v >= 10) return `$${Math.round(v)}`;
  return `$${v.toFixed(1).replace(/\.0$/, '')}`;
}

function fmtAxisDate(iso) {
  const d = parseDate(iso);
  return d ? `${d.getMonth() + 1}/${d.getDate()}` : '';
}

const pad2 = (n) => String(n).padStart(2, '0');

function fmtDayShort(dateStr, lang = 'en') {
  if (!dateStr) return '—';
  const d = parseDay(dateStr);
  if (Number.isNaN(d.getTime())) return String(dateStr);
  return lang === 'zh'
    ? `${d.getMonth() + 1}/${d.getDate()}`
    : d.toLocaleDateString('en', { month: 'short', day: 'numeric' });
}

function fmtAxisDayStr(dateStr) {
  if (!dateStr) return '';
  const d = parseDay(dateStr);
  return Number.isNaN(d.getTime()) ? String(dateStr) : `${d.getMonth() + 1}/${d.getDate()}`;
}

function fmtWeekShort(startStr, endStr, lang = 'en') {
  if (!startStr && !endStr) return '—';
  if (!endStr) return fmtDayShort(startStr, lang);
  const a = fmtDayShort(startStr, lang);
  const b = fmtDayShort(endStr, lang);
  return `${a}–${b}`;
}

export function cycleKeyOf(cy) {
  return String((cy && (cy.date || cy.week_start || cy.cycle_start || cy.reset_time || cy.observed_at)) || '');
}

export function formatSegSpan(startIso, endIso, lang = 'en') {
  const a = parseDate(startIso);
  const b = parseDate(endIso);
  if (!a && !b) return '—';
  const hm = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const dm = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
  if (!a) return `${dm(b)} ${hm(b)}`;
  if (!b) return `${dm(a)} ${hm(a)}`;
  const sameDay = a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  return sameDay ? `${dm(a)} ${hm(a)}–${hm(b)}` : `${dm(a)} ${hm(a)}–${dm(b)} ${hm(b)}`;
}

export function pickDefaultSegIndex(segments) {
  if (!Array.isArray(segments) || !segments.length) return -1;
  let bestSurgeIdx = -1;
  let bestSurgeRatio = -1;
  let lastValuedIdx = -1;
  for (let i = 0; i < segments.length; i += 1) {
    const s = segments[i];
    if (!s) continue;
    if (s.kind === 'surge' && isNum(s.burn_ratio) && s.burn_ratio > bestSurgeRatio) {
      bestSurgeRatio = s.burn_ratio;
      bestSurgeIdx = i;
    }
    if (isNum(s.implied_weekly_usd) && s.implied_weekly_usd > 0) {
      lastValuedIdx = i;
    }
  }
  if (bestSurgeIdx >= 0) return bestSurgeIdx;
  if (lastValuedIdx >= 0) return lastValuedIdx;
  return segments.length - 1;
}

export function renderSegmentFootHtml(seg, _totalSegs, t, lang = 'en', capped = false) {
  if (!seg) return `<span class="sf-empty">${esc(t('cycleDrillNoSegs'))}</span>`;
  const span = seg.date
    ? fmtDayShort(seg.date, lang)
    : (seg.week_start ? fmtWeekShort(seg.week_start, seg.week_end, lang) : formatSegSpan(seg.start_at, seg.end_at, lang));
  const usedStr = fmtPctNum(num(seg.used_delta) * 100);
  if (seg.kind === 'idle') return `<span class="sf-empty">${esc(span)} · ${esc(t('idleDay'))}</span>`;
  const cues = [capped && t('cappedValue'), seg.is_gap && t('cycleDrillGap'),
    seg.low_confidence && t('lowConfidence'), seg.one_sample && t('cycleDrillOneSample')].filter(Boolean);
  const cueBadge = cues.length ? `<span class="seg-foot-gap">${esc(cues.join(' · '))}</span>` : '';
  if (seg.kind === 'external') {
    return `<span class="sf-val is-ext"><span class="seg-foot-val">${esc(t('cycleDrillExternal'))}</span></span>`
      + `<span class="sf-tag">${cueBadge}</span>`
      + `<span class="sf-span">${esc(span)}</span>`
      + `<span class="sf-spend"><span class="sf-used">${esc(t('cycleDrillUsed', usedStr))}</span></span>`
      + '<span class="sf-conc"></span>';
  }
  let valInner = '<span class="seg-foot-val dim">&mdash;</span>';
  if (isNum(seg.implied_weekly_usd) && seg.implied_weekly_usd > 0) {
    const ratioStr = isNum(seg.burn_ratio) ? seg.burn_ratio.toFixed(1).replace(/\.0$/, '') : '';
    const badge = seg.kind === 'surge' && ratioStr
      ? `<span class="seg-foot-surge">${esc(t('cycleDrillSurge', ratioStr))}</span>`
      : (seg.kind === 'slow' && !seg.low_confidence && ratioStr
        ? `<span class="seg-foot-slow">${esc(t('cycleDrillSlow', ratioStr))}</span>`
        : '');
    valInner = `<span class="seg-foot-val">${esc(fmtUsd(seg.implied_weekly_usd))}</span>${badge}`;
  }
  const spendStr = fmtCost(seg.cost_usd, { partial: Boolean(seg.cost_partial) }) || fmtUsd(seg.cost_usd || 0);
  const extExtra = num(seg.external_delta) >= 0.005
    ? `<span class="sf-sep" aria-hidden="true">·</span><span class="sf-ext">${esc(t('cycleDrillExtExtra', fmtPctNum(seg.external_delta * 100)))}</span>`
    : '';
  const concText = seg.peak_concurrency > 0
    ? t('cycleDrillConc', seg.peak_concurrency, seg.p90_concurrency || 0)
    : '';
  return `<span class="sf-val">${valInner}</span>`
    + `<span class="sf-tag">${cueBadge}</span>`
    + `<span class="sf-span">${esc(span)}</span>`
    + `<span class="sf-spend"><span class="sf-cost">${esc(spendStr)}</span><span class="sf-sep" aria-hidden="true">·</span><span class="sf-used">${esc(t('cycleDrillUsed', usedStr))}</span>${extExtra}</span>`
    + `<span class="sf-conc">${concText ? esc(concText) : ''}</span>`;
}

function scalePills(scales, active, attr, labels) {
  return scales.map((scale) => `<button class="pill" type="button" data-${attr}="${scale}" aria-pressed="${scale === active}">${esc(labels[scale])}</button>`).join('');
}

function drillScaleToggleHtml(active, t) {
  const btns = DRILL_SCALES.map((scale) => (
    `<button class="drill-seg-btn" type="button" data-drill-scale="${scale}" aria-pressed="${scale === active}">${esc(t('drillScalePills')[scale])}</button>`
  )).join('');
  return `<span class="drill-seg" role="group" aria-label="${esc(t('quotaScaleLabel'))}">${btns}</span>`;
}

export function renderDrillHeaderHtml(cy, poolRefVal, t, drillScale = 'segment', lang = 'en') {
  const dateLabel = fmtAxisDate(cy && (cy.cycle_start || cy.observed_at || cy.ended_at || cy.reset_time)) || '—';
  const refBase = (cy && cy.segment_baseline_usd) || poolRefVal || 0;
  const compactUsd = (v) => (v >= 100 ? `$${Math.round(v).toLocaleString('en')}` : fmtUsd(v));
  const title = cy?.date
    ? t('cycleDrillDayTitle', fmtDayShort(cy.date, lang))
    : (cy?.week_start
      ? t('cycleDrillWeekTitle', fmtWeekShort(cy.week_start, cy.week_end, lang))
      : t(drillScale === 'day' ? 'cycleDrillDayScaleTitle' : 'cycleDrillTitle', dateLabel));
  const toggle = cy?.daily_segments?.length >= 2 ? drillScaleToggleHtml(drillScale, t) : '';
  const navHtml = '<span class="wcy-drill-nav">'
    + `<span class="cy-drill-title">${esc(title)}</span>${toggle}`
    + '</span>';
  const avgVal = (cy && isNum(cy.weekly_value_usd) && cy.weekly_value_usd > 0)
    ? cy.weekly_value_usd
    : (cy && isNum(cy.implied_weekly_usd) && cy.implied_weekly_usd > 0 ? cy.implied_weekly_usd : 0);
  const statBits = [];
  if (avgVal > 0) {
    statBits.push(`<span>${esc(t('cycleDrillAvg', compactUsd(avgVal)))}</span>`);
  }
  if (refBase > 0) {
    statBits.push(`<span>${esc(t('cycleDrillBase', compactUsd(refBase)))}</span>`);
  }
  const statsHtml = statBits.length
    ? `<span class="wcy-drill-stats">${statBits.join('<span class="wcy-sep" aria-hidden="true">·</span>')}</span>`
    : '';
  const closeBtnHtml = `<button type="button" class="cy-back-btn" data-cy-back aria-label="${esc(t('cycleDrillClose'))}" title="${esc(t('cycleDrillCloseTip'))}">${CLOSE_ICON}</button>`;
  return `<div class="wcy-head-drill num">${navHtml}<span class="wcy-drill-right">${statsHtml}${closeBtnHtml}</span></div>`;
}

function drillBars(cy, drillScale) {
  if (drillScale === 'day' && cy?.daily_segments?.length >= 2) return cy.daily_segments;
  return cy?.days || cy?.segments || [];
}

export function renderCycleDrillHtml(cy, poolRefVal = 0, activeIdx = -1, t, lang = 'en', drillScale = 'segment') {
  if (cy?.kind === 'idle' && !cy.days?.length) return `<div class="seg-empty">${esc(t('idleDay'))}</div>`;
  const bars = drillBars(cy, drillScale);
  const isDayBars = Boolean(cy?.days?.length || (drillScale === 'day' && cy?.daily_segments?.length >= 2));
  return renderBars(bars, cy?.segment_baseline_usd || poolRefVal, activeIdx, t, lang, {
    layout: isDayBars ? 'uniform' : 'proportional',
    axisMode: isDayBars ? 'day' : 'time',
  });
}

function chartCeiling(confident, base, fallback) {
  const raw = confident.length ? confident : fallback;
  const values = (base > 0 && raw.length) ? [...raw, base] : (raw.length ? raw : (base > 0 ? [base] : []));
  const sample = values.slice().sort((a, b) => a - b);
  if (!sample.length) return base || 0;
  const median = sample[Math.floor((sample.length - 1) / 2)] || 0;
  const maxVal = sample[sample.length - 1] || 0;
  const cap = Math.max(base, median) * 2.6;
  if (maxVal <= cap) return Math.max(base, maxVal);
  const p90 = sample[Math.ceil(sample.length * 0.9) - 1] || 0;
  return Math.max(base, Math.min(cap, Math.max(p90, median)));
}

function renderBars(segs, baseVal, activeIdx, t, lang, opts = {}) {
  const { overviewPool = null, layout = 'proportional', axisMode = 'time' } = typeof opts === 'string'
    ? { overviewPool: opts }
    : (opts || {});
  if (!segs.length) {
    return `<div class="seg-empty">${esc(t('cycleDrillNoSegs'))}</div>`;
  }
  const selIdx = activeIdx >= 0 && activeIdx < segs.length ? activeIdx : pickDefaultSegIndex(segs);
  const valued = segs.filter((s) => s.kind !== 'external' && s.kind !== 'idle' && s.implied_weekly_usd > 0);
  const confident = valued.filter((s) => !s.low_confidence && !s.is_gap).map((s) => s.implied_weekly_usd);
  const maxY = chartCeiling(confident, baseVal, valued.map((s) => s.implied_weekly_usd));
  const totalDelta = segs.reduce((acc, s) => acc + Math.max(0.005, num(s && s.used_delta)), 0) || segs.length;
  const refBottomPct = maxY > 0 && baseVal > 0 ? Math.max(2, Math.min(98, (baseVal / maxY) * 100)) : null;
  const refLine = refBottomPct !== null
    ? `<div class="seg-ref-line" style="bottom:${refBottomPct.toFixed(1)}%" aria-hidden="true"></div>`
    : '';
  const isUniform = layout === 'uniform';
  const isScroll = segs.length > 35;

  const bars = segs.map((s, idx) => {
    const isIdle = s.kind === 'idle';
    const flexW = isUniform
      ? 1
      : Math.max(3, (Math.max(0.005, num(s.used_delta)) / totalDelta) * 100);
    const hasVal = !isIdle && isNum(s.implied_weekly_usd) && s.implied_weekly_usd > 0 && maxY > 0;
    const hPct = isIdle
      ? 0
      : (hasVal ? Math.max(6, Math.min(100, (s.implied_weekly_usd / maxY) * 100)) : (s.kind === 'external' ? 100 : 12));
    const cls = ['sbar'];
    if (isIdle) cls.push('is-idle');
    else if (s.kind === 'external') cls.push('is-ext');
    else if (s.kind === 'surge') cls.push('is-surge');
    else if (s.kind === 'slow') cls.push('is-slow');
    const capped = hasVal && s.implied_weekly_usd > maxY;
    if (capped) cls.push('is-capped');
    if (s.low_confidence) cls.push('is-low');
    if (s.is_gap) cls.push('is-gap');
    if (idx === selIdx) cls.push('is-active');
    const ratioStr = s.kind === 'surge' && isNum(s.burn_ratio) ? s.burn_ratio.toFixed(1).replace(/\.0$/, '') : '';
    const tagHtml = ratioStr && ratioStr.length <= 4 && hPct >= 20 && segs.length <= 14 && (isUniform || flexW >= 7)
      ? `<span class="sbar-tag">${esc(ratioStr)}×</span>`
      : '';
    const spanTxt = s.date
      ? fmtDayShort(s.date, lang)
      : (s.week_start ? fmtWeekShort(s.week_start, s.week_end, lang) : formatSegSpan(s.start_at, s.end_at, lang));
    const tipParts = [spanTxt];
    if (isIdle) tipParts.push(t('idleDay'));
    else if (s.kind === 'external') tipParts.push(t('cycleDrillExternal'));
    else if (hasVal) tipParts.push(fmtUsd(s.implied_weekly_usd));
    if (!isIdle) tipParts.push(t('cycleDrillUsed', fmtPctNum(num(s.used_delta) * 100)));
    if (s.peak_concurrency > 0) tipParts.push(t('cycleDrillConc', s.peak_concurrency, s.p90_concurrency || 0));
    if (capped) tipParts.push(t('cappedValue'));
    if (s.low_confidence) tipParts.push(t('lowConfidence'));
    const canDrill = overviewPool !== null && !isIdle && ((Array.isArray(s.days) && s.days.length > 0) || (Array.isArray(s.segments) && s.segments.length > 0));
    const oxPct = `${(((idx + 0.5) / segs.length) * 100).toFixed(1)}%`;
    const open = canDrill ? ` role="button" data-cy-pool="${esc(overviewPool)}" data-cy-key="${esc(cycleKeyOf(s))}" data-cy-ox="${oxPct}"` : '';
    const barKeyAttr = overviewPool !== null ? ` data-bar-key="${esc(cycleKeyOf(s))}"` : '';
    const styleVal = isUniform ? 'flex:1 1 0' : `flex:${flexW.toFixed(2)} 1 0`;
    return `<div class="${cls.join(' ')}" tabindex="0"${open}${barKeyAttr} data-seg-idx="${idx}" title="${esc(tipParts.join(' · '))}" style="${styleVal}" aria-label="${esc(tipParts.join(' · '))}">`
      + `<div class="sbar-fill" style="height:${hPct.toFixed(1)}%">${tagHtml}</div></div>`;
  }).join('');

  const fmtX = (iso) => {
    const d = parseDate(iso);
    return d ? `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : '';
  };
  let leftX = '';
  let rightX = '';
  if (axisMode === 'day') {
    leftX = fmtAxisDayStr(segs[0].date) || fmtAxisDate(segs[0].start_at);
    rightX = fmtAxisDayStr(segs[segs.length - 1].date) || fmtAxisDate(segs[segs.length - 1].end_at);
  } else if (axisMode === 'week') {
    leftX = fmtAxisDayStr(segs[0].week_start) || fmtAxisDate(segs[0].start_at);
    rightX = fmtAxisDayStr(segs[segs.length - 1].week_end) || fmtAxisDate(segs[segs.length - 1].end_at);
  } else {
    const firstD = parseDate(segs[0].start_at);
    const lastD = parseDate(segs[segs.length - 1].end_at);
    const sameDay = firstD && lastD
      && firstD.getFullYear() === lastD.getFullYear()
      && firstD.getMonth() === lastD.getMonth()
      && firstD.getDate() === lastD.getDate();
    leftX = fmtX(segs[0].start_at);
    rightX = sameDay && lastD ? `${pad2(lastD.getHours())}:${pad2(lastD.getMinutes())}` : fmtX(segs[segs.length - 1].end_at);
  }
  const xHtml = `<div class="seg-x"><span>${esc(leftX)}</span><span>${esc(rightX)}</span></div>`;
  const yHtml = maxY > 0
    ? `<div class="seg-y" aria-hidden="true"><span>${esc(fmtAxisUsd(maxY))}</span><span>${esc(fmtAxisUsd(maxY / 2))}</span><span>0</span></div>`
    : '<div class="seg-y" aria-hidden="true"></div>';
  const plotCls = `seg-plot${isUniform ? ' is-uniform' : ''}${segs.length > 14 ? ' dense' : ''}${isScroll ? ' is-scroll' : ''}`;
  const plotHtml = `<div class="${plotCls}" style="--bar-count:${segs.length}">${refLine}${bars}</div>`;
  const plotWrap = isScroll ? `<div class="seg-scroll">${plotHtml}</div>` : plotHtml;
  const activeSeg = segs[selIdx];
  const activeCapped = Boolean(activeSeg && activeSeg.kind !== 'external' && activeSeg.kind !== 'idle' && maxY > 0 && activeSeg.implied_weekly_usd > maxY);
  const footHtml = `<div class="seg-foot num">${renderSegmentFootHtml(activeSeg, segs.length, t, lang, activeCapped)}</div>`;
  return `<div class="seg-chart">${xHtml}${yHtml}${plotWrap}</div>${footHtml}`;
}

function cycleOverlapsRange(cy, minDay, endDay) {
  if (!cy) return false;
  if (cy.is_current) return true;
  const startRaw = toLocalDay(cy.cycle_start || cy.first_seen_at || cy.observed_at || cy.ended_at || cy.reset_time);
  if (!startRaw) return false;
  const endRaw = toLocalDay(cy.ended_at || cy.reset_time || cy.observed_at) || startRaw;
  return endRaw.getTime() >= minDay.getTime() && startRaw.getTime() <= endDay.getTime();
}

function cycleBarTip(cy, t, lang) {
  const endIso = cy.ended_at || cy.reset_time;
  const span = fmtCycleSpan(cy.cycle_start, endIso, lang);
  const durStr = fmtCycleDuration(cy.cycle_duration_ms, lang);
  const usedPctStr = fmtPctNum(num(cy.used_fraction) * 100);
  const hasVal = isNum(cy.weekly_value_usd) && cy.weekly_value_usd > 0;
  const spentVal = cy.cycle_cost_usd || cy.observed_cost_usd;
  const tipCost = fmtCost(spentVal, { estimated: !!cy.cost_estimated, partial: !!cy.cost_partial });
  const badge = cy.is_current ? t('cycleCurrent') : (isEarlyResetCycle(cy) ? t('cycleEarlyMark') : '');
  return [
    badge,
    span,
    durStr,
    hasVal ? t('weeklyEstValue', fmtUsd(cy.weekly_value_usd)) : (cy.is_current ? t('weeklyEstimating') : t('cycleLowUsage')),
    tipCost ? t('cycleSpentShort', tipCost) : '',
    t('used', usedPctStr),
  ].filter(Boolean).join(' · ');
}

function cycleBarXAxis(cols, shown, modeCls) {
  if (!shown.length) return '';
  const startCol = cols - shown.length + 1;
  const dateOf = (cy) => fmtAxisDate((cy && (cy.cycle_start || cy.observed_at || cy.ended_at || cy.reset_time)) || '');
  let ticks = '';
  if (cols <= 10) {
    for (let i = 0; i < shown.length; i += 1) {
      const lbl = dateOf(shown[i]);
      if (lbl) ticks += `<span class="ax c" style="grid-column:${startCol + i}">${esc(lbl)}</span>`;
    }
  } else if (cols <= 18) {
    const rightCol = Math.max(1, cols - 1);
    if (shown.length >= 2 && rightCol - startCol >= 3) {
      const leftLbl = dateOf(shown[0]);
      if (leftLbl) ticks += `<span class="ax" style="grid-column:${startCol} / span 2">${esc(leftLbl)}</span>`;
      if (rightCol - startCol >= 6) {
        const step = Math.max(3, Math.ceil(shown.length / 3));
        for (let i = step; i < shown.length - 1; i += step) {
          const col = startCol + i;
          if (col + 2 > rightCol - 1) break;
          const lbl = dateOf(shown[i]);
          if (lbl) ticks += `<span class="ax" style="grid-column:${col} / span 2">${esc(lbl)}</span>`;
        }
      }
    }
    const rightLbl = dateOf(shown[shown.length - 1]);
    if (rightLbl) {
      ticks += `<span class="ax r" style="grid-column:${rightCol} / span ${Math.min(2, cols)}">${esc(rightLbl)}</span>`;
    }
  } else {
    const rightCol = Math.max(1, cols - 3);
    if (shown.length >= 2 && rightCol - startCol >= 4) {
      const leftLbl = dateOf(shown[0]);
      if (leftLbl) ticks += `<span class="ax" style="grid-column:${startCol} / span 4">${esc(leftLbl)}</span>`;
      if (shown.length >= 12) {
        const step = Math.max(6, Math.ceil(shown.length / 4));
        for (let i = step; i < shown.length - 1; i += step) {
          const col = startCol + i;
          if (col + 4 > rightCol - 1) break;
          const lbl = dateOf(shown[i]);
          if (lbl) ticks += `<span class="ax" style="grid-column:${col} / span 4">${esc(lbl)}</span>`;
        }
      }
    }
    const rightLbl = dateOf(shown[shown.length - 1]);
    if (rightLbl) {
      ticks += `<span class="ax r" style="grid-column:${rightCol} / span ${Math.min(4, cols)}">${esc(rightLbl)}</span>`;
    }
  }
  if (!ticks) return '';
  return `<div class="cy-x${modeCls ? ` ${modeCls}` : ''}" style="--cols:${cols}">${ticks}</div>`;
}

function cycleBarRows(cols) {
  return Math.max(BAR_ROWS_MIN, Math.min(BAR_ROWS_MAX, Math.round(cols * BAR_ASPECT_RATIO)));
}

function cycleBarChart(list, endDay, period, t, lang, pk = '', drillEntry = null, liveWeekly = null) {
  let source = list;
  if (period === 'month') {
    const minDay = new Date(endDay.getFullYear(), endDay.getMonth(), endDay.getDate() - 29);
    source = list.filter((cy) => cycleOverlapsRange(cy, minDay, endDay));
  } else if (period === 'm3') {
    const minDay = new Date(endDay.getFullYear(), endDay.getMonth() - 3, endDay.getDate() + 1);
    source = list.filter((cy) => cycleOverlapsRange(cy, minDay, endDay));
  }
  const chrono = [...source].reverse();
  const shown = chrono.slice(-BAR_COLS_ALL_MAX);
  const cols = period === 'all'
    ? Math.min(BAR_COLS_ALL_MAX, Math.max(BAR_COLS_ALL_MIN, shown.length))
    : period === 'm3'
      ? Math.min(BAR_COLS_ALL_MAX, Math.max(BAR_COLS_M3, shown.length))
      : Math.min(BAR_COLS_ALL_MAX, Math.max(BAR_COLS_MONTH, shown.length));
  const rows = cycleBarRows(cols);
  const modeCls = cols > 32 ? 'all dense' : cols >= 19 ? 'all' : cols >= 11 ? 'm3' : '';
  const stats = cycleRangeStats(shown, list);
  const isValuedCycle = (cy) => !!(cy && isNum(cy.weekly_value_usd) && cy.weekly_value_usd > 0);
  const curCy = shown.find((cy) => cy.is_current) || list.find((cy) => cy.is_current) || null;
  const refCy = isValuedCycle(curCy)
    ? curCy
    : ([...shown].reverse().find(isValuedCycle) || list.find(isValuedCycle) || null);
  const valued = shown.filter(isValuedCycle);
  const maxY = chartCeiling(valued.filter((c) => !c.cost_partial).map((c) => c.weekly_value_usd),
    refCy?.segment_baseline_usd || 0, valued.map((c) => c.weekly_value_usd));
  const hasRef = !!(refCy && maxY > 0);
  const refRows = hasRef ? Math.max(1, Math.min(rows, Math.round((refCy.weekly_value_usd / maxY) * rows))) : 0;

  const emptyCells = '<span class="cell l0"></span>'.repeat(rows);
  let barsHtml = '';
  const ghostCols = Math.max(0, cols - shown.length);
  for (let i = 0; i < ghostCols; i += 1) {
    barsHtml += `<div class="cbar ghost" aria-hidden="true">${emptyCells}</div>`;
  }
  for (let i = 0; i < shown.length; i += 1) {
    const cy = shown[i];
    const hasVal = isNum(cy.weekly_value_usd) && cy.weekly_value_usd > 0 && maxY > 0;
    const isRefBar = cy === refCy;
    const litRows = hasVal ? Math.max(1, Math.min(rows, Math.round((cy.weekly_value_usd / maxY) * rows))) : 0;
    const lvl = hasVal ? cycleHeatLevel(cy.weekly_value_usd, maxY) : 0;
    let cells = '';
    for (let r = rows - 1; r >= 0; r -= 1) {
      if (hasVal && r < litRows) {
        const isShrink = hasRef && !isRefBar && r >= refRows;
        cells += `<span class="cell l${lvl}${isShrink ? ' diff-shrink' : ''}"></span>`;
      } else if (hasVal && hasRef && !isRefBar && r < refRows) {
        cells += '<span class="cell diff-grow"></span>';
      } else {
        cells += '<span class="cell l0"></span>';
      }
    }
    const capped = hasVal && cy.weekly_value_usd > maxY;
    const tip = cycleBarTip(cy, t, lang) + (capped ? ` · ${t('cappedValue')}` : '');
    const colIdx = ghostCols + i;
    const oxPct = `${(((colIdx + 0.5) / cols) * 100).toFixed(1)}%`;
    const cKey = cycleKeyOf(cy);
    barsHtml += `<div class="cbar${capped ? ' is-capped' : ''}${cy.is_current ? ' cur' : ''}${!hasVal ? ' unvalued' : ''}" data-cy-pool="${esc(pk)}" data-cy-key="${esc(cKey)}" data-cy-ox="${oxPct}" role="button" tabindex="0" title="${esc(tip)}">${cells}</div>`;
  }

  const yHtml = maxY > 0
    ? `<div class="cy-y" aria-hidden="true"><span>${esc(fmtAxisUsd(maxY))}</span><span>${esc(fmtAxisUsd(maxY / 2))}</span><span>0</span></div>`
    : '<div class="cy-y" aria-hidden="true"></div>';
  const xHtml = cycleBarXAxis(cols, shown, modeCls);
  const summary = period === 'all'
    ? t('cycleAllResets', fmtInt(stats.count, lang), stats.early)
    : period === 'm3'
      ? t('cycleInMonths', fmtInt(stats.count, lang), 3, stats.early)
      : t('cycleInMonth', fmtInt(stats.count, lang), stats.early);
  const summaryTip = stats.valuedCount > 0
    ? t('cycleSummaryTip', fmtUsd(stats.totalVal), fmtUsd(stats.totalVal / stats.valuedCount))
    : '';
  const quotaHtml = cycleQuotaStripHtml(cycleQuotaSummary(shown, liveWeekly), t, lang);
  const drilledCy = drillEntry && (shown.find((c) => cycleKeyOf(c) === drillEntry.cycleKey) || list.find((c) => cycleKeyOf(c) === drillEntry.cycleKey) || null);
  const isDrilled = Boolean(drilledCy);
  const overviewHtml = `<div class="cy-overview" aria-hidden="${isDrilled}"${isDrilled ? ' inert' : ''}><div class="cy-chart">${xHtml}${yHtml}<div class="cy-cols${modeCls ? ` ${modeCls}` : ''}" style="--cols:${cols};--rows:${rows}">${barsHtml}</div></div>${cycleDiffFooter(summary, summaryTip, t)}${quotaHtml}</div>`;

  const oxStyle = drillEntry && drillEntry.ox ? ` style="--ox:${esc(drillEntry.ox)}"` : '';
  const refVal = (refCy && refCy.weekly_value_usd) || stats.maxVal || 0;
  const drillBody = isDrilled
    ? renderCycleDrillHtml(drilledCy, refVal, drillEntry.activeIdx, t, lang, drillEntry.drillScale)
    : '';
  const stageHtml = `<div class="cy-stage" data-ref-val="${refVal}"${oxStyle}>${overviewHtml}<div class="cy-drill" aria-hidden="${!isDrilled}"${isDrilled ? '' : ' inert'}>${drillBody}</div></div>`;
  return {
    html: stageHtml,
    maxVal: stats.maxVal,
    refVal,
    drilledCy,
  };
}

function calendarChart(scales, scale, endDay, period, t, lang, pk, state) {
  const all = (scale === 'day' ? scales?.daily : scales?.weekly) || [];
  const lower = period === 'month' ? new Date(endDay.getFullYear(), endDay.getMonth(), endDay.getDate() - 29)
    : new Date(endDay.getFullYear(), endDay.getMonth() - 3, endDay.getDate() + 1);
  const upper = new Date(endDay.getFullYear(), endDay.getMonth(), endDay.getDate() + 1);
  const shown = period === 'all' ? all : all.filter((s) => tsOf(s.start_at) < +upper && (tsOf(s.end_at) > +lower || tsOf(s.start_at) === +lower));
  const rawRef = Number(scales?.baseline_usd);
  const refVal = Number.isFinite(rawRef) ? rawRef : 0;
  const drilledCy = state && (shown.find((s) => cycleKeyOf(s) === state.cycleKey) || all.find((s) => cycleKeyOf(s) === state.cycleKey) || null);
  const isDrilled = Boolean(drilledCy);
  const overview = renderBars(shown, refVal, -1, t, lang, {
    overviewPool: pk,
    layout: 'uniform',
    axisMode: scale === 'day' ? 'day' : 'week',
  });
  const detail = isDrilled ? renderCycleDrillHtml(drilledCy, refVal, state.activeIdx, t, lang) : '';
  const summary = t(scale === 'day' ? 'dailySummary' : 'weeklySummary', fmtInt(shown.length, lang));
  const oxStyle = state && state.ox ? ` style="--ox:${esc(state.ox)}"` : '';
  const html = `<div class="cy-stage" data-ref-val="${esc(String(refVal))}"${oxStyle}><div class="cy-overview" aria-hidden="${isDrilled}"${isDrilled ? ' inert' : ''}>${overview}</div><div class="cy-drill" aria-hidden="${!isDrilled}"${isDrilled ? '' : ' inert'}>${detail}</div></div>`;
  return { html, drilledCy, refVal, summary };
}

export function weeklyCyclesHtml(historyData, _openKeys, t, lang, poolOrder = null, { period = 'month', scale = 'cycle', anchorIso = null, activeDrills = null, liveWeeklyMap = null } = {}) {
  const cyclesMap = historyData && !historyData.error && historyData.weekly_cycles && typeof historyData.weekly_cycles === 'object'
    ? historyData.weekly_cycles
    : null;
  if (!cyclesMap) return '';
  const seenPools = new Set();
  const orderedPools = [];
  for (const pk of Array.isArray(poolOrder) ? poolOrder : []) {
    if (pk && !seenPools.has(pk) && Array.isArray(cyclesMap[pk]) && cyclesMap[pk].length) {
      seenPools.add(pk);
      orderedPools.push(pk);
    }
  }
  for (const pk of knownQuotaPools(cyclesMap)) {
    if (!seenPools.has(pk) && Array.isArray(cyclesMap[pk]) && cyclesMap[pk].length) {
      seenPools.add(pk);
      orderedPools.push(pk);
    }
  }
  if (!orderedPools.length) return '';

  const p = CYCLE_PERIODS.includes(period) ? period : 'month';
  const s = CYCLE_SCALES.includes(scale) ? scale : 'cycle';
  const endDay = resolveAnchorDay(historyData, cyclesMap, orderedPools, anchorIso);
  const pn = poolNameDict(t, false);
  const pillLabels = t('cyclePills');
  const pills = CYCLE_PERIODS.map((k) => {
    const on = k === p;
    return `<button class="pill" type="button" role="tab" data-qperiod="${k}" aria-selected="${on}" tabindex="${on ? 0 : -1}">${esc(pillLabels[k])}</button>`;
  }).join('');
  const scaleLabels = t('quotaScalePills');
  const scaleTabs = CYCLE_SCALES.map((k) => {
    const on = k === s;
    return `<button class="seg-btn" type="button" role="tab" data-qscale="${k}" aria-selected="${on}" tabindex="${on ? 0 : -1}">${esc(scaleLabels[k])}</button>`;
  }).join('');

  const sections = [];
  for (let poolIdx = 0; poolIdx < orderedPools.length; poolIdx += 1) {
    const pk = orderedPools[poolIdx];
    const list = cyclesMap[pk];
    const color = poolColor(pk, poolIdx);
    const drillEntry = activeDrills && activeDrills.get ? activeDrills.get(pk) : null;
    const liveWeekly = liveWeeklyMap && liveWeeklyMap[pk] ? liveWeeklyMap[pk] : null;
    const chart = s === 'cycle' ? cycleBarChart(list, endDay, p, t, lang, pk, drillEntry, liveWeekly)
      : calendarChart(historyData.quota_scales?.[pk], s, endDay, p, t, lang, pk, drillEntry);

    const latest = list[0] || null;
    const peakStr = chart.maxVal > 0 ? t('cyclePeak', fmtUsd(chart.maxVal)) : '';
    const peakHtml = peakStr ? `<span>${esc(peakStr)}</span>` : '';
    const curHtml = list.filter((cy) => cy.is_current).map((cy) => {
      const valHtml = isNum(cy.weekly_value_usd) && cy.weekly_value_usd > 0
        ? `<span class="wcy-cur">${esc(fmtUsd(cy.weekly_value_usd))}</span>`
        : `<span>${esc(t('weeklyEstimating'))}</span>`;
      return `<span class="wcy-cur-grp"><span class="wtag">${esc(t('cycleCurrent'))}</span>${valHtml}</span>`;
    }).join('');
    const dStr = latest ? fmtDeltaPct(latest.change_pct) : '';
    const dLvl = latest ? deltaLevel(latest.change_pct) : '';
    const dTip = latest && isNum(latest.prev_weekly_value_usd) ? t('deltaTip', fmtUsd(latest.prev_weekly_value_usd)) : '';
    const deltaHtml = dStr ? `<span class="wdelta${dLvl ? ` ${dLvl}` : ''}"${dTip ? ` title="${esc(dTip)}"` : ''}>${esc(dStr)}</span>` : '';
    const joinedMeta = [peakHtml, curHtml].filter(Boolean).join('<span class="wcy-sep" aria-hidden="true">·</span>');
    const compactBase = (v) => (v >= 100 ? `$${Math.round(v).toLocaleString('en')}` : fmtUsd(v));
    const calBaseHtml = chart.summary && chart.refVal > 0
      ? `<span class="wcy-sep" aria-hidden="true">·</span><span>${esc(t('cycleDrillBase', compactBase(chart.refVal)))}</span>`
      : '';
    const overMeta = chart.summary
      ? `<div class="wcy-head-over"><span>${esc(chart.summary)}</span>${calBaseHtml}</div>`
      : (joinedMeta || deltaHtml ? `<div class="wcy-head-over">${joinedMeta}${deltaHtml}</div>` : '');
    const drillMeta = chart.drilledCy ? renderDrillHeaderHtml(chart.drilledCy, chart.refVal, t, drillEntry?.drillScale, lang) : '';
    const metaHtml = overMeta || drillMeta ? `<div class="wcy-pool-meta num">${overMeta}${drillMeta}</div>` : '';

    sections.push(`<div class="wcy-pool${chart.drilledCy ? ' is-drill' : ''}" data-pool="${esc(pk)}" style="--heat-c:${color}">`
      + `<div class="wcy-pool-head"><div class="wcy-pool-title"><span class="mark" style="background:${color}"></span><span>${esc(formatPoolName(pk, pn))}</span></div>${metaHtml}</div>`
      + chart.html
      + '</div>');
  }
  if (!sections.length) return '';
  return `<section class="wcycles" aria-label="${esc(t('cycleHistoryHeading'))}">
    <div class="wcycles-head">
      <div class="pool-label">${esc(t('cycleHistoryHeading'))}</div>
      <div class="period-bar" role="tablist" aria-label="${esc(t('periodBarAria'))}">${pills}</div>
    </div>
    <div class="seg wcy-scale" role="tablist" aria-label="${esc(t('quotaScaleLabel'))}">${scaleTabs}</div>
    <div class="wcycles-body">${sections.join('')}</div>
  </section>`;
}

export function limitHtml(l, single, t, lang, extraHtml = '') {
  const name = limitLabel(l, single, t);
  if (isUnlimited(l)) {
    return `<div class="limit free"><div class="limit-head"><span>${esc(t('unlimited'))}</span></div></div>`;
  }
  const f = l.f;
  const pendingStart = (!l.reset_time || Boolean(l.floating_reset)) && f != null && f >= 1;
  const resetTitle = pendingStart
    ? t('resetPendingTip')
    : (l.reset_time ? t('resetAt', fmtTime(l.reset_time, true, lang)) : '');
  const resetStr = pendingStart ? t('resetPending') : resetText(l.reset_time, t, lang);
  return `<div class="limit ${levelOf(f)}">
    <div class="limit-head"><span${l.inferred ? ` title="${esc(t('inferred'))}"` : ''}>${esc(name)}${f != null ? ` · ${esc(t('used', pctText(1 - f)))}` : ''}</span>
      <span class="num" data-reset="${pendingStart ? '' : esc(l.reset_time || '')}" title="${esc(resetTitle)}">${esc(resetStr)}</span></div>
    <div class="limit-body">${meterHtml(f, name)}<div class="limit-pct num">${pctText(f)}<span class="lbl">${esc(t('remaining'))}</span></div></div>
    ${extraHtml}
  </div>`;
}

export function isUnlimitedPool(p, lang = 'en') {
  if (!p) return false;
  const limits = poolLimits(p, lang);
  return limits.length > 0 && limits.every((l) => isUnlimited(l));
}

function poolWakeErrorHtml(category, l, { wakePool = null, isWaking = false, notice = null, t }) {
  if (!category || category === 'tab' || !l || l.kind !== 'weekly') return '';
  if (notice && !notice.ok && notice.text) {
    return `<div class="wake-note err">${esc(notice.text)}</div>`;
  }
  if (!isWaking && wakePool && wakePool.auto && wakePool.last_error) {
    return `<div class="wake-note err">${esc(t('wakeFail', wakePool.last_error))}</div>`;
  }
  return '';
}

export function poolHtml(p, {
  openKeys,
  historyData = null,
  free = false,
  wakeState = null,
  wakeToggleBusy = null,
  wakeNotices = null,
  t,
  lang,
}) {
  const limits = poolLimits(p, lang);
  const localizedCat = p.category && p.category !== 'other' && p.category !== 'claude_gpt' ? t('categoriesQuota')[p.category] : '';
  const label = localizedCat || (lang === 'zh' ? p.label_zh : p.label) || p.label || (p.category ? t('categoriesQuota')[p.category] : '') || p.id || '?';
  const tag = (m) => `<span class="tag" title="${esc(m.id)}">${esc(m.name)}${m.levels.length ? `<span class="dim">${esc(m.levels.join(' · '))}</span>` : ''}</span>`;
  const families = dedupeModels(p.families);
  const shownList = families.length ? families : dedupeModels(p.models);
  const shown = new Set(shownList.map((m) => m.name.toLowerCase()));
  const hidden = dedupeModels(p.hidden_models).filter((m) => !shown.has(m.name.toLowerCase()));
  const key = `pool:${p.id || label}`;
  const more = hidden.length
    ? `<details class="more" data-key="${esc(key)}"${openKeys && openKeys.has(key) ? ' open' : ''}><summary>${CHEV}<span>${esc(t('moreModels', hidden.length))}</span></summary><div class="tags">${hidden.map(tag).join('')}</div></details>`
    : '';
  const hasWeekly = !free && Boolean(p.category && p.category !== 'tab') && limits.some((l) => l.kind === 'weekly');
  const wakePool = wakeState && wakeState.pools && p.category ? wakeState.pools[p.category] : null;
  const wakeModelName = (wakePool && wakePool.model && wakePool.model.display_name) || '';
  const autoOn = Boolean(wakePool && wakePool.auto);
  const isWaking = Boolean(wakePool && wakePool.in_flight);
  const isToggling = Boolean(wakeToggleBusy && p.category && wakeToggleBusy.has(p.category));
  const notice = wakeNotices && p.category ? wakeNotices.get(p.category) : null;
  let headHtml = `<div class="pool-label">${esc(label)}</div>`;
  if (hasWeekly) {
    const tipParts = [t('wakeAutoTip', wakeModelName)];
    if (wakePool && wakePool.last_success_at) {
      tipParts.push(t('wakeAutoOnMeta', fmtTime(wakePool.last_success_at, true, lang)));
    }
    const toggleLabel = isWaking
      ? `<span class="spin" aria-hidden="true"></span><span>${esc(t('wakeBusy'))}</span>`
      : `<span>${esc(t('wakeAuto'))}</span>`;
    headHtml = `<div class="pool-head"><div class="pool-label ellipsis">${esc(label)}</div>`
      + `<button type="button" class="wake-toggle" role="switch" aria-checked="${autoOn}" data-wake-toggle="${esc(p.category)}" title="${esc(tipParts.join(' · '))}"${isToggling || isWaking ? ' disabled' : ''}>`
      + `${toggleLabel}<i class="switch-track" aria-hidden="true"></i></button></div>`;
  }
  return `<div class="pool${free ? ' pool-free' : ''}">
    ${headHtml}
    ${limits.map((l) => {
      const valHtml = poolWeeklyValuationHtml(p.category, l, historyData, t, lang);
      const wakeErrHtml = hasWeekly ? poolWakeErrorHtml(p.category, l, { wakePool, isWaking, notice, t }) : '';
      return limitHtml(l, limits.length === 1, t, lang, valHtml + wakeErrHtml);
    }).join('')}
    ${shownList.length ? `<div class="tags">${shownList.map(tag).join('')}</div>` : ''}
    ${more}
  </div>`;
}

export function renderQuotaHtml({
  data,
  historyData = null,
  error,
  openKeys,
  cyclePeriod = 'month',
  cycleScale = 'cycle',
  activeDrills = null,
  wakeState = null,
  wakeToggleBusy = null,
  wakeNotices = null,
  t,
  lang,
}) {
  let meta = '';
  let tip = '';
  let body = '';
  if (error) {
    body = `${errorBox(t('requestFailed'), error)}<div class="guide-acts"><button type="button" class="guide-btn" data-retry="quota">${esc(t('retry'))}</button></div>`;
  } else if (!data) {
    body = `<p class="empty"><span class="spin"></span>${esc(t('loading'))}</p>`;
  } else if (data.error) {
    if (data.error === 'unavailable') {
      const steps = t('quotaTrouble').map((s) => `<li>${esc(s)}</li>`).join('');
      body = `<div class="guide-empty">
        <h3>${esc(t('quotaUnavailable'))}</h3>
        <p>${esc(data.message || t('quotaUnavailableHint'))}</p>
        <ol class="guide-steps">${steps}</ol>
        <div class="guide-acts"><button type="button" class="guide-btn" data-retry="quota">${esc(t('retry'))}</button></div>
      </div>`;
    } else {
      body = `${errorBox(t('quotaFailed'), data.message || data.error)}<div class="guide-acts"><button type="button" class="guide-btn" data-retry="quota">${esc(t('retry'))}</button></div>`;
    }
  }
  if (data && !data.error) {
    meta = quotaMetaHtml(data, { t, lang });
    tip = data.fetched_at ? t('fetchedAt', fmtTime(data.fetched_at, true, lang)) : '';
    const pools = Array.isArray(data.pools) ? data.pools.filter((p) => p && typeof p === 'object') : [];
    const limitedPools = pools.filter((p) => !isUnlimitedPool(p, lang));
    const unlimitedPools = pools.filter((p) => isUnlimitedPool(p, lang));
    const poolOrder = limitedPools.map((p) => p && p.category).filter(Boolean);
    const cyclesHtml = weeklyCyclesHtml(historyData, openKeys, t, lang, poolOrder, {
      period: cyclePeriod,
      scale: cycleScale,
      anchorIso: data.fetched_at,
      activeDrills,
      liveWeeklyMap: liveWeeklyMapFromQuota(data),
    });
    if (!error) {
      body = pools.length
        ? limitedPools.map((p) => poolHtml(p, {
          openKeys,
          historyData,
          wakeState,
          wakeToggleBusy,
          wakeNotices,
          t,
          lang,
        })).join('')
          + cyclesHtml
          + unlimitedPools.map((p) => poolHtml(p, { openKeys, historyData, free: true, t, lang })).join('')
        : `<p class="empty">${esc(t('noPools'))}</p>${cyclesHtml}`;
    }
  }
  return `<div id="quota-meta" class="meta num" title="${esc(tip)}"${meta ? '' : ' hidden'}>${meta}</div>${body}`;
}

export function createQuotaController({
  pane,
  store = null,
  openKeys,
  getTab,
  getHistoryData = () => null,
  getT,
  getLang,
  getJson,
  postJson = null,
  keepScroll,
  setMeta,
  onBusyChange,
  onDataChange,
  onWakeComplete = null,
}) {
  const isDocHidden = () => typeof document !== 'undefined' && Boolean(document.hidden);
  const resetFired = new Set();
  let resetTimer = null;
  let resetPendingOnVisible = false;
  let wakeState = null;
  let wakeLoading = false;
  let wakePollTimer = null;
  let wakePollPaused = false;
  let wakeFailCount = 0;
  const MAX_WAKE_POLL_FAILS = 6;
  let wakeRev = 0;
  let wakeResyncNeeded = false;
  const wakeToggleBusy = new Set();
  const wakeNotices = new Map(); // pk -> { ok, text }
  const drillState = new Map(); // pk -> { cycleKey, ox, activeIdx }
  const storedScale = store?.get('ctx.cycleScale', 'cycle');
  let cycleScale = CYCLE_SCALES.includes(storedScale) ? storedScale : 'cycle';
  let cyclePeriod = store && CYCLE_PERIODS.includes(store.get('ctx.cyclePeriod', 'month'))
    ? store.get('ctx.cyclePeriod', 'month')
    : 'month';

  function setWakeNotice(pk, ok, text) {
    if (!text) {
      wakeNotices.delete(pk);
      return;
    }
    wakeNotices.set(pk, { ok, text });
  }

  function hasAnyWakeInFlight(st) {
    const pools = st && st.pools && typeof st.pools === 'object' ? st.pools : null;
    if (!pools) return false;
    return Object.values(pools).some((x) => x && x.in_flight);
  }

  function scheduleWakePoll(delayMs = 2500) {
    if (isDocHidden()) {
      wakePollPaused = true;
      return;
    }
    if (wakePollTimer) return;
    wakePollPaused = false;
    wakePollTimer = setTimeout(() => {
      wakePollTimer = null;
      if (isDocHidden()) {
        wakePollPaused = true;
        return;
      }
      loadWakeState();
    }, delayMs);
  }

  function scheduleWakeRetry() {
    wakeFailCount += 1;
    if (wakeFailCount <= MAX_WAKE_POLL_FAILS) {
      scheduleWakePoll(Math.min(15000, 2500 * (2 ** (wakeFailCount - 1))));
    }
  }

  async function loadWakeState() {
    if (!getJson || wakeLoading || !loader.data || loader.data.error) return;
    if (isDocHidden()) {
      wakePollPaused = true;
      return;
    }
    wakeLoading = true;
    wakeResyncNeeded = false;
    const myRev = wakeRev;
    const prevInFlight = hasAnyWakeInFlight(wakeState);
    try {
      const res = await getJson('/api/quota/wake');
      if (myRev !== wakeRev || wakeToggleBusy.size > 0) {
        wakeResyncNeeded = true;
        return;
      }
      if (!res || typeof res !== 'object' || res.error || !res.pools) {
        if (prevInFlight) scheduleWakeRetry();
        return;
      }
      wakeFailCount = 0;
      wakePollPaused = false;
      const changed = JSON.stringify(res) !== JSON.stringify(wakeState);
      wakeState = res;
      const nowInFlight = hasAnyWakeInFlight(wakeState);
      if (nowInFlight) scheduleWakePoll();
      if (prevInFlight && !nowInFlight) {
        loader.load({ refresh: true, silent: true });
        if (onWakeComplete) onWakeComplete();
      } else if (changed && loader.data && !loader.data.error) {
        paint();
      }
    } catch {
      if (prevInFlight) scheduleWakeRetry();
    }
    finally {
      wakeLoading = false;
      if (wakeResyncNeeded && wakeToggleBusy.size === 0) {
        wakeResyncNeeded = false;
        loadWakeState();
      }
    }
  }

  async function toggleAutoWake(pk) {
    if (!pk || !postJson || wakeToggleBusy.has(pk)) return;
    const curAuto = Boolean(wakeState && wakeState.pools && wakeState.pools[pk] && wakeState.pools[pk].auto);
    wakeToggleBusy.add(pk);
    wakeRev += 1;
    setWakeNotice(pk, true, '');
    paint();
    try {
      const res = await postJson('/api/quota/wake/config', { pool: pk, auto: !curAuto });
      wakeRev += 1;
      if (res && res.wake && res.wake.pools) {
        const prevPools = wakeState && wakeState.pools ? wakeState.pools : {};
        const nextPools = { ...prevPools };
        if (Object.hasOwn(res.wake.pools, pk)) {
          nextPools[pk] = res.wake.pools[pk];
        }
        wakeState = { ...(wakeState || {}), ...res.wake, pools: nextPools };
        if (hasAnyWakeInFlight(wakeState)) scheduleWakePoll();
      }
      if (res && res.ok === false) {
        setWakeNotice(pk, false, getT()('wakeFail', res.message || ''));
      }
    } catch (err) {
      wakeRev += 1;
      setWakeNotice(pk, false, getT()('wakeFail', (err && err.message) || ''));
    } finally {
      wakeToggleBusy.delete(pk);
      paint();
      if (wakeToggleBusy.size === 0) {
        if (wakeLoading) wakeResyncNeeded = true;
        else {
          if (wakePollTimer) { clearTimeout(wakePollTimer); wakePollTimer = null; }
          loadWakeState();
        }
      }
    }
  }

  function scaleEntries(pk) {
    const hist = getHistoryData();
    if (cycleScale === 'cycle') return hist?.weekly_cycles?.[pk] || [];
    return hist?.quota_scales?.[pk]?.[cycleScale === 'day' ? 'daily' : 'weekly'] || [];
  }

  function poolElement(pk) {
    if (!pane || typeof pane.querySelectorAll !== 'function') return null;
    return [...pane.querySelectorAll('.wcy-pool')].find((el) => el.dataset.pool === pk) || null;
  }

  function poolRefValue(poolEl, pk) {
    const stageEl = poolEl?.querySelector('.cy-stage');
    const refAttr = Number(stageEl?.getAttribute('data-ref-val') || 0);
    if (Number.isFinite(refAttr) && refAttr > 0) return refAttr;
    const hist = getHistoryData();
    return hist?.quota_scales?.[pk]?.baseline_usd || hist?.weekly_value_usd?.[pk] || 0;
  }

  function closeDrill(pk, focus = true) {
    const key = drillState.get(pk)?.cycleKey;
    drillState.delete(pk);
    const poolEl = poolElement(pk);
    if (poolEl && poolEl.classList?.contains('is-drill')) {
      poolEl.classList.remove('is-drill');
      const drillEl = poolEl.querySelector('.cy-drill');
      const overEl = poolEl.querySelector('.cy-overview');
      if (drillEl) {
        drillEl.setAttribute('aria-hidden', 'true');
        if (typeof drillEl.setAttribute === 'function') drillEl.setAttribute('inert', '');
      }
      if (overEl) {
        overEl.setAttribute('aria-hidden', 'false');
        overEl.removeAttribute?.('inert');
      }
    } else if (loader.data || loader.error) {
      paint();
    }
    if (!focus) return;
    const bars = poolElement(pk)?.querySelectorAll('[data-cy-key]') || [];
    [...bars].find((b) => b.dataset.cyKey === key)?.focus();
  }

  function renderPoolDrillInPlace(poolEl, pk, cy, state, { animate = false } = {}) {
    const stageEl = poolEl?.querySelector('.cy-stage');
    const drillEl = poolEl?.querySelector('.cy-drill');
    const overEl = poolEl?.querySelector('.cy-overview');
    const metaEl = poolEl?.querySelector('.wcy-pool-meta') || poolEl?.querySelector('.wcy-pool-head');
    if (!stageEl || !drillEl) {
      paint();
      return;
    }
    const refVal = poolRefValue(poolEl, pk);
    const t = getT();
    const lang = getLang();
    if (state.ox) {
      if (stageEl.style && typeof stageEl.style.setProperty === 'function') {
        stageEl.style.setProperty('--ox', state.ox);
      } else {
        stageEl.setAttribute('style', `--ox:${state.ox}`);
      }
    }
    drillEl.innerHTML = renderCycleDrillHtml(cy, refVal, state.activeIdx, t, lang, state.drillScale);
    drillEl.setAttribute('aria-hidden', 'false');
    drillEl.removeAttribute?.('inert');
    if (overEl) {
      overEl.setAttribute('aria-hidden', 'true');
      overEl.setAttribute?.('inert', '');
    }
    if (metaEl) {
      const nextHeadHtml = renderDrillHeaderHtml(cy, refVal, t, state.drillScale, lang);
      metaEl.innerHTML = `${metaEl.innerHTML.replace(/<div class="wcy-head-drill\b[\s\S]*$/i, '')}${nextHeadHtml}`;
    }
    if (animate && !poolEl.classList.contains('is-drill')) {
      void drillEl.offsetWidth; // flush pre-transition scaleX(.18) frame so origin-aware bloom animates cleanly
      poolEl.classList.add('is-drill');
    }
  }

  function openDrill(bar) {
    const { cyPool: pk, cyKey: cycleKey, cyOx: ox } = bar.dataset;
    if (!pk || !cycleKey) return;
    const poolEl = bar.closest('.wcy-pool') || poolElement(pk);
    const cur = drillState.get(pk);
    if (poolEl?.classList?.contains('is-drill') && cur && cur.cycleKey === cycleKey) {
      closeDrill(pk);
      return;
    }
    const cy = scaleEntries(pk).find((c) => cycleKeyOf(c) === cycleKey);
    if (!cy) return;
    const activeIdx = pickDefaultSegIndex(drillBars(cy, 'segment'));
    const state = { cycleKey, ox: ox || '50%', drillScale: 'segment', activeIdx };
    drillState.set(pk, state);
    if (poolEl) {
      renderPoolDrillInPlace(poolEl, pk, cy, state, { animate: true });
    } else {
      paint();
    }
    poolElement(pk)?.querySelector('[data-cy-back]')?.focus();
  }

  function paint() {
    const html = renderQuotaHtml({
      data: loader.data,
      historyData: getHistoryData(),
      error: loader.error,
      openKeys,
      cyclePeriod,
      cycleScale,
      activeDrills: drillState,
      wakeState,
      wakeToggleBusy,
      wakeNotices,
      t: getT(),
      lang: getLang(),
    });
    keepScroll(() => { pane.innerHTML = html; });
  }

  function setCyclePeriod(k, focusBtn = false) {
    if (!CYCLE_PERIODS.includes(k) || k === cyclePeriod) return;
    drillState.clear();
    cyclePeriod = k;
    if (store) store.set('ctx.cyclePeriod', k);
    if (loader.data || loader.error) paint();
    if (focusBtn) {
      const btn = pane.querySelector(`.pill[data-qperiod="${k}"]`);
      if (btn) btn.focus();
    }
  }

  function setCycleScale(k, focusBtn = false) {
    if (!CYCLE_SCALES.includes(k) || k === cycleScale) return;
    cycleScale = k;
    drillState.clear();
    store?.set('ctx.cycleScale', k);
    if (loader.data || loader.error) paint();
    if (focusBtn) pane.querySelector(`[data-qscale="${k}"]`)?.focus();
  }

  if (pane && typeof pane.addEventListener === 'function') {
    pane.addEventListener('click', (e) => {
      const wakeToggle = e.target && e.target.closest ? e.target.closest('[data-wake-toggle]') : null;
      if (wakeToggle) {
        const pk = wakeToggle.getAttribute('data-wake-toggle') || '';
        if (pk) toggleAutoWake(pk);
        return;
      }
      const backBtn = e.target && e.target.closest ? e.target.closest('[data-cy-back]') : null;
      if (backBtn) {
        const poolEl = backBtn.closest('.wcy-pool');
        const pk = poolEl ? (poolEl.getAttribute('data-pool') || '') : '';
        if (pk) closeDrill(pk);
        return;
      }
      const toggle = e.target.closest?.('[data-drill-scale]');
      if (toggle) {
        const poolEl = toggle.closest('.wcy-pool');
        const pk = poolEl?.dataset.pool;
        const state = drillState.get(pk);
        const nextScale = toggle.dataset.drillScale;
        if (!state || !DRILL_SCALES.includes(nextScale) || state.drillScale === nextScale) return;
        state.drillScale = nextScale;
        const cy = scaleEntries(pk).find((c) => cycleKeyOf(c) === state.cycleKey);
        state.activeIdx = cy ? pickDefaultSegIndex(drillBars(cy, nextScale)) : -1;
        if (poolEl && cy) {
          renderPoolDrillInPlace(poolEl, pk, cy, state, { animate: false });
        } else {
          paint();
        }
        poolElement(pk)?.querySelector(`[data-drill-scale="${nextScale}"]`)?.focus();
        return;
      }
      const bar = e.target.closest?.('[data-cy-key]');
      if (bar) openDrill(bar);
      else inspect(e);
    });

    pane.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        for (const pk of [...drillState.keys()]) closeDrill(pk);
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        const bar = e.target.closest?.('[data-cy-key]');
        if (bar) {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          openDrill(bar);
        }
      }
    });

    const inspect = (e) => {
      const poolEl = e.target.closest?.('.wcy-pool');
      const pk = poolEl?.dataset.pool;
      if (!pk) return;
      const bar = e.target.closest?.('.sbar');
      if (!bar) return;
      const chart = bar.closest('.cy-overview, .cy-drill');
      if (!chart) return;
      const idx = Number(bar.dataset.segIdx);
      const entries = scaleEntries(pk);
      const state = chart.classList.contains('cy-drill') ? drillState.get(pk) : null;
      const barKey = bar.dataset.barKey || bar.dataset.cyKey;
      const item = state
        ? drillBars(entries.find((s) => cycleKeyOf(s) === state.cycleKey), state.drillScale)[idx]
        : (barKey ? entries.find((s) => cycleKeyOf(s) === barKey) : entries[idx]);
      if (!item) return;
      if (state) state.activeIdx = idx;
      chart.querySelector('.sbar.is-active')?.classList.remove('is-active');
      bar.classList.add('is-active');
      const foot = chart.querySelector('.seg-foot');
      if (foot) {
        foot.innerHTML = renderSegmentFootHtml(item, 0, getT(), getLang(), bar.classList.contains('is-capped'));
      }
    };
    pane.addEventListener('mouseover', inspect);
    pane.addEventListener('focusin', inspect);
  }

  const loader = makeLoader('/api/quota', QUOTA_STALE_MS, {
    getJson,
    onBusyChange,
    paint: () => {
      paint();
      if (!wakePollTimer) loadWakeState();
      if (onDataChange) onDataChange();
    },
    keyOf: quotaKey,
    onMeta: (d) => {
      const t = getT();
      const lang = getLang();
      setMeta('quota', quotaMetaHtml(d, { t, lang }), d && d.fetched_at ? t('fetchedAt', fmtTime(d.fetched_at, true, lang)) : '');
      if (hasAnyWakeInFlight(wakeState) && !wakePollTimer && !wakeLoading) {
        if (isDocHidden()) wakePollPaused = true;
        else loadWakeState();
      }
    },
    onSilent: () => {
      paint();
      if (!wakePollTimer) loadWakeState();
      if (onDataChange) onDataChange();
    },
  });

  function scheduleResetRefresh() {
    if (resetTimer) return;
    resetTimer = setTimeout(() => {
      resetTimer = null;
      if (getTab() === 'quota' && !isDocHidden()) {
        resetPendingOnVisible = false;
        loader.load({ refresh: true, silent: true });
      } else {
        resetPendingOnVisible = true;
      }
    }, RESET_RETRY_MS);
  }

  function tickCountdowns() {
    if (getTab() !== 'quota' || isDocHidden()) return;
    const now = Date.now();
    const t = getT();
    const lang = getLang();
    pane.querySelectorAll('[data-reset]').forEach((el) => {
      const iso = el.getAttribute('data-reset');
      if (!iso) return;
      el.textContent = resetText(iso, t, lang, now);
      const d = parseDate(iso);
      if (d && d.getTime() <= now && !resetFired.has(iso)) {
        resetFired.add(iso);
        if (resetFired.size > 32) resetFired.delete(resetFired.keys().next().value);
        scheduleResetRefresh();
      }
    });
  }

  function onVisible() {
    if (isDocHidden()) return;
    if ((wakePollPaused || hasAnyWakeInFlight(wakeState)) && !wakePollTimer && !wakeLoading) {
      loadWakeState();
    }
    if (resetPendingOnVisible && getTab() === 'quota') {
      resetPendingOnVisible = false;
      loader.load({ refresh: true, silent: true });
    }
  }

  return {
    loader,
    paint,
    tickCountdowns,
    onVisible,
    getCycleScale: () => cycleScale,
    setCycleScale,
    getCyclePeriod: () => cyclePeriod,
    setCyclePeriod,
  };
}
