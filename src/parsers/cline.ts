// src/parsers/cline.ts

import * as fs from 'fs';
import * as path from 'path';
import {
    CodeBlock,
    Message,
    MessageBlock,
    MessageCommandBlock,
    MessageFileEditBlock,
    MessageFileEditOperation,
    ParseResult,
    Session,
    SessionTruncation,
} from '../types/index';
import { extractCodeBlocks } from './claude';
import {
    classifyAgentTool,
    extractCommands,
    extractCwd,
    extractFileEditPath,
    extractPatch,
    extractSearchReplace,
    fileOperationOf,
} from './agentToolMapping';
import {
    buildSearchReplaceDiff,
    countPatchLines,
    countSearchReplaceLines,
    parseSearchReplaceBlock,
} from '../logs/diffText';
import { BlockPayloadLimits, capMessageBlocks, capPayload } from './blockPayload';

/** Maximum allowed file size (bytes) for api_conversation_history.json. */
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB

/** Maximum number of entries in the parsed conversation array. */
const MAX_ARRAY_LENGTH = 50_000;

/** Maximum characters to keep in a title derived from the first user message. */
const MAX_TITLE_CHARS = 120;

/**
 * Options for one parse pass.
 *
 * Both parsers below read against budgets (`MAX_FILE_BYTES`, `MAX_ARRAY_LENGTH`)
 * because a Cline transcript is rewritten on every turn and a single huge task
 * would otherwise cost a full read on every startup. Hitting a budget is **not**
 * an error: nothing failed to parse, the rest was never read. It travels as
 * `Session.truncated` instead, so the chat is still listed (badged ✂ in
 * Sessions) and the reader can offer to read the rest.
 *
 * `fullRead` lifts both budgets. It is set by exactly one caller — the reader's
 * "Load all messages" on a capped chat (`src/parsers/fullReparse.ts`) — and only
 * because the user asked for that one transcript, at that moment.
 */
export interface ClineParseOptions {
    /** Read every byte of the transcript, ignoring the parser's read budgets. */
    fullRead?: boolean;
}

// ─── Raw JSON shapes ───────────────────────────────────────────────────────

interface ContentPart {
    type: string;
    text?: string;
    /** `type: 'thinking'` */
    thinking?: string;
    /** `type: 'tool_use'` */
    id?: string;
    name?: string;
    input?: unknown;
    /** `type: 'tool_result'` */
    tool_use_id?: string;
    content?: unknown;
    is_error?: boolean;
    success?: boolean;
}

interface ApiEntry {
    role: 'user' | 'assistant';
    content: string | ContentPart[];
}

interface UiMessage {
    ts?: number;
    type?: string;
    say?: string;
    ask?: string;
    text?: string;
    cwd?: string;
    model?: string;
    modelInfo?: { modelId?: string; providerId?: string; mode?: string };
    /** Legacy `ask: 'command'` payloads (an XML envelope carrying command + path). */
    commandString?: string;
    commandType?: string;
    /** Legacy `ask: 'tool_use'` / `ask: 'use_mcp_tool'` payloads. */
    toolName?: string;
    toolParam?: unknown;
}

/** Strip common terminal ANSI escape sequences from a captured line. */
export function cleanTerminalText(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007|\u001b[()][0-9A-Z]|\u001b[=>]/g, '');
}

/**
 * Extract the relevant pieces from a Cline XML-style command payload, e.g.
 *
 *   <execute_command>
 *   <command>npm test</command>
 *   <requires_approval>false</requires_approval>
 *   </execute_command>
 *
 * Returns the wrapped command, optional path, optional content and the outer
 * tag name; a plain string (already a command) is returned as-is.
 */
export function parseCommandStringXml(commandString: string): {
    firstTag?: string;
    command?: string;
    path?: string;
    content?: string;
} {
    const trimmed = commandString.trim();
    const match = /^<([A-Za-z_][A-Za-z0-9_]*)>([\s\S]*)<\/\1>\s*$/.exec(trimmed);
    if (!match) {
        return { command: trimmed };
    }
    const firstTag = match[1];
    const body = match[2];
    const grab = (name: string): string | undefined => {
        const found = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body);
        return found ? found[1].trim() : undefined;
    };
    return {
        firstTag,
        command: grab('command') ?? grab('text') ?? body.trim(),
        path: grab('path') ?? grab('file_path'),
        content: grab('content'),
    };
}

// ─── Tool → block conversion (shared by v3 and v4) ─────────────────────────

/** `ask: 'command'` file-mutating command types → their operation. */
const CLINE_COMMAND_FILE_OPS: Readonly<Record<string, MessageFileEditOperation>> = {
    write_to_file: 'patch',
    writeToFile: 'patch',
    apply_diff: 'patch',
    applyDiff: 'patch',
    apply_patch: 'patch',
    applyPatch: 'patch',
    editFile: 'patch',
    edit_file: 'patch',
    insert_content: 'patch',
    newFileCreated: 'create',
    create_new_file: 'create',
};

/** Strip the `------- SEARCH … REPLACE` markers from a Cline diff payload. */
function searchReplaceDiff(filePath: string, payload: string): string | undefined {
    const split = parseSearchReplaceBlock(payload);
    if (split) { return buildSearchReplaceDiff(filePath, split.search, split.replace); }
    return undefined;
}

/**
 * Blocks for one tool invocation.
 *
 * `tool_use` in a Cline 4.x transcript, `say: 'tool'` JSON and `ask: 'tool_use'`
 * payloads in a v3 `ui_messages.json` — one vocabulary
 * (`agentToolMapping`), so a command is a command whichever generation wrote it.
 */
function blocksFromToolCall(
    toolName: string,
    input: unknown,
    options: { cwd?: string; limits?: BlockPayloadLimits } = {}
): MessageBlock[] {
    const kind = classifyAgentTool(toolName);
    const blocks: MessageBlock[] = [];

    if (kind === 'command') {
        const cwd = extractCwd(input) ?? options.cwd;
        for (const commandText of extractCommands(input)) {
            const block: MessageCommandBlock = { kind: 'command', commandText, toolId: toolName };
            if (cwd) { block.cwd = cwd; }
            blocks.push(block);
        }
        return blocks;
    }

    if (kind === 'fileOp' || kind === 'diff') {
        const filePath = extractFileEditPath(input) ?? '(unknown)';
        const operation: MessageFileEditOperation = kind === 'diff'
            ? 'patch'
            : fileOperationOf(toolName);
        const block: MessageFileEditBlock = { kind: 'fileEdit', operation, filePath, toolId: toolName };

        const args = (input ?? {}) as Record<string, unknown>;
        const oldPath = typeof args['oldPath'] === 'string' ? args['oldPath']
            : typeof args['previousPath'] === 'string' ? args['previousPath']
            : typeof args['from'] === 'string' ? args['from']
            : undefined;
        if (oldPath) { block.oldPath = oldPath; }

        // A search/replace edit renders as a real diff; a literal patch is kept
        // verbatim. Either way the block carries the change, not just the path.
        const payload = extractPatch(input);
        if (payload) {
            const diffText = operation === 'patch'
                ? searchReplaceDiff(filePath, payload) ?? payload
                : undefined;
            if (diffText) {
                block.diffText = diffText;
                const counts = countPatchLines(diffText);
                block.addedLines = counts.added;
                block.removedLines = counts.removed;
            }
        } else {
            const searchReplace = extractSearchReplace(input);
            if (searchReplace && (searchReplace.search.length > 0 || searchReplace.replace.length > 0)) {
                block.diffText = buildSearchReplaceDiff(filePath, searchReplace.search, searchReplace.replace);
                const counts = countSearchReplaceLines(searchReplace.search, searchReplace.replace);
                block.addedLines = counts.added;
                block.removedLines = counts.removed;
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
    const capped = capPayload(pretty, options.limits);
    const block: MessageBlock = { kind: 'tool', toolId: toolName, label: toolName };
    if (capped.text) {
        (block as { input?: string }).input = capped.text;
        if (capped.truncated) { (block as { truncated?: boolean }).truncated = true; }
    }
    blocks.push(block);
    return blocks;
}

/**
 * Attach a `tool_result` to the blocks its `tool_use` created — the parser holds
 * the block objects, so no correlation map outlives the parse.
 */
function applyToolResult(
    blocks: MessageBlock[],
    content: unknown,
    isError: boolean,
    limits?: BlockPayloadLimits
): void {
    // `[{ query, result, success }, …]` (one entry per command) or a plain value.
    const entries = Array.isArray(content) ? content as Array<Record<string, unknown>> : undefined;

    const commandBlocks = blocks.filter((block): block is MessageCommandBlock => block.kind === 'command');
    for (let index = 0; index < commandBlocks.length; index++) {
        const block = commandBlocks[index];
        const entry = entries ? (entries[index] ?? entries[entries.length - 1]) : undefined;
        const success = entry && typeof entry['success'] === 'boolean' ? entry['success'] : undefined;
        const raw = entry ? entry['result'] ?? entry['output'] : content;
        const text = typeof raw === 'string' ? raw : raw === undefined ? undefined : JSON.stringify(raw);
        const capped = capPayload(text, limits, 0.5);
        if (capped.text) { block.output = capped.text; }
        if (capped.truncated) { block.truncated = true; }
        if (success !== undefined) { block.exitCode = success ? 0 : 1; }
        if (isError || success === false) {
            block.errorText = block.errorText ?? 'command failed';
        }
    }
}

// ─── Helpers ──────────────────────────────────────────────────────────────

/**
 * Extracts plain text from a Cline content value.
 * - string → returned as-is.
 * - ContentPart[] → concatenates all parts with `type === 'text'`; skips
 *   tool_use, tool_result, image, etc.
 */
function extractContent(content: string | ContentPart[]): string {
    if (typeof content === 'string') {
        return content;
    }
    return content
        .filter(p => p.type === 'text' && typeof p.text === 'string')
        .map(p => p.text as string)
        .join('');
}

/**
 * Strips the Cline <task>…</task> wrapper from a user message.
 * Cline wraps the user's real prompt in <task> tags in the API conversation,
 * so we remove it before displaying or searching content.
 */
function stripTaskWrapper(text: string): string {
    return text.replace(/<task>\s*([\s\S]*?)\s*<\/task>/g, '$1').trim();
}

// ─── Cline 4.x session shapes ──────────────────────────────────────────────

/** `<sessionId>.json` — Cline 4.x session metadata. */
interface ClineV4Meta {
    version?: number;
    session_id?: string;
    source?: string;
    started_at?: string;
    ended_at?: string;
    status?: string;
    provider?: string;
    model?: string;
    cwd?: string;
    workspace_root?: string;
    prompt?: string;
    metadata?: {
        title?: string;
        modelId?: string;
        isFavorited?: boolean;
    };
}

/** One content part inside a Cline 4.x message. */
interface ClineV4ContentPart {
    type?: string;
    /** `type: 'text'` */
    text?: string;
    /** `type: 'thinking'` (newer Cline builds) */
    thinking?: string;
    /** `type: 'tool_use'` */
    id?: string;
    name?: string;
    input?: unknown;
    /** `type: 'tool_result'` */
    tool_use_id?: string;
    content?: unknown;
    is_error?: boolean;
    success?: boolean;
}

/** One message inside `<sessionId>.messages.json`. */
interface ClineV4Message {
    id?: string;
    role?: string;
    content?: string | ClineV4ContentPart[];
    ts?: number;
    modelInfo?: { id?: string; provider?: string };
}

/** `<sessionId>.messages.json` — Cline 4.x transcript. */
interface ClineV4Transcript {
    version?: number;
    updated_at?: string;
    agent?: string;
    sessionId?: string;
    messages?: ClineV4Message[];
}

// ─── Cline 4.x parsing ─────────────────────────────────────────────────────

/**
 * Strips the Cline 4.x `<user_input mode="act">…</user_input>` wrapper so the
 * displayed/searchable content is the user's actual prompt.
 */
function stripUserInputWrapper(text: string): string {
    return text
        .replace(/<user_input\b[^>]*>\s*([\s\S]*?)\s*<\/user_input>/g, '$1')
        .trim();
}

/**
 * Extracts plain text from a Cline 4.x message content value.
 * - string → returned as-is.
 * - ContentPart[] → concatenates `type === 'text'` parts; skips `thinking`,
 *   `tool_use`, `tool_result` and images (same policy as the Claude parser).
 */
function extractV4Content(content: string | ClineV4ContentPart[] | undefined): string {
    if (typeof content === 'string') { return content; }
    if (!Array.isArray(content)) { return ''; }
    return content
        .filter(p => p.type === 'text' && typeof p.text === 'string')
        .map(p => p.text as string)
        .join('');
}

/**
 * Reads a Cline 4.x session directory (`~/.cline/data/sessions/<id>/`) and
 * returns a `ParseResult`.
 *
 * Files read:
 *   - `<sessionId>.json`           (required) — title, workspace, model, timing.
 *   - `<sessionId>.messages.json`  (optional) — the conversation transcript.
 *
 * The returned session's `filePath` is the session *directory*, mirroring the
 * legacy Cline task layout so downstream consumers keep working unchanged.
 *
 * @param sessionDir Absolute path to the session directory.
 * @param maxLineChars Not used for JSON files; kept for API symmetry with the
 *                     Claude/Copilot parsers.
 * @param source Which extension wrote this layout (`roocode` shares it).
 * @param options `fullRead` lifts the read budgets — see `ClineParseOptions`.
 */
export async function parseClineV4Session(
    sessionDir: string,
    _maxLineChars?: number,
    source: 'cline' | 'roocode' = 'cline',
    options: ClineParseOptions = {}
): Promise<ParseResult> {
    const fullRead = options.fullRead === true;
    const sessionId = path.basename(sessionDir);
    const errors: string[] = [];
    /**
     * Set when a read budget stopped the parse. Not an error: the remaining
     * bytes were never read, and the user can ask for them (✂ in Sessions →
     * "Load all messages").
     */
    let truncation: SessionTruncation | undefined;

    const emptySession: Session = {
        id: sessionId,
        title: 'Untitled Task',
        source,
        workspaceId: sessionId,
        workspacePath: undefined,
        messages: [],
        filePath: sessionDir,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
    };

    // ── Read <sessionId>.json (metadata) ─────────────────────────────────────
    const metaFile = path.join(sessionDir, `${sessionId}.json`);
    let meta: ClineV4Meta = {};
    try {
        const stat = await fs.promises.stat(metaFile);
        if (stat.size > MAX_FILE_BYTES && !fullRead) {
            // Metadata, not turns — but it is still the only file that carries
            // the title and the timestamps, so the session is reported as capped
            // (and re-readable) rather than skipped as unreadable.
            truncation = { limit: 'bytes', kept: 0, totalBytes: stat.size, fileName: `${sessionId}.json` };
        } else {
            const parsed = JSON.parse(await fs.promises.readFile(metaFile, 'utf-8')) as ClineV4Meta;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                meta = parsed;
            } else {
                errors.push(`${sessionId}.json root value is not an object`);
            }
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Failed to read/parse ${sessionId}.json: ${msg}`);
        return { session: emptySession, errors };
    }

    // ── Read <sessionId>.messages.json (transcript, optional) ────────────────
    const messagesFile = path.join(sessionDir, `${sessionId}.messages.json`);
    let transcript: ClineV4Transcript = {};
    let transcriptSize: number | undefined;
    try {
        const stat = await fs.promises.stat(messagesFile);
        transcriptSize = stat.size;
        if (stat.size > MAX_FILE_BYTES && !fullRead) {
            // Past the read budget. The chat still exists (title, workspace and
            // timestamps come from the metadata file) — it is simply listed as a
            // partial transcript whose tail has not been read.
            truncation ??= {
                limit: 'bytes',
                kept: 0,
                totalBytes: stat.size,
                fileName: `${sessionId}.messages.json`,
            };
        } else {
            const parsed = JSON.parse(await fs.promises.readFile(messagesFile, 'utf-8')) as ClineV4Transcript;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                transcript = parsed;
            } else {
                errors.push(`${sessionId}.messages.json root value is not an object`);
            }
        }
    } catch {
        // The transcript is optional — a freshly created session may not have one.
    }

    const rawMessages = Array.isArray(transcript.messages) ? transcript.messages : [];
    let v4Messages = rawMessages;
    if (rawMessages.length > MAX_ARRAY_LENGTH && !fullRead) {
        truncation ??= { limit: 'events', kept: MAX_ARRAY_LENGTH, totalBytes: transcriptSize };
        v4Messages = rawMessages.slice(0, MAX_ARRAY_LENGTH);
    }

    // ── Map transcript messages to ChatWizard Messages ───────────────────────
    const messages: Message[] = [];
    let firstTs: number | undefined;
    let lastTs: number | undefined;
    let model: string | undefined;

    /** `tool_use` id → the blocks it produced (for `tool_result` correlation). */
    const blocksByToolUseId = new Map<string, MessageBlock[]>();

    for (const entry of v4Messages) {
        if (typeof entry?.ts === 'number' && entry.ts > 0) {
            if (firstTs === undefined) { firstTs = entry.ts; }
            lastTs = entry.ts;
        }
        if (!model && typeof entry?.modelInfo?.id === 'string' && entry.modelInfo.id) {
            model = entry.modelInfo.id;
        }

        const role: 'user' | 'assistant' = entry?.role === 'user' ? 'user' : 'assistant';
        const parts = Array.isArray(entry?.content) ? entry.content : [];
        const timestamp = typeof entry?.ts === 'number' && entry.ts > 0
            ? new Date(entry.ts).toISOString()
            : undefined;

        // `tool_result` parts arrive in the *next* message and belong to the
        // blocks the matching `tool_use` created, so correlate them even when the
        // message itself produces no chat message of its own.
        for (const part of parts) {
            if (part?.type !== 'tool_result' || !part.tool_use_id) { continue; }
            const target = blocksByToolUseId.get(part.tool_use_id);
            if (target) {
                applyToolResult(target, part.content, part.is_error === true || part.success === false);
            }
        }

        let content = typeof entry?.content === 'string'
            ? entry.content
            : extractV4Content(entry?.content);
        if (role === 'user') {
            content = stripUserInputWrapper(stripTaskWrapper(content));
        }

        const blocks: MessageBlock[] = [];
        if (role === 'assistant') {
            for (const part of parts) {
                if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0) {
                    blocks.push({ kind: 'text', text: part.text });
                } else if (part?.type === 'thinking') {
                    const text = typeof part.thinking === 'string' && part.thinking.trim().length > 0
                        ? part.thinking
                        : typeof part.text === 'string' ? part.text : '';
                    if (text.trim().length > 0) { blocks.push({ kind: 'thinking', text }); }
                } else if (part?.type === 'tool_use' && typeof part.name === 'string') {
                    const produced = blocksFromToolCall(part.name, part.input, {
                        cwd: meta.workspace_root || meta.cwd,
                    });
                    blocks.push(...produced);
                    if (part.id) { blocksByToolUseId.set(part.id, produced); }
                }
            }
        } else if (content.trim().length > 0) {
            blocks.push({ kind: 'text', text: content });
        }

        // A turn is emitted when it has prose *or* chips — a tool-only assistant
        // turn (529 of them in one Cline chat) must exist for the reader and for
        // the Commands view, which numbers messages by this same array.
        if (content.trim().length === 0 && blocks.length === 0) { continue; }

        const messageIndex = messages.length;
        messages.push({
            id: `${sessionId}-${messageIndex}`,
            role,
            content,
            // Bounded like every other parser (design §6.3): one message's blocks
            // may not exceed 32 × the payload cap.
            blocks: capMessageBlocks(blocks),
            codeBlocks: extractClineCodeBlocks(content, sessionId, messageIndex),
            timestamp,
        });
    }

    // ── Title ────────────────────────────────────────────────────────────────
    // Priority: metadata.title → prompt → first user message → placeholder.
    const titleSource = [
        meta.metadata?.title,
        meta.prompt,
        messages.find(m => m.role === 'user')?.content,
    ].find(t => typeof t === 'string' && t.trim().length > 0) ?? '';

    const titleFirstLine = titleSource.split('\n').map(l => l.trim()).find(l => l.length > 0) ?? '';
    const title = titleFirstLine.length > MAX_TITLE_CHARS
        ? titleFirstLine.slice(0, MAX_TITLE_CHARS) + '…'
        : (titleFirstLine || 'Untitled Task');

    // ── Workspace + model + timestamps ───────────────────────────────────────
    const workspacePath = meta.workspace_root || meta.cwd || undefined;
    if (!model) {
        model = meta.metadata?.modelId || meta.model || undefined;
    }

    let createdAt = meta.started_at
        || (firstTs !== undefined ? new Date(firstTs).toISOString() : undefined);
    let updatedAt = meta.ended_at
        || (typeof transcript.updated_at === 'string' && transcript.updated_at)
        || (lastTs !== undefined ? new Date(lastTs).toISOString() : undefined);

    let fileSizeBytes = transcriptSize;
    if (!createdAt || !updatedAt || fileSizeBytes === undefined) {
        // Fall back to the transcript's mtime/size, then the metadata file's.
        for (const candidate of [messagesFile, metaFile]) {
            try {
                const stat = await fs.promises.stat(candidate);
                const mtime = stat.mtime.toISOString();
                if (!createdAt) { createdAt = mtime; }
                if (!updatedAt) { updatedAt = mtime; }
                if (fileSizeBytes === undefined) { fileSizeBytes = stat.size; }
                break;
            } catch {
                // Try the next candidate.
            }
        }
    }

    return {
        session: {
            id: sessionId,
            title,
            source,
            workspaceId: sessionId,
            workspacePath,
            model,
            messages,
            filePath: sessionDir,
            fileSizeBytes,
            createdAt: createdAt ?? new Date(0).toISOString(),
            updatedAt: updatedAt ?? new Date(0).toISOString(),
            // Surfaced by the Sessions view (⚠ badge + banner) and persisted by
            // the cache, so a partially readable chat is never silently short.
            ...(errors.length > 0 ? { parseErrors: errors } : {}),
            // A read budget, not a failure: the chat is listed with ✂ and the
            // reader's "Load all messages" re-reads it without the budget.
            ...(truncation ? { truncated: truncation } : {}),
        },
        errors,
    };
}

// ─── Cline v3 `ui_messages.json` → blocks ─────────────────────────────────

/** Legacy `toolParam` (stringified JSON or raw object) → a record. */
function toolParamRecord(param: unknown): Record<string, unknown> | undefined {
    if (param === null || param === undefined) { return undefined; }
    if (typeof param === 'object') { return param as Record<string, unknown>; }
    if (typeof param !== 'string') { return undefined; }
    const trimmed = param.trim();
    if (!trimmed) { return undefined; }
    try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
    } catch { /* not JSON */ }
    return { toolParam: trimmed };
}

/** Best-effort human message from an `api_req_failed` JSON payload. */
function apiFailureMessage(text: string): string {
    try {
        const parsed = JSON.parse(text) as { message?: unknown };
        if (typeof parsed?.message === 'string' && parsed.message.trim().length > 0) {
            return parsed.message.trim();
        }
    } catch { /* fall through to the raw text */ }
    return text.trim();
}

/**
 * Attach the actions recorded in a v3 `ui_messages.json` to the assistant turn
 * they happened in.
 *
 * Cline v3 wrote its tool calls as XML inside the assistant prose, so
 * `api_conversation_history.json` has no structured record of them — the *only*
 * on-disk trail is `ui_messages.json`. Rather than re-reading and re-parsing it
 * for the Commands view (the failure mode this design removes), the session
 * parser turns those records into blocks here: the reader then shows the same
 * chips, and the projector needs no source-specific knowledge.
 */
function attachClineUiBlocks(
    messages: Message[],
    uiMessages: UiMessage[],
    workspacePath?: string
): void {
    if (messages.length === 0 || uiMessages.length === 0) { return; }

    /** Assistant message indexes per user-prompt turn. */
    const turnAssistants: number[][] = [];
    let turn = -1;
    for (let index = 0; index < messages.length; index++) {
        if (messages[index].role === 'user') { turn += 1; }
        if (turn < 0) { turn = 0; }
        if (!turnAssistants[turn]) { turnAssistants[turn] = []; }
        if (messages[index].role === 'assistant') { turnAssistants[turn].push(index); }
    }

    const lastAssistantOf = (turnIndex: number): number | undefined => {
        for (let t = Math.min(turnIndex, turnAssistants.length - 1); t >= 0; t--) {
            const list = turnAssistants[t];
            if (list && list.length > 0) { return list[list.length - 1]; }
        }
        return undefined;
    };

    /** Appends blocks to the assistant message of the given turn. */
    const push = (turnIndex: number, produced: MessageBlock[]): void => {
        if (produced.length === 0) { return; }
        const targetIndex = lastAssistantOf(turnIndex);
        if (targetIndex === undefined) { return; }
        const target = messages[targetIndex];
        target.blocks = [...(target.blocks ?? []), ...produced];
    };

    let currentTurn = -1;
    let lastCommand: MessageCommandBlock | undefined;

    for (const ui of uiMessages) {
        if (!ui || typeof ui !== 'object') { continue; }
        if (ui.say === 'task' || ui.say === 'user_feedback') { currentTurn += 1; }
        const turnIndex = Math.max(currentTurn, 0);
        const text = typeof ui.text === 'string' ? ui.text.trim() : '';
        const cwd = typeof ui.cwd === 'string' && ui.cwd.trim() ? ui.cwd.trim() : workspacePath;

        // ── Executed shell commands ────────────────────────────────────────
        if (ui.say === 'command' && text.length > 0) {
            const block: MessageCommandBlock = { kind: 'command', commandText: text };
            if (cwd) { block.cwd = cwd; }
            lastCommand = block;
            push(turnIndex, [block]);
            continue;
        }

        if (ui.ask === 'command' && typeof ui.commandString === 'string') {
            const commandType = ui.commandType ?? '';
            const fileOperation = CLINE_COMMAND_FILE_OPS[commandType];
            const parsed = parseCommandStringXml(ui.commandString);
            if (fileOperation) {
                const filePath = parsed.path;
                if (filePath) {
                    const block: MessageFileEditBlock = {
                        kind: 'fileEdit',
                        operation: fileOperation,
                        filePath,
                        toolId: commandType,
                    };
                    if (parsed.content && parsed.content.trim().length > 0) {
                        const diffText = searchReplaceDiff(filePath, parsed.content)
                            ?? (fileOperation === 'patch' ? parsed.content : undefined);
                        if (diffText) {
                            block.diffText = diffText;
                            const counts = countPatchLines(diffText);
                            block.addedLines = counts.added;
                            block.removedLines = counts.removed;
                        }
                    }
                    push(turnIndex, [block]);
                }
            } else {
                const commandText = (parsed.command ?? ui.commandString).trim();
                if (commandText.length > 0) {
                    const block: MessageCommandBlock = {
                        kind: 'command',
                        commandText,
                        toolId: commandType || 'execute_command',
                    };
                    if (cwd) { block.cwd = cwd; }
                    lastCommand = block;
                    push(turnIndex, [block]);
                }
            }
            continue;
        }

        // ── Captured output of the command just before it ──────────────────
        if ((ui.say === 'command_output' || ui.ask === 'command_output') && lastCommand && text.length > 0) {
            const combined = lastCommand.output ? `${lastCommand.output}\n${text}` : text;
            const capped = capPayload(combined, undefined, 0.5);
            lastCommand.output = capped.text ?? combined;
            if (capped.truncated) { lastCommand.truncated = true; }
            continue;
        }

        // ── Modern `say: 'tool'` JSON payload ──────────────────────────────
        if (ui.say === 'tool' && text.length > 0) {
            let args: Record<string, unknown> | undefined;
            try {
                const parsed = JSON.parse(text) as unknown;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    args = parsed as Record<string, unknown>;
                }
            } catch { /* not a tool payload */ }
            const toolName = typeof args?.['tool'] === 'string' ? args['tool'] as string
                : typeof args?.['name'] === 'string' ? args['name'] as string
                : undefined;
            if (toolName) {
                const produced = blocksFromToolCall(toolName, args, { cwd });
                const command = produced.find((item): item is MessageCommandBlock => item.kind === 'command');
                if (command) { lastCommand = command; }
                push(turnIndex, produced);
            }
            continue;
        }

        // ── Legacy `ask: 'tool_use'` / `ask: 'use_mcp_tool'` ────────────────
        if (ui.ask === 'tool_use' || ui.ask === 'use_mcp_tool') {
            const produced = blocksFromToolCall(
                ui.toolName ?? 'mcp_tool',
                toolParamRecord(ui.toolParam),
                { cwd }
            );
            const command = produced.find((item): item is MessageCommandBlock => item.kind === 'command');
            if (command) { lastCommand = command; }
            push(turnIndex, produced);
            continue;
        }

        // ── Failures ───────────────────────────────────────────────────────
        if ((ui.say === 'error' || ui.say === 'error_retry') && text.length > 0) {
            push(turnIndex, [{
                kind: 'notice',
                variant: 'error',
                title: ui.say === 'error' ? 'Error' : 'Error (retry)',
                text,
            }]);
            continue;
        }
        if (ui.ask === 'api_req_failed' && text.length > 0) {
            push(turnIndex, [{
                kind: 'notice',
                variant: 'error',
                title: 'Request failed',
                text: apiFailureMessage(text),
            }]);
            continue;
        }

        // ── The rendered todo list is a planning step ──────────────────────
        if (ui.say === 'task_progress' && text.length > 0) {
            push(turnIndex, [{
                kind: 'notice',
                variant: 'progress',
                title: 'Task progress',
                text,
                stepType: 'plan',
            }]);
        }
    }
}

// ─── Public exports ────────────────────────────────────────────────────────

/**
 * Extracts fenced code blocks from a Cline message.
 * Delegates to the shared extractor used by the Claude parser.
 */
export function extractClineCodeBlocks(
    content: string,
    sessionId: string,
    messageIndex: number
): CodeBlock[] {
    return extractCodeBlocks(content, sessionId, messageIndex);
}

/**
 * Reads a Cline task directory and returns a `ParseResult`.
 *
 * Files read:
 *   - `api_conversation_history.json` (required) — raw LLM messages.
 *   - `ui_messages.json`              (optional) — timestamps, cwd, model.
 *
 * @param taskDir      Absolute path to the Cline task directory.
 * @param maxLineChars Not used for JSON files; kept for API symmetry with
 *                     the Claude/Copilot parsers.
 * @param source       Which extension wrote this layout (`roocode` shares it).
 * @param options      `fullRead` lifts the read budgets — see `ClineParseOptions`.
 */
export async function parseClineTask(
    taskDir: string,
    _maxLineChars?: number,
    source: 'cline' | 'roocode' = 'cline',
    options: ClineParseOptions = {}
): Promise<ParseResult> {
    const fullRead = options.fullRead === true;
    const taskId = path.basename(taskDir);
    const errors: string[] = [];
    /** A read budget stopped the parse — not an error (see `ClineParseOptions`). */
    let truncation: SessionTruncation | undefined;

    const emptySession: Session = {
        id: taskId,
        title: 'Untitled Task',
        source,
        workspaceId: taskId,
        workspacePath: undefined,
        messages: [],
        filePath: taskDir,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
    };

    // ── Read api_conversation_history.json ──────────────────────────────────
    const conversationFile = path.join(taskDir, 'api_conversation_history.json');
    let apiEntries: ApiEntry[] = [];

    try {
        const stat = await fs.promises.stat(conversationFile);
        if (stat.size > MAX_FILE_BYTES && !fullRead) {
            // Past the read budget: the turns are unread, but the task still
            // exists. Its title and timestamps live in `ui_messages.json`, which
            // is read below, so this does not return an "empty" session — it
            // returns a capped one the user can open and ask to read in full.
            truncation = {
                limit: 'bytes',
                kept: 0,
                totalBytes: stat.size,
                fileName: 'api_conversation_history.json',
            };
        } else {
            const raw = await fs.promises.readFile(conversationFile, 'utf-8');
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) {
                errors.push('api_conversation_history.json root value is not an array');
                return { session: emptySession, errors };
            }
            if (parsed.length > MAX_ARRAY_LENGTH && !fullRead) {
                truncation ??= { limit: 'events', kept: MAX_ARRAY_LENGTH, totalBytes: stat.size };
                apiEntries = (parsed as ApiEntry[]).slice(0, MAX_ARRAY_LENGTH);
            } else {
                apiEntries = parsed as ApiEntry[];
            }
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Failed to read/parse api_conversation_history.json: ${msg}`);
        return { session: emptySession, errors };
    }

    // ── Read ui_messages.json (optional) ────────────────────────────────────
    let uiMessages: UiMessage[] = [];
    const uiFile = path.join(taskDir, 'ui_messages.json');
    try {
        const stat = await fs.promises.stat(uiFile);
        if (fullRead || stat.size <= MAX_FILE_BYTES) {
            const raw = await fs.promises.readFile(uiFile, 'utf-8');
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                uiMessages = parsed as UiMessage[];
            }
        }
    } catch {
        // ui_messages.json is optional — silently ignore any error.
    }

    // ── Extract metadata from ui_messages.json ──────────────────────────────
    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    let workspacePath: string | undefined;
    let model: string | undefined;

    for (const ui of uiMessages) {
        if (typeof ui.ts === 'number' && ui.ts > 0) {
            const iso = new Date(ui.ts).toISOString();
            if (!createdAt) { createdAt = iso; }
            updatedAt = iso;
        }
        if (!workspacePath && typeof ui.cwd === 'string' && ui.cwd) {
            workspacePath = ui.cwd;
        }
        // Model stored in modelInfo.modelId (current Cline versions)
        if (!model && typeof ui.modelInfo?.modelId === 'string' && ui.modelInfo.modelId) {
            model = ui.modelInfo.modelId;
        }
        // Model stored directly on the message (older Cline versions)
        if (!model && typeof ui.model === 'string' && ui.model) {
            model = ui.model;
        }
        // Model stored as JSON in the text of api_req_started messages
        if (!model && ui.say === 'api_req_started' && typeof ui.text === 'string') {
            try {
                const parsed = JSON.parse(ui.text) as Record<string, unknown>;
                if (typeof parsed['model'] === 'string' && parsed['model']) {
                    model = parsed['model'] as string;
                }
            } catch {
                // not JSON — ignore
            }
        }
    }

    // ── Fallback: extract workspace from first API message system prompt ─────
    // Newer Cline versions omit cwd from ui_messages.json. The system prompt
    // injected into the first user API message contains:
    //   "# Current Working Directory (PATH) Files"
    if (!workspacePath) {
        const RE_CWD = /# Current Working Directory \(([^)]+)\)/;
        for (const entry of apiEntries) {
            if (entry.role === 'user') {
                const text = extractContent(entry.content);
                const m = text.match(RE_CWD);
                if (m) { workspacePath = m[1]; }
                break; // only check first user message
            }
        }
    }

    // ── Map api entries to Messages ──────────────────────────────────────────
    const messages: Message[] = [];
    /** `tool_use` id → the blocks it produced (for `tool_result` correlation). */
    const blocksByToolUseId = new Map<string, MessageBlock[]>();

    for (const entry of apiEntries) {
        const role: 'user' | 'assistant' =
            entry.role === 'user' ? 'user' : 'assistant';
        const parts = Array.isArray(entry.content) ? entry.content : [];

        // `tool_result` parts belong to the blocks their `tool_use` created.
        for (const part of parts) {
            if (part?.type !== 'tool_result' || !part.tool_use_id) { continue; }
            const target = blocksByToolUseId.get(part.tool_use_id);
            if (target) {
                applyToolResult(target, part.content, part.is_error === true || part.success === false);
            }
        }

        let content = extractContent(entry.content);
        if (role === 'user') {
            content = stripTaskWrapper(content);
        }

        const blocks: MessageBlock[] = [];
        if (role === 'assistant') {
            for (const part of parts) {
                if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0) {
                    blocks.push({ kind: 'text', text: part.text });
                } else if (part?.type === 'thinking') {
                    const text = typeof part.thinking === 'string' && part.thinking.trim().length > 0
                        ? part.thinking
                        : typeof part.text === 'string' ? part.text : '';
                    if (text.trim().length > 0) { blocks.push({ kind: 'thinking', text }); }
                } else if (part?.type === 'tool_use' && typeof part.name === 'string') {
                    const produced = blocksFromToolCall(part.name, part.input, { cwd: workspacePath });
                    blocks.push(...produced);
                    if (part.id) { blocksByToolUseId.set(part.id, produced); }
                }
            }
        } else if (content.trim().length > 0) {
            blocks.push({ kind: 'text', text: content });
        }

        // Turns with chips but no prose must survive: the reader shows them as
        // collapsed chips, and the Commands view numbers messages by this array.
        if (content.trim().length === 0 && blocks.length === 0) { continue; }

        const messageIndex = messages.length;
        messages.push({
            id: `${taskId}-${messageIndex}`,
            role,
            content,
            blocks: capMessageBlocks(blocks),
            codeBlocks: extractClineCodeBlocks(content, taskId, messageIndex),
        });
    }

    // The v3 execution trail lives in `ui_messages.json` (Cline sent its XML tool
    // calls as prose, so the API history carries no `tool_use` parts). Attach
    // those actions to the assistant turn they happened in.
    attachClineUiBlocks(messages, uiMessages, workspacePath);

    // ── Derive title ─────────────────────────────────────────────────────────
    // Priority 1: ui_messages.json task entry — cleanest, no XML wrapper noise.
    // Priority 2: First line of the first user message (already stripped of <task> wrapper).
    let title = 'Untitled Task';

    const taskUiMsg = uiMessages.find(m => m.say === 'task' && typeof m.text === 'string' && m.text?.trim());
    if (taskUiMsg) {
        const text = taskUiMsg.text!.trim();
        const firstLine = text.split('\n')[0] || text;
        title = firstLine.length > MAX_TITLE_CHARS ? firstLine.slice(0, MAX_TITLE_CHARS) + '…' : firstLine;
    } else {
        const firstUserMsg = messages.find(m => m.role === 'user');
        if (firstUserMsg) {
            // Find first non-empty line that doesn't start with < (XML metadata).
            // The <task> wrapper is already stripped from message content so
            // remaining <tag> lines (e.g. <environment_details>) are skipped.
            const firstLine = firstUserMsg.content.split('\n').find(l => l.trim() && !l.startsWith('<'))
                ?? firstUserMsg.content;
            title = firstLine.length > MAX_TITLE_CHARS ? firstLine.slice(0, MAX_TITLE_CHARS) + '…' : firstLine;
        }
    }

    // ── File stat fallback for timestamps ────────────────────────────────────
    let fileSizeBytes: number | undefined;
    if (!createdAt || !updatedAt) {
        try {
            const stat = await fs.promises.stat(conversationFile);
            fileSizeBytes = stat.size;
            const mtime = stat.mtime.toISOString();
            if (!createdAt) { createdAt = mtime; }
            if (!updatedAt) { updatedAt = mtime; }
        } catch {
            // ignore
        }
    } else {
        try {
            fileSizeBytes = (await fs.promises.stat(conversationFile)).size;
        } catch {
            // ignore
        }
    }

    return {
        session: {
            id: taskId,
            title,
            source,
            workspaceId: taskId,
            workspacePath,
            model,
            messages,
            filePath: taskDir,
            fileSizeBytes,
            createdAt: createdAt ?? new Date(0).toISOString(),
            updatedAt: updatedAt ?? new Date(0).toISOString(),
            // Same rule as the Cline 4.x parser above: non-fatal read errors are
            // part of the session, not just a line in the output channel.
            ...(errors.length > 0 ? { parseErrors: errors } : {}),
            // Same rule for a read budget: capped, not broken — and re-readable.
            ...(truncation ? { truncated: truncation } : {}),
        },
        errors,
    };
}
