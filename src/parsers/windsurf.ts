// src/parsers/windsurf.ts

import {
    Session,
    Message,
    MessageBlock,
    MessageCommandBlock,
    MessageFileEditBlock,
    CodeBlock,
    ParseResult,
} from '../types/index';
import { extractCodeBlocks } from './claude';
import { openReadonlyDb } from '../utils/sqliteDb';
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
} from '../logs/diffText';
import { capPayload } from './blockPayload';

/** Maximum number of CascadeSession records processed per database. */
const MAX_SESSIONS = 5_000;

/** Maximum characters to keep in a title derived from the first user message. */
const MAX_TITLE_CHARS = 120;

/** Commands longer than this are skipped (a multi-page script is not a "command"). */
const MAX_COMMAND_CHARS = 8_000;

/** Languages of fenced blocks that contain shell commands. */
const SHELL_LANGUAGES: Readonly<Record<string, string>> = {
    bash: 'bash',
    sh: 'sh',
    shell: 'shell',
    shellscript: 'shell',
    shellsession: 'shell',
    zsh: 'zsh',
    fish: 'fish',
    console: 'console',
    terminal: 'shell',
    powershell: 'powershell',
    ps1: 'powershell',
    pwsh: 'pwsh',
    cmd: 'cmd',
    bat: 'cmd',
    batch: 'cmd',
};

/** One fenced shell block found in a message. */
export interface ShellFence {
    /** Fence info string (already normalized to a shell name). */
    language: string;
    /** The fenced body — the command text. */
    commandText: string;
}

/**
 * Extract every fenced block whose language is a shell dialect.
 *
 * Cascade persists no tool executions, so a fenced shell block in the assistant
 * prose is the only record of "this is what should run" — it becomes a `command`
 * block (derived, no exit code), which the reader and the Commands view share.
 */
export function extractShellFences(content: string): ShellFence[] {
    const fences: ShellFence[] = [];
    const lines = (content ?? '').replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i++) {
        const open = /^\s*```([A-Za-z0-9_+-]*)\s*$/.exec(lines[i]);
        if (!open) { continue; }
        const info = open[1].toLowerCase();
        const body: string[] = [];
        let closed = false;
        for (i = i + 1; i < lines.length; i++) {
            if (/^\s*```\s*$/.test(lines[i])) { closed = true; break; }
            body.push(lines[i]);
        }
        if (!closed || body.length === 0) { continue; }
        const language = SHELL_LANGUAGES[info];
        if (!language) { continue; }
        const commandText = body.join('\n').trim();
        if (commandText.length === 0 || commandText.length > MAX_COMMAND_CHARS) { continue; }
        fences.push({ language, commandText });
    }
    return fences;
}

/** Structured tool calls carried by a message (any of the known field names). */
export function messageToolCalls(msg: CascadeMessage): unknown[] {
    for (const field of [msg.toolCalls, msg.tool_calls, msg.toolInvocations]) {
        if (Array.isArray(field)) { return field; }
    }
    return [];
}

/** Tool name + parsed arguments of one structured tool call. */
export function toolCallInfo(call: unknown): { name: string; args?: Record<string, unknown> } | undefined {
    if (!call || typeof call !== 'object') { return undefined; }
    const record = call as Record<string, unknown>;
    const name = ['name', 'toolName', 'tool', 'type']
        .map((key) => record[key])
        .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    if (!name) { return undefined; }
    for (const key of ['arguments', 'args', 'params', 'input', 'parameters']) {
        const value = record[key];
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            return { name, args: value as Record<string, unknown> };
        }
        if (typeof value === 'string' && value.trim().startsWith('{')) {
            try {
                const parsed = JSON.parse(value) as unknown;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    return { name, args: parsed as Record<string, unknown> };
                }
            } catch {
                // Not JSON — keep the tool call without arguments.
            }
        }
    }
    return { name };
}


// ─── Raw JSON shapes (Windsurf cascade.sessionData) ───────────────────────────

interface CascadeSession {
    sessionId?: string;
    title?: string;
    createdAt?: number;       // unix ms
    messages?: CascadeMessage[];
}

interface CascadeMessage {
    role?: 'user' | 'assistant';
    content?: string;
    timestamp?: number;       // unix ms
    /** Structured tool calls, when the payload carries them. */
    toolCalls?: unknown;
    tool_calls?: unknown;
    toolInvocations?: unknown;
}

/** Blocks for one structured Cascade tool call. */
function blocksFromToolCall(
    name: string,
    args: Record<string, unknown> | undefined,
    workspacePath?: string
): MessageBlock[] {
    const kind = classifyAgentTool(name);
    if (kind === 'command') {
        const cwd = extractCwd(args) ?? workspacePath;
        return extractCommands(args).map((commandText): MessageBlock => {
            const block: MessageCommandBlock = { kind: 'command', commandText, toolId: name };
            if (cwd) { block.cwd = cwd; }
            return block;
        });
    }

    if (kind === 'fileOp' || kind === 'diff') {
        const filePath = extractFileEditPath(args) ?? '(unknown)';
        const block: MessageFileEditBlock = {
            kind: 'fileEdit',
            operation: kind === 'diff' ? 'patch' : fileOperationOf(name),
            filePath,
            toolId: name,
        };
        const payload = extractPatch(args);
        if (payload) {
            block.diffText = payload;
            const counts = countPatchLines(payload);
            block.addedLines = counts.added;
            block.removedLines = counts.removed;
        } else {
            const searchReplace = extractSearchReplace(args);
            if (searchReplace && (searchReplace.search.length > 0 || searchReplace.replace.length > 0)) {
                block.diffText = buildSearchReplaceDiff(filePath, searchReplace.search, searchReplace.replace);
                const counts = countSearchReplaceLines(searchReplace.search, searchReplace.replace);
                block.addedLines = counts.added;
                block.removedLines = counts.removed;
            }
        }
        return [block];
    }

    let pretty: string | undefined;
    try {
        pretty = args ? JSON.stringify(args, null, 2) : undefined;
    } catch {
        pretty = undefined;
    }
    const capped = capPayload(pretty);
    const block: MessageBlock = { kind: 'tool', toolId: name, label: name };
    if (capped.text) {
        (block as { input?: string }).input = capped.text;
        if (capped.truncated) { (block as { truncated?: boolean }).truncated = true; }
    }
    return [block];
}



/**
 * Extracts fenced code blocks from a Windsurf message.
 * Delegates to the shared extractor used by the Claude/Cursor parsers.
 */
export function extractWindsurfCodeBlocks(
    content: string,
    sessionId: string,
    messageIndex: number
): CodeBlock[] {
    return extractCodeBlocks(content, sessionId, messageIndex);
}

/**
 * Reads a Windsurf `state.vscdb` SQLite database and returns one `ParseResult`
 * per Cascade session found inside `cascade.sessionData`.
 *
 * Returns an array because one SQLite file contains multiple sessions.
 * On fatal errors (cannot open DB, missing key, malformed JSON) returns a
 * single-element array with `errors` populated and an empty session.
 *
 * @param vscdbPath     Absolute path to `state.vscdb`.
 * @param workspaceId   Storage hash directory name (used as the workspace ID).
 * @param workspacePath Resolved path to the workspace root, if known.
 */
export async function parseWindsurfWorkspace(
    vscdbPath: string,
    workspaceId: string,
    workspacePath?: string
): Promise<ParseResult[]> {
    /** Returns a single error result for fatal failures. */
    const fatalResult = (msg: string): ParseResult[] => [{
        session: {
            id: `${workspaceId}-windsurf-error`,
            title: 'Windsurf workspace (parse error)',
            source: 'windsurf',
            workspaceId,
            workspacePath,
            messages: [],
            filePath: vscdbPath,
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
        },
        errors: [msg],
    }];

    // ── Open SQLite and fetch cascade session data ───────────────────────────
    let rawValue: string | null = null;
    const db = await openReadonlyDb(vscdbPath);
    if (!db) {
        return fatalResult(`Failed to open state.vscdb: ${vscdbPath}`);
    }
    try {
        const row = db.get<{ value: string }>(
            "SELECT value FROM ItemTable WHERE key = 'cascade.sessionData'"
        );
        rawValue = row?.value ?? null;
    } finally {
        db.close();
    }

    if (rawValue === null || rawValue === undefined) {
        return fatalResult("Missing 'cascade.sessionData' key in state.vscdb");
    }

    // ── Parse the JSON blob ──────────────────────────────────────────────────
    let cascadeData: { sessions?: unknown };
    try {
        cascadeData = JSON.parse(rawValue);
    } catch (err) {
        return fatalResult(
            `Failed to parse cascade.sessionData JSON: ${err instanceof Error ? err.message : String(err)}`
        );
    }

    const allSessions = cascadeData?.sessions;
    if (!Array.isArray(allSessions)) {
        return fatalResult('cascade.sessionData.sessions is not an array');
    }
    if (allSessions.length === 0) {
        return [];
    }

    // ── Map each CascadeSession to a ParseResult ──────────────────────────────
    const sessions = (allSessions as CascadeSession[]).slice(0, MAX_SESSIONS);

    return sessions.map((cascadeSession): ParseResult => {
        const sessionId = (typeof cascadeSession.sessionId === 'string' && cascadeSession.sessionId)
            ? cascadeSession.sessionId
            : `${workspaceId}-windsurf-unknown`;

        const errors: string[] = [];
        const rawMessages = Array.isArray(cascadeSession.messages) ? cascadeSession.messages : [];

        const messages: Message[] = [];
        for (const msg of rawMessages) {
            if (msg.role !== 'user' && msg.role !== 'assistant') { continue; }

            const content = typeof msg.content === 'string' ? msg.content : '';
            const blocks: MessageBlock[] = [];

            // Structured tool calls, when the payload carries them.
            if (msg.role === 'assistant') {
                for (const call of messageToolCalls(msg)) {
                    const info = toolCallInfo(call);
                    if (!info) { continue; }
                    blocks.push(...blocksFromToolCall(info.name, info.args, workspacePath));
                }
                // Fallback: Cascade persists no executions today, so a fenced
                // shell block in the prose is the only record of the command.
                for (const fence of extractShellFences(content)) {
                    blocks.push({
                        kind: 'command',
                        commandText: fence.commandText,
                        shell: fence.language,
                        ...(workspacePath ? { cwd: workspacePath } : {}),
                        toolId: 'shell',
                    });
                }
            }

            if (!content.trim() && blocks.length === 0) { continue; }

            const messageIndex = messages.length;
            messages.push({
                id: `${sessionId}-${messageIndex}`,
                role: msg.role,
                content,
                blocks,
                codeBlocks: extractWindsurfCodeBlocks(content, sessionId, messageIndex),
                timestamp: (typeof msg.timestamp === 'number' && msg.timestamp > 0)
                    ? new Date(msg.timestamp).toISOString()
                    : undefined,
            });
        }

        // ── Derive title ─────────────────────────────────────────────────────
        const firstUserMsg = messages.find(m => m.role === 'user');
        let title: string;
        if (typeof cascadeSession.title === 'string' && cascadeSession.title.trim()) {
            title = cascadeSession.title.trim();
        } else if (firstUserMsg) {
            const firstLine = firstUserMsg.content.split('\n')[0];
            const base = firstLine || firstUserMsg.content;
            title = base.length > MAX_TITLE_CHARS ? base.slice(0, MAX_TITLE_CHARS) + '…' : base;
        } else {
            title = 'Untitled';
        }

        // ── Derive timestamps ────────────────────────────────────────────────
        const createdAt = (typeof cascadeSession.createdAt === 'number' && cascadeSession.createdAt > 0)
            ? new Date(cascadeSession.createdAt).toISOString()
            : (messages.find(m => m.timestamp)?.timestamp ?? new Date(0).toISOString());

        const lastTimestampMsg = [...messages].reverse().find(m => m.timestamp);
        const updatedAt = lastTimestampMsg?.timestamp ?? createdAt;

        return {
            session: {
                id: sessionId,
                title,
                source: 'windsurf',
                workspaceId,
                workspacePath,
                messages,
                filePath: vscdbPath,
                createdAt,
                updatedAt,
                // Non-fatal read problems ride along with the session so the
                // Sessions view can flag it (the output channel alone is silent).
                ...(errors.length > 0 ? { parseErrors: errors } : {}),
            },
            errors,
        };
    });
}
