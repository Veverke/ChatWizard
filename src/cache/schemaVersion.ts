/**
 * src/cache/schemaVersion.ts
 *
 * Single integer schema version for the ChatWizard SQLite cache database.
 * On activation, if the DB schema version is lower than this constant,
 * the database is dropped and rebuilt (full re-parse triggered).
 *
 * Increment this constant whenever the schema in cacheManager.ts changes
 * in a way that is not backward-compatible.
 *
 * History:
 *   1 — initial schema (sessions, messages, code_blocks, tags, session_notes,
 *       parse_state, messages_fts).
 *   2 — Feature 51: `removed_turns` table. The upgrade is purely additive —
 *       `_ensureSchema()` re-runs the `CREATE TABLE IF NOT EXISTS` script, so no
 *       cached session data is lost.
 *   3 — Rename tracking: `workspace_identity` (folder → repository fingerprint)
 *       and `workspace_alias` (previous folder → current folder). Additive as
 *       well — existing caches are upgraded in place on activation.
 *   4 — Message content blocks: `messages.blocks` (JSON). Reasoning, tool calls
 *       and notices are preserved instead of being flattened away. The column is
 *       added in place by `_ensureSchema()`'s column migration, so tags,
 *       bookmarks, notes and folders survive the upgrade.
 *   5 — Block-budget fix. A message's block list used to be bounded by *dropping
 *       trailing blocks*, which silently deleted reasoning / tool / edit chips
 *       from a huge turn (the ChanGem chat stored "111 more payloads omitted").
 *       Payloads — including the raw edit text nested in `fileEdit.edits` — are
 *       now shortened first, so every chip survives. `parse_state` is cleared so
 *       each cached session is re-parsed once and regains its chips.
 *   6 — Agent-host tool vocabulary. Copilot's agent host writes `powershell`,
 *       `edit`, `create` and `apply_patch` instead of the VS Code chat ids, so
 *       its calls were cached as generic `tool` blocks: no `command` /
 *       `fileEdit` blocks, hence 0 rows in Terminal Commands and the Diff
 *       Explorer for a whole workspace. `parse_state` is cleared so each cached
 *       session is re-parsed once with the fixed vocabulary (ids are stable, so
 *       `agent_events` is upserted, never duplicated).
 *   7 — Parse invalidation that actually runs. Versions 4–6 relied on clearing
 *       `parse_state`, which the startup path never consults: the warm start
 *       skips `buildInitialIndex()` whenever *any* session was restored, and no
 *       watcher event ever fires for an unchanged file. So a bump changed the
 *       schema but left every cached `messages.blocks` payload exactly as the
 *       older parser wrote it — a fixed tool vocabulary never reached the
 *       Commands view (measured: the Selling agent-host chat kept 936 anonymous
 *       `tool` blocks, 0 command events, 0 diffs). `sessions.parse_version` now
 *       records which parser produced a row's blocks, and `loadAll` refuses to
 *       restore rows stamped by another version — they are left out of the
 *       index, so the cold scan and the warm-start reconciliation both see them
 *       as "on disk but not indexed" and re-parse them once. Being per row (not
 *       per database) keeps the invalidation honest for every workspace scope,
 *       not just the first window to start. Event ids are stable, so the
 *       re-projection upserts over the stale `agent_events` rows.
 *   8 — A capped transcript is a first-class session fact: `sessions.truncated`
 *       (JSON `{ limit, kept, totalBytes }`) records that a parser stopped at
 *       its read budget, so a chat that outgrew 50 MB / 50 000 events stays
 *       badged (✂) across restarts instead of looking complete. Added in place
 *       by `_migrateColumns()`; the version bump re-parses each row once through
 *       `parse_version`, which is what fills the column for chats already in the
 *       cache.
 *   9 — The same cap, for the sources it used to *skip*. A Cline transcript over
 *       50 MB used to be reported as the parse error "`… exceeds 50 MB size
 *       limit … — skipped`" and dropped (a 0-message session was not indexed at
 *       all, so the chat was invisible and there was nothing to press "Load all
 *       messages" on). It is now `sessions.truncated` like any other cap, and
 *       carries the capped file's own name (`truncated.fileName`) because a
 *       Cline session's `filePath` is its *directory*. `parse_version` is
 *       stamped again so rows holding the old error string are re-parsed once
 *       and come back as capped, re-readable chats.
 *  10 — Copilot agent-host reasoning. `events.jsonl` logs the model's reasoning
 *       twice — a flat `reasoningText` summary and the provider's
 *       `reasoningBlocks` — and the parser read neither, so every agent chat
 *       saved as an answer with its "brain work" missing (the very content the
 *       Copilot UI shows under its "Thinking" chip, including the text a
 *       resumed conversation needs: what the model had already worked out).
 *       `assistant.message` now emits a `thinking` block ahead of its prose and
 *       tool chips, dated from `assistant.turn_start`. `parse_version` is
 *       stamped again so cached chats are re-parsed once and get their chips;
 *       block ids are positional and stable, so the re-projection upserts.
 *  11 — The reasoning chip's companions, one bump later: tool chips are titled
 *       with the model's own wording (`intentionSummary` / `toolTitle`, logged on
 *       696 of 702 calls) instead of the raw tool id, and the session
 *       breadcrumbs become notices — `abort`, `session.warning`,
 *       `session.compaction_start` / `compaction_complete` (whose body is the
 *       summary the model wrote about the conversation), `session.model_change`
 *       and `subagent.started` / `subagent.completed`. A chat cached by version
 *       10 holds the reasoning but neither the labels nor the notices, and a
 *       finished transcript never changes on disk — so `parse_version` is
 *       stamped again and every cached agent chat is re-parsed once.
 *  12 — Agent admission evidence: `sessions.has_action_block` records that a chat
 *       performed at least one action (tool call, command, file edit, planner
 *       step), which is what the Agent Observatory's admission rule (§3.7) reads
 *       instead of re-scanning a capped event store. Added in place by
 *       `_migrateColumns()`; the version bump re-parses each row once, which fills
 *       the column for chats already in the cache.
 *  13 — Agent Observatory history: the `agent_executions` table (+ indexes on
 *       `ended_at`, `parent_session_id`, `status`) stores one terminal execution
 *       per attempt, written at ingest time so the Completed view survives a
 *       restart. Purely additive (`CREATE TABLE IF NOT EXISTS`), so every other
 *       table — sessions, tags, notes, folders, removed turns — is untouched; the
 *       version bump re-parses each cached session once, which is what backfills
 *       history for chats that finished before this build.
 * */

/** Current schema version. */
export const CACHE_SCHEMA_VERSION = 13;