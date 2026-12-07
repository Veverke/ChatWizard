# ChatWizard — Code Quality, Scalability & Security Audit

**Date:** December 2026
**Auditor:** Code review (static analysis + targeted reproduction)
**Snapshot:** `src/` — 220 TypeScript files, ~62,300 LOC; extension v1.8.x line
**Trigger for audit:** GitHub issue #110 ("Extension causes high cpu load") — a real end-user
CPU-profile that pointed at a synchronous hot path (`provideCodeLenses → sessionMentionsFile →
normalisePath → fs.realpathSync`). That fix landed; this document widens the lens to the whole codebase.

**Fix status (updated 7 Dec 2026):** four findings are **closed** in code — **HP‑1** (the P0 this
report opens with), **HP‑3**, **MOD‑2** (folded into HP‑1 exactly as the remediation plan
recommended) and **HP‑2** (the memory cliff). They are marked **✅ FIXED** in every table below and in
their own sections; see [§ Fixes applied](#fixes-applied-post-audit) for the implementation, the
behaviour that was deliberately preserved, and the tests that now guard it. All scores are the
**audit‑time** scores and are intentionally left unchanged so the original prioritisation stays
comparable.

---

## How this report is scored

Every finding is scored **Score = Impact × Likelihood** (each 1–5). End-user **scalability and
correctness are weighted most heavily** because this is a long-lived history tool that grows with
the user's data — the exact condition that produced #110.

| Score | Severity | Meaning |
|---|---|---|
| 18–25 | **P0 – Critical** | Freezes, data loss, remote-code/XSS class, or a routine hot path that degrades for typical power users |
| 12–17 | **P1 – High** | Material perf/UX degradation or exploitable-with-user-action; growing maintenance tax |
| 6–11 | **P2 – Medium** | Noticeable under load or specific configs; structural debt |
| 2–5 | **P3 – Low** | Minor / latent / currently dormant |

**Impact** = blast radius. For **HP** (scalability) and **SEC** (security) findings it is **end‑user**
impact (5 = whole‑extension freeze / breach; 1 = cosmetic). For **MOD** (maintainability) findings
there is **no direct runtime user impact**, so Impact instead measures *maintainability blast radius* —
how far a change ripples through the code and how much latent regression risk it carries. That is why
a MOD item can score high without affecting end users (see the Q&A note on MOD‑1).
**Likelihood** = how often a normal power user hits it (5 = routine; 1 = theoretical); for MOD it means
how often that code is touched/extended — i.e. how often the debt is actually paid.
**Effort** (separate axis, see tables) = implementation cost to fully remediate, independent of
severity: **H** = high (large / multi‑file refactor), **M** = moderate, **L** = low (localized, hours).

Mitigations already present are explicitly credited so scores are not inflated (see
*"What's already done well"*).

---

## Fixes applied (post-audit)

> **Status legend:** **✅ FIXED** = remediated in code and covered by regression tests. Every score
> in this document remains the **audit-time** score, so the original prioritisation stays comparable.

| ID | Applied fix | Where | Regression coverage |
|---|---|---|---|
| **HP‑1** | File-history matching is a precomputed inverted index (`path key → sessionIds[]`) built in the same pass as the summary cache and invalidated with it. `SessionIndex.getSummariesForFile(normalisedPath)` answers a lookup in **O(path depth + matches)** instead of O(sessions × paths). The matching tiers are delegated to `candidateFileKeys()` / `queryFileKeys()`, so the index cannot drift from the matchers. | `src/index/sessionIndex.ts` (`_buildFileHistoryIndex()`, `_fileHistory()`, `getSummariesForFile()`), `src/utils/pathNormaliser.ts` | `test/unit/sessionIndexFileHistory.test.ts` (19 tests), `test/e2e/fileHistorySurfaces.e2e.test.ts` (12 tests), plus the unchanged #110 suite `test/e2e/fileHistoryCodeLens.test.ts` |
| **MOD‑2** | The four duplicated loops are gone — the CodeLens, the status-bar item, the File History panel and the `chatwizard_sessions_for_file` MCP tool all call the one shared query. | `src/ui/fileHistoryCodeLens.ts`, `src/ui/fileHistoryStatusBar.ts`, `src/views/fileHistoryPanel.ts`, `src/mcp/tools/sessionsForFileTool.ts` | same e2e suite; its *"every surface agrees with the shared index"* test fails the build if any one surface drifts |
| **HP‑3** | The status bar no longer walks all summaries on every editor switch: it uses the HP‑1 index and short-circuits when the same file still resolves to the same count. | `src/ui/fileHistoryStatusBar.ts` (`refresh()`) | `test/e2e/fileHistorySurfaces.e2e.test.ts` → *"follows the active editor … never a stale count"* |
| **HP‑2** | The index keeps a **summary per session** plus a bounded **LRU window of full bodies**, and re-hydrates a body from the SQLite cache when a surface opens it. The warm start streams the cache in chunks and hands over summaries only; single-session writes patch the summary cache in place instead of dropping every derived cache. | `src/index/sessionIndex.ts` (`SessionHead`, `setBodyLoader()`, `setResidentBodyBudget()`, `markPersisted()`, `get()`, `batchUpsert(…, { retainBodies: false })`, `_applyToSummaryCache()`), `src/cache/cacheManager.ts` (`getSession()`, chunked `loadAll()`), `src/cache/cacheIntegration.ts` (`loadIntoIndex()` wires the loader + budget, `ingestSessions()` marks persisted) | `test/e2e/sessionIndexBodyBudget.e2e.test.ts` (13 tests) — real `CacheIntegration` + real SQLite cache: zero resident bodies after the restore, exact re-hydration, bounded window, never-dropped unpersisted bodies, content listings intact, patched summary cache; plus the unchanged `test/unit/{sessionIndex,cacheManager,cacheManager.removedTurns,cacheMessageBlocks}.test.ts` and `test/e2e/{sessionIndex,codeBlockCache,analyticsCache,sessionRetention}.test.ts` suites |

**Behaviour deliberately preserved.** The fix changes *how* the question is answered, not *what* the
answer is: `importantFiles` / Chronicle `importantFiles` stay **exact-only** (`sessionTouchesFile`
never fuzzy-matched), sidecar entity paths keep all three tiers (exact → case-sensitive path suffix →
case-insensitive basename), results stay `updatedAt`-descending with sidecar custom titles, and the
retention window still applies.

**Recommendations not applied, and why.**
- HP‑1's *"scope the provider to the session's workspace before scanning"* — unnecessary once the
  lookup stopped scanning; narrowing the provider could also **lose** legitimate matches for sessions
  that reference files outside the current workspace.
- HP‑3's *"debounce"* — with an O(1) lookup behind a same-file/same-count guard there is no per-tick
  cost left to smooth.

**What this does *not* fix.** The *recurrence* axis of the memory finding is gone — nothing is
resident that cannot be reloaded — but the **derived listings** that genuinely need message content
(`getAllPrompts()`, `getAllCodeBlocks()`, `search()`) still materialise their result (prompts, code
blocks) and pay one cache read per session while building it. That is the price of the feature, not a
leak; the aggregates themselves are next (see HP‑4 / HP‑5 in the remediation plan).

---

## Top risks at a glance (sorted by score)

| # | ID | Area | Finding | Sev | Score | Effort |
|---|----|------|---------|-----|-------|--------|
| 1 | HP‑1 ✅ | Scalability | File‑history CodeLens/status work is **O(sessions × paths) per opened file** (residual after #110 fix) — **✅ FIXED**, see [§ Fixes applied](#fixes-applied-post-audit) | **P0** | 20 | M |
| 2 | MOD‑1 | Maintainability | `extension.ts` is a **4,199‑LOC god module** registering **72 commands** + all wiring | **P0** | 20 | H |
| 3 | HP‑2 ✅ | Scalability | **Entire session history kept in memory** (`Map<id, Session>` with full messages + code blocks); caches invalidated on every write — **✅ FIXED** (summaries + bounded body window, lazy re-hydration) | P1 | 16 | H |
| 4 | MOD‑2 ✅ | Maintainability | File‑history matching logic **duplicated across 4 files** (the #110 bug existed in all 4 copies) — **✅ FIXED** (folded into HP‑1) | P1 | 16 | M |
| 5 | HP‑3 ✅ | Scalability | `FileHistoryStatusBar` rebuilds over **all summaries on every active‑editor switch** — **✅ FIXED** (index + same‑count guard) | P1 | 15 | L |
| 6 | HP‑4 | Scalability | Multiple providers do a **full O(N) recompute per index change** (analytics, timeline, tree) | P1 | 12 | H |
| 7 | HP‑5 | Scalability | Watcher **re‑parses the entire session file on append** (JSONL grows during live chat) | P1 | 12 | M |
| 8 | SEC‑1 | Security | Webview CSP allows **remote script from `cdn.jsdelivr.net` + `'unsafe-inline'`** | P1 | 12 | M |
| 9 | SEC‑2 | Security | Webviews `innerHTML` **session‑derived content**; escaping helpers duplicated → XSS amplifier | P1 | 12 | H |
| 10 | MOD‑3 | Maintainability | Several **1,000–2,900 LOC modules** (webview, watcher, tree, panels) | P1 | 12 | H |
| 11 | HP‑6 | Scalability | Semantic indexer **embeds every session on CPU (ONNX)** on first run | P2 | 9 | L |
| 12 | MOD‑4 | Maintainability | `_escapeHtml` re‑implemented in **6 separate files** | P2 | 9 | L |
| 13 | MOD‑7 | Maintainability | **No DI / modules import `vscode` directly**; dual caches (in‑mem + SQLite) | P2 | 9 | H |
| 14 | SEC‑3 | Security | "Run in Terminal" executes **untrusted captured command text** with no confirmation | P2 | 8 | L |
| 15 | MOD‑5 | Maintainability | `getSidecarMeta()` called **3× per tree item** in hot map loops | P2 | 8 | L |
| 16 | HP‑7 | Scalability | `getSummariesBySource/Workspace` **uncached** O(N log N) each call | P2 | 6 | L |
| 17 | SEC‑4 | Security | External CLI launch via **`cmd.exe /c` with prompt as arg** (Windows) — injection surface | P2 | 6 | L |
| 18 | MOD‑6 | Maintainability | **Dormant `CloudSyncManager` (~728 LOC)** — zero external references | P2 | 6 | L |
| 19 | HP‑8 | Scalability | Several always‑on timers (analytics tick, 20 s status pulse) | P3 | 4 | L |
| 20 | SEC‑5 | Security | Cloud‑sync egress module (encrypted) — currently **unwired** | P3 | 4 | L |
| 21 | SEC‑6 | Security | Notion export sends session data to cloud (user‑initiated) | P3 | 4 | L |
| 22 | SEC‑7 | Security | FTS delete uses **string‑interpolated SQL** (quote‑escaped only) | P3 | 4 | L |
| 23 | SEC‑8 | Security | `JSON.parse` of untrusted session files without prototype‑pollution guard | P3 | 4 | L |
| 24 | MOD‑8 | Maintainability | Mixed `console.log` (19) vs structured logger | P3 | 4 | L |

> **Effort** is independent of severity: **H** = large/multi‑file refactor, **M** = moderate,
> **L** = localized (hours). A high‑severity item can be cheap to fix (e.g. HP‑3 = L) and vice‑versa.

---

## A. Scalability & Hot Paths (2.1)

> "Hot path" = code that runs frequently (per file, per keystroke, per index change) and whose
> cost grows with the user's data. These are the findings that will generate the next #110.

| ID | Finding | Sev | Score | Effort |
|----|---------|-----|-------|--------|
| HP‑1 ✅ | CodeLens/status file‑history work is O(sessions × sidecarPaths) per opened file — **✅ FIXED** | **P0** | 20 | M |
| HP‑2 ✅ | Full history retained in memory; caches invalidated on every write — **✅ FIXED** | P1 | 16 | H |
| HP‑3 ✅ | Status bar rebuilds over all summaries on every editor switch — **✅ FIXED** | P1 | 15 | L |
| HP‑4 | Per‑provider full O(N) recompute on each index change | P1 | 12 | H |
| HP‑5 | Watcher re‑parses whole session file on append | P1 | 12 | M |
| HP‑6 | Semantic indexer embeds every session on CPU (first run) | P2 | 9 | L |
| HP‑7 | `getSummariesBySource/Workspace` uncached O(N log N) | P2 | 6 | L |
| HP‑8 | Always‑on timers (analytics tick, 20 s pulse) | P3 | 4 | L |

### HP‑1 — File‑history matching is O(sessions × paths) per file  · P0 · 20 · ✅ FIXED
**Evidence**
- `src/ui/fileHistoryCodeLens.ts:29-49` — `provideCodeLenses()` iterates **all** summaries and, per
  session, scans every sidecar `entities.filePaths` (`sessionMentionsFile`). Registered for
  **every** file: `src/extension.ts:3877` → `registerCodeLensProvider({ scheme: 'file' }, …)`.
- `src/ui/fileHistoryStatusBar.ts:32,37,72` — same loop, triggered on **`onDidChangeActiveTextEditor`**.
- `src/views/fileHistoryPanel.ts:76` and `src/mcp/tools/sessionsForFileTool.ts:83` — same loop again.

**Why it matters — what #110 did and did NOT fix.**
- **Fixed in #110:** the *synchronous disk I/O* inside the loop. `sessionMentionsFile` used to call
  `normalisePath(f)` → `fs.realpathSync(f)` **per candidate path**; it now uses `cheapNormalisePath`
  (pure string ops). That removed the `realpathSync`/`lstat` frames the CPU profile captured and the
  multi‑hundred‑millisecond block. ✅
- **Left behind (this finding, HP‑1):** the **loop itself**. `provideCodeLenses` and its three
  siblings still iterate **every session × every sidecar path** on **every** CodeLens refresh and
  **every** active‑editor switch, and they run for files in **any** workspace (provider registered on
  `{ scheme: 'file' }`). Each item is now cheap, but the **total is still O(N×M), recomputed from
  scratch** — so #110 removed the *pathological blocker* without removing the *scaling* behaviour.
- Net effect for a power user with thousands of sessions: no more freeze, but a **steady CPU tax per
  open/scroll/tab‑switch that grows with total history** — and the next logical regression once
  histories get large enough.

**Recommendation**
- Precompute a `Map<normalisedPath → sessionIds[]>` (or a basename/prefix index) inside
  `SessionIndex`, rebuilt once per `_buildSummaryCache()`, so lookups are O(1) instead of O(N).
- Scope the provider to the session's workspace before scanning.
- Collapse the 4 duplicated copies into one shared helper (see MOD‑2).

**Status — ✅ FIXED (Dec 2026).** Implemented as recommended, with the first and third bullets:
- `SessionIndex` now keeps `_fileHistoryIndex: Map<pathKey, sessionIds[]>` plus `_summaryById`, built
  in `_buildSummaryCache()` (the pass that already pays the retention filter and the sort) and dropped
  with the other derived caches. `refreshSidecarMeta()` invalidates **only** the index, so newly
  extracted entity paths become visible without rebuilding the summaries.
- New `getSummariesForFile(normalisedPath)` unions the buckets for the exact key, every raw path
  suffix and the lowercased basename — **O(path depth + matches)**, independent of how many sessions
  or paths are indexed.
- Keys are produced by `candidateFileKeys()` / `queryFileKeys()` in `src/utils/pathNormaliser.ts`,
  which encode the matchers' own tiers, so the index and `sessionTouchesFile` /
  `sessionMentionsFile` cannot drift apart.
- The second bullet (workspace scoping) was **not** needed — see
  [§ Fixes applied](#fixes-applied-post-audit).
- Guards: `test/unit/sessionIndexFileHistory.test.ts` (19) — including a white‑box check that 100
  consecutive lookups over a 300‑session index rebuild **zero** times while a mutation rebuilds
  exactly once, lazily; and `test/e2e/fileHistorySurfaces.e2e.test.ts` (12) — the four real surfaces
  over a realistically seeded index, with a cross‑surface agreement test. The #110 suite
  (`test/e2e/fileHistoryCodeLens.test.ts`) still passes unchanged.

### HP‑2 — Entire history is held in memory; caches churn  · P1 · 16 · ✅ FIXED
**Evidence**
- `src/index/sessionIndex.ts:55` — `sessions: Map<id, Session>` keeps the **full `Session`**
  (all `messages` + all `codeBlocks`) for every session, for the whole process lifetime.
- `_buildSummaryCache()` (`sessionIndex.ts:304-313`) and `getAllPrompts()` (`:343-360`) walk **every
  session/message** and are invalidated on **every** `upsert`/`remove`/`batchUpsert` (`:296-299`,
  `:274-275`).

**Why it matters.** Memory grows linearly with total history (long Copilot/Claude histories =
hundreds of MB–GBs of JS heap) and GC pressure rises with it — a "works until power users have a
year of history" cliff. Live chats append frequently, so caches drop and rebuild repeatedly.

**Recommendation**
- Keep only `SessionSummary` in memory by default; lazily load full `Session` bodies from the
  SQLite cache (`cacheManager`) on open (messages/blocks are already persisted there).
- Replace full cache invalidation with targeted incremental updates via the typed event payload.

**Status — ✅ FIXED (Dec 2026).** Both bullets, with the flush-on-open behaviour unchanged:
- `SessionIndex` now stores a `SessionHead` (the summary + the pre-computed file-history keys) per
  session and keeps full bodies in a **bounded LRU window** only. `setBodyLoader()` wires the SQLite
  cache in as the body source; `get()` re-hydrates a body it no longer holds, synchronously (the
  cache is `better-sqlite3`), so **none of the ~30 `index.get()` call sites had to become `async`**.
  Without a loader every body stays resident, exactly as before.
- The warm start is **summaries-only and chunked**: `CacheManager.loadAll()` streams the cache 250
  sessions at a time, scope-filters with the same predicate a fresh parse uses, and calls
  `index.batchUpsert(chunk, { retainBodies: false })`. `CacheIntegration.loadIntoIndex()` installs
  the loader first (a body may only be dropped when it can reloaded) and caps the window at
  `DEFAULT_RESIDENT_BODY_BUDGET` (200). `CacheIntegration.ingestSessions()` marks freshly persisted
  ids with `markPersisted()`, which is what makes them evictable — a session that was parsed but not
  yet written (an archive restore) is therefore **never** dropped.
- Listings that genuinely need content (`getAllPrompts()`, `getAllCodeBlocks()`,
  `getCodeBlockCount()`, `search()`, the reader, analytics) **stream**: they hydrate one body at a
  time through `get()`, so their peak is the LRU window rather than the whole history.
- Cache churn is now **targeted**: `upsert()` / `remove()` patch the built summary cache in place
  (`_applyToSummaryCache()`, binary-searched insertion; no re-sort, no full rebuild) while the
  content listings and the file-history index are still invalidated — the file-history index lazily,
  as HP‑1 requires.
- Guards: `test/e2e/sessionIndexBodyBudget.e2e.test.ts` (13) drives the real `CacheIntegration`, the
  real `SQLite` cache and the real index: no resident bodies after a warm start, exact re-hydration
  of messages *and* code blocks, a bounded LRU window, unpersisted bodies never dropped, every
  content listing intact over a fully dropped history, and a summary cache patched without a single
  rebuild. `test/unit/{sessionIndex,cacheManager,cacheManager.removedTurns,cacheMessageBlocks}.test.ts`
  and `test/e2e/{sessionIndex,codeBlockCache,analyticsCache,sessionRetention}.test.ts` still pass
  unchanged (without a loader the class behaves exactly as it did).

### HP‑3 — Status bar rebuilds over all sessions on every editor switch  · P1 · 15 · ✅ FIXED
**Evidence:** `src/ui/fileHistoryStatusBar.ts:32` subscribes to `onDidChangeActiveTextEditor` →
`refresh()` loops `getAllSummaries()` (`:72`) through the same fuzzy matcher. Every tab switch is a
full scan.

**Recommendation:** add a cheap index/work‑version guard, reuse the HP‑1 path index, debounce, and
short‑circuit when the computed count is unchanged.

**Status — ✅ FIXED (Dec 2026).** `refresh()` now calls
`sessionIndex.getSummariesForFile(normPath).length` (the HP‑1 index) and returns early when the same
file still resolves to the same count, so a refresh with nothing changed touches neither the index
nor the status-bar item. Debouncing was skipped as unnecessary — see
[§ Fixes applied](#fixes-applied-post-audit). Guarded by
`test/e2e/fileHistorySurfaces.e2e.test.ts` → *"follows the active editor: 2 sessions → 1 session →
hidden, never a stale count"*.

### HP‑4 — Full O(N) recompute per index change across providers  · P1 · 12
**Evidence:** `modelUsageViewProvider.ts:32` (rebuild on every typed change, debounced 500 ms),
`timelineViewProvider.ts:129-198` (`_rebuildCache` + `getAllSummaries`), `kbViewProvider.ts:179/226/
458/505`, `sessionTreeProvider.ts:683-697` (debounced 100 ms but still re‑sorts/filters the whole
set), `analyticsPanel.ts:70`. Each is O(N) or O(N log N); several run concurrently after a change.

**What's good:** each is **debounced** (100–500 ms) and `getAllSummaries()` is cached, so this is not
a per‑keystroke storm — but a single `batch` after a large import forces every provider to rebuild
its full aggregation.

**Recommendation:** compute shared aggregates (counts, per‑model/per‑day roll‑ups) **once** in an
`AnalyticsService`, updated incrementally by typed events; panels read the cached result.

### HP‑5 — Watcher re‑parses the whole file on append  · P1 · 12
**Evidence:** `src/watcher/fileWatcher.ts` registers ~12 source watchers (`:195-473`); change events
route to per‑source handlers → parse → `batchUpsert`. There **is** a `parse_state` mtime+size skip
(`:1995-2007`) and a warm‑start skip (`:147-152`) — good — but a *live* chat **appends** to a JSONL,
changing mtime/size, so the **entire file is re‑parsed on each debounced append**. Cost scales with
file size (line cap configured at up to 1 MB).

**Recommendation:** for append‑only JSONL sources, persist byte offset / line count in `parse_state`
and parse only the new tail (formats are append‑only operation logs — see `docs/intent.md`).

### HP‑6 — Semantic indexer embeds all sessions on CPU  · P2 · 9
**Evidence:** `src/search/semanticIndexer.ts` — batched ONNX embeddings (30 texts/batch, 1.5 s queue
debounce, single‑flight). First enable / cold cache runs the model over **every** message; on CPU
this is the most expensive single background task in the extension.

**What's good:** debounce, batching, single‑flight, persisted `semantic-embeddings.bin`, non‑fatal
"not ready" state. **Recommendation:** opt‑in for large histories, cap initial backfill, keep the
progress indicator.

### HP‑7 — Uncached per‑source/workspace summaries  · P2 · 6
**Evidence:** `sessionIndex.ts:322-336` — `getSummariesBySource` / `getSummariesByWorkspace`
`Array.from(...).filter().map(toSummary).sort()` on **every call** (no cache), unlike
`getAllSummaries`. Used by tree grouping / analytics.

**Recommendation:** derive from the already‑sorted summary cache in one pass, or memoize per key.

### HP‑8 — Always‑on timers  · P3 · 4
**Evidence:** `chatSessionArranger.ts:180` (interval `intervalMinutes`), `brandingStatusBar.ts:58`
(20 s pulse redraw), `didYouKnowNudge.ts:190`. Individually cheap; the 20 s status‑bar redraw is pure
cosmetic churn. **Recommendation:** pause timers when the view is hidden / window unfocused.

---

## B. Security (2.2)

| ID | Finding | Sev | Score | Effort |
|----|---------|-----|-------|--------|
| SEC‑1 | Webview CSP allows remote CDN script + `'unsafe-inline'` | P1 | 12 | M |
| SEC‑2 | `innerHTML` of session‑derived content + duplicated escaping → XSS | P1 | 12 | H |
| SEC‑3 | "Run in Terminal" executes untrusted captured command text | P2 | 8 | L |
| SEC‑4 | External CLI launch via `cmd.exe /c` with prompt as arg | P2 | 6 | L |
| SEC‑5 | Cloud‑sync egress module (encrypted) — currently unwired | P3 | 4 | L |
| SEC‑6 | Notion export sends session data to cloud (user‑initiated) | P3 | 4 | L |
| SEC‑7 | FTS delete uses string‑interpolated SQL | P3 | 4 | L |
| SEC‑8 | `JSON.parse` of untrusted files without prototype‑pollution guard | P3 | 4 | L |

### SEC‑1 — Webview CSP allows remote script + inline script  · P1 · 12
**Evidence:** `analyticsPanel.ts:92`, `kbDashboardPanel.ts:291`, `modelUsageViewProvider.ts:104`:
```
meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline';"
```
**Why it matters.** `script-src` permits (a) **inline** script and (b) **remote** script from a
third‑party CDN. That turns any single HTML‑injection bug in those panels into running attacker JS
(see SEC‑2), and makes the panel dependent on a remote host — also contradicting the "no network
calls" security claim in `docs/architecture.md §6`. A compromised/MITM'd CDN response executes in the
webview.

**Recommendation:** **bundle Chart.js** locally and load it via `webview.asWebviewUri`; drop the CDN
from CSP; move to **nonce‑based** `script-src 'nonce-…'` (no `'unsafe-inline'`). The other panels
already do this (§ notes in `fileHistoryPanel.ts:141-144`).

### SEC‑2 — `innerHTML` of session‑derived content + duplicated escaping  · P1 · 12
**Evidence:** many panels build HTML strings and assign via `innerHTML` — e.g.
`analyticsPanel.ts:403/472/590/672`, `modelUsageViewProvider.ts:684/764/785/842`,
`promptLibraryPanel.ts:688/720`, `codeBlocksPanel.ts:464`, `logEventWebview.ts:520`,
`kbDashboardPanel.ts:784/885`. Content (titles, model names, prompts, code, command output) is
**session‑derived** — i.e. written by an AI/extension that processed untrusted input, or by a
crafted session file on disk.

Escaping exists but is **re‑implemented per file** (`_escapeHtml` in `analyticsPanel.ts:78`,
`kbDashboardPanel.ts:277`, `codeBlocksPanel.ts:100`, `promptLibraryPanel.ts:78`, plus
`escapeHtml` in `logEventWebview.ts:98` and `sessionHtmlExporter.ts:30`). Any one missed
interpolation — combined with SEC‑1's `'unsafe-inline'` — executes script inside an
`enableScripts: true` webview that can `postMessage` back to the extension.

**Why it matters.** Session files are effectively untrusted input (shared machines, synced folders,
imported histories). A stored XSS in a webview is a credible local‑privilege‑escalation vector.
**Recommendation:** one shared, tested HTML‑escaping/encoding util; prefer building DOM via
`textContent`/`createElement`; ban raw `innerHTML` for interpolated data via lint rule; adopt
nonce CSP (SEC‑1).

### SEC‑3 — "Run in Terminal" executes untrusted captured command text  · P2 · 8
**Evidence:** `src/logs/runInTerminal.ts:52-54` —
`vscode.window.createTerminal({ name: terminalNameFor(command), cwd }); terminal.sendText(command, true)`
where `command` is the **captured** command text from a session's tool call (parsed from the AI
log/JSONL). Wired to a webview ▶ button and the `chatwizard.execCommands.runInTerminal` tree command.

**Why it matters.** A malicious or compromised session file can carry an arbitrary command string;
one click re‑executes it. It is **user‑initiated**, which bounds severity, but there is no
confirmation and the source text is untrusted. **Recommendation:** show the full command in a modal
confirmation before `sendText(..., true)`; clearly label the originating source; never auto‑run.

### SEC‑4 — External CLI launch via `cmd.exe /c` with prompt as arg  · P2 · 6
**Evidence:** `src/analytics/llmClient.ts:194-205` — on Windows it runs
`execFile(COMSPEC, ['/c', agentPath, '-p', '--trust', '--workspace', workspacePath, '--model', 'auto', finalContent])`.
`finalContent` (a prompt, potentially session‑derived) is passed to `cmd.exe /c`, whose parsing re‑
interprets `& | > ^ "` — an argument/command‑injection surface on Windows. (`execSync('where agent')`
at `:300` is a fixed string and safe.)

**Recommendation:** avoid `cmd.exe` — spawn the agent binary/shims directly, or write the prompt to a
temp file / stdin and pass a path; if `cmd.exe` is unavoidable, strictly quote and reject control
metacharacters.

### SEC‑5 — Cloud‑sync egress module (encrypted) — currently unwired  · P3 · 4
**Evidence:** `src/cloud/cloudSyncManager.ts` (~728 LOC) — AES‑256‑GCM encryption before upload to
GitHub Gist / S3 / Azure; key stored locally; DB backup re‑VACUUM‑ed and uploaded on the 5‑min timer
(`:312`, `:714-719`). **It has 0 references outside its own file** → dormant today.
**Why it matters.** Good cryptography and opt‑in design, but if it is wired later, it is an egress
path for session metadata + an (encrypted) DB copy, on a 5‑minute timer. **Recommendation:** either
remove the dead module or gate it behind explicit opt‑in + a dirty‑check on the DB backup before
upload; document the data that leaves the machine.

### SEC‑6 — Notion export sends session data to cloud  · P3 · 4
**Evidence:** `src/export/notionExporter.ts:138` — `https.request` to Notion with an API key from
`SecretStorage` (`:5,:176`). User‑initiated export. **Recommendation:** document clearly that export
leaves the machine; keep the key in `SecretStorage` (already done).

### SEC‑7 — FTS delete uses string‑interpolated SQL  · P3 · 4
**Evidence:** `src/cache/cacheManager.ts:728` and `:1172` —
``this.db.exec(`DELETE FROM messages_fts WHERE session_id = '${id.replace(/'/g, "''")}'`)``.
Single quotes are escaped, so this is **not** a demonstrated injection, but it is raw SQL string
building next to otherwise‑exemplary use of prepared statements (`:410-520`). **Recommendation:**
use a prepared `DELETE … WHERE session_id = ?` statement (drop the multi‑statement `exec`).

### SEC‑8 — `JSON.parse` of untrusted files without prototype‑pollution guard  · P3 · 4
**Evidence:** ~70 `JSON.parse` sites over session/metadata files. No `__proto__`/`constructor`
sanitisation. **Why it matters.** Low real‑world risk (V8 doesn't pollute via plain `JSON.parse` of
`__proto__` as a normal key unless merged unsafely), but any `Object.assign`/deep‑merge of parsed
input could be exploited. **Recommendation:** review deep‑merge sites; consider `Object.create(null)`
targets or a schema validator at trust boundaries.

---

## C. Modularity, SOLID & Maintainability (2.3)

| ID | Finding | Sev | Score | Effort |
|----|---------|-----|-------|--------|
| MOD‑1 | `extension.ts` god module — 4,199 LOC, 72 commands, all wiring | **P0** | 20 | H |
| MOD‑2 ✅ | File‑history matching duplicated across 4 files (#110 lived in all 4) — **✅ FIXED** | P1 | 16 | M |
| MOD‑3 | Several 1,000–2,900 LOC modules | P1 | 12 | H |
| MOD‑4 | `_escapeHtml` duplicated in 6 files | P2 | 9 | L |
| MOD‑7 | No DI; modules import `vscode` directly; dual caches | P2 | 9 | H |
| MOD‑5 | `getSidecarMeta()` called 3× per tree item | P2 | 8 | L |
| MOD‑6 | Dormant `CloudSyncManager` (~728 LOC, 0 refs) | P2 | 6 | L |
| MOD‑8 | Mixed `console.log` (19) vs structured logger | P3 | 4 | L |

### MOD‑1 — `extension.ts` god module  · P0 · 20 · Effort H
> **No direct end‑user impact.** MOD‑1 is a *maintainability* finding — users feel nothing from it at
> runtime. It scores P0 on **maintainability blast radius** (every feature must touch this file) and
> rising regression risk, not on runtime degradation. That is the Q&A clarification referenced in the
> scoring legend above.
**Evidence:** `src/extension.ts` = **4,199 LOC**; contains **72 `registerCommand(`** calls and **84**
`register*` calls total (commands, webview providers, tree providers, chat participant, MCP server,
watcher startup, sidecar wiring, 3 s telemetry/timers…). `docs/architecture.md:51` states "nothing
else performs registration; all side‑effectful VS Code API calls live here."

**Why it matters.** A single file that every feature must touch is:
- a permanent **merge‑conflict hotspot** (any two parallel features collide);
- untestable in isolation (importing it drags in the whole host);
- violates **SRP** (activation, wiring, command handlers, and business rules co‑located);
- makes onboarding and safe refactors expensive — the maintainability cost **grows super‑linearly**
  with each new feature, which is exactly the trajectory this project is on (v1.8, 24 findings, 62k LOC).

**Recommendation**
- Split into feature "contribution" modules: `registerSessionCommands(ctx, deps)`,
  `registerAnalyticsViews(ctx, deps)`, `registerMcp(ctx, deps)`, `registerWatcher(ctx, deps)`, etc.,
  each taking an explicit `deps` object. `activate()` becomes ~50 lines of composition.
- Introduce a small composition root / lightweight service container (see MOD‑7).

### MOD‑2 — File‑history matching duplicated across 4 files  · P1 · 16 · ✅ FIXED
**Evidence:** the identical `for (summary of getAllSummaries()) { sessionTouchesFile(...) ||
sessionMentionsFile(sidecarEntities, normPath) }` block appears in
`fileHistoryCodeLens.ts:38-49`, `fileHistoryStatusBar.ts:72-84`, `fileHistoryPanel.ts:76-88`, and
`sessionsForFileTool.ts` — **four copies**. The #110 defect (per‑path `realpathSync`) was present in
every copy; the fix only needed to touch the shared `sessionMentionsFile`, but the surrounding
duplication remains and any future change (e.g. HP‑1 indexing) must be repeated 4×.

**Recommendation:** extract a single `FileHistoryService.findSessionsForFile(path)` used by all four
surfaces (kills the DRY violation *and* is the natural home for the O(1) index in HP‑1).

**Status — ✅ FIXED (Dec 2026).** All four surfaces now call one shared query,
`SessionIndex.getSummariesForFile(normalisedPath)`; the duplicated `for … getAllSummaries()` blocks
are deleted from `fileHistoryCodeLens.ts`, `fileHistoryStatusBar.ts`, `fileHistoryPanel.ts` and
`sessionsForFileTool.ts`. **Deviation from the recommendation:** the shared helper lives on
`SessionIndex` rather than in a new `FileHistoryService` — the inverted index it reads is owned by
`SessionIndex` (built with the summary cache), so a separate service would have been a pass-through
wrapper with no state of its own. The e2e suite's *"every surface agrees with the shared index"* test
fails the build if any surface drifts from the shared answer.

### MOD‑3 — Oversized modules  · P1 · 12
**Evidence (LOC):** `extension.ts` 4,199 · `sessionWebviewPanel.ts` 2,917 · `fileWatcher.ts` 2,353 ·
`sessionTreeProvider.ts` 1,799 · `cacheManager.ts` 1,263 · `kbDashboardPanel.ts` 1,202 ·
`promptLibraryPanel.ts` 1,076 · `semanticIndexer.ts` 1,068.
**Why it matters:** webview panels mix HTML generation, message handling, and data shaping; the
watcher mixes discovery, parsing orchestration, security guards, and scope logic. These are hard to
reason about and test. **Recommendation:** extract (a) HTML/template builders from webview panels,
(b) a `SourceIngestor` per source from `fileWatcher`, (c) a `TreeModel`/selector from tree providers.

### MOD‑4 — `_escapeHtml` duplicated in 6 files  · P2 · 9
**Evidence:** `analyticsPanel.ts:78`, `kbDashboardPanel.ts:277`, `codeBlocksPanel.ts:100`,
`promptLibraryPanel.ts:78`, `logEventWebview.ts:98`, `sessionHtmlExporter.ts:30`. **Recommendation:**
single `src/webview/html.ts` (escape, attr‑escape, safe templating) — also the fix vehicle for SEC‑2.

### MOD‑7 — No DI / direct `vscode` coupling / dual caches  · P2 · 9
**Evidence:** every module `import * as vscode from 'vscode'` and reaches the host directly; all
wiring is manual in `extension.ts`; there are **two** persistence layers (`SessionIndex` in‑memory
caches + `cacheManager` SQLite) that must be kept consistent. **Why it matters:** pure logic is hard
to unit test without the extension host (parsers are a good exception — see strengths), and cache
consistency between the two layers is a latent bug source. **Recommendation:** thin ports/interfaces
(`IIndex`, `IPersistence`, `IClock`) injected into services; funnel cache access through one layer.

### MOD‑5 — `getSidecarMeta()` called 3× per tree item  · P2 · 8
**Evidence:** `sessionTreeProvider.ts:1829`, `:1856`, `:1940` (and similar at `:1492-1494`,
`:1805-1807`) call `this.index.getSidecarMeta(s.id)` **three times per session** while building items
(`.tags`, `.summary`, `.status`). Map lookups, but 3×N×refresh. **Recommendation:** fetch once into a
local, or precompute a decorated summary in one pass.

### MOD‑6 — Dead/dormant `CloudSyncManager`  · P2 · 6
**Evidence:** `src/cloud/cloudSyncManager.ts` — **0 references** outside the file (grep). ~728 LOC of
un‑exercised, security‑sensitive code (crypto, network, DB backup). **Why it matters:** dead code
rots, inflates attack surface if later wired without review, and misleads readers. **Recommendation:**
delete or move behind a clearly‑documented, opt‑in feature flag with tests.

### MOD‑8 — Mixed `console.log` vs structured logger  · P3 · 4
**Evidence:** 19 `console.*` calls alongside the project's structured `log`/`logWatch` channels.
**Recommendation:** route all through the shared logger (respects output channel, levels, redaction).

---

## What's already done well (credited — keeps scores honest)

- **Symlink / path‑traversal guards.** `fileWatcher.ts` resolves `fs.realpathSync` and rejects paths
  escaping the base dir before reading (`:1037-1039`, `:1107`, `:1886`, `:1915`; `SEC-6` comments).
- **ReDoS defenses.** Query regex has a length cap + structural catastrophic‑pattern detector +
  per‑query timeout (documented `architecture.md §6`; `fullTextEngine`).
- **MCP hardening.** Server bound to `127.0.0.1`, bearer token required on all non‑health routes,
  token in private global storage (`mcp/mcpAuthManager`, `mcpServer`).
- **Prepared statements** for the vast majority of SQL (`cacheManager.ts:410-520`).
- **Cloud encryption design** (AES‑256‑GCM, local key) — even though currently dormant.
- **Incremental parsing guards**: `parse_state` mtime+size skip and warm‑start skip
  (`fileWatcher.ts:1995-2007`, `:147-152`) avoid re‑parsing unchanged files.
- **Provider refresh debouncing** (tree 100 ms `:689-696`, model‑usage 500 ms `:31-34`).
- **Pure parsers** — no `vscode` dependency, unit‑testable (`src/parsers/*`) — the model to extend to
  the rest of the codebase.
- **Local‑first posture** for the core: local ONNX embeddings, opt‑in local telemetry, model
  download with SHA‑256 verification (`modelDownloader.ts`).
- **The #110 fix itself** (shared `sessionMentionsFile` → `cheapNormalisePath`, plus the four new
  regression tests in `test/e2e/`) shows the team can turn a profile into a targeted, tested fix.

---

## Prioritized remediation plan (do in this order)

1. **HP‑1 + MOD‑2 (P0, together):** add a `Map<path → sessionIds[]>` index in `SessionIndex` and route
   all four file‑history surfaces through one `FileHistoryService`. Eliminates the recurring‑per‑file
   scan *and* the duplication in a single change.
   **✅ DONE (Dec 2026)** — index in `SessionIndex`, one shared query `getSummariesForFile()` for all
   four surfaces (the helper lives on `SessionIndex` instead of a separate service; see MOD‑2).
2. **SEC‑1 + SEC‑2 + MOD‑4 (P1):** bundle Chart.js locally, switch the 3 analytics panels to nonce‑
   based CSP, and consolidate `_escapeHtml` into one shared util used everywhere. This closes the
   webview XSS chain end‑to‑end.
3. **MOD‑1 (P0):** extract feature‑registration modules out of `extension.ts`; `activate()` becomes a
   composition root. Start with the largest, most‑changing clusters (session commands, analytics
   views, MCP).
4. **HP‑2 (P1):** move to lazy full‑session loading from the SQLite cache; keep summaries hot.
   **✅ DONE (Dec 2026)** — summaries + a bounded LRU body window in `SessionIndex`, a chunked
   summaries-only restore, `getSession()` as the lazy loader, and in-place summary-cache patching on
   `upsert`/`remove`; see [§ Fixes applied](#fixes-applied-post-audit).
5. **HP‑3/HP‑4/HP‑5 (P1):** add a shared, incrementally‑updated analytics aggregate; guard the status
   bar; parse only the JSONL tail on append.
   **◐ PARTIAL (Dec 2026)** — the status‑bar guard landed with HP‑3 (index + same‑count short‑circuit);
   the shared analytics aggregate (HP‑4) and the JSONL tail parse (HP‑5) remain open.
6. **SEC‑3/SEC‑4 (P2):** confirmation modal for "Run in Terminal"; stop shelling through `cmd.exe` for
   the agent CLI.
7. **MOD‑3/MOD‑6/MOD‑8 (P2/P3):** decompose the oversized modules, delete/flag the dormant cloud sync,
   unify logging.

---

## Appendix — Methodology & metrics

**Method.** Static reading of `src/**` + targeted greps (`child_process`, `execSync`, `fetch`,
`db.exec`, `innerHTML`, CSP headers, `getAllSummaries` call sites, `addChangeListener`, `setInterval`)
+ reproduction/benchmark of the #110 hot path (`scripts/repro-110-codelens-realcpath.ts`) to confirm
the cost model. Findings cite exact `file:line` so each is independently verifiable.

**Snapshot metrics.**
- Files: **220** TypeScript files, **~62,300** LOC in `src/`.
- Registration surface: **72** `registerCommand`, **84** total `register*` calls — all in `extension.ts`.
- Largest modules (LOC): extension 4,199 · sessionWebview 2,917 · fileWatcher 2,353 · sessionTree 1,799 ·
  cacheManager 1,263 · kbDashboard 1,202 · promptLibrary 1,076 · semanticIndexer 1,068.
- Change fan‑out: **6** `addChangeListener` + **1** `addTypedChangeListener` (modest — good).
- `JSON.parse` ≈ **70**; `readFileSync` ≈ **38**; `console.*` = **19**.

**Score distribution.**

| Severity | Count | IDs |
|---|---|---|
| **P0 – Critical** | 2 | HP‑1, MOD‑1 |
| **P1 – High** | 8 | HP‑2, HP‑3, HP‑4, HP‑5, SEC‑1, SEC‑2, MOD‑2, MOD‑3 |
| **P2 – Medium** | 8 | HP‑6, HP‑7, SEC‑3, SEC‑4, MOD‑4, MOD‑5, MOD‑6, MOD‑7 |
| **P3 – Low** | 6 | HP‑8, SEC‑5, SEC‑6, SEC‑7, SEC‑8, MOD‑8 |

**Closed since the audit:** 4 — **HP‑1** (P0), **MOD‑2** (P1), **HP‑3** (P1) and **HP‑2** (P1). The
remaining P0 is **MOD‑1** alone. *(Distribution above is the audit-time snapshot.)*

**Overall health:** the extension is **functionally rich and thoughtfully hardened in places**
(symlink/ReDoS/MCP/encryption), but its **growth has outpaced its structure**: a 4,200‑line activation
module, 4× duplicated hot loops, and an in‑memory data model that keeps the entire history resident.
The two P0s (the recurring per‑file scan and the `extension.ts` god module) are the highest‑leverage
fixes — both directly reduce the kind of end‑user freeze that #110 reported and the maintenance cost
that will keep compounding if left.

> **Post‑audit note (7 Dec 2026).** The recurring per‑file scan — the finding this report opened with,
> and the one that would have produced the next #110 — is **closed** (HP‑1, with MOD‑2 folded in and
> HP‑3's status‑bar guard along for the ride), and so is **HP‑2**: the in‑memory data model no longer
> keeps the entire history resident, it keeps a summary per chat plus a bounded window of open
> conversations and re‑reads a body from the SQLite cache when a surface asks for it. See
> [§ Fixes applied](#fixes-applied-post-audit). Of the two P0s, only the `extension.ts` god module
> (**MOD‑1**) is still open; the next scalability work is the shared aggregates and the JSONL tail
> parse (**HP‑4** / **HP‑5**).

*End of report.*

