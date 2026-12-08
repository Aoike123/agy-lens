# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [2.10.2] - 2026-12-08

### Fixed

- **Cleanup item selection flicker** (`sidecars/agy-lens/web/views/cleanup.js`, `sidecars/agy-lens/web/styles.css`, `tests/frontend-hardening.test.mjs`): switched cleanup selection, preset, option-switch, notice, confirmation, and preview updates from full `#cleanup-body.innerHTML` teardowns to targeted in-place DOM updates (`#cleanup-notice`, `#cleanup-summary`, `#cleanup-dock`, row `.is-selected`, and switch attributes) while incrementing `previewSeq` on reschedule to discard stale in-flight previews; scoped `.chk:not(:checked):not(:disabled):hover` so hovering a checked checkbox no longer overrides `.chk:checked` accent styling, and added a frontend hardening regression test verifying zero `#cleanup-body.innerHTML` rewrites across selection toggles and concurrent previews.

## [2.10.1] - 2026-12-06

### Changed

- **Embedded native cleanup subview inside History tab** (`sidecars/agy-lens/web/{app,format,i18n}.js`, `sidecars/agy-lens/web/styles.css`, `sidecars/agy-lens/web/views/{cleanup,history}.js`, `tests/frontend-hardening.test.mjs`): replaced the standalone modal overlay with a 4th subview (`Clean up` / `清理历史`) in the full-width `.seg` bar, reusing `.search-box`, `.fchip` sort/source/preset filters, `.filters.proj-filters` project chips, collapsible `.cleanup-opts` with `.switch-track` toggles, `.conv-list` + `.quiet-btn` pagination, custom dark `.chk` checkboxes, a sticky `.cleanup-dock` live space preview & two-step confirmation bar, and silent-poll protection during active cleanup interactions; updated frontend hardening tests to verify `renderCleanupViewHtml`.

## [2.10.0] - 2026-12-06

### Added

- **History & `agy-hub` subagent cascade cleanup** (`sidecars/agy-lens/lib/cleanup.mjs`, `sidecars/agy-lens/main.mjs`, `sidecars/agy-lens/web/views/{cleanup,history}.js`, `sidecars/agy-lens/web/{app,i18n}.js`, `sidecars/agy-lens/web/styles.css`, `tests/cleanup.test.mjs`): added batch and per-session history cleanup backed by `/api/history/cleanup/{summary,preview,execute}`, deleting desktop conversations (with native subagent trees leaves-first) via `ConversationService/DeleteConversation` and CLI databases while protecting the active conversation and running chats, cascading into `plugin_data/agy-hub` with `history.jsonl.lock.d`-compatible ticket locking (skipping live/pending runs, cleaning `runs/`, `approvals/`, dead `browser-profiles/`, `conversation-cache.json`, orphan `agy-hub` runs, and unreferenced Codex/DSH backend session files), and keeping `vault/usage-ledger.json` statistics intact by default with an opt-in purge toggle.

### Fixed

- **Floating/sliding `reset_time` duplicate cycles & auto-wake detection** (`sidecars/agy-lens/lib/{quota,wake}.mjs`, `sidecars/agy-lens/web/views/quota.js`, `tests/{backend,frontend}-hardening.test.mjs`): collapsed unexpired zero-usage cycles whose `reset_time` slides forward before first consumption into a single `floating_reset` cycle (and self-healed previously persisted phantom cycles while preserving prior early-reset `ended_at` boundaries and genuinely expired zero-usage cycles), updated `isPoolPendingStart` / `isPoolActivelyRunning` so auto-wake recognizes confirmed floating-reset pools, and rendered floating-reset full weekly pools as pending-start without countdown drift.

## [2.9.2] - 2026-12-06

### Fixed

- **Backend concurrency, cache coherence, and hot-path I/O hardening** (`sidecars/agy-lens/main.mjs`, `sidecars/agy-lens/lib/{history,pb,catalog,pricing,updater}.mjs`): added a stamp-cached lightweight subagent parent index (`loadParentLinks`, `findSubagentSources` skipping full `history-cache.json` / SQLite scans on `/api/report` cache hits and refusing to cache transient lock or `EACCES` read failures), tracked `cacheDirty` to avoid rewriting unchanged `history-cache.json` while syncing vault-corrected call breakdowns and merging external vault writes before atomic flush, serialized `scanHistory` with full-observation + `peak_unsaturated` `cyclesSig` signatures, isolated per-workspace `reportCache` + `reportInFlight` coalescing with cross-workspace eviction when a DB disappears, clamped cycle-derived daily calendars to at most 3,650 days, skipped redundant `model-catalog.json` writes via on-disk comparison, destroyed abandoned redirect/non-2xx HTTPS responses, and added prefix-scoped deferred `cleanDataDir` GC for expired `.tmp` and excess `.corrupt-*` files.
- **Frontend anti-freeze, timeout/abort, and background throttling** (`sidecars/agy-lens/web/{app,format}.js`, `sidecars/agy-lens/web/views/{overview,quota,history,share-card,share-gif}.js`): bounded `getWorkspaceUris()` startup wait to 3s while preserving `onWorkspaceChange` precedence, enforced total deadlines and immediate `AbortSignal` propagation across both `fetch` and `res.json()`, queued forced `makeLoader` refreshes without dropping `silent` semantics, enabled automatic retry after transient first-load failures, guarded overview renders against conversation/workspace drift, paused quota wake polling and share-card ambient/clock loops when `document.hidden`, added exponential backoff retries on transient/HTTP-200 wake errors, aligned pricing sync timeout to 25s, and switched poster/role-card GIF exports to cooperative `encodeGifAsync` yielding before palette quantization and between frames with early `maxBytes` abort.

### Changed

- **Security, installer, and automated test hardening** (`bin/cli.mjs`, `scripts/install.{sh,ps1}`, `sidecars/agy-lens/lib/{wake,quota,updater,vault,share-assets}.mjs`, `tests/{backend,frontend}-hardening.test.mjs`): added loopback/disconnect guards on LS RPCs, prototype-pollution and TOCTOU checks for auto-wake, installer lock + `SHA256SUMS.txt` verification, and 53 automated backend/frontend hardening tests.

## [2.9.1] - 2026-12-04

### Fixed

- **Segment billing-lag attribution, rebound cost conservation, and vault directory guard** (`sidecars/agy-lens/lib/{history,calibration,vault}.mjs`): added a 90s settlement-lag boundary risk model (`boundaryLagRiskCost`, `mergeRawSegInto`) that reconciles adjacent local quota windows sharing delayed post-call deductions even when the trailing window also has small local calls (preventing false high-slow / low-surge dipoles), defers display splits across ambiguous lag boundaries, marks unsettled live-tail segments as `low_confidence`, keeps cycle `observed_cost_usd` strictly equal to the sum of segments (routing post-plateau and rebound-plateau calls cleanly to `tail` and halting at the first matching cycle), avoids misclassifying unpriced local calls as external drops in `filterExternalSegments`, and stops `readJsonDurable` from quarantining directories on `EISDIR`.

### Changed

- **Unified crisp SVG close/clear icon buttons** (`sidecars/agy-lens/web/{format,app,i18n}.js`, `sidecars/agy-lens/web/styles.css`, `sidecars/agy-lens/web/views/{quota,history}.js`): replaced the inline `[← 返回]` drill-down button with a right-aligned icon close button and exported shared `CLOSE_ICON` to upgrade `.update-dismiss` and `.search-clear` from `&times;` text entities to consistent, flex-centered SVG icon buttons.

## [2.9.0] - 2026-12-04

### Added

- **Multi-scale historical quota valuation (`Cycle` / `Day` / `Week`)** (`sidecars/agy-lens/lib/history.mjs`, `sidecars/agy-lens/web/{app,format,i18n,styles}.js`, `sidecars/agy-lens/web/views/quota.js`): added top-level `By cycle` / `By day` / `By week` scale switching (persisted in `ctx.cycleScale`), calendar-day and Monday–Sunday weekly `quota_scales` aggregations with interactive drill-down (clicking a day reveals that day's segments; clicking a week reveals its daily breakdown), and an in-cycle `Segment` / `Day` toggle inside weekly cycle drill-downs.

### Fixed

- **Quota segment valuation noise, false gap bars, and outlier distortion** (`sidecars/agy-lens/lib/quota.mjs`, `sidecars/agy-lens/lib/history.mjs`, `sidecars/agy-lens/web/views/quota.js`, `sidecars/agy-lens/web/styles.css`): rebuilt cycle observation normalization and segment coalescing to separate online idle time from true offline observation gaps (eliminating false hatched gap bars), absorb brief post-call quota lag spillovers before computing `external` usage, preserve exact cost conservation across cycle/segment/daily rollups, flag low-confidence tiny-delta segments (`low_confidence`) without triggering false burn-surge alerts, and cap extreme outliers with a robust P90/IQR-aware chart ceiling so normal segments stay readable.

## [2.8.8] - 2026-12-02

### Fixed

- **Include cache-read tokens in all total token metrics** (`sidecars/agy-lens/lib/{context,history}.mjs`, `sidecars/agy-lens/web/i18n.js`, `sidecars/agy-lens/web/views/{history,overview,share-card,share-styles,share-game}.js`): aligned History (`Totals`, `By session`, `Session list`, and `By model`), Overview (`This conversation` and `session.total_tokens`), conversation-level model sorting, and all 5 editorial Share Card styles (+ role-card effective-model / achievement / novel-equivalent metrics) with CLI and activity heatmaps by counting `input + output + cache_read` (`allTok`), adding the `seg-cache` segment to session/project usage bars and legends, and updating EN/ZH labels to `including cache reads` / `含缓存读取`.

## [2.8.7] - 2026-12-01

### Fixed

- **Early-reset cycle truncation across LS cache lag & non-full `100%` quota rounding** (`sidecars/agy-lens/lib/quota.mjs`, `sidecars/agy-lens/lib/history.mjs`, `sidecars/agy-lens/web/format.js`): `relinkPoolCycles` Pass 3 and `prepareQuotaCycles` now fall back from an inferred `next.cycle_start` to `next.first_seen_at` when LS cache lag or clock skew leaves `next.cycle_start < cur.observed_at - 120s`, ensuring superseded weekly cycles record `ended_at` cleanly instead of overlapping the replacement cycle's `cycle_cost_usd` and tail estimation; `pctText` now renders `99% < p < 100%` with 1 decimal capped at `99.9%` (never rounding partial usage up to `100%`) and `0 < p < 0.1%` as `<0.1%` so tiny in-flight reservation rebounds no longer look like a fresh reset.

## [2.8.6] - 2026-12-01

### Fixed

- **Duplicate model rows in Overview Output Speed & This conversation** (`sidecars/agy-lens/lib/context.mjs`, `sidecars/agy-lens/web/views/overview.js`): `collectSpeed` now normalizes display names (trimming/collapsing whitespace and consulting the live model catalog via `buildReport`) and merges generations whose raw model IDs differ (e.g. `planner_config.model_name` vs `chat_model.response_model` fallback, aliases, or literal display-name strings) before computing streaming speed, outlier filtering, TTFT, and recent bars — while keeping distinct explicit effort labels on a shared response model separate; Overview's `sessionHtml` now reuses `mergeModels(s.by_model)` so single-model alias splits no longer duplicate rows.

## [2.8.5] - 2026-12-01

### Fixed

- **Orchestrator pool routing, orphan pruning, and internal worker isolation** (`sidecars/agy-lens/lib/quota.mjs`, `sidecars/agy-lens/lib/catalog.mjs`, `sidecars/agy-lens/lib/pricing.mjs`, `sidecars/agy-lens/web/format.js`): stopped stripping `"Orchestrator"` to a bare name so `Orchestrator (Claude Opus 5.5)` / `Orchestrator (Opus)` / `orchestrator-sonnet` route to `claude_gpt` (or split Opus/Sonnet pools) with Claude pricing instead of falling into `gemini`, prevented internal execution workers such as `Gemini 4 Hydrogen (Orchestrator)` from leaking into `hidden_models`, pruned orphaned `Orchestrator (<Target>)` wrappers whose standalone target model was retired (e.g. `Orchestrator (Argon)`), and refreshed `quota-raw.json` whenever the language server's model roster or summary groups change.

## [2.8.4] - 2026-12-01

### Fixed

- **Dynamic `claude_gpt` pool display names across History, Overview, and Quota charts** (`sidecars/agy-lens/lib/quota.mjs`, `sidecars/agy-lens/web/format.js`, `sidecars/agy-lens/web/app.js`, `sidecars/agy-lens/web/views/{history,overview,quota}.js`): `parseQuota` now emits `short_label` for `claude_gpt` pools based on active providers (e.g. `"Claude"` when GPT-OSS is absent), and the frontend replaces static `Claude/GPT` / `Claude / GPT` labels via `poolNameDict` overrides persisted in `ctx.poolNames` and synced live on quota updates.

## [2.8.3] - 2026-12-01

### Added

- **Durable critical-data vault (`<DATA_DIR>/vault/`)** (`sidecars/agy-lens/lib/vault.mjs`, `sidecars/agy-lens/lib/history.mjs`, `sidecars/agy-lens/main.mjs`): separated append-only `vault/usage-ledger.json` (15-minute buckets per conversation/model written as conversations are scanned, not only after deletion; migrates existing `history-cache.json` archives on first run) and `vault/cycle-snapshots.json` (freezes settled weekly cycle values/costs/calls after 1h or early reset and restores `frozen: true` if underlying history shrinks) from rebuildable caches. Includes 3-generation `.bak1`–`.bak3` rotation, atomic rename retries, `.corrupt-*` quarantine on parse/validation failure, and `AGY_LENS_VAULT_DIR` override support.

### Changed

- **Rolling 30-day cycle history window** (`sidecars/agy-lens/web/views/quota.js`, `sidecars/agy-lens/web/i18n.js`): changed the default cycle valuation window (`month` pill) from calendar month-start to a rolling 30-day window (`endDay - 29`) with matching `"30 days"` / `"近 30 天"` labels so month boundaries no longer hide recent cycles.
- **Durable `quota-cycles.json` persistence** (`sidecars/agy-lens/lib/quota.mjs`): switched `loadQuotaCycles` and `recordQuotaCycles` to `readJsonDurable` / `writeJsonDurable` so corrupt primary files are quarantined and recovered from backups instead of being overwritten by an empty ledger.

### Fixed

- **Sync quota pool members and labels with server group descriptions** (`sidecars/agy-lens/lib/quota.mjs`, `sidecars/agy-lens/web/views/quota.js`): `parseQuotaSummary` now extracts authoritative member lists from `"Models within this group: ..."` descriptions and `parseQuota` filters both visible and hidden pool members by exact family/base/display name match (falling back safely if unparsed or empty), removing retired models such as Gemini 4 Argon, Gemini 3.8 Flash, GPT-OSS 120B, and unlisted internal variants from pools and letting `claude_gpt` use its dynamic pool label (`Claude models` / `Claude 模型`).

## [2.8.2] - 2026-11-30

### Fixed

- **Weekly cycle drill-down falsely flagging "Other device" usage** (`sidecars/agy-lens/lib/history.mjs`): quota display/calibration segments now attribute each model call by its step completion time (step metadata fields 7/8/32) instead of its request start time, so long Claude/GPT responses that finish after a quota poll no longer leave a zero-call segment misclassified as `external`. Call rows gain an optional 7th element (completion ts); calendar windows still use the start time. `CACHE_VERSION` bumped to `7` (v4–v6 caches stay readable and are re-parsed).

## [2.8.1] - 2026-11-27

### Added

- **Live in-panel self-update progress bar** (`sidecars/agy-lens/lib/updater.mjs`, `sidecars/agy-lens/main.mjs`, `sidecars/agy-lens/web/{app.js,styles.css,i18n.js}`): added real-time download byte & installation stage reporting (`GET /api/update/progress`, covering `checking` → `downloading` with MB/KB readout → `verifying` SHA-256 → `extracting` → `installing` file count → `restarting`) rendered as a smooth hairline progress bar inside the top update banner.

### Fixed

- **Self-update `response too large` error & legacy `v2.4`–`v2.7` upgrade compatibility** (`sidecars/agy-lens/lib/updater.mjs`, `scripts/share-art/pack-share-assets.py`, `sidecars/agy-lens/share-art/`): raised `UPDATE_ZIP_MAX_BYTES` from `10 MiB` to `50 MiB`, `MAX_ZIP_TOTAL_BYTES` to `100 MiB`, `MAX_ZIP_ENTRY_BYTES` to `15 MiB`, and `UPDATE_DOWNLOAD_TIMEOUT_MS` to `60s`, added `sidecars/agy-lens/share-art` to `MANAGED_SUBDIRS` so obsolete art assets are pruned cleanly on upgrade, and repacked the 26 lossless Pixel Hero idle loops from 48 frames (6 fps) to exact uniform 32 frames (4 fps, 250 ms/frame, full 8 s loop) so `agy-lens-v2.8.1.zip` drops from `11.34 MiB` to `8.44 MiB` — safely below the old `10 MiB` cap so existing `v2.4`–`v2.7` installs can one-click self-update directly in-panel.

## [2.8.0] - 2026-11-27

### Added

- **Multi-cycle quota utilization summary (`Used / Total` · `Cycle left` · `Past unused`)** (`sidecars/agy-lens/web/{views/quota.js,styles.css,i18n.js}`): added a closed-loop utilization strip under each pool's **Cycle valuations** chart showing total available weekly quota across cycles in the active range (e.g. 4 cycles = `400%`), cumulative used `%`, live current-cycle remaining `%`, and expired unused past quota `%` (plus closed-cycle utilization % in tooltip) so users can see how much quota went unused and right-size their plan.
- **Lazy-start countdown hint & opt-in per-pool Auto-wake** (`sidecars/agy-lens/lib/wake.mjs`, `sidecars/agy-lens/main.mjs`, `sidecars/agy-lens/web/{views/quota.js,app.js,styles.css,i18n.js}`): displays `Starts on first use` (`首次使用后开始倒计时`) when a freshly reset pool reports `100%` with `reset_time: null`, and adds an opt-in **Auto-wake** switch (strictly OFF by default) on weekly limited pools (`GET /api/quota/wake`, `POST /api/quota/wake/config`). When enabled and a pool is pending start, sends strictly 1 minimal tool-disabled prompt via the pool's cheapest model through Antigravity's local `product.v1.ConversationService` and deletes (or archives as fallback) the temporary conversation — guarded by a persistent per-cycle latch (`pending_latched`), 12-hour hard cooldown, in-memory guard, strict lock-before-RPC disk write, and HTTP 400/404-only model fallback.

### Changed

- **Full-bleed edge-to-edge Share Modal layout** (`sidecars/agy-lens/web/{styles.css,views/share-card.js}`): removed the outer modal margin, `500px` width cap, inner dark box padding, and `58dvh / 504px / 380px` height caps so both 4:5 art posters and 1200×630 Pixel Hero cards scale smoothly via `ResizeObserver` to fill the entire viewport between compact header and footer bars.

## [2.7.0] - 2026-11-26

### Added

- **6-style Art Poster share gallery with full Night/Day themes** (`sidecars/agy-lens/web/views/{share-styles.js,share-card.js,share-frames.js,share-pixel.js}`, `sidecars/agy-lens/web/i18n.js`): expanded History Share Cards into 6 curated styles — **Mountain · Almanac** (`mountain`), **Abyssal · Trench** (`abyssal`), **Eclipse · Astrolabe** (`eclipse`), **Bauhaus · Overprint** (`bauhaus`), **Phosphor · Ribbon** (`phosphor`), and **Pixel · Hero** (`pixel-role`) — each crafted with bespoke Dark (Night) and Light (Day) visual editions and dynamic font scaling so hero totals, long model names, quips, and colophon spines render without clipping or truncation.
- **60fps WebGL1 shader stage & Live Photo / MP4 / GIF motion export** (`sidecars/agy-lens/web/views/{share-webgl.js,share-motion.js,share-gif.js}`, `sidecars/agy-lens/lib/share-assets.mjs`, `sidecars/agy-lens/main.mjs`): added dual-pass 60fps WebGL1 fragment shaders (perspective sea-surface caustics & standing curtain rays, total eclipse corona & clear-sky sundial halo, Constructivist subtractive overprint plate mechanics, 3D harmonic phosphor ribbons, and seamless alpine clouds) plus zero-dependency H.264 `.mp4` muxing, `GCamera:MotionPhoto` Live Photo (`.jpg`) XMP injection, serpentine Floyd-Steinberg GIF89a dithering, and native OS file-clipboard copy (`/api/share-copy-file`).

### Changed

- **Streamlined poster-first Share Modal UI** (`sidecars/agy-lens/web/{views/share-card.js,styles.css,i18n.js}`): consolidated style selection, Dark/Light theme, quip cycling, role profile inputs, motion format selection, and SVG copy into a compact top-right **Settings** popover and simplified the footer to a single calm action bar (`Copy image`, `Save motion`, `Copy motion`).

## [2.6.4] - 2026-11-26

### Changed

- **Removed fabricated `daily` quota limit inference & labels** (`sidecars/agy-lens/lib/quota.mjs`, `sidecars/agy-lens/web/i18n.js`): dropped the non-existent `daily` (`Daily limit` / `每日限额`) kind from `LIMIT_LABELS`, `LIMIT_ORDER`, `inferLimit`, `summaryLimitKind`, and `I18N.*.limitKinds` so fallback inference maps `≤5h` to `5h` and `>5h` (up to 31d) to `weekly`.
- **Summary-first quota pool grouping** (`sidecars/agy-lens/lib/quota.mjs`): parse `RetrieveUserQuotaSummary` before grouping per-model entries so models matched by summary description or sharing a sole summary bucket stay unified in one pool even when legacy per-model `quotaInfo` caches are partially out of sync, while preserving separate unlimited pools and server-split groups.

## [2.6.3] - 2026-11-26

### Fixed

- **Freshly reset & stale-fallback quota display** (`sidecars/agy-lens/lib/quota.mjs`, `sidecars/agy-lens/web/{format.js,views/quota.js}`): use `RetrieveUserQuotaSummary` limits authoritatively once a pool matches (preventing stale or `<24h` per-model `quotaInfo` from leaking as a phantom `≈Daily limit`), attach summary buckets cleanly when all models in a pool reset to `100%` without a `resetTime`, stop classifying explicit `weekly` / `5h` / `daily` limits at `100%` with no `resetTime` as unlimited (`Unlimited · no reset`), omit misleading `No reset time` labels on full windows, and fall back to reference valuation instead of showing prior-cycle spend under a freshly reset `0%`-used weekly bar.
- **Immediate early-reset cycle closing** (`sidecars/agy-lens/lib/quota.mjs`, `sidecars/agy-lens/main.mjs`): close an open used weekly cycle (`ended_at`) as soon as live summary reports `100%` remaining with `reset_time: null` before its original reset deadline, preserve that boundary across relinking without falsely chaining the next cycle to the cancelled `reset_time`, and include `ended_at` in `cyclesSig` so History / Cycle valuations immediately clear the stale `Current` badge and record the early reset.

## [2.6.2] - 2026-11-24

### Fixed

- **Responsive cycle drill-down layout & bar-fitted selection glow** (`sidecars/agy-lens/web/{views/quota.js,styles.css}`): converted `.cy-stage` to a CSS Grid overlay with `@container cy-stage` queries (`< 380px` 3-row inspector card / `≥ 380px` 2-row compact strip) and 5 invariant-height slots so narrow side panes never crush badges (`跨空闲时段` / `With idle gap`), clip the footer, or shift bar heights on hover; grouped `.wcy-head-drill` nav/stats for graceful wrapping; moved the luminous `.cbar`-matched `brightness(1.15) drop-shadow(...)` glow onto `.sbar-fill` (and `.sbar.is-ext` for external segments) so selection tightly wraps only the filled bar height rather than the full empty track.

## [2.6.1] - 2026-11-24

### Added

- **Project grouping & filtering in History** (`sidecars/agy-lens/lib/history.mjs`, `sidecars/agy-lens/web/{views/history.js,app.js,styles.css,i18n.js}`): reads Antigravity's native `project_id` / `workspace_uris` and `config/projects/*.json` official names (skipping internal sidecar configs and persisting `project_id` / `project_name` in `history-cache.json` across DB pruning so renamed paths under the same project ID unify automatically); adds a **By project / Flat** toggle (`按项目 / 平铺`), aggregated collapsible project cards summing tokens, costs, subagents, and time-locked weekly quota `%`, plus project filter pills across **By session** and **Session list** (matching project names in search too).

## [2.6.0] - 2026-11-24

### Changed

- **Segmented time-locked per-cycle weekly quota accounting** (`sidecars/agy-lens/lib/history.mjs`, `sidecars/agy-lens/web/{format.js,views/history.js,views/overview.js,i18n.js}`): separated USD-to-quota cycle pricing (scoped under Quota → **Cycle valuations**) from History accounting so `Today / 7d / 30d / All` strictly sum official per-cycle consumption (`period_quota`) on each period's own real scale rather than flattening past cycles against the latest `weekly_value_usd`. Includes per-cycle capped unpolled tail estimation (for both ended cycles and active live cycles after the last poll), pre-tracking and inter-cycle gap estimation anchored to the earliest/nearest known cycle so historical usage never drops to `0%`, neutral muted `Live` / `官方同步` status styling without false red/yellow budget alerts, exact `≈`-free readouts when 100% officially observed, and composable observed + tail + earlier-unrecorded tooltip breakdowns.
- **Segment-locked conversation & model quota attribution** (`sidecars/agy-lens/lib/history.mjs`, `sidecars/agy-lens/web/{format.js,views/overview.js}`): credits each conversation subtree (`total.quota_pct_by_pool`) and per-period model row (`by_model[].periods[].quota_pct`) at the settled segment or cycle price when its calls ran (summing cleanly across multi-cycle projects and preserving full conservation against `period_quota`), while seamlessly falling back per pool to `weekly_value_usd` so session weekly quota labels remain visible across all pools.

## [2.5.0] - 2026-11-24

### Added

- **Interactive in-cycle burn-rate segment drill-down** (`sidecars/agy-lens/lib/{quota.mjs,history.mjs}`, `sidecars/agy-lens/web/{views/quota.js,styles.css,i18n.js}`): clicking any cycle bar under Quota → **Cycle valuations** smoothly blooms in-place from that column's center (`--ox`) with zero layout shift into variable-width per-segment burn-rate bars, complete with a dashed weighted-median baseline, coral-red surge highlighting (`≥ 1.4×`), hover live readout showing plain-language concurrent conversation peaks (`Up to N chats at once` / `最多同时 N 个对话`), external-usage / idle-gap / early-sample badges, `← Back` / `Esc` / 320ms mouse-leave collapse, and state-tinted luminous glow selection without white borders.

### Changed

- **Noise-resistant cycle segmentation & observation retention** (`sidecars/agy-lens/lib/{quota.mjs,history.mjs}`): raised `MAX_OBS_PER_CYCLE` to `300` while preserving `≥ 2h` gap boundaries and `≥ 2%` steps during downsampling; tightened display segmentation to `≥ 4%` delta with suffix-minimum transient spike pruning, `+1.5%` settled-valley lookahead alignment, quota-delta-weighted baselines, and `< 3%` low-confidence alert suppression to filter transient ~1% in-flight reservation jitter.

## [2.4.0] - 2026-11-24

### Added

- **In-panel one-click self-update (`Update now` / `立即更新`)** (`sidecars/agy-lens/lib/updater.mjs`, `sidecars/agy-lens/main.mjs`, `sidecars/agy-lens/web/{app.js,format.js,i18n.js,styles.css}`): replaces the copy-command workflow for standard plugin installs with a primary **Update now** button backed by `POST /api/update/install`. Downloads are restricted to HTTPS GitHub repo and `*.githubusercontent.com` release CDN hosts, verified against `SHA256SUMS.txt` using `timingSafeEqual` before extraction, unpacked via pure-Node CRC-32 PKZIP validation (rejecting symlinks and `../` traversal), applied atomically in-place with automatic `DATA_DIR` backup/rollback and `bin/cli.mjs` executable permissions (`+x`) preserved on Linux/macOS, and automatically followed by sidecar respawn + panel reload. Git checkouts (`agy-lens-dev`), read-only folders, and `AGY_LENS_NO_SELF_UPDATE=1` installs stay protected and fall back cleanly to `Copy cmd` (with `Retry` + `Copy cmd` fallback on download/install errors).

### Fixed

- **Live update push detection & platform/summary edge cases** (`sidecars/agy-lens/web/app.js`, `sidecars/agy-lens/lib/updater.mjs`): fixed `/api/update` only running once on startup so the panel now re-checks every 30 minutes, on window wake/focus (10m throttle), and on manual Refresh button clicks (1m cooldown); skipped leading markdown image lines in `summarizeNotes` so release notes never summarize to `"!Agy Lens"`; and tightened fallback platform detection (`/\bwin(?:dows|32|64|nt)\b/i`) so `Darwin` on macOS selects `install.sh` instead of PowerShell.

## [2.3.1] - 2026-11-24

### Fixed

- **Cycle diff baseline fallback while current cycle is estimating** (`sidecars/agy-lens/web/views/quota.js`): when a newly reset current cycle has not yet crossed the valuation floor (`weekly_value_usd: null`), the Quota cycle chart now falls back to the most recent valued cycle as its temporary horizontal reference baseline so shrinkage/growth shading remains active, and displays `Current Estimating…` (`当前 估算中`) in the pool header until the live cycle finishes estimating.

## [2.3.0] - 2026-11-23

### Added

- **GitHub Release update checker & in-panel banner** (`sidecars/agy-lens/lib/updater.mjs`, `GET /api/update`, `web/app.js`, `bin/cli.mjs`): 6-hour cached anonymous check against GitHub Releases (falling back to raw `plugin.json`) with a dismissible top banner (one-click copy install command + release link), cached text-mode CLI notice, and `AGY_LENS_NO_UPDATE_CHECK=1` opt-out.
- **Period-adaptive Share Card activity charts** (`sidecars/agy-lens/web/views/share-card.js`): `Today` now plots 24-hour (`00:00`–`23:00`) activity from `hourly_today`, `7d` draws labeled weekday columns, `30d` renders a timeline with `MM-DD` ticks, and `All` renders a multi-week 7-row calendar heatmap; model sorting now strictly ranks by displayed `input + output` tokens.
- **Period weekly quota estimate in History Totals** (`sidecars/agy-lens/web/format.js`, `web/views/history.js`): Totals now estimates the active period's weekly quota usage (`≈ X%`, clickable to Quota, with an inline multi-pool breakdown row when multiple pools are used) alongside live/recorded sync status.
- **Empirical quota ratio calibration & external-usage filtering** (`sidecars/agy-lens/lib/calibration.mjs`, `lib/pricing.mjs`, `lib/history.mjs`, `web/views/quota.js`): partitions cycles into non-overlapping incremental segments, filters off-machine consumption drops (`delta >= 0.5%` with zero local calls) from weekly benchmarks, and fits internal quota multipliers across full model IDs, `(input, output, cache_read)` splits, or joint `(model, token_type)` ratios via Ridge WLS + Leave-One-Out CV anti-overfitting gates.
- **Adaptive square-grid Quota cycle valuation charts with baseline diff shading** (`sidecars/agy-lens/web/format.js`, `web/i18n.js`, `web/app.js`, `web/styles.css`, `web/views/quota.js`): replaced the collapsed cycle list on Quota with an always-open per-pool `Cycle valuations` section featuring `This month` / `3 months` / `All` period pills (`10×3` / `14×4` / `24–52 × 7–12` `aspect-ratio: 1` square grids with steady chart height), top-aligned refresh dates, dynamic Y-axis range, Peak + Current headers, reset & early-reset counters, and current-cycle baseline diff shading (coral-red caps above current preserving `l1..l4` depth for shrinkage, borderless translucent green fill below current for growth, semantic `Shrunk vs now` / `Grown vs now` legend, and graceful fallbacks when current or past cycles are unvalued).

### Changed

- **Quota layout & panel polish** (`sidecars/agy-lens/web/styles.css`, `web/views/quota.js`, `web/app.js`, `web/i18n.js`): removed the redundant `· 7d` duration suffix from live cycle spend lines, moved unlimited pools (e.g. `Tab completion`) below `Cycle valuations`, refined the update banner styling and concise copy, and restored the luminous emerald-to-coral 20-dot quota meter palette.

### Fixed

- **Dynamic quota cycle intervals instead of hardcoded 7-day / 100% assumptions** (`sidecars/agy-lens/lib/quota.mjs`, `lib/history.mjs`, `web/views/quota.js`): bumped `quota-cycles.json` to v2, deriving `cycle_start` and `cycle_duration_ms` dynamically from consecutive reset timestamps (`last_reset - prev_reset`, guarding against mid-cycle shifts and offline multi-cycle gaps) rather than `reset_time - 7d`, relaxing `inferLimit` `'weekly'` up to 31 days, using precision-aware in-cycle sample deltas (`valuation_method: 'delta'`, ≥0.2% fine / ≥1% coarse) before two resets exist, forcing live quota sync on manual History refresh, and presenting partial-usage / sampling states clearly across Quota and History Totals.
- **Tree-grouped subagent classification in History Session List** (`sidecars/agy-lens/web/views/history.js`): nested child subagents inside expandable parent conversation trees in the default `Session list` view, badged standalone/matched subagents with `.sub-badge` (plus parent links in search results), and kept `Hide subagents` filtering intact.

## [2.2.0] - 2026-11-22

Renamed to **Agy Lens** (`agy-lens`) and repositioned as an English-first, zero-dependency cockpit for Antigravity 2.0.

### Added

- **Terminal CLI** (`bin/cli.mjs`, `npx github:Aoike123/agy-lens`): latest-conversation and history summary in the terminal, with `--json`.
- **Share card**: copy a sanitized usage card (PNG image or SVG, dark or light) straight to your clipboard from History with graceful WebView fallback. It shows period totals, the model mix as a 100-dot grid and daily activity; conversation titles and paths are never included.
- `by_model[].periods` in `/api/history`: per-window (`today`, `d7`, `d30`, `all`) token counts per model, so the share card matches its period.
- Automatic UI language from `navigator.language` (Chinese locales get Chinese, everything else English); a saved choice still wins.
- `scripts/render-screenshots.mjs`: regenerates all README images (EN / ZH screenshots, hero composites, share cards, 1280×640 social preview) from synthetic fixtures in `tests/fixtures/`.
- `README.zh-CN.md`, `docs/architecture.md`, launch drafts in `docs/launch/`, and an end-to-end suite in `tests/e2e/`.

### Fixed

- **Usage disappeared when Antigravity pruned old conversations.** Antigravity keeps only its newest conversation databases; once one was deleted, its tokens and cost vanished from the Today / 7d / 30d / All totals. The history cache now keeps the usage of deleted conversations (merged into 15-minute buckets per model, with long-context calls kept apart so tiered prices stay exact), and they show up in History marked `archived`. A database that is briefly locked keeps its last result instead of dropping out. Cache version 6; v4/v5 caches are upgraded in place.
- **Generation timestamp drift & compaction model attribution.** `parseDb()` now binds `gen_metadata` timestamps directly via `steps.metadata` response/message IDs (`stepUsageTimestamps`), avoiding day/cycle boundary shifts on retries or cancelled turns. Step-only compaction/checkpoint calls resolve model enums across all scanned/cached conversations (`enums` in v6 cache) instead of misbilling unknown enums as the main model.
- **Subagent usage was not counted toward the conversation that started it.** Subagent conversations (linked through `parent_conversation_id` in Antigravity's conversation summaries, any number of levels deep) are now arranged as a tree, combining both live subagent DBs and deleted/archived subagent cache entries seamlessly in Overview, History, and the CLI (`findSubagentSources`), while `totals.*.conversations` counts top-level conversation trees consistently.
- **Weekly-quota valuation, cycle history & non-overlapping tab layout.** Agy Lens persists official fixed 7-day reset cycles (`quota-cycles.json`) with 10-minute background sidecar polling, monotonic `peak_unsaturated` (≥20% prior to saturation), and a 5% cycle valuation floor (`MIN_CYCLE_USED_FRACTION = 0.05`) to prevent low-usage noise and post-limit AI-credit overshoot. Implied 100% weekly dollar values and cycle shrinkage history (`weekly_cycles`) live cleanly on the **Quota** tab (removing duplicate bars from History Totals), while **History** (`By model` sliced per active period, `By session`, `Session list`) and **Overview** (`This conversation`) keep per-project and per-model `≈ X% weekly` sizing via `cost_by_pool / weekly_value_usd`.
- **CLI & Share Card parity.** Fixed `reset_time` display, cycle/legacy cache loading, and subagent tree rollups in `bin/cli.mjs`; fixed `History → By model` and the Share Card to slice both tokens and `est_cost_usd` strictly to the active period (`Today / 7d / 30d / All`).
- **Dynamic multi-pool quota attribution & quota-% project ranking.** Server-driven pool discovery now handles shared (`3p`) or plan-split (`claude_opus`, `claude_sonnet`, custom groups) summary buckets without collisions or `NaN` in `d7_by_pool`, persists pool overrides into `model-catalog.json`, shows all limits (`weekly` + `5h`) in `bin/cli.mjs`, and ranks mixed-pool conversations in `convWeeklyLabel` / `sortActivePools` by highest weekly quota `%` impact rather than raw USD so a heavy third-party quota burn is never hidden by a higher-USD Gemini pool.
- **Usage already lost to pruning can be recovered.** On first run, history caches left by earlier builds or backups under `~/.gemini/antigravity/sidecar_data` are read once, and their deleted conversations are imported (de-duplicated, keeping the most complete copy).
- **Context-compaction calls were not counted.** Checkpoint / compaction summary calls are recorded only in step metadata, not in `gen_metadata`, so their tokens and cost were missing from both History and the current conversation. They are now included, de-duplicated by response id, with the model resolved from the conversation's own model ids.
- **Offline cost estimates were far from synced prices.** The built-in price table was stale: it had no Gemini 4, Gemini 3.6–3.8 Flash or Claude Opus 5.5 entries (so they fell back to older families and showed `≈`), still listed Claude Opus 4.5 / 4.6 at $15 / $75, and used outdated cache-read prices. The table now mirrors the public LiteLLM list (2026-11-22), so prices before and after **Sync prices** match.
- Unreleased Gemini 4 tier ids (e.g. `gemini-pro-orchestrator-neon`) are estimated from their own tier (Gemini 4 Neon) instead of Gemini 2.5 Pro; unknown Flash / Pro ids use Gemini 3.8 Flash / 3.1 Pro.
- **Long-context pricing.** Models with an above-200k tier (Gemini 2.5 Pro, 3 Pro, 3.1 Pro) are billed at the higher rate for calls whose prompt (input + cache read) exceeds 200k tokens; synced LiteLLM tiers are kept.

### Changed

- **Pure Node.js 24+.** Removed the Python fallback scripts, Python tests and Python CI jobs.
- Backend split into `sidecars/agy-lens/lib/{pb,context,history,quota,pricing,catalog}.mjs`; frontend split into `sidecars/agy-lens/web/` modules.
- `/app.js` is now served as one bundled classic script (`lib/web-bundle.mjs`), fixing the panel staying on "Loading…" in Antigravity's sidecar WebView. Startup errors are shown in the panel.
- `plugin.json` gained `displayName`, `author`, `homepage`, `repository` and `license`.
- Installers install to `~/.gemini/config/plugins/agy-lens` and clean up folders left by older versions.

### Removed

- The previous project name and the `sidecars/` single-folder layout.

## [2.1.1] - 2026-11-21

### Changed

- **Dynamic Quota model picker, thinking levels & pool grouping** (`sidecars/context/main.mjs`): `visibleModelIds()` now follows `agentModelSorts` strictly (with `clientModelSorts` and non-hidden `clientModelConfigs` fallbacks), respects `hidden` / `disabled` / `deprecated` flags, orders `groupedModels` thinking levels strictly by server `supportedThinkingLevels`, dynamically groups multi-variant parenthetical models (e.g. `Orchestrator` → `Neon · Carbon · Argon`, while keeping single variants like `GPT-OSS 120B (Medium)` intact), separates quota pools by provider bucket to prevent collisions at 100%, preserves dynamic provider and custom `RetrieveUserQuotaSummary` group labels, and refreshes `quota-raw.json` & `model-catalog.json` on startup and manual refresh.
- **Live model-catalog attribution across engines** (`sidecars/context/history_scanner.mjs`, `history_scanner.py`, `context_report.mjs`, `context_report.py`, `app.js`): `scan()` and `collectSession()` / `collect_session()` now accept `--model-catalog` (`modelCatalogPath`) for dynamic pool attribution and display-name fallback; generalized family pricing fallbacks (`previewTarget`); fixed `inferPool` and `modelPool` so Claude/OpenAI models (including Claude Orchestrators) are always classified into `claude_gpt` before generic `orchestrator`.

### Removed

- Removed the in-panel onboarding welcome card, top-bar `?` help button, and glossary drawer (`sidecars/context/index.html`, `styles.css`, `app.js`, `README.md`) for a cleaner top bar, keeping actionable empty / error states and pricing sync feedback.

## [2.1.0] - 2026-11-21

### Added

- **Zero-Python pure Node.js engine** (`sidecars/context/pb.mjs`, `context_report.mjs`, `history_scanner.mjs`): runs in-process on Antigravity 2.0's bundled Node 24 (`node:sqlite`), removing the Python installation requirement and subprocess overhead (optional Python scripts kept as CLI / fallback).
- **Direct-install ZIP & one-line installers**: `scripts/build-release.mjs` builds `antigravity-pulse.zip` (only the 13 runtime files, zero Python), `scripts/install.ps1` (Windows) and `scripts/install.sh` (macOS / Linux) install with one command and no Git/Python needed, and `.github/workflows/release.yml` attaches release archives automatically on tag push.
- **Beginner onboarding & friendly UX**: first-run welcome card (`ctx.onboarded`), toggleable `?` quick guide & glossary drawer in the top bar, actionable empty / error / troubleshooting states with tab shortcuts and retry buttons, and a clear status toast after syncing public model prices.
- **Overview weekly quota consumption**: Overview → *This conversation* now displays this conversation's estimated weekly quota consumption (`≈ X% weekly` / `% of 7d usage`, plus multi-pool breakdown when needed), backed by `pool`, `d7_tokens`, and `d7_by_pool` on `session` in both Node and Python engines.
- **Native engine & cross-engine parity tests** (`tests/test_native_engine.mjs`).

### Changed

- Updated CI to run Node 24 tests, native engine parity tests, and direct-install ZIP smoke builds.
- Rewrote `README.md` to put 30-second installation, 3-step onboarding, and FAQ first.

## [2.0.0] - 2026-11-20

Released as its own project, **antigravity-pulse** ("Pulse").

### Added

- Tabbed panel (**Overview**, **Quota**, **History**) with a unified top-bar inline SVG refresh icon, segmented `中 | EN` toggle (Chinese by default), custom SVG chevron disclosures, and hybrid auto-refresh (Overview 3s; Quota & History 65s silent auto-refresh + visibility/focus refresh; Quota one-shot post-reset refresh).
- **Output Speed** on Overview: streaming speed (with short/buffered-burst outlier filtering, `median_streaming_tps`, `buffered` flag), end-to-end speed, time to first token (TTFT), cache hit rate, recent-call bars, and this reply's output tokens (thinking / response split), plus a per-model breakdown when multiple models appear in a conversation.
- **This conversation** block on Overview: input, output, cache-read and thinking tokens, calls, cache hit rate, time span, public-price USD cost estimate (`≈` when same-family estimated), and per-model breakdown (`session` in `context_report.py --json`).
- **Quota** tab: per-category pools (Claude / GPT-OSS models, Gemini models, Tab completion) from the app's local language server (`RetrieveUserQuotaSummary`, `GetUserStatus`, `GetAvailableModels`), displaying both official **Weekly** and **5-hour** limits (with inferred fallback if summary buckets are unavailable), 20-dot meter, used / remaining percentage, live reset countdown, deduplicated model families with thinking levels, collapsible hidden models, and current tier / plan (`/api/quota`).
- **History** tab with three categorized sub-views across desktop and CLI conversations (`history_scanner.py`, `/api/history`, incremental cache, up to 500 recent conversations):
  - **Totals**: period pills (Today / 7d / 30d / All), stat grid, period-adaptive activity heatmap (`hourly_today` for Today, 7d, 30d, multi-month All), and merged Top 5 models (expandable).
  - **By session**: conversations ranked by usage with period and hide-subagents filters, proportional bars, pagination, and expandable details.
  - **Session list**: chronological list with live search, sort switch, Desktop / CLI filter, hide-subagents toggle, and expandable details.
- **Per-pool weekly quota attribution**: automatically reads official per-pool weekly limits from `RetrieveUserQuotaSummary` (`weekly` on `/api/quota`, paired with `d7_by_pool`) to estimate per-model and per-conversation weekly quota consumption (`≈ 周额度 X%` / `≈ X% weekly`), falling back to optional manual calibration (`ctx.weeklyLeft`) or unambiguous 7-day share (`占近7天已用 X%` / `X% of 7d usage`) if weekly buckets are unavailable.
- **Opt-in public pricing sync** (`/api/pricing`, `--pricing-file`): fetches public model prices from LiteLLM (primary) or OpenRouter (fallback) only when requested, caches locally for 24h (`pricing-cache.json`), falls back to built-in offline list prices, and marks same-family preview estimates with `≈` (`cost_estimated`).
- Request budget indicator on Overview.
- WebView cache busting: `Cache-Control: no-store, no-cache, must-revalidate` on static panel assets plus dynamic mtime/size query stamping (`?v=...`) for `styles.css` and `app.js`.
- Node tests for backend helpers (`tests/test_main_helpers.mjs`) and GitHub Actions CI on Ubuntu, Windows and macOS.

### Changed

- Plugin renamed from `desktop-context` ("Context Usage") to `antigravity-pulse` ("Pulse"); install folder is now `~/.gemini/config/plugins/antigravity-pulse`.
- Panel front end split into `index.html`, `app.js` and `styles.css`.

## [1.0.0]

Original **Context Usage** panel by Dimitrios Ioannidis
([dimitr-io/antigravity-desktop-context](https://github.com/dimitr-io/antigravity-desktop-context)).

- The agy CLI's `/context` report as a live side panel: usage grid, token usage by category, checkpoints and files in context.
- Context window and model name from the app's live model catalog, with a built-in fallback table.
- Zero tokens per refresh; conversation databases opened read-only.

[2.10.2]: https://github.com/Aoike123/agy-lens/releases/tag/v2.10.2
[2.10.1]: https://github.com/Aoike123/agy-lens/releases/tag/v2.10.1
[2.10.0]: https://github.com/Aoike123/agy-lens/releases/tag/v2.10.0
[2.9.2]: https://github.com/Aoike123/agy-lens/releases/tag/v2.9.2
[2.9.1]: https://github.com/Aoike123/agy-lens/releases/tag/v2.9.1
[2.9.0]: https://github.com/Aoike123/agy-lens/releases/tag/v2.9.0
[2.8.8]: https://github.com/Aoike123/agy-lens/releases/tag/v2.8.8
[2.8.7]: https://github.com/Aoike123/agy-lens/releases/tag/v2.8.7
[2.8.6]: https://github.com/Aoike123/agy-lens/releases/tag/v2.8.6
[2.8.5]: https://github.com/Aoike123/agy-lens/releases/tag/v2.8.5
[2.8.4]: https://github.com/Aoike123/agy-lens/releases/tag/v2.8.4
[2.8.3]: https://github.com/Aoike123/agy-lens/releases/tag/v2.8.3
[2.8.2]: https://github.com/Aoike123/agy-lens/releases/tag/v2.8.2
[2.8.1]: https://github.com/Aoike123/agy-lens/releases/tag/v2.8.1
[2.8.0]: https://github.com/Aoike123/agy-lens/releases/tag/v2.8.0
[2.7.0]: https://github.com/Aoike123/agy-lens/releases/tag/v2.7.0
[2.6.4]: https://github.com/Aoike123/agy-lens/releases/tag/v2.6.4
[2.6.3]: https://github.com/Aoike123/agy-lens/releases/tag/v2.6.3
[2.6.2]: https://github.com/Aoike123/agy-lens/releases/tag/v2.6.2
[2.6.1]: https://github.com/Aoike123/agy-lens/releases/tag/v2.6.1
[2.6.0]: https://github.com/Aoike123/agy-lens/releases/tag/v2.6.0
[2.5.0]: https://github.com/Aoike123/agy-lens/releases/tag/v2.5.0
[2.4.0]: https://github.com/Aoike123/agy-lens/releases/tag/v2.4.0
[2.3.1]: https://github.com/Aoike123/agy-lens/releases/tag/v2.3.1
[2.3.0]: https://github.com/Aoike123/agy-lens/releases/tag/v2.3.0
[2.2.0]: https://github.com/Aoike123/agy-lens/releases/tag/v2.2.0
[2.1.1]: https://github.com/Aoike123/agy-lens/releases/tag/v2.1.1
[2.1.0]: https://github.com/Aoike123/agy-lens/releases/tag/v2.1.0
[2.0.0]: https://github.com/Aoike123/agy-lens/releases/tag/v2.0.0
[1.0.0]: https://github.com/dimitr-io/antigravity-desktop-context
