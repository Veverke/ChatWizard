/**
 * src/logs/projectSessionToEvents.ts
 *
 * **The single execution pipeline.**
 *
 * ChatWizard parses each chat artifact exactly once, into a `Session`. Every
 * Commands-view row is a *projection* of that Session — not a second read, not
 * a second interpretation of the same file:
 *
 *     artifact ──► source parser ──► Session(messages[].blocks) ──► projectSessionToEvents() ──► agent_events
 *
 * The six per-tool adapters this file replaces each re-implemented "what does a
 * persisted record mean" (snapshot+patch replay, SEC-7 limits, tool-id
 * vocabularies, a private copy of the terminal-notification regex, and their
 * own message numbering). That duplication is what produced the failure modes
 * the design document records: tool calls invisible for every modern Copilot
 * session, reasoning dropped, and `messageIndex` drift between the reader and
 * the Commands view.
 *
 * Invariants
 * ----------
 * * **Pure** — no `fs`, no `vscode`, no globals: a Session in, events out.
 * * **Identity** — `${sessionId}:m${messageIndex}:i${blockIndex}:${kind}`, so a
 *   re-projection upserts the same rows and no delete-then-insert dance is
 *   needed.
 * * **Correlation** — `messageIndex` is copied from the Session message the
 *   block belongs to. There is exactly one numbering (the reader's), so the
 *   reader's per-turn chip and the Commands view cannot disagree.
 * * **Reasoning is never an event** (D1). There is no branch for `thinking`
 *   blocks, and a test asserts it stays that way.
 * * **No block, no event** (D6/D8) — sources whose parsers do not capture
 *   blocks produce nothing, exactly as before. This function must never fall
 *   back to regexing `Message.content`.
 *
 * The `text` block branch is deliberately empty: the two source-specific
 * degradations the design mentions (Windsurf's fenced shell blocks, Aider's
 * `> !cmd` transcript lines) are materialized as real `command` blocks *by
 * those parsers*, so they also appear as chips in the reader. One place
 * decides, one place renders.
 */

import * as path from 'path';
import {
    Message,
    MessageBlock,
    MessageCommandBlock,
    MessageFileEditBlock,
    MessageNoticeBlock,
    MessageToolBlock,
    Session,
} from '../types/index';
import {
    CommandEvent,
    DiffEvent,
    ErrorEvent,
    FileOperationEvent,
    FileOperationType,
    LogEvent,
    PlannerStepEvent,
    PlannerStepType,
    ToolCallEvent,
} from './types';
import { fileEditDiffText } from './diffText';

/** Cap on the debugging snippet stored in the `raw` column. */
const MAX_RAW_CHARS = 2_000;

/** Timestamp used when neither the block nor the message carries one. */
const EPOCH = new Date(0).toISOString();

/**
 * Path of the artifact the events came from.
 *
 * Cline 4.x / Roo Code 4.x store the session *directory* in `Session.filePath`;
 * every file-based UI (reveal-in-explorer, source links, re-ingest) expects the
 * transcript file, so resolve it here once.
 */
export function sessionSourcePath(session: Session): string | undefined {
    const filePath = session.filePath;
    if (!filePath) { return undefined; }
    if (session.source !== 'cline' && session.source !== 'roocode') { return filePath; }

    // The name is inspected with both separator flavours: a Windows transcript
    // (`c:\Users\me\.cline\...`) is read on any host, and on POSIX `extname` /
    // `basename` treat the whole `c:\...\1796075200555_2ly5i` string as one
    // file name — `extname` then reports `.cline\data\…`, so the session
    // *directory* was passed on as if it were the transcript file.
    const name = path.basename(filePath.replace(/[\\/]/g, '/'));
    if (path.extname(name).length > 0) { return filePath; }
    return path.join(filePath, `${name}.messages.json`);
}

/** Stable event id for one block (and one of the events that block produces). */
export function projectEventId(
    sessionId: string,
    messageIndex: number,
    blockIndex: number,
    kind: string
): string {
    return `${sessionId}:m${messageIndex}:i${blockIndex}:${kind}`;
}

/** Facets every projected event copies from the owning Session. */
interface SessionFacets {
    sessionId: string;
    tool: Session['source'];
    workspaceId: string;
    workspacePath?: string;
    sourcePath?: string;
    sessionTitle?: string;
}

function facetsOf(session: Session): SessionFacets {
    return {
        sessionId: session.id,
        tool: session.source,
        workspaceId: session.workspaceId,
        workspacePath: session.workspacePath,
        sourcePath: sessionSourcePath(session),
        sessionTitle: session.title?.trim() || undefined,
    };
}

/** First non-empty ISO timestamp among the candidates. */
function firstTimestamp(...candidates: (string | undefined)[]): string {
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.length > 0) { return candidate; }
    }
    return EPOCH;
}

/** Milliseconds between two ISO timestamps, when both are real. */
function durationBetween(startedAt: string | undefined, completedAt: string | undefined): number | undefined {
    if (!startedAt || !completedAt) { return undefined; }
    const start = Date.parse(startedAt);
    const end = Date.parse(completedAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) { return undefined; }
    return end - start;
}

/** Facets + identity shared by every event a single block produces. */
interface BlockContext {
    facets: SessionFacets;
    /** Index of the owning message inside `session.messages`. */
    messageIndex: number;
    /** Index of the block inside that message. */
    blockIndex: number;
    /** Event timestamp (`block.startedAt` → message timestamp → session end). */
    timestamp: string;
}

function idOf(ctx: BlockContext, kind: string): string {
    return projectEventId(ctx.facets.sessionId, ctx.messageIndex, ctx.blockIndex, kind);
}

function eventBase(ctx: BlockContext, kind: string) {
    return {
        id: idOf(ctx, kind),
        timestamp: ctx.timestamp,
        tool: ctx.facets.tool,
        sessionId: ctx.facets.sessionId,
        sessionTitle: ctx.facets.sessionTitle,
        workspaceId: ctx.facets.workspaceId,
        workspacePath: ctx.facets.workspacePath,
        sourcePath: ctx.facets.sourcePath,
        messageIndex: ctx.messageIndex,
    };
}

/**
 * `command` block → `CommandEvent` + `ToolCallEvent`.
 *
 * The tool call is emitted too: "what did the agent execute" and "which tool
 * ran" are different questions, and the Commands view has a section for each.
 */
function projectCommandBlock(ctx: BlockContext, block: MessageCommandBlock): LogEvent[] {
    const failed = block.exitCode !== undefined && block.exitCode !== 0;
    const output = block.output;
    const errorText = block.errorText ?? (failed ? output : undefined);

    const command: CommandEvent = {
        ...eventBase(ctx, 'command'),
        type: 'command',
        commandText: block.commandText,
        raw: rawSnippet(block.commandText),
    };
    if (block.cwd) { command.cwd = block.cwd; }
    if (block.shell) { command.shell = block.shell; }
    if (block.exitCode !== undefined) { command.exitCode = block.exitCode; }
    if (errorText) {
        command.stderrSummary = errorText;
    } else if (output) {
        command.stdoutSummary = output;
    }

    const toolCall: ToolCallEvent = {
        ...eventBase(ctx, 'command:tool'),
        type: 'toolCall',
        toolName: block.toolId ?? 'run_in_terminal',
        arguments: { command: block.commandText },
    };
    if (block.cwd) { toolCall.arguments = { ...toolCall.arguments, cwd: block.cwd }; }
    if (block.exitCode !== undefined) { toolCall.success = block.exitCode === 0; }
    const summary = errorText ?? output;
    if (summary) { toolCall.resultSummary = summary; }
    const duration = durationBetween(block.startedAt, block.completedAt);
    if (duration !== undefined) { toolCall.durationMs = duration; }

    return [command, toolCall];
}


/**
 * `fileEdit` block → `FileOperationEvent`, plus a `DiffEvent` when the block
 * carries a raw edit payload (the block *is* the record; the diff is a
 * projection of it, so the Diff Explorer needs no second parser).
 */
function projectFileEditBlock(ctx: BlockContext, block: MessageFileEditBlock): LogEvent[] {
    const operation: FileOperationEvent = {
        ...eventBase(ctx, 'file'),
        type: 'fileOperation',
        operationType: block.operation as FileOperationType,
        filePath: block.filePath,
    };
    if (block.oldPath) { operation.oldPath = block.oldPath; }
    if (block.toolId) { operation.detail = `tool: ${block.toolId}`; }

    const events: LogEvent[] = [operation];

    const diffText = fileEditDiffText(block);

    if (diffText) {
        const diff: DiffEvent = {
            ...eventBase(ctx, 'file:diff'),
            type: 'diff',
            filePath: block.filePath,
            diffText,
        };
        if (block.addedLines !== undefined) { diff.addedLines = block.addedLines; }
        if (block.removedLines !== undefined) { diff.removedLines = block.removedLines; }
        events.push(diff);
    }

    return events;
}

/** Parse a block's pretty-printed `input` back into structured arguments. */
function parseArguments(input: string | undefined): Record<string, unknown> | undefined {
    if (!input) { return undefined; }
    try {
        const parsed = JSON.parse(input) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
    } catch {
        // Not JSON (or truncated by the payload caps) — keep it as text.
    }
    return { input };
}

/** `tool` block → `ToolCallEvent` (tool calls that are neither commands nor edits). */
function projectToolBlock(ctx: BlockContext, block: MessageToolBlock): LogEvent[] {
    const call: ToolCallEvent = {
        ...eventBase(ctx, 'tool'),
        type: 'toolCall',
        toolName: block.toolId,
        raw: rawSnippet(block.input, block.result, block.error),
    };
    const args = parseArguments(block.input);
    if (args) { call.arguments = args; }
    if (block.result) { call.resultSummary = block.result; }
    else if (block.label) { call.resultSummary = block.label; }
    if (block.status === 'error') { call.success = false; }
    else if (block.status === 'ok') { call.success = true; }
    const duration = durationBetween(block.startedAt, block.completedAt);
    if (duration !== undefined) { call.durationMs = duration; }
    return [call];
}


/**
 * `notice` block → `ErrorEvent` (failures / limits) or `PlannerStepEvent`
 * (a Cline `task_progress` todo list).
 */
function projectNoticeBlock(ctx: BlockContext, block: MessageNoticeBlock): LogEvent[] {
    if (block.variant === 'error' || block.variant === 'limit') {
        const error: ErrorEvent = {
            ...eventBase(ctx, 'error'),
            type: 'error',
            message: block.title ? `${block.title}: ${block.text}` : block.text,
            severity: 'error',
            raw: rawSnippet(block.text),
        };
        return [error];
    }

    const stepType = block.stepType as PlannerStepType | undefined;
    if (block.variant === 'progress' && stepType) {
        const step: PlannerStepEvent = {
            ...eventBase(ctx, 'step'),
            type: 'plannerStep',
            description: firstLine(block.text),
            stepType,
            status: block.title,
            raw: rawSnippet(block.text),
        };
        return [step];
    }

    // Confirmations, MCP bootstrap, context references and progress chatter are
    // UI notices, not executions: the reader shows them, the Commands view does not.
    return [];
}

/** First non-empty line of a text. */
function firstLine(text: string): string {
    return text.split('\n').map((line) => line.trim()).find((line) => line.length > 0) ?? '';
}

/** Project one block into the events it stands for. */
function projectBlock(ctx: BlockContext, block: MessageBlock): LogEvent[] {
    switch (block.kind) {
        case 'command':
            return projectCommandBlock(ctx, block);
        case 'fileEdit':
            return projectFileEditBlock(ctx, block);
        case 'tool':
            return projectToolBlock(ctx, block);
        case 'notice':
            return projectNoticeBlock(ctx, block);
        case 'thinking':
            // D1 — reasoning is not a command. Never an event, whatever the source.
            return [];
        case 'text':
            // Prose is not an execution. The two source-specific degradations
            // (Windsurf fenced shell blocks, Aider `> !cmd` lines) are materialized
            // as `command` blocks by their parsers, so they also appear as chips in
            // the reader — one place decides, one place renders.
            return [];
    }
}

/**
 * Timestamp a block's events carry: the block's own start time, else the
 * owning message's timestamp, else the session's last activity.
 */
function blockTimestamp(block: MessageBlock, message: Message, session: Session): string {
    const own = block.kind === 'command' || block.kind === 'tool' ? block.startedAt : undefined;
    return firstTimestamp(own, message.timestamp, session.updatedAt, session.createdAt);
}


/**
 * Project a parsed Session into normalized `LogEvent`s.
 *
 * Pure: no filesystem access, no VS Code API, no module state. Calling it twice
 * on the same Session yields the same ids and the same events, which is what
 * makes `agent_events` upserts idempotent.
 *
 * A session whose messages carry no blocks yields `[]` — the deliberate
 * behaviour for sources whose parsers do not capture blocks yet (D8). This
 * function must never fall back to regexing `Message.content`.
 */
export function projectSessionToEvents(session: Session): LogEvent[] {
    const events: LogEvent[] = [];
    if (!session || !Array.isArray(session.messages) || session.messages.length === 0) {
        return events;
    }

    const facets = facetsOf(session);

    for (let messageIndex = 0; messageIndex < session.messages.length; messageIndex++) {
        const message = session.messages[messageIndex];
        if (!message || !Array.isArray(message.blocks) || message.blocks.length === 0) { continue; }
        // A removed turn (Feature 51) is no longer part of the conversation: the
        // reader hides it and search skips it, so the Commands view must too.
        if (message.removed) { continue; }

        for (let blockIndex = 0; blockIndex < message.blocks.length; blockIndex++) {
            const block = message.blocks[blockIndex];
            if (!block || typeof block !== 'object') { continue; }

            const ctx: BlockContext = {
                facets,
                messageIndex,
                blockIndex,
                timestamp: blockTimestamp(block, message, session),
            };
            for (const event of projectBlock(ctx, block)) {
                events.push(event);
            }
        }
    }

    return events;
}


/** Short debugging snippet for the `raw` column (never used for display). */
function rawSnippet(...candidates: (string | undefined)[]): string | undefined {
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
            return candidate.length > MAX_RAW_CHARS ? candidate.slice(0, MAX_RAW_CHARS) : candidate;
        }
    }
    return undefined;
}

