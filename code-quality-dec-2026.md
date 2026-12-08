# ChatWizard — Code Quality, Scalability & Security Audit

**Date:** December 2026
**Auditor:** Code review (static analysis + targeted reproduction)
**Snapshot:** `src/` — 220 TypeScript files, ~62,300 LOC; extension v1.8.x line
**Trigger for audit:** GitHub issue #110 ("Extension causes high cpu load") — a real end-user
CPU-profile that pointed at a synchronous hot path (`provideCodeLenses → sessionMentionsFile →
normalisePath → fs.realpathSync`). That fix landed; this document widens the lens to the whole codebase.

**Fix status (updated 8 Dec 2026):** six findings are **closed** in code — **HP‑1** (the P0 this
report opens with), **HP‑3**, **MOD‑2** (folded into HP‑1 exactly as the remediation plan
recommended), **HP‑2** (the memory cliff), **HP‑4** (the per-provider aggregate rebuild) and
**HP‑5** (the append re-parse). They are marked **✅ FIXED** in every table below and in their own
sections; see [§ Fixes applied](#fixes-applied-post-audit) for the implementation, the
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

**Where the user feels it** (added column in every findings table — the fixes table carries the
mirror‑image **Workflow it unblocks** column) = the day‑to‑day workflow in which the cost actually
lands: the surface that gets slow, the click/keypress that triggers the work, the moment the user
notices. For **MOD** findings it names the **maintainer** workflow, because that is who pays a
maintainability debt (same reasoning as the Impact note above — see the Q&A note on MOD‑1). Rows
marked **✅ FIXED** keep their original workflow listed so the audit stays reproducible; what changed is
recorded in [§ Fixes applied](#fixes-applied-post-audit).

**Backward compatibility** (second added column, in every findings table) answers one question per
finding: *would the fix touch something a user or an external consumer already depends on — and if the
item is already **✅ FIXED**, was that consideration actually taken?* The compatibility surfaces of this
extension are:
- **(a) the SQLite cache already on disk** — `chatwizard-cache.db` at `CACHE_SCHEMA_VERSION` 7, the
  per‑row `sessions.parse_version` withholding, and the file can be **shared** across windows/IDEs via
  `chatwizard.sharedCacheDir`;
- **(b) user‑owned artefacts** — `chatwizard-metadata.json` sidecars (titles, tags, bookmarks,
  annotations, action items), the archive JSON, folders, removed turns, and exported
  Markdown/Obsidian/Notion output;
- **(c) the public extension surface** — the 72 `chatwizard.*` command ids, the 67 contributed
  **settings keys** (including the still‑contributed but dormant `chatwizard.cloudSync.*`), view ids,
  `activationEvents`, `engines.vscode ^1.85` and the `*.vsix` layout;
- **(d) external contracts** — the MCP tool names/input schemas, the localhost REST API + bearer‑token
  flow (consumers configure `mcp.json` by hand);
- **(e) the source files themselves** — nothing Chat Wizard does may mutate another tool's session file.

A cell reading **None** means the change is internal: no persisted byte, id, setting or contract moves.
Cells for open findings name the consideration still to be handled; cells for **✅ FIXED** findings end
with **Taken** (how it was handled) or **Not taken** (a deliberate, documented trade‑off).

---

## Fixes applied (post-audit)

> **Status legend:** **✅ FIXED** = remediated in code and covered by regression tests. Every score
> in this document remains the **audit-time** score, so the original prioritisation stays comparable.

| ID | Applied fix | Workflow it unblocks | Where | Regression coverage |
|---|---|---|---|---|
| **HP‑1** | File-history matching is a precomputed inverted index (`path key → sessionIds[]`) built in the same pass as the summary cache and invalidated with it. `SessionIndex.getSummariesForFile(normalisedPath)` answers a lookup in **O(path depth + matches)** instead of O(sessions × paths). The matching tiers are delegated to `candidateFileKeys()` / `queryFileKeys()`, so the index cannot drift from the matchers. | **Browsing/editing code in a repo with thousands of chats**: the CodeLens and the status bar answer from an index instead of scanning the whole history per opened file and per tab switch (the #110 workflow) | `src/index/sessionIndex.ts` (`_buildFileHistoryIndex()`, `_fileHistory()`, `getSummariesForFile()`), `src/utils/pathNormaliser.ts` | `test/unit/sessionIndexFileHistory.test.ts` (19 tests), `test/e2e/fileHistorySurfaces.e2e.test.ts` (12 tests), plus the unchanged #110 suite `test/e2e/fileHistoryCodeLens.test.ts` |
| **MOD‑2** | The four duplicated loops are gone — the CodeLens, the status-bar item, the File History panel and the `chatwizard_sessions_for_file` MCP tool all call the one shared query. | **Maintainers changing "which sessions count as touching a file"** — once, in one place, instead of four times (the duplication that let #110 survive in three of the copies) | `src/ui/fileHistoryCodeLens.ts`, `src/ui/fileHistoryStatusBar.ts`, `src/views/fileHistoryPanel.ts`, `src/mcp/tools/sessionsForFileTool.ts` | same e2e suite; its *"every surface agrees with the shared index"* test fails the build if any one surface drifts |
| **HP‑3** | The status bar no longer walks all summaries on every editor switch: it uses the HP‑1 index and short-circuits when the same file still resolves to the same count. | **Tab/editor switching on a large history** — the status-bar count no longer re-scans every session on each switch | `src/ui/fileHistoryStatusBar.ts` (`refresh()`) | `test/e2e/fileHistorySurfaces.e2e.test.ts` → *"follows the active editor … never a stale count"* |
| **HP‑4** | The aggregates are computed **once, lazily, in one place**: `AnalyticsService` mirrors the index's retention-filtered/custom-titled summary list as content-free rows (counts + the pre-computed token estimates), patches one row per `upsert`/`remove`, and rebuilds the shared roll-ups at most once per data version. The Analytics tab, the Analytics view and Model Usage all read that one result; model usage is memoized per (data version, date window). The aggregation itself was extracted out of `computeAnalytics()` (`aggregateSessionMetrics()`), so both paths report identical numbers. | **Opening Analytics / Model Usage right after a rescan or import** — one pass answers every surface instead of each rebuilding its own full aggregation over body-hydrated history, and a closed panel costs nothing | `src/analytics/analyticsService.ts` (new), `src/analytics/analyticsEngine.ts` (`aggregateSessionMetrics()`, `buildSessionMetrics()`, `computeTopTerms()`), `src/analytics/{analyticsPanel,analyticsViewProvider,modelUsageViewProvider}.ts`, `src/index/sessionIndex.ts` (`isWithinRetention()`, `retentionDays`), `src/extension.ts` | `test/e2e/analyticsAggregate.e2e.test.ts` (22 tests) — parity with `computeAnalytics()`/`computeModelUsage()` field for field, incremental `upsert`/`remove`/`batch`/retention/`clear` agreeing with the engine (including an `upsert` the retention window withholds, a bulk change re-mirroring exactly once and a sidecar custom title), one aggregation per burst of 30 changes, a live append patching the mirror with **zero** rebuilds, **zero** body hydrations for the counts, and all three real surfaces (panel, side-bar view, Model Usage) reading the one shared instance; plus the unchanged `analyticsEngine`, `analyticsCache`, `modelUsageEngine`, `modelUsageViewProvider`, `webviewRefresh` and `integration/analytics` suites |
| **HP‑2** | The index keeps a **summary per session** plus a bounded **LRU window of full bodies**, and re-hydrates a body from the SQLite cache when a surface opens it. The warm start streams the cache in chunks and hands over summaries only; single-session writes patch the summary cache in place instead of dropping every derived cache. | **Reloading after a year of history** (the heap stays flat instead of holding every conversation) and **every live-chat append** (only the touched summary is patched — the tree, analytics and status bar are not rebuilt in lockstep) | `src/index/sessionIndex.ts` (`SessionHead`, `setBodyLoader()`, `setResidentBodyBudget()`, `markPersisted()`, `get()`, `batchUpsert(…, { retainBodies: false })`, `_applyToSummaryCache()`), `src/cache/cacheManager.ts` (`getSession()`, chunked `loadAll()`), `src/cache/cacheIntegration.ts` (`loadIntoIndex()` wires the loader + budget, `ingestSessions()` marks persisted) | `test/e2e/sessionIndexBodyBudget.e2e.test.ts` (13 tests) — real `CacheIntegration` + real SQLite cache: zero resident bodies after the restore, exact re-hydration, bounded window, never-dropped unpersisted bodies, content listings intact, patched summary cache; plus the unchanged `test/unit/{sessionIndex,cacheManager,cacheManager.removedTurns,cacheMessageBlocks}.test.ts` and `test/e2e/{sessionIndex,codeBlockCache,analyticsCache,sessionRetention}.test.ts` suites |
| **HP‑5** | An append now parses **only the bytes that were appended**. `parseClaudeSession(filePath, maxLineChars, resume)` continues from the previous parse of the same file (`resume.previous` + `resume.state`) and hands back the anchor for the next one; the read itself is `readJsonlAppendOnlyTail()`. The anchor is dropped — and the file read whole — whenever the head fingerprint, the size or the line boundary no longer match, so a truncated/re-written transcript can never be resumed from a prefix nobody read. The watcher keeps the anchors in a **bounded LRU** (8 live transcripts). | **Long live chats** (Copilot agent, Claude, Cline): an append costs O(new bytes) instead of O(whole transcript), so the extension no longer gets slower the longer a chat runs — and duplicate watcher events cost a 4 KB read instead of a full re-parse | `src/parsers/jsonlRead.ts` (`JsonlTailState`, `lineBoundaryBytes()`, `jsonlTailStateFor()`, `readJsonlAppendOnlyTail()`), `src/parsers/claude.ts` (`ClaudeResumeContext`, `ClaudeParseResult`, `parseClaudeSession(…, resume)`), `src/watcher/fileWatcher.ts` (`_parseClaudeTranscript()`, `_jsonlAnchors`, `MAX_JSONL_ANCHORS`) | `test/unit/jsonlTailParse.test.ts` (16 tests) — the byte-accurate anchor, the chain of tails, the half-written line, and every refusal (truncation, in-place rewrite, off-boundary anchor, missing file, no complete line, the 4 KB window growing); `test/e2e/incrementalJsonlParse.e2e.test.ts` (12 tests) — **incremental ≡ full parse** field for field over six consecutive appends of a real transcript, a no-op re-parse, code-block `messageIndex` continuity, a late compaction summary, the half-written line, all four fallbacks, oversized-line placeholders, the SQLite round-trip, and 11 live transcripts over the anchor cap; plus the unchanged `test/e2e/{claudeParser,fileWatcher,compactedSession}.test.ts` suites |

**Behaviour deliberately preserved.** The fix changes *how* the question is answered, not *what* the
answer is: `importantFiles` / Chronicle `importantFiles` stay **exact-only** (`sessionTouchesFile`
never fuzzy-matched), sidecar entity paths keep all three tiers (exact → case-sensitive path suffix →
case-insensitive basename), results stay `updatedAt`-descending with sidecar custom titles, and the
retention window still applies. HP‑5 is the same kind of change: an appended transcript still yields
the same conversation a full parse yields — the head keeps the id, the title, the workspace, the model
and `createdAt`; the tail only ever *adds* messages (with their absolute `messageIndex`), a new
`updatedAt` and, if the agent compacted the chat, the new summary title.

**Backward compatibility of the applied fixes — all taken, nothing to migrate.**
- **HP‑1 / MOD‑2** — user-visible matching, ordering, retention and titles are byte-identical to the
  loops they replace; no persisted artefact, setting, command id or contract changes.
- **HP‑3** — the status-bar value is the same and still hides at 0; only the work behind it changed.
- **HP‑4** — the numbers are **unchanged**, and not merely re-checked: the aggregation the service
  reads is the same code the panel used to run (`aggregateSessionMetrics()`, extracted from
  `computeAnalytics()`), fed the same `updatedAt`-ordered session set, so totals, per-day/per-project
  roll-ups, per-source counts (including the 8 pre-seeded zeros), the "longest" tables and the
  token estimates are identical — and Model Usage still calls `computeModelUsage()` over the same
  ordered summary list. Nothing is persisted, no schema/setting/contract moves, and each panel still
  refreshes on the events it already listened for. **Two deliberate differences:** (a) a session whose
  body can no longer be re-hydrated used to be dropped from the dashboard's totals (the old code
  filtered `get()`'s `undefined`); it is now counted, because every count comes from the summary.
  That makes Analytics agree with the Sessions tree, and the only price is that such a session
  contributes no `topTerms` words. (b) a renamed chat now shows its sidecar `customTitle` in the
  dashboard's tables: the old editor tab read `sessionTitle` off the hydrated body (the parsed
  title) while Model Usage already read the summary list, so the two dashboards disagreed after a
  rename — both now show what the Sessions tree shows.
- **HP‑2** — **no schema bump and no column added** (`CACHE_SCHEMA_VERSION` stays 7), so an existing
  `chatwizard-cache.db` — including one shared through `chatwizard.sharedCacheDir` by another
  window/IDE — restores exactly as before and the per-row `parse_version` withholding still decides
  what is restored. Installations **without a usable cache** (`chatwizard.enablePersistentCache:
  false`, Cursor/Windsurf where better-sqlite3 is skipped) keep the previous full-memory behaviour
  because a body is only ever dropped once a loader exists *and* the row is persisted; archive-only
  sessions are never evictable. `SessionIndex.get()` stayed **synchronous and identity-preserving**,
  so the ~30 call sites (reader, tree, analytics, MCP tools, REST API) required no change.
- **Known trade-off (deliberate, not a defect):** on a cold start — an empty cache, or the first run
  after a parse-version bump — the sessions are parsed anyway, so that one pass still holds full
  bodies; subsequent starts and every live append stay inside the window.
- **HP‑5** — **no schema bump, no table changed and nothing persisted** (`CACHE_SCHEMA_VERSION` stays
  7, `parse_state` keeps its meaning), so an existing cache — including one shared by another
  window/IDE — is untouched. The anchor lives **in the watcher, in memory, bounded** (8 live
  transcripts, LRU): an append that this process did not itself parse (first change after a reload,
  an anchor that was evicted) simply takes the old full-parse path, so the optimisation can only ever
  cost a parse, never lose a message. The parse result is **exactly** what a from-scratch parse
  produces — id, title, workspace, model, `createdAt` (a property of the head), `updatedAt` (the last
  appended timestamp), message order and identity, code-block `messageIndex`, skipped-line
  placeholders and the single collapsed "message(s) were not shown" line — which is asserted field for
  field against a real full parse in `test/e2e/incrementalJsonlParse.e2e.test.ts`. A transcript that
  was truncated, rewritten in place or moved off a line boundary is detected by the head fingerprint
  and the boundary byte and re-read from the start, so the append-only assumption is never trusted —
  only verified.

**Recommendations not applied, and why.**
- HP‑1's *"scope the provider to the session's workspace before scanning"* — unnecessary once the
  lookup stopped scanning; narrowing the provider could also **lose** legitimate matches for sessions
  that reference files outside the current workspace.
- HP‑3's *"debounce"* — with an O(1) lookup behind a same-file/same-count guard there is no per-tick
  cost left to smooth.
- HP‑5's *"persist the byte offset / line count in `parse_state`"* — the offset alone is not enough to
  resume safely: proving the file is still the *same* file needs the head fingerprint, which is not a
  column today, so persisting it would mean a `CACHE_SCHEMA_VERSION` bump plus a `_migrateColumns()`
  entry — i.e. **every user re-parses every chat once** — to buy a tail parse for the single first
  append after a reload. The in-memory anchor buys the recurring cost (every append of a live chat,
  which is the workflow the finding names) for nothing, and the `parse_state` record keeps its current
  meaning, so the trade-off was made in favour of a migration every install does not have to pay. The
  existing `parse_state` skip (`_isFileUnchanged()`) is likewise still not consulted by the live path
  — with the tail parse in place there is nothing left for it to skip.
- HP‑5 for the **non-Claude** live sources — Cline/Roo Code (a JSON snapshot rewritten per turn),
  Cursor/Windsurf (a `state.vscdb`), Copilot `chatSessions/*.jsonl` (a snapshot, not a log) and the
  Copilot **agent-host** `events.jsonl` carry state *across* lines (`blocksByCallId` /
  `currentAssistant` — a `tool.execution_complete` in the tail mutates a block created by a
  `tool.execution_start` in the head), so a tail read there would have to replay parser state, not
  just bytes; and `events.jsonl` additionally has the 50 MB `readJsonlHead()` truncation and the
  50 000-event cap, which make offsets conditional. The tail reader is source-agnostic and ready for
  them, but only Claude's parser is proven line-independent today, so only Claude was switched over —
  the other sources keep the whole-file parse they had.

**What this does *not* fix.** The *recurrence* axis of the memory finding is gone — nothing is
resident that cannot be reloaded — but the **derived listings** that genuinely need message content
(`getAllPrompts()`, `getAllCodeBlocks()`, `search()`, and now the one content figure left in the
dashboards, `topTerms`) still materialise their result (prompts, code blocks, words) and pay one
cache read per session while building it. That is the price of the feature, not a leak. The Timeline
and Knowledge-Base views are the same kind of consumer: they render message text (the timeline card's
first prompt, the KB's titles), so their rebuild still streams bodies through the HP‑2 window — what
HP‑4 removed from them is the *duplicated* count aggregation, not the content they display. The next
scalability candidates are SEC‑1 (the webview CSP) and HP‑6 (the ONNX backfill), both still open.

---

## Top risks at a glance (sorted by score)

| # | ID | Area | Finding | Where the user feels it | Backward compatibility | Sev | Score | Effort |
|---|----|------|---------|-------------------------|------------------------|-----|-------|--------|
| 1 | HP‑1 ✅ | Scalability | File‑history CodeLens/status work is **O(sessions × paths) per opened file** (residual after #110 fix) — **✅ FIXED**, see [§ Fixes applied](#fixes-applied-post-audit) | **Browsing/editing any file**: every CodeLens refresh per open, plus the status bar on **every** tab switch — the freeze #110 reported, worst in a repo with thousands of chats | **Yes** — matching is user‑visible: a changed tier would silently drop sessions from the CodeLens/panel of files users have open, and the answer must keep `updatedAt` order, the retention window and sidecar titles. **Taken**: keys produced by the same `candidateFileKeys`/`queryFileKeys` tiers (exact‑only `importantFiles`), no cache/settings/contract change; guarded by the 19 unit + 12 e2e tests | **P0** | 20 | M |
| 2 | MOD‑1 | Maintainability | `extension.ts` is a **4,199‑LOC god module** registering **72 commands** + all wiring | **Maintainers, every release**: two parallel features editing registration collide in one file; review and onboarding of any feature starts in the god module | **Yes** — the split must keep every **command id, view id, settings key and `activationEvents` entry** identical (users' keybindings, tasks, `launch.json` and `mcp.json` reference `chatwizard.*`). Nothing persisted changes; no schema/data migration needed | **P0** | 20 | H |
| 3 | HP‑2 ✅ | Scalability | **Entire session history kept in memory** (`Map<id, Session>` with full messages + code blocks); caches invalidated on every write — **✅ FIXED** (summaries + bounded body window, lazy re‑hydration) | **Reload after a year of history** (whole history resident for the session) and **every live-chat append** (all panels re-aggregated at once); also the steady climb of the extension-host heap in Task Manager | **Yes, three surfaces** — (a) **existing caches** must restore exactly as before (`CACHE_SCHEMA_VERSION` 7, per‑row `parse_version` withholding, `sharedCacheDir` shared by several windows); (b) installs **without a usable cache** (`chatwizard.enablePersistentCache: false`, Cursor/Windsurf where better‑sqlite3 is skipped, archive‑only sessions) must not lose bodies; (c) `get()` is called synchronously by ~30 sites, some relying on object identity. **Taken**: no schema/column/format change (v7 rows restore identically, the parse‑version guard still runs first), bodies are retained whenever no loader is installed and evicted only after the row is persisted, `get()` stayed synchronous and identity‑preserving — the unchanged `cacheManager`, `archiveWorkflow`, `sessionWebviewPanel` and `sessionIndex` suites cover those paths | P1 | 16 | H |
| 4 | MOD‑2 ✅ | Maintainability | File‑history matching logic **duplicated across 4 files** (the #110 bug existed in all 4 copies) — **✅ FIXED** (folded into HP‑1) | **Maintainers fixing the next file-history bug**: the same fix had to be applied four times — which is how #110 survived in three of the four copies | **Yes** — the four surfaces must keep answering identically (order, custom titles, retention), or the CodeLens, status bar, panel and MCP tool disagree in front of the user. **Taken**: one shared query for all four, with the *"every surface agrees with the shared index"* e2e test failing the build on any drift | P1 | 16 | M |
| 5 | HP‑3 ✅ | Scalability | `FileHistoryStatusBar` rebuilds over **all summaries on every active‑editor switch** — **✅ FIXED** (index + same‑count guard) | **Tab/editor switching** on a large history: a full scan per switch, felt as a laggy status bar while navigating code | **Yes** — the item text users read (count, and hidden at 0) must not change or go stale. **Taken**: the same value now comes from the HP‑1 index, and the same‑file/same‑count short‑circuit is guarded by *"never a stale count"* | P1 | 15 | L |
| 6 | HP‑4 ✅ | Scalability | Multiple providers did a **full O(N) recompute per index change** (analytics, timeline, tree) — **✅ FIXED** (one incremental aggregate, shared; body-free counts) | **Right after a rescan/import or a large batch**: opening Analytics, Timeline, Knowledge Base or the Sessions tree — each rebuilt its full aggregation on the same change | **Yes (semantics, not format)** — the numbers users compare across releases (totals, per‑model/per‑day roll‑ups, token estimates) must stay identical, and each panel must still refresh on the events it already listens for. **Taken**: the aggregation is the panel's own code, extracted into `aggregateSessionMetrics()` and fed the same ordered summary set; `computeModelUsage()` is still the engine and still gets the same list; no persisted artefact. Two deliberate differences: an un-reloadable session now counts (it used to be dropped), so the dashboard agrees with the tree, and a renamed chat shows its `customTitle` in every table (the old editor tab showed the parsed title while Model Usage already showed the custom one) | P1 | 12 | H |
| 7 | HP‑5 ✅ | Scalability | Watcher **re‑parses the entire session file on append** (JSONL grows during live chat) — **✅ FIXED** (tail-only parse from a verified anchor) | **Long live chats** (Copilot agent, Cline, Claude): each append re-reads the whole file, so the extension gets slower the longer the chat runs | **Yes** — touches `parse_state` (would add tail offsets, and existing rows carry none) and the append‑only assumption: files can be truncated or rewritten in place, and non‑append sources have no tail. Needs an offset/length mismatch → full re‑parse fallback, plus a `CACHE_SCHEMA_VERSION` bump if the table shape changes (users re‑parse once, nothing is lost). **Taken**: no schema change at all — the anchor is in‑process and bounded, and a **head fingerprint + line-boundary byte** mismatch falls back to a full parse, so nothing is ever parsed from a prefix the reader does not hold. Guarded by the *"incremental ≡ full parse"* e2e suite | P1 | 12 | M |
| 8 | SEC‑1 | Security | Webview CSP allows **remote script from `cdn.jsdelivr.net` + `'unsafe-inline'`** | **Opening Analytics / Model Usage / Knowledge Base**: the dashboard fetches and executes third‑party script — fails outright on an offline/air‑gapped machine, and executes whatever a compromised CDN serves | **Yes** — CSP is a runtime contract for three existing webviews: a nonce‑based policy must stay within `engines.vscode ^1.85` (`webview.cspSource`), keep the panels working **offline** (no CDN), and the bundled Chart.js inflates the `.vsix`. No persisted data or public id changes | P1 | 12 | M |
| 9 | SEC‑2 | Security | Webviews `innerHTML` **session‑derived content**; escaping helpers duplicated → XSS amplifier | **Reading a chat from an untrusted source** (shared machine, synced folder, imported history): a crafted title, prompt or code block is rendered as HTML inside a scriptable webview | **Yes** — the shared escaper must keep **exported artefacts** (`sessionHtmlExporter`, Obsidian/Notion output) rendering as they do today, and must keep text‑escaping vs attribute‑escaping distinct; a stricter escaper that over‑escapes would visibly change existing exports | P1 | 12 | H |
| 10 | MOD‑3 | Maintainability | Several **1,000–2,900 LOC modules** (webview, watcher, tree, panels) | **Maintainers adding a webview feature or a new source**: the change lands in a 1–3k‑line file with no seam to unit-test | **None externally** — internal decomposition; the only constraint is that the modules' current exports keep resolving (they are imported directly by `extension.ts` and the e2e suites) | P1 | 12 | H |
| 11 | HP‑6 | Scalability | Semantic indexer **embeds every session on CPU (ONNX)** on first run | **First enablement of semantic search** on a large history: minutes of CPU, fan noise/battery drain, "not ready" until the backfill finishes | **Yes** — the persisted `semantic-embeddings.bin` (magic bytes + version + dimensions) must keep loading after any backfill cap, and the model/location settings (`semanticModelPath`, `semanticModelMirror`) must stay pinned to the stored dimensions; a cap must not mark un‑embedded sessions as indexed | P2 | 9 | L |
| 12 | MOD‑4 | Maintainability | `_escapeHtml` re‑implemented in **6 separate files** | **Maintainers closing an XSS report or adding a panel**: six escaping helpers to audit and keep in sync | **Yes** — same consideration as SEC‑2: collapsing six escapers into one changes produced HTML/Markdown, so exported files and every panel must render equivalently (and the two escapers that handle attributes must keep doing so) | P2 | 9 | L |
| 13 | MOD‑7 | Maintainability | **No DI / modules import `vscode` directly**; dual caches (in‑mem + SQLite) | **Maintainers writing a unit test or refactor**: importing a service drags in the whole extension host, and in‑memory/SQLite drift surfaces as stale counts after a write | **None externally** — but the real hazard is **(b) artefacts vs the two cache layers**: after ports/DI, the in‑memory index and SQLite must still converge (today the HP‑2 body loader is the single re‑hydration path). No id, setting or file format moves | P2 | 9 | H |
| 14 | SEC‑3 | Security | "Run in Terminal" executes **untrusted captured command text** with no confirmation | **Terminal Commands view → ▶ Run in Terminal** on a command captured from a chat the user did not author — one click re‑executes it | **Yes** — a confirmation modal makes a previously silent one‑click action **interactive**: anyone driving `chatwizard.execCommands.runInTerminal` from a keybinding, macro or automation would now block on a prompt. Needs an explicit opt‑out (setting) or a documented non‑modal path for trusted sources | P2 | 8 | L |
| 15 | MOD‑5 | Maintainability | `getSidecarMeta()` called **3× per tree item** in hot map loops | **Scrolling/expanding the Sessions tree** with many chats: three map lookups per item per refresh, felt as sluggish tree paint | **None** — pure lookup caching; tree labels, order and sidecar values are unchanged | P2 | 8 | L |
| 16 | HP‑7 | Scalability | `getSummariesBySource/Workspace` **uncached** O(N log N) each call | **Grouping the Sessions tree by source/workspace** or refreshing analytics on a large history — the grouping is recomputed on every refresh | **Yes (semantics)** — the derived summaries must match what `toSummary()` produced field for field (`userTokens`/`assistantTokens`, `interrupted`, `archived`), because tree grouping and analytics read them; no persisted artefact | P2 | 6 | L |
| 17 | SEC‑4 | Security | External CLI launch via **`cmd.exe /c` with prompt as arg** (Windows) — injection surface | **Prompt‑analysis commands on Windows**: a session‑derived prompt is re‑parsed by `cmd.exe` as an argument list | **Yes** — dropping `cmd.exe` changes **PATH/shim resolution** for the `agent` CLI on Windows (`.cmd`/`.bat` shims need handling) and how the prompt reaches the process (stdin/temp file); users whose setup relies on shell‑expanded arguments would see different behaviour, so it needs a documented fallback | P2 | 6 | L |
| 18 | MOD‑6 | Maintainability | **Dormant `CloudSyncManager` (~728 LOC)** — zero external references | **Maintainers/reviewers today** (dead, security‑sensitive code to read and re‑review); **every user** if it is ever wired without a dirty‑check | **Yes** — `chatwizard.cloudSync.enabled` and `chatwizard.cloudSync.type` are **already contributed settings**, so they sit in users' `settings.json` even though the manager never ran: retiring the module must keep the keys as documented no‑ops (VS Code tolerates unknown keys, but silently ignoring a setting the user set is worse). No persisted cloud data exists to migrate | P2 | 6 | L |
| 19 | HP‑8 | Scalability | Several always‑on timers (analytics tick, 20 s status pulse) | **Idle IDE, all day**: the status bar redraws every 20 s and the analytics tick keeps the host awake even when Chat Wizard is not on screen | **None** — timers write nothing; pausing them on hide/unfocus only changes the (in)visible status‑bar text | P3 | 4 | L |
| 20 | SEC‑5 | Security | Cloud‑sync egress module (encrypted) — currently **unwired** | **Nobody today** (unwired); if enabled as written, session metadata + an encrypted DB copy leaves the machine every 5 minutes | **Yes, if ever wired** — must be **opt‑in** (the `chatwizard.cloudSync.*` keys already exist and must not become "on because present"), must not upload a pre‑existing DB without a dirty‑check, and the restore path must still read older Gist/S3/Azure payloads. Today nothing is uploaded and no envelope format is in the wild | P3 | 4 | L |
| 21 | SEC‑6 | Security | Notion export sends session data to cloud (user‑initiated) | **Export to Notion**: the user knowingly sends chat content to a third party — it should stay explicit and documented | **Yes** — the Notion API version and the created database schema are an **external contract**: databases created by earlier exports must keep accepting updates from later ones | P3 | 4 | L |
| 22 | SEC‑7 | Security | FTS delete uses **string‑interpolated SQL** (quote‑escaped only) | **Removing/rescanning a chat whose id carries quotes** — theoretical (single quotes are escaped), but it is raw SQL next to prepared statements | **None user‑visible** — same SQL semantics for the same input; the change must not drop or rebuild the existing `messages_fts` rows (a rebuild would make search results vanish until the next re‑parse) | P3 | 4 | L |
| 23 | SEC‑8 | Security | `JSON.parse` of untrusted session files without prototype‑pollution guard | **Opening a hand‑edited/imported session or metadata file** that carries `__proto__` keys — only exploitable where that input is deep‑merged | **Yes** — session files are AI transcripts, so `constructor`/`__proto__` may legitimately appear as **data**; a guard must be non‑destructive (sanitise the target object, never reject or rewrite the file) or it would hide existing chats | P3 | 4 | L |
| 24 | MOD‑8 | Maintainability | Mixed `console.log` (19) vs structured logger | **Filing or triaging a bug report**: those 19 lines never reach the *Chat Wizard* output channel, so users cannot self‑diagnose and reports lose detail | **Yes (support workflow)** — moving 19 `console.log` lines to the output channel changes **where users look** when asked for logs and what the redaction/level filters do to those messages; the same information must stay reachable at the default level | P3 | 4 | L |

> **Effort** is independent of severity: **H** = large/multi‑file refactor, **M** = moderate,
> **L** = localized (hours). A high‑severity item can be cheap to fix (e.g. HP‑3 = L) and vice‑versa.

---

## A. Scalability & Hot Paths (2.1)

> "Hot path" = code that runs frequently (per file, per keystroke, per index change) and whose
> cost grows with the user's data. These are the findings that will generate the next #110.

| ID | Finding | Where the user feels it | Backward compatibility | Sev | Score | Effort |
|----|---------|-------------------------|------------------------|-----|-------|--------|
| HP‑1 ✅ | CodeLens/status file‑history work is O(sessions × sidecarPaths) per opened file — **✅ FIXED** | **Any opened file** (CodeLens refresh) and **every tab switch** (status bar) — the #110 freeze | **Yes** — same matching tiers, ordering, retention and sidecar titles, or sessions drop out of files users have open. **Taken**: index keys built by the matchers' own `candidateFileKeys`/`queryFileKeys`; no persisted change | **P0** | 20 | M |
| HP‑2 ✅ | Full history retained in memory; caches invalidated on every write — **✅ FIXED** | **Reload with a long history** (whole history resident) + **every live‑chat append** (all panels re‑aggregated) | **Yes** — existing v7 caches, cache‑disabled installs (`enablePersistentCache: false`, Cursor/Windsurf), archive‑only sessions and synchronous `get()` identity. **Taken**: no schema/format change, bodies retained without a loader and evicted only once persisted, parse‑version guard unchanged | P1 | 16 | H |
| HP‑3 ✅ | Status bar rebuilds over all summaries on every editor switch — **✅ FIXED** | **Tab/editor switching** on a large history — a laggy status bar while navigating code | **Yes** — the displayed count (and hidden‑at‑0) must not change or go stale. **Taken**: same value from the index + same‑file/same‑count guard | P1 | 15 | L |
| HP‑4 ✅ | Per‑provider full O(N) recompute on each index change — **✅ FIXED** (one incremental aggregate, shared by analytics + model usage) | **Opening Analytics / Model Usage right after a rescan or import** — one pass answers every surface, and a closed panel costs nothing | **Yes (semantics)** — totals, roll‑ups and token estimates users compare across releases must stay identical, and panels must still refresh on the same events. **Taken**: `aggregateSessionMetrics()` is the panel's own code, extracted and fed the same ordered summaries; `computeModelUsage()` unchanged over the same list | P1 | 12 | H |
| HP‑5 ✅ | Watcher re‑parses whole session file on append — **✅ FIXED** (tail-only parse from a verified anchor) | **Long live chats** (Copilot agent, Cline, Claude) — an append now costs O(new bytes), not O(transcript) | **Yes** — `parse_state` gains no column (no schema bump) and existing rows are untouched; a truncated/rewritten file falls back to a full parse. **Taken**: in‑process bounded anchor, head fingerprint + line-boundary proof, *incremental ≡ full* asserted against a real full parse | P1 | 12 | M |
| HP‑6 | Semantic indexer embeds every session on CPU (first run) | **First semantic search** on a big history — minutes of CPU, fan noise/battery drain | **Yes** — `semantic-embeddings.bin` (magic/version/dims) must keep loading, and settings stay pinned to the stored dimensions; a cap must not mark un‑embedded sessions as indexed | P2 | 9 | L |
| HP‑7 | `getSummariesBySource/Workspace` uncached O(N log N) | **Sessions tree grouped by source/workspace** and analytics refreshes on a large history | **Yes (semantics)** — derived summaries must match `toSummary()` field for field (`*Tokens`, `interrupted`, `archived`) | P2 | 6 | L |
| HP‑8 | Always‑on timers (analytics tick, 20 s pulse) | **Idle IDE, all day** — needless status‑bar redraw and wakeups with the view hidden | **None** — nothing persisted; only the (in)visible status text changes | P3 | 4 | L |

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

### HP‑4 — Full O(N) recompute per index change across providers  · P1 · 12 · ✅ FIXED
**Evidence:** `modelUsageViewProvider.ts:32` (rebuild on every typed change, debounced 500 ms),
`timelineViewProvider.ts:129-198` (`_rebuildCache` + `getAllSummaries`), `kbViewProvider.ts:179/226/
458/505`, `sessionTreeProvider.ts:683-697` (debounced 100 ms but still re‑sorts/filters the whole
set), `analyticsPanel.ts:70`. Each is O(N) or O(N log N); several run concurrently after a change.

**What's good:** each is **debounced** (100–500 ms) and `getAllSummaries()` is cached, so this is not
a per‑keystroke storm — but a single `batch` after a large import forces every provider to rebuild
its full aggregation.

**Recommendation:** compute shared aggregates (counts, per‑model/per‑day roll‑ups) **once** in an
`AnalyticsService`, updated incrementally by typed events; panels read the cached result.

**Status — ✅ FIXED (Dec 2026).** Implemented as recommended, for the count/token roll‑ups (the
part the finding names — “counts, per‑model/per‑day roll‑ups”):
- `src/analytics/analyticsService.ts` (`AnalyticsService`, memoized per index by
  `analyticsServiceFor()`) mirrors `getAllSummaries()` as **content‑free rows** — the message counts
  *and* the token estimates the index already pre‑computes, plus the two bucket keys — and keeps that
  mirror in step with the **typed** event stream: one row patched per `upsert`, one dropped per
  `remove`, and only a `batch`/`clear`/retention/sidecar reload falls back to re‑mirroring the
  index's own (retention‑filtered, custom‑titled, `updatedAt`‑ordered) list.
- The roll‑ups are derived **lazily, at most once per data version**: thirty changes between two
  reads cost one `aggregateSessionMetrics()` pass, a repeat read costs none, and a closed panel costs
  nothing at all. Model usage is memoized per (data version, date window), so a visibility toggle or
  a second reader is free.
- The aggregation was **extracted, not re‑implemented**: `computeAnalytics()` is now
  `buildSessionMetrics()` → `aggregateSessionMetrics()` → `computeTopTerms()`, and the service feeds
  the same `aggregateSessionMetrics()` from its rows — which is what makes “identical numbers” a
  property of the code rather than a promise in a comment. Model Usage still calls
  `computeModelUsage()` on the same ordered summary list.
- The one content‑derived figure, `topTerms`, streams bodies through `index.get()` (the HP‑2 LRU
  window) and is cached per data version too; every count around it needs no body at all, so a
  session the cache can no longer rebuild still contributes to the totals instead of silently
  disappearing (the old code dropped `get()`'s `undefined`).
- The Timeline and KB views remain **content** consumers — they render message text — so HP‑4
  removed their duplicated *count* aggregation, not the bodies they display; that is the same
  documented price HP‑2 carries for `getAllPrompts()`/`getAllCodeBlocks()`.
- Guards: `test/e2e/analyticsAggregate.e2e.test.ts` (22) — parity with the engines field for field,
  every incremental path (`upsert`, live append, `remove`, `batch`, retention, `clear`, tied
  `updatedAt`, an `upsert` the retention window withholds, a sidecar custom title) agreeing with the
  engine over the index as it is, one aggregation per burst of 30 changes, a live append patching the
  mirror with **zero** row rebuilds, a bulk change re-mirroring it exactly once, **zero** body
  hydrations for the counts, and all three real surfaces (the Analytics panel, the Analytics side-bar
  view and the Model Usage view) reading the one shared instance.
  `analyticsEngine`, `analyticsCache`, `modelUsageEngine`, `modelUsageViewProvider`,
  `webviewRefresh` and `integration/analytics` still pass unchanged.

### HP‑5 — Watcher re‑parses the whole file on append  · P1 · 12 · ✅ FIXED
**Evidence:** `src/watcher/fileWatcher.ts` registers ~12 source watchers (`:195-473`); change events
route to per‑source handlers → parse → `batchUpsert`. There **is** a `parse_state` mtime+size skip
(`:1995-2007`) and a warm‑start skip (`:147-152`) — good — but a *live* chat **appends** to a JSONL,
changing mtime/size, so the **entire file is re‑parsed on each debounced append**. Cost scales with
file size (line cap configured at up to 1 MB).

**Recommendation:** for append‑only JSONL sources, persist byte offset / line count in `parse_state`
and parse only the new tail (formats are append‑only operation logs — see `docs/intent.md`).

**Status — ✅ FIXED (Dec 2026).** Implemented as "parse only the new tail", with a verification
instead of a persisted offset — and therefore **no schema bump**:
- `src/parsers/jsonlRead.ts` gained the append‑only primitives next to the rules it already owned:
  `lineBoundaryBytes()` (the consumed prefix, measured in **bytes** so a transcript full of emoji does
  not drift the offset mid‑line), `jsonlTailStateFor()` (the anchor a whole‑file parse hands over: the
  offset plus an FNV‑1a hash of the first 4 KB) and `readJsonlAppendOnlyTail()` — which refuses to
  return a tail unless the **head fingerprint still matches**, the file is **not shorter** than the
  anchor and the byte **before** the offset is still `\n`. Those two checks are what make the
  append‑only assumption safe rather than assumed: a truncated file, an in‑place rewrite, a
  hand‑edited transcript and a `/compact` rewrite all fail one of them and fall back to the full read
  that existed before.
- `parseClaudeSession(filePath, maxLineChars, resume?)` accepts the previous parse of the same file
  and reads only what was appended, appending the new messages to the head's. It carries over
  everything that only the head can know (`id`, `title`, `workspacePath`, `model`, `createdAt`, the
  skipped‑line placeholders) and refreshes what the tail can change (`updatedAt`, a compaction
  summary's title, `isCompacted`, the skipped‑line notice recounted rather than duplicated). It
  reports `tailParsed` and the `anchor` for the next parse.
- `FileWatcher` keeps those anchors in `_jsonlAnchors` — **bounded to 8 live transcripts**, LRU, and
  dropped when the file is deleted or parses to nothing. `_parseClaudeTranscript()` is the single live
  entry point, so the batch path (`collectClaudeSessionsAsync`), the reconciliation pass and the live
  watcher all behave identically; an evicted or absent anchor simply means a full parse.
- The half‑written last line stays where it was: it is handed to the parser (which already tolerates
  it via `isUnfinishedTailLine`) but the anchor stays *before* it, so the completed line is read on the
  next change and a partial write can never swallow a turn.
- Guards: `test/unit/jsonlTailParse.test.ts` (16) covers the byte‑accurate boundaries, the anchor
  chain across three appends, the empty tail, the half‑written line and every refusal (truncated,
  rewritten, off‑boundary, missing file, no complete line, the head window growing past 4 KB).
  `test/e2e/incrementalJsonlParse.e2e.test.ts` (12) drives the **real** watcher and the **real**
  parser: six consecutive appends of a real transcript each compared **field for field with a
  from‑scratch parse** (`deepStrictEqual` of the whole `Session`), a no‑op re‑parse, code‑block
  `messageIndex` continuity, a late compaction summary, the half‑written line completing, all four
  fallbacks, the oversized‑line notice staying singular, the SQLite round‑trip, and 11 live
  transcripts over the anchor cap. `test/e2e/{claudeParser,fileWatcher,compactedSession}.test.ts`
  pass unchanged.
- Not covered, on purpose: the non‑append sources (Cline/Roo Code JSON snapshots, Cursor/Windsurf
  `state.vscdb`, legacy Copilot `chatSessions/*.jsonl`) and the Copilot **agent‑host**
  `events.jsonl`, whose parser carries state across lines (a `tool.execution_complete` mutates a block
  whose `tool.execution_start` is in the head) and whose read is capped at 50 MB / 50 000 events.
  See [§ Recommendations not applied](#fixes-applied-post-audit).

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

| ID | Finding | Where the user feels it | Backward compatibility | Sev | Score | Effort |
|----|---------|-------------------------|------------------------|-----|-------|--------|
| SEC‑1 | Webview CSP allows remote CDN script + `'unsafe-inline'` | **Opening Analytics / Model Usage / Knowledge Base** — the dashboard pulls and runs third‑party script; blank dashboard offline, compromised CDN code online | **Yes** — nonce CSP must work on `engines.vscode ^1.85` (`webview.cspSource`) and keep the panels functional **offline**; bundling Chart.js grows the `.vsix`. No user data or public id changes | P1 | 12 | M |
| SEC‑2 | `innerHTML` of session‑derived content + duplicated escaping → XSS | **Reading a chat from an untrusted source** (shared machine, synced folder, imported history) — crafted title/prompt/code rendered as HTML | **Yes** — exported artefacts (HTML/Markdown/Obsidian/Notion) must keep rendering as today; text vs attribute escaping must stay distinct | P1 | 12 | H |
| SEC‑3 | "Run in Terminal" executes untrusted captured command text | **▶ Run in Terminal** in the Commands view, on a command captured from a chat the user did not author | **Yes** — adding a confirmation turns a silent action into an **interactive** one for anyone driving `chatwizard.execCommands.runInTerminal` from a keybinding/macro; needs an opt‑out | P2 | 8 | L |
| SEC‑4 | External CLI launch via `cmd.exe /c` with prompt as arg | **Prompt‑analysis commands on Windows** — a session‑derived prompt is re‑parsed as a `cmd.exe` argument list | **Yes** — dropping `cmd.exe` changes PATH/`.cmd`‑shim resolution and how the prompt is passed (stdin/temp file); needs a documented fallback | P2 | 6 | L |
| SEC‑5 | Cloud‑sync egress module (encrypted) — currently unwired | **Nobody today**; if enabled as written, metadata + an encrypted DB copy leaves the machine every 5 min | **Yes, if wired** — must stay opt‑in despite the existing `chatwizard.cloudSync.*` keys, must not upload a pre‑existing DB without a dirty‑check, and must read older envelopes. Nothing is in the wild today | P3 | 4 | L |
| SEC‑6 | Notion export sends session data to cloud (user‑initiated) | **Export to Notion** — chat content is sent to a third party on user action (must stay explicit) | **Yes** — Notion API version + created database schema are an external contract; older exported databases must keep accepting updates | P3 | 4 | L |
| SEC‑7 | FTS delete uses string‑interpolated SQL | **Removing/rescanning a chat whose id carries quotes** — theoretical, but raw SQL next to prepared statements | **None user‑visible** — identical SQL semantics; must not drop/rebuild existing `messages_fts` rows | P3 | 4 | L |
| SEC‑8 | `JSON.parse` of untrusted files without prototype‑pollution guard | **Opening a hand‑edited/imported session or metadata file** with `__proto__` keys, where that input is deep‑merged | **Yes** — transcripts may legitimately carry `__proto__`/`constructor` as data, so the guard must be non‑destructive, never rejecting or rewriting a file | P3 | 4 | L |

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

| ID | Finding | Where the user feels it | Backward compatibility | Sev | Score | Effort |
|----|---------|-------------------------|------------------------|-----|-------|--------|
| MOD‑1 | `extension.ts` god module — 4,199 LOC, 72 commands, all wiring | **Maintainers, every release**: parallel features collide in one file; every new command/view edits the god module and its activation logic | **Yes** — the split must preserve every command id, view id, settings key and `activationEvents` entry (keybindings, tasks, `launch.json` and `mcp.json` all reference `chatwizard.*`); nothing persisted moves | **P0** | 20 | H |
| MOD‑2 ✅ | File‑history matching duplicated across 4 files (#110 lived in all 4) — **✅ FIXED** | **Maintainers fixing the next file‑history bug** — the same change had to land four times | **Yes** — the four surfaces must stay identical in results or they disagree in front of the user. **Taken**: one shared query + the cross‑surface agreement test | P1 | 16 | M |
| MOD‑3 | Several 1,000–2,900 LOC modules | **Maintainers adding a webview feature or a new source** — no seam to test; the change is a surgical edit in a huge file | **None externally** — internal decomposition; existing exports must keep resolving for `extension.ts` and the e2e suites | P1 | 12 | H |
| MOD‑4 | `_escapeHtml` duplicated in 6 files | **Maintainers answering an XSS report** — six helpers to audit, fix and keep in sync | **Yes** — one shared escaper must reproduce today's output for exports and panels, keeping the attribute vs text variants distinct | P2 | 9 | L |
| MOD‑7 | No DI; modules import `vscode` directly; dual caches | **Maintainers writing tests/refactors** — pure logic cannot be tested without the host, and the two cache layers can drift | **None externally** — but in‑memory vs SQLite convergence must survive the refactor (the HP‑2 body loader is now the single re‑hydration path) | P2 | 9 | H |
| MOD‑5 | `getSidecarMeta()` called 3× per tree item | **Scrolling/expanding the Sessions tree** with many chats — extra lookups per item per refresh | **None** — identical tree content; lookup caching only | P2 | 8 | L |
| MOD‑6 | Dormant `CloudSyncManager` (~728 LOC, 0 refs) | **Reviewers/maintainers today** — 728 lines of security‑sensitive code to reason about on every audit | **Yes** — `chatwizard.cloudSync.enabled`/`.type` are already contributed settings sitting in users' profiles: retire them as documented no‑ops; no cloud data exists to migrate | P2 | 6 | L |
| MOD‑8 | Mixed `console.log` (19) vs structured logger | **Filing/triaging a bug report** — those lines never reach the *Chat Wizard* channel the user is told to check | **Yes (support workflow)** — the same messages must stay visible at the default level after moving to the output channel | P3 | 4 | L |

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
   **◐ PARTIAL (Dec 2026)** — the status‑bar guard landed with HP‑3 (index + same‑count short‑circuit)
   and the shared aggregate landed with HP‑4 (`AnalyticsService`: one incremental, body‑free
   aggregation read by the Analytics tab, the Analytics view and Model Usage); the JSONL tail parse
   (HP‑5) remains open.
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

**Closed since the audit:** 5 — **HP‑1** (P0), **MOD‑2** (P1), **HP‑3** (P1), **HP‑2** (P1) and
**HP‑4** (P1). The remaining P0 is **MOD‑1** alone. *(Distribution above is the audit-time snapshot.)*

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
> conversations and re‑reads a body from the SQLite cache when a surface asks for it. **HP‑4** is
> closed as well: the dashboards no longer re‑derive their counts from a body‑hydrated copy of the
> history — one `AnalyticsService` keeps an incrementally patched, content‑free mirror of the
> summaries and computes the shared roll‑ups at most once per change, for every surface. See
> [§ Fixes applied](#fixes-applied-post-audit). Of the two P0s, only the `extension.ts` god module
> (**MOD‑1**) is still open; the remaining scalability work is the JSONL tail parse (**HP‑5**).

*End of report.*


