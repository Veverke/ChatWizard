// src/parsers/aider.ts

import * as fs from 'fs';
import * as crypto from 'crypto';
import {
    Session,
    Message,
    MessageBlock,
    MessageCommandBlock,
    MessageFileEditBlock,
    CodeBlock,
    ParseResult,
} from '../types/index';
import { AiderHistoryInfo } from '../types/index';
import { extractCodeBlocks } from './claude';
import {
    capOutput,
    classifyAgentTool,
    extractCommands,
    extractSearchReplace,
    resultToText,
} from './agentToolMapping';
import {
    buildSearchReplaceDiff,
    countPatchLines,
    countSearchReplaceLines,
    diffBlockFilePath,
} from '../logs/diffText';
import { capPayload } from './blockPayload';

/** Cap on the stdout summary attached to a command block. */
const MAX_OUTPUT_CHARS = 4_000;

/** Commands longer than this are skipped (a multi-page script is not a "command"). */
const MAX_COMMAND_CHARS = 8_000;

/** Aider slash commands whose argument is a shell command that Aider runs. */
const SHELL_SLASH_COMMANDS = new Set(['run', 'test', 'lint', 'exec', 'cmd', 'shell']);

/** `Applied edit to <path>` */
const RE_APPLIED_EDIT = /^Applied edit to\s+(.+?)\s*$/i;

/**
 * Transcript lines that follow a `> …` command line and read as its captured
 * output: Aider writes the output directly underneath, terminated by a blank
 * line or the next transcript marker.
 */
function collectAiderCommandOutput(lines: string[], start: number): string | undefined {
    const collected: string[] = [];
    let total = 0;
    for (let index = start; index < lines.length; index++) {
        const line = lines[index];
        if (line.trim().length === 0) { break; }
        if (line.startsWith(CMD_PREFIX) || line.startsWith(USER_PREFIX)) { break; }
        if (/^```/.test(line.trim()) || RE_SESSION_START.test(line.trim())) { break; }
        if (total + line.length > MAX_OUTPUT_CHARS) {
            collected.push('…');
            break;
        }
        collected.push(line);
        total += line.length + 1;
    }
    return collected.length > 0 ? collected.join('\n') : undefined;
}

/** Fenced `diff` / `patch` blocks inside the assistant prose. */
const RE_DIFF_FENCE = /```(?:diff|patch)[^\n]*\n([\s\S]*?)```/gi;

/**
 * Classify a `> …` line: does it ask Aider to run something?
 *
 * Returns `undefined` for non-command lines and for Aider meta commands
 * (`/add`, `/model`, `/diff`, …) that do not execute anything.
 */
export function parseAiderCommandLine(line: string): { commandText: string; shell: string } | undefined {
    if (!line.startsWith(CMD_PREFIX)) { return undefined; }
    const body = line.slice(CMD_PREFIX.length).trim();
    if (body.length === 0) { return undefined; }

    // `> !cmd` — the user asked Aider to run a shell command verbatim.
    if (body.startsWith('!')) {
        const command = body.slice(1).trim();
        return command.length > 0 && command.length <= MAX_COMMAND_CHARS
            ? { commandText: command, shell: 'shell' }
            : undefined;
    }

    const match = /^\/([A-Za-z_-]+)(?:\s+([\s\S]*))?$/.exec(body);
    if (!match) { return undefined; }
    const name = match[1].toLowerCase();
    if (!SHELL_SLASH_COMMANDS.has(name)) { return undefined; }

    const args = (match[2] ?? '').trim();
    if (args.length === 0) {
        // `/test` and `/lint` without arguments run Aider's configured command.
        return name === 'test' || name === 'lint'
            ? { commandText: `/${name}`, shell: 'aider' }
            : undefined;
    }
    if (args.length > MAX_COMMAND_CHARS) { return undefined; }
    return { commandText: args, shell: 'aider' };
}

/** File path from an `Applied edit to …` line. */
export function parseAiderAppliedEdit(line: string): string | undefined {
    const match = RE_APPLIED_EDIT.exec(line);
    if (!match) { return undefined; }
    const filePath = match[1].trim().replace(/^[`'"]|[`'"]$/g, '');
    return filePath.length > 0 ? filePath : undefined;
}

/**
 * `fileEdit` blocks for the fenced `diff` / `patch` blocks Aider prints.
 * Aider never stores a pre-image, so the diff text is kept verbatim.
 */
export function extractAiderDiffBlocks(content: string): MessageFileEditBlock[] {
    const blocks: MessageFileEditBlock[] = [];
    RE_DIFF_FENCE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = RE_DIFF_FENCE.exec(content)) !== null) {
        const diffText = match[1].trimEnd();
        if (diffText.length === 0) { continue; }
        const filePath = diffBlockFilePath(diffText);
        if (!filePath) { continue; }
        const stats = countPatchLines(diffText);
        const block: MessageFileEditBlock = {
            kind: 'fileEdit',
            operation: 'patch',
            filePath,
            diffText,
            addedLines: stats.added,
            removedLines: stats.removed,
        };
        blocks.push(block);
    }
    return blocks;
}


/** Maximum characters per line before the line is skipped. */
const DEFAULT_MAX_LINE_CHARS = 1_000_000;

/** Cap assembled message content at 1 MB; truncate with warning. */
const MAX_MESSAGE_BYTES = 1_024 * 1_024;

/** Maximum characters in a derived title. */
const MAX_TITLE_CHARS = 120;

/** Regex for the session-start header: `# aider chat started at YYYY-MM-DD HH:mm:ss` */
const RE_SESSION_START = /^#\s+aider chat started at\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/i;

/** User-message line prefix. */
const USER_PREFIX = '#### ';

/** Aider command line prefix (interactive commands like `/add`, `/run`, etc.). */
const CMD_PREFIX = '> ';

// ─── Public exports ────────────────────────────────────────────────────────────

/**
 * Extracts fenced code blocks from an Aider message.
 * Delegates to the shared extractor used by the Claude/Windsurf parsers.
 */
export function extractAiderCodeBlocks(
    content: string,
    sessionId: string,
    messageIndex: number
): CodeBlock[] {
    return extractCodeBlocks(content, sessionId, messageIndex);
}

/**
 * Parses an Aider `.aider.chat.history.md` file and returns a `ParseResult`.
 *
 * One history file = one `Session`.  The session ID is a stable SHA-1 of the
 * absolute file path so that repeated parses of the same growing file produce
 * the same ID.
 *
 * @param info           Discovered file info from `discoverAiderHistoryFilesAsync`.
 * @param maxLineChars   Lines longer than this are skipped (default 1 MB).
 */
export function parseAiderHistory(
    info: AiderHistoryInfo,
    maxLineChars: number = DEFAULT_MAX_LINE_CHARS
): ParseResult {
    const sessionId = crypto.createHash('sha1').update(info.historyFile).digest('hex');
    const errors: string[] = [];

    // ── Read file ────────────────────────────────────────────────────────────
    let rawContent: string;
    try {
        rawContent = fs.readFileSync(info.historyFile, 'utf8').replace(/\r\n/g, '\n');
    } catch (err) {
        const msg = `Failed to read ${info.historyFile}: ${err instanceof Error ? err.message : String(err)}`;
        errors.push(msg);
        return {
            session: _emptySession(sessionId, info, errors),
            errors,
        };
    }

    // ── Read model from .aider.conf.yml (optional) ───────────────────────────
    const model = _readModel(info.configFile);

    // ── Derive file mtime for updatedAt fallback ─────────────────────────────
    let mtimeIso: string;
    try {
        const st = fs.statSync(info.historyFile);
        mtimeIso = st.mtime.toISOString();
    } catch {
        mtimeIso = new Date(0).toISOString();
    }

    if (rawContent.trim() === '') {
        return {
            session: {
                ..._emptySession(sessionId, info, errors),
                model,
                updatedAt: mtimeIso,
            },
            errors,
        };
    }

    // ── Parse lines via state machine ────────────────────────────────────────
    const lines = rawContent.split('\n');

    let createdAt: string | undefined;
    const messages: Message[] = [];

    /** Lines being accumulated for the current assistant turn. */
    let assistantLines: string[] = [];
    let assistantByteCount = 0;
    let assistantTruncated = false;
    /** Action blocks of the current assistant turn (commands, edits). */
    let assistantBlocks: MessageBlock[] = [];

    function flushAssistant(): void {
        if (assistantLines.length === 0 && assistantBlocks.length === 0) { return; }
        let content = assistantLines.join('\n').trim();
        if (assistantTruncated) {
            content += '\n[...truncated — exceeded 1 MB limit]';
            errors.push(`Assistant message truncated at 1 MB in ${info.historyFile}`);
        }
        // Fenced `diff` blocks in the prose are the only place Aider records what
        // an edit actually changed, so they become `fileEdit` blocks too.
        const blocks: MessageBlock[] = [...assistantBlocks, ...extractAiderDiffBlocks(content)];
        if (!content && blocks.length === 0) {
            assistantLines = [];
            assistantBlocks = [];
            assistantByteCount = 0;
            assistantTruncated = false;
            return;
        }
        const messageIndex = messages.length;
        messages.push({
            id: `${sessionId}-${messageIndex}`,
            role: 'assistant',
            content,
            blocks,
            codeBlocks: extractAiderCodeBlocks(content, sessionId, messageIndex),
        });
        assistantLines = [];
        assistantBlocks = [];
        assistantByteCount = 0;
        assistantTruncated = false;
    }

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const rawLine = lines[lineIndex];
        // Skip oversized lines
        if (rawLine.length > maxLineChars) {
            errors.push(`Line skipped — length ${rawLine.length} exceeds limit ${maxLineChars} in ${info.historyFile}`);
            continue;
        }

        // Session start header
        const startMatch = RE_SESSION_START.exec(rawLine);
        if (startMatch) {
            createdAt = new Date(startMatch[1].replace(' ', 'T')).toISOString();
            continue;
        }

        // User message
        if (rawLine.startsWith(USER_PREFIX)) {
            flushAssistant();
            const userText = rawLine.slice(USER_PREFIX.length).trim();
            if (userText) {
                const messageIndex = messages.length;
                messages.push({
                    id: `${sessionId}-${messageIndex}`,
                    role: 'user',
                    content: userText,
                    codeBlocks: extractAiderCodeBlocks(userText, sessionId, messageIndex),
                });
            }
            continue;
        }

        // Aider command line — `> !cmd` / `> /run …` actually execute something,
        // so it becomes a `command` block; every other slash command is meta.
        if (rawLine.startsWith(CMD_PREFIX)) {
            const command = parseAiderCommandLine(rawLine);
            if (command) {
                const block: MessageCommandBlock = {
                    kind: 'command',
                    commandText: command.commandText,
                    shell: command.shell,
                    toolId: command.shell === 'shell' ? 'shell' : `/${command.commandText.split(/\s+/)[0]}`,
                };
                if (info.workspacePath) { block.cwd = info.workspacePath; }
                const output = collectAiderCommandOutput(lines, lineIndex + 1);
                const capped = capPayload(output, undefined, 0.5);
                if (capped.text) {
                    block.output = capOutput(capped.text, MAX_OUTPUT_CHARS);
                    if (capped.truncated) { block.truncated = true; }
                }
                assistantBlocks.push(block);
            }
            continue;
        }

        // `Applied edit to <file>` — Aider's own record of a file it rewrote.
        const appliedEdit = parseAiderAppliedEdit(rawLine);
        if (appliedEdit) {
            assistantBlocks.push({
                kind: 'fileEdit',
                operation: 'patch',
                filePath: appliedEdit,
                toolId: 'applied-edit',
            });
            // The line stays in the prose too: it is part of the transcript.
        }

        // Blank line — skip (don't flush; assistant message may span multiple paragraphs)
        if (rawLine.trim() === '') {
            // Preserve paragraph breaks in assistant output by adding a blank line
            // only when we already have content in the buffer.
            if (assistantLines.length > 0) {
                assistantLines.push('');
            }
            continue;
        }

        // Non-blank, non-command, non-user line → assistant content
        if (!assistantTruncated) {
            const lineBytes = Buffer.byteLength(rawLine, 'utf8');
            if (assistantByteCount + lineBytes > MAX_MESSAGE_BYTES) {
                assistantTruncated = true;
            } else {
                assistantLines.push(rawLine);
                assistantByteCount += lineBytes;
            }
        }
    }

    // Flush any remaining assistant content at EOF
    flushAssistant();

    // ── Derive timestamps ─────────────────────────────────────────────────────
    const finalCreatedAt = createdAt ?? mtimeIso;
    const finalUpdatedAt = mtimeIso;

    // ── Derive title ──────────────────────────────────────────────────────────
    const firstUserMsg = messages.find(m => m.role === 'user');
    let title: string;
    if (firstUserMsg) {
        const firstLine = firstUserMsg.content.split('\n')[0];
        const base = firstLine || firstUserMsg.content;
        title = base.length > MAX_TITLE_CHARS ? base.slice(0, MAX_TITLE_CHARS) + '…' : base;
    } else {
        title = 'Untitled Aider Session';
    }

    return {
        session: {
            id: sessionId,
            title,
            source: 'aider',
            workspaceId: sessionId,
            workspacePath: info.workspacePath,
            model,
            messages,
            filePath: info.historyFile,
            createdAt: finalCreatedAt,
            updatedAt: finalUpdatedAt,
        },
        errors,
    };
}

// ─── Private helpers ──────────────────────────────────────────────────────────

function _emptySession(sessionId: string, info: AiderHistoryInfo, errors: string[]): Session {
    return {
        id: sessionId,
        title: 'Untitled Aider Session',
        source: 'aider',
        workspaceId: sessionId,
        workspacePath: info.workspacePath,
        messages: [],
        filePath: info.historyFile,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        parseErrors: errors.length > 0 ? errors : undefined,
    };
}

/**
 * Reads the `model:` value from `.aider.conf.yml`.
 * Returns `undefined` if the file is absent or `model:` is not set.
 */
function _readModel(configFile?: string): string | undefined {
    if (!configFile) { return undefined; }
    try {
        const raw = fs.readFileSync(configFile, 'utf8');
        for (const line of raw.split('\n')) {
            const match = /^model:\s*(.+)/.exec(line.trim());
            if (match) {
                return match[1].trim().replace(/^["']|["']$/g, '');
            }
        }
    } catch {
        // Config file absent or unreadable — fine
    }
    return undefined;
}
