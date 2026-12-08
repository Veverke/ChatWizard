// src/parsers/claude.ts

import * as fs from 'fs';
import * as path from 'path';
import { Session, Message, CodeBlock, ParseResult } from '../types/index';
import {
    isUnfinishedTailLine,
    jsonlTailStateFor,
    lineBoundaryBytes,
    readJsonlAppendOnlyTail,
    JsonlTailState,
} from './jsonlRead';

// SEC-7: Default maximum size of a single JSONL line (characters) before it is skipped.
// Configurable via chatwizard.maxLineLengthChars.
export const DEFAULT_MAX_LINE_CHARS = 1_000_000; // 1 MB

/**
 * Returns true if the entire text of a content part is a system-injected
 * XML context block (e.g. <ide_opened_file>…</ide_opened_file>).
 * These are injected by Claude Code automatically and are not user content.
 */
function isInjectedContext(text: string): boolean {
    return /^\s*<[\w-]+>[\s\S]*?<\/[\w-]+>\s*$/.test(text);
}

/**
 * Concatenates text parts from a Claude message content array.
 * Skips non-text parts (tool_use, tool_result, thinking, etc.) and
 * skips parts whose entire text is a system-injected context block.
 */
export function extractTextContent(
    contentParts: Array<{ type: string; text?: string }>
): string {
    return contentParts
        .filter((part) => part.type === 'text' && typeof part.text === 'string' && !isInjectedContext(part.text))
        .map((part) => part.text as string)
        .join('');
}

/**
 * Language alias map: normalises common abbreviations to their canonical names.
 * Keys must be lowercase.
 */
const LANG_ALIASES: Record<string, string> = {
    js: 'javascript',
    ts: 'typescript',
    tsx: 'tsx',
    jsx: 'jsx',
    py: 'python',
    rb: 'ruby',
    sh: 'bash',
    shell: 'bash',
    zsh: 'bash',
    fish: 'bash',
    'c++': 'cpp',
    'c#': 'csharp',
    cs: 'csharp',
    'f#': 'fsharp',
    fs: 'fsharp',
    md: 'markdown',
    yml: 'yaml',
    ps1: 'powershell',
    ps: 'powershell',
    tf: 'terraform',
    bat: 'batch',
    cmd: 'batch',
};

/**
 * Common English words that appear as fence-block labels but are not programming
 * languages.  Any normalised label matching one of these is discarded.
 */
const LANG_DENYLIST = new Set([
    'block', 'code', 'output', 'example', 'snippet', 'sample',
    'note', 'text', 'content', 'data', 'result', 'response', 'request',
    'error', 'warning', 'info', 'log', 'diff', 'patch',
]);

/**
 * Validates and normalises a raw language label from a fenced code block.
 *
 * Rules applied (in order):
 *  1. Trim surrounding whitespace.
 *  2. Reject if empty or too long (> 40 chars).
 *  3. Reject if the label contains any character outside the set: word chars
 *     (a-zA-Z0-9_), hyphens, plus signs, and hash (#).  Dots are intentionally
 *     excluded — no real language identifier contains one.  Hash is explicitly
 *     allowed so that C# and F# are accepted.
 *  4. Reject known non-language English words (e.g. "block", "output").
 *  5. Lowercase.
 *  6. Apply known aliases (e.g. `js` → `javascript`).
 *
 * Returns the normalised language string, or `''` if the label looks invalid.
 */
export function normalizeLanguage(raw: string): string {
    const trimmed = raw.trim();

    // Reject empty or suspiciously long labels
    if (trimmed.length === 0 || trimmed.length > 40) { return ''; }

    // Positive allowlist: only word chars (a-zA-Z0-9_), hyphens, plus signs, hash.
    // Using a positive match makes the intent explicit and avoids any ambiguity
    // with hyphen placement inside a negated class.
    if (!/^[\w+#-]+$/.test(trimmed)) { return ''; }

    const lower = trimmed.toLowerCase();

    // Reject common English words that appear as fence labels but are not languages
    if (LANG_DENYLIST.has(lower)) { return ''; }

    return LANG_ALIASES[lower] ?? lower;
}

/**
 * Extracts fenced code blocks from message text.
 * Matches ``` optionalLanguage\ncontent\n``` patterns.
 */
export function extractCodeBlocks(
    content: string,
    sessionId: string,
    messageIndex: number
): CodeBlock[] {
    const blocks: CodeBlock[] = [];
    // Accept any non-newline, non-backtick chars for the language label so the
    // regex matches the same fences as Copilot's parser; normalizeLanguage()
    // below discards anything that is not a real language identifier.
    const codeBlockRegex = /```([^\n`]*)\n([\s\S]*?)```/g;
    let match: RegExpExecArray | null;

    while ((match = codeBlockRegex.exec(content)) !== null) {
        blocks.push({
            language: normalizeLanguage(match[1] ?? ''),
            content: match[2].trim(),
            sessionId,
            messageIndex,
            blockIndexInMessage: blocks.length,
        });
    }

    return blocks;
}

/**
 * Where a previous parse of the *same* file stopped, so this one can read only
 * the bytes appended since (audit HP‑5).
 *
 * Only meaningful for a transcript that is appended to from beginning to end
 * (Claude Code writes one JSON line per event and never rewrites the file), and
 * only safe while `state` still describes the file on disk — `parseClaudeSession`
 * verifies that itself and falls back to a full read, so a caller can never make
 * it parse a prefix it does not hold.
 */
export interface ClaudeResumeContext {
    /** The session the previous parse of this file produced. */
    previous: Session;
    /** Anchor that previous parse returned (`ClaudeParseResult.anchor`). */
    state: JsonlTailState;
}

/** What `parseClaudeSession()` reports beyond the session itself. */
export interface ClaudeParseResult extends ParseResult {
    /** True when only the appended tail was read (a resume context was used). */
    tailParsed: boolean;
    /**
     * Anchor for the *next* parse of the same file, or `undefined` when there is
     * nothing to resume from (no complete line yet, or the file is unreadable).
     */
    anchor?: JsonlTailState;
}

/**
 * Parses a Claude Code JSONL conversation file into a Session.
 *
 * @param filePath      Absolute path to the .jsonl file
 * @param maxLineChars  Lines longer than this (chars) are replaced by a skipped-message
 *                      placeholder instead of being silently dropped.
 *                      Defaults to DEFAULT_MAX_LINE_CHARS.
 * @param resume        When the previous parse of this same file is still in
 *                      memory, the bytes it did not read are the only ones that
 *                      need parsing. Everything already parsed is carried over
 *                      from `resume.previous`, so the result is the same session
 *                      a full parse of the file would produce — verified in
 *                      `test/e2e/incrementalJsonlParse.e2e.test.ts`.
 *                      A resume context that no longer fits the file (truncated,
 *                      rewritten, moved off a line boundary) is ignored and the
 *                      file is read whole.
 */
export function parseClaudeSession(
    filePath: string,
    maxLineChars = DEFAULT_MAX_LINE_CHARS,
    resume?: ClaudeResumeContext
): ClaudeParseResult {
    const errors: string[] = [];
    const epoch = new Date(0).toISOString();

    const filenameId = path.basename(filePath, path.extname(filePath));
    const emptySession: Session = {
        id: filenameId,
        title: filenameId,
        source: 'claude',
        workspaceId: filenameId,
        workspacePath: undefined,
        messages: [],
        filePath,
        createdAt: epoch,
        updatedAt: epoch,
    };

    // Read the file — or, when the caller still holds the previous parse of it,
    // only the bytes appended since (a live chat appends every few seconds, and
    // re-reading + re-parsing the whole transcript each time is what made long
    // chats slow down). `resumed` is set *only* when the tail read succeeded, so
    // a stale resume context degrades to exactly the old behaviour.
    let raw: string;
    let anchor: JsonlTailState | undefined;
    let resumed: Session | undefined;

    const tail = resume && resume.previous
        ? readJsonlAppendOnlyTail(filePath, resume.state)
        : undefined;
    if (tail) {
        raw = tail.raw;
        anchor = tail.state;
        resumed = resume?.previous;
    } else {
        try {
            raw = fs.readFileSync(filePath, 'utf-8');
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            errors.push(`Failed to read file: ${message}`);
            return { session: emptySession, errors, tailParsed: false };
        }
        anchor = jsonlTailStateFor(filePath, lineBoundaryBytes(raw));
    }

    const lines = raw.split('\n');

    interface RawEntry {
        type: string;
        summary?: string;
        uuid?: string;
        sessionId?: string;
        cwd?: string;
        timestamp?: string;
        message?: {
            role: string;
            model?: string;
            content: Array<{ type: string; text?: string }> | string;
        };
    }

    const entries: RawEntry[] = [];

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) { continue; }
        // SEC-7: skip oversized lines to prevent memory/CPU exhaustion in JSON.parse.
        // Instead of silently dropping the turn, push a placeholder entry so the
        // session viewer can show a notice at the correct position.
        if (line.length > maxLineChars) {
            errors.push(`Line ${i + 1}: skipped — length ${line.length} exceeds limit`);
            // Try to detect the role from the raw text so the placeholder is placed correctly.
            const typeMatch = /^[^"]*"type"\s*:\s*"(human|user)"/.exec(line);
            const placeholderRole: 'user' | 'assistant' = typeMatch ? 'user' : 'assistant';
            entries.push({
                type: placeholderRole === 'user' ? 'human' : 'assistant',
                uuid: `__skipped_line_${i + 1}__`,
                message: {
                    role: placeholderRole,
                    content: `__SKIPPED__:${line.length}:${maxLineChars}`,
                },
            });
            continue;
        }
        try {
            entries.push(JSON.parse(line) as RawEntry);
        } catch {
            // The last line of an append-only transcript is the one the writer
            // is still appending — a newline-terminated line that fails to parse
            // is genuine corruption and is still reported.
            if (!isUnfinishedTailLine(raw, lines, i)) {
                errors.push(`Line ${i + 1}: Invalid JSON — ${line.slice(0, 80)}`);
            }
        }
    }

    let summaryText: string | undefined;
    let sessionId: string | undefined;
    let workspacePath: string | undefined;
    let model: string | undefined;
    let createdAt: string | undefined;
    let updatedAt: string | undefined;

    for (const entry of entries) {
        if (entry.type === 'summary' && entry.summary) {
            summaryText = entry.summary;
        }

        if (
            (entry.type === 'human' || entry.type === 'user' || entry.type === 'assistant') &&
            entry.sessionId && !sessionId
        ) {
            sessionId = entry.sessionId;
        }

        if ((entry.type === 'human' || entry.type === 'user') && entry.cwd && !workspacePath) {
            workspacePath = entry.cwd;
        }

        if (entry.type === 'assistant' && entry.message?.model && entry.message.model !== '<synthetic>' && !model) {
            model = entry.message.model;
        }

        if (entry.timestamp) {
            if (!createdAt) { createdAt = entry.timestamp; }
            updatedAt = entry.timestamp;
        }
    }

    // The session the previous parse of this same file produced (only set when
    // the tail read succeeded). Everything it already resolved — id, title,
    // workspace, model, the messages of the head and the dates — is carried over,
    // because none of it can be recovered from the appended bytes alone.
    const head = resumed;

    const resolvedId = sessionId ?? head?.id ?? filenameId;

    const messages: Message[] = head ? [...head.messages] : [];

    for (const entry of entries) {
        if (entry.type !== 'human' && entry.type !== 'user' && entry.type !== 'assistant') {
            continue;
        }

        const role = (entry.type === 'human' || entry.type === 'user') ? 'user' : 'assistant';
        const rawContent = entry.message?.content ?? [];
        const rawContentStr = Array.isArray(rawContent) ? '' : String(rawContent);

        // Check for a skipped-line placeholder injected by the oversized-line guard above.
        const skippedMatch = /^__SKIPPED__:(\d+):(\d+)$/.exec(rawContentStr);
        if (skippedMatch) {
            const lineLen  = parseInt(skippedMatch[1], 10);
            const limitLen = parseInt(skippedMatch[2], 10);
            const messageIndex = messages.length;
            messages.push({
                id: entry.uuid ?? `${resolvedId}-${messageIndex}`,
                role,
                content: '',
                codeBlocks: [],
                timestamp: entry.timestamp,
                skipped: true,
                skippedLineLength: lineLen,
                skippedLineLimit: limitLen,
            });
            continue;
        }

        const contentParts = Array.isArray(rawContent)
            ? rawContent
            : [{ type: 'text', text: rawContentStr }];
        const content = extractTextContent(contentParts);

        // Skip messages with no visible text (e.g. tool-only or thinking-only turns)
        if (!content.trim()) { continue; }

        const messageIndex = messages.length;
        messages.push({
            id: entry.uuid ?? `${resolvedId}-${messageIndex}`,
            role,
            content,
            codeBlocks: extractCodeBlocks(content, resolvedId, messageIndex),
            timestamp: entry.timestamp,
        });
    }

    let title: string;
    if (summaryText) {
        // A compaction summary is appended as a `type: "summary"` line, so a
        // resumed parse can still (re)title the chat — the tail wins here.
        title = summaryText;
    } else if (head) {
        // The title rule reads the *first* user turn, which lives in the head.
        title = head.title;
    } else {
        const firstUserMessage = messages.find((m) => m.role === 'user');
        const raw = firstUserMessage?.content ?? '';
        const firstLine = raw.split('\n')[0];
        title = firstUserMessage ? (firstLine.length > 120 ? firstLine.slice(0, 120) + '…' : firstLine || raw.slice(0, 120)) : resolvedId;
    }

    let fallbackTime: string | undefined;
    let fileSizeBytes: number | undefined;
    try {
        const stat = fs.statSync(filePath);
        fileSizeBytes = stat.size;
        if (!createdAt || !updatedAt) { fallbackTime = stat.mtime.toISOString(); }
    } catch {
        // ignore — optional fields
    }

    // Skipped oversized lines already show up as inline placeholder messages, so
    // listing each one in the banner would only repeat them; collapse them into a
    // single summary line. Every other error is listed verbatim.
    //
    // On a resumed parse the head's errors (and its skipped-line placeholders) are
    // still part of the chat, so they carry over and the collapsed summary is
    // recounted over the whole session — otherwise a chat that skipped one
    // oversized line would grow a second "1 message(s) were not shown" line on
    // every append.
    const realErrors = errors.filter(e => !e.includes('skipped — length'));
    const skippedErrors = errors.filter(e => e.includes('skipped — length'));
    const parseErrors = [
        ...(head?.parseErrors ?? []).filter(e => !e.includes('message(s) were not shown')),
        ...realErrors,
    ];
    const skippedTotal = (head ? head.messages.filter(m => m.skipped).length : 0) + skippedErrors.length;
    if (skippedTotal > 0) {
        parseErrors.push(
            `${skippedTotal} message(s) were not shown because their source lines exceed ` +
            `the size limit (chatwizard.maxLineLengthChars). ` +
            `Inline notices mark their position in the conversation.`
        );
    }

    // Feature 45: compacted session detection — a summary carried over from the
    // head keeps the flag even when the appended bytes contain no new summary.
    const compactionSummary = summaryText ?? head?.compactionSummary;

    // `createdAt` is a property of the head (the first line ever written), so a
    // resumed parse keeps it instead of adopting the first *appended* timestamp.
    const headCreatedAt = head && head.createdAt !== epoch ? head.createdAt : undefined;

    return {
        session: {
            id: resolvedId,
            title,
            source: 'claude',
            workspaceId: resolvedId,
            workspacePath: workspacePath ?? head?.workspacePath,
            model: model ?? head?.model,
            messages,
            filePath,
            fileSizeBytes,
            createdAt: headCreatedAt ?? createdAt ?? fallbackTime ?? epoch,
            updatedAt: updatedAt ?? head?.updatedAt ?? fallbackTime ?? epoch,
            // The Sessions view renders these as a ⚠ badge + banner, and the
            // cache persists them — a damaged transcript stays visible instead
            // of being reported only in the output channel.
            ...(parseErrors.length > 0 ? { parseErrors } : {}),
            // Feature 45: compacted session detection
            ...(compactionSummary !== undefined ? {
                isCompacted: true,
                compactionSummary,
            } : {}),
        },
        errors,
        tailParsed: head !== undefined,
        anchor,
    };
}
