// Agy Lens panel entry point: state, polling, tab/language switching, and controller wiring.

import {
  createTranslator,
  detectDefaultLang,
  localeFor,
  normalizeLang,
} from './i18n.js';
import {
  CLOSE_ICON,
  CYCLE_PERIODS,
  CYCLE_SCALES,
  esc,
  getJson as fetchJson,
  HISTORY_VIEWS,
  PERIODS,
  poolNameOverridesFromQuota,
  postJson as sendJson,
  QUOTA_STALE_MS,
  HISTORY_STALE_MS,
  setPoolNameOverrides,
  TABS,
} from './format.js';
import { createOverviewController } from './views/overview.js';
import { createQuotaController } from './views/quota.js';
import { createHistoryController } from './views/history.js';

const POLL_MS = 3000;
const AUTO_REFRESH_MS = 65 * 1000;
const UPDATE_POLL_MS = 30 * 60 * 1000;
const UPDATE_WAKE_THROTTLE_MS = 10 * 60 * 1000;
const UPDATE_MANUAL_FORCE_COOLDOWN_MS = 60 * 1000;
const UPDATE_RELOAD_POLL_MS = 600;
const UPDATE_RELOAD_MAX_ATTEMPTS = 25;
const UPDATE_PROGRESS_POLL_MS = 180;
const WORKSPACE_INIT_TIMEOUT_MS = 3000;

let t = null;
let tab = 'overview';
let booted = false;

function escapeBootHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function formatBootError(err) {
  if (!err) return 'Unknown startup error';
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message || err.name || 'Error';
  if (typeof err.message === 'string' && err.message) return err.message;
  if (typeof err.reason !== 'undefined') return formatBootError(err.reason);
  try { return String(err); } catch { return 'Unknown startup error'; }
}

function showBootError(err) {
  if (typeof document === 'undefined') return;
  const target = document.getElementById('overview') || document.body;
  if (!target) return;
  if (booted && (tab !== 'overview' || !target.querySelector('[data-i18n="loading"]'))) return;
  const title = typeof t === 'function' ? t('requestFailed') : 'Failed to start Agy Lens';
  target.innerHTML = `<div class="error" role="alert" data-boot-error><b>${escapeBootHtml(title)}</b>${escapeBootHtml(formatBootError(err))}</div>`;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('error', (ev) => {
    showBootError((ev && (ev.error || ev.message)) || ev);
  });
  window.addEventListener('unhandledrejection', (ev) => {
    showBootError(ev && ev.reason);
  });
  if (typeof window.onerror !== 'function') {
    window.onerror = (msg, _src, _line, _col, err) => {
      showBootError(err || msg);
      return false;
    };
  }

  try {
    const params = new URLSearchParams(location.search);
    const conversationId = (window.sidecar && window.sidecar.conversationId) || params.get('conversationId') || '';
    const doFetch = (window.sidecar && window.sidecar.fetch) || fetch;
    const getJson = (path, query, opts) => fetchJson(path, query, doFetch, opts);
    const postJson = (path, body, opts) => sendJson(path, body, doFetch, opts);

    const $ = (id) => document.getElementById(id);
    const panes = { overview: $('overview'), quota: $('quota'), history: $('history') };

    const store = {
      get(k, d) { try { return localStorage.getItem(k) || d; } catch { return d; } },
      set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
      remove(k) { try { localStorage.removeItem(k); } catch { /* storage unavailable */ } },
    };

    let lang = detectDefaultLang(typeof navigator !== 'undefined' ? navigator.language : '', store.get('ctx.lang', ''));
    t = createTranslator(lang);
    tab = TABS.includes(store.get('ctx.tab', 'overview')) ? store.get('ctx.tab', 'overview') : 'overview';
    let workspace = '';
    const openKeys = new Set();
    try {
      const savedPoolNames = JSON.parse(store.get('ctx.poolNames', '') || 'null');
      if (savedPoolNames && typeof savedPoolNames === 'object' && !Array.isArray(savedPoolNames)) {
        setPoolNameOverrides(savedPoolNames);
      }
    } catch { /* ignore malformed pool names */ }
    let updateInfo = null;
    let updateState = 'idle'; // 'idle' | 'installing' | 'reloading' | 'restart-needed' | 'error'
    let updateError = '';
    let updatingVersion = '';
    let updatePreviousVersion = '';
    let updateProgress = null;
    let updateProgressTimer = null;
    let updateProgressInFlight = false;
    let lastUpdateCheckAt = 0;
    let lastManualUpdateForceAt = 0;

    function fmtUpdateBytes(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
      if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
      if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
      return `${Math.round(bytes)} B`;
    }

    function formatUpdateProgressText(ver, prog) {
      if (updateState === 'reloading') return t('updateReloading', ver);
      const stage = prog && prog.stage ? String(prog.stage) : '';
      if (stage === 'downloading') {
        const loaded = typeof prog.loaded === 'number' && Number.isFinite(prog.loaded) ? prog.loaded : 0;
        const total = typeof prog.total === 'number' && Number.isFinite(prog.total) && prog.total > 0 ? prog.total : null;
        let detail = '';
        if (total) {
          detail = total >= 1024 * 1024
            ? `${(loaded / (1024 * 1024)).toFixed(1)} / ${(total / (1024 * 1024)).toFixed(1)} MB`
            : `${Math.round(loaded / 1024)} / ${Math.round(total / 1024)} KB`;
        } else if (loaded > 0) {
          detail = fmtUpdateBytes(loaded);
        }
        return t('updateStageDownloading', ver, detail);
      }
      if (stage === 'verifying') return t('updateStageVerifying');
      if (stage === 'extracting') return t('updateStageExtracting');
      if (stage === 'installing') {
        const done = typeof prog.files_done === 'number' && Number.isFinite(prog.files_done) ? prog.files_done : 0;
        const total = typeof prog.files_total === 'number' && Number.isFinite(prog.files_total) ? prog.files_total : 0;
        return t('updateStageInstalling', done, total);
      }
      if (stage === 'restarting') return t('updateReloading', ver);
      return t('updatingTo', ver);
    }

    function stopUpdateProgressPoll() {
      if (updateProgressTimer !== null) {
        clearInterval(updateProgressTimer);
        updateProgressTimer = null;
      }
      updateProgressInFlight = false;
    }

    async function pollUpdateProgressOnce() {
      if (updateState !== 'installing' || updateProgressInFlight || document.hidden) return;
      updateProgressInFlight = true;
      try {
        const res = await getJson('/api/update/progress');
        if (updateState !== 'installing') return;
        if (res && typeof res === 'object' && res.stage && res.stage !== 'idle') {
          if (res.active || res.stage === 'restarting' || res.stage === 'done') {
            updateProgress = res;
            renderUpdateBanner();
          }
        }
      } catch { /* progress poll is best-effort */ }
      finally {
        updateProgressInFlight = false;
      }
    }

    function startUpdateProgressPoll() {
      stopUpdateProgressPoll();
      updateProgressTimer = setInterval(() => {
        pollUpdateProgressOnce();
      }, UPDATE_PROGRESS_POLL_MS);
    }

    function updateInstallCommand() {
      const plat = typeof navigator !== 'undefined'
        ? `${navigator.platform || ''} ${navigator.userAgent || ''}`
        : '';
      return /\bwin(?:dows|32|64|nt)\b/i.test(plat)
        ? 'irm https://raw.githubusercontent.com/Aoike123/agy-lens/main/scripts/install.ps1 | iex'
        : 'curl -fsSL https://raw.githubusercontent.com/Aoike123/agy-lens/main/scripts/install.sh | bash';
    }

    function renderUpdateBanner() {
      const el = $('update-banner');
      if (!el) return;
      const latest = updateInfo && updateInfo.latest_version ? String(updateInfo.latest_version) : '';
      const current = updateInfo && updateInfo.current_version ? String(updateInfo.current_version) : '';
      const dismissed = store.get('ctx.dismissedUpdate', '');
      const rawUrl = String((updateInfo && updateInfo.release_url) || '');
      const safeUrl = /^https:\/\/github\.com\/Aoike123\/agy-lens(?:\/|$)/.test(rawUrl) ? rawUrl : '';
      const linkHtml = safeUrl
        ? `<a class="update-link" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(t('viewRelease'))}</a>`
        : '';
      const dismissBtn = `<button type="button" class="update-dismiss" data-dismiss-update aria-label="${esc(t('dismissUpdate'))}" title="${esc(t('dismissUpdate'))}">${CLOSE_ICON}</button>`;
      const isProgress = updateState === 'installing' || updateState === 'reloading';
      el.classList.toggle('is-err', updateState === 'error');
      el.classList.toggle('is-progress', isProgress);

      if (isProgress) {
        const ver = updatingVersion || latest;
        const label = formatUpdateProgressText(ver, updateProgress);
        const rawPct = updateState === 'reloading'
          ? 100
          : (updateProgress && typeof updateProgress.pct === 'number' && Number.isFinite(updateProgress.pct)
            ? Math.max(0, Math.min(100, Math.round(updateProgress.pct)))
            : null);
        const isDone = updateState === 'reloading' || rawPct === 100;
        const pctText = rawPct !== null ? `${rawPct}%` : t('updatingBtn');
        const fillStyle = rawPct !== null ? `width:${rawPct}%` : '';
        const fillCls = `update-progress-fill${rawPct === null ? ' is-indeterminate' : ''}${isDone ? ' is-done' : ''}`;
        const existingBar = el.querySelector('[data-update-progress]');
        const existingLabel = existingBar ? el.querySelector('[data-update-label]') : null;
        const existingPct = existingBar ? el.querySelector('[data-update-pct]') : null;
        const existingFill = existingBar ? el.querySelector('[data-update-fill]') : null;
        if (existingBar && existingLabel && existingPct && existingFill && typeof window.document?.createTreeWalker === 'function') {
          existingLabel.textContent = label;
          existingPct.textContent = pctText;
          if (rawPct !== null) {
            existingBar.setAttribute('aria-valuenow', String(rawPct));
            existingFill.classList.remove('is-indeterminate');
            if (existingFill.style) existingFill.style.width = `${rawPct}%`;
          } else {
            existingBar.removeAttribute('aria-valuenow');
            existingFill.classList.add('is-indeterminate');
            if (existingFill.style) existingFill.style.width = '';
          }
          existingFill.classList.toggle('is-done', isDone);
        } else {
          const ariaVal = rawPct !== null ? ` aria-valuenow="${rawPct}"` : '';
          const styleAttr = fillStyle ? ` style="${fillStyle}"` : '';
          el.innerHTML = `<div class="update-head"><span class="update-msg num"><span class="spin" aria-hidden="true"></span><span class="ellipsis" data-update-label>${esc(label)}</span></span>`
            + `<span class="update-acts"><span class="update-pct num" data-update-pct>${esc(pctText)}</span></span></div>`
            + `<div class="update-progress" data-update-progress role="progressbar" aria-valuemin="0" aria-valuemax="100"${ariaVal}>`
            + `<div class="${fillCls}" data-update-fill${styleAttr}></div></div>`;
        }
        el.hidden = false;
        return;
      }

      if (updateState === 'restart-needed') {
        const ver = updatingVersion || latest;
        el.innerHTML = `<span class="update-msg num"><span class="update-dot is-ok" aria-hidden="true"></span><span class="ellipsis">${esc(t('updateRestartNeeded', ver))}</span></span>`
          + `<span class="update-acts"><button type="button" class="update-install-btn" data-reload-panel>${esc(t('updateReloadBtn'))}</button>${dismissBtn}</span>`;
        el.hidden = false;
        return;
      }

      if (updateState === 'error') {
        const msgText = t('updateFailed', updateError);
        el.innerHTML = `<span class="update-msg num" title="${esc(updateError || msgText)}"><span class="update-dot is-err" aria-hidden="true"></span><span class="ellipsis">${esc(msgText)}</span></span>`
          + `<span class="update-acts"><button type="button" class="update-install-btn" data-install-update>${esc(t('updateRetry'))}</button>`
          + `<button type="button" class="update-cmd-btn" data-copy-update>${esc(t('copyUpdateCmd'))}</button>${linkHtml}${dismissBtn}</span>`;
        el.hidden = false;
        return;
      }

      if (!updateInfo || !updateInfo.update_available || !latest || dismissed === latest) {
        el.hidden = true;
        el.innerHTML = '';
        return;
      }

      const primaryBtn = updateInfo.can_self_update !== false
        ? `<button type="button" class="update-install-btn" data-install-update>${esc(t('updateNow'))}</button>`
        : `<button type="button" class="update-cmd-btn" data-copy-update>${esc(t('copyUpdateCmd'))}</button>`;
      el.innerHTML = `<span class="update-msg num"><span class="update-dot" aria-hidden="true"></span><span class="ellipsis">${esc(t('updateAvailable', latest, current))}</span></span>`
        + `<span class="update-acts">${primaryBtn}${linkHtml}${dismissBtn}</span>`;
      el.hidden = false;
    }

    async function copyUpdateCommand(btn) {
      const cmd = updateInstallCommand();
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(cmd);
        } else {
          throw new Error('no clipboard');
        }
      } catch {
        const ta = document.createElement('textarea');
        ta.value = cmd;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      if (btn) {
        btn.textContent = t('copied');
        setTimeout(() => {
          const curBtn = $('update-banner')?.querySelector('[data-copy-update]');
          if (curBtn) curBtn.textContent = t('copyUpdateCmd');
        }, 1500);
      }
    }

    function reloadPanel() {
      if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
        window.location.reload();
        return true;
      }
      return false;
    }

    async function waitForUpdatedReload(targetVer, prevVer) {
      await new Promise((r) => setTimeout(r, 500));
      for (let i = 0; i < UPDATE_RELOAD_MAX_ATTEMPTS; i += 1) {
        try {
          const res = await getJson('/api/update');
          if (res && typeof res === 'object' && !res.error) {
            const cur = res.current_version ? String(res.current_version) : '';
            if ((targetVer && cur === targetVer) || (!res.update_available && cur && cur !== prevVer)) {
              if (reloadPanel()) return;
              break;
            }
          }
        } catch { /* sidecar restarting: ignore transient connection failures */ }
        await new Promise((r) => setTimeout(r, UPDATE_RELOAD_POLL_MS));
      }
      updateState = 'restart-needed';
      renderUpdateBanner();
    }

    async function installUpdate() {
      if (updateState === 'installing' || updateState === 'reloading') return;
      const targetVer = updateInfo && updateInfo.latest_version ? String(updateInfo.latest_version) : updatingVersion;
      const prevVer = updateInfo && updateInfo.current_version ? String(updateInfo.current_version) : updatePreviousVersion;
      updateState = 'installing';
      updateError = '';
      updatingVersion = targetVer || '';
      updatePreviousVersion = prevVer || '';
      updateProgress = { stage: 'checking', pct: null, loaded: 0, total: null, files_done: 0, files_total: 0 };
      store.remove('ctx.dismissedUpdate');
      renderUpdateBanner();
      startUpdateProgressPoll();
      try {
        const res = await postJson('/api/update/install', targetVer ? { version: targetVer } : {}, { timeoutMs: 120000 });
        stopUpdateProgressPoll();
        if (!res || res.error || !res.ok) {
          throw new Error((res && (res.message || res.error)) || 'Update failed');
        }
        const resolvedVer = res.version ? String(res.version) : updatingVersion;
        updatingVersion = resolvedVer;
        if (!res.updated) {
          updateProgress = null;
          if (!reloadPanel()) {
            updateState = 'restart-needed';
            renderUpdateBanner();
          }
          return;
        }
        updateProgress = { stage: 'restarting', pct: 100 };
        updateState = 'reloading';
        renderUpdateBanner();
        await waitForUpdatedReload(resolvedVer, prevVer || (res.previous_version ? String(res.previous_version) : ''));
      } catch (err) {
        stopUpdateProgressPoll();
        updateProgress = null;
        updateState = 'error';
        updateError = (err && err.message) || String(err);
        renderUpdateBanner();
      }
    }

    async function checkUpdate({ refresh = false } = {}) {
      if (updateState === 'installing' || updateState === 'reloading' || updateState === 'restart-needed') {
        return;
      }
      const nowMs = Date.now();
      lastUpdateCheckAt = nowMs;
      if (refresh) lastManualUpdateForceAt = nowMs;
      try {
        const res = await getJson('/api/update', refresh ? { refresh: 'true' } : null);
        if (res && typeof res === 'object' && !res.error) {
          updateInfo = res;
          if (updateState === 'error' && !res.update_available) {
            updateState = 'idle';
            updateError = '';
          }
          renderUpdateBanner();
        }
      } catch { /* update check is best-effort and never blocks panel startup */ }
    }

    function keepScroll(fn) {
      const y = window.scrollY;
      fn();
      if (window.scrollY !== y) window.scrollTo(0, y);
    }

    function setMeta(id, html, tip) {
      const el = $(`${id}-meta`);
      if (!el) return;
      el.innerHTML = html;
      el.hidden = !html;
      if (tip !== undefined) el.title = tip;
    }

    let overview;
    let quota;
    let history;

    function syncRefreshButton() {
      const btn = $('refresh');
      if (!btn) return;
      const busy = Boolean(
        (tab === 'overview' && overview && overview.isSpinning())
        || (tab === 'quota' && quota && quota.loader.loading)
        || (tab === 'history' && history && (history.loader.loading || (history.isCleanupBusy && history.isCleanupBusy()))),
      );
      btn.classList.toggle('busy', busy);
      btn.setAttribute('aria-busy', String(busy));
      const tip = t('refreshTip', tab === 'overview' ? 3 : 60);
      btn.title = tip;
      btn.setAttribute('aria-label', tip);
    }

    overview = createOverviewController({
      pane: panes.overview,
      conversationId,
      getConversationId: () => (window.sidecar && window.sidecar.conversationId) || conversationId,
      getWorkspace: () => workspace,
      getTab: () => tab,
      getHistoryLoader: () => history && history.loader,
      getQuotaLoader: () => quota && quota.loader,
      openKeys,
      getT: () => t,
      getLang: () => lang,
      getJson,
      postJson,
      keepScroll,
      onSpinChange: syncRefreshButton,
    });

    quota = createQuotaController({
      pane: panes.quota,
      store,
      openKeys,
      getTab: () => tab,
      getHistoryData: () => (history ? history.loader.data : null),
      getT: () => t,
      getLang: () => lang,
      getJson,
      postJson,
      keepScroll,
      setMeta,
      onBusyChange: syncRefreshButton,
      onDataChange: () => {
        const ov = quota ? poolNameOverridesFromQuota(quota.loader.data) : null;
        const namesChanged = ov !== null && setPoolNameOverrides(ov);
        if (namesChanged) {
          try { store.set('ctx.poolNames', JSON.stringify(ov)); } catch { /* ignore */ }
        }
        if (history) {
          history.syncFromQuota();
          if (namesChanged && history.loader.data && tab === 'history') history.paint();
        }
        if (overview) {
          overview.syncWeekly();
          if (namesChanged && overview.getReport() && tab === 'overview') overview.paint();
        }
      },
      onWakeComplete: () => {
        if (history && !history.loader.loading) history.loader.load({ refresh: true, silent: true });
      },
    });

    history = createHistoryController({
      pane: panes.history,
      store,
      openKeys,
      getTab: () => tab,
      getConversationId: () => (window.sidecar && window.sidecar.conversationId) || conversationId,
      getQuotaData: () => (quota ? quota.loader.data : null),
      getT: () => t,
      getLang: () => lang,
      getJson,
      postJson,
      keepScroll,
      setMeta,
      onBusyChange: syncRefreshButton,
      onPricingSynced: () => {
        if (overview && overview.getReport()) overview.refresh({ force: true });
      },
      onDataChange: () => {
        if (quota && (quota.loader.data || quota.loader.error)) quota.paint();
        if (overview) overview.syncWeekly();
      },
    });

    function ensureQuotaForHistory(force = false) {
      if (quota.loader.loading) return;
      if (force || !quota.loader.data || Date.now() - quota.loader.loadedAt > QUOTA_STALE_MS) {
        quota.loader.load({ refresh: force, silent: true });
      }
    }

    function ensureHistoryForQuota(force = false) {
      if (history.loader.loading) return;
      if (force || !history.loader.data || Date.now() - history.loader.loadedAt > HISTORY_STALE_MS) {
        history.loader.load({ refresh: force, silent: true });
      }
    }

    function applyStatic() {
      document.documentElement.lang = localeFor(lang);
      document.querySelectorAll('[data-i18n]').forEach((el) => {
        el.textContent = t(el.getAttribute('data-i18n'));
      });
      const pill = $('lang');
      if (pill) {
        pill.setAttribute('aria-label', t('langAria'));
        pill.querySelectorAll('[data-lang]').forEach((b) => {
          b.setAttribute('aria-pressed', String(b.dataset.lang === lang));
        });
      }
      syncRefreshButton();
    }

    function setTab(next) {
      tab = TABS.includes(next) ? next : 'overview';
      store.set('ctx.tab', tab);
      document.querySelectorAll('.tab').forEach((b) => {
        const on = b.dataset.tab === tab;
        b.setAttribute('aria-selected', String(on));
        b.tabIndex = on ? 0 : -1;
      });
      TABS.forEach((k) => { panes[k].hidden = k !== tab; });
      syncRefreshButton();
      if (tab === 'overview') {
        overview.syncWeekly();
        overview.ensureWeekly();
        overview.refresh();
      } else if (tab === 'quota') {
        quota.loader.open();
        if (typeof quota.onVisible === 'function') quota.onVisible();
        ensureHistoryForQuota(false);
      } else {
        history.loader.open();
        ensureQuotaForHistory(false);
      }
    }

    function setLang(next) {
      lang = normalizeLang(next);
      t = createTranslator(lang);
      store.set('ctx.lang', lang);
      applyStatic();
      renderUpdateBanner();
      overview.paint();
      if (quota.loader.data || quota.loader.loading || quota.loader.error) quota.paint();
      if (history.loader.data || history.loader.loading || history.loader.error) history.paint();
      history.refreshShareCard();
      history.refreshCleanup();
    }

    function autoRefreshActive() {
      if (document.hidden) return;
      if (tab === 'quota') {
        if (quota.loader.data) {
          quota.loader.load({ refresh: false, silent: true });
          ensureHistoryForQuota(false);
        } else if (quota.loader.error) {
          quota.loader.load({ refresh: false, silent: false });
          ensureHistoryForQuota(false);
        }
      } else if (tab === 'history') {
        if (history.loader.data) {
          history.loader.load({ refresh: false, silent: true });
          ensureQuotaForHistory(false);
        } else if (history.loader.error) {
          history.loader.load({ refresh: false, silent: false });
          ensureQuotaForHistory(false);
        }
      }
    }

    function onWake() {
      if (document.hidden) return;
      if (Date.now() - lastUpdateCheckAt >= UPDATE_WAKE_THROTTLE_MS) {
        checkUpdate({ refresh: false });
      }
      if (tab === 'overview') { overview.refresh(); return; }
      if (tab === 'quota') {
        quota.tickCountdowns();
        if (typeof quota.onVisible === 'function') quota.onVisible();
        if (quota.loader.data && Date.now() - quota.loader.loadedAt > QUOTA_STALE_MS) quota.loader.load({ refresh: false, silent: true });
        else if (!quota.loader.data && quota.loader.error) quota.loader.load({ refresh: false, silent: false });
        ensureHistoryForQuota(false);
      } else if (tab === 'history') {
        if (history.loader.data && Date.now() - history.loader.loadedAt > HISTORY_STALE_MS) history.loader.load({ refresh: false, silent: true });
        else if (!history.loader.data && history.loader.error) history.loader.load({ refresh: false, silent: false });
        ensureQuotaForHistory(false);
      }
    }

    document.querySelector('.tabs').addEventListener('click', (e) => {
      const b = e.target.closest('.tab');
      if (b) setTab(b.dataset.tab);
    });

    document.querySelector('.tabs').addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const i = TABS.indexOf(tab) + (e.key === 'ArrowRight' ? 1 : -1);
      setTab(TABS[(i + TABS.length) % TABS.length]);
      const btn = document.querySelector(`.tab[data-tab="${tab}"]`);
      if (btn) btn.focus();
    });

    $('refresh').addEventListener('click', () => {
      checkUpdate({ refresh: Date.now() - lastManualUpdateForceAt >= UPDATE_MANUAL_FORCE_COOLDOWN_MS });
      if (tab === 'overview') overview.refresh({ force: true });
      else if (tab === 'quota') {
        quota.loader.load({ refresh: true, silent: false });
        ensureHistoryForQuota(true);
      } else {
        history.clearPricingNotice();
        history.loader.load({ refresh: true, silent: false });
        history.refreshCleanup({ reload: true });
        ensureQuotaForHistory(true);
      }
    });

    $('lang').addEventListener('click', (e) => {
      const b = e.target.closest('[data-lang]');
      if (b && b.dataset.lang !== lang) setLang(b.dataset.lang);
    });

    document.addEventListener('click', (e) => {
      if (e.target.closest('[data-install-update]')) { installUpdate(); return; }
      if (e.target.closest('[data-reload-panel]')) { reloadPanel(); return; }

      const copyUpd = e.target.closest('[data-copy-update]');
      if (copyUpd) { copyUpdateCommand(copyUpd); return; }

      if (e.target.closest('[data-dismiss-update]')) {
        const ver = (updateInfo && updateInfo.latest_version) || updatingVersion || '';
        if (ver) {
          store.set('ctx.dismissedUpdate', String(ver));
        }
        updateState = 'idle';
        updateError = '';
        renderUpdateBanner();
        return;
      }

      const goTab = e.target.closest('[data-go-tab]');
      if (goTab) { setTab(goTab.dataset.goTab); return; }

      const retryBtn = e.target.closest('[data-retry]');
      if (retryBtn) {
        if (retryBtn.dataset.retry === 'quota') quota.loader.load({ refresh: true, silent: false });
        else if (retryBtn.dataset.retry === 'history') {
          history.clearPricingNotice();
          history.loader.load({ refresh: true, silent: false });
          ensureQuotaForHistory(true);
        }
        return;
      }

      const hv = e.target.closest('[data-hview]');
      if (hv) { history.setHistoryView(hv.dataset.hview, false); return; }

      const sp = e.target.closest('[data-speriod]');
      if (sp) { history.setSessionsPeriod(sp.dataset.speriod); return; }

      const sg = e.target.closest('[data-sgroup]');
      if (sg) { history.setSessionsGroup(sg.dataset.sgroup); return; }

      const sproj = e.target.closest('[data-sproj]');
      if (sproj) { history.setSessionsProject(sproj.dataset.sproj); return; }

      const hs = e.target.closest('[data-hsort]');
      if (hs) { history.setListSort(hs.dataset.hsort); return; }

      const hsrc = e.target.closest('[data-hsource]');
      if (hsrc) { history.setListSource(hsrc.dataset.hsource); return; }

      const lproj = e.target.closest('[data-lproj]');
      if (lproj) { history.setListProject(lproj.dataset.lproj); return; }

      if (e.target.closest('[data-hide-sub]')) { history.toggleHideSubagents(); return; }
      if (e.target.closest('#history-search-clear')) { history.setSearchQuery('', { clearInput: true }); return; }
      if (e.target.closest('[data-share-card]')) { history.openShareCard(); return; }
      if (e.target.closest('[data-open-cleanup]')) { history.openCleanup(); return; }
      const cleanConv = e.target.closest('[data-cleanup-conv]');
      if (cleanConv) { history.openCleanup(cleanConv.dataset.cleanupConv); return; }
      if (e.target.closest('[data-sync-prices]')) { history.syncPricing(); return; }

      const modBtn = e.target.closest('[data-toggle-models]');
      if (modBtn) { history.toggleModels(modBtn); return; }

      if (e.target.closest('[data-more-sessions]')) { history.moreSessions(); return; }
      if (e.target.closest('[data-more-list]')) { history.moreList(); return; }

      const scale = e.target.closest('[data-qscale]');
      if (scale) { quota.setCycleScale(scale.dataset.qscale, false); return; }
      const qp = e.target.closest('[data-qperiod]');
      if (qp) { quota.setCyclePeriod(qp.dataset.qperiod, false); return; }

      const pBtn = e.target.closest('[data-period]');
      if (pBtn) history.setPeriod(pBtn.dataset.period, false);
    });

    panes.quota.addEventListener('keydown', (e) => {
      if (e.target.closest?.('[data-qscale]') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        const i = CYCLE_SCALES.indexOf(quota.getCycleScale()) + (e.key === 'ArrowRight' ? 1 : -1);
        quota.setCycleScale(CYCLE_SCALES[(i + CYCLE_SCALES.length) % CYCLE_SCALES.length], true);
      }
      if (e.target.closest && e.target.closest('[data-qperiod]') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        const i = CYCLE_PERIODS.indexOf(quota.getCyclePeriod()) + (e.key === 'ArrowRight' ? 1 : -1);
        quota.setCyclePeriod(CYCLE_PERIODS[(i + CYCLE_PERIODS.length) % CYCLE_PERIODS.length], true);
      }
    });

    panes.history.addEventListener('input', (e) => {
      if (e.target && e.target.id === 'history-search') {
        history.setSearchQuery(e.target.value);
      }
    });

    panes.history.addEventListener('keydown', (e) => {
      if (e.target && e.target.id === 'history-search' && e.key === 'Escape' && history.getSearchQuery()) {
        e.preventDefault();
        e.target.value = '';
        history.setSearchQuery('');
        return;
      }
      if (e.target.closest && e.target.closest('.seg') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        const i = HISTORY_VIEWS.indexOf(history.getHistoryView()) + (e.key === 'ArrowRight' ? 1 : -1);
        history.setHistoryView(HISTORY_VIEWS[(i + HISTORY_VIEWS.length) % HISTORY_VIEWS.length], true);
        return;
      }
      if (e.target.closest && e.target.closest('.period-bar') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        const i = PERIODS.indexOf(history.getPeriod()) + (e.key === 'ArrowRight' ? 1 : -1);
        history.setPeriod(PERIODS[(i + PERIODS.length) % PERIODS.length], true);
      }
    });

    document.addEventListener('toggle', (e) => {
      const d = e.target;
      if (!d || !d.matches || !d.matches('details[data-key]')) return;
      if (d.open) openKeys.add(d.dataset.key); else openKeys.delete(d.dataset.key);
      if (d.open) history.expandChildren(d);
    }, true);

    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);

    async function start() {
      applyStatic();
      if (window.sidecar && window.sidecar.getWorkspaceUris) {
        let workspaceChangedByEvent = false;
        if (window.sidecar.onWorkspaceChange) {
          window.sidecar.onWorkspaceChange((next) => {
            workspaceChangedByEvent = true;
            const w = (next && next[0]) || '';
            if (w !== workspace) {
              workspace = w;
              overview.resetCache();
              overview.refresh();
            }
          });
        }
        try {
          const wsPromise = Promise.resolve(window.sidecar.getWorkspaceUris());
          let timedOut = false;
          let wsTimer = null;
          const uris = await Promise.race([
            wsPromise,
            new Promise((resolve) => {
              wsTimer = setTimeout(() => { timedOut = true; resolve(null); }, WORKSPACE_INIT_TIMEOUT_MS);
            }),
          ]);
          if (wsTimer !== null) clearTimeout(wsTimer);
          if (!timedOut) {
            if (!workspaceChangedByEvent) workspace = (uris && uris[0]) || '';
          } else {
            wsPromise.then((lateUris) => {
              if (workspaceChangedByEvent) return;
              const lateWs = (lateUris && lateUris[0]) || '';
              if (lateWs !== workspace) {
                workspace = lateWs;
                overview.resetCache();
                overview.refresh();
              }
            }, () => {});
          }
        } catch { /* no workspace */ }
      }
      setTab(tab);
      booted = true;
      checkUpdate({ refresh: false });
      setInterval(() => overview.refresh(), POLL_MS);
      setInterval(() => quota.tickCountdowns(), 1000);
      setInterval(autoRefreshActive, AUTO_REFRESH_MS);
      setInterval(() => {
        if (!document.hidden) checkUpdate({ refresh: false });
      }, UPDATE_POLL_MS);
    }

    start().catch(showBootError);
  } catch (err) {
    showBootError(err);
  }
}
