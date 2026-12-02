# Change Log

## [Unreleased]

### Rename tracking — an empty leftover folder hid a renamed repository's chats

- **What went wrong.** `C:\src\_\ChanGem` could not see chat `5e90e553-ea82-4f1c-a88d-2e148f92388d`, an agent-host session whose `workspace.yaml` records `cwd: C:\src\_\ChangeGem`. Renaming a folder leaves the *old* name behind as an **empty** directory (Explorer's rename, or a move that fails half-way), and `WorkspaceLinker.candidates()` passed "does the directory exist?" as the proof that the old location was still in use. So two things went wrong at once: the same-repository match was downgraded from `auto` to a question, and the name-similarity fallback — gated on `if (!target && oldPathMissing)` — never ran at all. No candidate → no row in `workspace_alias` → `getEffectivePaths()` never widened → the session's `cwd` stayed outside the scope and `isPathInScope()` dropped it. Measured on this machine: `workspace_identity` held two rows, `c:/src/_/ChanGem` and `c:\src\_\changem` — the *same* folder twice, and **no row for `ChangeGem` at all**, because the rename happened before Chat Wizard was ever activated in that checkout.
- **An empty leftover directory now counts as gone.** `findLinkCandidates()` takes a new optional `isEmptyFolder` probe (injected, so the rules stay pure); `WorkspaceLinker` supplies `fs.readdirSync(dir).length === 0`. An empty directory cannot hold a checkout, a clone or a fork, so it is the footprint of a move — exactly what the `oldPathMissing` doc always claimed ("gone (or empty)") and what the code never implemented.
- **A renamed *repository* no longer breaks the match.** `repoKey` is `sha1(remote + root commit)`, so renaming the repository on GitHub (`ChangeGem` → `ChanGem`) changes the key of every checkout fingerprinted after the rename — and `refreshIdentities()` re-fingerprints weekly, so an automatic link would have silently stopped matching on its own. `rootCommit` survives both renames and is now consulted when the keys disagree (same `auto`/`ask` rule, and the same "several checkouts → exact name only" guard).
- **Folders Chat Wizard never fingerprinted now take part in matching.** `candidates()` accepts the folders that chat sources still report (Copilot `workspaceStorage` hash dirs, agent-host `cwd`, Claude project dirs) — `extension.ts` passes `allAvailable`. Without them a rename that happened before the extension ran in the old checkout is *invisible*: nothing in the cache mentions the old path. These have no fingerprint, so they are only ever proposed as a question, never linked silently.
- **A folder fingerprinted twice no longer looks like two clones.** The open folder is fingerprinted lower-cased (`getOpenFolderPaths()`) while the discovery path keeps its spelling, so one folder produced two `workspace_identity` rows; `byRepoKey` then had two matches, the "ambiguous" branch demanded an exact folder-name match, and the automatic link collapsed into a question. Matching now counts a folder once per fingerprint, and `refreshIdentities()` stores one row per folder.
- **Questions leave a trace.** `applyCandidates()` used to log only the links it applied automatically, so a proposal the user scrolled past left nothing anywhere — indistinguishable from a bug. Every pending question is now written to the *Chat Wizard* channel before the toast is shown.

### Guards (rename tracking)

- `test/unit/workspaceLinks.test.ts` — an empty leftover old folder becomes an automatic link; it also revives the name-similarity fallback; a non-empty one still only asks; a renamed remote still matches through the root commit; the same current folder fingerprinted in two spellings stays automatic. **The `expandPathsWithAliases` suite was nested inside a `test()` body** (a bad splice in `27d187b`), so those five assertions — the ones that prove an accepted link widens the scope — had never executed; the file is repaired and they run again.
- `test/unit/workspaceLinker.test.ts` (new) — the file-system half: empty leftover → `auto` and the alias is persisted; never-fingerprinted folder → `ask`/`name-similarity`; observed folder already fingerprinted is not duplicated; a folder that still holds files only asks; `refreshIdentities()` stores one row per folder.

### Parsing — a parse error that was only ever a line in the output channel

- **A Copilot chat that outgrew the parse budget disappeared instead of degrading.** `parseCopilotAgentSession` returned an *empty* session for an `events.jsonl` over 50 MB, and every caller discards an empty session — so the chat silently vanished from the Sessions view (or, if it had been cached earlier, stayed frozen at the version that still fit) with nothing but `[warn] Copilot agent session parse errors in …` in the *Chat Wizard* channel. Two of the 37 agent transcripts on a live install were in that state (101 MB and 65 MB — an agent session logs every tool event, so this is routine, not exotic). The parser now reads the first 50 MB, keeps whatever complete lines it finds, and reports `… — only the first N bytes were read, later turns are omitted` on the session, so the chat stays in the index with its warning banner.
- **Non-fatal parse errors now travel on the session, for every source.** `Session.parseErrors` already drives the yellow ⚠ decoration, the reader's banner and the `only with warnings` filter — but only `aider`, `amazonQ`, `antigravity`, `continue`, `geminiCodeAssist`, `tabnine` and `zed` were filling it in. Claude, Copilot (legacy `chatSessions/*.jsonl` and agent host), Cline (both layouts), Cursor and Windsurf reported their problems to the output channel only, so the UI never showed them and the cache's `parse_errors` column stayed `NULL` (0 of 147 cached sessions on a live install, while the channel was reporting errors). All parsers now set it; the Claude "skipped oversized line" summarisation that lived in `fileWatcher.parseFile()` moved into the parser so every caller — batch collector, live watcher, source watcher — produces the same list.
- **The half-written last line of an append-only transcript is no longer a parse error.** Live parses run on a 500 ms debounce *while the agent is writing*, so the final line of `events.jsonl` / `*.jsonl` is frequently mid-append and `JSON.parse` fails on it — one `Line N: invalid JSON` per write for a chat that is perfectly healthy. `isUnfinishedTailLine()` (new `src/parsers/jsonlRead.ts`, shared by the Claude, legacy Copilot and agent-host parsers) treats an unterminated last line as in-flight: it is skipped silently and picked up on the next write, while a *newline-terminated* line that fails to parse is still reported. The same module exposes `readJsonlHead()`, the bounded whole-line read used by the truncation path above.

### Guards

- `test/unit/jsonlRead.test.ts` — whole-line truncation, budget boundaries, and the tail rule (unterminated last line, terminated file, malformed middle line).
- `test/unit/copilotAgentSessions.test.ts` — a half-written last line reports nothing; a terminated bad line is reported *and* attached to the session; a >50 MB transcript keeps its turns and carries the truncation error (88 ms).
- `test/e2e/claudeParser.test.ts` — the malformed fixture's error is attached to the session, a half-written trailing line is silent, and skipped oversized lines collapse into one summary line.

### Did You Know nudge — one tip at a time, a reload-proof cadence, a way to summon it

- **The tips no longer pile up.** Every tick called `window.showInformationMessage`, and a notification with buttons stays on screen until it is dismissed — so leaving the computer for half an hour and coming back meant a stack of "Did you know?" toasts waiting to be closed one by one. `DidYouKnowNudge` now keeps a `_toastOpen` flag: while a tip is on screen the tick returns immediately, without consuming a tip from the shuffled queue, so exactly one nudge is visible at any time and the next tip arrives once the visible one is dismissed (or its button is clicked).
- **Interval default moved from 10 to 15 minutes.** `chatwizard.didYouKnowInterval` now defaults to `900` seconds (was `600`); the setting's description, the README, the user guide and the settings reference all follow. `0` still disables the nudge.
- **Then the tips stopped arriving altogether.** The nudge armed a `setInterval` anchored on `activate()`, and nothing recorded *when* a tip was last shown — so every reload restarted the 15-minute wait from zero. Development builds reload the window constantly (and an update reloads it once more), which meant a window almost never stayed alive long enough for a single tick. The feature looked dead even though it was armed.
- **The cadence is now anchored on the last tip that was actually shown**, persisted in `globalState` (`chatwizard.didYouKnow.lastShownAt`). On activation the delay is computed from that timestamp (`msUntilNextTip()`): a machine that has never shown a tip, or whose previous tip is 15+ minutes old, gets one about **10 seconds after startup**; a window reloaded mid-interval waits only the remainder. After the first tick the steady 15-minute interval takes over, and the one-toast-at-a-time guard is unchanged.
- **Every decision is logged** to the *Chat Wizard* output channel — the parsed tip count, the effective interval, the delay to the first tip, each shown tip, and each skip with its reason (previous tip still open / disposed / setting `0`). "Why am I not seeing tips?" now has an answer in the log instead of silence.
- **New command `chatwizard.showDidYouKnowTip`** (**Chat Wizard: Show a Did You Know Tip**) shows the next tip on demand — a two-second way to verify the toast path, and a way to pull a tip without waiting. `triggerNow()` now returns whether a tip was shown, so the command logs "a tip is already open" instead of silently doing nothing.
- Guarded by `test/unit/didYouKnowNudge.test.ts` — the shipped 900-second default, one toast per tick while the previous one is open, a tip still being delivered after the open toast is dismissed, the queue not being consumed by skipped ticks, the pure cadence function (never shown / mid-interval / overdue / clock moved back), the catch-up and remaining-wait schedules, the persisted timestamp, the catch-up-then-interval timing under a fake clock, and the on-demand command's shown/skipped answer.
- **And by `test/e2e/didYouKnowNudge.test.ts`, which is the test that was missing.** It runs the real class in the extension host with real timers and the real notification API: a machine that has never shown a tip and a window whose previous tip is 20 minutes old must each deliver one **within 35 seconds** — against the pre-fix scheduling those two tests fail (the tick only came after a full 900 s, i.e. never in a reload-heavy session), which is exactly the user report. It also pins the other direction (a 5-second-old tip is not followed within 8 s of a 30 s cadence, so the interval is not skipped) and that the shipped `docs/user-guide.md` is what the tips are parsed from, not the built-in fallback list.

### CI — the suites that only failed on one OS

- **The live-scope guard could not be reached through its own seam.** `WorkspaceScopeManager.getEffectiveIds()` falls back to the public `getSelectedIds()`, but `getEffectivePaths()` fell back to the *private* `_getOpenFolderPaths()`. A caller (or a test host) that pins the open folders through `getOpenFolderPaths()` therefore produced `[]` for both halves of the scope — and "no ids and no folders" is the documented "nothing can be filtered" case. Every out-of-scope live chat was indexed, which is exactly what `test/e2e/liveWorkspaceScope.test.ts` pins (the Cline 4.x, legacy Cline / Roo Code, Aider and Copilot agent-host leak cases — 7 failures). The fallback now goes through `getOpenFolderPaths()`.
- **`sessionSourcePath()` read a Windows transcript with POSIX rules.** On Linux `path.extname('c:\Users\me\.cline\…\1796075200555_2ly5i')` finds `.cline\data\…` (the string contains no `/`), so a Cline 4.x session *directory* was handed to the file-based UI as if it were its transcript — reveal-in-explorer, source links and re-ingest all pointed at a directory. The name is now taken with both separator flavours, so the session resolves to `<id>/<id>.messages.json` on any host.
- **The in-memory event store answered a scoped query differently from SQLite.** The SQLite store translates `workspacePaths` into a `LIKE` clause, which folds ASCII case and accepts either separator; the in-memory fallback used the host-aware predicate and dropped a row stored as `c:/src/x` when the scope was `C:/src/x`. Same query, two answers — so the Commands view depended on whether `better-sqlite3` could be loaded. The fallback now uses `workspacePathSpellingInScope()`, the in-memory translation of the clause; the panels keep trimming the extra rows with `matchesWorkspaceScope`.
- **Stale parser expectations.** A turn that only called tools is a chip-only assistant message since the parsing pipeline was unified — it exists so the reader shows the calls and the Commands view, which stamps the message index on every projected event, stays aligned. The Cline, Copilot and Antigravity suites still asserted the old "tool-only turns are dropped" counts and failed on both operating systems. They now assert the chip-only turn (no prose, blocks present) instead.

### Commands view — Terminal Commands and the Diff Explorer no longer read 0 for a workspace

- **What went wrong.** Only VS Code chat ids were in the tool vocabulary (`run_in_terminal`, `copilot_replaceString`, …). Copilot's **agent host** — `~/.copilot/session-state/<id>/events.jsonl`, which is what current agent-mode chats are written to — names its tools after the shell and the verbs a model uses: `powershell`, `create { path, file_text }`, `edit { path, old_str, new_str }`, `apply_patch`. Every one of them fell through to a generic `tool` block, and a `tool` block projects to a **`toolCall` event only** — no `command`, no `fileOperation`, no `diff`. The visible result: *Terminal Commands* and the *Diff Explorer* showed 0 rows for a whole workspace, while *LLM Tool Calls* and the *Unified Timeline* still listed the calls and happened to show the same count (only `toolCall` events existed). Measured on this machine: `c:\src\selling` had **1 425 `powershell`, 707 `edit`, 178 `create`** invocations and `c:\src\devops` **793 / 1 462 / 298**, all contributing nothing to those two sections. It looks like a workspace problem — the affected windows are the nested multi-repo ones — but the workspace scope was never involved: those are simply the folders where agent-mode sessions are used.
  - **The vocabulary is shared, so it was fixed once.** `parsers/agentToolMapping.ts` gains the agent-host shell names (`powershell`, `pwsh`, `sh`, `zsh`, `run_powershell`, `run_shell_command`, …), `create` → `create` and `edit` → `patch`, feeding `command` / `fileEdit` blocks exactly like the chat-transcript ids do. A Selling chat that produced **0 commands, 0 file operations, 0 diffs** now produces **105 commands, 99 file operations, 71 diffs** (and a DevOps chat **6 commands** where it had none).
  - **A patch-only call now knows its file.** `apply_patch` passes the whole patch as its argument, so `extractFilePath()` found nothing and the change was grouped under `(unknown)`. `extractFileEditPath()` falls back to the patch header and understands all three families ChatWizard's sources write: `--- a/x` / `+++ b/x`, `diff --git a/x b/x`, and the `*** Begin Patch` markers (`*** Add File:` / `*** Update File:` / `*** Delete File:` / `*** Move to:`). Every source parser (Cline, Copilot chat, agent host, Antigravity, Windsurf) now uses it, so no change is anonymous in the Diff Explorer.
  - **`create` keeps its size** (`file_text` is read like `content`), so the chip reads `✎ Created notes.md +42`.
  - **A patch tool in the chat transcript carries its diff.** `fileEditBlockFromInvocation()` used to produce a `patch` file operation with no diff text — and the Diff Explorer deliberately hides `patch` operations that already have a diff event, so those changes were invisible there. The patch text is now attached, which is what makes the row appear at all.
  - **Existing chats are re-parsed once — for real this time.** Blocks are cached, so a chat parsed with the old vocabulary would keep its anonymous `tool` blocks forever. `CACHE_SCHEMA_VERSION` goes to **7**, and the cache now records which parser produced a row's blocks (`sessions.parse_version`): `loadAll` refuses to restore a row stamped by another build, so the row is left out of the index — which is exactly what makes the cold scan and the warm-start reconciliation see it as "on disk but not indexed" and parse it again. The fixed blocks (and the `agent_events` rows projected from them, via the stable ids) then appear without touching the chat. Versions 5 and 6 only cleared `parse_state`, which the startup path never consults (a warm start skips `buildInitialIndex()`, and an unchanged file raises no watcher event), so their "re-parse once" never actually ran — that is why the fixed vocabulary stayed invisible in an already-cached window. Being per row rather than per database, the invalidation also holds for every workspace scope instead of only the first window to start. Tags, bookmarks, notes, folders and removed turns are unaffected.
- Nested / multi-repo workspaces are untouched by this fix: `matchesWorkspaceScope` still accepts a session whose path is the open folder or below it. The correlation with nested folders was coincidental, so no scope logic was changed.
- Guarded by `test/unit/agentToolMapping.test.ts` (the agent-host names classify as command / fileOp / diff; `edit`'s `old_str`/`new_str`, `create`'s `file_text`, and the patch-header path resolution) and `test/unit/copilotAgentSessions.test.ts`, which parses a real-shaped `events.jsonl` end-to-end and asserts the projected events (1 command with its exit code and output, 3 file operations, 2 diffs, no `(unknown)` path).

### Session reader — the per-response Commands chip is gone

- **One place for a turn's actions, not two.** The reader drew the same agent activity twice: the turn's own block chips (a `command` chip with the command line and its output, a `fileEdit` chip with the diff) *and*, below the reply, a collapsed **Commands** chip that summarized the same events out of the watch-logs store. The summary said nothing the turn did not already show, had to be correlated back to its message index separately, and refreshed on its own ~250 ms cycle — so the two views could disagree for a moment. The chip row, its `commandsUpdated` message, the DOM slots it inserted, the `refreshCommandChips()` hook in `extension.ts` and the whole `views/sessionCommandChips.ts` module are removed. The **Commands** view is unchanged.
- **No information lost.** A block chip is a `<details>` that already carries the command text, `cwd`, exit code and output summary (or the edit's diff) inline, which is more than the chip row's one-line summary offered. The Commands view remains the place to open an event's full detail webview or visual diff.
- Guarded by the existing reader/projection suites (`test/unit/sessionRenderer*.test.ts`, `test/unit/sessionProjection.test.ts`); the two `sessionCommandChips` test files were deleted with the module.

### Commands view — consecutive identical tool calls are one row

- **A run of the same call is one row, with the count in its title.** An agent that reads the same file twelve times in a row (or re-runs a command while debugging) used to spill twelve identical rows into *LLM Tool Calls*. `ToolCallsProvider` now collapses **consecutive** calls that share a tool id *and* their identifying argument (`path` / `command` / `query` / `url`) into a `ToolCallRunItem` — `view [src/app.ts] × 12` — that expands into the individual calls, each keeping its own timestamp and detail webview.
  - Only neighbours merge: `view a`, `view a`, `grep x`, `view a` is three rows, because the interleaved call is part of the story. Singletons stay flat rows, so the tree only grows a level where there is repetition.
  - The run row's subtitle is the outcome and the span (`✗ 1 failed · 10:01–10:02`), and a run containing a failure keeps the red icon/summary — merging never hides a failed row. The section's counts still count **calls**, not rows.
- Guarded by `test/unit/toolCallsProvider.test.ts` (run identity, neighbour-only merging, title count, failure colour, singleton flatness, parent chain, unchanged counts) and `test/unit/commandsViewProvider.test.ts` (the composite routes a run node, its leaves and their parents).

### Reasoning and tool chips stop disappearing from chats that have them

- **A chip was being thrown away to pay for a payload.** A message's block list is bounded at 32 × `chatwizard.maxBlockPayloadChars` (256 KB by default), and the old budget shortened a few top-level payload strings and then **popped blocks off the end** until the JSON fit. In a Copilot chat almost every chip of a session lives in its *first* assistant turn, and the weight of that turn sits in payloads the shrinker could not see: the raw edit text nested in `fileEdit.edits[].text` (one level down). The `ChanGem` specimen ("Implement phase 1 from work plan") was stored with `… 111 more payloads omitted` — 111 reasoning / edit / tool chips deleted at parse time, which is why the reader could not show them no matter what it did.
  - **Shrink what is bulky, never the record of what happened.** `capMessageBlocks` now collects payload strings from `input`, `result`, `error`, `output`, `errorText`, `text`, `diffText` **and** from every `edits[].text`, shortens the largest first (up to 64 rounds) and flags the *block* as `truncated` — the chip keeps its title, file path and line stats, and the header's `⚠ Truncated: N payloads` still says the body was cut.
  - **Only the raw edit payloads are shed, and only as a second step.** If shortening cannot get there, `fileEdit.edits` are dropped (largest first) and the chip says `+N edits omitted`; dropping whole chips is now the last resort it was always meant to be. The specimen parses to **385 blocks — 44 reasoning, 200 file edits, 22 tool calls, 8 commands — with nothing omitted**.
- **The reader served the pre-upgrade HTML for a re-parsed chat.** Per-message HTML is cached, and that cache was keyed on `session.updatedAt` alone — which comes from the *transcript's* timestamps, so a re-parse that adds information (the block pass, a changed payload cap, a re-projection) left it byte-identical and the stale prose-only HTML was reused, even on reopen. The key is now `id::updatedAt::sessionRenderSignature(...)` (message/block/payload counts + flags), the dead entry is retired, and `SessionWebviewPanel.refreshSession()` — wired to the index's typed `upsert`/`batch` events — re-streams a reader that is already open when, and only when, the rendered output can actually differ (a retitle or a bookmark posts nothing).
- **One extra parse per chat after the upgrade.** The cache schema goes to **v5** and clears `parse_state`, so every chat cached by the old budget is re-parsed once and regains the chips that were dropped from it; tags, bookmarks, notes and folders are untouched (the upgrade is additive).
- Guarded by `test/unit/singleExecutionPipeline.test.ts` (a turn with hundreds of large edits keeps every reasoning / edit chip and flags what was shortened), `test/unit/cacheMessageBlocks.test.ts` (a v4 cache is re-parsed once, user tags survive) and `test/unit/sessionWebviewPanel.renderSignature.test.ts` (the signature moves for blocks and not for a retitle; the render-cache key changes; `refreshSession` re-streams an open reader with the new chips and is a no-op otherwise).

### A chat renamed in its own extension now shows the new name in the Sessions view

- **A rename is not an event — and it is not in the session folder either.** Renaming a Copilot chat (right-click → *Rename* in the chat list) writes **only** VS Code's agent-host database, `<userData>/globalStorage/agent-host.db`: `chats_v2.metadata.summary` for the chat, joined to the `session-state/<id>` folder through `provider_data.sdkSessionId`. Verified on a live 1.148 install: after a rename, `events.jsonl` is byte-identical, `workspace.yaml` still carries the *first prompt* as `name`, and `user_named` stays `false`. ChatWizard only ever read the transcript (title from `workspace.yaml`, then the first user turn), so a renamed chat kept its old title — `1. read all xlr-51005 md docs under selling folder…` instead of `XLR-51005 Metrics Pilot: selling-service`.
  - **The previous attempt had the wrong carrier.** It assumed the rename rewrote `workspace.yaml` (`name:` + `user_named: true`); on current "Copilot Fusion" builds it does not, so re-reading that file changed nothing. `workspace.yaml` is now the *fallback* carrier (and stays authoritative for builds that predate the agent-host database), which keeps older installs working.
- **Titles come from the database that the chat list itself uses.** New `readers/copilotAgentHostDb.ts` reads `chats_v2` (skipping `tombstoned` rows, decolliding a session's child chats in favour of the default one) and returns `sdkSessionId → summary`. `titleSource` is deliberately **not** filtered on: a hand-rename is recorded as `auto` on these builds (`Copilot Fusion test`), as `user` on others, and as `agent` when the agent proposes one — only the summary is trustworthy. The result is cached, keyed on the mtime/size of `agent-host.db` **and its `-wal`** (a rename lands in the WAL long before a checkpoint), so a prime costs one `stat` when nothing changed.
- **One title rule.** The parser exports `copilotAgentSourceTitle()` / `readCopilotAgentSourceTitle()`: agent-host DB → `workspace.yaml` `name` → first user turn. `parseCopilotAgentSession()` and the watcher's refresh both go through it, so they cannot disagree (a disagreement would look like a phantom rename on every start). A title set in Chat Wizard (`chatwizard.renameSession` → sidecar `customTitle`) still wins, because the refresh compares through `SessionIndex.getTitleFor()`.
- **Existing chats may be retitled once.** The Sessions view now shows what Copilot's own chat list shows: a chat whose auto title was a long first line may shorten to Copilot's version of it (`The services in the current workspace represent…`), and a renamed chat shows the new name. Nothing else about the session changes — the transcript, messages and ids are untouched.
- **The refresh runs at start and on every database write.** `ChatWizardWatcher.refreshSessionTitlesAsync()` primes the title cache, compares each indexed Copilot agent-host chat with the title the Sessions view shows, and re-parses **only** the sessions whose title moved — nothing is touched when no title changed. It still runs at warm start, ahead of the Chronicle/git backfills (so a re-parsed chat gets its branch and checkpoint data attached), and `_watchCopilotAgentHostDbFast()` now watches the `globalStorage` folder for `agent-host.db*` events (debounced 500 ms) so a live rename needs no restart. Cold starts prime the cache before parsing (`collectCopilotAgentSessionsAsync`), so a full scan gets the same titles.
- Guarded by `test/unit/copilotAgentHostDb.test.ts` (the `chats_v2` mapping, tombstone/child-chat/no-summary cases, a non-SQLite file degrading to a logged error, a rename visible while it is still only in the WAL, and a rename that leaves the session files byte-identical), the existing `test/unit/copilotAgentSessions.test.ts` (workspace.yaml fallback), and `test/e2e/fileWatcher.test.ts` (`refreshSessionTitlesAsync`: re-indexes a database-only rename, honours a `workspace.yaml` rename, prefers the database when both exist, and is a no-op when no title moved).

### Housekeeping — 29 leftover scripts removed

- The `scripts/` folder had accumulated one-off probes, ad-hoc tests, already-applied source/docs patchers and superseded duplicates (several pinned to `c:\Repos\Personal\ChatWizard` and to a 1.5.0 extension path). Deleted: `probe-*` / `_probe_kb_*` (Cursor DB, Chronicle, Antigravity, intent timeline, session dump), `fix-toc.ps1`, `fix-numbering.py`, `fix-keyword-excerpt.mjs`, `update-readme.py`, `update-user-guide.py`, `find-kb-composer.cjs`, `run-parser-on-real-db.cjs`, `demo-mcp-usecases.mjs`, `test-pat-context.mjs`, `test-vsix-load.mjs`, `_renderer_test.cjs`, `_test-labels.mjs`, `_test-render.js`, and the `.mjs` smoke tests superseded by their `tsx` twins / the MCP unit tests (`smoke-test-mcp-server.mjs`, `smoke-test-phase3.mjs`, `smoke-test-phase4.mjs`). What remains is wired to `package.json` scripts, a GitHub workflow, or another script: `rebuild-native.js`, `package-vsix.mjs`, `validate-release.mjs`, `check-coverage.mjs`, `detect-flaky.mjs`, `e2e-mcp-scenarios.ts`, `smoke-test-{mcp-server,phase4}.ts`, `prepare-model-assets.ts`, `hash-model-assets.mjs`, `verify-vscode-download.mjs`, `repair-macos-vscode.py`, `build-and-install.ps1`, `clean-local-data.ps1`, `purge-agent.ps1` and `lib/purge-common.ps1`.

### One execution pipeline — the Commands view is a projection of the chat you already parsed

- **Two parsers became one.** Every Commands source was the chat artifact itself, so ChatWizard used to read each file **twice**: once by `parsers/*` into a `Session` (what the Sessions tree, the reader, search and exports render) and again by a per-tool `logs/adapters/*LogAdapter` that re-implemented snapshot+patch replay, the size caps, the tool-id vocabulary and its own turn numbering. Six adapters and four `*LogHarvester` bridges (`copilot`, `copilotAgent`, `cline`, `clineV4`, `aider`, `windsurf`) are **deleted**; the Commands view is now `logs/projectSessionToEvents(session)` — a pure `Session → LogEvent[]` projection over `messages[].blocks`. `LogService.ingestSession()` is the single ingest entry point, driven by the existing session-index events (so a cache restore fills the Commands view without touching disk).
- **The failure modes that duplication caused are gone, not worked around.** A turn that only reasoned and called tools has no prose, so the adapter's private "does this turn produce a message" rule disagreed with the reader's and every later `LogEvent.messageIndex` pointed at the wrong turn — the reader's per-turn Commands chip attached to a message it did not belong to. `messageIndex` is now copied from the Session message the block belongs to: one numbering, enforced by `test/unit/sessionProjection.test.ts`.
- **New block kinds: `command` and `fileEdit`.** A shell tool call becomes a `command` block (exact command text, `cwd`, `shell`, `exitCode`, output/error summary) and a file mutation becomes a `fileEdit` block (`create` / `delete` / `move` / `rename` / `mkdir` / `patch`, with the raw edits kept so a unified diff can still be rendered). Both render as chips in the reader (`⚙ Ran npm test — exit 0`, `✎ Updated merge.ts +12 −3`), in the Markdown export and in the HTML export, and both project to Commands-view events. Copilot's `[Terminal <uuid> notification: …]` turns are consumed by the parser to attach the **exit code** to the command they belong to (unmatched ones stay a `terminal` notice), so no correlation map outlives the parse.
- **Cline / Roo no longer drop 98 % of the payload.** `parseClineV4Session` skipped text-less turns (the same bug that was fixed for Copilot), hiding reasoning, tool calls and their results — in the audited chat that was 529 of 594 messages. `tool_use` / `tool_result` pairs now become blocks, `run_commands.commands[]` yields **one block per command**, `editor` becomes a `patch` fileEdit with a real diff, and `task_progress` becomes a planner step. Copilot agent-host sessions, Aider (`> !cmd`, `Applied edit to …`, fenced diffs) and Windsurf (structured tool calls, fenced-shell fallback) got the same treatment; Antigravity's existing agent-log parser now feeds the Commands view too.
- **The event store is rebuilt once.** Ids changed format (`:t{requestIndex}:i{itemIndex}:cmd` → `:m{messageIndex}:i{blockIndex}:command`), so `LOG_SCHEMA_VERSION` was bumped to 2: the existing `PRAGMA user_version` guard drops and recreates `agent_events` on first activation and the store refills from the sessions already in the index. No `agent_events` schema change.
- **Reasoning is still not a command.** There is no `thinking` branch in the projector and a test asserts there never is — the reader shows reasoning, the Commands view cannot.
- **Payload caps now bound the message, not just the payload.** One knob (`chatwizard.maxBlockPayloadChars`, default 8 000) already capped a single payload; a message with dozens of tool calls could still hold megabytes, so `capMessageBlocks()` also enforces 400 raw edit groups per `fileEdit` (oldest dropped, counted as `+N edits omitted` on the chip) and a 32 × knob budget for one message's block JSON. Every cut sets `truncated`, so the reader's `⚠ Truncated: N payloads` header (and the exports' `… (truncated)` markers) always tell the truth, and truncation stays out of `parseErrors`.
- Guarded by `test/unit/sessionProjection.test.ts` (every block kind → its documented events, stable ids, `messageIndex` correlation, removed turns skipped, no `fs`/`vscode` import in the projector) and `test/unit/singleExecutionPipeline.test.ts`, which writes a real Copilot JSONL and a real Cline 4.x transcript to disk and asserts the same session end-to-end through parser → reader chips → Markdown export → HTML export → `agent_events`, including "commands in the artifact === `⚙` chips === `command` events", the one-time `agent_events` rebuild, and the payload caps. Parity with the deleted adapters is the reason the old shapes are reproduced in those fixtures.

### Session reader — a truncated parse now says so

- **Silent caps are gone — and the cap is yours to change.** Payload caps are now a setting, `chatwizard.maxBlockPayloadChars` (default **8 000**, the value that used to be hard-coded; minimum 500), read per parse pass so a change applies without reloading. When it bites, the block is flagged (`truncated: true`) and the reader's **header metadata** shows `⚠ Truncated: N payloads — payloads shortened by chatwizard.maxBlockPayloadChars` with a **change limit** link that opens that exact setting (`workbench.action.openSettings`). The count is derived in memory (`countTruncatedBlocks()`), so no schema change and no cache growth; truncation is deliberately **not** reported as a `parseError` (those stay reserved for real read/parse failures).
- **Long payloads keep their tail.** `truncate()` now keeps head **and** tail (7 000 + 1 000 chars at the default cap) with a `… (truncated)` marker between the halves, because error text and command summaries usually live at the end. Applies to tool arguments today; the Phase-B block kinds derive their caps from the same setting (`command.output` = ½, per-message block JSON = 32 × — see §6.3 of the single-execution-pipeline design).
- **Bug found while wiring the note:** `_rerender()` (the path taken after a turn is removed) still used the pre-chip visibility filter, so a chip-only assistant turn — the aborted-run case — disappeared from the reader until the panel was reopened. Both render paths now call one rule, `isVisibleMessage()` in `utils/messageBlocks.ts`, and `test/unit/sessionRenderer.blocks.test.ts` locks the four cases (chip-only visible, empty hidden, removed hidden, skipped-line placeholder visible).

### Commands view — Copilot tool calls that the current format writes without a `value` payload

- **What went wrong.** `copilotLogAdapter` read a tool invocation only from `value` — the JSON string `{"tool":"run_in_terminal","arguments":{…}}` that older Copilot builds wrote. Current builds write `{ kind:"toolInvocationSerialized", toolId, invocationMessage, pastTenseMessage, toolSpecificData, resultError, isComplete }` and **no** `value`, so the adapter emitted nothing: on the aborted `ChanGem` session it produced **0 tool calls, 0 commands and 0 file operations from the 55 invocations in the file** (only the `textEditGroup` diffs survived). Commands → Tool Calls was empty for every chat written by a current vsix.
- **Both generations are parsed now** by the new `parseToolInvocationPart()`: the tool id comes from `toolId` (falling back to the legacy `tool`/`name`), the command text from `toolSpecificData.commandLine` (so `run_in_terminal` yields a real **CommandEvent** with the executed command), and the touched paths from the invocation's `[](file:///…)` links / `uris` map (so `copilot_createFile` / `copilot_replaceString` / `copilot_multiReplaceString` yield **FileOperationEvents**). `terminalToolSessionId` is now used to correlate `[Terminal … notification]` turns, so exit codes land on the right command. Same session afterwards: **55 tool calls, 6 commands, 82 file operations, 41 diffs**.
- Malformed legacy payloads are still reported as `invalid toolInvocationSerialized JSON` while the surrounding metadata is parsed, and the legacy `tool`/`name`/`(unknown tool)` fallback chain is unchanged.
- **The two pipelines no longer number turns independently.** The adapter used to count an assistant message only when a turn had prose, while the reader counts one for *any* renderable content — so a turn that only reasoned and called tools shifted `LogEvent.messageIndex` for every later turn and the reader's per-turn Commands chip attached to the wrong message (the reference session: reader 10 messages, every event stamped `0`). Both sides now call the shared `turnProducesMessage()` (`parsers/copilotBlocks.ts`), and `textEditGroupContent()` is shared too. Locked by `numbers messages exactly like the session reader (no drift)`.
- Guarded by `test/unit/copilotLogAdapterCurrentFormat.test.ts` (current-format parsing, command/file-op emission, notification correlation, message numbering, legacy compatibility) alongside the untouched 66 legacy cases in `test/unit/copilotLogAdapter.test.ts`.

### Session reader — the reasoning and tool trail the source chat already stored

- **ChatWizard was flattening every assistant turn to its prose.** GitHub Copilot persists far more than the answer: `thinking` parts (the "Thought for 22s" rows, with a generated title and duration), `toolInvocationSerialized` parts (tool id, arguments, result, error, the "Created …" / "Updated todo list" rows), `confirmation` / `progressTaskSerialized` / `mcpServersStarting` notices, and — at *request* level — `result.errorDetails` (the real upstream failure, e.g. `Request Failed: 408 … user_timeout`) and `metadata.maxToolCallsExceeded`. `parsers/copilot.ts` kept only text parts, so an aborted conversation exported as almost nothing: the reference session held **12,844 characters of reasoning and 55 tool calls against 103 characters of prose**, and the four "Try again"/"Continue" turns had no response parts at all — the export contained a bare prompt.
- **Those parts are now first-class message blocks.** `Message.blocks` (`types/index.ts`) is an ordered list of `text | thinking | tool | notice` blocks built by the new `parsers/copilotBlocks.ts`; `Message.content` stays prose-only, so search, code-block extraction, analytics and prompt listings are unchanged. A turn that only reasoned and called tools now produces an assistant message instead of vanishing, and attached-context references (`contentReferences`) become a `Context attached (N)` chip.
- **Rendered as collapsed chips, like the source chat.** `views/sessionRenderer.ts` renders every non-prose block as a `<details class="cw-block-chip">` — a one-line summary (`💭 Thought for 22s — Reviewed loader.ts functions`, `⚙ Ran npm test — run_in_terminal`, `⚠ Request failed (failed)`) with the reasoning text, arguments, result and error inside — **collapsed by default**, expanded on click, styled next to the existing Commands chip. `[](file:///…)` tool labels are reduced to the file name. Consecutive text blocks still render as one Markdown document, so fenced code is never split.
- **Persisted, exported, and copied.** Blocks survive the SQLite cache (`messages.blocks`, schema v4 — added in place by `_ensureSchema()`'s column migration, so tags, bookmarks, notes and folders are kept; the stale parse state is cleared so already-cached sessions are re-parsed once and gain their chips), travel through `Copy as reference` when a turn has no prose of its own, and appear in the Markdown and HTML exports as `<details>` blocks — which is what makes "export the aborted session, paste it into a new chat, continue from where you stopped" actually carry the reasoning.
- Guarded by `test/unit/copilotMessageBlocks.test.ts` (thinking/tool/notice/request-error capture, ordering, no reasoning leaking into `content`, code-fence splicing regression), `test/unit/sessionRenderer.blocks.test.ts` (chips are closed by default, labels, failure styling, `data-raw` fallback), `test/unit/markdownSerializeBlocks.test.ts` and `test/unit/cacheMessageBlocks.test.ts` (round-trip, malformed JSON tolerated, v3 → v4 in-place migration keeping tags).

### Sessions view — every chat row shows the time of its last turn

- **Two chats with the same name are now distinguishable.** A row's metadata used to be `workspace · 2026-07-16 · 12 msgs · 3.4 KB` — the *day* only, so two `Untitled Session` (or two identically-titled) chats from the same day rendered as identical rows. The row now reads `workspace · 16-Jul-26 14:32 · 12 msgs · 3.4 KB`: the local date **and** the minute of the last chat turn (`shortDateTime()` in `views/sessionTreeProvider.ts`).
- **The tooltip names it and says how fresh it is.** `**Last turn:** 16-Jul-26 14:32 · 5 min ago`, via `lastTurnAge()` (*just now*, *N min ago*, *N h ago*, *N d ago*; the absolute date stands alone once the turn is a week old, and a future timestamp is reported as *just now* rather than as a negative age). Both values come from `SessionSummary.updatedAt` — the same clock the view sorts and date-groups by — so the stamp can never disagree with the ordering, and because the tree is rebuilt on every index change (live-watch updates included) a chat in progress moves up with its time advancing.
- **Nothing is invented when a source has no timestamp.** An unparseable `updatedAt` omits the segment (`workspace · 12 msgs`) instead of printing `Invalid Date`, and the tooltip falls back to the raw value. Times are rendered in the **local** timezone — the tooltip previously printed the raw UTC slice of the ISO string.
- Guarded by `test/unit/sessionTreeTimestamp.test.ts`: the format and its minute precision, empty/invalid input, every age bucket including clock skew, the row layout with size / archived prefix / tags, and the two-identical-titles case.

### Sessions view — a user folder is one folder, in both grouping modes

- **What went wrong.** `Create Folder` in **Group by Context** wrote the folder into the *classifier's* tree (`chatwizard-auto-folders.json`). Switching to **Group by Folder** renders your own tree (`chatwizard-folders.json`), so the folder was simply not there — it looked like it had not been saved. The two trees were strictly separate, so the reverse was equally true: a folder created under **Group by Folder** never appeared under **Group by Context**.
- **A folder you create is *yours*, whichever view you create it in.** `Chat Wizard: Create Folder` (title-bar new-folder button and palette alike) now always writes to your own folder tree, and **Group by Context renders that tree too** — your folders are listed after the auto-classified categories, with their subfolders and chats, and every folder action on such a row (create subfolder, rename, delete, move a chat, drag-and-drop) edits your tree. Switching the grouping therefore never loses a folder, in either direction.
- **A chat filed in one of your folders is not "(unclassified)".** Group by Context leaves it out of the `(unclassified)` bucket (it is visible under your folder), so the same chat is not listed twice as an unclassified chat.
- **`Move Session to Folder…` lists both trees in Group by Context** — the auto-classified folders and yours, each row saying which it is (`symbol-folder` = auto-classified, `folder` = yours). *Remove from folder* unfiles the chat from your tree and releases a manual placement in the classification tree.
- Guarded by `test/unit/sessionTreeContextMode.test.ts` (a folder created under Group by Folder is listed under Group by Context with its chats and subfolders, keeps `origin: 'user'`, is revealed through the user tree, and does not duplicate its chat in `(unclassified)`).

### Sessions view + Knowledge Base — "categories" means computed categories only

- **Categories are the free-model topics, not your folders.** Both header metadata now separate the two: the Sessions title reads `6 categories · 2 user folders` and the KB toolbar `6 categories · 2 user folders`. `SessionTreeProvider.getContextTreeStats()` counts a top-level folder as a *category* only when it was **not** created by hand, and **user folders** are every folder of your own tree plus the folders you created/kept inside the classification tree. `KbEngineResult` now carries `userCategories` / `userFolderCount` (from `classificationStructure.applyFolderStructure`, which knows which roots are `manual`), and `KbDashboardPanel` subtracts them from `categoryCount` — user folders still render as slices, only the count was wrong.
- Guarded by the Group-by-Context header-metadata cases in `test/unit/sessionTreeFolderFilter.test.ts` (a hand-made root folder no longer raises the category count) and by a new KB payload case (`userCategories: ['Docs', 'Mine']` → `categoryCount: 1`, `userFolderCount: 2`, three slices).

### A classification run in flight hides the (partial) result — every view

- **What went wrong.** A background auto-classification run writes the shared classification progressively, so the Sessions view's **Group by Context** tree and the KB chart could render a half-built structure — the report was *"KB shows a spinner but the pie chart has one single category, and Group by Context lists one category too"*. Only the KB had any indicator, and it was a 10-pixel chip in the toolbar, easy to miss.
- **The Sessions view now shows a spinner instead of rendering.** `SessionTreeProvider.setClassificationBusy()`, wired to `ClassificationStore.onDidChangeBusy`, makes **Group by Context** return a single `ClassifyingTreeItem` — an animated `loading~spin` row labelled *Classifying your chat history…* with the run's reason (`Classifying 12 chats…`) — and **no category or user folder**. The title says `classifying…` instead of a partial category count, and a message line explains that the folders stay hidden until the run finishes. The spinner goes away exactly when the run reports completion, which is when the finished tree is rendered; showing it is delayed by 400 ms (like the KB overlay) so a run that finishes instantly never makes the tree blink.
- **The Knowledge Base overlay covers the chart.** The tiny `Classifying…` chip is gone: while a run is in flight the whole KB view is covered by an opaque (96 %) overlay with a 44-pixel spinner, the run's label and *"The topic breakdown appears here as soon as the run completes."* The chart, legend, drill-down and header counts are not readable (and the counts are blanked), and the overlay is removed — and the latest payload re-rendered — the moment the run ends. The same shell is used by the sidebar view and the popped-out dashboard.
- **The spinner covers the whole run, not just the model calls.** `ChatSessionArranger.execute()` now holds one `beginWork()` scope across classification **and** the folder rebuild that follows it, so both views stop hiding content only once the finished tree is on disk — *"disappear only when completed"* is literally what the code does now.
- Guarded by `test/unit/sessionTreeContextMode.test.ts` (spinner row is the only child, `loading~spin` icon, description says the reason and no category count, categories return when it clears, other grouping modes unaffected) and by the new `KB dashboard — classifying overlay` suite (overlay markup, label, toggle, chip removed, `classifying` message handled).

### Sessions view — a folder filter can no longer look like a broken tree

- **What went wrong.** `Create Folder` + *Move Session to Folder…* looked like it destroyed the view: after moving a chat into a new folder the `(uncategorized)` node was gone, and switching to **Group by Date** showed only that one chat under a single date bucket. Nothing was lost — a **folder filter** was quietly active (`SessionFilter.folderIds`), and a folder filter hides every chat outside the chosen folders. In *Group by Folder* that removes `(uncategorized)` entirely (no visible chat is unfiled any more) and in *Group by Date* it leaves exactly one bucket holding the one chat, which is indistinguishable from a tree that broke. The usual way in was the checklist toggle: it turns folder rows into checkboxes, and a single tick filters everything — while switching the toggle **off** left the tick behind with no checkbox left to untick.
- **Leaving the checkbox mode now releases its filter.** The checklist button *is* the selection UI, so switching it off drops the folder selection it made (`SessionTreeProvider.setFolderCheckboxMode(false)` → `_dropFolderIdFilter()`), with an information message saying the filter is gone. The selection *is* `SessionFilter.folderIds`, so a set picked with *Select folders…* goes with it too; a **name** filter (`folderName`) is left alone and still needs clearing explicitly.
- **The view now says it out loud.** While a folder criterion is active the Sessions tree shows a message naming what is kept (*“Showing only chats filed in Git/Branching. Every other chat is hidden by this filter …”*), and a **Clear Folder Filter** (✕) button appears in the title bar — contributed with `when: chatwizard.folderFilterActive`, a new context key set by `syncTreeChrome()` — which clears `folderIds` **and** `folderName` in one click while keeping every other criterion (title, dates, tags, …). The command exists in the palette too (`Chat Wizard: Clear Folder Filter`).
- `SessionTreeProvider` gained `hasFolderFilter()`, `getFolderFilterSummary()` (folder paths, first three then `+N`; `name contains "git"` for a term) and `clearFolderFilter()`; every place that used to set `treeView.description` now goes through `syncTreeChrome()`, so the description, the message and the context key can never disagree.
- Guarded by `test/unit/sessionTreeFolderFilter.test.ts` — the reported sequence is asserted end to end (a tick hides `(uncategorized)` and leaves one date bucket, clearing brings every chat back), plus the summary text/`+N`, leaving the checkbox mode releasing its ticks, a name filter surviving that, and `clearFolderFilter()` keeping the other criteria.

### Sessions view — Export Folder to Markdown

- **A folder can be exported as a whole.** Right-click any folder row → **📁 Export Folder to Markdown…** (also *Export… → Export Folder to Markdown…*): the chats filed in that folder **and in every nested child folder** are written into one `.md` file, newest first. It works in both trees — your own folders and the auto-classified ones under *Group by Context* — and the file is named after the folder path (`Git/Branching` → `git-branching.md`).
- **Chats are separated by a visible rule line.** The document opens with the folder path and the chat count, then each chat keeps its own title and turns; between two chats the exporter writes `---------------------------------------` (longer than the `---` a chat already uses between its own turns, so the boundary is unmistakable). Serialization lives in `serializeFolderExport()` / `FOLDER_EXPORT_SEPARATOR` (`export/markdownSerializer.ts`), sanitizes unsafe Markdown links like every other export, and keeps an empty folder from producing an empty file — the command reports that instead.
- **Folder collection is a pure function.** `collectFolderSessions()` (`export/exportCommands.ts`) walks the store's tree (never the rendered row), de-duplicates, skips chats that left the index, is circular-reference safe and sorts newest first.
- Guarded by `test/unit/folderExport.test.ts` (nested levels, subtree vs sibling folder, de-duplication, missing sessions, circular trees, no-map fallback) and by `test/e2e/markdownSerializer.test.ts` (separator constant, header/count, one rule between chats, per-turn rules untouched, SEC-9 sanitizing, empty list).

### Session reader — "Reveal in Explorer" link in the metadata header

- **The reader can take you to the chat's file.** The metadata header now ends with a **📂 Reveal in Explorer** link: clicking it opens the folder that holds the session's source file in the OS file explorer, with that file already selected. It mirrors the Sessions view's right-click action (`Chat Wizard: 📂 Reveal in Explorer`), which already existed. Because an archived session no longer has a source file, its ChatWizard archive copy is revealed instead — the reader link and the tree command now share one archive-aware handler in `extension.ts`, so the two can never drift apart.
- **The right-click action no longer disappears on status-tagged chats.** A session that carries a status gets a suffixed item context value (`session.open`, `session.pinned.revisit`, …), which the old exact-match `when` clause did not cover; the contribution now matches every session variant (`viewItem =~ /^session($|\.)/`) and still excludes folder rows.
- Guarded by `test/unit/sessionWebviewPanel.revealInExplorer.test.ts` (header markup and click wiring, delegation with the archived flag, a closed panel, the `revealFileInOS` fallback to the session's own path, and the context-menu `when` clause across plain / pinned / archived / status-suffixed items plus folder rows).

### Sessions view — Filter by Folder

- **The view can now follow your folders.** `Filter Sessions…` gained a **Folders…** entry with the two ways of choosing folders, and both write the same `SessionFilter.folderIds` / `folderName` criterion: **Folder name contains…** matches a term, case-insensitively, against every folder's **full path** (`git` keeps the chats of `Git` *and* `Git/Branching`), while **Select folders…** is a tickable QuickPick of every folder of **both** trees — your own and the auto-classified one — each row showing its path and session count. A folder always means the folder **and its subfolders**, the two halves narrow each other (AND), and the criterion composes with every other filter like any other.
- **Or tick the folders in the tree.** The new **checklist** icon in the Sessions title bar (`Chat Wizard: Select Folders to Filter…`) turns every folder row into a **checkbox**: tick one and the view keeps just that folder's chats, tick more and they are OR-ed, untick them all and the filter is gone. You do not have to open the menu first — the toggle switches the grouping to **Folder** when it was off — and because folder rows keep rendering while a folder filter is active, several folders can be ticked one after another. The extension owns the checkbox state (`manageCheckboxStateManually`), so ticking a parent does not silently tick its children; a folder filter already includes them.
- **Nothing is hidden from the view title.** The filter is named there (`⊘ folder:"git"`, or `⊘ folder:Git/Branching,Docs` — first three, then `+N`), it lights up `chatwizard.hasFilter`, it is removed by **Clear all filters** and by *Folders… → Clear folder filter*, and **moving a chat into (or out of) a filtered folder re-evaluates the result immediately** — the tree subscribes to both folder stores' `onDidChange`.
- The command is also reachable from `Chat Wizard: Filter & Sort… → Select Folders to Filter…`; it carries the `chatwizard.sessionGroupMode` `when` clause so the button only appears where folders are on screen.
- Guarded by `test/unit/sessionTreeFolderFilter.test.ts` (folder + subfolder matching, OR across folders, unfiled sessions hidden, path term, name+ticks combined, description/hasActiveFilter, checkbox states on/off, auto-classified folders, re-evaluation on move).

### Sessions view — Group by Context header metadata

- **The view title now describes the classification.** While **Group Sessions… → Context (auto-classified)** is active it reports how many **categories** (top-level topic folders) the shared classification has and how many folders **you** created in it with **Create Folder** / **Create Subfolder** — `128 sessions · updated ↓ · context (auto) · 6 categories · 2 user folders`. Empty folders you created count, singular/plural read correctly, and the numbers follow every classification run and every folder edit (`SessionTreeProvider.getContextTreeStats()`); before the tree exists the metadata is simply absent.

### Knowledge Base — category count in the header

- **The KB header says how many categories it has.** Next to the mode badge and the *Last updated* stamp the dashboard now shows `N categories` — derived from the same `allTypes` list the doughnut renders (`categoryCount` in the payload), so folders you created that hold no entries yet are counted, and the count stays in step with the chart. It renders in the sidebar view and in the popped-out editor tab alike (both share `KbDashboardPanel.getShellHtml()`), and it is blank while the KB is empty or still generating.

### Sessions view — Combine Chats

- **Several chats about one problem become one organised chat.** A new **git-merge** button in the Sessions title bar (`Chat Wizard: Combine Chats…`, also under `Chat Wizard: Session…`) takes the chats the view is currently showing — whatever `Filter Sessions…` left, **including a `Session contains…` query**, or the whole history when no filter is set — and asks the best available free model to merge them into a single Markdown chat. The merge is organised **by topic, not by source chat**: the same subject discussed in three chats becomes one section, commands / manifests / error messages / versions and the decisions behind them are quoted verbatim, duplicates and dead ends are dropped, contradictions are kept with a note of which chat said what, and the document closes with a **Next steps** section. It runs on the same free-model path KB classification and command descriptions already use (`analytics/freeModel` → free Copilot families in VS Code, the Cursor `agent` CLI as fallback) — no premium requests, no extra provider.
- **Exactly the filtered set, in view order.** The command reads the tree's own filtered list (`SessionTreeProvider.getVisibleSummaries()`), so it cannot drift from what is on screen: a filter on a Kubernetes error merges precisely those chats, newest first, and the count in the confirmation dialog is the count that gets merged. A run takes up to 30 chats; when the filter leaves more, the dialog says which ones are included.
- **Long filters still merge.** A transcript that does not fit one prompt is first reduced per chat (one condense request per chat), then the digests are merged; a chat whose reduction fails contributes its own truncated transcript instead of vanishing. Progress is reported in the notification (*Condensing chat 2 of 5…* → *Merging 5 chats…*) and the run is cancellable between requests.
- **No free model, still one document.** When no free model answers, the merge degrades to a deterministic document — every chat's turns under its own heading, with an explicit note and a `Source chats` list — instead of failing the command.
- **Nothing is overwritten.** The result opens as an **unsaved Markdown document** with **Open Preview** / **Save As…** actions; the source sessions, their tags, folders and bookmarks are untouched, and a `Source chats` footer keeps the merge traceable back to the chats it came from.
- Guarded by `test/unit/chatCombiner.test.ts` (prompts, single-request merge, condense-then-merge, failed reduction, deterministic fallback, cancellation, per-run chat cap, `Session → input` projection) and by a new title-bar assertion in `test/e2e/integration/lifecycle.test.ts`.

### Sessions view — "Session contains…" filter

- **Filter the Sessions view by what a chat actually said.** `Filter Sessions…` now has a second entry under *Title contains…*: **Session contains…** runs the existing full-text search across every message of every session (same index as `Chat Wizard: Search…`, same `/regex` syntax, same source and prompts/responses filters) and keeps only the sessions whose content matched. It is an ordinary filter from there on — the view title reports `⊘ contains:"your query"`, it composes with the title / date / source / tag / message-count filters, it drives `chatwizard.hasFilter` (so the title-bar indicator lights up), and it disappears with **Clear all filters**. An empty result set is still an *active* filter, so "nothing matched" shows an empty tree rather than every session.
- **The result list is a preview, and OK is the only accept gesture.** Because this entry point's purpose is to judge a query rather than to jump into a chat, the QuickPick runs in **filter mode**: rows still show the source icon, session title, workspace, date and the matching snippet (with the match highlighted), but they are read-only — clicking one or pressing Enter no longer opens a session — and a **✓ OK** button in the search box applies the search instead. A confirmation message reports how many sessions contain the query; clearing the query and pressing **✓ OK** removes the content filter. `Chat Wizard: Search…` itself is unchanged (results remain click-to-open, no OK button).
- **`SessionFilter` gained `content` + `contentSessionIds`** — the query text for the filter summary and the pre-computed set of matching session IDs, so the tree filters in O(1) per row instead of re-scanning message content on every refresh. The set is recomputed each time the filter entry is re-run, which is how newly indexed sessions join the result.
- Guarded by `test/e2e/searchPanelFilter.test.ts` (preview mapping, match-ID collection, and the engine → filter → tree path) and new content-filter cases in `test/e2e/integration/sessionTreeView.test.ts`.

### Build tooling — `build:install:*` starts from a clean slate

- **The dev install scripts now uninstall and purge instead of overwriting.** `npm run build:install:vscode` (and `build:install:cursor`) builds the VSIX as before, then **uninstalls** the installed `veverke.chatwizard`, **deletes every local ChatWizard file** and installs the fresh build — so a first-run bug can actually be reproduced locally. Removed state includes the knowledge-base classification data (`chatwizard-kb.json`), the shared classification, sidecar metadata (pins, titles, tags, notes, ratings), both folder trees, telemetry, the MCP token, the cloud-sync key/state, the session archive, **the downloaded `Xenova/all-MiniLM-L6-v2` model and its markers**, the per-workspace semantic embeddings, cached VSIX copies, and the shared SQLite databases (`chatwizard-cache.db`, `chatwizard-log-events.db`, `original-conversations/`) — including a custom `chatwizard.sharedCacheDir`. `vscode-host-runtime.json` is deliberately kept: `rebuild:native` reads it to compile `better-sqlite3` for the installed IDE's ABI, so purging it would break the *next* build.
- **Opt out per concern.** `-KeepSharedCache` keeps the SQLite databases (bookmarks/tags survive), `-KeepData` does a plain overwrite install, `-SkipUninstall` leaves the current installation alone. The purge is also available on its own as `npm run clean:data:vscode` / `clean:data:cursor`, with `-DryRun` to list every path and its size first.
- **Locked files are reported, not fatal.** Files held open by a running IDE cannot be deleted on Windows: the script warns up front, skips the live extension folder (its `better_sqlite3.node` stays locked), finishes the install, and asks for `npm run clean:data:<target>` afterwards. The CLI uninstall/install calls run in a background job with a timeout, because the VS Code CLI talks to the running window over IPC and can block for a long time (`--list-extensions` was observed to hang indefinitely) and used to wedge the terminal.

### Sessions view — Create Folder in the title bar

- **Create a folder without leaving the view.** The Sessions title bar now has a **new-folder** button, immediately left of the sort buttons. It creates a folder at the **root** of whichever tree the view is showing — your own *Group by Folder* tree, or the auto-classified tree when **Group by Context** is active — and, for your own tree, switches the view to *Group by Folder* so the new folder is visible. Subfolders stay on the folder context menu (**Create Subfolder**), and the same command remains available from the palette.

### One classification shared by the Knowledge Base and the automatic folder tree

- **Both views now show the same classification.** AI-keyword grouping used to exist twice — once for the KB pie chart, once for the new folder tree — so running one and then the other re-classified everything and could even disagree. The classification now lives in one place: a single shared store of per-chat labels (`chatwizard-classification.json`), materialised as **one folder tree** that both views render. **Whichever feature classifies first supplies the other one's starting state.** A KB generated before this state existed is imported automatically, so the folder tree starts from it instead of re-classifying.
- **The KB's classification is untouched by sharing.** The shared store only ever holds the **canonical** *proposal* labels — exactly what the KB has always produced (the same 2-level prompt, both label-consolidation passes, every category). `chatwizard-classification.json` is what makes classification incremental; the structure both views display is the folder tree built from it. That split is deliberate: a re-classification can re-derive the structure without ever asking the model again, and the user's edits (kept as amendments) win over the proposal.
- **Manual reorganisation now changes the Knowledge Base too (no view-local exceptions).** The auto-classified folder tree *is* the shared classification: the KB derives each entry's category / sub-category from the folder the chat sits in (`classificationStructure.applyFolderStructure`), so **creating, renaming, moving or deleting a folder — or moving a chat — in Group by Context is reflected in the KB immediately**, with no re-classification and no model call. Re-parenting a folder re-parents its sub-topics, a folder you just created shows up as an (empty) category, a deleted folder's chats move to **Unclassified** — the same bucket the tree shows as `(unclassified)` — and a chat you place by hand takes that folder's name in both views. The Sessions view follows every change through the store's new `FolderStore.onDidChange` signal, and so does the KB.
- **A running classification says so.** The Knowledge Base (and its dashboard) now shows a small **Classifying…** badge in the toolbar while a background run is in flight — non-blocking, debounced so short runs never flicker, and only re-renders the chart when the labels actually differ.
- **Same granularity in both views.** The tree's top-level folders are the KB chart's slices (`chatwizard.autoClassify.categoryCount` defaults to `0` = no cap; a positive value folds the smallest topics into *Other*, and since both views render the same tree that cap now shapes both), and its nesting is `topic → sub-topic` (`chatwizard.autoClassify.maxDepth` `1`–`2`). Sub-folders you add by hand may nest deeper; the KB then shows the deeper path as a single sub-topic (`Sub / Sub-sub`), so nothing is lost.
- **Only new and updated chats are ever classified.** `classifySessionsShared` keeps a content fingerprint per chat (`updatedAt` + message count): unchanged chats are reused from the shared store, edited/new chats go to the model, and the label-consolidation passes run only when new labels appeared. The KB's *Generate Knowledge Base* and the background worker both go through it, so a periodic run costs nothing when nothing changed.
- **The whole chat history organises itself into folders.** A background worker materialises the shared classification as a real folder tree — **topic → sub-topic**, the same granularity as the KB pie chart — and exposes it as a new **Group by Context (auto-classified)** mode in the Sessions view (Group Sessions…). There is **no "Auto-Classify" button**: the tree is a view of the shared classification, built in the background on a relaxed **10-minute** interval (configurable) and refreshed as soon as either feature updates the classification.
- **Your folder amendments stick — and are shared.** In **Group by Context**, every folder action edits the classification's tree: **Create Folder**, **Create Subfolder**, **Rename Folder**, **Delete Folder**, **Move Session to Folder…**, **Add Session to Folder** and drag-and-drop. Those edits are merged back on every re-classification — a renamed folder keeps its name, a folder you created by hand is kept, a folder you dragged elsewhere stays there, a session you moved stays where you put it, and a folder you deleted is **not** recreated. Because there is one classification, the Knowledge Base renders the amended structure too (it is the same tree, not a projection). The manual folder tree (`Group by Folder`) is never touched by the classifier.
- **Two independent trees.** The auto-classified tree lives in its own store (`chatwizard-auto-folders.json`), so background rebuilds cannot move, rename or delete the folders you create yourself, and a chat can appear in both. Auto folders are distinct (own icon, *auto* badge/tooltip); folder IDs are reused for unchanged name paths, so expansion state survives a re-classification.
- **`Move Session to Folder…` becomes "Release to auto-classification"** inside the auto view: it drops your manual placement and puts the chat back where the classification placed it. **`(unclassified)`** collects chats the classification has not placed (new since the last run, or released/deleted out of a folder) so nothing disappears from the view; dropping a chat there releases its placement too.
- **Reusable classifier component.** `src/analytics/chatSessionClassifier.ts` is the KB's classification pipeline lifted out verbatim: it takes a group/range of chats, asks for a topic + sub-topic per chat and consolidates the labels across the group. `kbEngine.buildKbEntries` delegates to it, so the KB and the tree share one code path — and, by construction, the same labels. The category cap (`enforceCategoryCount`) is exported as a *view projection* that callers apply to a copy when rendering.
- **Settings** — `chatwizard.autoClassify.enabled` (default `true`), `.intervalMinutes` (`10`), `.categoryCount` (`0` = no cap; `1`–`10` folds the smallest topics into *Other*, which both views show), `.maxDepth` (`2`). Changes take effect without a reload. Without a free model the tree is still built from the local embedding categories; when **neither** model can label anything the previous tree is kept (a later run retries) rather than flattening everything into a single *Other* folder.

### Shared "free model, best effort" component

- **One place now owns the free-model policy.** `src/analytics/freeModel.ts` exposes `askFreeModel()`, `peekFreeModelAnswer()`, `clearFreeModelCache()` and `isRateLimitedError()`: it wraps `llmClient.promptLlm()` (free Copilot family chain → Cursor `agent` CLI) with the behaviour every feature needs — lazy provider loading (nothing imported at activation), rate-limit retries with exponential backoff, an optional retry when an answer is unusable (`retryRejectedAnswers`), single-flight memoisation by `cacheKey` (including "no answer"), and a hard *never throw → return `null`* contract so callers keep their fallback.
- **KB classification now reuses it** — `classifySessionWithLlm`, `refineCategories` and `refineSubtypes` no longer carry their own retry loops: the three copies of `MAX_RATE_LIMIT_RETRIES` / `RATE_LIMIT_BASE_DELAY_MS` / `delay()` / `isRateLimitedError` are gone (the helper is re-exported from `kbLlmClassifier` for existing callers). KB still re-asks when a response does not parse — that now rides the same shared retry budget.
- **Command descriptions now reuse it** — `logs/commandPurpose.ts` dropped its private cache, in-flight map and dynamic import; it only supplies the prompt, the `cleanCommandPurpose()` sanitizer and the `cmd-purpose:` cache key (display-only, so it spends no retries).
- Guarded by `test/unit/freeModel.test.ts`: retry/backoff, permanent-failure short-circuit, rejected-answer policy, cache hits, concurrent single-flight, prefix-scoped clearing.

### Commands view — intent-aware command descriptions

- **A command's Description now says what it is *for*, not just that it ran.** Opening a row under **Terminal Commands** asks a **free** model (the existing `promptLlm` chain: free Copilot families in VS Code, the Cursor `agent` CLI as a fallback) for one sentence of intent — `rg "TOKEN" --glob "*.json" src` → *Searches JSON files under src for the TOKEN string* — and swaps it into the Description row in place, without re-rendering the page or losing scroll position. The whole statement sequence, the working directory, the shell and the exit code are sent, so a chained command is described as one intention.
- **Loaded only when needed.** The model provider is `await import()`ed the first time a command detail panel is opened — nothing is loaded at activation, and no request is made for non-command rows. Answers are cached per command + cwd + shell (concurrent opens share one call), so re-opening a row is instant.
- **The Description fills in visibly.** The row paints **Loading…** (muted, with a pulsing dot) the moment a command row is opened and is swapped in place for the model's sentence when it lands, so the ~1–2 s wait is no longer a silent gap. When no free model is available or the answer is unusable, the original heuristic sentence is put back — the placeholder never sticks. A row whose answer is already settled (including "no model") renders its final text immediately on re-open.
- **No model, no change.** When no free model is available, the request fails or the answer is unusable, the existing heuristic sentence stays exactly as before.
- **Command input is one statement per line.** `cd repo && npm install; npm test || echo failed` renders as four lines with the separators kept, so the block stays copy-pasteable; **▶ Run in Terminal** still runs the original, untouched command. Quoted separators (`git commit -m "fix: a; b"`), pipelines and compound statements (`for …; do …; done`) are not split.
- **Fixed: the detail webview's script was being blocked.** `script-src 'nonce-…'` never matches in a VS Code webview — the host re-serialises the markup through `DOMParser` + `outerHTML`, which strips nonce values. The page's inline script was therefore dead, so the model-derived Description was never shown and **Copy**, **▶ Run in Terminal**, **Open Session**, **Visual Diff**, diff tinting and the file-history panel's row clicks / column sorting did nothing. The panel now uses `script-src 'unsafe-inline'` like every other ChatWizard surface, and posts a `ready` handshake so the host proves the script ran and queues the Description until the page can accept it (visible in the **Chat Wizard** output channel as `[EventDetail] detail webview script is live` / `description updated: …`).
- **Fixed: the page's inline script did not even parse.** `src/webview/cwTheme.ts` → `syntaxHighlighterJs()` emitted `code.indexOf('\n', i)` and `code[j] === '\'`: those escapes were written **singly** inside the template literal that generates the script, so the page received a raw newline inside a string and an unterminated `'\'`. V8 rejected the whole `<script>` block (*Invalid or unexpected token*), which meant `acquireVsCodeApi()`, the `ready` handshake and the Description patcher never ran — the missing piece after the CSP fix. Escapes are now doubled (backslash comparison uses `charCodeAt(j) === 92`), and both `test/e2e/cwTheme.test.ts` and `test/unit/logEventWebview.test.ts` compile the emitted script with `new Function(...)` so this fails the build instead of the UI.

### Session reader — per-response Commands chip

- **Every response that triggered agent actions now says so.** A collapsed **Commands** chip follows the reply whose turn ran shell / Git commands, invoked LLM tools or changed files; its summary reads like *2 git cmds · 4 terminal cmds · 3 tool calls*, plus *N failed* when something broke. Clicking the chip expands a tree that mirrors the Commands view sections — **Git Commands**, **Terminal Commands**, **LLM Tool Calls**, **File Changes** and **Errors** — with one row per action (command text + exit badge, `tool [target]` + outcome, file path + `+A −R`, error message).
- **The Commands data now lives inside the conversation.** No sidebar trip is needed to answer "what did this reply actually run?": the chip is built from the same watch-logs store (`LogService`), so it stays in sync with the Commands view and updates live while an agent is still working.
- **Rows open the full details.** Clicking (or pressing Enter on) a chip row opens the same detail webview / visual diff editor the Commands view opens for that event.
- **Correlation without guesswork.** Events are attached to a response by timestamp when the source records message times, by the user-prompt turn (`messageIndex`) added to the Cline / Roo Code and Aider adapters, or by the raw transcript index for Windsurf; events that cannot be correlated are dropped instead of being shown under the wrong reply. Paired patch + diff events render once (the diff), like the Diff Explorer.

### Session reader — clickable links

- **Bare URLs become links.** `http://…`, `https://…` and scheme-less `www.…` addresses written in a prompt or a response are rendered as anchors instead of plain text, so they open in the default browser like any Markdown link. `www.…` links get an explicit `https://` scheme, and `<https://…>` angle-bracket autolinks lose their brackets.
- **The address stays intact.** Sentence punctuation that follows a URL stays outside the link (`see http://example.com.`), balanced parentheses are kept (`…/wiki/Foo_(bar)`) while an unbalanced closing paren is dropped, and query strings keep their `&` separators.
- **No double-linking.** `[label](url)` Markdown links keep their label formatting and their URL is not auto-linked a second time; URLs inside inline code and fenced code blocks stay verbatim.

### Entities — URIs

- **New `Uris` entity type.** The regex entity pass now collects absolute URIs (`http://…`, `https://…`, `www.…`) from the conversation, de-duplicated case-insensitively and capped at 30, with trailing sentence punctuation / Markdown emphasis trimmed off. They show up in the reader's **Entities → Uris** dropdown (picking one searches the transcript, like any other entity) and in `chatwizard_search` via `entityType: "uris"`.
- The extraction cache invalidates itself (`ENTITIES_VERSION` 4), so existing sessions gain the new entity type on the next background pass.

### Session reader — remove turns from a conversation

- **Select a turn, delete it.** Clicking a prompt or a response in the reader now selects it (focus outline) and reveals a **⊗ remove** button in the turn header; right-clicking a turn opens a context menu whose **Remove turn from conversation** item does the same thing. `Esc` or a click outside the turns clears the selection.
- **Persisted in the chat database.** Removals are written to a new `removed_turns` table in `chatwizard-cache.db` (cache schema v2 — the upgrade is additive, no re-parse needed) together with the turn's full payload. The `messages` row is kept and flagged, so message indices stay stable: bookmarks, annotations and code blocks keep pointing at the right turns. The bookmark / note attached to the removed turn itself is dropped.
- **The conversation notes what was removed.** The reader header shows *Removed: N turns* and, only when something was removed, an **original full conversation** link.
- **Original full conversation.** That link rebuilds the complete chat — every removed turn included — from the chat DB, writes it to `<shared cache folder>/original-conversations/<title>-<id>.md` and opens it in a text editor. Because the payload is archived, the original survives re-parsing, restarts, source-file pruning and even a turn vanishing from the source file.
- **Removed turns stop leaking everywhere else.** They are excluded from the reader, the FTS index and search results (plain, regex and snippet paths), the semantic index, the Prompt Library, the Code Blocks panel, `SessionIndex.search()`, and the *User Requests* count; the "Response not available" placeholder is suppressed when the reply was removed rather than lost.
- Only offered when the persistent cache is available (`chatwizard.enablePersistentCache`, VS Code) — otherwise the remove affordances are hidden because the removal could not be persisted.

### Session reader — load the whole transcript

- **New "Load all messages" button at the top of the reader.** Long sessions still open with the first 50 messages only, but the sticky toolbar now carries a *Load all messages* button that streams the entire transcript in 20-message batches. It shows a spinner and a *Loading all messages…* label while running, hides the per-batch *Load more messages…* button (which would only append the same ranges), and disappears once nothing is left to load.
- **Search now covers the whole conversation.** Pressing `Ctrl+F`, typing in the search box, picking an entity from the Entities row, or opening a session from search results before the transcript is fully loaded now triggers the full load automatically and re-runs the query as soon as the last batch lands — previously the match counter and the ▲/▼ navigation silently only saw the initially rendered excerpt. The counter shows *Loading all messages…* until the final result set is known.
- **No duplicated messages.** Batch appends wait for the initial window stream to finish (`streamInFlight`, cleared only by the stream that owns the current `streamVersion`), and stale load requests are dropped when the panel is re-rendered mid-load.
- **Bulk batches stay cheap.** Load-all batches skip the per-batch whole-document role-filter / bookmark passes (applied once at the end) and filter only the incoming nodes, so a 1000-message load does not rescan the whole DOM 50 times.

### Copilot agent-host — chat titles

- **Fixed: a chat whose title is stored as a YAML block scalar showed `|-` instead of its title.** Copilot writes `name: |-` (or `|`, `|+`, `>`, `>-`, `>+`) followed by an indented multi-line prompt for auto-titled chats — which is how child chats created from a parent session are stored — and `workspace.yaml` was parsed with a flat `key: value` regex, so the title became the block-scalar header. Block scalars are now parsed (indentation, literal/folded style, chomping) and the title resolves to the chat's first line, falling back to the first user turn when the block is empty.
- **Fixed: double-quoted titles showed raw `\r\n` escapes.** Newer Copilot builds write `name: "line one\r\nline two"`; quoted scalars are now unescaped per YAML (`\n`, `\r`, `\t`, `\"`, `\\`, `\xNN`, `\uNNNN`), so the tree shows the real first line instead of the escape text.

### Session scope — Copilot agent-host chats no longer leak across workspaces

- **Fixed: chats opened in another workspace still appeared in the Sessions view.** VS Code 1.146+/Copilot Chat 1.0+ keeps every chat in the machine-global `~/.copilot/session-state`, and every chat shares the synthetic `copilot-agent` workspace id. That id was treated as "always in scope", so chats whose `workspace.yaml` `cwd` was a different repository (e.g. `C:\src\selling` while working in `C:\src\_\ChatWizard`) were listed by this window. Agent-host chats are now **path-scoped** by their `cwd` — the same open-folder rule Cline 4.x / Roo Code / Aider already used — in all four ingestion paths: the batch collector, the SQLite cache restore, the live file watcher and the archive restore.
- **Fixed: archive restore used a third, diverging copy of the scope rule.** It compared `workspaceId` against the selected ids for Claude (whose `workspaceId` is the *session* id, not the project directory) and never applied the path rule to Copilot agent chats, so archived sessions could be either wrongly restored or wrongly dropped. The archive path now calls the shared `isSessionInScope` helper.
- Copilot *legacy* per-workspace chats (`workspaceStorage/<hash>/chatSessions/*.jsonl`) stay id-scoped; only the global agent-host chats are path-scoped.

### Session reader — entity dropdowns

- **Fixed: plain uppercase words were classified as errors.** The error extractor used a catch-all `E[A-Z_]{2,}` pattern, so any all-caps token starting with `E` — e.g. `ENTITIES`, `ERROR` — landed in the **Errors** dropdown. Errors are now derived from precise patterns only: named exceptions (`TypeError: …`, `JsonWebTokenError`), structured codes (`SQLITE_*`, `ERR_*`, `EAI_*`, known Node/OS errno codes such as `ENOENT`), and HTTP 4xx/5xx statuses with their canonical reason phrase (`403 Forbidden` — but not `503 employees`). The extractor version was bumped so cached false positives are re-extracted.
- **Entities row is always visible.** The collapsible *Entities* section became a single always-visible row — `Entities [type] [entity]` — with compact, VS Code-themed dropdowns sized to match the surrounding text.
- **Entities are filterable.** The reader shows two dropdowns: **Type** (Files, Functions, Errors, Decisions, plus the LLM sub-types Frameworks, APIs, Concepts, Tools, Languages — sorted alphabetically, only types that have values) and **Entity** (the values of the selected type, sorted alphabetically and de-duplicated).
- **Semantic entities are split by sub-type and cleaned.** LLM output such as `[tool] Docker` or `[language] TypeScript` used to be lumped under *Concepts* and displayed (and searched) with its `[type]` marker. Each sub-type is now its own entity type (unknown prefixes become their own pluralized type) and the marker is stripped from the values, so the search matches the conversation text.
- **Selecting an entity searches for it.** Picking a value in the second dropdown fills the search box with that value and runs the search, scrolling the reader to the first occurrence of the file / function / error / decision / concept / tool / language / framework / API.
- Grouping and sorting moved into `src/views/sessionEntities.ts` (pure, unit-tested); the pre-sorted groups are shipped to the webview as `entityGroups` instead of the raw `entities` object.
---

## [1.7.2] - 2026-11-18

### Commands panel — LLM Tool Calls

- **New `LLM Tool Calls` section inside the Commands panel.** Where *Terminal Commands* shows what the agent ran in a shell, this section shows what it *invoked*: reading a file (`view` / `read_file`), searching the codebase, asking a question, editing an image — each structured tool call captured from GitHub Copilot agent-host logs and Cline / Roo Code task logs.
- **Readable rows.** The label is `toolName [identifying argument]` (`view [src/extension.ts]`, `powershell [npm test]`), so a list of identical tool names stays navigable. Rows are grouped per session like the other sections and share the same filter bar (free text, agent, failures only) and workspace scope.
- **Details and actions.** Clicking a row opens the shared details window with a plain-English description, the JSON arguments as *Input* and the captured result as *Output*; context-menu actions copy the call, open the owning session, or show full details. New commands: `Chat Wizard: Show LLM Tool Calls`, `Refresh LLM Tool Calls`, `Copy Tool Call`, `Open Tool Call Session`, `Show Tool Call Details`.
- **Tool-call events also appear in the Unified Timeline**, labelled the same way, so a command → file read → patch sequence reads in true chronological order.

### Tests & tooling

- Adds unit coverage for the Commands sub-views (`commandsViewProvider`, `diffExplorerProvider`, `executedCommandsProvider`, `logEventWebview`, `logFilters`, `logStats`, `unifiedTimelineProvider`) and a coverage gate in the build.

---

## [1.7.1] - 2026-11-18

### Did You Know nudge — interval default

- The squirrel nudge now defaults to a calm **600 seconds (10 minutes)** between tips and is configurable with `chatwizard.didYouKnowInterval` (`0` disables it). Tips are read from the user-guide headings and clicking one opens the matching section.



### Semantic search — blocked-network downloads and graceful degradation

- **Fixed: "Downloading AI model…" could hang forever.** When the model failed to load, the inference worker reported the error without an id, so the parent never settled its init promise and the progress notification stayed on screen indefinitely (log: `Worker error: TypeError: fetch failed`). Init failures now reject through a dedicated `init_error` message, with a parent-side timeout as a backstop.
- **Fixed: retry loop on every start.** A failed download never wrote the model-ready marker, so every VS Code start re-showed the consent dialog, the download notification and an error. Failures are now recorded (`models/.chatwizard-model-failed`); the next start retries silently and does not repeat the notification for 24 h.
- **Model downloads are now performed by Chat Wizard, not the model runtime.** Files are streamed to `*.partial`, verified (size + SHA-256 from `manifest.json`, JSON parse, ONNX sanity checks) and atomically renamed, so a proxy's HTML block page can no longer poison the cache. Sources are tried in order: configured local folder → previously downloaded folder → mirror host / `HF_ENDPOINT` → official Hub → Chat Wizard GitHub release asset. `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` (with `CONNECT` tunnelling and basic auth) are honoured.
- **TLS-inspecting corporate proxies now work without configuration.** Node ignores the operating system trust store, which is why a re-signed connection surfaced as an opaque `fetch failed`. The downloader merges Node's bundled roots with the OS store (`tls.getCACertificates('system')`, following VS Code's `http.systemCertificates`) and with `NODE_EXTRA_CA_CERTS`; certificate verification stays enabled. The output channel logs the effective trust store (`TLS trust: 159 CA certificate(s) — Node bundled (118) + OS store (85) + extra (0)`).
- **transformers.js now loads strictly from disk** (`allowRemoteModels = false`), so `fetch failed` cannot occur during embedding and the extension never makes a network call after the model is present.
- **Graceful degradation:** if the model cannot be obtained, semantic search is disabled for the session and the user gets a single actionable notification — *Fix Model Source… / Retry / Disable* — while keyword search, the session tree, analytics and the MCP keyword tools keep working. `ISemanticIndexer.modelLoadError` lets the UI explain the state instead of showing "still loading model…".
- **New settings:** `chatwizard.semanticModelPath` (local model folder, fully offline) and `chatwizard.semanticModelMirror` (e.g. `https://hf-mirror.com` for networks that block huggingface.co).
- **New commands:** `Chat Wizard: Configure AI Model Source…`, `Chat Wizard: Retry Loading the AI Model`, `Chat Wizard: Reset AI Model Cache`.
- **New workflow:** `.github/workflows/model-assets.yml` downloads the model, verifies it and publishes the 4 files plus `manifest.json` as release assets on a configurable tag (default `semantic-model-v1`) — every input has a default, so one click produces a complete asset set. `scripts/prepare-model-assets.ts` does the same locally and reuses the production downloader. `scripts/hash-model-assets.mjs` writes the same `manifest.json` from files you already have (no network), for internal file servers and hand-made release assets.
- **Troubleshooting guide:** semantic-model downloads documented end to end (symptoms → log lines → fixes, including the `NODE_EXTRA_CA_CERTS` fix for TLS-inspecting proxies, mirror hosts and offline model folders).
- **Docs corrected:** the Semantic Search settings tables now state the shipped default (`chatwizard.enableSemanticSearch` = `true`); earlier tables said `false`. The troubleshooting guide's sample log output matches the real `[Semantic …]` prefixes.
- **Diagnostic logging:** the output channel now shows the full model lifecycle with a stable `[Semantic …]` prefix — source options, which source was tried (and why one failed), per-file verification results, download size/duration, the effective transformers.js configuration (`allowRemoteModels=false`, model folder, ONNX file), worker start-up time, and two unambiguous markers: `AI model loaded successfully.` and `Semantic search is ACTIVE — N vector(s) indexed`. Failures log the classification (`blocked`/`proxy`/`not-found`/`corrupt`/`timeout`/`local-incomplete`) plus copy-pasteable guidance.

---

## [1.7.0] - 2026-11-15

### Commands panel — watch agent logs (Phases 1–3)

- **New `Commands` panel** in the sidebar, dedicated to what the agent *did* rather than what it said. It nests three sections and reuses the session cache folder for its event store:
  - **Terminal Commands** — every shell / git / build / test command, newest first, grouped per session, with exit badges, copy, open-session and **Run in Terminal** actions.
  - **Unified Timeline** — commands, file operations, diffs, errors and planner steps interleaved as they actually happened, with a kind filter (failures, diffs, commands…).
  - **Diff Explorer** — every changed file listed alphabetically, expanding newest-first into `create` / `diff` / `move` / `rename` / delete operations; each change opens in VS Code's **native diff editor** (`Open Visual Diff`), plus `Open Patch`, `Copy Change` and `Open File`.
- **Sources:** GitHub Copilot `chatSessions/*.jsonl` (`toolInvocationSerialized`, `textEditGroup`, terminal notifications with exit codes) and Copilot agent-host `events.jsonl`; Cline / Roo Code `ui_messages.json` (`say:'command'`, `command_output`, `editedExistingFile` SEARCH/REPLACE diffs, errors, plan steps); Aider `.aider.chat.history.md` (`> !cmd`, `/run`, `/test`, `/lint`, `Applied edit to …`); Windsurf `cascade.sessionData` (structured tool calls, or shell blocks marked *derived*).
- **One filter bar for every section** — free-text search (command text, cwd, output, paths, diff text, tool names/arguments, errors, descriptions, agent, workspace), filter by agent, *Show Failures Only*, timeline kind filter and *Clear All Filters*. Active filters are reflected in the row summaries (`12 commands · 2 failed · filtered`).
- **Shared details window** — one reused webview with a plain-English description, input and output, instead of a new tab per click.
- **`Chat Wizard: Show Agent Log Stats`** — totals (events, commands, failed commands, failures, errors, diffs, ± lines), command success rate, and per-agent / per-session breakdowns.
- **Workspace-scoped** — the event store is machine-wide, but the panel only shows events for the folder(s) open in the current window, and follows `Add Folder to Workspace` immediately. Sub-views start collapsed and are nested under **Commands**.

### New storage layouts — Copilot agent-host and Cline 4.x

- **GitHub Copilot agent-host chats.** VS Code 1.146+ / Copilot Chat 1.0+ keeps chats in `<COPILOT_HOME || ~/.copilot>/session-state/<id>/` (`workspace.yaml` + `events.jsonl`) instead of per-workspace `chatSessions/*.jsonl`. Both layouts are indexed, including live updates while a chat runs, and `tool.execution_start` / `tool.execution_complete` are replayed into command, diff and error rows.
- **Machine-global chats are path-scoped.** Because `session-state` is shared by every workspace, agent-host chats are scoped by the `cwd` recorded in `workspace.yaml`; chats from another repository no longer appear in the current window. Legacy `workspaceStorage/<hash>/chatSessions` chats stay scoped by workspace id.
- **Cline 4.x sessions.** Cline moved its history to `~/.cline/data/sessions/<id>/` (`<id>.json` + `<id>.messages.json`), overridable with `CLINE_DATA_DIR` / `CLINE_DIR`. Those sessions are indexed alongside the legacy `tasks/<id>/` folders, with live updates, and their `tool_use` / `tool_result` parts are normalized into commands, file operations and diffs.

### Indexing & performance

- **Incremental embeddings** (community fix, #66) — only new and changed chats are embedded instead of rebuilding the whole semantic index.
- **Changed chats are re-indexed after a window reload** instead of being served stale from the cache.
- **Workspace filtering fixes** — newly created chats are no longer missed, and per-workspace scoping is applied consistently across cache restore, watchers and archive restore.
- **SQLite access hardened** — the native `better-sqlite3` path is used when its ABI matches the host Electron, with an automatic **sql.js (WASM)** fallback; the WASM asset is resolved from any extension layout and validated before use.
- **Shared cache directory** (`chatwizard.sharedCacheDir`) lets VS Code, Cursor and Windsurf instances converge on one cache, sidecar metadata, log-event store and archive.

### Build & quality

- Standardized build pipeline (native-module rebuild script with Electron ABI detection), coverage reporting in CI, and a new installation troubleshooting guide for native-module / SQLite issues.
- Command palette categories were extended so the growing command list stays browsable.

---


## [1.6.0] - 2026-08-13

### Knowledge Base (Feature 23)

> **Note:** KB generation requires a populated session index — run `ChatWizard: Generate Knowledge Base` from the KB dashboard panel after the extension has fully loaded.

- **`ChatWizard: Generate Knowledge Base`** — classifies all indexed sessions into Decision / Learning / Pattern / Gotcha / Architecture types using local heuristics (no LLM call). Clusters by tag (primary) and embedding similarity (fallback). Generates a structured knowledge-base dashboard with doughnut chart, drill-down table, and export.
- **KB dashboard webview** — sidebar and full-panel views showing per-type distribution, drill-down into individual entries, and a Generate / Regenerate button.
- **Two-tier classifier** — heuristic-based (`KbClassifier`) as the primary engine, with an LLM-based fallback (`KbLlmClassifier`) for sessions where heuristics are inconclusive. Configurable via `chatwizard.kb.useLlmFallback` (default: `true`).
- **Markdown export** (`KbExporter`) — KB entries are emitted as Obsidian-compatible Markdown with YAML frontmatter, per-chapter organization, and a `locked: true` flag to preserve user edits on re-generation. Incremental runs append new entries; existing locked entries are never overwritten.
- **`@chatwizard /generateKB`** slash command — triggers KB generation from the chat panel.
- **Auto-classify on startup** — a background job runs classification after the initial batch of sessions is loaded, so the KB dashboard is populated without manual action.

### SQLite Persistent Cache (Feature 24)

- **`chatwizard.enablePersistentCache`** setting (default: `true`) — replaces the purely in-memory session index with a local SQLite store (`chatwizard-cache.db`). Sessions are parsed once; all subsequent startups load from the cache, dramatically reducing cold-start latency for power users (10K+ sessions).
- **FTS5 full-text search** — ranked BM25 search via SQLite FTS5 virtual table replaces the in-memory substring scan with relevance-ranked results, at zero additional code.
- **Incremental parsing** — byte-offset-aware JSONL parsing only re-reads changed files; unchanged sessions load from cache in under 200ms.
- **`chatwizard.sharedCacheDir`** setting — share the SQLite cache across IDEs (VS Code, Cursor, Windsurf) by pointing to a common directory outside any single IDE's app-data.
- **Cache health diagnostics** — structured logging of cache hit rates, session counts, and schema version at startup. A corrupt DB is silently discarded; the extension falls back to full re-parse without crashing.
- Cache-backed archive restoration and cloud sync both automatically use the cached session index.

### Workspace Digest / Standup Reports (Feature 26)

- **`ChatWizard: Generate Digest`** command — produces a copy-pasteable standup or PR description from your session timeline. Supports three time windows: Today, This Week, and This Sprint.
- **Sidecar summary integration** — AI-generated session summaries (Feature 18) are included in the digest output when available, providing richer, more contextual daily reports.
- Output opens in a new editor tab as Markdown; ready to paste into Slack, Jira, or GitHub PR descriptions.

### Session Status, Bookmarks, Annotations & Linking (Features 28–31)

- **Session Status lifecycle** — right-click any session → **Set Session Status** to mark it as `Open`, `Resolved`, or `Revisit`. Status badges appear inline in the session tree. The **Filter Sessions…** dialog includes a "Filter by Status" option.
- **Bookmarks** (`Feature 29`) — mark specific messages within a session for quick navigation. Right-click → **Add Bookmark** (with optional note). Session reader scrolls to and highlights bookmarked messages.
- **Inline Annotations** (`Feature 30`) — attach a personal note to any session (`ChatWizard: Add Annotation` / `Remove Annotation`). Annotations are stored in sidecar metadata and displayed in the session reader.
- **Session Linking** (`Feature 31`) — explicitly link two sessions (bidirectional) to create a conversation graph. Right-click → **Link Session** shows a QuickPick of all indexed sessions. Linked sessions are surfaced in the session reader header for forward/backward navigation.
- **Response Rating** (`Feature 32`) — per-response thumbs-up/thumbs-down stored in sidecar metadata. Search results can be filtered to only highly-rated responses.

### Duplicate & Related Session Detection (Feature 33)

- **`DuplicateDetector`** — detects when the same conversation was split across sessions (e.g. Claude vs. Cursor for the same task). Uses TF-IDF content similarity (threshold: 0.7 cosine) and metadata heuristics (same title prefix, same start time window).
- Duplicates are flagged in the session tree with a `· duplicate` badge. The analytics panel excludes duplicates from session counts for more accurate metrics.

### Outcome / Follow-Up Tracking (Feature 34)

- **Action item extraction** (`ActionItemExtractor`, `ActionItemLlmExtractor`) — after session indexing, a background job scans session content for action items, decisions, and follow-up tasks using keyword heuristics and an optional LLM pass.
- **`ActionItemVerifier`** — LLM-based verification pass checks whether extracted action items are genuine (no false positives from code blocks or documentation text).
- Action items appear in the session reader as a collapsible "Action Items" section with checkbox state persisted in sidecar metadata.

### Session Sharing (Feature 36)

- **`ChatWizard: Share Session`** — export any session as a standalone HTML bundle. The HTML file is fully self-contained (inline CSS, no external dependencies) and renders the full conversation with source badges, tags, and annotations — no ChatWizard installation required for the recipient.
- Accessible via right-click → **Share Session** on any tree item, or the Command Palette with a session ID prompt.

### Session Retention Controls (Feature 43)

- **`chatwizard.sessionRetentionDays`** — suppress sessions older than N days from all surfaces (tree, search, analytics) without deleting source files. Default: `0` (no limit).
- **`chatwizard.semanticIndexMaxAgeDays`** — exclude old sessions from the semantic search index only (keeps the embedding vector store lean). Default: `365` days.
- Both settings take effect on next reload; pruning runs at startup and applies to all loaded sessions.

### REST API Server (Feature 44)

- **`chatwizard.restApi.enabled`** setting (default: `false`) — exposes a read-only REST API on a configurable port (`chatwizard.restApi.port`, default `6790`), independent of the MCP server. Enables external scripts, dashboards, and CI/CD to query the session index without VS Code being open.
- **Swagger UI** — enabled via `chatwizard.restApi.enableDocs` (default: `true`). Browse and test all endpoints at `http://localhost:{port}/docs/`.
- Endpoints: `GET /sessions` (list with pagination), `GET /sessions/:id`, `GET /sources`, `GET /stats`, `GET /search?q=…`, `GET /health`.
- Uses the same bearer token as the MCP server for authentication.

### Cloud Sync (Feature 27)

- **`chatwizard.cloudSync.enabled`** setting (default: `false`) — optional encrypted sync of the session index to the user's own cloud backend. Key is derived locally; the cloud provider never sees plaintext session content.
- **`chatwizard.cloudSync.type`** — supports `gist` (GitHub Gist) backend. Additional backends can be added by implementing the `CloudBackend` interface.
- **DB backup sync** — the SQLite cache DB is also backed up to the same cloud backend, providing a full restoration point.
- API key stored in VS Code `SecretStorage` — never in `settings.json`.

### Folder Organisation

- **`ChatWizard: Create Folder`** — create named folders to organize sessions into a custom hierarchy. Supports subfolders and drag-and-drop assignment.
- **`Group by Folder` mode** — a new group mode in the Sessions panel toolbar that organizes sessions by their folder assignment. Sessions not assigned to any folder appear under `(uncategorized)`.
- **Drag-and-drop** — drag sessions onto folders to assign them; drag folders into other folders to create nested hierarchies. Context menu commands: Rename Folder, Delete Folder (sessions move to uncategorized), Move Session to Folder.
- Persisted to `chatwizard-folders.json` in `globalStorageUri`; survives window reloads and shares between VS Code and compatible IDEs.

### Command Palette Groups

- Five top-level category commands declutter the `Ctrl+Shift+P` palette: **Sessions**, **Search & Discovery**, **Analytics & KB**, **Export**, and **Server**. Each opens a QuickPick sub-menu that delegates to the underlying leaf command.
- All leaf commands remain fully accessible via toolbar buttons, context menus, and keyboard shortcuts — only the flat command palette is condensed.
- Contributed via `src/commands/paletteCommands.ts` and `src/commands/paletteCommandsData.ts`.

### "Did You Know" Nudge

- The squirrel mascot (`BrandingStatusBarItem`) now cycles through section headings from `docs/user-guide.md` at a configurable interval (`chatwizard.didYouKnowInterval`, default 600 seconds).
- Clicking the nudge opens the corresponding section in the user guide. The nudge list deduplicates headings and skips TOC entries.
- Configurable via `chatwizard.didYouKnowEnabled` (default: `true`).

### Cross-Instance Embedding Safety

- A global lock file (`semantic-embeddings.lock`) in `globalStorageUri` serializes bulk embedding across multiple VS Code instances. Prevents two windows from simultaneously rebuilding the same embedding file and corrupting the vector store.
- Lock timeout: 30 seconds. If another instance holds the lock, the second instance skips the bulk rebuild and uses the existing embeddings.

### Performance & Robustness

- **Faster embedding vector loading** — the `SemanticIndexer` now loads pre-built embedding files directly from disk instead of re-indexing on every startup. Cache-hit path completes in under 500ms for 5K+ sessions.
- **Disappearing-chat fix** — file-watcher notifications are now debounced at the file-system level, preventing transient rename/create events from removing sessions from the index.
- **Coverage gate** — CI enforces ≥90% line coverage across all modules. Several uncovered paths were brought up to threshold.
- **Code quality** — 5 Copilot PR review recommendation batches applied across scalability, archive, tagging, and KB subsystems.

---

## [1.5.0] - 2026-05-25

### Three new AI tool sources

- **Continue.dev support** — indexes conversations stored by the Continue.dev extension at `~/.continue/sessions/` (all platforms). Configurable via `chatwizard.indexContinue` / `chatwizard.continueStoragePath`.
- **Amazon Q Developer support** — indexes Amazon Q Developer chat sessions. Platform-aware path discovery for Windows, macOS, and Linux. Configurable via `chatwizard.indexAmazonQ` / `chatwizard.amazonQStoragePath`.
- **Gemini Code Assist support** — indexes conversations from the Google Gemini Code Assist VS Code extension. Fully distinct from the existing Antigravity source; path discrimination prevents cross-contamination. Configurable via `chatwizard.indexGeminiCodeAssist` / `chatwizard.geminiCodeAssistStoragePath`.
- All three new sources participate fully in full-text search, prompt library, code block extraction, analytics, model usage, timeline, source filtering, session archive, and the MCP server.

### Chronicle Phase 3 — File-Centric History

- **File History status bar** — when Chronicle data is populated, the status bar shows `$(comment) N sessions` for the active file. The item is hidden when the file has no history. Clicking it opens the new **File History panel** listing sessions that touched the file with dates, source badges, and summaries.
- **File History CodeLens** — a `$(history) N ChatWizard sessions touched this file` lens at the top of files with Chronicle history. Gated behind `chatwizard.codeLens.enabled` (default: `true`).
- **Explorer context menu** — right-click any file → **ChatWizard: Show File History** opens the File History panel. Also available from the editor tab context menu.
- **`chatwizard_sessions_for_file` MCP tool** — new MCP tool returning sessions that touched a given file; accepts both absolute paths and workspace-relative paths.
- **Path normalisation utility** (`pathNormaliser.ts`) — handles Windows drive letters, mixed slash styles, and trailing slashes; shared by the status bar, CodeLens, and MCP tool.

### Chronicle Phase 4 — Branch & Work Item Grouping

- **By Branch / By Work Item group modes** — the Sessions panel toolbar now includes two additional group-by modes alongside the existing date grouping. Sessions with no branch are grouped under `(no branch)`; unmatched sessions under `(unassigned)`.
- **`chatwizard.workItemPattern`** setting — configure a regex to extract work-item IDs from branch names and commit messages (e.g. `[A-Z]+-\d+` for Jira, `AB#\d+` for Azure DevOps, `#\d+` for GitHub Issues). Invalid regex values surface a warning notification without crashing.
- **`chatwizard_sessions_for_branch` MCP tool** — returns sessions on a specific git branch (case-insensitive match).
- **`chatwizard_sessions_for_work_item` MCP tool** — returns sessions whose branch or commit matches the work-item pattern and extracted ID. Returns a structured `{ error: "NO_PATTERN" }` (not a thrown exception) when `chatwizard.workItemPattern` is not configured.

### Session Archive

- Every indexed session is mirrored to ChatWizard's own local storage (`globalStorageUri/archive/`). When a source tool prunes its history, ChatWizard continues serving those sessions from its own copy — labelled `· archived` in the tree with a tooltip explaining the source is unavailable.
- Strategy A (file-per-session sources — Copilot, Claude, Cline, Roo Code, Aider, Antigravity, Continue.dev): raw file bytes are archived after a successful parse; updated on each watcher event.
- Strategy B (SQLite sources — Cursor, Windsurf): session JSON is archived after each parse; restored directly without re-running the parser.
- **`ChatWizard: Show Archive Statistics`** command — shows total archived sessions, total bytes, and oldest archived date.
- **`Archive Session`** / **`Delete Archived Session`** context menu actions on session tree items.
- Pruning settings (both default to `0` = disabled): `chatwizard.archive.maxAgeDays` (remove sessions older than N days) and `chatwizard.archive.maxSizeMB` (cap total archive size, removing oldest first). Pruning runs at startup after archive-only sessions are loaded.

### Session Tagging

- **Add / remove tags** via right-click → **Add Tag…** or **Remove Tag…** on any session tree item. Tags are freeform (`#bugfix`, `topic:auth`, `kind:decision`); comma-separated input is split and normalised (lowercased, leading `#` stripped for storage, restored on display).
- **Tag chips in tree and reader** — up to 3 chips shown inline in the session tree item description; overflow displayed as `+N more`. Tags also appear in the session reader header alongside the source badge and date.
- **Tag filter** — the existing **Filter Sessions…** command (`chatwizard.filterSessions`) now includes a "Filter by tags" option.
- **`ChatWizard: Tag Active Session`** command — targets the session being actively written without requiring navigation to the history tree. A `$(tag) Tag session` status bar button appears while a session is live (within `chatwizard.activeSessionWindowMinutes`, default 120) and disappears when the session goes idle.
- **`@chatwizard /tag`** — type `/tag label1, label2` in the Copilot Chat panel to tag the active session inline and receive a confirmation message. **`@chatwizard /removeTags`** removes tags the same way.
- Pin state migration — existing pinned sessions are migrated to the new `chatwizard-metadata.json` store on first run; no manual action required.

### AI-Generated Session Summaries _(Beta)_

> **Beta:** end-to-end testing is incomplete. The feature is functional but may exhibit edge cases with very large indexes or unusual session content. Feedback welcome.

- Every session now displays a one-line auto-generated summary as the tree-item tooltip and as a paragraph in the session reader header. Generation is fully transparent: the background job runs after indexing finishes and never blocks startup or navigation.
- Three-tier generation strategy (tried in order):
  1. Chronicle `checkpoints.overview` — free, instant, no LLM call.
  2. VS Code LM API (Copilot subscription) — cheapest available model, one-shot prompt (`"Summarise this coding session in one sentence, max 15 words"`). Max 5 concurrent calls; rate-limited.
  3. TF-IDF keyword heuristic — fully offline fallback; works without a Copilot subscription. LM API errors are never surfaced as user notifications.
- **Regenerate Summary** context menu action re-clears and re-generates the summary for a specific session.

### Entity Extraction from Sessions _(Beta)_

> **Beta:** end-to-end testing is incomplete. Regex-based extraction may produce false positives on sessions that contain large pasted code blocks. Feedback welcome.

- After indexing, a background job extracts structured entities from session content: **file paths**, **function/class names**, **error codes**, and **decision phrases**. Extraction is fully offline and stored in `chatwizard-metadata.json` with a version field — bumping the extractor version invalidates cached results.
- **Entity chips in the session reader** — a collapsible "Entities" section shows auto-extracted chips (distinct visual style from user tags). File path chips are clickable and open the file in the editor.
- **Entity-filtered MCP search** — `chatwizard_search` now accepts optional `entityType` (`"filePaths"` | `"functionNames"` | `"errors"` | `"decisions"`) and `entityValue` parameters; sessions not containing the entity are excluded before full-text scoring.

### Prompt Cost Analysis

- **`@chatwizard /analyzePrompt <draft prompt>`** — new chat participant command that analyzes a draft prompt **without any LLM calls**. Returns:
  - Token count and estimated cost (input + output) at current GPT-4o and Claude Sonnet rates.
  - Similarity check against your chat history — warns if you've asked something very similar before, with a link to the past session.
  - Quality flags: large pasted code block (suggest referencing the file by path), open-ended scope (`list all`, `explain everything`), multiple questions in one prompt.
  - Model suggestion when a cheaper model (e.g. GPT-4o mini, Claude Haiku) would be sufficient.
- **`ChatWizard: Analyze Selected Prompt`** — select any text in any editor, right-click → **Analyze Selected Prompt** (or Command Palette). Results appear in an information message with a "View Details" link that opens a full analysis webview.
- Price table (`modelPriceTable.ts`) covers GPT-4o, GPT-4o mini, Claude Sonnet, Claude Haiku, Gemini 1.5 Pro, and Gemini 2.0 Flash; labeled with a `// Last updated:` date to make staleness visible.

### Obsidian & Notion Export

- **`ChatWizard: Export Sessions to Obsidian`** — exports sessions as Obsidian-compatible Markdown (one `.md` file per session under `chatwizard/<source>/YYYY-MM-DD-<title-slug>.md`). Each file has a YAML frontmatter block (`title`, `source`, `date`, `tags`, `summary`, `chatwizard_id`) and wikilinks for file paths found in session content. A scope picker lets you export all sessions, pinned sessions only, or sessions filtered by tag.
- **`ChatWizard: Export Sessions to Notion`** — exports sessions to a Notion database via the public Notion API (user-supplied API key and database ID). The API key is stored in VS Code `SecretStorage` — never in `settings.json` or any file that could be committed to git. Rate-limited to 3 req/s. **`ChatWizard: Forget Notion API Key`** clears the stored credential.

### `@chatwizard` Chat Participant — new slash commands

- **`/referMessage <P{N} | R{N}>`** — quotes a specific turn from the current live chat thread by its turn label. `@chatwizard /referMessage P2` streams back the second user prompt as a Markdown blockquote so the model has it as explicit context. `R` references quote assistant responses. Out-of-range references return a friendly message (e.g. `"No R5 found. This thread has 3 responses so far."`) — not an error.
- **`/tag`** and **`/removeTags`** — see Session Tagging above.
- **`/analyzePrompt`** — see Prompt Cost Analysis above.
- **Clickable file links in `/continueFromHistory`** — files listed under "last time you were editing" are now emitted as VS Code native file pills (`stream.anchor()`), not plain text. Degrades gracefully to inline code when the file no longer exists on disk.

### MCP Server — enhancements

- **3 new MCP tools** (total: **11 tools**): `chatwizard_sessions_for_file`, `chatwizard_sessions_for_branch`, `chatwizard_sessions_for_work_item` (see Chronicle sections above).
- **Optional reranker for `chatwizard_get_context`** — a TF-IDF cross-pass re-ranks candidates after the semantic + keyword merge for higher-quality results. Off by default; enable via `chatwizard.mcp.reranker.enabled`. Timing is logged to the output channel (`[Reranker] N candidates reranked in Xms`).

### Session Reader improvements

- **Turn labels** — every message bubble now displays a `P{N}` / `R{N}` label (user prompts and assistant responses numbered independently from 1). Hovering a bubble reveals a **⧉ copy-as-reference** button that writes a structured reference string (`[Session: <title>] P3 ↳ "First line..." "...last line."`) to the clipboard.
- **Summary paragraph** in the session header (from AI-generated summaries above — Beta).
- **Entity chips** collapsible section (from entity extraction above — Beta).
- **Tag chips** in the session header (from session tagging above).

### UI & developer experience

- **Squirrel mascot status bar** — a persistent 🐿️ icon on the right side of the status bar. Pulses briefly (320 ms) when a notable event occurs (session indexed, index ready, new version available, etc.). Pulses every 20 s as a gentle idle heartbeat. Clicking navigates to the ChatWizard panel.
- **`Group Sessions…` command** — cycles through group modes (date, branch, work item, none) from the Sessions panel toolbar.
- **`Reveal in Explorer`** context menu action — reveals the session source file in the VS Code Explorer.
- VS Code 1.121 API compatibility fixes.

---

## [1.4.0] - 2026-05-05

- **MCP Server Mode** — expose your full chat history as a [Model Context Protocol](https://modelcontextprotocol.io/) server so that AI tools can query past conversations as live context when answering new questions. The server binds to `localhost` only, is disabled by default, and requires a bearer token for every request.
  - Enable via `chatwizard.mcpServer.enabled: true` (default `false`). Port configurable via `chatwizard.mcpServer.port` (default `6789`).
  - **8 MCP tools:** `chatwizard_search` (full-text), `chatwizard_find_similar` (semantic), `chatwizard_get_session` (truncated content), `chatwizard_get_session_full` (no truncation), `chatwizard_list_recent`, `chatwizard_get_context` (smart context), `chatwizard_list_sources`, `chatwizard_server_info`.
  - **2 MCP prompts:** `chatwizard.queryHistory`, `chatwizard.continueFromHistory` — slash-command–style prompts exposed via the MCP prompts protocol so any MCP-capable client can invoke them.
  - **3 new commands:** `Chat Wizard: Start MCP Server`, `Chat Wizard: Stop MCP Server`, `Chat Wizard: Copy MCP Config to Clipboard`.
  - **Config clipboard flow** — `Copy MCP Config` shows a quick-pick (GitHub Copilot, Claude Desktop, Cursor, Continue, Generic) and copies a ready-to-paste JSON snippet to the clipboard, then opens per-tool setup instructions in a read-only document.
  - **Status bar indicator** — a `$(broadcast) MCP` item reflects server state and provides one-click start/stop.
  - **First-run consent modal** — on first start, a modal explains what the server does before generating the bearer token.
  - **Token rotation** — new `Chat Wizard: Rotate MCP Token` command regenerates the bearer token, immediately invalidating the old one. Gated by the `chatwizard.mcpServer.allowTokenRotation` setting (default `false`). All AI tools must be reconfigured with the new token after rotation.
  - **`NullSemanticIndexer`** — semantic tool paths degrade gracefully when semantic search is disabled.
  - Includes per-tool setup instructions for every supported MCP client.

- **`@chatwizard` Copilot Chat Participant** — a native VS Code chat participant that surfaces ChatWizard's history search directly inside Copilot Chat, with no MCP server required. Type `@chatwizard` in the Copilot Chat panel to use either slash command:
  - `/queryHistory <question or error>` — unified two-phase history query. Phase 1 retrieves the top-3 best-scoring matching sessions and shows them in a ranked table with **✅ Yes — use history** / **❌ No — get general guidance** buttons. Clicking Yes (Phase 2) fetches the full content of all three sessions, consolidates them, semantically derives the core question being asked, and delivers a grounded answer. Handles both Q&A and troubleshooting in a single command.
  - `/continueFromHistory [topic]` — orients to recent work by listing the 5 most recent sessions (optionally filtered by topic) and proposing the 3 most valuable next actions.
  - Both slash commands are also exposed as **MCP prompts** for any MCP-capable client.

- **`Chat Wizard: Connect GitHub Copilot`** command (`chatwizard.connectCopilot`) — one-click shortcut to configure and enable the ChatWizard MCP server for GitHub Copilot.
- **`Chat Wizard: Set Up Global Copilot Instructions`** command (`chatwizard.setupGlobalInstructions`) — creates or updates the global Copilot instructions file (`.instructions.md`) to automatically prime every Copilot session with ChatWizard context-retrieval guidance.
- **VS Code Insiders support** — Copilot workspace storage discovery now automatically covers both VS Code stable (`Code`) and VS Code Insiders (`Code - Insiders`) installs. Sessions from both variants are indexed together without any additional configuration.
- **Improved full-text search relevance** — stop-word filtering removes ~80 common English words (articles, conjunctions, pronouns, generic computing terms) from query tokenisation so topically distinctive terms drive scoring. Basic de-pluralisation (`errors` → `error`, `hooks` → `hook`) broadens matches without adding noise.
- **Extension update notifier** — on activation, ChatWizard silently checks the VS Code Marketplace for a newer version (rate-limited to once per 24 hours via `globalState`). When a new version is available, an information notification appears with a direct **Open in Marketplace** link. No version data or usage information is sent; the check uses the public Marketplace REST API and is fire-and-forget.

## [1.3.0] - 2026-04-30

- **Topic similarity search** — new `Find Sessions by Topic` command (`chatwizard.semanticSearch`) finds past sessions by topic rather than keywords, powered by a local `Xenova/all-MiniLM-L6-v2` ONNX model (~22 MB, downloaded on first use after a consent prompt; `@xenova/transformers` bundled externally). Disabled by default; enable via `chatwizard.enableSemanticSearch`. The index stores one vector per user message and one per paragraph of each AI response (split on `\n\n`), keeping each embedding within the model's 256-token window. Vectors are persisted to `semantic-embeddings.bin` using a composite key `"sessionId::role::messageIndex::paragraphIndex"` per entry. Minimum similarity score is configurable via `chatwizard.semanticMinScore` (default `0.35`; recommended range `0.30–0.45`). A scope toggle cycles `Both → My questions → AI responses → Both` to restrict the search to user-message or assistant-paragraph vectors. Model loading and background indexing surface progress via `vscode.window.withProgress`. The full-text search quick-pick (`chatwizard.search`) shows a `$(sparkle)` button to switch directly to topic similarity search.
- **Search results deduplicated by session** — the keyword search quick-pick (`chatwizard.search`) now shows at most one result per session (the highest-scoring hit), eliminating duplicate entries when multiple snippets from the same session matched the query.

- **Google Antigravity support** — indexes agent conversations from Google Antigravity (Google’s VS Code-fork AI IDE) stored as JSONL step logs at `~/.gemini/antigravity/brain/<uuid>/.system_generated/logs/overview.txt`. User messages are extracted from `<USER_REQUEST>` XML envelopes; tool-only model steps are skipped; AI responses come from `PLANNER_RESPONSE` steps that carry text content. Session title is derived from the first user message (max 120 chars). Configurable via `chatwizard.indexAntigravity` and `chatwizard.antigravityBrainPath`.
- Antigravity sessions participate fully in full-text search, the prompt library, code block extraction, analytics, model usage, timeline, and source filtering across all panels.
- Token counting for Antigravity sessions uses the character ÷ 4 Gemini approximation (same as Claude) rather than the GPT word-based heuristic.
- `modelUsageEngine`: Antigravity sessions with no model field fall back to the label `Gemini Auto`.
- Antigravity brand icon (gradient “A” arch in Google Blue / Yellow / Red) added to `resources/icons/`.
- `--cw-antigravity` CSS variable and `.cw-badge-antigravity` badge class added to the shared theme (Google Blue `#4285F4` dark / `#1a73e8` light).
- Analytics panel: added “Antigravity Sessions” summary card; per-source session counter is now explicit for all sources rather than using a catch-all `else` branch.
- Timeline: Antigravity added to the source filter dropdown and `SRC_LABEL` map; timeline entries get the `cw-badge-antigravity` badge.
- Search panel: source filter cycle expanded to include Antigravity (`All → Copilot → Claude → Antigravity → All`).

## [1.2.0] - 2026-04-21

- **CI: unit tests on every release** — the release workflow now runs the full test suite on each target platform (Windows, Linux, macOS x64, macOS arm64) before building the VSIX, catching regressions before publication.
- **Cline support** — indexes Cline (`saoudrizwan.claude-dev`) task history from `api_conversation_history.json` per task; mixed text/tool-use content is handled with tool calls silently skipped; model and workspace path read from `ui_messages.json`. Configurable via `chatwizard.indexCline` and `chatwizard.clineStoragePath`.
- **Roo Code support** — indexes Roo Code (`rooveterinaryinc.roo-cline`) task history using the same parser as Cline (identical storage format, different extension ID). Configurable via `chatwizard.indexRooCode` and `chatwizard.rooCodeStoragePath`.
- **Cursor support** — indexes Cursor chat and agent sessions from SQLite `state.vscdb` files (`composer.composerData` key); one `state.vscdb` can contain multiple sessions. Requires the bundled `better-sqlite3` native module. Configurable via `chatwizard.indexCursor` and `chatwizard.cursorStoragePath`.
- **Windsurf support** — indexes Windsurf (Codeium) Cascade sessions from SQLite `state.vscdb` files (`cascade.sessionData` key); reuses the same `better-sqlite3` driver as Cursor. Configurable via `chatwizard.indexWindsurf` and `chatwizard.windsurfStoragePath`.
- **Aider support** — discovers and indexes `.aider.chat.history.md` files in all open VS Code workspace folders and any directories listed in `chatwizard.aiderSearchRoots`; scans up to `chatwizard.aiderSearchDepth` levels deep (default 3, max 5); model read from `.aider.conf.yml` when present. Configurable via `chatwizard.indexAider`, `chatwizard.aiderSearchRoots`, and `chatwizard.aiderSearchDepth`.
- All five new sources participate fully in full-text search, the prompt library, code block extraction, analytics, model usage, timeline, and workspace management.
- Cursor-native model IDs normalised: `cursor-fast` → `Cursor Fast`, `cursor-small` → `Cursor Small`.
- `better-sqlite3` native module bundled with the extension; VSIX packages are built per OS to include the correct platform binary.
- **Session Reader streaming** — large sessions (500+ messages) now load only the most-recent messages on open, with a banner to load earlier history on demand; content is streamed to the webview in small batches so the panel is interactive immediately.
- **Tree view pagination** — Sessions and Code Blocks panels now load items in pages; a "Load More (N remaining)" entry appears at the bottom so the UI stays fast regardless of session count.
- **Session grouping by date** — the Sessions panel now groups sessions into date buckets (Today, Yesterday, This Week, This Month, Older) by default; a toolbar toggle switches between grouped and flat-list views, with the choice persisted across restarts.
- **Code block grouping by language** — the Code Blocks panel now groups entries by language by default; a toolbar toggle switches between grouped and flat-list views, with the choice persisted across restarts.
- **Prompt clustering performance** — near-duplicate detection now uses a MinHash pre-filter to skip full trigram comparison on unrelated pairs, runs in async `setImmediate`-chunked batches to avoid blocking the extension host, caps computation at 5,000 entries, and caches results until the prompt index changes.

## [1.1.0] - 2026-03-22

- **Workspace Management** — new `Manage Watched Workspaces` command lets you select exactly which Copilot and Claude workspaces to index; shows size and session count per workspace; persists selection and restarts the watcher.
- **Model Usage panel** — new sidebar tab showing per-model user request counts over a configurable date range, with workspace and session drill-down and friendly model name normalisation.
- **Timeline enhancements** — added activity heat map (click a day to filter), work burst clustering (2-hour window), per-week topic drift ribbon, summary stats bar (streak, active days, on-this-day), and inline keyword search.

## [1.0.0] - 2026-03-18

Initial release. All nine development phases complete:

- Phase 0: Foundation — parsers, file watchers, session index
- Phase 1: Session Management Panel — TreeView, reader, sort, filter, pin, drag-drop
- Phase 2: Unified Full-Text Search — inverted index, QuickPick UI, regex, role filters
- Phase 3: Export to Markdown — single, all, multi-select, excerpt
- Phase 4: Code Block Extraction — language filter, content search, copy-to-clipboard
- Phase 5: Prompt Library — deduplication, frequency ranking, copy
- Phase 6: Analytics Dashboard — token usage, daily activity chart, top projects, top terms
- Phase 7: Duplicate Prompt Detection — trigram similarity clusters, merge action
- Phase 8: Timeline View — chronological feed, month groups, workspace filter, jump-to-date
- Phase 9: Polish — configurable data source paths, local telemetry opt-in, release packaging