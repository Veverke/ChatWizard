# ChatWizard — Agent Observatory (MVP) — Work Plan

_Created: 11 Dec 2026 · **Revision 2: 12 Dec 2026**_
_Source: [cw-evolution-roadmap.md](./cw-evolution-roadmap.md) — "Starting Point: Unified Agent Progress", the MVP sketch ("I would start with: a panel/a dashboard showing all agents running") **and the `Addition` section on tracking completed agents**_
_Status: **PLANNED** — Phase 0 not started_

**What revision 2 changed.** The roadmap's `Addition` section requires the dashboard to cover **completed executions**, not just live agents. That is not a cosmetic addition: it introduces a durable execution history, three view modes (`Live` / `Completed` / `All`, Live by default), an explicit **outcome** dimension (completion ≠ success), and a domain split between an **agent** (actor) and an **execution** (one attempt at a goal). Phases were renumbered (0–8) accordingly.

---

## 0. How to use this document

This file is the **master doc for the MVP**. It holds:

1. the phase breakdown (Phases 0–8),
2. the **Phase Tracker** (§4) — the single source of truth for phase status,
3. the acceptance criteria (Definition of Done) that gate every phase.

**Rules of engagement**

- Work proceeds **phase by phase, in order**. The next phase does not start until the current one is marked ✅ in the Phase Tracker.
- **When a phase is completed, mark it ✅ in the Phase Tracker (§4) of this document** — update the `Status` cell, the `Completed on` date and the `Evidence` cell (test run + manual-verification result). Nothing else in this file substitutes for that update.
- When **all** phases are ✅, move this file to `docs/chat-wizard/done/` and flip the tracking line in the master roadmap (`planned/whats-next.md` → "Agent Observatory (MVP)") to point at the completed doc.
- If a phase is found incomplete after being marked ✅ (regression, missed manual step), reopen it in the Phase Tracker (`⛔ REOPENED — reason`) before continuing. Silent repair is forbidden: the tracker must reflect reality.
- Planned-but-not-built items go to §9 (Open Questions / Deferred). Scope does not creep into a phase that is being closed.

---

## 1. Mandatory engineering standards

> **When writing code, always consider first:**
> 1. **the use of software engineering best practices**
> 2. **use of S.O.L.I.D. principles**
> 3. **use of well established design patterns when applicable**
> 4. **modularity, testability, scalability, code complexity, security**
> 5. **simplicity over fanciness that adds no value**

These five are a **hard precondition for every code change in every phase**, not a stylistic nicety. Concretely, in this codebase that means:

| # | Standard | What it means here (non-exhaustive) |
|---|---|---|
| 1 | Best practices | TypeScript strict; no `any` leaking across module boundaries; pure functions where possible; no side effects in constructors; explicit error handling with graceful degradation (never throw into a command handler); no `console.log`; no mutation of another tool's session files; no network calls. |
| 2 | S.O.L.I.D. | **S**: one reason to change per module — the status classifier knows nothing about HTML, the renderer knows nothing about persistence. **O**: new agent sources (`AgentSource`) and new visual encodings are *added*, not patched into existing `switch` statements. **L**: every `AgentSource` implementation is interchangeable with identical contract guarantees. **I**: the UI depends on a narrow read-model (`AgentRegistry.getSnapshot()`), not transitively on the index, the log store, the history store and the token estimator. **D**: orchestration depends on interfaces (`AgentSource`, `IAgentExecutionHistoryStore`, `IAgentAcknowledgementStore`), never on concrete storage. |
| 3 | Design patterns | **Adapter** (`sessionAgentSource` adapts index+logs+history → executions), **Repository** (history store; acknowledgement store), **Read-model** (`AgentRegistry`), **Strategy** (progress and outcome estimation), **Builder** (`agentExecutionBuilder`), **Observer** (index events → coalesced refresh), **Facade** (panel message protocol), **State** (execution lifecycle: queued → running → terminal). No pattern without a second use case. |
| 4 | Modularity / testability / scalability / complexity / security | All derivation logic lives in `src/agents/**` **without `vscode` imports**, so it is unit-testable in plain Node; the `vscode`-touching layer is one thin adapter, one panel and one store factory. Scalability budgets are specified (§3.6, §10.4) and enforced by tests. Complexity: ≤ ~15 branches per function; no nested ternaries in renderers. Security: webview CSP without external hosts (no CDN), all interpolated text HTML-escaped, no `eval`, no absolute paths in the DOM, filters use substring matching only (never regex built from user input). |
| 5 | Simplicity over fanciness | No chart library, no animation framework, no state-management library, no virtualisation until §3.6 measurements prove it necessary. Inline SVG/CSS micro-visuals. **One card component** rendered with mode-specific emphasis beats two bespoke card implementations. If a simpler heuristic reaches the same decision quality, take the heuristic. |

**Dependency gate:** a phase that would need a new runtime dependency stops and records the justification in §9 first. The default answer is "no new dependency". Reuse `better-sqlite3` (already used by the SQLite cache) rather than adding a storage library.

---

## 2. Definition of Done (applies to EVERY phase)

A phase is **only** complete when **all** of the following hold. This is the acceptance-criteria contract; every phase repeats its own concretised version in its `Acceptance criteria` subsection.

### 2.1 — Tests

- [ ] **High-quality unit tests cover *all* written code.** Not coverage-by-numbers: every branch introduced in `src/agents/**` has a test asserting the *behaviour a user would notice*, and the awkward paths are exercised explicitly — empty data, one execution, 500 executions, missing timestamps, unknown model, corrupted summary, concurrent updates, clock skew (a timestamp in the future), an execution that never ended, an execution acknowledged twice.
- [ ] **High-quality E2E tests cover every workflow the phase adds**, driven through the same entry point the UI uses (registry snapshot / panel message protocol / command / store round-trip), asserting the end state the user sees. Simulating a *workflow* is required (index fixtures → watcher event → history write → snapshot → rendered markup); asserting "a function returned a number" is not an E2E test.
- [ ] **Regression guards:** every bug found while building the phase gets a test named after the bug's symptom (e.g. `test('completed execution survives a store reopen')`, `test('acknowledged failure leaves the Live view but stays in All')`). If the bug was in *existing* code, the guard goes into that module's existing suite, not the new one.
- [ ] `npm run lint` passes; `npm test` passes with **zero** new skips; `npm run test:coverage` clears the 90 % global floor in `scripts/check-coverage.mjs` **without** adding any new file to `EXCLUDED_FILES` (doing so is an explicit exception recorded in §9).
- [ ] `npm run test:integration` passes when the phase touches watcher / index / store paths.

### 2.2 — Manual verification

- [ ] **Every manual test step listed for the phase was actually executed in a real VS Code window and passed.** Not "should work", not "covered by the E2E test" — run it in the extension host, watch the screen, confirm the observable outcome.
- [ ] Each manual result is recorded in the Phase Tracker `Evidence` cell (what was run, what was seen, date).
- [ ] If the workstation cannot exercise a step (e.g. no Claude sidechains on disk), the step is either (a) driven by the phase's demo/fixture data source so it *is* exercisable, or (b) recorded as "not exercisable locally — reason — covered by E2E `<test name>`". A blank check-box is never acceptable.
- [ ] Phases that change the UI attach a screenshot / HTML dump of the final dashboard state **in every view mode they touch** to the `Evidence` cell.
- [ ] Phases that touch persistence attach evidence that history survives a **process restart** (close VS Code entirely, reopen, re-check), not merely a panel reopen.

### 2.3 — Change hygiene

- [ ] No dead code, no commented-out blocks, no `TODO` without a §9 entry.
- [ ] Public-surface changes (`package.json` commands, settings, view ids) are documented in the same phase — they are part of the deliverable.
- [ ] No behaviour change in existing features: full suite green **and** a manual spot-check of Sessions / Search / Commands views after the change.

---

## 3. MVP scope

### 3.1 The two sentences

> **Live:** a scrollable, filterable grid of agent executions that answers, in under one second and with almost no reading: *what is running, what is stuck, what is waiting on me, and what failed.*
>
> **Completed:** the same grid, one click away, answering *what finished, did it succeed, how long did it take, what did it cost, and what did it change* — and it keeps working after VS Code is closed and reopened.

### 3.2 In scope (the sketch + the Addition, made concrete)

| # | Requirement (roadmap source) | MVP interpretation |
|---|---|---|
| R1 | Panel / dashboard showing all agents running (sketch) | New editor-tab webview panel `AgentDashboardPanel`, opened by `chatwizard.showAgentDashboard`; auto-refreshing read-model snapshot. |
| R2 | Grid of N cells, scrollable (sketch) | CSS grid, `repeat(auto-fill, minmax(150px, 1fr))`, one scroll container, sticky header, density-aware cards. |
| R3 | Elapsed time since started (sketch) | Live: `now − startedAt` as a compact badge. Completed: total duration `endedAt − startedAt`. |
| R4 | Working / stuck / waiting for input / etc. (sketch) | Seven-state model: `queued`, `running`, `waiting-input`, `stuck`, `failed`, `completed`, `idle` — rules in §10.2, with basis + confidence exposed. |
| R5 | Agent's goal (sketch) | Derived goal, 2-line clamp (density-dependent), full text on hover + in the accessible name. |
| R6 | Percent of work done (sketch) | Progress **with its basis disclosed** (`native-planner` / `native-todo` / `phase-heuristic` / `unknown`), `~` prefix + hatch for estimates, frozen once the execution ends (§10.3). |
| R7 | Token consumption (sketch) | Token meter with <25K / 25–100K / >100K thresholds, plus estimated USD cost when the model is priced. |
| R8 | Visuals over text (sketch) | Status ring, progress arc, activity sparkline, token bar, outcome badge — inline SVG/CSS only. |
| R9 | Scrollable (sketch) | Sticky header/filter bar; single scroll container. |
| R10 | Filter by chat session title (sketch) | Searchable dropdown of session titles in the dataset, grouped by source. |
| R11 | Filter by date + time (sketch) | Presets (Last hour / 24 h / 7 days) + custom lower bound, applied to `startedAt`. |
| R12 | Filter by model (sketch) | Dropdown of distinct models present. |
| R13 | Filter by goal (sketch) | Case-insensitive substring match over goal + session title. |
| R14 | Filter by status / "only problematic" (roadmap review) | Status chips + one-click "Only problematic" (`waiting-input` + `stuck` + `failed` unacknowledged). |
| R15 | **Three view modes `[ Live ] [ Completed ] [ All ]`, Live by default** (Addition §2, §4) | Mode switch in the header; Live is the default on first open and after restart. |
| R16 | **Live = executions still requiring attention or participating in active work** (Addition §1) | Live contains `queued`, `running`, `waiting-input`, `stuck`, and `failed` **until acknowledged/dismissed** — *not* a naive "alive only" filter, and never `completed`. |
| R17 | **Completed view with outcome-focused cards** (Addition §2, §4) | Completed shows terminal executions within the time filter, newest first; the same card component emphasises outcome, total duration, end timestamp, total tokens, goal + result excerpt. |
| R18 | **Completion ≠ success** (Addition §3.A) | Explicit `outcome`: `succeeded` / `partial` / `failed` / `unknown`, with basis + confidence (§10.5). |
| R19 | **History must not depend on the dashboard being open** (Addition §4 "Persistence") | Durable execution history written at **ingest time** by the watcher/index pipeline, reconstructed from provider records; survives panel close, window reload and full VS Code restart. |
| R20 | **Model an agent separately from an execution** (Addition §5) | `AgentActor` (who/what) + `AgentExecution` (one attempt at a goal, with its own lifecycle, metrics and outcome) are distinct types; the grid renders executions, the actor is metadata. |
| R21 | **Acknowledge / dismiss a failed execution** (implied by R16) | Card action + persisted acknowledgement store; acknowledged failures leave Live, remain visible in Completed and All. |

**Everything in R15–R21 respects the same filters** (session, time, model, goal, status) — the Addition states this explicitly, so the mode is a *scope*, not a filter that replaces them.

### 3.3 Where the data comes from (the honest part)

ChatWizard does **not** spawn, drive or instrument agents. It reads what agent tools already wrote to disk. Therefore:

> **An execution is one attempt at a goal, reconstructed from local artifacts** — one chat session's agentic run, or one sub-agent/sidechain thread inside it, where the source exposes that identity.

Two structural consequences of the Addition:

1. **The agent is not the execution.** `AgentActor` (identity: source + role/name when the artifact carries one, model) has many `AgentExecution`s over time. The dashboard renders executions; the actor is shown as context. This is what makes history, comparisons and retries possible later (§8) without a model migration.
2. **History is built by the ingest pipeline, not by the panel.** Every parse that produces an execution feeds `agentExecutionHistoryStore`. Closing the panel (or VS Code) loses nothing; a session indexed once remains in history even if the source tool prunes it later. Where the source's file is the only record and ChatWizard never saw it, that execution simply does not exist — stated in the UI/docs, never faked.

---

**Observable vs inferred (the Addition's closing caveat).** Every field that is not directly recorded by the provider is marked:

| Field | Typical nature | How it is surfaced |
|---|---|---|
| goal, parent session, model, start/end timestamps | observable | plain |
| token counts | observable when the tool records usage, otherwise estimated from text | `est.` prefix when estimated |
| progress % | usually inferred | `~` prefix + hatched bar + `basis` in the tooltip |
| health / status | inferred from activity recency, **except** where an in-flight tool call or a terminal record exists | `statusBasis` + confidence in the tooltip (`recently active` vs `running`) |
| outcome | inferred unless the provider records a terminal result | `outcomeBasis` + confidence; `unknown` when there is no evidence |

### 3.4 Reuse (no re-invention)

| Need | Existing infrastructure to reuse |
|---|---|
| Session list + metadata + token estimates | `SessionIndex.getAllSummaries()` / `get(id)`; `SessionSummary` (`userTokens`, `assistantTokens`, `model`, `interrupted`, `hasParseErrors`) |
| Activity signals | `LogService.getEvents(LogEventFilter)`; `ToolCallEvent`, `CommandEvent`, `FileOperationEvent`, `DiffEvent`, `ErrorEvent`, `PlannerStepEvent` |
| Files touched / result summary | `MessageFileEditBlock` (per-file mutations) and the final assistant message — both already parsed |
| Durable storage | `better-sqlite3` via the existing `CacheManager` / `chatwizard-cache.db` (schema-versioned, shared-cache aware) — no new dependency |
| Small user-managed state (acknowledgements) | `SidecarMetadataStore` conventions (`chatwizard-metadata.json`); `persistedUiState` for UI state |
| "Which session is live right now" | `LiveSessionTracker` (`src/utils/liveSessionTracker.ts`) |
| Cost | `PRICE_TABLE` (`src/utils/modelPriceTable.ts`), `countTokens` (`src/utils/tokenizer.ts`) |
| Theming / CSS vars / helpers | `cwThemeCss()` / `cwInteractiveJs()` (`src/webview/cwTheme.ts`) |
| Panel lifecycle | `KbDashboardPanel` pattern (`getShellHtml()`, message protocol, single static `_panel`, reveal-or-create, dispose, `registerWebviewPanelSerializer`) |
| Opening a session from a card | existing `chatwizard.openSession` command |

### 3.5 Out of scope (explicitly)

- **No orchestration** — nothing spawns, pauses, retries, kills or configures an agent. (Retries are *observed*, never initiated.)
- **No cloud, no network, no LLM calls** — the dashboard is a pure projection of local data.
- **No process/OS introspection.**
- **No writes to source artifacts** — ChatWizard stays read-only over the tools' own files.
- **No execution analytics / comparisons yet** (Addition: "Execution analytics: Later, once enough reliable data exists") — no "which model is faster" charts, no A/B attempt comparison, no aggregate performance league tables in the MVP. The history store is built to make them possible (§8).
- **No execution-detail drill-down page** — completed cards open the parent session; a dedicated execution inspector is post-MVP (§8). The MVP must still *persist* every field that inspector will need (Addition §4), so no migration is required later.
- **No agent tree, activity feed, replay, collision detection, context-waste detection** (roadmap features #2–#10) — the read-model is shaped for them, none is built here.
- **No MCP tool / REST endpoint** for executions in the MVP.

### 3.6 Non-functional budgets (hard limits for the MVP)

| Budget | Limit | Why |
|---|---|---|
| Snapshot build — Live (200 executions, 5 000 log events) | ≤ 50 ms p95, ≤ 150 ms worst case | The dashboard must feel instant; the extension host must never stall (see `code-quality-dec-2026.md`) |
| Snapshot build — Completed (500 history rows) | ≤ 60 ms p95 | A SQLite range read + projection, no log scans |
| Log store queries per refresh | exactly **1** | `LogService.getEvents` is a scan; per-session queries would be N×cost |
| `SessionIndex.get()` calls per refresh | **0** | `get()` may hydrate/re-parse a session body; run off `getAllSummaries()` + log events + history |
| History writes per index change | ≤ 1 batch per coalesced refresh | The ingest hook must not write per event |
| Whole-panel work while hidden | 0 | Visibility-gated, same as `AnalyticsViewProvider` |
| Live tick cadence | 1 Hz recompute of elapsed/status only; ≤ 5 s full rebuild | Elapsed badges must tick; token/outcome recomputation must not |
| History growth | bounded by `chatwizard.agents.history.maxExecutions` (default 5 000) + optional age cap | A history store that grows without limit is a bug, not a feature |
| Rendered cards | ≤ 500 per view, with an explicit "showing 500 of N" notice | Usability + payload size |
| Panel HTML payload | ≤ 1 MB for 200 cards | `postMessage` serialisation cost |
| New dependencies | 0 | §1 rule 5 |

---

## 4. Phase Tracker — **master status**

> **Update this table when a phase completes.** `Status` values: `⬜ Not started` · `🟨 In progress` · `✅ Completed` · `⛔ REOPENED (reason)`. `Evidence` must name the commands run and the manual verification performed.

| Phase | Title | Effort | Status | Completed on | Evidence |
|---|---|---|---|---|---|
| 0 | Discovery & signal inventory (incl. execution boundaries + outcome evidence) | S | ⬜ Not started | — | — |
| 1 | Domain model (agent vs execution) + derivation engine (status, progress, outcome) | L | ⬜ Not started | — | — |
| 2 | Execution history store + acknowledgement store (durable, panel-independent) | M | ⬜ Not started | — | — |
| 3 | Live sources wiring + demo source (live **and** completed data) | M | ⬜ Not started | — | — |
| 4 | Dashboard panel: view modes + agent cards (one component, two emphases) | L | ⬜ Not started | — | — |
| 5 | Summary strip + visual encoding + legend (mode-aware) | S | ⬜ Not started | — | — |
| 6 | Filters across all modes + acknowledgement workflow + persistence | M | ⬜ Not started | — | — |
| 7 | Live refresh, performance budgets & hardening | M | ⬜ Not started | — | — |
| 8 | Documentation, release readiness, closing the MVP | S | ⬜ Not started | — | — |

**Dependency notes**

- Phase 1 defines the model both the stores (2) and the UI (4–6) consume. Nothing is built against a guessed shape.
- Phase 2 is independent of the UI by design: history must work with the dashboard never opened. Its acceptance includes a **process restart**, not a panel reopen.
- Phase 3 needs Phase 2 to serve the Completed mode; a live-only stub is not an acceptable Phase 3 deliverable.
- Phase 4 introduces the mode switch, but mode semantics (`Live` excludes completed but keeps unacknowledged failures) come from Phase 1's `mode` filter + Phase 2's acknowledgement data. If either is missing, Phase 4 cannot be marked ✅.
- Phase 5 and Phase 6 depend on Phase 4's message protocol; Phase 6 owns the acknowledge action because it is a filter/state workflow.
- Phase 7 measures Phases 3–6; Phase 8 closes everything.

---

## 5. Architecture & module map

### 5.1 Data flow (note the ingest-side history write — independent of the panel)

```
   ┌────────────────────────────── existing pipeline ──────────────────────────────┐
   │ file watcher → parsers → SessionIndex ──────────────► LogService (LogEvent[])  │
   │                               │                              │                │
   │                     typed change events                      │                │
   └───────────────────────────────┼──────────────────────────────┼────────────────┘
                                   │                              │
              ┌────────────────────▼──────────────────────────────▼──────────────┐
              │ src/agents/ (NEW — no `vscode` import except adapter + stores)   │
              │                                                                  │
              │  sources/agentSource.ts            ← interface (port)            │
              │  sources/sessionAgentSource.ts     ← adapter: live executions    │
              │  sources/demoAgentSource.ts        ← adapter: synthetic data     │
              │            │                                                     │
              │            ▼                                                     │
              │  agentExecutionBuilder.ts  → AgentExecution[]                    │
              │    ├─ agentStatusClassifier.ts    (queued/running/…/idle)        │
              │    ├─ agentProgressEstimator.ts   (Strategy)                     │
              │    ├─ agentOutcomeClassifier.ts   (succeeded/partial/…)          │
              │    └─ agentTokenMeter.ts          (tokens + cost)                │
              └────────────┬───────────────────────────────────┬─────────────────┘
                           │ terminal executions               │ every refresh
                           ▼                                   ▼
        ┌──────────────────────────────────┐   ┌──────────────────────────────────┐
        │ agentExecutionHistoryStore.ts    │   │ agentRegistry.ts                 │
        │ (SQLite, written at INGEST time) │──►│  read-model + coalesced snapshot │
        ├──────────────────────────────────┤   │  ├─ agentFilterEngine (mode)     │
        │ agentAcknowledgementStore.ts     │──►│  └─ agentSummaryModel (per mode) │
        │ (sidecar; acknowledged failures) │   └───────────────┬──────────────────┘
        └──────────────────────────────────┘                   │ AgentSnapshot
                                                               ▼
                                        ┌──────────────────────────────────────┐
                                        │ agentDashboardPanel.ts (WebviewPanel)│
                                        │  mode: Live | Completed | All        │
                                        │  agentCardRenderer.ts (one component)│
                                        └──────────────────────────────────────┘
```

**Rule:** everything above `agentDashboardPanel` is pure Node/TypeScript, unit-tested without a VS Code host. Only the panel imports `vscode`; the stores receive their path/DB handle by injection (`IAgentExecutionHistoryStore`, `IAgentAcknowledgementStore`), so both production and in-memory implementations satisfy the same contract in tests.

**Two write paths, deliberately:**
- *Live data* is derived on demand from the index + log store.
- *History* is written by the **ingest hook** (where sessions are parsed/indexed), so it exists whether or not any dashboard was ever opened. The panel only reads it.

---

### 5.2 New files

| File | Responsibility (single) | Imports `vscode`? |
|---|---|---|
| `src/agents/types.ts` | Domain types: `AgentActor`, `AgentExecution`, `AgentStatus`, `AgentOutcome`, `AgentProgress`, `AgentTokenUsage`, `AgentViewMode`, `AgentFilter`, `AgentFacets`, `AgentSnapshot`. Zero runtime code. | no |
| `src/agents/agentStatusClassifier.ts` | Pure: activity signals + clock + thresholds → `{ status, basis, confidence, lastActivityAt }` | no |
| `src/agents/agentProgressEstimator.ts` | Pure progress strategies → `{ percent, basis, completedSteps, totalSteps, confidence }` | no |
| `src/agents/agentOutcomeClassifier.ts` | Pure: terminal evidence → `{ outcome, basis, confidence }` (`succeeded`/`partial`/`failed`/`unknown`) | no |
| `src/agents/agentTokenMeter.ts` | Tokens → level + cost estimate via `PRICE_TABLE` | no |
| `src/agents/agentExecutionBuilder.ts` | Composes `AgentExecution` (+ its `AgentActor`) from summary + events (Builder) | no |
| `src/agents/agentFilterEngine.ts` | `applyFilter(executions, filter)` incl. **view mode** scope + `computeFacets()` + counts | no |
| `src/agents/agentSummaryModel.ts` | Snapshot → per-mode header aggregates (status counts, outcome counts, totals) | no |
| `src/agents/agentRegistry.ts` | Current snapshot + subscriptions + coalesced refresh + change events + `getSnapshot(mode)` | no |
| `src/agents/sources/agentSource.ts` | `AgentSource` interface + contract docs | no |
| `src/agents/sources/sessionAgentSource.ts` | Adapter: live executions (index + logs + live tracker) and completed ones (history store) | no (deps injected) |
| `src/agents/sources/demoAgentSource.ts` | Deterministic synthetic data: N live + M completed executions, all outcomes represented | no |
| `src/agents/agentExecutionHistoryStore.ts` | `IAgentExecutionHistoryStore` + SQLite implementation (`agent_executions` table) + pruning | **yes** (path/db plumbing only) |
| `src/agents/agentAcknowledgementStore.ts` | `IAgentAcknowledgementStore` + sidecar-backed implementation (acknowledge / clear / query) | **yes** |
| `src/agents/agentCardRenderer.ts` | One card component + mode-specific emphasis; pure HTML/SVG strings, escaped | no |
| `src/agents/agentDashboardPanel.ts` | WebviewPanel lifecycle, mode switch, message protocol, registry wiring, commands | **yes** |
| `src/agents/index.ts` | Barrel export (mirrors `src/logs/index.ts`) | no |

**Modified:** `src/extension.ts` (construct stores, sources, registry; register the **ingest hook** that feeds history; register panel/serializer/commands), `package.json` (1 command, 1 menu entry, 6–8 settings), `src/cache/cacheManager.ts` + `src/cache/schemaVersion.ts` (new table + schema bump — the one risky edit in this plan, guarded by migration tests), `docs/user-guide.md`, `README.md`, `CHANGELOG.md`.

**Explicitly not modified:** nothing in `src/parsers/**` is touched by the MVP. If Phase 0 finds a missing timestamp or terminal marker, that becomes its own small plan item (§9) — the history store must not depend on parser surgery to ship.

### 5.3 Key types (contract sketch — Phase 1 finalises the shape)

```typescript
export type AgentStatus = 'queued' | 'running' | 'waiting-input' | 'stuck' | 'failed' | 'completed' | 'idle';

/** How the status was derived — surfaced in the tooltip so the UI never over-claims. */
export type AgentStatusBasis = 'activity-recency' | 'in-flight-tool' | 'planner-step' | 'notice' | 'demo';

/** Completion is not success (Addition §3.A). */
export type AgentOutcomeKind = 'succeeded' | 'partial' | 'failed' | 'unknown';
export type AgentOutcomeBasis = 'terminal-record' | 'final-message' | 'tool-error' | 'heuristic' | 'none';

export interface AgentOutcome {
    kind: AgentOutcomeKind;
    basis: AgentOutcomeBasis;
    confidence: 'high' | 'low';
    /** One-line result/evidence, when the artifact carries one. */
    summary?: string;
}

export type AgentProgressBasis = 'native-planner' | 'native-todo' | 'phase-heuristic' | 'unknown';
export type AgentViewMode = 'live' | 'completed' | 'all';

/** The actor — stable across executions. */
export interface AgentActor {
    id: string;                 // `source:<source>` or `source:<source>#role:<name>` when known
    label: string;              // display label ("Copilot agent", "Claude Code", …)
    source: SessionSource;
    model?: string;             // most recent model seen for this actor
}

/** One attempt at a goal — what the grid renders and the history stores. */
export interface AgentExecution {
    executionId: string;        // stable: `<sessionId>` or `<sessionId>#sub:<n>`
    agentId: string;            // FK to AgentActor.id
    attempt: number;            // 1-based index of this execution for the actor+goal
    parentSessionId: string;
    source: SessionSource;
    goal: string;               // never empty (fallback '(untitled session)')
    model?: string;
    startedAt: string;          // ISO
    lastActivityAt?: string;    // ISO
    endedAt?: string;           // ISO — present only when terminal
    status: AgentStatus;
    statusBasis: AgentStatusBasis;
    statusConfidence: 'high' | 'low';
    progress: { percent: number | null; basis: AgentProgressBasis; completedSteps?: number; totalSteps?: number };
    tokens: { input: number; output: number; total: number; level: 'green' | 'amber' | 'red'; estimated: boolean };
    estimatedCostUsd?: number;
    outcome: AgentOutcome;      // `unknown` while live
    filesTouched?: string[];    // repo-relative, from MessageFileEditBlock
    acknowledged?: boolean;     // set by the acknowledgement store, never by the classifier
    isDemo: boolean;
    activity: number[];         // bucketed counts for the sparkline
}
```

---

### 5.4 Settings (contributed in Phase 2/3, consumed by the phase that needs them)

| Setting | Default | Phase | Meaning |
|---|---|---|---|
| `chatwizard.agents.enabled` | `true` | 3 | Master switch; when `false` the command reports "disabled" and neither live derivation nor history writes run |
| `chatwizard.agents.activityWindowMinutes` | `120` | 3 | How far back a session counts as a live execution |
| `chatwizard.agents.stuckAfterMinutes` | `10` | 3 | No new activity for longer than this while work is in flight → `stuck` |
| `chatwizard.agents.history.maxExecutions` | `5000` | 2 | Hard cap on stored executions; oldest terminal rows pruned first |
| `chatwizard.agents.history.retentionDays` | `0` (disabled) | 2 | Optional age cap for terminal executions |
| `chatwizard.agents.completedLimit` | `200` | 4 | How many completed executions the Completed view loads per refresh |
| `chatwizard.agents.maxCards` | `500` | 4 | Render cap (§3.6) |
| `chatwizard.agents.demo.enabled` | `false` | 3 | Adds `DemoAgentSource` (live **and** completed synthetic executions, every card labelled `DEMO`) |
| `chatwizard.agents.demo.liveCount` | `27` | 3 | Synthetic live executions (density testing) |
| `chatwizard.agents.demo.completedCount` | `12` | 3 | Synthetic completed executions (history testing) |

UI state (not settings): `agents.mode` (default `live`), `agents.filter`, `agents.density` — persisted through `persistedUiState`.

---

## 6. Phases

Every phase is a self-contained unit of work ending with the **same gate**: §2 (DoD) applied to that phase's own acceptance criteria. No phase is marked ✅ in §4 before its manual steps have actually been executed.

---

### Phase 0 — Discovery & signal inventory (no production code)

_Effort: S · Depends on: nothing · Produces: knowledge, not code_

**Goal.** Establish *exactly* which signals exist for each of the 13 supported sources — for **live** status *and* for **execution boundaries and outcomes** — so both the live grid and the history are built on facts rather than optimism. This prevents the classic failure mode of an observability feature: a confident-looking dashboard that is wrong.

**Deliverables**

- [ ] **Appendix A (§10.1) filled in**, per source, for all eleven columns: (a) message timestamps, (b) tool blocks with `startedAt`/`completedAt`/`status`, (c) planner steps, (d) notices (`confirmation`/`limit`/`error`), (e) sub-agent identity, (f) precomputed tokens, **(g) execution boundary** (can start *and* end be determined?), **(h) actor identity** (does the artifact name the agent/role?), **(i) files touched** (`MessageFileEditBlock`), **(j) result summary / terminal message**, **(k) artifact persistence** (does the provider keep the record after completion?). Each `yes` backed by a parser file + line reference or an observed artifact.
- [ ] **`LogService` population verified empirically**: open the Commands view; note which sources produce `ToolCallEvent` / `PlannerStepEvent`. Decides where progress can ever be `native-planner`.
- [ ] **Execution definition per source, written down**: is a session one execution, or can one session contain several (e.g. several sequential tasks)? Where a sub-agent identity exists, is it an execution or a phase of one? This paragraph is the input to Phase 1's builder — vagueness here becomes a rewrite later.
- [ ] **Outcome evidence per source, written down**: what terminal signal exists (final assistant message, `task_progress` completion, tool error, exit code, limit notice)? Where nothing exists, the source is listed as `outcome: unknown`.
- [ ] **Degradation matrix recorded**: per source, reachable status bases, progress bases and outcome bases. Sources with no activity signal are listed as `activity-recency only`.
- [ ] **A real multi-execution session staged**: run several agent jobs (Copilot agent mode, a Claude Code subagent, a Cline task), let them finish, and record ids/titles for later manual verification — this dataset must include at least **one succeeded, one failed and one ambiguous** completion.
- [ ] **§9 updated** with anything the inventory could not answer (especially: whether any provider prunes completed records before ChatWizard indexes them).

**Implementation notes**

- Read-only investigation: `src/parsers/*.ts`, `src/logs/projectSessionToEvents.ts`, `src/logs/logService.ts`, `src/watcher/fileWatcher.ts`, `src/index/sessionIndex.ts`, `src/cache/cacheManager.ts`. No source edits. If a parser drops a needed timestamp or terminal marker, record it in §9 — it becomes its own task, never smuggled into Phase 1.
- Answer explicitly: *"can the dashboard ever say `running` — and `succeeded` — with confidence, or only `recently active` / `probably finished`?"* The answer fixes the card wording (Phase 4) and the honesty markers (Phase 5).
- Keep the inventory honest about volume: how many completed executions currently exist on this machine? If the answer is "few", the demo source is not a nicety — it is the only way to exercise the Completed view (recorded as a Phase 3 requirement).

**Tests.** None (no code). Verification = the evidence written into Appendix A and the tracker.

**Manual test steps (all must be executed)**

1. Build from `main`, open the Commands view in a real VS Code window; confirm which sources appear in *LLM Tool Calls* and *Unified Timeline*. Record.
2. Hand-inspect 3 real session files per major source (`copilot`, `claude`, `cline`) and confirm the Appendix A fields actually appear — including a **finished** one, where the terminal record must be located.
3. Stage the multi-execution dataset (including one succeeded / one failed / one ambiguous). Confirm all appear in the Sessions view; note ids, titles and the terminal evidence found for each.
4. Check the on-disk reality behind R19: pick one completed session, note its source file path, and confirm it still exists (i.e. history is reconstructible *now*). Note in Appendix A which providers delete their records aggressively.

**Acceptance criteria (gate to Phase 1)**

- [ ] Appendix A complete across all eleven columns; every cell backed by a file+line reference or an observed artifact.
- [ ] Execution definition + outcome evidence written per source.
- [ ] Degradation matrix complete; the honest wording for status/progress/outcome decided and recorded.
- [ ] Multi-execution dataset staged and referenced from §4 evidence.
- [ ] §9 updated with unresolved facts.
- [ ] Phase 0 marked ✅ in §4 with evidence.

---

### Phase 1 — Domain model (agent vs execution) + derivation engine

_Effort: L · Depends on: Phase 0_

**Goal.** Build the whole derivation pipeline as pure TypeScript with no VS Code dependency: given summaries + log events + a clock + thresholds, produce correct `AgentExecution[]` (with their `AgentActor`), classify **status**, **progress**, **outcome** and **tokens**, and scope them by **view mode**. If this phase is right, the UI and store phases are mechanical.

**Deliverables**

- [ ] `src/agents/types.ts` — final domain model (superset of §5.3), including `AgentViewMode`.
- [ ] `src/agents/agentStatusClassifier.ts` — §10.2 exactly; adds `queued`; returns status + basis + confidence; never throws.
- [ ] `src/agents/agentOutcomeClassifier.ts` — §10.5 exactly; `succeeded`/`partial`/`failed`/`unknown` + basis; returns `unknown` rather than guessing; never throws.
- [ ] `src/agents/agentProgressEstimator.ts` — §10.3 strategies in priority order; freezes at end; monotonic (never decreases while live).
- [ ] `src/agents/agentTokenMeter.ts` — totals → level + `estimatedCostUsd` (undefined when unpriced); `estimated` flag when derived from text rather than recorded usage.
- [ ] `src/agents/agentExecutionBuilder.ts` — one `AgentExecution` per execution (session or sub-agent per Phase 0's definitions), stable ids, `attempt` numbering per (actor, goal), goal fallback chain, `filesTouched` from `MessageFileEditBlock`, `endedAt` only when terminal, `acknowledged` left to the store.
- [ ] `src/agents/agentFilterEngine.ts` — mode scope (`live` excludes `completed` and acknowledged failures; `completed` = terminal only; `all` = everything) **plus** the five filter dimensions, `computeFacets()` from the unfiltered set.
- [ ] `src/agents/agentSummaryModel.ts` — per-mode aggregates: status counts (Live/All), outcome counts (Completed/All), `problemCount`, `acknowledgedCount`, overall progress with `knownCount`, totals.
- [ ] `src/agents/index.ts` barrel.

**Implementation notes**

- **Determinism:** every function receives `now` as a parameter; no `Date.now()` inside the engine → reproducible tests.
- **Purity:** no `fs`, no `vscode`, no module-level mutable state.
- **Actor ≠ execution:** the builder derives the actor id from the source (+ role when the artifact names one) and never from the goal — otherwise every new goal invents a new "agent" and the history becomes meaningless.
- **Clock-skew guard:** clamp negative durations to `0`, mark `low` confidence; never render `-3m`.
- **No `switch (SessionSource)` in the engine** — source quirks belong in the adapter or the Phase 0 inventory.
- **Mode is not a filter substitute:** `applyFilter` takes `{ mode, session, time, model, goal, status }` and applies both; the test matrix must prove a status filter works identically in all three modes.

---

**Unit tests (`test/unit/agents.*.test.ts`, mocha TDD + `assert`)**

- Status: one test per §10.2 rule; `queued` (spawned, no activity yet); `failed` superseded by later success; notice `confirmation` → `waiting-input`; `interrupted` summary → `waiting-input`; exact-threshold boundaries; missing/future timestamps; `now === lastActivityAt`.
- Outcome: terminal record + clean finish → `succeeded`; terminal record + tool error → `failed`; finished with an unfinished planner step → `partial`; no terminal evidence → `unknown`; an *open* execution must always be `unknown` (never `succeeded`); conflict between signals resolves deterministically (documented precedence).
- Progress: planner complete → 100 `native-planner`; partial → ratio; todo parse → `native-todo`; edit+verify only → `phase-heuristic` < 100; nothing → `unknown`; malformed planner payload → `unknown` (no throw); **frozen after `endedAt`**; **monotonic** while live (a re-parse producing a lower estimate keeps the previous value).
- Tokens: thresholds at 25 000 / 100 000; unknown model → no cost; zero tokens → `green`; `estimated` flag true when text-derived.
- Builder: goal fallback chain; sub-agent executions only with identity; `attempt` numbering (same actor+goal appears twice → 1 then 2); unique/stable ids; `endedAt` only when terminal; `filesTouched` de-duplicated and repo-relative; zero sessions → `[]`.
- Filter: mode scope × each dimension (3 × 5 matrix, at minimum the documented cases); acknowledged failures excluded from `live`, present in `all` and `completed`; facets from the unfiltered set; inclusive time bounds.
- Summary: counts add up per mode; `problemCount` = waiting+stuck+unacknowledged failed; outcome counts only in Completed/All; empty snapshot → zeros, `overallProgress: null`, no `NaN`.

**E2E tests (`test/e2e/agentObservatory.e2e.test.ts`)**

- [ ] **"Execution mid-flight"** — 1 summary + realistic events (thinking → tool call with `startedAt`, no `completedAt`) → `running` / `in-flight-tool`, progress `phase-heuristic`, `outcome.kind === 'unknown'`, tokens + cost present.
- [ ] **"The user walked away"** — same data, `now` +30 min → `stuck`, high confidence, elapsed correct.
- [ ] **"Two finished executions, one of each kind"** — a succeeded and a failed fixture → Completed scope returns both, outcomes differ, durations computed from real timestamps.
- [ ] **"Same goal attempted twice"** — two executions sharing actor+goal → `attempt` 1 and 2, both present in Completed, in end-time order.
- [ ] **"27 live + 12 completed"** — the roadmap's Live example plus a completed set → Live count 27 (failed unacknowledged included, completed excluded), Completed count 12, All count 39.
- [ ] **Perf guard** — 200 executions / 5 000 events under the §3.6 budget (generous CI ceiling; measured p95 logged).
- [ ] **Regression guards** — "an open execution is never reported as `succeeded`"; "an in-flight tool older than the stuck threshold is `running`, not `completed`"; "acknowledged failure is absent from Live but present in All".

**Manual test steps**

1. `npm run test:coverage`; confirm new modules ≥90 % and **absent** from `EXCLUDED_FILES`.
2. Print the 39-execution fixture snapshot with a throwaway `npx tsx` script (deleted before close) and walk every field of 4 executions (one running, one stuck, one succeeded, one failed) against the fixture definition.

**Acceptance criteria (gate to Phase 2)**

- [ ] All engine modules per §10.2/§10.3/§10.5; `grep -r "from 'vscode'" src/agents` returns nothing in this phase.
- [ ] Unit + E2E tests above green.
- [ ] Perf guard green under §3.6; coverage gate green with no new exclusions.
- [ ] Phase 1 marked ✅ in §4 with evidence.

---

### Phase 2 — Execution history store + acknowledgement store (durable, panel-independent)

_Effort: M · Depends on: Phase 1_

**Goal.** Make the Completed view possible *and* trustworthy: every terminal execution is persisted at ingest time, survives restarts, is bounded in size, and can be marked acknowledged. This phase contains **no UI** — its acceptance is proven with tests plus a restart, which is exactly what R19 demands.

**Deliverables**

- [ ] `src/agents/agentExecutionHistoryStore.ts`:
      `interface IAgentExecutionHistoryStore { upsert(rows: AgentExecution[]): number; list(query: HistoryQuery): AgentExecution[]; get(id: string): AgentExecution | undefined; count(): number; prune(): number; dispose(): void; }`
      SQLite implementation on the existing cache database (`sqlite` is already a dependency; the cache manager already owns the file handle — extend it, do not open a second connection to the same file).
      Table `agent_executions` with: `execution_id` (PK), `agent_id`, `attempt`, `parent_session_id`, `source`, `goal`, `model`, `started_at`, `last_activity_at`, `ended_at`, `status`, `status_basis`, `progress_percent`, `progress_basis`, `outcome_kind`, `outcome_basis`, `outcome_summary`, `tokens_input`, `tokens_output`, `tokens_estimated`, `cost_usd`, `files_touched` (JSON), `acknowledged` (0/1, joined at read time or mirrored), `is_demo` (always 0 here), `updated_at`.
      Indexes: `(ended_at DESC)`, `(parent_session_id)`, `(status)`. Every column the Addition's persistence list names is present, so a future execution inspector needs no migration.
- [ ] **Schema migration**: bump `src/cache/schemaVersion.ts`, add the table with `CREATE TABLE IF NOT EXISTS` + indexes in the migration path; existing cache data must survive untouched (there is already a versioned migration mechanism to follow — reuse it, do not reinvent it).
- [ ] `InMemoryAgentExecutionHistoryStore` in the same file (or a test-visible sibling) implementing the identical interface for unit/E2E tests.
- [ ] **Ingest hook** (`extension.ts` + a small `agentHistoryIngest.ts` subscriber): on coalesced index change, build executions for changed sessions and `upsert()` the **terminal ones only**. Live executions are never persisted (no write amplification, no stale "running" rows after a crash). Demo executions are never persisted.
- [ ] **Pruning**: enforce `history.maxExecutions` and `history.retentionDays` on startup and after batches that exceed the cap; delete oldest by `ended_at`. `prune()` returns the number removed (asserted in tests).
- [ ] `src/agents/agentAcknowledgementStore.ts`:
      `interface IAgentAcknowledgementStore { acknowledge(id: string): void; unacknowledge(id: string): void; isAcknowledged(id: string): boolean; acknowledgedIds(): string[]; pruneTo(validIds: Set<string>): number; dispose(): void; }`
      Backed by a small JSON file in `globalStorageUri` (`agent-acknowledgements.json`, `{ version, acknowledgedAt: Record<executionId, ISO> }`), written with the same atomic-write pattern the sidecar store uses. Bounded (default 5 000 ids, oldest dropped).
- [ ] Wiring: construct both stores in `extension.ts`, inject into the registry/source; both are disposed with the extension.

**Implementation notes**

- **The ingest hook must not block indexing.** Writes are batched per coalesced refresh and wrapped in a single transaction; a failure is logged once and never propagated into the watcher path.
- **Idempotency matters:** re-parsing a session must update the existing row (goal rename, refined outcome), not insert a duplicate. `execution_id` is the natural key; `attempt` disambiguates siblings.
- **Terminal-only persistence is a deliberate decision:** a row that says `running` forever after a crash would be a lie in the Completed view. Live state is cheap to recompute; history is not.
- **Acknowledgement pruning** runs when a referenced execution no longer exists in history, so the file cannot grow unbounded from deleted rows.
- If the SQLite cache is disabled/unavailable on a user's machine, history degrades to **empty** with a single explanatory log line (no crash, no fake data) — record this decision in §9 with the rationale.

---

**Unit tests (`test/unit/agents.historyStore.test.ts`, `agents.acknowledgementStore.test.ts`)**

- History: upsert inserts a terminal row; second upsert of the same id updates (row count stays 1); non-terminal executions are rejected/ignored (contract: store only terminal); `list` returns newest-first inside the time bound; limit respected; `get()` round-trips every persisted field including `filesTouched` and `outcome.summary`; `count()` accurate.
- Pruning: beyond `maxExecutions` the oldest `ended_at` rows go first; `retentionDays` removes only rows older than the cutoff; pruning never removes acknowledged-but-recent rows silently without a test asserting the documented precedence.
- Persistence across instances: write with instance A → dispose → open instance B on the same file → rows present (**this is the R19 unit-level proof**).
- Migration: opening an existing cache DB at the previous schema version creates the table and indexes and leaves existing rows/tables intact.
- Failure isolation: a store that throws on `upsert` logs once and the ingest hook completes (asserted via a stub store).
- Acknowledgement: acknowledge/unacknowledge round-trip; ids survive a new instance; `pruneTo()` drops stale ids and returns the count; corrupt file → empty state + no throw.

**E2E tests (`test/e2e/agentHistory.e2e.test.ts`)**

- [ ] **Workflow: "history exists without the dashboard"** — index fixture sessions through the real pipeline with **no panel ever created** → history store contains exactly the terminal executions; completed query returns them with outcomes.
- [ ] **Workflow: "restart"** — close the store/extension host, reopen against the same storage, query Completed → identical rows (the automated analogue of closing VS Code).
- [ ] **Workflow: "acknowledge a failure"** — acknowledge a failed execution → Live scope loses it, Completed/All keep it; restart → still acknowledged.
- [ ] **Workflow: "provider pruned the file"** — index a session, delete its source file, re-run the pipeline → the history row survives and is still listed (this is the whole point of R19).
- [ ] **Regression guards:** "demo executions are never written to history"; "an execution that never terminated is never persisted"; "re-indexing the same sessions twice does not duplicate rows".

**Manual test steps (F5, real window — persistence is the point here)**

1. Produce/collect at least 5 terminal executions (real or staged). Confirm they land in the store (throwaway dump script, deleted before close).
2. **Close VS Code entirely.** Reopen it. Run the dump script again: the same 5 executions are present, with identical ids, end times, tokens and outcomes.
3. Delete one source session file from disk, reload the window, dump again: the execution is still listed from history (and the app does not crash or report a parse error for it).
4. Acknowledge a failed execution (temporary debug command is acceptable here; the user-facing action arrives in Phase 6), restart VS Code, confirm the acknowledgement survived.
5. Inflate the dataset past `history.maxExecutions` (lower the setting to e.g. 5 temporarily), reload, dump: row count is capped and the oldest are gone.
6. Corrupt `agent-acknowledgements.json` by hand (invalid JSON), reload: no crash, acknowledgements read as empty, one explanatory log line.

**Acceptance criteria (gate to Phase 3)**

- [ ] Stores implemented behind interfaces with SQLite + in-memory implementations; ingest hook wired; pruning enforced.
- [ ] Schema migration in place and proven by a migration test on an old-version DB.
- [ ] All unit/E2E tests above green, including the four regression guards.
- [ ] Manual steps 1–6 executed — **step 2 (full VS Code restart) is mandatory evidence**, not optional.
- [ ] §9 records the "SQLite unavailable → empty history" decision.
- [ ] Phase 2 marked ✅ in §4 with evidence.

---

### Phase 3 — Live sources wiring + demo source (live **and** completed data)

_Effort: M · Depends on: Phase 2_

**Goal.** Turn the engine and the stores into one coherent data source the UI can read: live executions derived from the index, completed executions read from history, correctly merged and de-duplicated, plus a deterministic demo source that produces both kinds so every later phase is testable on any machine.

**Deliverables**

- [ ] `src/agents/sources/agentSource.ts` — `AgentSource` interface + written contract: one log query per collect, no `SessionIndex.get()`, never throws, never writes.
- [ ] `src/agents/sources/sessionAgentSource.ts`:
      - **live:** summaries inside `activityWindowMinutes` + **one** `getEvents({ from, limit: 5000 })` + `LiveSessionTracker.getActive()` → `agentExecutionBuilder`;
      - **completed:** `historyStore.list({ from, to, limit: completedLimit })` (no log scan, no session hydration);
      - **merge:** de-duplicate by `executionId`, live data wins for rows that are still non-terminal; a row whose session finished but was not yet persisted appears in both scopes as one card;
      - everything injected (`getSummaries`, `getEvents`, `getActiveLiveSessions`, `history`, `acknowledgements`, `getConfig`, `now`).
- [ ] `src/agents/sources/demoAgentSource.ts` — seeded PRNG: `liveCount` live executions spanning every status and token level **plus** `completedCount` terminal executions spanning every outcome (`succeeded`/`partial`/`failed`/`unknown`) with plausible durations, end times, files touched and result summaries. `isDemo: true` on all of them; **never written to history**.
- [ ] `src/agents/agentRegistry.ts` — holds `{ live, completed, facets, summaryByMode }`; subscribes to sources; coalesces refresh (single in-flight collect, one follow-up, generation counter); exposes `getSnapshot()`, `onDidChange()`, `refresh(reason)`, `dispose()`; **never collects until a consumer exists**.
- [ ] `src/extension.ts` wiring: construct history + acknowledgement stores, `SessionAgentSource` (always) and `DemoAgentSource` (when enabled), the registry; refresh on index change; dispose everything.
- [ ] `package.json`: settings from §5.4 (`enabled`, `activityWindowMinutes`, `stuckAfterMinutes`, `history.maxExecutions`, `history.retentionDays`, `demo.enabled`, `demo.liveCount`, `demo.completedCount`).
- [ ] `src/agents/index.ts` exports sources + registry.

**Implementation notes**

- **Two shapes, one snapshot.** The registry publishes live and completed sets separately; the *mode* is applied by the filter engine (Phase 1) at read time, so switching modes never re-queries SQLite or the log store.
- **Merge correctness is the subtle part:** a just-finished execution exists as a live observation and (a moment later) as a history row. Deduplicate by `executionId` and prefer the **history** row when both are terminal (it carries the persisted outcome/summary), otherwise the live one.
- **Demo never pollutes history** — asserted in tests (Phase 2 guard) and enforced by construction (no store reference in the demo source).
- **Failure isolation:** a throwing source or a broken store is logged once, excluded from the snapshot; one failure must never blank the dashboard.

---

**Unit tests (`test/unit/agents.registry.test.ts`, `agents.sessionSource.test.ts`, `agents.demoSource.test.ts`)**

- Registry: single in-flight collect; one follow-up scheduled; stale results discarded (generation counter); `onDidChange` once per published snapshot; `dispose()` stops timers and rejects late results; a throwing source → "excluded + one log line"; **no collect before the first consumer**.
- Session source: exactly 1 `getEvents` per collect carrying `from` + `limit`; sessions outside the window excluded; live sessions included; no-event sessions degrade to `activity-recency`; the completed query hits the history store with `from`/`to`/`limit` and **never** the log store; merge de-duplicates (live + history for the same id → one execution, history wins when both terminal).
- Demo source: deterministic per seed; counts respected; every status **and** outcome reachable; `isDemo` always true; advancing time transitions `running` → `stuck`; no store reference (demo cannot persist).

**E2E tests (`test/e2e/agentObservatory.e2e.test.ts` — extended)**

- [ ] **"Real sessions in, both scopes out"** — index fixture sessions (some terminal, some live) through the real pipeline → the expected live and completed sets; `upsert` a changed session → after coalescing, exactly one update.
- [ ] **"Just-finished execution appears once"** — a session transitions to terminal during a refresh → it moves from live to completed as a single card (no duplicate).
- [ ] **Regression guards:** "registry does not collect while nobody is listening"; "demo and real sources together never leak `isDemo` into real executions"; "a completed execution is never counted as live".

**Manual test steps (`npm run build`, then F5)**

1. Enable the demo source (`liveCount: 27`, `completedCount: 12`); run the throwaway dump script (deleted before close): 27 live + 12 completed, every status and every outcome represented, statuses advancing after 2 minutes.
2. Disable the demo source; with real data (Phase 0 dataset): live shows the genuinely active sessions, completed shows terminal ones from history — including a session whose source file was deleted in Phase 2 step 3.
3. `chatwizard.agents.enabled: false` → no collect, no history write, no error.
4. With the dashboard closed, watch extension-host CPU for 2 minutes: flat. Then with a consumer attached, confirm coalescing (≤ 2 s apart under a burst of file events).

**Acceptance criteria (gate to Phase 4)**

- [ ] Source + registry implemented, injected, disposable; `grep -r "from 'vscode'" src/agents` still returns nothing.
- [ ] Settings contributed and read at the single wiring site.
- [ ] Merge/de-duplication proven by tests; both scopes populated from real data.
- [ ] Manual steps 1–4 executed and recorded.
- [ ] Phase 3 marked ✅ in §4 with evidence.

---

### Phase 4 — Dashboard panel: view modes + agent cards

_Effort: L · Depends on: Phase 3_

**Goal.** The visible product: a panel that opens from the command palette, defaults to **Live**, switches to **Completed** and **All** without re-querying, renders one card component with mode-appropriate emphasis, degrades as cells shrink, and opens the parent session when a card is activated.

**Deliverables**

- [ ] `src/agents/agentCardRenderer.ts` — `renderCard(execution, density, mode)` + `renderGrid(...)`, one shared `escapeHtml()` (reuse the existing helper from `src/webview/` if present).
      **Live emphasis:** status ring, current progress arc, elapsed badge, activity sparkline, token meter, goal.
      **Completed emphasis** (Addition §2 table): **outcome badge**, total duration, **end timestamp**, total tokens, goal + one-line result excerpt, files-touched count.
      Both: `DEMO` badge when `isDemo`, `~`/hatch for heuristic progress, `title` tooltip carrying goal + status/outcome basis + model + parent session.
- [ ] **Mode switch** in the header: three-way segmented control `[ Live ] [ Completed ] [ All ]`, **Live default**, persisted in `persistedUiState` (`agents.mode`) and restored on reopen/restart. Switching modes is a pure re-render of the already-published snapshot (no store query, no log query).
- [ ] **Density tiers** from one `data-density` attribute on the grid, computed with a single `ResizeObserver`:
      `xl ≥220px` · `l 180–219` · `m 140–179` · `s <140`. Live: status/progress/elapsed always survive. Completed: outcome/duration always survive; result excerpt and files chip drop first.
- [ ] `src/agents/agentDashboardPanel.ts` — `KbDashboardPanel` pattern: single static `_panel`, shell HTML set once, `ready` → `snapshot`, dispose handling, `registerWebviewPanelSerializer('chatwizardAgentDashboard', …)`.
- [ ] Message protocol (Facade): `ready` → `snapshot`; `setMode { mode }`; `openAgent { sessionId }` → `chatwizard.openSession`; `setDensity`; `refresh`. (Acknowledgement arrives in Phase 6 — the message slot is reserved, not stubbed.)
- [ ] CSP: `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:` — **no external hosts, no CDN** (deliberate deviation from `analyticsPanel.ts`/`kbDashboardPanel.ts`, justified in §9).
- [ ] States, per mode: loading; empty ("No live executions in the last 2 hours — widen the time filter" / "No completed executions in this range — try Last 7 days"); zero-match (filters); error (source failure) with retry.
- [ ] Keyboard/a11y: cards focusable (`role="button"`, `tabindex="0"`); `aria-label` carries mode-appropriate facts (Live: goal — status — progress — elapsed — tokens; Completed: goal — outcome — duration — end time — tokens); `Enter`/`Space` activate; visible focus ring; no motion; the mode switch is a real tabs/radiogroup control reachable with arrow keys.
- [ ] `package.json`: command `chatwizard.showAgentDashboard` + menu entry. `src/extension.ts`: register command + serializer behind the visibility gate.

**Implementation notes**

- **One card component, two emphases** — no duplicated card markup. Mode-specific fields are a small, data-driven list; the renderer stays one function with one test suite.
- **No nested template literals**; small builder functions + array joins keep complexity measurable.
- **No per-card observers or timers.** One observer, one tick.
- **Sticky header + single scroll container**, so the mode switch and filters never scroll away.
- Light/dark themes only via `cwThemeCss()` variables.

---

**Unit tests (`test/unit/agentCardRenderer.test.ts`, `agents.dashboardPanel.test.ts`)**

- Renderer, Live: markup per status (icon/class/aria correct); `progress: null` → `…`, no arc fill; `phase-heuristic` → hatched + `~`; token levels → correct class; goal escaping (`<script>` in a title renders inert); `isDemo` → `DEMO` badge; density tiers hide exactly the documented elements.
- Renderer, Completed: outcome badge per kind; duration formatting (`7m`, `1h 04m`, `2d`); end timestamp present; result excerpt rendered and clamped, absent when `outcome.summary` is missing (no empty pill); files count chip; `unknown` outcome renders as an explicit "unknown" state — never green, never hidden.
- Renderer, mode differences: the same execution rendered in `live` vs `completed` differs **only** in the documented emphasis (assert the field set, so drift is caught).
- Panel (pure parts): `setMode` mapping (valid values accepted, invalid ignored); `openAgent` → command + args; malformed payload ignored without throwing; mode persistence round-trip.
- A11y contract: every card has `role`, `tabindex`, and an `aria-label` containing the mode's required facts; the mode control exposes `aria-checked`/`aria-selected` correctly.

**E2E tests (`test/e2e/agentDashboard.e2e.test.ts`)**

- [ ] **Workflow: open the dashboard** — execute `chatwizard.showAgentDashboard` against a fixture snapshot → panel exists, receives a `snapshot`, and posts `mode: 'live'` by default.
- [ ] **Workflow: switch modes** — Live → Completed → All; card counts equal the scopes' sizes (27 / 12 / 39 for the canonical fixture); **no additional store or log query occurs** (stub call counts unchanged).
- [ ] **Workflow: 1 / 27 / 250** — card count equals the observation count, capped at `maxCards` with the "showing N of M" notice.
- [ ] **Workflow: activate a card** — `openAgent` produces the same `chatwizard.openSession` invocation the tree view performs.
- [ ] **Regression guards:** "default mode is Live even when completed history exists"; "panel refresh does nothing while hidden"; "dispose leaves no timers/listeners"; "CSP names no external host".

**Manual test steps (F5, real window)**

1. Run `Chat Wizard: Show Agent Dashboard` → opens on **Live** with the demo source (27 live cards), each showing status ring, progress, elapsed, tokens, goal; header pinned; grid scrolls.
2. Switch to **Completed** → 12 cards with outcome badges, durations and end timestamps; switch to **All** → 39 cards with both kinds visually distinguishable at a glance.
3. Close and reopen the panel → the last selected mode is restored. **Restart VS Code** → mode restored *and* Completed still populated (history, not memory).
4. Resize from full width to ~200 px in each mode: cards re-flow, density tiers change, nothing overflows; in Completed the outcome badge and duration survive the smallest tier.
5. Hover 3 cards in each mode: tooltip carries goal, status/outcome basis, model, parent session. Click: the correct session opens.
6. Tab through: focus visits the mode switch first, then every card in visual order, with a visible ring; arrow keys change mode; `Enter`/`Space` open a session.
7. Both themes: all colours follow the theme. Empty Completed range (filter to Last hour with no completions) → the specific empty message appears.
8. Force a source failure → error state with retry; retry restores the grid.

**Acceptance criteria (gate to Phase 5)**

- [ ] Panel + single card component + mode switch implemented; `vscode` imported only by the panel, the two stores and the wiring.
- [ ] Live is the default on first open, after reopen and after restart; Completed works from history alone.
- [ ] All unit/E2E tests above green, including the four regression guards.
- [ ] Manual steps 1–8 executed; screenshots of all three modes attached to the tracker evidence.
- [ ] Phase 4 marked ✅ in §4 with evidence.

---

### Phase 5 — Summary strip, visual encoding & legend (mode-aware)

_Effort: S · Depends on: Phase 4_

**Goal.** Answer "how bad is it?" (Live) and "how did it go?" (Completed) before reading a single card — with one canonical encoding shared by strip, cards and legend, and with `unknown` outcomes never silently counted as successes.

**Deliverables**

- [ ] `src/agents/agentSummaryModel.ts` (extended): per mode —
      **Live:** `{ total, byStatus, problemCount, acknowledgedCount, overallProgress: { percent, knownCount } | null, tokens, estimatedCostUsd? }`;
      **Completed:** `{ total, byOutcome: { succeeded, partial, failed, unknown }, successRate: { percent, knownCount } | null, totalDurationMs, tokens, estimatedCostUsd? }`;
      **All:** both blocks, plus the union counts. Pure, `null`-safe.
- [ ] `src/agents/agentStatusEncoding.ts` — the single source of truth for **status** (7 values, incl. `queued`) → `{ label, icon, colourVar, shape }`:
      `queued` ◇ slate · `running` ● green · `waiting-input` ◆ amber · `stuck` ▲ slate-dark · `failed` ✕ red · `completed` ✓ blue · `idle` ○ neutral.
- [ ] `src/agents/agentOutcomeEncoding.ts` — **outcome** (4 values) → `{ label, icon, colourVar, shape }`:
      `succeeded` ✓ green · `partial` ◐ amber · `failed` ✕ red · `unknown` ? neutral-with-dashed-ring.
      Shape **and** colour so the encoding survives colour blindness, greyscale and high-contrast themes. `DEMO` is a text badge, never a colour.
- [ ] Header strip, mode-aware:
      **Live:** count chips (`27 need attention · 18 running · 4 waiting · 2 stuck · 1 failed`), stacked status bar, progress ring with `~` when any contributor is heuristic, `· 3 acknowledged` when applicable, total tokens, `est. $0.42`.
      **Completed:** chips (`12 completed · 9 succeeded · 2 failed · 1 partial`), outcome composition bar, **success rate** (`9 of 12 with known outcome` — `unknown` excluded from the numerator *and* the denominator, and shown as its own bucket), completion volume (`Last 24 hours`), total tokens, estimated total cost.
      **All:** both blocks.
- [ ] Collapsible **legend**, mode-aware: statuses with one-line explanations in Live/All ("Waiting input — the agent asked a question or hit a limit"), outcomes with one-line explanations in Completed/All ("Partial — finished, but a planned step or verification never completed").
- [ ] Honesty markers: `demo data` whenever `demoCount > 0`; `~` on heuristic progress; `est.` on estimated tokens and cost; `unknown` outcome always visible as a bucket when non-zero.

**Implementation notes**

- The strip is **derived by the engine**, never recomputed by the webview; the panel posts `{ summary, filteredSummary }` so counts stay truthful under filters ("7 of 27").
- **Success rate maths is a trap:** `unknown` outcomes must not be counted as failures (that would make the product look worse than reality) nor as successes (that would be a lie). They are excluded from the rate and reported as a separate count. This gets an explicit unit test.
- Progress ring is a Live concept; Completed replaces it with success rate — do not show a meaningless "average progress" over finished executions.
- No animation, no gradients; one CSS grid for the strip.

---

**Unit tests (`test/unit/agents.summaryModel.test.ts`, `agents.encoding.test.ts`)**

- Live summary: per-status counts; `problemCount` = waiting + stuck + unacknowledged failed; `acknowledgedCount` separate; `overallProgress` ignores `null` and exposes `knownCount`; empty → zeros + `null`.
- Completed summary: per-outcome counts; `successRate` = succeeded ÷ (succeeded + partial + failed) **excluding unknown**, with `knownCount`; all-unknown set → `successRate: null` (never `0 %`); total duration sums only finished rows; cost only for priced models.
- All summary: union counts equal live + completed; no double counting of an execution present in both scopes.
- Encoding: exactly one entry per status (7) and per outcome (4); unique icons/shapes; every entry has icon **and** shape; demo flag never alters encoding; `unknown` has a distinct dashed treatment.
- Strip renderer: chips reflect counts per mode; `~` iff a heuristic contributor exists; `0` counts render dimmed but present; success-rate label matches the computed `knownCount`.

**E2E tests (`test/e2e/agentDashboard.e2e.test.ts` — extended)**

- [ ] **Workflow: the roadmap's Live example** — 27 executions with an 18/4/2/1/2 distribution → header reads exactly `27 need attention · 18 running · 4 waiting · 2 stuck · 1 failed · 2 completed` (the two completed sit in the Completed scope and are counted, not displayed as cards in Live).
- [ ] **Workflow: the Addition's Completed example** — 12 completed with 9 succeeded / 2 failed / 1 partial → header reads `12 completed · 9 succeeded · 2 failed · 1 partial` and `9 of 12 with known outcome`.
- [ ] **Regression guards:** "success rate is `null`, not `0 %`, when all outcomes are unknown"; "an unknown outcome is never counted as a failure in the success rate"; "mixed demo + real snapshot shows the real summary *and* the `demo data` marker".

**Manual test steps**

1. With 27 live + 12 completed demo executions, verify each mode's six/seven numbers against a hand count of the visible cards — they must match exactly.
2. Verify the success-rate label and maths in Completed (change one fixture/demo execution to `unknown` and confirm both the bucket and the denominator).
3. Confirm `~` appears on overall progress when at least one visible Live card has a hatched bar; confirm `est.` appears on cost.
4. Greyscale/high-contrast check: statuses and outcomes remain distinguishable by shape alone (`running` ● vs `stuck` ▲ vs `failed` ✕ vs `unknown` ?).
5. Open/close the legend in each mode and confirm it explains the symbols actually used in that mode (no status legend in Completed-only, no outcome legend in Live).

**Acceptance criteria (gate to Phase 6)**

- [ ] Summary + both encodings implemented as the only mappings the UI uses; per-mode strip verified.
- [ ] Success-rate semantics (unknown excluded) implemented and tested.
- [ ] Unit/E2E tests green, including all three regression guards.
- [ ] Manual steps 1–5 executed and recorded (screenshot per mode).
- [ ] Phase 5 marked ✅ in §4 with evidence.

---

### Phase 6 — Filters across all modes + acknowledgement workflow + persistence

_Effort: M · Depends on: Phase 5_

**Goal.** Make a large grid inspectable and make a failed execution storable as "handled": the roadmap's four filters plus status **apply in Live, Completed and All simultaneously**, and a failed execution can be acknowledged so it leaves Live but never leaves history.

**Deliverables**

- [ ] Filter bar UI (sticky, wraps): **Session** (searchable, grouped by source), **Model**, **Goal** (substring), **Time** (Last hour / 24 h / 7 days / custom lower bound on `startedAt`), **Status** (multi-select chips), **"Only problematic"** toggle, **Clear all** (visible only when a filter is active).
- [ ] **Filters apply in every mode** (Addition §4): one `AgentFilter` object, `{ ...filters, mode }`; the mode switch never resets filters and filters never reset the mode.
- [ ] **"Only problematic" per mode:** Live → `waiting-input` + `stuck` + unacknowledged `failed`; Completed → `failed` + `partial` outcomes; All → the union. Documented in the UI tooltip so the same button is not confusing.
- [ ] **Facets per mode** from that mode's *unfiltered* set (a filter that hides all models must still list every model present in that mode). Switching mode re-computes facets; an active filter that no longer matches anything yields the zero-match state naming the filter — never a silent reset.
- [ ] **Acknowledgement workflow** (R21): failed cards (Live/All) expose an **Acknowledge** action; acknowledged cards show an `acknowledged` chip and offer **Unacknowledge**. Both go through `agentAcknowledgementStore` (Phase 2) and trigger a snapshot refresh. Header `acknowledgedCount` updates.
- [ ] Persistence: `agents.filter` **and** `agents.mode` in `persistedUiState` (per workspace). A stored session filter whose session vanished is kept and reported (`session filter: <title> (no longer in the dataset)`).
- [ ] Effective-filter indicator `n of m` in the strip, plus a dismissible summary of active filters (`3 filters: stuck • last hour • claude-sonnet`).
- [ ] Empty/zero-match states explain *why* and offer **Clear all** / **Widen to 24 h**.

**Implementation notes**

- Filtering happens **in the engine, on the snapshot** — the webview only emits filter/mode objects. One code path for every mode.
- Time filtering is inclusive on `startedAt` in all modes (Completed keeps `endedAt` for ordering, `startedAt` for the bound — documented, because "spawned at/after" is what the roadmap asked for).
- Acknowledgement must be idempotent and must not require the execution to be loaded: the store is keyed by `executionId`.
- No debounce longer than 150 ms on the goal input; the engine is O(n) over a materialised array.

---

**Unit tests (`test/unit/agents.filterEngine.test.ts`, `agents.filterUi.test.ts`)**

- Mode × dimension matrix: each of the five filter dimensions tested in each of the three modes; combinations; empty results; facets per mode from the unfiltered set; `only problematic` per-mode mapping; case-insensitive goal match; whitespace-only goal = no filter; unknown session id → empty (not "all").
- Acknowledgement: acknowledge → excluded from Live, present in Completed/All with the chip; unacknowledge restores; acknowledging twice is a no-op (idempotent, store call count asserted); acknowledged count in the summary matches the store.
- Persistence: `{ mode, filter }` round-trip; corrupt/legacy payload → defaults; unknown status/outcome values in a stored filter → dropped.
- Panel mapping: `setFilter`/`setMode`/`acknowledgeExecution` messages → engine/store calls → posted payload; malformed payload ignored.

**E2E tests (`test/e2e/agentFilters.e2e.test.ts`)**

- [ ] **Workflow: "show me only what needs attention"** — 27 live + 12 completed → Live + "Only problematic" shows exactly waiting/stuck/unacknowledged-failed (e.g. 7) and the strip reads `7 of 27`.
- [ ] **Workflow: "how did the failures go?"** — Completed + "Only problematic" → failed + partial outcomes only.
- [ ] **Workflow: filters survive a mode switch** — apply model + goal in Live, switch to Completed → the same filters are active, the count reflects the Completed scope, and switching back restores the Live count without re-querying.
- [ ] **Workflow: acknowledge from the grid** — acknowledge a failed card → it leaves Live, `acknowledgedCount` increments, it is still in Completed/All with the chip; restart the extension host → persists.
- [ ] **Workflow: reopen everything** — mode + filters restored from `globalState`; grid and strip identical.
- [ ] **Regression guards:** "a stored session filter whose session disappeared shows the zero-match state, not the full grid"; "facets never shrink because of an active filter"; "switching modes never clears the filters".

**Manual test steps (F5, real window; demo at 27 live + 250 live for volume)**

1. Apply each filter dimension in Live, then in Completed, then in All: the grid and the `n of m` count change correctly and the strip's numbers always sum to `n`.
2. Combine model + status + goal; switch modes with filters active; confirm nothing is silently dropped and the counts are right in each scope.
3. **Only problematic** in Live → the attention set; in Completed → failed/partial. Confirm the tooltip explains the difference.
4. Acknowledge a failed execution from its card; confirm it disappears from Live, appears with an `acknowledged` chip in All/Completed, and the header count updates. Unacknowledge → back in Live. **Restart VS Code** → state persists.
5. Type in the goal box with 250 cards: updates while typing without visible lag; if it lags, record it as a Phase 7 blocker.
6. Click the status chips in the header strip: the matching filter chip activates and the grid narrows.
7. Remove a filtered session from the dataset; reopen → zero-match state explains the stale filter and offers Clear all.
8. Zero-match combination: the state names the active filters; **Widen to 24 h** recovers a non-empty grid when time is the culprit.

**Acceptance criteria (gate to Phase 7)**

- [ ] All five filter dimensions work identically in all three modes; mode never resets filters and vice versa.
- [ ] Acknowledgement workflow complete and persistent (survives restart).
- [ ] Unit/E2E tests green, including all three regression guards.
- [ ] Manual steps 1–8 executed and recorded.
- [ ] Phase 6 marked ✅ in §4 with evidence.

---

### Phase 7 — Live refresh, performance budgets & hardening

_Effort: M · Depends on: Phases 4–6_

**Goal.** Safe to leave the dashboard open all day next to busy agents *and* a growing history: bounded CPU, bounded memory, no flicker, no listener leaks, and proof that the §3.6 budgets hold — including the history read path.

**Deliverables**

- [ ] **Refresh model:** data rebuilds only on a new snapshot generation (dirty flag), never on a timer; a single **1 Hz ticker** while visible recomputes only elapsed/status for live executions (no log query, no history query, no token recount); the ticker starts on visibility/resolve and stops on hide/dispose.
- [ ] **Render signature** guard (as in `sessionWebviewPanel.renderSignature`): skip posting an unchanged payload.
- [ ] **Card-level DOM patching**: only cards whose visible fields changed are replaced; unchanged nodes keep identity (no scroll jumps, no focus loss while typing or ticking). Mode switching re-renders the container; the documented behaviour is "scroll returns to top on mode change, scroll is preserved within a mode".
- [ ] **History query path**: Completed is served from the cached snapshot; switching modes never triggers a store query (asserted). Store query cost is measured against the §3.6 Completed budget.
- [ ] **Virtualisation decision, recorded**: measure DOM update cost at 500 cards; add simple windowing only if a full grid update exceeds 16 ms — otherwise record "not needed at 500" with the measurement in §9.
- [ ] **Hardening pass**: escape audit of every interpolation site (goal, result excerpt, model, tooltip, session title); CSP regression test; no absolute paths in the DOM (session ids only); no `innerHTML` from unescaped data; no `eval`/`new Function`.
- [ ] **Perf tests** in the existing harness style (`test/e2e/perfHotPaths.e2e.test.ts`, `npm run test:perf`): live snapshot build, completed snapshot build, grid render, payload size.
- [ ] **Leak guards**: listeners/observers/timers/store handles return to baseline after dispose (a lingering 1 Hz timer or an open DB handle is the `code-quality-dec-2026.md` defect class).

**Implementation notes**

- The tick must be cheap by construction: recompute `elapsed` from `startedAt` and re-run the pure status classifier over in-memory executions (sub-millisecond at 500). It must not touch `LogService`, the history store, or SQLite.
- History rows are read once per refresh — not per mode switch, not per tick.
- Memory stability over hours: fixed-size activity buckets, no per-tick retained allocations.

**Unit tests (`test/unit/agents.refresh.test.ts`)**

- Signature guard: identical snapshots → no post; one changed execution → exactly one post.
- Ticker: elapsed recomputed for live executions; **zero** log-store and zero history-store calls during a tick (stub call counts asserted); ticking stops when hidden.
- Card patching: unchanged cards keep node identity; changed cards are replaced in place.
- Hardening: goal/result/model/tooltip escaping; a title containing `<img onerror>` is inert; a title containing `"` cannot break an attribute.

**E2E/perf tests (`test/e2e/agentsPerf.e2e.test.ts`)**

- [ ] **Budget: live snapshot** — 200 executions / 5 000 events ≤ §3.6 p95 (measured value logged).
- [ ] **Budget: completed snapshot** — 500 history rows ≤ §3.6 p95.
- [ ] **Budget: render + payload** — 500 cards under the §3.6 limits; payload ≤ 1 MB at 200 cards.
- [ ] **Workflow: live burst** — 100 index change events in 2 s → at most 2 rebuilds and a correct final snapshot; history rows written at most once per execution.
- [ ] **Regression guards:** "hidden panel performs zero work" (0 collects, 0 posts, 0 ticks over 10 simulated seconds); "dispose leaves no timers, observers, listeners or open store handles"; "ticking never queries the log or history store".

**Manual test steps (F5, real window)**

1. With 250 demo live executions + 250 completed, leave the dashboard open for 10 minutes: elapsed ticks, statuses change, memory (Extension Host in the process explorer) stays flat, CPU near idle between ticks.
2. Hide the panel for 2 minutes: CPU idles. Show it: the grid is current immediately.
3. Run a real agent alongside: its card updates without scroll jumps or lost focus; type in the goal filter while an update arrives and confirm the caret stays in the input.
4. Switch Live ↔ Completed ↔ All repeatedly for 30 seconds: no visible jank, no growing memory, no repeated SQLite reads (temporary debug counter, removed before close).
5. Resize rapidly and scroll through 250 cards for 30 seconds: no jank, scroll position preserved across ticks.
6. Dispose the panel; confirm no repeated `snapshot` posts in the output channel and no lingering timer.
7. `npm run test:perf` on this machine: record measured p95 values in the tracker evidence.

**Acceptance criteria (gate to Phase 8)**

- [ ] §3.6 budgets verified by tests; measured numbers recorded.
- [ ] Leak guards green (timers/observers/listeners/handles at baseline after dispose).
- [ ] Hardening audit done and recorded (escape sites enumerated; CSP test green).
- [ ] Manual steps 1–7 executed and recorded.
- [ ] Phase 7 marked ✅ in §4 with evidence.

---

### Phase 8 — Documentation, release readiness & closing the MVP

_Effort: S · Depends on: Phase 7_

**Goal.** Ship it: the feature is documented where users look, the architecture doc tells the truth about the two write paths, the full gate passes on a clean tree, and the plan is closed properly (tracker fully ✅, doc moved to `done/`, master roadmap updated).

**Deliverables**

- [ ] `docs/user-guide.md` — new section "Agent Dashboard" with a TOC entry: the three view modes and why Live is the default; what Live includes (and that a failed execution stays until acknowledged); what Completed shows; the **outcome** meanings (`succeeded` / `partial` / `failed` / `unknown`) and that completion ≠ success; how progress is estimated (`~`); the filters; the settings (activity window, stuck threshold, history cap/retention, completed limit, demo); and the honest limitations — *ChatWizard observes persisted activity, cannot see a process that never wrote to disk, and can only show executions it has indexed at least once*.
- [ ] `README.md` — feature bullet + command mention. No unverifiable claims.
- [ ] `CHANGELOG.md` — entry in the existing style, naming the three modes and the execution history.
- [ ] `docs/architecture.md` — new component section for `src/agents/**` (§2.2), the new types incl. actor-vs-execution (§3), the **two write paths** in the data-flow section (§4), the storage additions (`agent_executions` table, `agent-acknowledgements.json`, settings) (§5) and the testing additions (§9). Mirror into `work-plans/docs/chat-wizard/architecture.md` if that copy is still maintained.
- [ ] `package.json` — final review of command/setting descriptions (they are user-facing UI text).
- [ ] **Full gate, clean tree:** `npm run lint`, `npm test`, `npm run test:integration`, `npm run test:coverage` (90 % floor, no new exclusions), `npm run test:perf`. Attach the summary to the tracker evidence.
- [ ] **Packaged smoke test:** `npm run package:vsix:win32-x64`, install the VSIX into a normal VS Code window, walk the MVP script below on the **installed** build.
- [ ] **Close the plan:** tracker all ✅ → move this file to `docs/chat-wizard/done/` → update `planned/whats-next.md` ("Agent Observatory (MVP)") to SHIPPED and point it at the completed doc.

**Manual test steps — the full MVP acceptance script (in the installed VSIX)**

1. Install the VSIX; run `Chat Wizard: Show Agent Dashboard`. It opens in **Live**; with real sessions present, the grid shows one card per live execution with goal, status, elapsed, progress and tokens.
2. Enable the demo source (27 live + 12 completed): Live shows 27, the strip matches the grid, every card carries `DEMO`.
3. Switch to **Completed**: 12 cards with outcome badges, durations, end timestamps, tokens and result excerpts; the strip shows outcome counts and a success rate that excludes `unknown`.
4. Switch to **All**: 39 cards; the two kinds are distinguishable at a glance; filters stay active across all three switches.
5. Walk every status (Live) and every outcome (Completed) at least once; confirm the encoding matches the legend and the tooltip names the basis (`recently active`, `~ heuristic`, `inferred`).
6. Apply each filter (session, time, model, goal, status) and one combined filter in each mode; confirm `n of m` is correct throughout and Clear all restores the full grid.
7. Acknowledge a failed execution in Live; confirm it leaves Live, shows `acknowledged` in All, and stays in Completed with its failed outcome.
8. **Close VS Code completely and reopen it.** Reopen the dashboard: the mode and filters are restored, Completed is still populated with the same executions, and the acknowledgement survived.
9. Delete one completed session's source file from disk; reload; confirm its execution is still listed in Completed from history (R19 proof in the shipped build).
10. Resize from maximised to a narrow sidebar in each mode; confirm density degradation and that nothing overflows.
11. Click five cards across modes: each opens the correct session.
12. Leave Live open for 5 minutes with a real agent running: updates arrive, elapsed ticks, and a genuinely silent agent becomes `stuck` while a writing one stays `running`.
13. Disable `chatwizard.agents.enabled`, reopen the command: a clear "disabled" message, no crash. Re-enable → normal operation.

**Acceptance criteria (this closes the MVP)**

- [ ] Documentation updated in every surface listed; the limitations are stated, not softened.
- [ ] Full gate green on a clean tree, evidence attached.
- [ ] Installed-VSIX script (steps 1–13) executed end to end, evidence attached — **step 8 (full VS Code restart with history intact) is mandatory**.
- [ ] Phase Tracker fully ✅; file moved to `done/`; `whats-next.md` updated.
- [ ] Phase 8 marked ✅ in §4 with evidence **before** the file is moved.

---

## 7. Test map (what lives where)

Test conventions in this repo: mocha **TDD** (`suite` / `test`), `assert` from `assert`, relative imports to `../../src/...`.

| Layer | File | Runs via |
|---|---|---|
| Engine (status, progress, **outcome**, tokens, builder, filter + mode, summary, encodings) | `test/unit/agents.*.test.ts` | `npm test` (label `unit`) |
| Stores (history, acknowledgements) + restart/migration/pruning | `test/unit/agents.historyStore.test.ts`, `agents.acknowledgementStore.test.ts` | `npm test` |
| Registry + sources (injected deps, merge/dedup, coalescing, leak guards) | `test/unit/agents.registry.test.ts`, `agents.sessionSource.test.ts`, `agents.demoSource.test.ts` | `npm test` |
| Renderer + pure panel logic (both emphases, modes) | `test/unit/agentCardRenderer.test.ts`, `agents.dashboardPanel.test.ts`, `agents.filterUi.test.ts`, `agents.refresh.test.ts` | `npm test` |
| Workflows end to end (index → history → snapshot → markup) | `test/e2e/agentObservatory.e2e.test.ts`, `agentHistory.e2e.test.ts`, `agentDashboard.e2e.test.ts`, `agentFilters.e2e.test.ts` | `npm test` (label `e2e`) |
| Performance budgets (live + completed paths) | `test/e2e/agentsPerf.e2e.test.ts` | `npm run test:perf` |
| Integration (watcher → index → ingest hook → store) | `test/e2e/integration/agents*` when the watcher path is touched | `npm run test:integration` |
| Fixtures | `test/fixtures/agents/` — executions covering all 7 statuses, all 4 outcomes, all 3 token levels, clock skew, never-ended execution, acknowledged failure, 27+12 canonical set, 200/500 generated sets | shared by unit + e2e |

**Real-world scenario rule (repeating §2.1 intentionally):** each E2E file must contain at least one scenario written as a *user story* — "an agent that has been silent for 20 minutes while its last tool call is still open", "a user who filtered to stuck agents and then switched to Completed", "a session whose title contains HTML", "a finished execution whose source file was deleted" — not merely a matrix of field permutations. Field matrices belong in unit tests.

---

## 8. Post-MVP extension points (designed now, built later)

The MVP is shaped so the remaining roadmap features — and the Addition's "later" items — attach without rework:

| Next feature | How it attaches |
|---|---|
| **Execution analytics / comparisons** (Addition §3.B, §3.D — explicitly "later") | `agent_executions` already stores model, duration, tokens, outcome per execution → aggregate queries; no schema change, no new write path |
| **Execution inspector / replay** (Addition §3.C; roadmap #10) | History rows already carry goal, parent session, model, timings, tokens, files, result summary; an inspector page + event replay read `LogService` for the parent session |
| **Retries** | `attempt` + `agentId` already model "same goal, second attempt"; a retry view is a grouping, not a schema change |
| #2 Activity feed | `lastActivityAt` + bucket series already exist → feed is a new panel section |
| #3 Agent dependency tree | Sub-agent executions already carry `parentSessionId`; a tree renderer over the same snapshot |
| #5 Context visibility | New optional `AgentExecution.context` field + a renderer section |
| #6/#7 Cost & context waste | Tokens + cost already present; waste needs per-block attribution (source-side work) |
| #8 Collision detection | `filesTouched` already aggregated per execution; a pure detector over a snapshot (needs per-file timing from logs) |
| #9 Human escalation queue | `waiting-input` + unacknowledged `failed` are already first-class → a filtered view + badge |
| Cross-provider granularity | One more `AgentSource` implementation; registry and UI need no change |

**Anti-goal, repeated for emphasis:** none of these turns ChatWizard into an agent runner. Every extension above is read-only observation of persisted artifacts.

---

## 9. Open questions & deferred items

Nothing here blocks Phase 0. Each row is resolved (or explicitly deferred again) at the phase noted.

| # | Question / deferred item | Why it matters | Decide by |
|---|---|---|---|
| 1 | Can any source prove "running" — and "succeeded" — or is every status/outcome recency- and inference-based? | Determines card wording and how strong the honesty markers must be | Phase 0 → Phase 1 |
| 2 | What is an "execution" per source (session vs task vs sidechain), and can one session yield several? | Wrong boundaries produce either one giant card or meaningless fragments; also drives `attempt` numbering | Phase 0 → Phase 1 |
| 3 | Does any provider prune completed session files before ChatWizard indexes them? | If yes, history is best-effort for that source and must say so in the docs | Phase 0 |
| 4 | Should sub-agent executions be cards by default, or only counted/expandable? | 27 sessions × 3 sub-agents = 81 Live cards; noise risk | Phase 0 → Phase 4 |
| 5 | SQLite cache unavailable/disabled → history is empty (degrade, do not fake) | Must be a documented, logged decision rather than a silent failure | Phase 2 (record the decision) |
| 6 | History retention defaults (`maxExecutions` 5 000, retention off) | Too small loses value; too large grows the shared cache DB | Phase 2 measurement → Phase 8 docs |
| 7 | Acknowledgement semantics: acknowledge vs dismiss — one concept or two? | Affects the store key and the card action wording; MVP ships **one** concept ("acknowledged") | Phase 6 |
| 8 | Does a completed execution need its own inspector in the MVP? | Addition says history + inspection matter; MVP opens the parent session instead and defers the inspector (§3.5) | Post-MVP |
| 9 | CSP deviation: is "no CDN" a policy for *all* panels? (existing panels load Chart.js from jsDelivr) | Consistency vs. the privacy claim | Phase 4 (decision: no CDN here); broader policy = separate plan |
| 10 | Virtualisation at >500 cards: needed or not? | Complexity vs. smoothness; measured, not guessed | Phase 7 (measurement recorded here) |
| 11 | Should executions be exposed via MCP (`chatwizard_list_executions`) and/or the REST API? | Cheap once the read-model is stable; unlocks agent-history context for external AI tools | Post-MVP (§3.5) |
| 12 | Sort control (urgency / end time / tokens) | With 250 cards, "worst first" may matter more than creation order | Post-MVP; the filter engine accepts a comparator |
| 13 | Any parser change needed for a missing timestamp/terminal marker? | Would be its own small plan item; never smuggled into Phase 1 | Phase 0 outcome |
| 14 | Telemetry for the dashboard (local-only, opt-in) — which events? | Existing `telemetryRecorder` conventions; useful for judging MVP value | Phase 8 (optional, low effort) |

---

## 10. Appendices

### 10.1 Appendix A — Source signal inventory (**filled in by Phase 0**)

Legend: `Y` = present · `N` = absent · `P` = partial/conditional. Every `Y`/`P` needs an evidence reference (`src/parsers/<file>.ts:<line>` or an observed artifact).

Columns: **(a)** message timestamps · **(b)** tool blocks with `startedAt`/`completedAt`/`status` · **(c)** planner steps (`stepType`) · **(d)** notices (`confirmation`/`limit`/`error`) · **(e)** sub-agent identity · **(f)** summary tokens · **(g)** execution boundary (start **and** end) · **(h)** actor identity (named agent/role) · **(i)** files touched (`MessageFileEditBlock`) · **(j)** result summary / terminal message · **(k)** record persistence after completion.

| Source | a | b | c | d | e | f | g | h | i | j | k | Evidence / notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| copilot | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| claude | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| cline | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| roocode | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| cursor | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| windsurf | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| aider | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| antigravity | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| continue | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| amazonq | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| geminiCodeAssist | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| zed | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |
| tabnine | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Y | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | |

**Execution definition per source (to fill in the same phase)** — one row per source: *"a session is one execution"* / *"a session contains N executions, split by X"* / *"a sub-agent thread is its own execution"*.

| Source | Execution boundary rule | Notes |
|---|---|---|
| _per source_ | _TBD_ | |

**Degradation matrix (to fill in the same phase)**

| Source | Reachable status bases | Reachable progress bases | Reachable outcome bases | Honest card wording |
|---|---|---|---|---|
| _per source_ | e.g. `activity-recency`, `in-flight-tool` | e.g. `phase-heuristic`, `none` | e.g. `heuristic`, `none` | e.g. "last activity 4m ago" · "outcome unknown" |

---

### 10.2 Appendix B — Status derivation rules (authoritative)

Inputs per execution: `startedAt`, `lastActivityAt`, last event kind, in-flight tool present, last notice variant, `summary.interrupted`, `now`, thresholds (`activityWindowMinutes` = A, `stuckAfterMinutes` = S), and whether the session is live per `LiveSessionTracker`.

Evaluation order — **first match wins**:

| # | Condition | Status | Basis | Confidence |
|---|---|---|---|---|
| 1 | `isDemo` | (demo source decides, using these same rules) | `demo` | — |
| 2 | `now − startedAt > A` **and** last assistant message concludes the turn, no in-flight tool | `completed` | `activity-recency` | high |
| 3 | `now − startedAt > A` (not concluded) | `idle` | `activity-recency` | low |
| 4 | Last activity is an error notice, or a tool block with `status === 'error'` and no later successful activity | `failed` | `notice` / `in-flight-tool` | high |
| 5 | Last activity is a notice of variant `confirmation`/`limit`, **or** `summary.interrupted === true` | `waiting-input` | `notice` | high |
| 6 | In-flight tool present **and** `now − lastActivityAt > S` | `stuck` | `in-flight-tool` | high |
| 7 | In-flight tool present, within S | `running` | `in-flight-tool` | high |
| 8 | Session is live (file written within `min(S, 2 min)`) and last activity within S | `running` | `activity-recency` | high |
| 9 | Session spawned but **no activity at all** yet (created < A, zero events) | `queued` | `activity-recency` | low |
| 10 | Last activity within A, not live, not in-flight | `running` | `activity-recency` | **low** (hollow ring + "recently active" tooltip) |
| 11 | Anything else (missing/invalid timestamps) | `idle` | `activity-recency` | low |

**Invariants** (each has a unit test): `failed` is superseded by any later successful activity; `waiting-input` outranks `stuck`; `stuck` requires an in-flight signal (a quiet agent with nothing open is `running/low` or `idle`, never `stuck`); `queued` requires *zero* activity (a spawned-but-silent session must not look like it is working); clamping prevents negative elapsed; a future `startedAt` is treated as `now` with `low` confidence.

**Status vs acknowledgement:** acknowledgement is **not** a status. `failed` + `acknowledged === true` is still `failed`; it simply leaves the **Live scope** (§10.5 defines scope, not status).

---

### 10.3 Appendix C — Progress estimation rules (authoritative)

Strategies are tried in order; the first that produces a number wins, and the basis is always reported.

| Priority | Strategy | Source of truth | Percent | Basis | Confidence |
|---|---|---|---|---|---|
| 1 | `native-planner` | `PlannerStepEvent`s (`plan`/`execute`/`verify`/`complete`/`subtask`) | `completedSteps / totalSteps` (a `complete` step ⇒ 100) | `native-planner` | high |
| 2 | `native-todo` | Tool blocks carrying a todo list (e.g. `manage_todo_list`) whose result marks items done | checked / total items | `native-todo` | medium |
| 3 | `phase-heuristic` | Event mix: analysis → mutation (`FileOperationEvent`/`DiffEvent`) → verification (`CommandEvent` after a mutation) → answer | buckets `20 / 55 / 80 / 95` by furthest phase reached | `phase-heuristic` | low |
| 4 | `unknown` | No usable evidence | `null` | `unknown` | — |

**Rules:** never report `100` unless a terminal signal exists (a `complete` planner step or a concluding assistant message after verification); progress never decreases while live (monotonic — a re-parse must not make the bar jump backwards); **progress freezes at `endedAt`** (a completed execution shows its final value, not a value drifting with time); `null` renders as `…` with no arc fill; heuristic values are prefixed `~` and drawn with a hatch pattern.

---

### 10.4 Appendix D — How the budgets in §3.6 are measured

- **Live snapshot build:** `performance.now()` around `sessionAgentSource.collect('live')` on a generated fixture of 200 summaries / 5 000 events; 10 iterations, first discarded (warm-up), p95 reported. Tests assert a CI-safe ceiling and *log* the measured p95 so drift is visible without flaky failures.
- **Completed snapshot build:** same method with 500 seeded history rows (`InMemoryAgentExecutionHistoryStore` for the engine measure, real SQLite for the store measure).
- **Grid render:** `performance.now()` around `renderGrid(500 executions, 'm', mode)` in plain Node — string building is measurable outside a browser.
- **Payload size:** `Buffer.byteLength(JSON.stringify(payload), 'utf8')` < 1 MB at 200 cards.
- **Log query count:** assert on the injected stub (`getEvents` called exactly once per `collect('live')`), not by timing.
- **History query count:** assert the store stub is called **zero** times on a mode switch and at most once per refresh.
- **`SessionIndex.get()` count:** the production source does not receive `get()` at all (its interface omits it) — the budget is enforced by *design*; a type-level test documents that.
- **Panel work while hidden:** fake timers + a post counter; 10 simulated seconds with `visible === false` → 0 collects, 0 posts.
- **History write amplification:** 100 index events → ≤ 1 write batch per coalesced refresh; assert on the store stub.
- **Memory:** manual check via the Extension Host process in VS Code's process explorer (Phase 7 manual step 1); documented as manual rather than silently skipped.

---

### 10.5 Appendix E — Execution boundary, view scope & outcome rules (authoritative)

**E.1 — View scope** (what each mode contains; this is a *scope*, not a status):

| Mode | Contains | Ordering |
|---|---|---|
| `live` | `queued`, `running`, `waiting-input`, `stuck`, `failed` **with `acknowledged === false`** — never `completed`; `idle` appears only when it is the low-confidence result of an unknown/invalid timestamp (and is always present in `All` as well) | most urgent first (waiting/stuck/failed), then longest-running |
| `completed` | terminal executions (`completed`, `failed`, `idle` that ended) from **history** within the time filter, `acknowledged` irrelevant | `endedAt` desc |
| `all` | union of both, de-duplicated by `executionId` | `endedAt` desc when present, else `startedAt` desc |

A failed execution is **not** "alive", but it *is* in Live until acknowledged — the Addition calls this out explicitly (§1: "a failed agent is no longer running, but it may still require attention").

**E.2 — Terminal detection (`endedAt`)**: an execution ends when the first of these is observed — a conclusive assistant turn after the last tool call completed, a terminal error (`failed`), a Cline/Roo `attempt_completion`-style record, a compaction/summary boundary, or (last resort) inactivity beyond `activityWindowMinutes` with no in-flight tool. The last resort is marked `low` confidence and is **never** used to fabricate a `succeeded` outcome.

**E.3 — Outcome classification** (`succeeded` / `partial` / `failed` / `unknown`), first match wins:

| # | Evidence | Outcome | Basis | Confidence |
|---|---|---|---|---|
| 1 | Terminal record reports failure / final tool call errored / execution ended on an error notice | `failed` | `terminal-record` / `tool-error` | high |
| 2 | Terminal record reports success (e.g. Cline completion step, explicit "done" terminal marker) | `succeeded` | `terminal-record` | high |
| 3 | Clean final assistant message **and** every planner step complete **and** at least one verification (command/diff) after the last mutation | `succeeded` | `final-message` | high |
| 4 | Clean final assistant message, but a planner step is unfinished or no verification followed the last mutation | `partial` | `final-message` | low |
| 5 | Ended by inactivity (E.2 last resort) with no conclusive message | `unknown` | `heuristic` | low |
| 6 | Anything else, including every **open** execution | `unknown` | `none` | — |

**Invariants** (each has a unit test): an open execution is always `unknown`; `failed` requires error evidence (never "short duration", never "no files touched"); `succeeded` requires positive evidence (never "the message ended politely"); `partial` is preferred over `succeeded` when verification is missing; `outcome.summary` is populated only from artifact text (never generated).

---

### 10.6 Appendix F — Visual & accessibility rules

**Live card hierarchy (what survives as the card shrinks):** status → progress → elapsed → tokens → goal.

| Element | xl (≥220) | l (180–219) | m (140–179) | s (<140) |
|---|---|---|---|---|
| Status ring + icon | ✓ | ✓ | ✓ | ✓ |
| Progress arc + `%` | ✓ | ✓ | ✓ | ✓ (smaller) |
| Elapsed badge | ✓ | ✓ | ✓ | ✓ (abbreviated) |
| Token meter bar | ✓ + number | ✓ + number | ✓ bar only | ✓ bar only |
| Activity sparkline | ✓ | ✓ | ✓ | — |
| Goal text | 2 lines | 2 lines | 1 line | — (tooltip only) |
| `DEMO` badge | ✓ | ✓ | ✓ | ✓ |

**Completed card hierarchy (Addition §2 emphasis):** outcome → duration → end time → tokens → goal → result excerpt → files chip.

| Element | xl | l | m | s |
|---|---|---|---|---|
| Outcome badge + icon | ✓ | ✓ | ✓ | ✓ |
| Duration | ✓ | ✓ | ✓ | ✓ |
| End timestamp | ✓ | ✓ | ✓ (time only) | — |
| Token meter bar | ✓ + number | ✓ + number | ✓ bar only | ✓ bar only |
| Goal text | 2 lines | 2 lines | 1 line | — (tooltip only) |
| Result excerpt | 1 line | 1 line | — | — |
| Files-touched chip | ✓ | ✓ | — | — |
| `acknowledged` chip | ✓ | ✓ | ✓ | ✓ |
| `DEMO` badge | ✓ | ✓ | ✓ | ✓ |

**Mode switch**: a tabs/segmented control with `aria-selected`, arrow-key navigation, visible focus, and live counts in the labels (`Live 27` / `Completed 12` / `All 39`). It must never look like a filter chip.

**Palette** — one definition only (`agentStatusEncoding.ts`, `agentOutcomeEncoding.ts`): use theme-aware values from `cwThemeCss()` where available; verify both light and dark themes explicitly. Never a colour-only distinction: every status and outcome has a distinct **shape + icon**.

**Non-negotiables:** `aria-label` on every card; keyboard reachable and activatable; visible focus ring; no motion; no external resources; no absolute paths in the DOM; text that fits at the smallest tier without ellipsis eating the numbers; `unknown` outcome is visibly neutral (dashed), never green and never hidden.

---

## 11. Sign-off checklist (the last thing before handing back)

Copied verbatim from the user's acceptance requirements, so nothing gets "forgotten" at the end of a long phase:

- [ ] 2.1 — **All written code is covered by high-quality UTs and E2E tests** that simulate real-world use cases and surface workflow bugs *before* the user does — plus regression guards for every bug found (not merely coverage percentages).
- [ ] 2.2 — **Every manual test step for the phase was run and verified** in a real VS Code window before the phase is declared complete.
  - [ ] For this track specifically: persistence phases prove history across a **full VS Code restart**, not a panel reopen.
- [ ] The phase's row in the **Phase Tracker (§4)** is ✅ with dated evidence.
- [ ] The engineering standards in **§1** were applied — and where a trade-off was made, it is written down (§9), not left implicit.

_End of work plan._
