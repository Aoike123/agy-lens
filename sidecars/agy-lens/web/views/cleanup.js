// History & agy-hub subagent cleanup modal and pure renderer for Agy Lens.
// renderCleanupDialogHtml and fmtBytes are pure Node-runnable helpers.

import { CHEV, CLOSE_ICON, errorBox, esc, fmtAgo, fmtInt, num } from '../format.js';
import { createTranslator } from '../i18n.js';

export function fmtBytes(bytes) {
  const n = num(bytes);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const CLEANUP_ICON = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.5h11"/><path d="M6 2.5h4"/><path d="M4.5 4.5l.7 8.2a1 1 0 0 0 1 .9h3.6a1 1 0 0 0 1-.9l.7-8.2"/><path d="M6.7 7.2v4"/><path d="M9.3 7.2v4"/></svg>';

export { CLEANUP_ICON };

function projectOptionsFromSummary(summary, t) {
  const map = new Map();
  for (const c of (summary && summary.conversations) || []) {
    const key = c.project_id || 'outside-of-project';
    const label = c.project_name || t('outsideProject');
    if (!map.has(key)) map.set(key, { key, label, count: 0 });
    map.get(key).count += 1;
  }
  return Array.from(map.values()).sort((a, b) => (a.key === 'outside-of-project' ? 1 : b.key === 'outside-of-project' ? -1 : a.label.localeCompare(b.label)));
}

function visibleConversations(state) {
  const all = (state.summary && state.summary.conversations) || [];
  if (!state.projectFilter || state.projectFilter === 'all') return all;
  return all.filter((c) => (c.project_id || 'outside-of-project') === state.projectFilter);
}

export function renderCleanupDialogHtml(state, { t = createTranslator('en'), lang = 'en' } = {}) {
  const closeBtn = `<button type="button" class="cleanup-close" data-cleanup-close aria-label="${esc(t('shareClose'))}" title="${esc(t('shareClose'))}"${state.executing ? ' disabled' : ''}>${CLOSE_ICON}</button>`;
  const head = `<div class="cleanup-head">
    <div class="cleanup-head-copy">
      <div class="cleanup-title">${esc(t('cleanupTitle'))}</div>
      <div class="cleanup-sub">${esc(t('cleanupSubtitle'))}</div>
    </div>
    ${closeBtn}
  </div>`;

  if (state.loading) {
    return `${head}<div class="cleanup-body"><p class="empty"><span class="spin"></span>${esc(t('cleanupScanning'))}</p></div>`;
  }
  if (state.error) {
    return `${head}<div class="cleanup-body">${errorBox(t('requestFailed'), state.error)}<div class="guide-acts"><button type="button" class="guide-btn" data-cleanup-reload>${esc(t('retry'))}</button></div></div>`;
  }

  const summary = state.summary || { conversations: [], orphans: { count: 0, protected_count: 0, total_bytes: 0, items: [] } };
  const convs = visibleConversations(state);
  const selectedSet = state.selectedIds instanceof Set ? state.selectedIds : new Set();
  const projects = projectOptionsFromSummary(summary, t);

  const presetBtns = [
    ['d7', t('cleanupPreset7d')],
    ['d30', t('cleanupPreset30d')],
    ['d90', t('cleanupPreset90d')],
    ['keep10', t('cleanupPresetKeep10')],
    ['all', t('cleanupPresetAll')],
    ['none', t('cleanupPresetNone')],
  ].map(([k, lbl]) => `<button type="button" class="fchip" data-cleanup-preset="${k}"${state.executing ? ' disabled' : ''}>${esc(lbl)}</button>`).join('');

  const projSelect = projects.length >= 2
    ? `<select class="cleanup-proj-sel" data-cleanup-project aria-label="${esc(t('allProjects'))}"${state.executing ? ' disabled' : ''}>
        <option value="all"${state.projectFilter === 'all' ? ' selected' : ''}>${esc(t('allProjects'))}</option>
        ${projects.map((p) => `<option value="${esc(p.key)}"${state.projectFilter === p.key ? ' selected' : ''}>${esc(p.label)} (${p.count})</option>`).join('')}
      </select>`
    : '';

  const listRows = convs.length
    ? convs.map((c) => {
      const checked = !c.is_current && selectedSet.has(c.id);
      const title = c.title || `${t('untitled')} · ${String(c.id).slice(0, 8)}`;
      const badges = [];
      if (c.is_current) badges.push(`<span class="cleanup-badge is-cur">${esc(t('cleanupCurrentTag'))}</span>`);
      if (c.subagents > 0) badges.push(`<span class="cleanup-badge">${esc(t('cleanupSubTag', fmtInt(c.subagents, lang)))}</span>`);
      if (c.agy_hub_runs > 0) badges.push(`<span class="cleanup-badge is-hub">${esc(t('cleanupHubTag', fmtInt(c.agy_hub_runs, lang)))}</span>`);
      const metaBits = [
        c.project_name || t('outsideProject'),
        c.source ? (t('sourceNames')[c.source] || c.source) : '',
        c.last_at ? fmtAgo(c.last_at, lang) : '',
      ].filter(Boolean).join(' · ');
      return `<label class="cleanup-row${c.is_current ? ' is-disabled' : ''}">
        <input type="checkbox" data-cleanup-conv-id="${esc(c.id)}"${checked ? ' checked' : ''}${c.is_current || state.executing ? ' disabled' : ''}>
        <span class="cleanup-row-main">
          <span class="cleanup-row-top">
            <span class="cleanup-row-title ellipsis" title="${esc(title)}">${esc(title)}</span>
            <span class="cleanup-badges">${badges.join('')}</span>
            <span class="cleanup-row-size num">${esc(fmtBytes(c.total_bytes))}</span>
          </span>
          <span class="cleanup-row-meta ellipsis">${esc(metaBits)}</span>
        </span>
      </label>`;
    }).join('')
    : `<p class="cleanup-empty-note">${esc(t('cleanupNoConvs'))}</p>`;

  const orphans = summary.orphans || { count: 0, protected_count: 0, total_bytes: 0, items: [] };
  let orphanHtml = '';
  if (orphans.count > 0 || orphans.protected_count > 0) {
    const orphanItems = Array.isArray(orphans.items) ? orphans.items : [];
    const orphanRows = orphanItems.slice(0, 50).map((o) => (
      `<li><span class="ellipsis" title="${esc(o.title || o.run_id)}">${esc(o.title || o.run_id)}</span><span class="num dim">${esc(o.backend)} · ${esc(fmtBytes(o.bytes))}${o.running ? ` · ${esc(t('cleanupRunning'))}` : ''}</span></li>`
    )).join('');
    const moreOrphans = orphans.count > 50 ? `<p class="note">${esc(t('cleanupMoreOrphans', orphans.count - 50))}</p>` : '';
    orphanHtml = `<div class="cleanup-orphan-card">
      <label class="cleanup-orphan-head">
        <input type="checkbox" data-cleanup-orphans${state.includeOrphanHubRuns ? ' checked' : ''}${orphans.count === 0 || state.executing ? ' disabled' : ''}>
        <span class="cleanup-orphan-copy">
          <span class="cleanup-orphan-title">${esc(t('cleanupOrphanTitle', fmtInt(orphans.count, lang)))}</span>
          <span class="cleanup-orphan-desc">${esc(t('cleanupOrphanDesc', fmtBytes(orphans.total_bytes), fmtInt(orphans.backend_sessions_count || 0, lang)))}</span>
        </span>
        <span class="cleanup-row-size num">${esc(fmtBytes(orphans.total_bytes))}</span>
      </label>
      ${orphanItems.length ? `<details class="cleanup-orphan-details"><summary>${CHEV}<span>${esc(t('cleanupOrphanInspect'))}</span></summary><ul class="mini">${orphanRows}</ul>${moreOrphans}</details>` : ''}
    </div>`;
  }

  const hubRelatedDisabled = !state.includeAgyHub && !state.includeOrphanHubRuns;
  const optionsHtml = `<div class="cleanup-options">
    <label class="cleanup-opt"><input type="checkbox" data-cleanup-opt="includeAgyHub"${state.includeAgyHub ? ' checked' : ''}${state.executing ? ' disabled' : ''}><span>${esc(t('cleanupOptHub'))}</span></label>
    <label class="cleanup-opt${hubRelatedDisabled ? ' is-disabled' : ''}"><input type="checkbox" data-cleanup-opt="includeBackendSessions"${state.includeBackendSessions ? ' checked' : ''}${hubRelatedDisabled || state.executing ? ' disabled' : ''}><span>${esc(t('cleanupOptBackend'))}</span></label>
    <label class="cleanup-opt"><input type="checkbox" data-cleanup-opt="purgeUsageLedger"${state.purgeUsageLedger ? ' checked' : ''}${state.executing ? ' disabled' : ''}><span>${esc(t('cleanupOptLedger'))}</span></label>
  </div>`;

  const hasSelection = selectedSet.size > 0 || (state.includeOrphanHubRuns && orphans.count > 0);
  const pv = state.preview;
  let previewBar = `<div class="cleanup-summary-bar dim">${esc(t('cleanupSelectHint'))}</div>`;
  if (hasSelection) {
    if (state.previewLoading) {
      previewBar = `<div class="cleanup-summary-bar"><span class="spin"></span><span>${esc(t('cleanupPreviewing'))}</span></div>`;
    } else if (pv && pv.ok) {
      const convCount = num(pv.conversations && pv.conversations.live_count);
      const hubCount = num(pv.agy_hub && pv.agy_hub.deletable_runs_count);
      const sessCount = num(pv.agy_hub && pv.agy_hub.backend_sessions_count);
      const skipCount = num(pv.conversations && pv.conversations.protected_count) + num(pv.agy_hub && pv.agy_hub.protected_runs_count);
      const line = t('cleanupPreviewLine', fmtInt(convCount, lang), fmtInt(hubCount, lang), fmtInt(sessCount, lang), fmtBytes(pv.total_freed_bytes));
      const skipNote = skipCount > 0 ? `<div class="cleanup-skip-note">${esc(t('cleanupPreviewProtected', fmtInt(skipCount, lang)))}</div>` : '';
      previewBar = `<div class="cleanup-summary-bar"><div>${esc(line)}</div>${skipNote}</div>`;
    }
  }

  let resultHtml = '';
  if (state.result) {
    const r = state.result;
    if (!r.ok) {
      resultHtml = `<div class="cleanup-result err">${esc(r.message || r.error || t('requestFailed'))}</div>`;
    } else {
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
      resultHtml = `<div class="cleanup-result ${failed > 0 ? 'warn' : 'ok'}"><div>${esc(msg)}</div>${extra.length ? `<div class="cleanup-result-sub">${esc(extra.join(' · '))}</div>` : ''}</div>`;
    }
  }

  let footerActs;
  if (state.confirming) {
    footerActs = `<div class="cleanup-confirm-row">
      <span class="cleanup-confirm-ask">${esc(t('cleanupConfirmAsk'))}</span>
      <button type="button" data-cleanup-cancel-confirm${state.executing ? ' disabled' : ''}>${esc(t('cleanupCancel'))}</button>
      <button type="button" class="cleanup-danger-btn" data-cleanup-confirm-exec${state.executing ? ' disabled' : ''}>${state.executing ? `<span class="spin"></span>${esc(t('cleanupExecuting'))}` : esc(t('cleanupConfirmExecute'))}</button>
    </div>`;
  } else {
    footerActs = `<div class="cleanup-actions">
      <button type="button" data-cleanup-close${state.executing ? ' disabled' : ''}>${esc(t('shareClose'))}</button>
      <button type="button" class="cleanup-danger-btn" data-cleanup-start-confirm${!hasSelection || state.previewLoading || state.executing ? ' disabled' : ''}>${esc(t('cleanupRunBtn'))}</button>
    </div>`;
  }

  return `${head}
    <div class="cleanup-body">
      <div class="cleanup-toolbar"><div class="cleanup-presets">${presetBtns}</div>${projSelect}</div>
      <div class="cleanup-list">${listRows}</div>
      ${orphanHtml}
      ${optionsHtml}
      ${resultHtml}
    </div>
    <div class="cleanup-foot">${previewBar}${footerActs}</div>`;
}

let activeModal = null;

export function closeCleanupModal() {
  if (!activeModal) return;
  if (activeModal.state.executing) return;
  activeModal.destroy();
  activeModal = null;
}

export function refreshCleanupModal() {
  if (!activeModal) return;
  activeModal.render();
}

export function openCleanupModal({
  initialConversationIds = [],
  initialIncludeOrphans = false,
  currentConversationId = '',
  getJson,
  postJson,
  getT,
  getLang,
  onCleaned = null,
} = {}) {
  if (typeof document === 'undefined' || !document.body) return null;
  if (activeModal) {
    activeModal.destroy();
    activeModal = null;
  }

  const state = {
    loading: true,
    error: '',
    summary: null,
    selectedIds: new Set((initialConversationIds || []).filter(Boolean)),
    projectFilter: 'all',
    includeAgyHub: true,
    includeBackendSessions: true,
    includeOrphanHubRuns: Boolean(initialIncludeOrphans),
    purgeUsageLedger: false,
    preview: null,
    previewLoading: false,
    confirming: false,
    executing: false,
    result: null,
  };

  const modal = document.createElement('div');
  modal.id = 'cleanup-modal';
  modal.className = 'cleanup-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');

  const dialog = document.createElement('div');
  dialog.className = 'cleanup-dialog';
  dialog.tabIndex = -1;
  modal.appendChild(dialog);
  document.body.appendChild(modal);

  let destroyed = false;
  let previewTimer = null;
  let previewSeq = 0;

  function render() {
    if (destroyed) return;
    dialog.innerHTML = renderCleanupDialogHtml(state, { t: getT(), lang: getLang() });
  }

  async function runPreview() {
    if (destroyed) return;
    const orphansCount = state.summary?.orphans?.count || 0;
    const hasSelection = state.selectedIds.size > 0 || (state.includeOrphanHubRuns && orphansCount > 0);
    if (!hasSelection) {
      previewSeq += 1;
      state.preview = null;
      state.previewLoading = false;
      render();
      return;
    }
    const seq = ++previewSeq;
    state.previewLoading = true;
    render();
    try {
      const res = await postJson('/api/history/cleanup/preview', {
        currentConversationId,
        conversationIds: Array.from(state.selectedIds),
        includeAgyHub: state.includeAgyHub,
        includeBackendSessions: state.includeBackendSessions,
        includeOrphanHubRuns: state.includeOrphanHubRuns,
        purgeUsageLedger: state.purgeUsageLedger,
      }, { timeoutMs: 20000 });
      if (destroyed || seq !== previewSeq) return;
      state.preview = res;
    } catch (err) {
      if (destroyed || seq !== previewSeq) return;
      state.preview = null;
      state.error = (err && err.message) || String(err);
    } finally {
      if (!destroyed && seq === previewSeq) {
        state.previewLoading = false;
        render();
      }
    }
  }

  function schedulePreview() {
    state.confirming = false;
    state.result = null;
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(() => {
      previewTimer = null;
      runPreview();
    }, 100);
  }

  async function loadSummary() {
    state.loading = true;
    state.error = '';
    render();
    try {
      const res = await getJson('/api/history/cleanup/summary', currentConversationId ? { currentConversationId } : null, { timeoutMs: 20000 });
      if (destroyed) return;
      if (!res || res.ok === false) throw new Error((res && (res.message || res.error)) || 'Failed to load cleanup summary');
      state.summary = res;
      // Keep only IDs that still exist or are non-current.
      const validIds = new Set((res.conversations || []).filter((c) => !c.is_current).map((c) => c.id));
      for (const id of Array.from(state.selectedIds)) {
        if (!validIds.has(id)) state.selectedIds.delete(id);
      }
      state.loading = false;
      render();
      if (state.selectedIds.size > 0 || (state.includeOrphanHubRuns && (res.orphans?.count || 0) > 0)) {
        runPreview();
      }
    } catch (err) {
      if (destroyed) return;
      state.loading = false;
      state.error = (err && err.message) || String(err);
      render();
    }
  }

  function applyPreset(preset) {
    const convs = visibleConversations(state).filter((c) => !c.is_current);
    const now = Date.now();
    if (preset === 'none') {
      for (const c of convs) state.selectedIds.delete(c.id);
    } else if (preset === 'all') {
      for (const c of convs) state.selectedIds.add(c.id);
    } else if (preset === 'keep10') {
      for (const c of convs) state.selectedIds.delete(c.id);
      const sorted = convs.slice().sort((a, b) => (Date.parse(b.last_at || 0) || 0) - (Date.parse(a.last_at || 0) || 0));
      for (const c of sorted.slice(10)) state.selectedIds.add(c.id);
    } else {
      const days = preset === 'd7' ? 7 : (preset === 'd30' ? 30 : 90);
      const cutoff = now - days * 86400_000;
      for (const c of convs) state.selectedIds.delete(c.id);
      for (const c of convs) {
        const ts = c.last_at ? Date.parse(c.last_at) : NaN;
        if (Number.isFinite(ts) && ts < cutoff) state.selectedIds.add(c.id);
      }
    }
    render();
    schedulePreview();
  }

  async function executeNow() {
    if (state.executing) return;
    state.executing = true;
    state.result = null;
    render();
    try {
      const res = await postJson('/api/history/cleanup/execute', {
        currentConversationId,
        conversationIds: Array.from(state.selectedIds),
        includeAgyHub: state.includeAgyHub,
        includeBackendSessions: state.includeBackendSessions,
        includeOrphanHubRuns: state.includeOrphanHubRuns,
        purgeUsageLedger: state.purgeUsageLedger,
      }, { timeoutMs: 60000 });
      if (destroyed) return;
      state.executing = false;
      state.confirming = false;
      state.result = res;
      if (res && res.ok) {
        for (const id of res.deleted_conversations || []) state.selectedIds.delete(id);
        if (state.includeOrphanHubRuns && (res.deleted_hub_runs || []).length > 0 && !(res.skipped_hub_runs || []).length) {
          state.includeOrphanHubRuns = false;
        }
        // Reload summary silently so remaining items & sizes reflect disk state.
        const fresh = await getJson('/api/history/cleanup/summary', currentConversationId ? { currentConversationId } : null, { timeoutMs: 20000 }).catch(() => null);
        if (!destroyed && fresh && fresh.ok) state.summary = fresh;
        state.preview = null;
        if (onCleaned) onCleaned(res);
      }
      render();
    } catch (err) {
      if (destroyed) return;
      state.executing = false;
      state.confirming = false;
      state.result = { ok: false, message: (err && err.message) || String(err) };
      render();
    }
  }

  function onClick(e) {
    if (e.target === modal) {
      closeCleanupModal();
      return;
    }
    if (e.target.closest('[data-cleanup-close]')) {
      closeCleanupModal();
      return;
    }
    if (e.target.closest('[data-cleanup-reload]')) {
      loadSummary();
      return;
    }
    const presetBtn = e.target.closest('[data-cleanup-preset]');
    if (presetBtn) {
      applyPreset(presetBtn.dataset.cleanupPreset);
      return;
    }
    if (e.target.closest('[data-cleanup-start-confirm]')) {
      state.confirming = true;
      render();
      return;
    }
    if (e.target.closest('[data-cleanup-cancel-confirm]')) {
      state.confirming = false;
      render();
      return;
    }
    if (e.target.closest('[data-cleanup-confirm-exec]')) {
      executeNow();
    }
  }

  function onChange(e) {
    const tEl = e.target;
    if (!tEl) return;
    if (tEl.matches('[data-cleanup-conv-id]')) {
      const id = tEl.getAttribute('data-cleanup-conv-id');
      if (id) {
        if (tEl.checked) state.selectedIds.add(id);
        else state.selectedIds.delete(id);
        render();
        schedulePreview();
      }
      return;
    }
    if (tEl.matches('[data-cleanup-orphans]')) {
      state.includeOrphanHubRuns = Boolean(tEl.checked);
      render();
      schedulePreview();
      return;
    }
    if (tEl.matches('[data-cleanup-opt]')) {
      const key = tEl.getAttribute('data-cleanup-opt');
      if (key && Object.hasOwn(state, key)) {
        state[key] = Boolean(tEl.checked);
        render();
        schedulePreview();
      }
      return;
    }
    if (tEl.matches('[data-cleanup-project]')) {
      state.projectFilter = tEl.value || 'all';
      render();
    }
  }

  function onKeydown(e) {
    if (e.key === 'Escape' && !state.executing) {
      e.preventDefault();
      closeCleanupModal();
    }
  }

  modal.addEventListener('click', onClick);
  modal.addEventListener('change', onChange);
  document.addEventListener('keydown', onKeydown);

  const instance = {
    state,
    render,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (previewTimer) clearTimeout(previewTimer);
      modal.removeEventListener('click', onClick);
      modal.removeEventListener('change', onChange);
      document.removeEventListener('keydown', onKeydown);
      modal.remove();
    },
  };
  activeModal = instance;
  loadSummary();
  dialog.focus();
  return instance;
}
