// src/types/index.ts

/** Which AI chat extension produced the session */
export type SessionSource = 'copilot' | 'claude' | 'cline' | 'roocode' | 'cursor' | 'windsurf' | 'aider' | 'antigravity' | 'continue' | 'amazonq' | 'geminiCodeAssist' | 'zed' | 'tabnine';

/** Role of a message participant */
export type MessageRole = 'user' | 'assistant';

/** A fenced code block extracted from a message */
export interface CodeBlock {
    /** Programming language label (e.g. 'typescript', 'python', '') */
    language: string;
    /** Raw code content */
    content: string;
    /** ID of the session this block belongs to */
    sessionId: string;
    /** Index of the message within the session */
    messageIndex: number;
    /** 0-based index of this block among all fenced code blocks in the same message */
    blockIndexInMessage?: number;
}

/**
 * One ordered content block inside a message.
 *
 * Sources persist far more than the assistant's prose: reasoning summaries
 * ("Thought for 12s"), tool invocations ("Created src/app/container.ts"),
 * confirmations, progress tasks and request-level failures. ChatWizard kept only
 * `Message.content` and silently dropped the rest — which is why an aborted
 * conversation (reasoning + 55 tool calls, 103 chars of prose) exported as a
 * nearly empty transcript.
 *
 * `blocks` preserves the original order so the reader can render the same
 * collapsed chips the source chat shows: prose inline, everything else as a
 * collapsed `<details>` chip the user expands on demand.
 */
export type MessageBlock =
    | MessageTextBlock
    | MessageThinkingBlock
    | MessageToolBlock
    | MessageCommandBlock
    | MessageFileEditBlock
    | MessageNoticeBlock;

/** A run of assistant prose. Consecutive text blocks are one Markdown document. */
export interface MessageTextBlock {
    kind: 'text';
    text: string;
}

/** Model reasoning ("Thinking…" / "Thought for 22s"). Never part of `content`. */
export interface MessageThinkingBlock {
    kind: 'thinking';
    /** The reasoning text as persisted by the source tool (may be a summary). */
    text: string;
    /** Short title the tool generated for the block (the "Analyzed …" pill). */
    title?: string;
    /** ISO timestamp when reasoning started, when logged. */
    startedAt?: string;
    /** Reasoning duration in milliseconds, when logged. */
    durationMs?: number;
    /** True when the reasoning text was shortened by ChatWizard's size caps. */
    truncated?: boolean;
}

/** Status of a tool invocation at the time the session was persisted. */
export type MessageToolStatus = 'ok' | 'error' | 'running';

/** A structured tool / command invocation the agent performed. */
export interface MessageToolBlock {
    kind: 'tool';
    /** Tool id, e.g. `run_in_terminal`, `copilot_createFile`, `manage_todo_list`. */
    toolId: string;
    /** One-line label shown on the collapsed chip (past tense when available). */
    label: string;
    /** Present-continuous label the tool showed while running, when logged. */
    invocationLabel?: string;
    /** Terminal state of the call, when known. */
    status?: MessageToolStatus;
    /** Pretty-printed tool arguments (truncated), when logged. */
    input?: string;
    /** Result summary / command output / todo list mutation, when logged. */
    result?: string;
    /** Error text when the call failed, when logged. */
    error?: string;
    /** Icon id the source tool used (codicon name), when logged. */
    icon?: string;
    /** ISO timestamp the call started, when logged. */
    startedAt?: string;
    /** ISO timestamp the call completed, when logged. */
    completedAt?: string;
    /** True when the source tool attached this call to the preceding thinking block. */
    attachedToThinking?: boolean;
    /**
     * True when a payload in this block was shortened by ChatWizard's size caps
     * (`input` / `result`), i.e. the persisted payload is *not* complete. Surfaced
     * in the reader's header metadata so truncation is never silent.
     */
    truncated?: boolean;
}

/**
 * A shell / terminal command the agent executed.
 *
 * Promoted from a generic tool block because a command is the one thing the
 * Commands view exists for: it needs the exact command text, the working
 * directory, the exit code and a short output summary without re-parsing the
 * chat artifact. Sources that record exit codes (Copilot terminal
 * notifications, Cline `tool_result`) fill `exitCode`; the rest leave it
 * undefined, which the UI renders as `exit ?` rather than a fake success.
 */
export interface MessageCommandBlock {
    kind: 'command';
    /** The command exactly as it ran. */
    commandText: string;
    /** Working directory the command ran in, when logged. */
    cwd?: string;
    /** Shell that ran the command (`bash`, `pwsh`, `cmd`, …), when logged. */
    shell?: string;
    /** Process exit code from the tool's own completion record, when logged. */
    exitCode?: number;
    /** Short stdout/stderr summary the tool captured, when logged. */
    output?: string;
    /** Error text when the command failed, when logged. */
    errorText?: string;
    /** ISO timestamp the command started, when logged. */
    startedAt?: string;
    /** ISO timestamp the command completed, when logged. */
    completedAt?: string;
    /** Tool id that ran it (`run_in_terminal`, `run_commands`, `execute_command`, …). */
    toolId?: string;
    /** True when the payload was shortened by ChatWizard's size caps. */
    truncated?: boolean;
}

/** File-system mutations an agent tool can perform. */
export type MessageFileEditOperation = 'create' | 'delete' | 'move' | 'rename' | 'mkdir' | 'patch';

/**
 * A structured file mutation with its raw edit payload.
 *
 * The raw `edits` are kept so the Diff Explorer can still render a unified
 * diff without a second parser: the block is the single record of the change,
 * and the diff is a projection of it.
 */
export interface MessageFileEditBlock {
    kind: 'fileEdit';
    operation: MessageFileEditOperation;
    /** Path of the file the operation touched. */
    filePath: string;
    /** Previous path for `move` / `rename`. */
    oldPath?: string;
    /** Raw edit payload (line ranges + replacement text), when the tool logged it. */
    edits?: Array<{ startLine?: number; endLine?: number; text?: string }>;
    /**
     * Number of raw edit groups dropped because the block exceeded the
     * per-block cap (`MAX_EDITS_PER_BLOCK`, design §6.3). Surfaced next to the
     * line stats so a shortened edit payload never looks complete.
     */
    omittedEditGroups?: number;
    /**
     * Pre-built unified diff, for tools that hand over a literal patch
     * (`apply_patch`, `apply_diff`) or a search/replace pair instead of line
     * ranges. Preferred over `edits` when both are present.
     */
    diffText?: string;
    /** Approximate number of added lines, when derivable. */
    addedLines?: number;
    /** Approximate number of removed lines, when derivable. */
    removedLines?: number;
    /** Tool id that performed the edit (`copilot_replaceString`, `editor`, …). */
    toolId?: string;
    /** True when the payload was shortened by ChatWizard's size caps. */
    truncated?: boolean;
}

/** Kinds of non-prose notices a chat source persists alongside the answer. */
export type MessageNoticeVariant =
    | 'confirmation'
    | 'progress'
    | 'mcp'
    | 'error'
    | 'limit'
    | 'reference'
    | 'terminal'
    | 'other';

/**
 * A notice that is neither prose nor a tool call: request failures ("Timed out
 * reading request body", 408), agent-loop limits, confirmations, progress tasks
 * and MCP server startup. Rendered as a collapsed chip.
 */
export interface MessageNoticeBlock {
    kind: 'notice';
    variant: MessageNoticeVariant;
    /** Short heading, when the source provided one. */
    title?: string;
    text: string;
    /**
     * Planner/executor step kind, when the notice *is* a planning step (Cline's
     * `task_progress` todo list). Such notices project to a `PlannerStepEvent`;
     * progress chatter without a step type stays a pure UI notice.
     */
    stepType?: 'plan' | 'execute' | 'verify' | 'complete' | 'subtask';
    /** True when the notice text was shortened by ChatWizard's size caps. */
    truncated?: boolean;
}

/** A single turn in a conversation */
export interface Message {
    /** Unique identifier for this message (UUID or derived) */
    id: string;
    /** Whether this is a user or assistant message */
    role: MessageRole;
    /** Full text content of the message */
    content: string;
    /** Code blocks extracted from this message */
    codeBlocks: CodeBlock[];
    /**
     * Ordered non-flattened content (prose, thinking, tool calls, notices).
     * When present the reader renders these instead of `content`, so reasoning
     * and tool activity appear as collapsed chips exactly like the source chat.
     * Opaque to search/analytics: those keep reading `content`.
     */
    blocks?: MessageBlock[];
    /** ISO timestamp string, or undefined if not recorded */
    timestamp?: string;
    /** True when the source JSONL line was skipped due to exceeding the configured size limit */
    skipped?: boolean;
    /** Actual character length of the oversized line (only set when skipped = true) */
    skippedLineLength?: number;
    /** The limit that was in effect when the line was skipped (only set when skipped = true) */
    skippedLineLimit?: number;
    /** True when this user message arrived while AI was still processing tool calls for a prior response */
    interrupted?: boolean;
    /**
     * Feature 51 — True when the user removed this turn from the conversation.
     * The message stays in `session.messages` so that every message index
     * (bookmarks, annotations, code blocks, action items) remains stable, but it
     * is not rendered in the reader, not indexed for full-text search and not
     * returned by the prompt / code-block listings. The removal itself is
     * persisted in the SQLite cache (`removed_turns`), which also keeps the full
     * payload so the original conversation can always be reopened.
     */
    removed?: boolean;
}

/** A complete chat session (one conversation thread) */
export interface Session {
    /** Unique identifier (derived from file path or internal ID) */
    id: string;
    /** Human-readable title or first user prompt truncated */
    title: string;
    /** Which AI extension produced this session */
    source: SessionSource;
    /** Opaque workspace identifier (hash or path) */
    workspaceId: string;
    /** Resolved path to the workspace root, if known */
    workspacePath?: string;
    /** AI model used in this session (e.g. "claude-sonnet-4-6", "gpt-4o") */
    model?: string;
    /** Ordered list of messages */
    messages: Message[];
    /** Absolute path to the source file on disk */
    filePath: string;
    /** Size of the source file in bytes, if available */
    fileSizeBytes?: number;
    /** ISO timestamp of session creation */
    createdAt: string;
    /** ISO timestamp of last update */
    updatedAt: string;
    /** Non-fatal parse errors encountered while reading the source file (e.g. invalid JSON lines).
     *  Skipped-line placeholders are NOT included here — they appear as Message entries instead. */
    parseErrors?: string[];
    /**
     * Present when the parser stopped before the end of the transcript because
     * the source outgrew its read budget — the chat is indexed from a *prefix*
     * of the conversation, not from all of it.
     *
     * This is deliberately not a `parseError`: nothing failed to parse, the
     * remaining bytes were never read. A 170 MB `events.jsonl` (an agent-host
     * session logs every tool event) is routine, so the Sessions view badges
     * such a chat with ✂ instead of ⚠, and the reader's "Load all messages"
     * re-reads the transcript without the budget (see `reparseSessionInFull`).
     */
    truncated?: SessionTruncation;
    /** Informational notes (e.g. Cursor recovered prompts from aiService only) — not parse failures */
    sourceNotes?: string[];
    /** Copilot Chronicle checkpoint data merged into this session (if available) */
    chronicleData?: ChronicleData;
    /**
     * Distinguishes sub-paths within a source (e.g. Antigravity brain/ vs conversations/).
     * Source remains unchanged (e.g. 'antigravity'); this field provides finer provenance.
     */
    subSource?: string;
    /**
     * True when the session source file has been deleted and the session is being served
     * from the ChatWizard archive (Feature 12).
     */
    archived?: boolean;
    /**
     * True when the user explicitly archived the session via the Sessions view context menu.
     * Distinguishes user-initiated archiving from automatic archiving caused by the source
     * tool pruning the file (e.g. VS Code / Copilot deleting old session files).
     */
    userArchived?: boolean;
    /**
     * Files that were explicitly touched or mentioned in this session, extracted from
     * Chronicle `checkpoints.important_files` (Feature 14).
     */
    importantFiles?: string[];
    /**
     * True when the Claude Code JSONL contains a `"type":"summary"` compaction entry,
     * meaning earlier turns were compacted and are no longer available (Feature 45).
     */
    isCompacted?: boolean;
    /**
     * The prose summary text from the `"type":"summary"` compaction entry (Feature 45).
     * Rendered as a "Context summary from earlier conversation" block at the top of the reader.
     */
    compactionSummary?: string;
    /**
     * Git branch and commit captured at the time the session was indexed (Feature 25).
     * Distinct from chronicleData.branch which comes from Copilot's internal Chronicle DB.
     * Populated by readGitContextAsync() during file indexing.
     */
    gitContext?: GitContext;
}

/**
 * How far a parser got through a transcript that outgrew its read budget.
 *
 * Recorded on the session (and persisted in the cache) so every surface — the
 * Sessions tree badge, its tooltip, the reader banner, the output channel — can
 * say *the same thing* about a chat that is only partially indexed.
 * `describeTruncation()` in `src/logs/parseProblems.ts` is that one sentence.
 */
export interface SessionTruncation {
    /** Which read budget stopped the parse. */
    limit: 'bytes' | 'events';
    /** Bytes read (`limit: 'bytes'`) or events replayed (`limit: 'events'`). */
    kept: number;
    /** Size of the transcript on disk in bytes, when known. */
    totalBytes?: number;
    /**
     * The capped file's own name, when the session's `filePath` does not name it.
     *
     * A Cline 4.x session's `filePath` is the session *directory*, so a cap on
     * `<id>.messages.json` has to name that file or every surface would talk
     * about the directory being "too large".
     */
    fileName?: string;
}

/** Copilot Chronicle checkpoint summary attached to a Copilot session */
export interface ChronicleData {
    /** High-level overview of what happened in this session */
    overview: string | null;
    /** Work items completed */
    workDone: string | null;
    /** Technical details / implementation notes */
    technicalDetails: string | null;
    /** Suggested next steps */
    nextSteps: string | null;
    /** ISO timestamp when the checkpoint was created */
    createdAt: string | null;
    /** Files touched in this session (from checkpoints.important_files) */
    importantFiles?: string[];
    /** Git branch active during the session (from Chronicle sessions table) */
    branch?: string | null;
    /** Remote repository URL or name (from Chronicle sessions table) */
    repository?: string | null;
}

/** A fenced code block with session metadata attached, for the Code Blocks panel */
export interface IndexedCodeBlock {
    /** Programming language label (e.g. 'typescript', 'python', '') */
    language: string;
    /** Raw code content */
    content: string;
    /** ID of the session this block belongs to */
    sessionId: string;
    /** Index of the message within the session */
    messageIndex: number;
    /** 0-based index of this block among all fenced code blocks in the same message */
    blockIndexInMessage?: number;
    /** Whether this block came from a user or assistant message */
    messageRole: MessageRole;
    /** Human-readable session title */
    sessionTitle: string;
    /** Which AI source produced the session */
    sessionSource: SessionSource;
    /** ISO timestamp of last session update */
    sessionUpdatedAt: string;
    /** Resolved workspace path, if known */
    sessionWorkspacePath?: string;
}

/** A user-turn prompt, extracted for the Prompt Library */
export interface Prompt {
    /** Full text of the prompt */
    content: string;
    /** Session the prompt came from */
    sessionId: string;
    /** Message index within the session */
    messageIndex: number;
    /** ISO timestamp of the prompt */
    timestamp?: string;
}

/** Lightweight summary used by the TreeView (avoids holding full message content) */
export interface SessionSummary {
    id: string;
    title: string;
    source: SessionSource;
    workspaceId: string;
    workspacePath?: string;
    model?: string;
    filePath: string;
    fileSizeBytes?: number;
    messageCount: number;
    userMessageCount: number;
    assistantMessageCount: number;
    createdAt: string;
    updatedAt: string;
    /** True when the last message is a user turn with no following assistant reply */
    interrupted?: boolean;
    /** True when the session has one or more non-fatal parse errors */
    hasParseErrors?: boolean;
    /**
     * True when the source transcript outgrew the parser's read budget, so this
     * chat holds only the beginning of the conversation (see
     * `Session.truncated`). Drives the ✂ badge in the Sessions tree — a capped
     * chat is *incomplete*, which is strictly more than a damaged line.
     */
    isTruncated?: boolean;
    /** True when the session is being served from the ChatWizard archive (source file deleted) */
    archived?: boolean;
    /** True when the user explicitly archived this session via the context menu (vs. auto-archived due to source tool pruning) */
    userArchived?: boolean;
    /** Pre-computed token estimate for all user messages (word-count / 4). Populated by toSummary(). */
    userTokens?: number;
    /** Pre-computed token estimate for all assistant messages (word-count / 4). Populated by toSummary(). */
    assistantTokens?: number;
    /** Git branch active at index time (from gitContext or chronicleData). Populated by toSummary(). */
    branch?: string;
}

/**
 * Who created a folder.
 * - `user` (default) — created by the Create Folder / Create Subfolder commands.
 * - `auto` — materialised by the automatic chat-history classifier.
 */
export type SessionFolderOrigin = 'user' | 'auto';

/**
 * A folder node in the folder tree.
 * Folders can be nested (parentId) and have an ordered list of session child IDs.
 */
export interface SessionFolder {
    /** Unique identifier for the folder */
    id: string;
    /** Display name */
    name: string;
    /** Parent folder ID, or null for root-level folders */
    parentId: string | null;
    /** Ordered list of session IDs in this folder (not in subfolders) */
    sessionIds: string[];
    /** Ordered list of subfolder IDs */
    childFolderIds: string[];
    /** ISO timestamp of folder creation */
    createdAt: string;
    /** ISO timestamp of last modification */
    updatedAt: string;
    /** Who created the folder — defaults to 'user' for folders saved before this field existed. */
    origin?: SessionFolderOrigin;
    /**
     * True when the user created, renamed or moved this folder **inside the
     * auto-classified tree**. Re-classification keeps such folders (and their
     * name/parent) instead of overwriting them with the classifier's version.
     */
    manual?: boolean;
}

/** Computed stats for a folder, shown in the hover tooltip overlay. */
export interface FolderStats {
    /** Total number of session leaves at all nesting levels */
    totalChats: number;
    /** Sum of fileSizeBytes across all descendant sessions */
    totalSizeBytes: number;
    /** Formatted size string (e.g. "1.2 MB") */
    totalSizeFormatted: string;
    /** Unique source names across all descendant sessions */
    sources: string[];
    /** Unique model names across all descendant sessions */
    models: string[];
    /** Earliest updatedAt among descendant sessions (ISO date string) */
    minDate?: string;
    /** Latest updatedAt among descendant sessions (ISO date string) */
    maxDate?: string;
}

/** Per-assistant request count within a WorkspaceUsage */
export interface AssistantUsage {
    assistant: string;   // SessionSource value, e.g. 'claude', 'cline', 'copilot'
    userRequests: number;
}

/** Per-workspace request count within a ModelEntry */
export interface WorkspaceUsage {
    workspace: string;   // workspacePath, or workspaceId when no path is known
    userRequests: number;
    assistantBreakdown: AssistantUsage[];  // sorted by userRequests desc
}

/** Per-session request count within a ModelEntry */
export interface SessionUsage {
    sessionId: string;
    sessionTitle: string;
    userRequests: number;
}

/** Per-assistant breakdown within a ModelEntry, used for the Summary table rows */
export interface SourceBreakdown {
    source: SessionSource;
    sessionCount: number;
    userRequests: number;
    percentage: number;           // (userRequests / totalUserRequests) * 100, rounded 2dp
    sessionBreakdown: SessionUsage[];  // sorted by userRequests desc
}

/** Per-model usage entry for the Model Usage view */
export interface ModelEntry {
    model: string;               // e.g. "GPT-4o", "Claude Sonnet 4", "Unknown"
    sources: SessionSource[];    // all assistants that used this model
    sessionCount: number;
    userRequests: number;        // sum of SessionSummary.userMessageCount across all sources
    percentage: number;          // (userRequests / totalUserRequests) * 100, rounded 2dp
    workspaceBreakdown: WorkspaceUsage[];  // for chart tooltip, sorted by userRequests desc
    sessionBreakdown: SessionUsage[];     // sorted by userRequests desc
    sourceBreakdown: SourceBreakdown[];  // one entry per assistant, sorted by userRequests desc
}

/** Top-level output for the Model Usage view */
export interface ModelUsageData {
    from: string;                // ISO date string YYYY-MM-DD
    to: string;                  // ISO date string YYYY-MM-DD
    totalSessions: number;
    totalUserRequests: number;
    models: ModelEntry[];        // sorted by userRequests desc
}

/** Descriptor for a discovered Cline task directory */
export interface ClineTaskInfo {
    /** Directory name (UUID-like task ID) */
    taskId: string;
    /** Absolute path to the task directory */
    storageDir: string;
    /** Absolute path to api_conversation_history.json */
    conversationFile: string;
}

/** Descriptor for a discovered Aider history file */
export interface AiderHistoryInfo {
    /** Absolute path to .aider.chat.history.md */
    historyFile: string;
    /** Parent directory (the project root where Aider was run) */
    workspacePath: string;
    /** Absolute path to .aider.conf.yml if present */
    configFile?: string;
}

/** Configuration for the local MCP server */
export interface McpServerConfig {
    /** Whether the MCP server is enabled */
    enabled: boolean;
    /** Port to listen on (default: 6789) */
    port: number;
    /** Absolute path to the bearer token file */
    tokenPath: string;
}

/** Result of parsing a raw JSONL file */
export interface ParseResult {
    session: Session;
    errors: string[];
}

/** Workspace mapping info from Copilot's workspace.json */
export interface CopilotWorkspaceInfo {
    workspaceId: string;
    workspacePath: string;
    storageDir: string;
    /**
     * True when `workspacePath` no longer exists on disk (renamed, moved or
     * deleted folder). Such a workspace is still surfaced — its chats are
     * readable — instead of being silently dropped, so it can be linked to the
     * folder that replaced it (see `src/workspace/workspaceLinks.ts`).
     */
    missing?: boolean;
}

/** A unified descriptor covering both Copilot and Claude workspace origins */
export interface ScopedWorkspace {
    /** Unique per source — Copilot storage hash or Claude project directory name */
    id: string;
    /** Which AI extension produced this workspace */
    source: 'copilot' | 'claude' | 'cline' | 'roocode' | 'cursor' | 'windsurf' | 'aider' | 'continue' | 'amazonq' | 'geminiCodeAssist';
    /** Human-readable absolute path to the workspace root */
    workspacePath: string;
    /** Physical directory containing the session files */
    storageDir: string;
    /** True when `workspacePath` is gone — the chats are still readable. */
    missing?: boolean;
}

/** Descriptor for a discovered Antigravity conversation */
export interface AntigravityConversationInfo {
    /** Conversation UUID (directory name under brain/) */
    conversationId: string;
    /** Absolute path to the JSONL overview.txt log file */
    overviewFile: string;
}

/** Descriptor for a discovered Antigravity JSON conversation (conversations/ directory) */
export interface AntigravityJsonConversationInfo {
    /** Conversation UUID (filename stem) */
    conversationId: string;
    /** Absolute path to the .json conversation file */
    jsonFile: string;
}

// ─── Sidecar metadata (Feature 9) ────────────────────────────────────────────

/** Per-session metadata persisted in chatwizard-metadata.json (never written to source files) */
export interface SessionMetadata {
    sessionId: string;
    /** User-set or AI-generated title override */
    customTitle?: string;
    /** Tags, e.g. ['#bugfix', 'topic:auth', 'kind:decision'] */
    tags?: string[];
    status?: 'open' | 'resolved' | 'revisit';
    /** Pinned to top of tree view */
    isPinned?: boolean;
    annotations?: MessageAnnotation[];
    /** Explicit forward/backward session links */
    linkedSessionIds?: string[];
    /** Sub-source discriminator (e.g. 'brain' | 'conversations' for Antigravity) */
    subSource?: string;
    /** ISO-8601, when this metadata entry was first written */
    createdAt?: string;
    /** ISO-8601, when it was last modified */
    updatedAt?: string;
    /** One-line AI-generated or Chronicle-derived summary (Feature 18) */
    summary?: string;
    /** Entities extracted from session content (Feature 19) */
    entities?: ExtractedEntities;
    /** Version of the entity extractor that produced `entities` (bump to invalidate cache) */
    entitiesVersion?: number;
    /** Feature 29 — Bookmarks pointing to specific messages within a session */
    bookmarks?: SessionBookmark[];
    /** Feature 34 — Action items extracted from or manually added to a session */
    actionItems?: ActionItem[];
}

/** An in-line annotation attached to a specific message in a session */
export interface SessionAnnotation {
    /** 0-based index into session.messages */
    messageIndex: number;
    noteText: string;
    /** ISO-8601 */
    createdAt: string;
}

// ─── P3 Feature types ─────────────────────────────────────────────────────────

/** Feature 30 — Inline annotation attached to a specific message (P3, richer version of SessionAnnotation) */
export interface MessageAnnotation {
    messageIndex: number;
    text: string;
    createdAt: string;      // ISO-8601
    updatedAt?: string;
}

/** Feature 29 — Bookmark pointing to a specific message within a session */
export interface SessionBookmark {
    /** 0-based index into session.messages */
    messageIndex: number;
    note?: string;
    /** ISO-8601 */
    createdAt: string;
}

/**
 * Feature 51 — A turn the user removed from a conversation.
 *
 * Persisted in the SQLite cache (`removed_turns`) together with its full payload
 * so the conversation can always be reopened exactly as it was before any turn
 * was removed — even when the source file was re-parsed or pruned.
 */
export interface RemovedTurn {
    /** Id of the removed message (matches `Message.id`) */
    messageId: string;
    /** 0-based index the message had in the original conversation */
    messageIndex: number;
    role: MessageRole;
    /** Full text of the removed turn */
    content: string;
    /** ISO timestamp of the original message, when recorded */
    timestamp?: string;
    /** ISO-8601 — when the user removed the turn */
    removedAt: string;
}

/** Feature 34 — Action item extracted from or manually added to a session */
export interface ActionItem {
    id: string;
    text: string;
    done: boolean;
    createdAt: string;
    source: 'extracted' | 'manual';
    /** 0-based message index within the session — populated by heuristic extractor */
    messageIndex?: number;
    /** Whether this action item has been verified by an LLM pass */
    verified?: boolean;
}

/** Feature 25 — Git context captured at session-open time */
export interface GitContext {
    branch: string;
    headCommit?: string;   // short SHA (7 chars)
    repoRoot?: string;
}

// Add gitContext to Session is done below (see Session interface)
// This type lives here so it can be imported independently.

/**
 * A pull request referenced by a session — one entry of the reader's
 * `Pull Requests` entity dropdown.
 *
 * Only facts live here; the label the dropdown shows (`#123`, `owner/repo#123`)
 * is derived by the view layer (`src/views/sessionEntities.ts`), because it
 * depends on whether two repositories share a PR number in the same session.
 */
export interface PullRequestEntity {
    /** Number the platform assigned to the PR, e.g. `123` for `…/pull/123`. */
    number: number;
    /** Repository the PR belongs to — `owner/repo` (GitLab: `group/sub/repo`). */
    repo?: string;
    /** Platform host, e.g. `github.com`. */
    host?: string;
    /**
     * Clickable URL on the PR platform. Absent when only a bare `PR #123`
     * mention exists and the repository (or its platform) could not be
     * determined — the dropdown then still lists it, just without a link.
     */
    url?: string;
}

/** Structured entities extracted from session content (Feature 19) */
export interface ExtractedEntities {
    /** Source file paths mentioned in the session */
    filePaths: string[];
    /** Function and class names mentioned */
    functionNames: string[];
    /** Error messages, codes, and HTTP status codes */
    errors: string[];
    /** Decision phrases ("I decided to...", "we chose...", etc.) */
    decisions: string[];
    /**
     * Feature 53 — absolute URIs mentioned in the session — `http(s)://…` links and
     * scheme-less `www.…` URLs (e.g. `http://www.google.com`).
     *
     * Optional so metadata persisted by extractors older than
     * `ENTITIES_VERSION` 4 (which had no URI pass) stays readable.
     */
    uris?: string[];
    /**
     * Pull requests referenced by the session — full PR URLs (GitHub, GitLab,
     * Bitbucket, Azure DevOps) and bare `PR #123` mentions resolved against the
     * session's repository.
     *
     * Optional so metadata persisted by extractors older than
     * `ENTITIES_VERSION` 5 (which had no PR pass) stays readable.
     */
    pullRequests?: PullRequestEntity[];
    /** Semantic entities from the LLM pass (frameworks, APIs, concepts, tools, languages) */
    semantic?: string[];
}
