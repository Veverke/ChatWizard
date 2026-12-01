# Design — one execution pipeline, not two

**Status:** **implemented 2026-12-01** (Q1–Q3 resolved in §7; phases A–E landed — the six adapters
and four harvesters are gone, `logs/projectSessionToEvents.ts` is the only producer of `agent_events`)
**Scope:** the `logs/` ("Commands view") layer and its relationship to `parsers/` + `Session`
**Decisions of record:** §7 (all resolved) · §12 (only genuinely open items)

---

## 0. Current state — what already shipped (do not redo)

Landed today, on top of `main`:

| Area | State |
|---|---|
| `Message.blocks` (`types/index.ts`) | `text \| thinking \| tool \| notice` + `Message.blocks?: MessageBlock[]` |
| `parsers/copilotBlocks.ts` | thinking / tool / confirmation / progress / mcp / request-error / request-references builders, `textEditGroupContent()`, `blocksToPlainText`, **`turnProducesMessage()`** (shared turn rule) |
| `parsers/copilot.ts` | builds blocks; assistant turn emitted for chip-only turns; request `errorDetails` + `maxToolCallsExceeded`; `contentReferences` chip |
| `views/sessionRenderer.ts` | collapsed `<details>` chips per block, `data-raw` fallback for chip-only turns |
| `views/sessionWebviewPanel.ts` | chip CSS; keeps chip-only turns visible |
| `cache/*` | `messages.blocks` (schema **v4**, in-place column migration + parse-state reset) |
| `export/*` | Markdown + HTML exports render blocks as `<details>`; `utils/messageBlocks.ts` helpers |
| `logs/adapters/copilotLogAdapter.ts` | **interim fix only** — parses both the legacy `value` payload and the current `toolId`/`toolSpecificData` shape; numbers messages with `turnProducesMessage()`. This file is **deleted in Phase A** |

Consequence of the v4 migration: every cached session is re-parsed once, so blocks exist for
existing Copilot chats. Sessions without blocks simply produce no events (see §6.2).

---

## 1. Decision

ChatWizard parses each source **once**, into a `Session`. Everything the Commands view
shows is a **projection of that Session**, not a second read of the same files.

* `Session.messages[].blocks` (text / thinking / tool / command / fileEdit / notice) becomes
  the single normalized record of what the agent did.
* `logs/adapters/*` (six files) are replaced by one pure projector:
  `Session → LogEvent[]`.
* `agent_events` (SQLite) and every provider (`ToolCallsProvider`, `ExecutedCommandsProvider`,
  `UnifiedTimelineProvider`, `DiffExplorerProvider`) stay as they are — they read a
  materialized index, which is a legitimate concern of its own.

Reasoning stays out of the Commands view by construction: the projector has no branch for
`thinking` blocks (enforced by a test, not by convention).

---

## 2. Why the two pipelines do not have a reason to exist

Every Commands source is the chat artifact itself. `logs/logSourceRegistry.ts` is declarative
documentation only — nothing globs `filePatterns`; every harvester is driven by
`SessionIndex` upsert/remove events (`extension.ts` ≈ `sessionEventListener`), i.e. it runs
*after* the session was parsed, on *the same file*.

| Source | Artifact the Commands view reads | Who else reads it |
|---|---|---|
| Copilot (chat) | `chatSessions/<id>.jsonl` | `parsers/copilot.ts` — same file |
| Copilot (agent host) | `<sessionDir>/events.jsonl` | `parsers/copilotAgent.ts` — same file |
| Cline | `ui_messages.json` (+ task dir) | `parsers/cline.ts:398` — already reads it for timestamps/cwd/model |
| Roo Code | same task layout | shared Cline parser |
| Aider | `.aider.chat.history.md` | `parsers/aider.ts` — same file |
| Windsurf | `state.vscdb` → `cascade.sessionData` | `parsers/windsurf.ts` — same key |
| Antigravity | `brain/…/logs/overview.txt` | `parsers/antigravity.ts:72` — same file (and it has **no** adapter at all — proof the model works) |

Consequences actually observed in this repo:

1. Tool calls invisible in Commands → Tool Calls for **every** modern Copilot session, because
   the adapter's private copy of "interpret `toolInvocationSerialized`" was legacy-only
   (`value` JSON) while the format changed (fixed today).
2. Reasoning dropped by both copies (only the reader has it now).
3. **Message-index drift**: the reader and the adapter each had their own "does this turn
   produce a message" rule. Changing one silently re-pointed the reader's per-turn Commands
   chip at the wrong message. Fixed only by extracting `turnProducesMessage()`.
4. Every session file is read and replayed **twice** (2.4 MB ×2 for the reference session),
   with two copies of the snapshot+patch replay (`deepSet` / `replayDeepSet`), two copies of
   the SEC-7 limits, and two copies of the terminal-notification regex.
5. **The agent-host vocabulary was missing from the shared table.** Copilot's agent host
   (`~/.copilot/session-state/<id>/events.jsonl`) names its tools after the shell and the verbs
   a model uses — `powershell`, `create`, `edit`, `apply_patch` — and `agentToolMapping` only
   knew the VS Code chat ids. Every one of those calls fell through to a generic `tool` block,
   so the workspace produced `toolCall` events and **nothing else**: *Terminal Commands* and the
   *Diff Explorer* read 0 while *LLM Tool Calls* and the *Unified Timeline* listed the same
   count. Measured: `c:\src\selling` 1 425 `powershell` + 707 `edit` + 178 `create`, `c:\src\devops`
   793 + 1 462 + 298 — the same chat then produced 105 `command`, 99 `fileOperation` and 71 `diff`
   events. §5.1 is the contract that prevents it; `test/unit/agentToolMapping.test.ts` is the guard.

That is the maintenance tax: **format knowledge duplicated above the "interpret a persisted
record" line**. Everything below that line (facets, SQL filtering, cross-session aggregation,

---

## 3. When a separate pipeline *is* legitimate

A second pipeline is justified only when an action is recorded **outside the chat artifact
set**. ChatWizard must then say so explicitly — a new *artifact type*, not a second parser of
an existing one.

Measured on this machine (2026-11-30, VS Code stable, Copilot Chat 0.73), four categories:

### 3a. Recorded, readable, currently ignored — the edit ledger

`<workspaceStorage>/<hash>/chatEditingSessions/<sessionId>/state.json`

```jsonc
{ "version": 2,
  "initialFileContents": { … },
  "timeline": {
    "checkpoints": [ { "checkpointId": "…", "requestId": "request_951343d0-…", "epoch": 1, "label": "Request …" } ],
    "operations": [ { "type": "create", "uri": { "fsPath": "c:\\src\\_\\ChanGem\\package.json" },
                      "requestId": "request_951343d0-…", "epoch": 2, "initialContent": "",
                      "telemetryInfo": { "agentId": "github.copilot.editsAgent", "modeId": "agent", "modelId": "copilot/claude-sonnet-5.5" } } ]
  },
  "recentSnapshot": { "entries": [ { "resource": "file:///…", "originalHash": "da39a3e", "currentHash": "8728c95", "state": 0 } ] } }
```

*Reference session: **200 operations** — the same `requestId`s as the chat transcript, plus
per-request checkpoints, initial content, content hashes and the accept/reject `state`.*

This is **not** a second action source; it is a *richer* record of the same edits (and the only
one that survives if a transcript is pruned). Verdict: a **recovery/verification artifact**,
worth reading later for (a) transcripts that were pruned, (b) accepted-vs-rejected state,
(c) exact pre-images (`initialContent`) for real diffs. It is *not* a reason to keep a Commands
pipeline.

**Measured blind spot:** all 68 edit sessions contained **0 operations whose `requestId` is
absent from a chat transcript** (27 had transcripts, 41 were empty shells). So no edit action
found on this machine is invisible to CW today — the ledger only adds detail.

### 3b. Recorded, but a derived duplicate — Copilot's own session store

`%APPDATA%/Code/User/globalStorage/github.copilot-chat/session-store.db`
(`sessions` 3 rows · `turns` 52 · `session_files` 62 rows with `tool_name` · `checkpoints` ·
`search_index`).

CW reads only the *workspace-scoped* copy
(`<workspaceStorage>/<hash>/GitHub.copilot-chat/debug-logs/session-store.db`, empty here). The
global DB is Copilot's own memory/index built from the same conversations — useful as a
cross-check (`file ↔ tool ↔ turn`), not as a new source of actions. Verdict: out of scope.

### 3c. Not recorded anywhere — nothing to capture

| Case | Evidence | Verdict |
|---|---|---|
| Copilot **autocomplete / Next Edit Suggestions** accepted | undo stack only, no artifact | unrecordable by design |
| Copilot **terminal chat** command executions | no `chatSessions` with `initialLocation: "terminal"` was ever persisted (27/27 are `panel`/`agent`) | nothing on disk |
| **Inline chat** that produced no persisted session | no edit session with operations and no transcript | nothing on disk |
| **VS Code Tasks**, user-typed terminals | never enters any agent artifact | never shown |
| Cline checkpoints | git shadow repo | not commands |

### 3d. Outside the tool's own artifacts

Aider's commits (git), CI runs, manual git operations. Partly visible through `gitContext`;
out of scope for the execution pipeline.

> **Verification status:** 3a/3b/3c were verified on this machine (file inventory + SQLite
> inspection). Not verified: Copilot CLI agent sessions, Zed/Tabnine/Amazon Q execution
> recording (only Cline storage was present besides Copilot here). Each is to be checked with
> the same three-category lens before its adapter is deleted.


---

## 4. Target architecture

```
                    ┌──────────────────────────── read once ────────────────────────────┐
artifact set  ───►  │ source reader      →  parse →  Session (messages[] + blocks[])     │
per source          │ (chatSessions / events.jsonl / task dir / history.md / vscdb)      │
                    └───────────────┬───────────────────────────┬───────────────────────┘
                                    │                           │
                                 SessionIndex                 SQLite cache
                              (tree, search, reader,        (messages.blocks, v4)
                               export, MCP, analytics)
                                    │
                                    ▼
                        logs/projectSessionToEvents()        ← NEW: pure, no I/O
                        (blocks → CommandEvent / ToolCallEvent /
                         FileOperationEvent / DiffEvent / ErrorEvent / PlannerStepEvent)
                                    │
                                    ▼
                        agent_events (unchanged)  →  Commands view providers (unchanged)
```

**Deleted:** `logs/adapters/copilotLogAdapter.ts`, `copilotAgentLogAdapter.ts`,
`clineLogAdapter.ts`, `clineV4LogAdapter.ts`, `aiderLogAdapter.ts`, `windsurfLogAdapter.ts`,
the four `*LogHarvester.ts` bridges, and the duplicated replay/SEC-7 constants inside them.

**Kept:** `logs/types.ts` (event schema), `logEventStore.ts`, `logService.ts` (ingest API
reshaped), all providers, `logFilters`, `logStats`, `unifiedTimelineProvider`, the
diff/command/tool-call views, and every existing UI behaviour.

---

## 5. Data model additions (`src/types/index.ts`)

`Message.blocks` already exists (text / thinking / tool / notice). Parity with the current
adapters needs three additions:

```ts
/** A shell / terminal command the agent executed. */
export interface MessageCommandBlock {
    kind: 'command';
    commandText: string;          // exactly what ran
    cwd?: string;
    shell?: string;
    exitCode?: number;            // from the `[Terminal <uuid> notification: …]` turn
    output?: string;              // short stdout/stderr summary when the tool logged it
    errorText?: string;
    startedAt?: string;
    completedAt?: string;
    toolId?: string;              // run_in_terminal, execute_command, …
    truncated?: boolean;          // a payload was shortened by the size caps (§6.3)
}

/** A structured file mutation (create/delete/move/rename/mkdir/patch) with its raw edits. */
export interface MessageFileEditBlock {
    kind: 'fileEdit';
    operation: 'create' | 'delete' | 'move' | 'rename' | 'mkdir' | 'patch';
    filePath: string;
    oldPath?: string;
    /** Raw edit payload, kept so a unified diff can still be rendered (Diff Explorer). */
    edits?: Array<{ startLine?: number; endLine?: number; text?: string }>;
    addedLines?: number;
    removedLines?: number;
    toolId?: string;
    truncated?: boolean;          // a payload was shortened by the size caps (§6.3)
}
```

`truncated` already exists on `MessageToolBlock`, `MessageThinkingBlock` and
`MessageNoticeBlock` (shipped), and is set whenever a cap bites.


`MessageNoticeBlock.variant` gains `'terminal'` (exit code / notification notice) and keeps
`'error' | 'limit' | 'progress' | 'confirmation' | 'mcp' | 'reference'`.

`MessageToolBlock` stays for tool calls that are neither commands nor file mutations
(`manage_todo_list`, search tools, MCP tools, …).

### 5.1 Tool id → block kind (per source)

| Source | tool id (as persisted) | Block kind |
|---|---|---|
| Copilot | `run_in_terminal`, `runCommand`, `executeCommand` | `command` |
| Copilot (agent host) | `powershell`, `pwsh`, `bash`, `sh`, `zsh` (one per shell it drives) | `command` |
| Copilot | `copilot_createFile` (create), `copilot_replaceString` / `copilot_multiReplaceString` / `copilot_insertEdit` (patch), `copilot_deleteFile` (delete), `copilot_createDirectory` (mkdir) | `fileEdit` |
| Copilot (agent host) | `create { path, file_text }` (create), `edit { path, old_str, new_str }` (patch), `apply_patch` (patch, target from the `*** Begin Patch` header) | `fileEdit` |
| Copilot | `manage_todo_list`, `copilot_search*`, MCP tools | `tool` |
| Copilot (agent host) | `view`, `grep` / `rg` / `glob`, `task`, `read_powershell` / `stop_powershell`, MCP tools | `tool` |
| Copilot | `textEditGroup` response part | **both** — fenced code stays in the prose (content parity) **and** a `fileEdit` block carries the raw `edits` for Diff Explorer |
| Cline / Roo | `run_commands` / `execute_command` (input `commands[]` — one block **per command**) | `command` |
| Cline / Roo | `editor` (diff payload), `write_to_file`, `create_file` | `fileEdit` |
| Cline / Roo | `read_files`, `search_codebase`, `ask_question`, MCP tools | `tool` |
| Cline / Roo | `task_progress` (v3 `ui_messages`) | `notice` `progress` (+ `stepType` for `PlannerStepEvent`) |
| Aider | `> !cmd`, `> /run|/test|/lint|/exec|/cmd|/shell …` lines | `command` |
| Aider | `Applied edit to <file>` + fenced diff blocks | `fileEdit` |
| Windsurf | structured tool calls when present | `command` / `fileEdit` / `tool` as above |
| Windsurf | fenced shell block in assistant prose (fallback — Cascade persists no executions) | `command` |
| Antigravity | `EXECUTE_COMMAND` / `RUN_TOOL` / `APPLY_PATCH` steps from `overview.txt` | `command` / `tool` / `fileEdit` |

Sources not listed (Cursor, Amazon Q, Gemini, Continue, Zed, Tabnine) keep producing **no**
blocks today → they produce **no** Commands events, exactly as now (§6.2).

### 5.2 Exit codes and outputs

* Cline / Roo: `tool_result` carries `tool_use_id`, `name`, `content` and `is_error` — the parser
  attaches it to the block created by the matching `tool_use`; **no correlation map needed**.
* Copilot: `toolSpecificData.terminalToolSessionId` (or `arguments.terminalId`) → a later user
  turn `[Terminal <uuid> notification: command completed with exit code N]` supplies
  `exitCode`. The parser consumes those notification turns (they already produce no user
  message) and patches the matching `command` block; unmatched notifications become a
  `notice` `terminal`. The turn-scan happens **inside the parser**, so the projector needs no
  session-wide correlation state.

### 5.3 Renderer and exports must handle the new kinds

`views/sessionRenderer.ts`, `export/markdownSerializer.ts`, `export/sessionHtmlExporter.ts` and
`utils/messageBlocks.ts#blocksToPlainText` all switch on `block.kind`. Adding `command` /
`fileEdit` without touching them silently drops those chips from the reader **and** from
exports. Chips to render:

```
⚙ Ran `npm test` — exit 0        (command, red when exitCode !== 0)
✎ Updated merge.ts +12 −3        (fileEdit patch)
✎ Created container.ts           (fileEdit create)
```

### 5.4 Cache

`messages.blocks` is a JSON column — the new block kinds need **no** schema change and **no** v5
bump. (D7's `removed_turns.blocks` column is a separate additive bump, shipped with it.)



---

## 6. Projector specification (`logs/projectSessionToEvents.ts`)

Pure function, no filesystem access:

```ts
export function projectSessionToEvents(session: Session): LogEvent[];
```

| Block | Emitted `LogEvent` |
|---|---|
| `command` | `CommandEvent` (`commandText`, `cwd`, `shell`, `exitCode`, `stdoutSummary`/`stderrSummary`) + `ToolCallEvent` (`run_in_terminal`) |
| `fileEdit` (`patch` with `edits`) | `FileOperationEvent` + `DiffEvent` (diff built from `edits`, line stats from `addedLines`/`removedLines`) |
| `fileEdit` (create/delete/move/rename/mkdir) | `FileOperationEvent` only |
| `tool` | `ToolCallEvent` (`toolName`, `arguments`, `resultSummary`, `success`, `durationMs`) |
| `notice` `error` / `limit` | `ErrorEvent` (`severity: 'error'`) |
| `notice` `progress` with a step type | `PlannerStepEvent` (Cline `task_progress` parity) |
| **`thinking`** | **nothing — reasoning is not a command** |
| `text` | `FileOperationEvent`/`CommandEvent` only for source-specific degradations (Windsurf fenced shell blocks, Aider `> !cmd`), implemented as a small per-source hook, not a re-parse |

Invariants:

* **Identity** — `${sessionId}:m${messageIndex}:i${blockIndex}:${kind}`: stable across
  re-projections, so `agent_events` upserts are idempotent (replaces today's
  `removeBySourcePath` + re-insert dance).
* **Correlation** — `messageIndex` is copied from the Session message the block belongs to;
  the drift class of bug becomes impossible (one numbering).
* **Timestamps** — block `startedAt` → `LogEvent.timestamp`; fall back to the message timestamp.
* **Facets copied from the Session** — `sessionId`, `tool` (source), `workspaceId`, `workspacePath`,
  `sourcePath` = `session.filePath` (note: Cline v4 stores a *directory* there; use the
  `<id>.messages.json` path for `sourcePath` so file-based UI keeps working).
* **Counts** — `logStats` totals become `SUM` over a projection of the same data, so "N
  commands" always matches the number of chips in the reader.

### 6.1 Cutover: the event store must be rebuilt once

Ids change format (`:t{requestIndex}:i{itemIndex}:cmd` → `:m{messageIndex}:i{blockIndex}:command`).
Without a rebuild, old rows would linger next to new ones. Phase A therefore does a **one-time
`DELETE FROM agent_events`** (guarded by a `log_store_version` value, or by bumping the existing
`user_version`-style marker) on first activation after the switch; the store then refills from the
sessions already in the index. Nothing else in `agent_events`' schema changes.

### 6.2 Sources with no blocks produce no events

`projectSessionToEvents` returns `[]` for a session whose messages carry no blocks. That is the
correct, deliberate behaviour for sources whose parsers do not capture blocks yet (Cursor, Amazon
Q, Gemini, Continue, Zed, Tabnine) — identical to today's output for them, and the reason the
phases can ship independently. The projector must **not** fall back to regexing `content`.

### 6.3 Payload size policy (decided)

The Cline specimen holds **1.26 MB of tool output** in one chat; unbounded blocks would triple the
cache and the reader's DOM. Caps, applied **at parse time**, before anything is persisted:

| Payload | Cap | Truncation |
|---|---|---|
| tool arguments (`tool.input`) | `chatwizard.maxBlockPayloadChars` (default 8 000) — **shipped** | head 7 000 / tail 1 000 + `… (truncated)` |
| tool result (`tool.result`) | same setting | head + tail, same marker |
| command output (`command.output`) | ½ of the setting (4 000 at default) | head + tail, same marker |
| `fileEdit.edits` | 400 edit groups per block | oldest dropped, `… N more edits` |
| one message's total block JSON | 32 × the setting (256 KB at default) | **payloads shortened first** (incl. `edits[].text`), then `edits` shed, then — only as a last resort — trailing blocks dropped with a `Payload limit` notice |

**Order matters (amended 2026-12-01).** The budget's second step used to be "pop trailing
blocks", and because the raw edit payloads in `fileEdit.edits[].text` were invisible to the
shrinker, a Copilot turn with hundreds of edits fell straight through to it: the ChanGem
specimen was persisted with `… 111 more payloads omitted`, i.e. **111 reasoning / tool / edit
chips deleted** while the bulky payloads that caused the overflow stayed. A chip is the compact
record of what the agent did; a payload is the body of that action. The budget therefore
shortens payloads (nested ones included) until it fits, then sheds raw edit payloads (keeping
the chip, flagging `+N edits omitted`), and only drops blocks when nothing else is left.

Rationale: keep the *head and tail* of long outputs (errors and summaries usually live there),
keep the reader responsive, keep the SQLite cache proportional to the transcript (the Cline chat's
2.3 MB transcript must not become a 4 MB cache row). One knob, read per parse pass
(`CopilotSourceWatcher._blockLimits()`), so a change applies without reloading the extension; the
other caps are derived from it rather than exposing six numbers nobody can reason about.

**Truncation is surfaced, never silent (D9).**

* The block that got cut sets `truncated: true` (implemented for tool arguments today —
  head 7,000 / tail 1,000 chars plus a `… (truncated)` marker).
* The reader's **header metadata** shows `⚠ Truncated: N payloads`, styled with the warning
  colour next to `Removed:`, and **names the setting**:
  *"payloads shortened by `chatwizard.maxBlockPayloadChars` — open the chip to see how far it
  goes"* followed by a **change limit** link that opens that setting
  (`postMessage({ type: 'openSetting', key })` → `workbench.action.openSettings`). The count is
  **derived in memory** (`countTruncatedBlocks(session.messages)`), so no schema change and no
  cache growth.
* Exported Markdown/HTML keep the `… (truncated)` markers, so a shared transcript cannot
  masquerade as complete.
* Truncation is **not** a parse error: it does not appear in `parseErrors` (reserved for real
  read/parse failures) — it is a first-class, visibly-counted condition instead.


### 6.4 Who calls the projector

Unchanged trigger: the existing `SessionIndex` typed events. `LogService.ingestSession(session)`
(replacing `ingestCopilotSessionFile` / `ingestClineTaskFile` / …) projects and upserts;
`removeEventsForSession(sessionId)` deletes by `session_id` (no `sourcePath` scan anymore);
`stampSessionTitle` stays for the fallback title. Because the cache restore emits `batch` events at
startup (before any file is re-read), the Commands view fills without touching disk at all.


---

## 7. Decisions of record (approved 2026-11-30)

| # | Question | Decision |
|---|---|---|
| **Q1** | Does index retention bound the Commands view? | **Yes.** Events derive from Sessions, so `chatwizard.maxSessions` / `chatwizard.oldestSessionDate` bound both views. One source of truth, documented in the README/settings description. |
| **Q2** | Keep `agent_events` and its facets? | **Yes**, strictly as a **materialized projection** (rebuildable from Sessions, never a second parser). Keeps cross-session filters, counts, timeline paging untouched. |
| **Q3** | Delete the six adapters at once? | **No** — source by source behind the parity harness (§8). An adapter is deleted only when its projection is proven equivalent. |

Behavioural decisions that follow (also approved by "your recommendations"):

| # | Decision | Rationale |
|---|---|---|
| **D1** | Reasoning is **never** an event; only the reader shows it | your rule — reasoning is not a command |
| **D2** | Events carry the Session's `messageIndex` | one numbering; kills the chip-drift class of bug |
| **D3** | Commands view keeps its four sub-views, filters, commands, view ids | no UI churn; only the data source changes |
| **D4** | Payload caps are **settings** — `chatwizard.maxBlockPayloadChars` (default **8 000**, the value previously hard-coded). Derived caps (`command.output` = ½, per-message block JSON = 32×) follow the same value | user-tunable; the truncation note names the setting and links to it |
| **D5** | Analytics keep counting **text-bearing** messages for message/token stats (`toSummary()` unchanged), even though chip-only turns now exist | avoids inflating "assistant messages" for 529 tool-only turns in one Cline chat |
| **D6** | Full-text search stays **content-only**; commands/outputs are not indexed | keeps FTS size and ranking stable; searching reasoning is a non-goal |
| **D7** | `removed_turns` (Feature 51) also stores the removed message's `blocks` JSON | otherwise "Original full conversation" loses the chips it now shows |
| **D8** | Sources without blocks emit no events (§6.2) — no regex fallback | predictable, and each phase can ship independently |
| **D9** | Payload truncation is **surfaced**, never silent: per-block `truncated` flag + `⚠ Truncated: N payloads` in the reader's header metadata (derived in memory, no schema change); not a `parseError` | a shortened parse must not look complete (your request) |


---

## 8. Delivery plan

| Phase | Work | Exit criterion |
|---|---|---|
| **A. Copilot (chat)** | `command` + `fileEdit` blocks in `parsers/copilot.ts` (terminal-notification exit codes, raw `textEditGroup` edits); `logs/projectSessionToEvents.ts`; renderer/export support for the two new kinds; `LogService.ingestSession()`; one-time `agent_events` rebuild (§6.1); delete `copilotLogAdapter.ts` | parity harness green on fixtures **and** the ChanGem corpus; Commands view ≥ today (target: **55 tool calls, 6 commands, 82 file ops, 41 diffs**) |
| **B. Cline / Roo** | blocks in `parsers/cline.ts` (`api_conversation_history` + `ui_messages` for v3, `<id>.messages.json` for v4: `thinking` / `tool_use` / `tool_result` / `editor` / `task_progress`), drop the text-less-turn skip (`cline.ts:245`); delete `clineLogAdapter.ts`, `clineV4LogAdapter.ts` | parity green; this-chat target: **162 commands**, 130 `editor` edits, 298 tool calls, 140 thinking blocks |
| **C. Copilot agent host** | blocks in `parsers/copilotAgent.ts` from `events.jsonl`; delete `copilotAgentLogAdapter.ts` | parity green |
| **D. Aider, Windsurf** | blocks in their parsers (`> !cmd`, `Applied edit to`, fenced-diff; Windsurf structured calls + fenced-shell fallback) | parity green |
| **E. Cleanup** | delete the four harvesters, trim `logSourceRegistry` to match reality, add Antigravity blocks (optional win — its parser already reads the agent log), update `CHANGELOG` / README settings text | no `*LogAdapter` files remain; `logSourceRegistry` names only artifacts that exist |

**Parity harness (the safety device).** For each phase, run *old adapter* and *new projection*
over (a) every fixture, (b) the live specimen session — compare event multisets keyed by
`(type, tool, messageIndex, commandText|filePath|toolName, exitCode)`. Differences must be
explained and asserted as intended improvements before the adapter is deleted.

Estimated effort: A ≈ 1–1.5 days, B ≈ 1–1.5, C ≈ 0.5–1, D ≈ 1, E ≈ 0.5. Each phase ships
independently.

---

## 9. Acceptance criteria

1. `test/unit/sessionProjection.test.ts` — every block kind maps to the documented event(s);
   `thinking` produces **no** event; ids are stable across repeated projections.
2. Parity tests: old-vs-new event diff empty (or explicitly whitelisted) for every fixture and
   the two live specimens.
3. `messageIndex` on events equals the reader's message index for a chip-only turn (regression
   test for today's drift).
4. No `fs`/`vscode` import inside `logs/projectSessionToEvents.ts` (asserted on the compiled
   module).
5. Same-session cross-check: number of `command` events === number of `⚙` chips === number of
   `run_in_terminal`/`run_commands` invocations (Copilot: 6; Cline specimen: 162).
6. Renderer + exports: a `command` and a `fileEdit` block appear as chips in the reader, in
   Markdown export and in the HTML export (and survive `sanitize: true`).
7. Caps honoured: a 1 MB tool result persists ≤ 8,000 chars, and one Cline message's block JSON
   stays ≤ 256 KB (spy on the cached row).
8. `agent_events` contains no rows with the pre-cutover id format after the first activation.
9. Truncation is visible and actionable (D4/D9): a session over the configured cap reports
   `countTruncatedBlocks() > 0`, the block carries `truncated: true`, the reader's header shows
   `⚠ Truncated: 1 payload` **naming `chatwizard.maxBlockPayloadChars`** with a *change limit*
   link, and `parseErrors` stays empty. A configured cap (`{ maxBlockPayloadChars: 1000 }`) is
   honoured, and a sub-minimum value falls back to the default.
10. Reader visibility rule is single-sourced (D‑regression): the initial render and `_rerender`
    both call `isVisibleMessage()`, so a chip-only turn survives a turn removal.


---

## 10. What does not change

* The Commands view still shows **no reasoning** — only chat sessions do.
* No UI, view id, command id, filter or DB table change: the four sub-views keep their
  behaviour, including the per-turn chip in the reader.
* `chatwizard.*` settings, including the per-source enable/disable flags, keep working (they
  gate indexing, which now gates the projection too).
* **Analytics (D5)** — `SessionSummary.messageCount` / `assistantMessageCount` / token estimates
  keep counting **text-bearing** messages. Chip-only turns exist in `session.messages` (they must,
  for the reader) but are not counted as "assistant messages", so model-usage stats do not jump
  for a Cline chat with 529 tool-only turns.
* **Full-text search (D6)** — stays `content`-only. Command text and tool output are *not*
  indexed; `messages_fts` size and ranking are unchanged.
* **Feature 51 removed turns (D7)** — `removed_turns` gains a `blocks` column (same additive
  migration pattern as `messages.blocks`); the cache schema version is bumped **only** for that,
  together with whatever ships next.
* **Chronicle** — the workspace-scoped `GitHub.copilot-chat/debug-logs/session-store.db` reader is
  untouched, and keeps being optional.
* **Exports stay sanitized (SEC-9)** — `serializeBlocksToMarkdown` must route `command.commandText`,
  `command.output`, `tool.input` and `tool.result` through `sanitizeForExport` exactly like prose;
  today it only sanitizes text/thinking. Acceptance #6 covers it.

---

## 11. Audit log (evidence behind §3)

Audits run against this machine's real storage, using one specific chat as the specimen.
Rerun before deleting any adapter.

### 11.1 Copilot Chat 0.73 / VS Code stable — 2026-11-30

Specimen: the aborted `ChanGem` request (`chatSessions/c5bed271-….jsonl`, 2.4 MB).

| Artifact | Content | In CW today |
|---|---|---|
| `chatSessions/<id>.jsonl` | 5 requests · 17 unique thinking parts (12,844 chars) · 55 tool invocations · 4 failed turns carrying `errorDetails` | reader ✅ (after the block work), Commands ✅ (after the format fix) |
| `chatEditingSessions/<id>/state.json` | **200 operations** (`type`, `uri`, `requestId`, `epoch`, `initialContent`, `telemetryInfo`), per-request checkpoints, `originalHash`/`currentHash`/`state` | ❌ — richer than `textEditGroup`; 0 orphan requestIds |
| `globalStorage/github.copilot-chat/session-store.db` | 3 sessions · 52 turns · 62 `session_files` (`read_file` 53, `list_dir` 5, `create_file` 3, `apply_patch` 1) | ❌ — derived from the same transcripts |
| `…/GitHub.copilot-chat/{debug-logs,transcripts}` | empty (opt-in logging) | n/a |

Persisted `chatSessions` locations: **27/27 `panel`/`agent`** — no `inline`, `terminal` or
`editor` session was ever persisted. Edit sessions **with no transcript: 41, all with 0
operations**. → no edit action exists on disk that CW cannot already see.

### 11.2 Cline 4.1.28 — 2026-11-30

Specimen: **this conversation** (`~/.cline/data/sessions/1796075200555_2ly5i/`, still running).

| Artifact | Content | In CW today |
|---|---|---|
| `<id>.json` | version, source, pid, status, provider, model, cwd, workspace_root, `enable_tools/spawn/teams`, prompt, `metadata.checkpoint{latest,history}` | metadata ✅ |
| `<id>.messages.json` (2.3 MB) | 594 messages: **65 with text** vs **529 tool/thinking-only**; parts `text` 285 / `tool_use` 298 / `tool_result` 296 / `thinking` 140 | reader ⚠️ text only — **98 % of the payload dropped**; Commands ✅ via `clineV4LogAdapter` |
| `db/sessions.db` (+4 MB WAL) | Cline's own session index | ❌ — derived |
| `logs/hooks.jsonl` | 304 lifecycle hooks (`session_shutdown`, `stale_session_reconciler`) | ❌ — not model actions |
| `checkpoint-scratch/<hash>/{index,pathspec}` + `metadata.checkpoint` | shadow-git file snapshots per run (`ref`, `createdAt`, `runCount`, `kind:"stash"`) | ❌ — pre-images of edits already in the transcript (same class as Copilot's edit ledger) |

Measured for this chat: **162 shell commands** (from `run_commands.commands[]`), 130 `editor`
calls, 34 `read_files`, 4 `search_codebase`, 4 `ask_question`. Payload: text **34,402 chars
kept** vs thinking **281,591** + tool inputs **334,251** + tool results **1,264,485 chars
dropped** (98 %). `tool_result` carries the tool `name`, so Cline needs no correlation map.

`parseClineV4Session` reads `<id>.messages.json` — the same file `clineV4LogAdapter` reads — and
skips text-less turns (`parsers/cline.ts:245`), the exact failure mode fixed for Copilot. Phase B
= carry `thinking` / `tool_use` / `tool_result` into blocks and drop that skip rule.

*Cline v3 (`ui_messages.json`) is verified by code and fixtures, not by a live sample: the only
v3 task on this machine has no `ui_messages.json`.*

### Conclusion for the design

Both audits agree: **one artifact set per chat already contains the full execution record**; the
only things outside it are derived duplicates (tool-owned indexes), edit pre-images (shadow git /
`chatEditingSessions`), or records that do not exist at all. Nothing justifies a second parser.


---

## 12. Still open — needs your input (nothing else blocks implementation)

| # | Item | Options | Default if you don't answer |
|---|---|---|---|
| ~~**O1**~~ | ~~Truncation caps~~ — **resolved**: exposed as `chatwizard.maxBlockPayloadChars` (default 8 000) with the header note naming it and a *change limit* link; other caps derive from it (§6.3) | — | shipped |
| **O2** | **Aider / Windsurf depth** — Phase D targets parity only (commands, file ops, diffs). Aider has no exit codes; Windsurf persists no executions. | parity only · synthesise exit codes/outputs from surrounding prose | parity only |
| **O3** | **Antigravity events** — its parser already reads the agent log (`overview.txt`), so Phase E could give it Commands coverage it never had | add in Phase E · leave out of scope | add (cheap win, no new artifact) |
| **O4** | **Edit ledger / checkpoint shadow-git** (§3a) — pre-images, accept/reject state, survival of pruned transcripts | future artifact source · never | future, not now |


