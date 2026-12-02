// src/parsers/copilot.ts

import * as fs from 'fs';
import * as path from 'path';
import { Session, Message, CodeBlock, ParseResult, MessageRole, MessageBlock } from '../types/index';
import { normalizeLanguage } from './claude';
import { capMessageBlocks } from './blockPayload';
import { isUnfinishedTailLine } from './jsonlRead';
import {
    BlockPayloadLimits,
    commandBlockFromInvocation,
    confirmationPartToBlock,
    editGroupOperation,
    fileEditBlockFromEditGroup,
    fileEditBlockFromInvocation,
    isTerminalNotification,
    mcpPartToBlock,
    parseCopilotToolInvocation,
    parseTerminalNotification,
    progressPartToBlock,
    requestReferencesToBlock,
    requestResultToNotices,
    terminalNotificationToBlock,
    textEditGroupContent,
    thinkingPartToBlock,
    toolBlockFromInvocation,
    toolPartToBlock,
    turnProducesMessage,
} from './copilotBlocks';

// ---------------------------------------------------------------------------
// Security constants (SEC-7)
// ---------------------------------------------------------------------------

/** Maximum size of a single JSONL line (characters) before it is skipped. */
const MAX_LINE_CHARS = 1_000_000; // 1 MB
/** Maximum key-path depth accepted in deepSet() to prevent stack exhaustion. */
const MAX_DEEPSET_DEPTH = 64;
/** Maximum numeric array index in deepSet() to prevent sparse-array memory explosion. */
const MAX_ARRAY_INDEX = 100_000;

// ---------------------------------------------------------------------------
// Internal snapshot/patch shapes
// ---------------------------------------------------------------------------

interface SnapshotLine {
    kind: 0;
    v: Record<string, unknown>;
}

interface PatchLine {
    kind: 1 | 2;
    k: unknown[];
    v: unknown;
}

interface RequestTurn {
    requestId?: string;
    timestamp?: number;
    message?: { text?: string };
    response?: Array<Record<string, unknown>>;
    kind?: string; // null/undefined = actual conversation turn; other values = tool/thinking/etc.
    /**
     * Request-level result payload. Carries `errorDetails` (the real network /
     * upstream failure) and `metadata.maxToolCallsExceeded` — data that no
     * response part can express.
     */
    result?: unknown;
    /** Context the prompt carried (attached files / instruction files / symbols). */
    contentReferences?: unknown;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function msToIso(ms: number): string {
    return new Date(ms).toISOString();
}

/**
 * Applies a deep key-path update to `obj`.
 * e.g. deepSet(state, ['requests', 0, 'response'], [...])
 *
 * SEC-7: guarded against excessive key depth and sparse array explosion.
 */
function deepSet(obj: unknown, keys: unknown[], value: unknown): void {
    // SEC-7: reject implausibly deep or empty key paths
    if (keys.length === 0 || keys.length > MAX_DEEPSET_DEPTH) { return; }
    let current: unknown = obj;
    for (let i = 0; i < keys.length - 1; i++) {
        const key = keys[i];
        if (Array.isArray(current) && typeof key === 'number') {
            // SEC-7: reject large array indices to prevent sparse-array OOM
            if (key < 0 || key > MAX_ARRAY_INDEX) { return; }
            current = (current as unknown[])[key];
        } else if (typeof current === 'object' && current !== null) {
            current = (current as Record<string, unknown>)[String(key)];
        } else {
            return;
        }
    }
    const lastKey = keys[keys.length - 1];
    if (Array.isArray(current) && typeof lastKey === 'number') {
        // SEC-7: reject large array indices to prevent sparse-array OOM
        if (lastKey < 0 || lastKey > MAX_ARRAY_INDEX) { return; }
        (current as unknown[])[lastKey] = value;
    } else if (typeof current === 'object' && current !== null) {
        (current as Record<string, unknown>)[String(lastKey)] = value;
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Extracts fenced code blocks from message text.
 */
export function extractCodeBlocks(
    content: string,
    sessionId: string,
    messageIndex: number
): CodeBlock[] {
    const blocks: CodeBlock[] = [];
    const pattern = /```([^\n`]*)\n([\s\S]*?)```/g;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(content)) !== null) {
        const language = normalizeLanguage(match[1]);
        const blockContent = match[2].trim();
        blocks.push({ language, content: blockContent, sessionId, messageIndex, blockIndexInMessage: blocks.length });
    }

    return blocks;
}

/**
 * Parses a Copilot Chat JSONL file (snapshot + patch format) into a Session.
 *
 * Format:
 *   Line kind=0  → full state snapshot  { kind:0, v: { sessionId, creationDate, requests:[], ... } }
 *   Line kind=1  → single-key patch     { kind:1, k:[...path], v: newValue }
 *   Line kind=2  → array/value replace  { kind:2, k:[...path], v: newValue }
 *
 * After replaying all patches, state.requests contains conversation items.
 * Items with kind===null/undefined are actual user+AI exchanges.
 *   turn.message.text  → user prompt
 *   turn.response[]    → AI response parts; items with a `value` field and no `kind` = text
 */
export function parseCopilotSession(
    filePath: string,
    workspaceId: string,
    workspacePath?: string,
    options?: BlockPayloadLimits
): ParseResult {
    const errors: string[] = [];

    const fallbackId = path.basename(filePath, path.extname(filePath));
    const emptySession = (): Session => ({
        id: fallbackId,
        title: 'Untitled Session',
        source: 'copilot',
        workspaceId,
        workspacePath,
        messages: [],
        filePath,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    });

    let raw: string;
    try {
        raw = fs.readFileSync(filePath, 'utf8');
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Failed to read file: ${msg}`);
        return { session: emptySession(), errors };
    }

    const lines = raw.split('\n');

    let state: Record<string, unknown> | undefined;
    const patches: PatchLine[] = [];

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) { continue; }
        // SEC-7: skip oversized lines to prevent memory/CPU exhaustion in JSON.parse
        if (line.length > MAX_LINE_CHARS) {
            errors.push(`Line ${i + 1}: skipped — length ${line.length} exceeds limit`);
            continue;
        }
        try {
            const obj = JSON.parse(line) as SnapshotLine | PatchLine;
            if (obj.kind === 0) {
                state = (obj as SnapshotLine).v;
            } else if ((obj.kind === 1 || obj.kind === 2) && Array.isArray((obj as PatchLine).k)) {
                patches.push(obj as PatchLine);
            }
        } catch {
            // The last line of an append-only transcript is the one the writer is
            // still appending; a terminated line that fails to parse is real.
            if (!isUnfinishedTailLine(raw, lines, i)) {
                errors.push(`Line ${i + 1}: invalid JSON`);
            }
        }
    }

    if (!state) {
        errors.push('No initial state snapshot (kind:0) found');
        return { session: emptySession(), errors };
    }

    // Apply patches to reconstruct final state
    for (const patch of patches) {
        try {
            // kind=2 on k=['requests'] is an append operation, not a full replacement.
            // VS Code writes each new conversation turn as a 1-element array rather
            // than the entire accumulated array, so we must extend rather than overwrite.
            if (
                patch.kind === 2 &&
                patch.k.length === 1 &&
                String(patch.k[0]) === 'requests' &&
                Array.isArray(patch.v)
            ) {
                const existing = Array.isArray(state['requests']) ? (state['requests'] as unknown[]) : [];
                state['requests'] = [...existing, ...(patch.v as unknown[])];
            } else {
                deepSet(state, patch.k, patch.v);
            }
        } catch {
            // Ignore unapplicable patches
        }
    }

    // Extract session metadata
    const sessionId = (state.sessionId as string | undefined) ?? fallbackId;
    const customTitle = state.customTitle as string | undefined;
    const creationDateMs = state.creationDate as number | undefined;
    // Model is stored under inputState.selectedModel in current Copilot Chat versions;
    // fall back to top-level selectedModel for older file formats.
    type SelectedModelShape = { metadata?: { name?: string } } | undefined;
    const inputState = state.inputState as { selectedModel?: SelectedModelShape } | undefined;
    const model = (inputState?.selectedModel as SelectedModelShape)?.metadata?.name
        ?? (state.selectedModel as SelectedModelShape)?.metadata?.name;

    // Conversation turns: null/undefined kind = actual user+AI exchange
    const allRequests = (state.requests as RequestTurn[] | undefined) ?? [];
    const turns = allRequests.filter(r => r.kind === null || r.kind === undefined);

    const messages: Message[] = [];
    // Copilot agent stores tool callback notifications as turns with messages like:
    // "[Terminal {uuid} notification: command completed…]"
    // These are internal housekeeping, NOT real user prompts. Suppress their user-message
    // but retain their AI response so it correctly follows the preceding real user turn.
    // They are also the only place Copilot records a command's exit code, so they patch
    // the `command` block created by the matching tool invocation (`terminalId`).
    /** Terminal uuid → the `command` block waiting for its exit code. */
    const pendingCommands = new Map<string, MessageBlock & { kind: 'command' }>();

    for (const turn of turns) {
        const userText = turn.message?.text ?? '';
        const timestampMs = turn.timestamp;
        const timestampIso = timestampMs !== undefined ? msToIso(timestampMs) : undefined;
        const requestId = turn.requestId;

        if (userText && !isTerminalNotification(userText)) {
            const userMsgIndex = messages.length;
            messages.push({
                id: requestId ?? `${sessionId}-${userMsgIndex}`,
                role: 'user' as MessageRole,
                content: userText,
                codeBlocks: extractCodeBlocks(userText, sessionId, userMsgIndex),
                timestamp: timestampIso,
            });
        }

        // AI response: items with a `value` string and no `kind` field (kind present = metadata).
        // Special case: textEditGroup items hold the actual code for inline code-edit placeholders.
        // The pattern is: (null)" ``` " → undoStop → codeblockUri → textEditGroup → (null)" ``` "
        // We detect textEditGroup and splice in the real code, replacing the empty fence pair.
        const responseItems = turn.response ?? [];
        // Ordered content blocks: prose, reasoning, tool calls and notices, kept in
        // the exact order the source chat rendered them. `content` stays prose-only
        // so search, analytics and code-block extraction keep their semantics.
        const blocks: MessageBlock[] = [];
        const pushText = (text: string): void => { blocks.push({ kind: 'text', text }); };

        // A terminal-notification turn is housekeeping: it carries the exit code of
        // a command an earlier turn started. Patch the matching `command` block (or
        // record a `terminal` notice when nothing matches) — no user message exists
        // for these turns, and the parser does the whole correlation so the
        // projector needs no session-wide state.
        if (isTerminalNotification(userText)) {
            const notification = parseTerminalNotification(userText);
            if (notification) {
                const pending = pendingCommands.get(notification.terminalId);
                if (pending) {
                    pending.exitCode = notification.exitCode;
                    pending.completedAt = pending.completedAt ?? timestampIso;
                    if (notification.exitCode !== undefined && notification.exitCode !== 0) {
                        pending.errorText = pending.errorText
                            ?? `command failed with exit code ${notification.exitCode}`;
                    }
                } else {
                    blocks.push(terminalNotificationToBlock(notification));
                }
            }
        }

        for (let ri = 0; ri < responseItems.length; ri++) {
            const item = responseItems[ri];
            if (typeof item.value === 'string' && !item.kind) {
                pushText(item.value as string);
                continue;
            }
            if (item.kind === 'textEditGroup') {
                // Extract code content from edits (shared with the turn predicate).
                const editGroup = textEditGroupContent(item as Record<string, unknown>);
                if (editGroup) {
                    const { lang, content } = editGroup;
                    // Pop the preceding empty fence placeholder (if present).
                    const lastBlock = blocks[blocks.length - 1];
                    if (lastBlock && lastBlock.kind === 'text' && /^\s*```\s*$/.test(lastBlock.text)) {
                        blocks.pop();
                    }
                    pushText(`\`\`\`${lang}\n${content}\n\`\`\``);
                    // Skip the following closing fence placeholder.
                    if (ri + 1 < responseItems.length) {
                        const next = responseItems[ri + 1];
                        if (!next.kind && typeof next.value === 'string' && /^\s*```\s*$/.test(next.value as string)) {
                            ri++;
                        }
                    }
                }
                // Both: the fenced code stays in the prose (content parity) *and*
                // a `fileEdit` block carries the raw edits so the Diff Explorer can
                // render the change — the block is the single record of the edit.
                const fileEdit = fileEditBlockFromEditGroup(
                    item as Record<string, unknown>,
                    editGroupOperation((item as Record<string, unknown>)['value'])
                );
                if (fileEdit) { blocks.push(fileEdit); }
                continue;
            }
            if (item.kind === 'inlineReference') {
                // File or symbol reference inserted inline by Copilot.
                // Replace with the display name so surrounding punctuation remains meaningful.
                const refItem = item as Record<string, unknown>;
                // Type B (file): top-level `name` field, e.g. "src/mcp/chatParticipant.ts"
                let displayName = refItem.name as string | undefined;
                if (!displayName) {
                    // Type A (symbol): `inlineReference.name`, e.g. "chatContext.history"
                    const inner = refItem.inlineReference as Record<string, unknown> | undefined;
                    displayName = inner?.name as string | undefined;
                    if (!displayName) {
                        // Fallback: basename of the URI path (fsPath is a runtime getter, not in JSON)
                        const loc = (inner?.location as Record<string, unknown> | undefined) ?? inner;
                        const uriObj = (loc?.uri as Record<string, unknown> | undefined) ?? loc;
                        const fsPath = (uriObj?.fsPath as string | undefined) ?? (uriObj?.path as string | undefined);
                        if (fsPath) {
                            displayName = fsPath.split(/[\\/]/).pop();
                        }
                    }
                }
                if (displayName) {
                    pushText(`\`${displayName}\``);
                }
                continue;
            }
            if (item.kind === 'thinking') {
                const block = thinkingPartToBlock(item);
                if (block) { blocks.push(block); }
                continue;
            }
            if (item.kind === 'toolInvocationSerialized') {
                // One invocation → exactly one block kind: a `command` for shell
                // tools, a `fileEdit` for file mutations/patches, a `tool` block
                // otherwise. The Commands view projects the block, so the
                // classification happens here — once.
                const invocation = parseCopilotToolInvocation(item);
                if (!invocation) {
                    // Keep the generic chip (a label with no arguments) so an
                    // unparsable invocation is still visible, exactly as before.
                    const fallback = toolPartToBlock(item, options);
                    if (fallback) { blocks.push(fallback); }
                    continue;
                }

                if (invocation.kind === 'command') {
                    const command = commandBlockFromInvocation(invocation, options);
                    if (command) {
                        blocks.push(command);
                        if (invocation.correlationId) {
                            pendingCommands.set(invocation.correlationId, command);
                        }
                        continue;
                    }
                    // No command text could be recovered — fall back to the chip.
                    blocks.push(toolBlockFromInvocation(invocation, options));
                    continue;
                }

                if (invocation.kind === 'fileOp' || invocation.kind === 'diff') {
                    const fileEdit = fileEditBlockFromInvocation(invocation);
                    if (fileEdit) {
                        blocks.push(fileEdit);
                        continue;
                    }
                }

                blocks.push(toolBlockFromInvocation(invocation, options));
                continue;
            }
            if (item.kind === 'confirmation') {
                const block = confirmationPartToBlock(item);
                if (block) { blocks.push(block); }
                continue;
            }
            if (item.kind === 'progressTaskSerialized') {
                const block = progressPartToBlock(item);
                if (block) { blocks.push(block); }
                continue;
            }
            if (item.kind === 'mcpServersStarting') {
                const block = mcpPartToBlock(item);
                if (block) { blocks.push(block); }
                continue;
            }
            // Remaining kinds (`textEditGroup` handled above, plus `codeblockUri`,
            // `undoStop`, …) are structural markers with no user-visible payload.
        }

        // Request-level payload no response part carries: the real upstream
        // failure ("Timed out reading request body", 408) and the agent-loop limit.
        for (const notice of requestResultToNotices(turn.result)) {
            blocks.push(notice);
        }

        // Context the prompt carried (attached files / instruction files / symbols).
        const referencesNotice = requestReferencesToBlock(turn);
        if (referencesNotice) {
            blocks.unshift(referencesNotice);
        }

        const aiText = blocks
            .filter((block) => block.kind === 'text')
            .map((block) => (block as { text: string }).text)
            .join('\n')
            .trim();

        // If AI produced no text but was using tools, the user likely sent this prompt while
        // the AI was still processing a prior request.  Flag the preceding user message so
        // the renderer can show a more accurate notice than the generic "cancelled" label.
        if (!aiText && responseItems.some(r => (r as Record<string, unknown>).kind === 'toolInvocationSerialized')) {
            const lastMsg = messages[messages.length - 1];
            if (lastMsg?.role === 'user') {
                lastMsg.interrupted = true;
            }
        }

        // Emit the assistant turn whenever there is anything to show — prose *or*
        // chips. The rule lives in `turnProducesMessage` so the Commands view
        // numbers messages identically (it stamps `LogEvent.messageIndex`).
        if (turnProducesMessage(responseItems, turn.result, turn.contentReferences, options)) {
            const asstMsgIndex = messages.length;
            messages.push({
                id: `${requestId ?? sessionId}-response`,
                role: 'assistant' as MessageRole,
                content: aiText,
                // One message's block JSON is bounded too (§6.3) — per-payload caps
                // alone do not stop a turn with dozens of tool calls.
                blocks: capMessageBlocks(blocks, options),
                codeBlocks: extractCodeBlocks(aiText, sessionId, asstMsgIndex),
                timestamp: timestampIso,
            });
        }
    }

    // Title: prefer explicit customTitle, then first user message, then fallback
    const firstUserMsg = messages.find(m => m.role === 'user');
    let title: string;
    if (customTitle) {
        title = customTitle;
    } else if (firstUserMsg) {
        const fl = firstUserMsg.content.split('\n')[0];
        title = fl.length > 120 ? fl.slice(0, 120) + '…' : fl || firstUserMsg.content.slice(0, 120);
    } else {
        title = 'Untitled Session';
    }

    let fileSizeBytes: number | undefined;
    let fileBirthtime: string | undefined;
    let fileMtime: string | undefined;
    try {
        const stat = fs.statSync(filePath);
        fileSizeBytes = stat.size;
        fileBirthtime = stat.birthtime.toISOString();
        fileMtime = stat.mtime.toISOString();
    } catch {
        // ignore — optional fields
    }

    const createdAt = creationDateMs !== undefined
        ? msToIso(creationDateMs)
        : (fileBirthtime ?? new Date().toISOString());

    // Use the timestamp of the last message that actually carries one.
    // Assistant replies share their turn's timestamp with the preceding user message;
    // if a turn has no timestamp the messages get `undefined`, so we scan backwards
    // to find the most-recent timestamped message rather than only checking the tail.
    // Final fallback: file mtime (= last write = last turn appended), then createdAt.
    let updatedAt = fileMtime ?? createdAt;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].timestamp !== undefined) {
            updatedAt = messages[i].timestamp!;
            break;
        }
    }

    return {
        session: {
            id: sessionId,
            title,
            source: 'copilot',
            workspaceId,
            workspacePath,
            model,
            messages,
            filePath,
            fileSizeBytes,
            createdAt,
            updatedAt,
            // Non-fatal problems belong on the session so the Sessions view (and
            // the cache) can show them; log-only reporting hides them.
            ...(errors.length > 0 ? { parseErrors: errors } : {}),
        },
        errors,
    };
}
