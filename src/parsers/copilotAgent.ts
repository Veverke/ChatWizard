/**
 * src/parsers/copilotAgent.ts
 *
 * GitHub Copilot "agent host" sessions (VS Code 1.146+ / Copilot Chat 1.0+).
 *
 * Newer VS Code moved Copilot chat history out of
 * `workspaceStorage/<hash>/chatSessions/*.jsonl` into the Copilot home:
 *
 *   <COPILOT_HOME || ~/.copilot>/session-state/<sessionId>/
 *     workspace.yaml    ← title (`name`), cwd, git branch, created/updated
 *     events.jsonl      ← the transcript (one JSON event per line)
 *
 * `events.jsonl` event kinds this parser renders:
 *   - `session.start`         → model (`data.selectedModel`) + cwd/git context
 *   - `user.message`          → user turn (`data.content`)
 *   - `assistant.turn_start`  → timing only: the turn's start, which dates the
 *                               reasoning chip (`Thought for Ns`)
 *   - `assistant.message`     → the assistant turn: its reasoning
 *                               (`data.reasoningText` / `data.reasoningBlocks`)
 *                               as a `thinking` chip, then `data.content` as
 *                               prose, then one chip per `data.toolRequests`
 *                               entry. A turn with neither prose nor a tool call
 *                               — an interrupted model — still surfaces through
 *                               its reasoning chip.
 *   - `tool.execution_start` / `tool.execution_complete` → the tool chips and
 *                               their outcome (exit code, output, error)
 *
 * The model's own "brain work" is the `thinking` chip: without it an agent chat
 * reads as a bare answer ("I'll start by checking prior context and the existing
 * docs.") with no trace of *why* the next command was chosen — the exact part of
 * an aborted conversation that is worth resuming from.
 *
 * `model.*` / `session.usage*` events are host telemetry (token counts, the
 * hidden classifier calls, timing) and carry no chat content, so they are not
 * rendered.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
    CodeBlock,
    Message,
    MessageBlock,
    MessageCommandBlock,
    MessageFileEditBlock,
    MessageThinkingBlock,
    ParseResult,
    Session,
    SessionTruncation,
} from '../types/index';
import { extractCodeBlocks } from './copilot';
import {
    capOutput,
    classifyAgentTool,
    extractCommands,
    extractContent,
    extractCwd,
    extractFileEditPath,
    extractPatch,
    extractSearchReplace,
    extractShell,
    fileOperationOf,
    resultToText,
} from './agentToolMapping';
import {
    buildSearchReplaceDiff,
    countPatchLines,
    countSearchReplaceLines,
} from '../logs/diffText';
import { capMessageBlocks, capPayload } from './blockPayload';
import { isUnfinishedTailLine, readJsonlHead } from './jsonlRead';
import { getCopilotAgentHostTitle } from '../readers/copilotAgentHostDb';

/** Cap on the stdout/stderr summary attached to a command block. */
const MAX_OUTPUT_CHARS = 4_000;

/** Maximum transcript size (bytes) read in one go. */
export const COPILOT_AGENT_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB

/** Maximum number of events replayed from one transcript. */
export const COPILOT_AGENT_MAX_EVENTS = 50_000;

const MAX_FILE_BYTES = COPILOT_AGENT_MAX_FILE_BYTES;
const MAX_EVENTS = COPILOT_AGENT_MAX_EVENTS;

/** Maximum characters kept in a title derived from the first user turn. */
const MAX_TITLE_CHARS = 120;

/**
 * Workspace id for agent-host sessions.
 *
 * Copilot chats in `~/.copilot/session-state` are global (not tied to a VS Code
 * workspace hash), so they get a stable synthetic id. `CacheManager.loadAll`
 * treats it as a global workspace id, and the workspace-path scope filter does
 * not narrow it (each session carries its own `cwd`).
 */
export const COPILOT_AGENT_WORKSPACE_ID = 'copilot-agent';

/** Shape of one `events.jsonl` line (only the fields we read). */
export interface CopilotAgentEvent {
    type?: string;
    data?: Record<string, unknown>;
    id?: string;
    timestamp?: string;
    parentId?: string | null;
}

/** Parsed YAML block-scalar header (`|`, `|-`, `|+`, `>`, `>-`, `>+`, optional indent indicator). */
interface BlockScalarHeader {
    /** `>` (folded) instead of `|` (literal). */
    folded: boolean;
    /** `-` strips trailing newlines, `+` keeps them, `''` clips to one. */
    chomp: '' | '-' | '+';
    /** Explicit indentation indicator (`|2`), 0 when absent. */
    indentIndicator: number;
}

/**
 * Recognizes a block-scalar header, e.g. `|-` in `name: |-`.
 * Returns `null` for ordinary scalars.
 */
function parseBlockScalarHeader(value: string): BlockScalarHeader | null {
    if (value.length === 0 || (value[0] !== '|' && value[0] !== '>')) { return null; }
    if (value.length > 3) { return null; }

    let chomp: '' | '-' | '+' = '';
    let indentIndicator = 0;
    for (const ch of value.slice(1)) {
        if (ch === '-' || ch === '+') {
            if (chomp !== '') { return null; }
            chomp = ch;
        } else if (ch >= '1' && ch <= '9') {
            if (indentIndicator !== 0) { return null; }
            indentIndicator = Number(ch);
        } else {
            return null;
        }
    }
    return { folded: value[0] === '>', chomp, indentIndicator };
}

/** Number of leading whitespace characters (YAML indentation). */
function indentationOf(line: string): number {
    return line.length - line.trimStart().length;
}

/** Folds the lines of a `>`-style block scalar (single breaks → spaces, blank lines → newlines). */
function foldBlockLines(lines: string[]): string {
    let folded = '';
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (i === 0) {
            folded = line;
        } else if (line === '' || lines[i - 1] === '') {
            folded += `\n${line}`;
        } else {
            folded += ` ${line}`;
        }
    }
    return folded;
}

/**
 * Reads the indented body of a block scalar starting after its header line.
 *
 * @returns the scalar text (chomped per the header) and the index of the first
 *          line that is no longer part of the scalar.
 */
function readBlockScalar(
    lines: string[],
    startIndex: number,
    header: BlockScalarHeader
): { text: string; nextIndex: number } {
    let blockIndent = header.indentIndicator;
    if (blockIndent === 0) {
        // Derive the indentation from the first non-empty line. A sibling key at
        // column 0 means the block is empty (e.g. `name: |-` followed by `cwd:`).
        let probe = startIndex;
        while (probe < lines.length && lines[probe].trim().length === 0) { probe++; }
        const detected = probe < lines.length ? indentationOf(lines[probe]) : 0;
        if (detected === 0) {
            return { text: '', nextIndex: startIndex };
        }
        blockIndent = detected;
    }

    const body: string[] = [];
    let index = startIndex;
    for (; index < lines.length; index++) {
        const line = lines[index];
        if (line.trim().length === 0) {
            body.push('');
            continue;
        }
        if (indentationOf(line) < blockIndent) { break; }
        body.push(line.slice(blockIndent));
    }

    // Trailing blank lines are chomping markers, not content.
    while (body.length > 0 && body[body.length - 1].trim() === '') { body.pop(); }

    let text = header.folded ? foldBlockLines(body) : body.join('\n');
    if (text.length > 0 && header.chomp !== '-') {
        text += '\n'; // clip (`''`) / keep (`+`) — one trailing break is enough here
    }
    return { text, nextIndex: index };
}

/** Expands the escape sequences YAML allows inside a double-quoted scalar. */
function unescapeDoubleQuoted(value: string): string {
    return value.replace(/\\(x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[\s\S])/g, (match, esc: string) => {
        switch (esc[0]) {
            case '0': return '\0';
            case 'a': return '\x07';
            case 'b': return '\b';
            case 't': return '\t';
            case 'n': return '\n';
            case 'v': return '\v';
            case 'f': return '\f';
            case 'r': return '\r';
            case 'e': return '\x1b';
            case ' ': return ' ';
            case '"': return '"';
            case '/': return '/';
            case '\\': return '\\';
            case 'N': return '\u0085';
            case '_': return '\u00a0';
            case 'L': return '\u2028';
            case 'P': return '\u2029';
            case 'x':
            case 'u':
            case 'U': {
                const codePoint = parseInt(esc.slice(1), 16);
                return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10FFFF
                    ? String.fromCodePoint(codePoint)
                    : match;
            }
            default: return match;
        }
    });
}

/** Removes the quoting of a single-line YAML scalar and unescapes it. */
function unquoteYamlScalar(value: string): string {
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        return unescapeDoubleQuoted(value.slice(1, -1));
    }
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
        return value.slice(1, -1).replace(/''/g, "'");
    }
    return value;
}

/**
 * Parse the small YAML dialect Copilot writes to `workspace.yaml`
 * (flat `key: value` pairs, optional single/double quotes, `|`/`>` block
 * scalars).
 *
 * Block scalars matter for the title: Copilot writes `name: |-` followed by an
 * indented multi-line prompt for auto-titled chats (child chats inherited from
 * a parent session, for example), and newer builds instead use a double-quoted
 * scalar with `\r\n` escapes. Both must resolve to the chat's title rather than
 * to the literal `|-` marker or to the raw escape text.
 *
 * Deliberately not a general YAML parser: the file only ever holds scalars,
 * and pulling in a YAML dependency for this would be overkill.
 */
export function parseCopilotAgentWorkspaceYaml(raw: string): Record<string, string> {
    const result: Record<string, string> = {};
    const lines = raw.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed.length === 0 || trimmed.startsWith('#')) { continue; }
        const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
        if (!match) { continue; }

        const key = match[1];
        const inline = match[2].trim();
        const header = parseBlockScalarHeader(inline);
        if (header) {
            const { text, nextIndex } = readBlockScalar(lines, i + 1, header);
            result[key] = text;
            i = nextIndex - 1;
            continue;
        }
        result[key] = unquoteYamlScalar(inline);
    }
    return result;
}

/** Strip the `<current_datetime>…</current_datetime>` wrapper Copilot prepends. */
export function stripCopilotAgentPreamble(text: string): string {
    return text.replace(/<current_datetime>[\s\S]*?<\/current_datetime>/gi, '').trim();
}

/** First non-empty line of a text, capped at MAX_TITLE_CHARS. */
function firstLine(text: string): string {
    const line = text.split('\n').map(l => l.trim()).find(l => l.length > 0) ?? '';
    return line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS)}…` : line;
}

/**
 * Reads the raw `workspace.yaml` metadata of an agent-host session.
 *
 * Returns an empty object when the file is missing or unreadable — a chat
 * started seconds ago may only have its transcript.
 *
 * @param sessionDir Absolute path of `…/session-state/<sessionId>`.
 */
export function readCopilotAgentWorkspaceMeta(sessionDir: string): Record<string, string> {
    try {
        return parseCopilotAgentWorkspaceYaml(
            fs.readFileSync(path.join(sessionDir, 'workspace.yaml'), 'utf8')
        );
    } catch {
        return {};
    }
}

/**
 * The chat title carried by `workspace.yaml`, or `undefined` when it has none.
 *
 * Copilot writes the *first prompt* here (`name`) and only rewrites it on older
 * builds, so this is the second-ranked carrier: the VS Code agent-host database
 * is where a rename actually lands today (see `copilotAgentSourceTitle`).
 * Exported so the live/warm-start title refresh uses the exact rule this parser
 * applies and cannot drift from it.
 */
export function copilotAgentTitleFromMeta(meta: Record<string, string>): string | undefined {
    const title = firstLine(meta['name'] ?? '');
    return title.length > 0 ? title : undefined;
}

/**
 * The title a Copilot agent-host session is *shown with*, without parsing the
 * transcript.
 *
 * Two carriers, in priority order:
 *
 *   1. the VS Code agent-host database (`globalStorage/agent-host.db`) — the
 *      title the Copilot chat list shows, and **the only place a rename lands**:
 *      renaming a chat rewrites neither `workspace.yaml` nor `events.jsonl`;
 *   2. `workspace.yaml`'s `name` — the first prompt; authoritative only on
 *      builds that predate the agent-host database (or when the database has no
 *      row for this chat yet).
 *
 * `undefined` means "the transcript decides" — the caller falls back to the
 * first user message, which is what a chat without either carrier shows.
 *
 * Both the parser and the watcher's title refresh go through this function, so
 * the two can never disagree (a disagreement shows up as a phantom rename).
 */
export function copilotAgentSourceTitle(
    sessionId: string,
    meta: Record<string, string>
): string | undefined {
    const hostTitle = getCopilotAgentHostTitle(sessionId);
    if (hostTitle) {
        const normalized = firstLine(hostTitle);
        if (normalized.length > 0) { return normalized; }
    }
    return copilotAgentTitleFromMeta(meta);
}

/**
 * `copilotAgentSourceTitle` for a session directory: reads the ~300-byte
 * `workspace.yaml` and consults the (already primed) agent-host title cache.
 *
 * @param sessionDir Absolute path of `…/session-state/<sessionId>`.
 */
export function readCopilotAgentSourceTitle(sessionDir: string): string | undefined {
    return copilotAgentSourceTitle(
        path.basename(sessionDir),
        readCopilotAgentWorkspaceMeta(sessionDir)
    );
}

/**
 * Normalizes a `content` value: Copilot writes a plain string today, but a
 * future/other producer may send the multimodal `[{type:'text', text}]` array
 * shape (as Cline 4.x does) — accept both.
 */
function contentToText(value: unknown): string {
    if (typeof value === 'string') { return value; }
    if (!Array.isArray(value)) { return ''; }
    return value
        .filter((part): part is { type?: string; text?: string } => !!part && typeof part === 'object')
        .filter(part => part.type === 'text' && typeof part.text === 'string')
        .map(part => part.text as string)
        .join('');
}

/**
 * Reasoning of one `assistant.message` — the text the Copilot chat shows when
 * its "Thinking" / "Finished" chip is expanded.
 *
 * Two carriers, in priority order:
 *
 *   1. `reasoningText` — the flattened summary Copilot renders verbatim (measured
 *      on a real transcript: *"I'm treating this as a diagram request, and since
 *      the instructions call for ChatWizard MCP tools on architecture questions…"*).
 *   2. `reasoningBlocks.blocks[].thinking` — the same reasoning in provider shape
 *      (`{ provider: 'anthropic-messages', blocks: [{ type: 'thinking', thinking,
 *      signature }] }`), used when a provider logs blocks with no flat summary.
 *
 * `reasoningOpaque` is deliberately ignored: it is the encrypted/signature blob,
 * not readable text.
 *
 * Returns `''` when the turn logged no reasoning — a plain continuation turn has
 * none, and an empty chip must not be invented.
 */
export function extractCopilotAgentReasoning(data: Record<string, unknown>): string {
    const summary = contentToText(data['reasoningText']).trim();
    if (summary.length > 0) { return summary; }

    const payload = data['reasoningBlocks'];
    if (!payload || typeof payload !== 'object') { return ''; }
    const blocks = (payload as { blocks?: unknown }).blocks;
    if (!Array.isArray(blocks)) { return ''; }

    return blocks
        .filter((block): block is { type?: string; thinking?: string } => !!block && typeof block === 'object')
        .filter((block) => block.type === 'thinking' && typeof block.thinking === 'string')
        .map((block) => (block.thinking as string).trim())
        .filter((text) => text.length > 0)
        .join('\n\n');
}

/**
 * The `thinking` chip for one assistant turn's reasoning.
 *
 * `durationMs` spans the turn's `assistant.turn_start` → the `assistant.message`
 * that carries the reasoning, which is the model's time-to-first-token: measured
 * on an agent-host transcript, 4 253 ms against the usage record's
 * `timeToFirstTokenMs` of 4 056 ms. That is the same span VS Code labels
 * "Thought for Ns", so the chip shows a duration instead of a bare "Thought"
 * whenever both events are present (a `fullRead` of a transcript whose head was
 * cut may have the message without its turn start — then it stays undated).
 */
function thinkingBlockFromReasoning(
    reasoning: string,
    turnStartedAt: string | undefined,
    timestamp: string | undefined
): MessageThinkingBlock {
    const block: MessageThinkingBlock = { kind: 'thinking', text: reasoning };
    if (!turnStartedAt) { return block; }

    block.startedAt = turnStartedAt;
    if (timestamp) {
        const elapsed = Date.parse(timestamp) - Date.parse(turnStartedAt);
        if (Number.isFinite(elapsed) && elapsed > 0) { block.durationMs = elapsed; }
    }
    return block;
}

/**
 * Blocks for one agent-host tool invocation.
 *
 * `events.jsonl` names tools the same way Cline 4.x does (`run_in_terminal`,
 * `create_file`, …), so the shared vocabulary decides the block kind — exactly
 * once, for both the reader and the Commands view.
 */
function blocksFromInvocation(
    toolName: string,
    input: unknown,
    cwd?: string
): MessageBlock[] {
    const kind = classifyAgentTool(toolName);
    const blocks: MessageBlock[] = [];

    if (kind === 'command') {
        const commandCwd = extractCwd(input) ?? cwd;
        const shell = extractShell(input);
        for (const commandText of extractCommands(input)) {
            const block: MessageCommandBlock = { kind: 'command', commandText, toolId: toolName };
            if (commandCwd) { block.cwd = commandCwd; }
            if (shell) { block.shell = shell; }
            blocks.push(block);
        }
        return blocks;
    }

    if (kind === 'fileOp' || kind === 'diff') {
        // A patch-only call (`apply_patch` with `*** Begin Patch` as its whole
        // argument) names its target inside the patch, not in an argument.
        const filePath = extractFileEditPath(input) ?? '(unknown)';
        const operation = kind === 'diff' ? 'patch' : fileOperationOf(toolName);
        const block: MessageFileEditBlock = {
            kind: 'fileEdit',
            operation,
            filePath,
            toolId: toolName,
        };
        const payload = extractPatch(input);
        if (payload) {
            block.diffText = payload;
            const counts = countPatchLines(payload);
            block.addedLines = counts.added;
            block.removedLines = counts.removed;
        } else {
            const searchReplace = extractSearchReplace(input);
            if (searchReplace && (searchReplace.search.length > 0 || searchReplace.replace.length > 0)) {
                block.diffText = buildSearchReplaceDiff(filePath, searchReplace.search, searchReplace.replace);
                const counts = countSearchReplaceLines(searchReplace.search, searchReplace.replace);
                block.addedLines = counts.added;
                block.removedLines = counts.removed;
            }
        }
        // A whole-file create has no pre-image to diff, but its size is worth
        // showing on the chip (`✎ Created notes.md +42`).
        if (operation === 'create' && block.addedLines === undefined) {
            const content = extractContent(input);
            if (content) {
                block.addedLines = content.split('\n').length;
                block.removedLines = 0;
            }
        }
        blocks.push(block);
        return blocks;
    }

    const args = input !== null && typeof input === 'object' && !Array.isArray(input)
        ? input as Record<string, unknown>
        : undefined;
    let pretty: string | undefined;
    try {
        pretty = args ? JSON.stringify(args, null, 2) : undefined;
    } catch {
        pretty = undefined;
    }
    const capped = capPayload(pretty);
    const block: MessageBlock = { kind: 'tool', toolId: toolName, label: toolName };
    if (capped.text) {
        (block as { input?: string }).input = capped.text;
        if (capped.truncated) { (block as { truncated?: boolean }).truncated = true; }
    }
    blocks.push(block);
    return blocks;
}

/** Attach a `tool.execution_complete` outcome to the blocks it produced. */
function applyCompletion(blocks: MessageBlock[], success: boolean | undefined, output: string | undefined): void {
    const commands = blocks.filter((block): block is MessageCommandBlock => block.kind === 'command');
    for (const command of commands) {
        if (success !== undefined) { command.exitCode = success ? 0 : 1; }
        if (output) {
            if (success === false) { command.errorText = command.errorText ?? output; }
            else { command.output = command.output ?? output; }
        }
    }
    if (commands.length > 0) { return; }
    for (const block of blocks) {
        if (block.kind !== 'tool') { continue; }
        if (success !== undefined) { block.status = success ? 'ok' : 'error'; }
        if (output) {
            if (success === false) { block.error = block.error ?? output; }
            else { block.result = block.result ?? output; }
        }
    }
}

/**
 * Options for `parseCopilotAgentSession`.
 */
export interface CopilotAgentParseOptions {
    /**
     * Read the transcript **without** the byte / event budget.
     *
     * The budget keeps a routine 170 MB agent transcript from costing the
     * extension host a full replay on every startup, at the price of indexing
     * only its head (the chat is then flagged ✂). This flag is set by exactly
     * one caller: the reader's "Load all messages" on a session already known
     * to be capped — the moment a user explicitly asks for the whole
     * conversation, and the only moment where paying for it is what they want.
     */
    fullRead?: boolean;
}

/**
 * Reads a Copilot agent-host session directory and returns a `ParseResult`.



 *
 * @param sessionDir  Absolute path of `…/session-state/<sessionId>`.
 * @param workspaceId Optional workspace id (defaults to the session's cwd).
 * @param options     `fullRead: true` lifts the read budget (see above).
 */
export function parseCopilotAgentSession(
    sessionDir: string,
    workspaceId?: string,
    options?: CopilotAgentParseOptions
): ParseResult {
    const errors: string[] = [];
    const fullRead = options?.fullRead === true;
    /** Set when the transcript outgrew the budget: the chat is a *prefix* of it. */
    let truncated: SessionTruncation | undefined;
    const sessionId = path.basename(sessionDir);
    const eventsFile = path.join(sessionDir, 'events.jsonl');

    // ── workspace.yaml (optional) ────────────────────────────────────────────
    // Absent for a session started seconds ago; never fatal. This is also the
    // only place a chat *rename* is recorded (see `copilotAgentTitleFromMeta`).
    const meta: Record<string, string> = readCopilotAgentWorkspaceMeta(sessionDir);

    const emptySession = (): Session => ({
        id: sessionId,
        title: 'Untitled Session',
        source: 'copilot',
        workspaceId: workspaceId ?? COPILOT_AGENT_WORKSPACE_ID,
        workspacePath: meta['cwd'] || meta['git_root'] || undefined,
        messages: [],
        filePath: eventsFile,
        createdAt: meta['created_at'] ?? new Date(0).toISOString(),
        updatedAt: meta['updated_at'] ?? new Date(0).toISOString(),
    });

    // ── events.jsonl (required) ──────────────────────────────────────────────
    let raw: string;
    let fileSizeBytes: number | undefined;
    try {
        const stat = fs.statSync(eventsFile);
        fileSizeBytes = stat.size;
        if (stat.size > MAX_FILE_BYTES && !fullRead) {
            // A long agent session logs every tool event, so this transcript
            // routinely outgrows the parse budget. Reading its *head* keeps the
            // chat in the index — the truncation is recorded on the session
            // (`truncated`), so the reader shows a ✂ banner and the Sessions
            // view badges the row, instead of the chat vanishing from the index
            // (which is all a skipped parse used to do).
            raw = readJsonlHead(eventsFile, MAX_FILE_BYTES);
            truncated = { limit: 'bytes', kept: MAX_FILE_BYTES, totalBytes: stat.size };
        } else {
            raw = fs.readFileSync(eventsFile, 'utf8');
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Failed to read events.jsonl: ${msg}`);
        return { session: emptySession(), errors };
    }

    const messages: Message[] = [];
    let model: string | undefined;
    let cwd: string | undefined;
    let firstTs: string | undefined;
    let lastTs: string | undefined;

    /** `toolCallId` → the blocks that invocation produced (for the completion). */
    const blocksByCallId = new Map<string, MessageBlock[]>();
    /** The assistant message currently receiving tool activity. */
    let currentAssistant: Message | undefined;
    /** ISO timestamp of the current turn's `assistant.turn_start` (reasoning timing). */
    let turnStartedAt: string | undefined;

    const ensureAssistant = (timestamp: string | undefined): Message => {
        if (currentAssistant) { return currentAssistant; }
        const messageIndex = messages.length;
        const message: Message = {
            id: `${sessionId}-${messageIndex}`,
            role: 'assistant',
            content: '',
            blocks: [],
            codeBlocks: [] as CodeBlock[],
            timestamp,
        };
        messages.push(message);
        currentAssistant = message;
        return message;
    };

    const appendBlocks = (produced: MessageBlock[], timestamp: string | undefined): void => {
        if (produced.length === 0) { return; }
        const target = ensureAssistant(timestamp);
        target.blocks = [...(target.blocks ?? []), ...produced];
    };

    const lines = raw.split('\n');
    const eventBudget = fullRead ? Number.POSITIVE_INFINITY : MAX_EVENTS;
    for (let i = 0; i < lines.length && i < eventBudget; i++) {
        const line = lines[i].trim();
        if (line.length === 0) { continue; }

        let event: CopilotAgentEvent;
        try {
            event = JSON.parse(line) as CopilotAgentEvent;
        } catch {
            // The last line of an append-only transcript is the one the writer
            // is still appending — this parser runs on every file change, so a
            // half-written line is expected, not a parse failure.
            if (!isUnfinishedTailLine(raw, lines, i)) {
                errors.push(`Line ${i + 1}: invalid JSON`);
            }
            continue;
        }
        if (!event || typeof event !== 'object') { continue; }

        if (typeof event.timestamp === 'string' && event.timestamp.length > 0) {
            if (!firstTs) { firstTs = event.timestamp; }
            lastTs = event.timestamp;
        }

        const data = event.data ?? {};
        switch (event.type) {
            case 'session.start': {
                if (typeof data['selectedModel'] === 'string' && !model) {
                    model = data['selectedModel'];
                }
                const context = data['context'];
                if (context && typeof context === 'object') {
                    const ctx = context as Record<string, unknown>;
                    if (typeof ctx['cwd'] === 'string' && !cwd) { cwd = ctx['cwd']; }
                }
                break;
            }
            case 'assistant.turn_start': {
                // A turn boundary is not a chat turn: only its timing is kept, so
                // the reasoning chip of the message that follows can be dated.
                if (typeof event.timestamp === 'string' && event.timestamp.length > 0) {
                    turnStartedAt = event.timestamp;
                }
                break;
            }
            case 'user.message': {
                const content = stripCopilotAgentPreamble(contentToText(data['content']));
                if (!content) { break; }
                // A real prompt closes the previous assistant turn: later tool
                // activity belongs to the reply that follows this prompt.
                currentAssistant = undefined;
                const messageIndex = messages.length;
                messages.push({
                    id: `${sessionId}-${messageIndex}`,
                    role: 'user',
                    content,
                    codeBlocks: [] as CodeBlock[],
                    timestamp: event.timestamp,
                });
                break;
            }
            case 'assistant.message': {
                const content = contentToText(data['content']).trim();
                const requests = Array.isArray(data['toolRequests'])
                    ? data['toolRequests'] as Array<Record<string, unknown>>
                    : [];

                const blocks: MessageBlock[] = [];
                // Reasoning is the first thing the model produced in this turn, so
                // its chip leads: before the prose it introduces and before the
                // tool calls it decided on. It stays out of `content` — reasoning
                // is never part of a message's text (the renderer, the Markdown
                // serializer and the Commands projection all rely on that).
                const reasoning = extractCopilotAgentReasoning(data);
                if (reasoning) {
                    blocks.push(thinkingBlockFromReasoning(reasoning, turnStartedAt, event.timestamp));
                }
                if (content) { blocks.push({ kind: 'text', text: content }); }
                for (const request of requests) {
                    const toolName = typeof request['name'] === 'string' ? request['name'] : '';
                    if (!toolName) { continue; }
                    const produced = blocksFromInvocation(toolName, request['arguments'], meta['cwd'] || meta['git_root'] || cwd);
                    blocks.push(...produced);
                    const callId = typeof request['toolCallId'] === 'string' ? request['toolCallId'] : undefined;
                    if (callId) { blocksByCallId.set(callId, produced); }
                }

                // Tool-only and reasoning-only turns carry no prose, but they exist
                // and the Commands view numbers messages by this array — so they are
                // kept. The reasoning-only case is the aborted model: its chip is
                // the only record of what it had worked out before it stopped.
                if (blocks.length === 0) { break; }
                const messageIndex = messages.length;
                const message: Message = {
                    id: `${sessionId}-${messageIndex}`,
                    role: 'assistant',
                    content,
                    blocks: capMessageBlocks(blocks),
                    codeBlocks: extractCodeBlocks(content, sessionId, messageIndex),
                    timestamp: event.timestamp,
                };
                messages.push(message);
                currentAssistant = message;
                break;
            }
            case 'tool.execution_start': {
                const toolName = typeof data['toolName'] === 'string' ? data['toolName'] : '';
                if (!toolName) { break; }
                const produced = blocksFromInvocation(toolName, data['arguments'], meta['cwd'] || meta['git_root'] || cwd);
                const callId = typeof data['toolCallId'] === 'string' ? data['toolCallId'] : undefined;
                if (callId) {
                    if (blocksByCallId.has(callId)) { break; }
                    blocksByCallId.set(callId, produced);
                }
                appendBlocks(produced, event.timestamp);
                break;
            }
            case 'tool.execution_complete': {
                const callId = typeof data['toolCallId'] === 'string' ? data['toolCallId'] : undefined;
                const produced = callId ? blocksByCallId.get(callId) : undefined;
                if (produced) {
                    const success = typeof data['success'] === 'boolean' ? data['success'] : undefined;
                    const output = capOutput(resultToText(data['result']), MAX_OUTPUT_CHARS);
                    applyCompletion(produced, success, output);
                }
                break;
            }
            default:
                break;
        }
    }

    if (!fullRead && lines.length > MAX_EVENTS) {
        // The event budget is a second, independent cap: it can only bite when
        // the whole file was read, and it means the same thing as the byte cap —
        // this chat is a *prefix* of the conversation, not a damaged copy of it.
        // A `fullRead` parse replays every event on purpose, so the overrun is
        // its expected outcome rather than something to report.
        truncated = truncated ?? { limit: 'events', kept: MAX_EVENTS, totalBytes: fileSizeBytes };
    }

    const workspacePath = meta['cwd'] || meta['git_root'] || cwd;
    const firstUser = messages.find(m => m.role === 'user')?.content ?? '';
    // Title rule, in one place (see `copilotAgentSourceTitle`): the title the
    // Copilot chat list shows (agent-host DB — the only carrier a *rename*
    // updates), else `workspace.yaml`'s `name` (possibly a whole multi-line
    // prompt — block scalar or escaped \r\n — of which only the first line is
    // the title; never surface the raw `|-` marker), else the first user turn.
    const title = copilotAgentSourceTitle(sessionId, meta) ?? (firstLine(firstUser) || 'Untitled Session');

    let createdAt = meta['created_at'] || firstTs;
    let updatedAt = meta['updated_at'] || lastTs;
    if (!createdAt || !updatedAt) {
        try {
            const mtime = fs.statSync(eventsFile).mtime.toISOString();
            if (!createdAt) { createdAt = mtime; }
            if (!updatedAt) { updatedAt = mtime; }
        } catch {
            // ignore — epoch fallback below
        }
    }

    return {
        session: {
            id: sessionId,
            title,
            source: 'copilot',
            workspaceId: workspaceId ?? COPILOT_AGENT_WORKSPACE_ID,
            workspacePath,
            model,
            messages,
            filePath: eventsFile,
            fileSizeBytes,
            createdAt: createdAt ?? new Date(0).toISOString(),
            updatedAt: updatedAt ?? new Date(0).toISOString(),
            // Non-fatal problems (malformed lines) belong on the
            // session: the Sessions view renders them as a ⚠ badge + banner and
            // the cache persists them, so a damaged transcript stays visible
            // after a restart instead of only in the output channel.
            ...(errors.length > 0 ? { parseErrors: errors } : {}),
            // A capped transcript is a *different* fact: nothing failed to
            // parse, the rest was never read. Kept apart so the ✂ badge, the
            // reader banner and "Load all messages" (which re-reads the whole
            // file) can be driven by it without claiming an error.
            ...(truncated ? { truncated } : {}),
        },
        errors,
    };
}
