// History & agy-hub subagent cleanup view, pure renderers, and controller for Agy Lens.
// renderCleanupBodyHtml, renderCleanupViewHtml, and fmtBytes are pure Node-runnable helpers.

import {
  CHEV,
  CLEANUP_SORTS,
  CLOSE_ICON,
  SOURCE_FILTERS,
  errorBox,
  esc,
  fmtAgo,
  fmtInt,
  num,
  tsOf,
} from '../format.js';
import { createTranslator } from '../i18n.js';

export const CLEANUP_ICON = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.5h11"/><path d="M6 2.5h4"/><path d="M4.5 4.5l.7 8.2a1 1 0 0 0 1 .9h3.6a1 1 0 0 0 1-.9l.7-8.2"/><path d="M6.7 7.2v4"/><path d="M9.3 7.2v4"/></svg>';

const OUTSIDE_PROJECT = 'outside-of-project';
const DEFAULT_LIMIT = 16;
const PAGE_STEP = 32;
const PRESET_KEYS = [
  ['d7', 'cleanupPreset7d'],
  ['d30', 'cleanupPreset30d'],
  ['d90', 'cleanupPreset90d'],
  ['keep10', 'cleanupPresetKeep10'],
];

export function fmtBytes(bytes) {
  const n = num(bytes);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function projectKeyOf(c) {
  return c && c.project_id ? String(c.project_id) : OUTSIDE_PROJECT;
}

function projectOptionsFromSummary(summary, t) {
  const map = new Map();
  for (const c of (summary && summary.conversations) || []) {
    if (!c) continue;
    const key = projectKeyOf(c);
    const label = c.project_name ? String(c.project_name) : t('outsideProject');
    let g = map.get(key);
    if (!g) {
      g = { key, label, bytes: 0, count: 0, outside: key === OUTSIDE_PROJECT && !c.project_name };
      map.set(key, g);
    }
    if (c.project_name) {
      g.label = String(c.project_name);
      g.outside = false;
    }
    g.bytes += num(c.total_bytes);
    g.count += 1;
  }
  return Array.from(map.values()).sort((a, b) => {
    if (a.outside !== b.outside) return a.outside ? 1 : -1;
    return (b.bytes - a.bytes) || a.label.localeCompare(b.label);
  });
}

function hasCleanupCliSources(summary) {
  return ((summary && summary.conversations) || []).some((c) => c && c.source && c.source !== 'desktop');
}

function matchesCleanupQuery(c, q) {
  if (!q) return true;
  if (String(c.title || '').toLowerCase().includes(q)) return true;
  if (String(c.project_name || '').toLowerCase().includes(q)) return true;
  if (String(c.id || '').toLowerCase().includes(q)) return true;
  return false;
}

function filterAndSortConversations(state) {
  const all = Array.isArray(state && state.summary && state.summary.conversations)
    ? state.summary.conversations
    : [];
  const hasCli = hasCleanupCliSources(state.summary);
  const srcFilter = hasCli && SOURCE_FILTERS.includes(state.sourceFilter) ? state.sourceFilter : 'all';
  const projFilter = state.projectFilter || 'all';
  const q = String(state.searchQuery || '').trim().toLowerCase();
  const sortKey = CLEANUP_SORTS.includes(state.sort) ? state.sort : 'recent';

  const filtered = all.filter((c) => {
    if (!c || !c.id) return false;
    if (srcFilter !== 'all' && (c.source || 'desktop') !== srcFilter) return false;
    if (projFilter !== 'all' && projectKeyOf(c) !== projFilter) return false;
    return matchesCleanupQuery(c, q);
  });

  filtered.sort((a, b) => {
    if (sortKey === 'size') {
      return (num(b.total_bytes) - num(a.total_bytes))
        || (tsOf(b.last_at) - tsOf(a.last_at))
        || String(a.id).localeCompare(String(b.id));
    }
    return (tsOf(b.last_at) - tsOf(a.last_at))
      || (num(b.total_bytes) - num(a.total_bytes))
      || String(a.id).localeCompare(String(b.id));
  });

  return filtered;
}

function optionsSummaryText(state, t) {
  const bits = [];
  if (state.includeAgyHub) bits.push(t('cleanupOptHubShort'));
  if ((state.includeAgyHub || state.includeOrphanHubRuns) && state.includeBackendSessions) {
    bits.push(t('cleanupOptBackendShort'));
  }
  bits.push(state.purgeUsageLedger ? t('cleanupOptLedgerPurgeShort') : t('cleanupOptLedgerKeepShort'));
  return bits.join(' · ');
}

function optionSwitchRowHtml({ key, label, sub, checked, disabled }) {
  return `<div class="cleanup-opt-row${disabled ? ' is-disabled' : ''}">
    <div class="cleanup-opt-copy">
      <div class="cleanup-opt-lbl">${esc(label)}</div>
      <div class="cleanup-opt-sub">${esc(sub)}</div>
    </div>
    <button type="button" class="wake-toggle cleanup-switch" role="switch" aria-checked="${Boolean(checked)}" aria-label="${esc(label)}" data-cleanup-opt="${key}"${disabled ? ' disabled' : ''}>
      <i class="switch-track" aria-hidden="true"></i>
    </button>
  </div>`;
}

function renderCleanupNoticeHtml(state, { t = createTranslator('en'), lang = 'en' } = {}) {
  if (!state.result) return '';
  const r = state.result;
  const dismissBtn = `<button type="button" class="update-dismiss" data-cleanup-dismiss-result aria-label="${esc(t('cleanupDismiss'))}" title="${esc(t('cleanupDismiss'))}">${CLOSE_ICON}</button>`;
  if (!r.ok) {
    return `<div class="cleanup-notice err" role="status"><div class="cleanup-notice-copy"><div>${esc(r.message || r.error || t('requestFailed'))}</div></div>${dismissBtn}</div>`;
  }
  const skipped = (r.skipped_conversations?.length || 0) + (r.skipped_hub_runs?.length || 0);
  const failed = r.failed_conversations?.length || 0;
  const msg = t(
    'cleanupDoneLine',
    fmtInt(r.deleted_conversations?.length || 0, lang),
    fmtInt(r.deleted_hub_runs?.length || 0, lang),
    fmtInt(r.deleted_backend_sessions?.length || 0, lang),
    fmtBytes(r.freed_bytes || 0),
  );
  const extra = [];
  if (skipped > 0) extra.push(t('cleanupDoneSkipped', fmtInt(skipped, lang)));
  if (failed > 0) extra.push(t('cleanupDoneFailed', fmtInt(failed, lang), r.failed_conversations[0]?.message || ''));
  return `<div class="cleanup-notice ${failed > 0 ? 'warn' : 'ok'}" role="status">
        <div class="cleanup-notice-copy"><div>${esc(msg)}</div>${extra.length ? `<div class="cleanup-notice-sub">${esc(extra.join(' · '))}</div>` : ''}</div>
        ${dismissBtn}
      </div>`;
}

function formatCleanupSummaryText(state, { t = createTranslator('en'), lang = 'en' } = {}, filteredOverride = null) {
  const summary = state.summary || { conversations: [], orphans: { count: 0, protected_count: 0, total_bytes: 0, items: [] } };
  let filtered = filteredOverride;
  if (!filtered) {
    const projOpts = projectOptionsFromSummary(summary, t);
    const projFilter = projOpts.some((p) => p.key === state.projectFilter) ? state.projectFilter : 'all';
    const activeState = projFilter === state.projectFilter ? state : { ...state, projectFilter: 'all' };
    filtered = filterAndSortConversations(activeState);
  }
  if (!filtered.length) return '';

  const selectedSet = state.selectedIds instanceof Set ? state.selectedIds : new Set();
  let totalBytes = 0;
  let totalHubRuns = 0;
  let visibleSelectedCount = 0;
  for (const c of filtered) {
    totalBytes += num(c.total_bytes);
    totalHubRuns += num(c.agy_hub_runs);
    if (!c.is_current && selectedSet.has(c.id)) visibleSelectedCount += 1;
  }

  const orphans = summary.orphans || { count: 0, protected_count: 0, total_bytes: 0, items: [] };
  const totalSelectedCount = selectedSet.size + (state.includeOrphanHubRuns && orphans.count > 0 ? 1 : 0);
  const summaryBits = [t('cleanupSummaryLine', fmtInt(filtered.length, lang), fmtBytes(totalBytes), fmtInt(totalHubRuns, lang))];
  if (visibleSelectedCount > 0 || totalSelectedCount > 0) {
    summaryBits.push(t('cleanupSummarySelected', fmtInt(selectedSet.size + (state.includeOrphanHubRuns && orphans.count > 0 ? orphans.count : 0), lang)));
  }
  return summaryBits.join(' · ');
}

function renderCleanupDockInnerHtml(state, { t = createTranslator('en'), lang = 'en' } = {}) {
  const summary = state.summary || { conversations: [], orphans: { count: 0, protected_count: 0, total_bytes: 0, items: [] } };
  const orphans = summary.orphans || { count: 0, protected_count: 0, total_bytes: 0, items: [] };
  const selectedSet = state.selectedIds instanceof Set ? state.selectedIds : new Set();
  const hasSelection = selectedSet.size > 0 || (state.includeOrphanHubRuns && orphans.count > 0);
  const pv = state.preview;
  let dockNote = `<span class="cleanup-dock-msg dim">${esc(t('cleanupSelectHint'))}</span>`;
  let freedLabel = '';
  if (hasSelection) {
    if (state.previewLoading) {
      dockNote = `<span class="cleanup-dock-msg dim"><span class="spin"></span>${esc(t('cleanupPreviewing'))}</span>`;
    } else if (pv && pv.ok) {
      const convCount = num(pv.conversations && pv.conversations.live_count);
      const hubCount = num(pv.agy_hub && pv.agy_hub.deletable_runs_count);
      const sessCount = num(pv.agy_hub && pv.agy_hub.backend_sessions_count);
      const skipCount = num(pv.conversations && pv.conversations.protected_count) + num(pv.agy_hub && pv.agy_hub.protected_runs_count);
      freedLabel = fmtBytes(pv.total_freed_bytes);
      const line = t('cleanupPreviewCompact', fmtInt(convCount, lang), fmtInt(hubCount, lang), fmtInt(sessCount, lang), freedLabel);
      const skipNote = skipCount > 0 ? `<div class="cleanup-skip-note">${esc(t('cleanupPreviewProtected', fmtInt(skipCount, lang)))}</div>` : '';
      dockNote = `<div class="cleanup-dock-msg num"><div>${esc(line)}</div>${skipNote}</div>`;
    }
  }

  let dockActs;
  if (state.confirming) {
    dockActs = `<div class="cleanup-dock-acts">
      <span class="cleanup-confirm-ask">${esc(t('cleanupConfirmAsk'))}</span>
      <button type="button" data-cleanup-cancel-confirm${state.executing ? ' disabled' : ''}>${esc(t('cleanupCancel'))}</button>
      <button type="button" class="cleanup-danger-btn" data-cleanup-confirm-exec${state.executing ? ' disabled' : ''}>${state.executing ? `<span class="spin"></span>${esc(t('cleanupExecuting'))}` : esc(t('cleanupConfirmExecute'))}</button>
    </div>`;
  } else {
    const clearBtn = hasSelection
      ? `<button type="button" class="fchip" data-cleanup-preset="none"${state.executing ? ' disabled' : ''}>${esc(t('cleanupPresetNone'))}</button>`
      : '';
    const runText = freedLabel ? t('cleanupRunBtnWithSize', freedLabel) : t('cleanupRunBtn');
    dockActs = `<div class="cleanup-dock-acts">
      ${clearBtn}
      <button type="button" class="cleanup-danger-btn" data-cleanup-start-confirm${!hasSelection || state.previewLoading || state.executing ? ' disabled' : ''}>${esc(runText)}</button>
    </div>`;
  }

  return `${dockNote}${dockActs}`;
}

export function renderCleanupBodyHtml(state, { openKeys = new Set(), t = createTranslator('en'), lang = 'en' } = {}) {
  const summary = state.summary || { conversations: [], orphans: { count: 0, protected_count: 0, total_bytes: 0, items: [] } };
  const allConvs = Array.isArray(summary.conversations) ? summary.conversations : [];
  const hasCli = hasCleanupCliSources(summary);
  const sortKey = CLEANUP_SORTS.includes(state.sort) ? state.sort : 'recent';
  const srcFilter = hasCli && SOURCE_FILTERS.includes(state.sourceFilter) ? state.sourceFilter : 'all';
  const projOpts = projectOptionsFromSummary(summary, t);
  const projFilter = projOpts.some((p) => p.key === state.projectFilter) ? state.projectFilter : 'all';
  const activeState = projFilter === state.projectFilter ? state : { ...state, projectFilter: 'all' };

  const sortBtns = CLEANUP_SORTS.map((k) => (
    `<button class="fchip" type="button" data-csort="${k}" aria-pressed="${k === sortKey}"${state.executing ? ' disabled' : ''}>${esc(t('cleanupSorts')[k])}</button>`
  )).join('');
  const srcBtns = hasCli
    ? `<div class="fgroup">${SOURCE_FILTERS.map((k) => (
      `<button class="fchip" type="button" data-csource="${k}" aria-pressed="${k === srcFilter}"${state.executing ? ' disabled' : ''}>${esc(t('sourceFilters')[k])}</button>`
    )).join('')}</div>`
    : '';
  const filterRow1 = `<div class="filters"><div class="fgroup">${sortBtns}</div>${srcBtns}</div>`;

  const presetBtns = PRESET_KEYS.map(([k, i18nKey]) => (
    `<button class="fchip" type="button" data-cleanup-preset="${k}" aria-pressed="${state.activePreset === k}"${state.executing ? ' disabled' : ''}>${esc(t(i18nKey))}</button>`
  )).join('');
  const bulkBtns = `<div class="fgroup">
    <button class="fchip" type="button" data-cleanup-preset="all"${state.executing ? ' disabled' : ''}>${esc(t('cleanupPresetAll'))}</button>
    <button class="fchip" type="button" data-cleanup-preset="none"${state.executing ? ' disabled' : ''}>${esc(t('cleanupPresetNone'))}</button>
  </div>`;
  const filterRow2 = `<div class="filters cleanup-presets-row"><div class="fgroup">${presetBtns}</div>${bulkBtns}</div>`;

  const projBar = projOpts.length >= 2
    ? `<div class="filters proj-filters">
        <button class="fchip" type="button" data-cproj="all" aria-pressed="${projFilter === 'all'}"${state.executing ? ' disabled' : ''}>${esc(t('allProjects'))}</button>
        ${projOpts.map((p) => `<button class="fchip proj-chip" type="button" data-cproj="${esc(p.key)}" aria-pressed="${p.key === projFilter}" title="${esc(p.label)}"${state.executing ? ' disabled' : ''}>${esc(p.label)}</button>`).join('')}
      </div>`
    : '';

  const optsOpen = Boolean(openKeys && openKeys.has('cleanup:opts'));
  const backendDisabled = state.executing || (!state.includeAgyHub && !state.includeOrphanHubRuns);
  const optsHtml = `<details class="cleanup-opts" data-key="cleanup:opts"${optsOpen ? ' open' : ''}>
    <summary class="cleanup-opts-sum">${CHEV}<span>${esc(t('cleanupOptsTitle'))}</span><span class="cleanup-opts-val ellipsis">${esc(optionsSummaryText(state, t))}</span></summary>
    <div class="cleanup-opts-body">
      ${optionSwitchRowHtml({
    key: 'includeAgyHub',
    label: t('cleanupOptHubLabel'),
    sub: t('cleanupOptHubSub'),
    checked: state.includeAgyHub,
    disabled: state.executing,
  })}
      ${optionSwitchRowHtml({
    key: 'includeBackendSessions',
    label: t('cleanupOptBackendLabel'),
    sub: t('cleanupOptBackendSub'),
    checked: state.includeBackendSessions,
    disabled: backendDisabled,
  })}
      ${optionSwitchRowHtml({
    key: 'purgeUsageLedger',
    label: t('cleanupOptLedgerLabel'),
    sub: t('cleanupOptLedgerSub'),
    checked: state.purgeUsageLedger,
    disabled: state.executing,
  })}
    </div>
  </details>`;

  const noticeInner = renderCleanupNoticeHtml(state, { t, lang });
  const noticeHtml = `<div id="cleanup-notice"${noticeInner ? '' : ' hidden'}>${noticeInner}</div>`;

  const filtered = filterAndSortConversations(activeState);
  const selectedSet = state.selectedIds instanceof Set ? state.selectedIds : new Set();
  const limit = Math.max(DEFAULT_LIMIT, num(state.limit) || DEFAULT_LIMIT);
  const orphans = summary.orphans || { count: 0, protected_count: 0, total_bytes: 0, items: [] };
  const summaryText = formatCleanupSummaryText(activeState, { t, lang }, filtered);
  const summaryLine = `<div id="cleanup-summary" class="summary num"${summaryText ? '' : ' hidden'}>${esc(summaryText)}</div>`;

  let orphanHtml = '';
  if (orphans.count > 0 || orphans.protected_count > 0) {
    const orphanItems = Array.isArray(orphans.items) ? orphans.items : [];
    const orphanOpen = Boolean(openKeys && openKeys.has('cleanup:orphans'));
    const orphanRows = orphanItems.slice(0, 50).map((o) => (
      `<li><span class="ellipsis" title="${esc(o.title || o.run_id)}">${esc(o.title || o.run_id)}</span><span class="num dim">${esc(o.backend)} · ${esc(fmtBytes(o.bytes))}${o.running ? ` · ${esc(t('cleanupRunning'))}` : ''}</span></li>`
    )).join('');
    const moreOrphans = orphans.count > 50 ? `<p class="note">${esc(t('cleanupMoreOrphans', orphans.count - 50))}</p>` : '';
    orphanHtml = `<div class="cleanup-orphan">
      <label class="cleanup-orphan-head">
        <input type="checkbox" class="chk" data-cleanup-orphans${state.includeOrphanHubRuns ? ' checked' : ''}${orphans.count === 0 || state.executing ? ' disabled' : ''}>
        <span class="cleanup-orphan-copy">
          <span class="cleanup-orphan-top">
            <span class="cleanup-orphan-title">${esc(t('cleanupOrphanTitle', fmtInt(orphans.count, lang)))}</span>
            <span class="cleanup-row-size num">${esc(fmtBytes(orphans.total_bytes))}</span>
          </span>
          <span class="cleanup-orphan-desc">${esc(t('cleanupOrphanDesc', fmtBytes(orphans.total_bytes), fmtInt(orphans.backend_sessions_count || 0, lang)))}</span>
        </span>
      </label>
      ${orphanItems.length ? `<details class="more cleanup-orphan-more" data-key="cleanup:orphans"${orphanOpen ? ' open' : ''}><summary>${CHEV}<span>${esc(t('cleanupOrphanInspect'))}</span></summary><ul class="mini">${orphanRows}</ul>${moreOrphans}</details>` : ''}
    </div>`;
  }

  let listHtml = '';
  if (!filtered.length) {
    listHtml = `<p class="empty">${esc(allConvs.length ? t('cleanupNoMatches') : t('cleanupNoConvs'))}</p>`;
  } else {
    const rows = filtered.slice(0, limit).map((c) => {
      const checked = !c.is_current && selectedSet.has(c.id);
      const title = c.title ? String(c.title) : `${t('untitled')} · ${String(c.id).slice(0, 8)}`;
      const curBadge = c.is_current ? `<span class="sub-badge is-cur">${esc(t('cleanupCurrentTag'))}</span>` : '';
      const metaLeft = [
        projFilter === 'all' ? (c.project_name || t('outsideProject')) : '',
        c.source ? (t('sourceNames')[c.source] || c.source) : '',
        c.last_at ? fmtAgo(c.last_at, lang) : '',
      ].filter(Boolean).join(' · ');
      const metaRightBits = [];
      if (num(c.agy_hub_runs) > 0) metaRightBits.push(t('cleanupHubTag', fmtInt(c.agy_hub_runs, lang)));
      if (num(c.subagents) > 0) metaRightBits.push(t('cleanupSubTag', fmtInt(c.subagents, lang)));
      if (num(c.agy_hub_running) > 0) metaRightBits.push(t('cleanupRunning'));
      const metaRight = metaRightBits.join(' · ');
      return `<li class="cleanup-item${c.is_current ? ' is-current' : ''}${checked ? ' is-selected' : ''}">
        <label class="cleanup-row">
          <div class="cleanup-row-top">
            <input type="checkbox" class="chk" data-cleanup-conv-id="${esc(c.id)}"${checked ? ' checked' : ''}${c.is_current || state.executing ? ' disabled' : ''}>
            <span class="conv-title-wrap"><span class="conv-title ellipsis" title="${esc(title)}">${esc(title)}</span>${curBadge}</span>
            <span class="conv-val num">${esc(fmtBytes(c.total_bytes))}</span>
          </div>
          <div class="conv-meta cleanup-row-meta"><span class="ellipsis">${esc(metaLeft)}</span>${metaRight ? `<span class="num">${esc(metaRight)}</span>` : ''}</div>
        </label>
      </li>`;
    }).join('');
    const rest = filtered.length - limit;
    const more = rest > 0
      ? `<button type="button" class="quiet-btn" data-cleanup-more>${CHEV}<span>${esc(t('moreConvs', Math.min(rest, PAGE_STEP)))}</span></button>`
      : '';
    listHtml = `<ul class="conv-list cleanup-list">${rows}</ul>${more}`;
  }

  const dock = `<div id="cleanup-dock" class="cleanup-dock">${renderCleanupDockInnerHtml(state, { t, lang })}</div>`;
  return `${filterRow1}${filterRow2}${projBar}${optsHtml}${noticeHtml}${summaryLine}${orphanHtml}${listHtml}${dock}`;
}

export function renderCleanupViewHtml(state, { openKeys = new Set(), t = createTranslator('en'), lang = 'en' } = {}) {
  if (state.loading) {
    return `<p class="empty"><span class="spin"></span>${esc(t('cleanupScanning'))}</p>`;
  }
  if (state.error) {
    return `${errorBox(t('requestFailed'), state.error)}<div class="guide-acts"><button type="button" class="guide-btn" data-cleanup-reload>${esc(t('retry'))}</button></div>`;
  }
  const search = `<div class="search-box">
    <input id="cleanup-search" class="search-input" type="search" value="${esc(state.searchQuery || '')}" placeholder="${esc(t('cleanupSearchPlaceholder'))}" aria-label="${esc(t('cleanupSearchPlaceholder'))}" autocomplete="off"${state.executing ? ' disabled' : ''}>
    <button id="cleanup-search-clear" class="search-clear" type="button" title="${esc(t('clearSearch'))}" aria-label="${esc(t('clearSearch'))}"${state.searchQuery ? '' : ' hidden'}>${CLOSE_ICON}</button>
  </div>`;
  return `${search}<div id="cleanup-body">${renderCleanupBodyHtml(state, { openKeys, t, lang })}</div>`;
}

export function createCleanupController({
  pane,
  openKeys,
  getHistoryView,
  getConversationId = () => '',
  getJson,
  postJson = null,
  getT,
  getLang,
  keepScroll,
  onNeedFullPaint,
  onBusyChange = null,
  onCleaned = null,
}) {
  const state = {
    loading: false,
    loaded: false,
    error: '',
    summary: null,
    selectedIds: new Set(),
    projectFilter: 'all',
    sourceFilter: 'all',
    sort: 'recent',
    searchQuery: '',
    activePreset: '',
    limit: DEFAULT_LIMIT,
    includeAgyHub: true,
    includeBackendSessions: true,
    includeOrphanHubRuns: false,
    purgeUsageLedger: false,
    preview: null,
    previewLoading: false,
    confirming: false,
    executing: false,
    result: null,
  };

  let previewTimer = null;
  let previewSeq = 0;
  let summarySeq = 0;

  function renderHtml() {
    return renderCleanupViewHtml(state, { openKeys, t: getT(), lang: getLang() });
  }

  function refreshView() {
    if (getHistoryView() !== 'cleanup') return;
    if (typeof onNeedFullPaint === 'function') onNeedFullPaint();
  }

  function updateBody() {
    if (getHistoryView() !== 'cleanup') return;
    const body = pane && pane.querySelector ? pane.querySelector('#cleanup-body') : null;
    if (!body) {
      refreshView();
      return;
    }
    keepScroll(() => {
      body.innerHTML = renderCleanupBodyHtml(state, { openKeys, t: getT(), lang: getLang() });
    });
    const clr = pane.querySelector('#cleanup-search-clear');
    if (clr) clr.hidden = !state.searchQuery;
  }

  function hasActiveSelection() {
    const orphansCount = state.summary?.orphans?.count || 0;
    return state.selectedIds.size > 0 || (state.includeOrphanHubRuns && orphansCount > 0);
  }

  function syncNotice() {
    const el = pane && pane.querySelector ? pane.querySelector('#cleanup-notice') : null;
    if (!el) return false;
    const html = renderCleanupNoticeHtml(state, { t: getT(), lang: getLang() });
    el.innerHTML = html;
    el.hidden = !html;
    return true;
  }

  function syncSummary() {
    const el = pane && pane.querySelector ? pane.querySelector('#cleanup-summary') : null;
    if (!el) return false;
    const text = formatCleanupSummaryText(state, { t: getT(), lang: getLang() });
    el.textContent = text;
    el.hidden = !text;
    return true;
  }

  function syncDock() {
    const el = pane && pane.querySelector ? pane.querySelector('#cleanup-dock') : null;
    if (!el) return false;
    keepScroll(() => {
      el.innerHTML = renderCleanupDockInnerHtml(state, { t: getT(), lang: getLang() });
    });
    return true;
  }

  function syncOptions() {
    const opts = pane && pane.querySelector ? pane.querySelector('.cleanup-opts') : null;
    if (!opts) return;
    const valEl = opts.querySelector ? opts.querySelector('.cleanup-opts-val') : null;
    if (valEl) valEl.textContent = optionsSummaryText(state, getT());
    const backendDisabled = state.executing || (!state.includeAgyHub && !state.includeOrphanHubRuns);
    if (opts.querySelectorAll) {
      opts.querySelectorAll('[data-cleanup-opt]').forEach((btn) => {
        const key = btn.getAttribute('data-cleanup-opt');
        if (!key || !Object.hasOwn(state, key)) return;
        const disabled = key === 'includeBackendSessions' ? backendDisabled : Boolean(state.executing);
        btn.setAttribute('aria-checked', String(Boolean(state[key])));
        btn.disabled = disabled;
        const row = btn.closest ? btn.closest('.cleanup-opt-row') : null;
        if (row && row.classList) row.classList.toggle('is-disabled', disabled);
      });
    }
  }

  function syncPresets() {
    if (!pane || !pane.querySelectorAll) return;
    const presetSet = new Set(PRESET_KEYS.map(([k]) => k));
    pane.querySelectorAll('[data-cleanup-preset]').forEach((btn) => {
      const key = btn.getAttribute('data-cleanup-preset');
      if (key && presetSet.has(key)) {
        btn.setAttribute('aria-pressed', String(state.activePreset === key));
      }
    });
  }

  function syncSelectionRows({ targetCheckbox = null } = {}) {
    if (targetCheckbox) {
      const id = targetCheckbox.getAttribute ? targetCheckbox.getAttribute('data-cleanup-conv-id') : '';
      const item = targetCheckbox.closest ? targetCheckbox.closest('.cleanup-item') : null;
      if (item && item.classList && id) {
        item.classList.toggle('is-selected', state.selectedIds.has(id));
      }
      return;
    }
    if (!pane) return;
    if (pane.querySelectorAll) {
      pane.querySelectorAll('[data-cleanup-conv-id]').forEach((chk) => {
        const id = chk.getAttribute('data-cleanup-conv-id');
        if (!id) return;
        const checked = state.selectedIds.has(id) && !chk.disabled;
        chk.checked = checked;
        const item = chk.closest ? chk.closest('.cleanup-item') : null;
        if (item && item.classList) item.classList.toggle('is-selected', checked);
      });
    }
    const orphanChk = pane.querySelector ? pane.querySelector('[data-cleanup-orphans]') : null;
    if (orphanChk) orphanChk.checked = Boolean(state.includeOrphanHubRuns);
  }

  function syncPreviewSlots() {
    if (getHistoryView() !== 'cleanup') return;
    const dockOk = syncDock();
    syncNotice();
    if (!dockOk && pane && pane.querySelector && pane.querySelector('#cleanup-body')) {
      updateBody();
    }
  }

  function syncSelectionUi({ targetCheckbox = null, includeOptions = false } = {}) {
    if (getHistoryView() !== 'cleanup') return;
    const body = pane && pane.querySelector ? pane.querySelector('#cleanup-body') : null;
    if (!body) {
      refreshView();
      return;
    }
    syncSelectionRows({ targetCheckbox });
    syncPresets();
    if (includeOptions) syncOptions();
    const summaryOk = syncSummary();
    const dockOk = syncDock();
    syncNotice();
    if (!summaryOk || !dockOk) {
      updateBody();
    }
  }

  function ensureSelectionVisible(convId) {
    if (!convId || !state.summary) return;
    const filtered = filterAndSortConversations(state);
    const idx = filtered.findIndex((c) => c.id === convId);
    if (idx >= 0 && idx >= state.limit) {
      state.limit = idx + 4;
    }
  }

  async function runPreview() {
    if (getHistoryView() !== 'cleanup' && state.selectedIds.size === 0 && !state.includeOrphanHubRuns) {
      return;
    }
    if (!hasActiveSelection()) {
      previewSeq += 1;
      state.preview = null;
      state.previewLoading = false;
      syncPreviewSlots();
      return;
    }
    if (!postJson) return;
    const seq = ++previewSeq;
    if (!state.previewLoading) {
      state.previewLoading = true;
      syncPreviewSlots();
    }
    try {
      const res = await postJson('/api/history/cleanup/preview', {
        currentConversationId: getConversationId(),
        conversationIds: Array.from(state.selectedIds),
        includeAgyHub: state.includeAgyHub,
        includeBackendSessions: state.includeBackendSessions,
        includeOrphanHubRuns: state.includeOrphanHubRuns,
        purgeUsageLedger: state.purgeUsageLedger,
      }, { timeoutMs: 20000 });
      if (seq !== previewSeq) return;
      state.preview = res;
    } catch (err) {
      if (seq !== previewSeq) return;
      state.preview = null;
      state.result = { ok: false, message: (err && err.message) || String(err) };
    } finally {
      if (seq === previewSeq) {
        state.previewLoading = false;
        syncPreviewSlots();
      }
    }
  }

  function schedulePreview({ targetCheckbox = null, includeOptions = false } = {}) {
    state.confirming = false;
    state.result = null;
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
    previewSeq += 1;
    if (!hasActiveSelection()) {
      state.preview = null;
      state.previewLoading = false;
      syncSelectionUi({ targetCheckbox, includeOptions });
      return;
    }
    if (postJson) {
      state.preview = null;
      state.previewLoading = true;
      syncSelectionUi({ targetCheckbox, includeOptions });
      previewTimer = setTimeout(() => {
        previewTimer = null;
        runPreview();
      }, 100);
      return;
    }
    syncSelectionUi({ targetCheckbox, includeOptions });
  }

  async function loadSummary({ force = false, silent = false } = {}) {
    if (state.loading && !force) return;
    const seq = ++summarySeq;
    if (!silent) {
      state.loading = true;
      state.error = '';
      if (onBusyChange) onBusyChange();
      refreshView();
    }
    try {
      const curId = getConversationId();
      const res = await getJson(
        '/api/history/cleanup/summary',
        curId ? { currentConversationId: curId } : null,
        { timeoutMs: 20000 },
      );
      if (seq !== summarySeq) return;
      if (!res || res.ok === false) {
        throw new Error((res && (res.message || res.error)) || 'Failed to load cleanup summary');
      }
      state.summary = res;
      state.loaded = true;
      state.loading = false;
      state.error = '';
      if (onBusyChange) onBusyChange();

      const validIds = new Set((res.conversations || []).filter((c) => !c.is_current).map((c) => c.id));
      for (const id of Array.from(state.selectedIds)) {
        if (!validIds.has(id)) state.selectedIds.delete(id);
      }
      for (const id of state.selectedIds) ensureSelectionVisible(id);

      refreshView();
      if (state.selectedIds.size > 0 || (state.includeOrphanHubRuns && (res.orphans?.count || 0) > 0)) {
        runPreview();
      }
    } catch (err) {
      if (seq !== summarySeq) return;
      state.loading = false;
      if (onBusyChange) onBusyChange();
      if (!silent) {
        state.error = (err && err.message) || String(err);
        refreshView();
      }
    }
  }

  function ensureLoaded() {
    if (!state.loaded && !state.loading) {
      loadSummary({ force: false, silent: false });
    }
  }

  function reload() {
    if (state.executing) return;
    loadSummary({ force: true, silent: false });
  }

  function preselect(convId) {
    state.projectFilter = 'all';
    state.sourceFilter = 'all';
    state.searchQuery = '';
    state.activePreset = '';
    state.confirming = false;
    state.result = null;
    if (convId) {
      state.selectedIds.add(String(convId));
      ensureSelectionVisible(String(convId));
    }
    if (state.loaded && !state.loading) {
      runPreview();
    } else if (!state.loading) {
      loadSummary({ force: false, silent: false });
    }
  }

  function applyPreset(preset) {
    const convs = filterAndSortConversations(state).filter((c) => !c.is_current);
    const now = Date.now();
    if (preset === 'none') {
      state.selectedIds.clear();
      state.includeOrphanHubRuns = false;
      state.activePreset = '';
    } else if (preset === 'all') {
      for (const c of convs) state.selectedIds.add(c.id);
      state.activePreset = '';
    } else if (preset === 'keep10') {
      state.activePreset = 'keep10';
      for (const c of convs) state.selectedIds.delete(c.id);
      const sorted = convs.slice().sort((a, b) => (tsOf(b.last_at) - tsOf(a.last_at)) || (num(b.total_bytes) - num(a.total_bytes)));
      for (const c of sorted.slice(10)) state.selectedIds.add(c.id);
    } else {
      state.activePreset = preset;
      const days = preset === 'd7' ? 7 : (preset === 'd30' ? 30 : 90);
      const cutoff = now - days * 86400_000;
      for (const c of convs) state.selectedIds.delete(c.id);
      for (const c of convs) {
        const ts = c.last_at ? Date.parse(c.last_at) : NaN;
        if (Number.isFinite(ts) && ts < cutoff) state.selectedIds.add(c.id);
      }
    }
    schedulePreview({ includeOptions: preset === 'none' });
  }

  async function executeNow() {
    if (state.executing || !postJson) return;
    state.executing = true;
    state.result = null;
    if (onBusyChange) onBusyChange();
    refreshView();
    try {
      const res = await postJson('/api/history/cleanup/execute', {
        currentConversationId: getConversationId(),
        conversationIds: Array.from(state.selectedIds),
        includeAgyHub: state.includeAgyHub,
        includeBackendSessions: state.includeBackendSessions,
        includeOrphanHubRuns: state.includeOrphanHubRuns,
        purgeUsageLedger: state.purgeUsageLedger,
      }, { timeoutMs: 60000 });
      state.executing = false;
      state.confirming = false;
      state.activePreset = '';
      state.result = res;
      if (onBusyChange) onBusyChange();
      if (res && res.ok) {
        for (const id of res.deleted_conversations || []) state.selectedIds.delete(id);
        if (state.includeOrphanHubRuns && (res.deleted_hub_runs || []).length > 0 && !(res.skipped_hub_runs || []).length) {
          state.includeOrphanHubRuns = false;
        }
        state.preview = null;
        await loadSummary({ force: true, silent: true });
        if (onCleaned) onCleaned(res);
      }
      refreshView();
    } catch (err) {
      state.executing = false;
      state.confirming = false;
      state.result = { ok: false, message: (err && err.message) || String(err) };
      if (onBusyChange) onBusyChange();
      refreshView();
    }
  }

  if (pane && typeof pane.addEventListener === 'function') {
    pane.addEventListener('input', (e) => {
      if (getHistoryView() !== 'cleanup') return;
      if (e.target && e.target.id === 'cleanup-search') {
        state.searchQuery = e.target.value;
        state.limit = DEFAULT_LIMIT;
        updateBody();
      }
    });

    pane.addEventListener('keydown', (e) => {
      if (getHistoryView() !== 'cleanup') return;
      if (e.target && e.target.id === 'cleanup-search' && e.key === 'Escape' && state.searchQuery) {
        e.preventDefault();
        e.target.value = '';
        state.searchQuery = '';
        state.limit = DEFAULT_LIMIT;
        updateBody();
      }
    });

    pane.addEventListener('change', (e) => {
      if (getHistoryView() !== 'cleanup') return;
      const tEl = e.target;
      if (!tEl || !tEl.matches) return;
      if (tEl.matches('[data-cleanup-conv-id]')) {
        const id = tEl.getAttribute('data-cleanup-conv-id');
        if (id) {
          if (tEl.checked) state.selectedIds.add(id);
          else state.selectedIds.delete(id);
          state.activePreset = '';
          schedulePreview({ targetCheckbox: tEl });
        }
        return;
      }
      if (tEl.matches('[data-cleanup-orphans]')) {
        state.includeOrphanHubRuns = Boolean(tEl.checked);
        schedulePreview({ includeOptions: true });
      }
    });

    pane.addEventListener('click', (e) => {
      if (getHistoryView() !== 'cleanup') return;
      const target = e.target;
      if (!target || !target.closest) return;

      if (target.closest('#cleanup-search-clear')) {
        state.searchQuery = '';
        state.limit = DEFAULT_LIMIT;
        const inp = pane.querySelector('#cleanup-search');
        if (inp) { inp.value = ''; inp.focus(); }
        updateBody();
        return;
      }

      if (target.closest('[data-cleanup-reload]')) {
        reload();
        return;
      }

      const sortBtn = target.closest('[data-csort]');
      if (sortBtn && CLEANUP_SORTS.includes(sortBtn.dataset.csort) && sortBtn.dataset.csort !== state.sort) {
        state.sort = sortBtn.dataset.csort;
        state.limit = DEFAULT_LIMIT;
        updateBody();
        return;
      }

      const srcBtn = target.closest('[data-csource]');
      if (srcBtn && SOURCE_FILTERS.includes(srcBtn.dataset.csource) && srcBtn.dataset.csource !== state.sourceFilter) {
        state.sourceFilter = srcBtn.dataset.csource;
        state.limit = DEFAULT_LIMIT;
        updateBody();
        return;
      }

      const projBtn = target.closest('[data-cproj]');
      if (projBtn && projBtn.dataset.cproj && projBtn.dataset.cproj !== state.projectFilter) {
        state.projectFilter = projBtn.dataset.cproj;
        state.limit = DEFAULT_LIMIT;
        updateBody();
        return;
      }

      const presetBtn = target.closest('[data-cleanup-preset]');
      if (presetBtn) {
        applyPreset(presetBtn.dataset.cleanupPreset);
        return;
      }

      const optBtn = target.closest('[data-cleanup-opt]');
      if (optBtn) {
        const key = optBtn.getAttribute('data-cleanup-opt');
        if (key && Object.hasOwn(state, key) && typeof state[key] === 'boolean') {
          state[key] = !state[key];
          schedulePreview({ includeOptions: true });
        }
        return;
      }

      if (target.closest('[data-cleanup-more]')) {
        state.limit += PAGE_STEP;
        updateBody();
        return;
      }

      if (target.closest('[data-cleanup-dismiss-result]')) {
        state.result = null;
        if (!syncNotice()) updateBody();
        return;
      }

      if (target.closest('[data-cleanup-start-confirm]')) {
        state.confirming = true;
        if (!syncDock()) updateBody();
        return;
      }

      if (target.closest('[data-cleanup-cancel-confirm]')) {
        state.confirming = false;
        if (!syncDock()) updateBody();
        return;
      }

      if (target.closest('[data-cleanup-confirm-exec]')) {
        executeNow();
      }
    });
  }

  return {
    renderHtml,
    ensureLoaded,
    reload,
    preselect,
    refreshView,
    isBusy: () => Boolean(state.loading || state.executing),
  };
}
