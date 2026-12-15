/**
 * test/fixtures/agents/agents.ts
 *
 * Shared fixtures for the Agent Observatory suites (work plan §7 "Fixtures").
 *
 * Everything is deterministic: `NOW` is a fixed clock, ids come from a counter,
 * and the sessions are built from real `MessageBlock`s so the projection
 * (`projectSessionToEvents`) and the builder see the same artifact shape the
 * parsers produce.
 */

import {
    CommandEvent,
    DiffEvent,
    ErrorEvent,
    FileOperationEvent,
    LogEvent,
    PlannerStepEvent,
    ToolCallEvent,
} from '../../../src/logs/types';
import { AgentExecutionInput, buildExecutions } from '../../../src/agents/agentExecutionBuilder';
import { AgentExecution } from '../../../src/agents/types';
import { projectSessionToEvents } from '../../../src/logs/projectSessionToEvents';
import {
    Message,
    MessageBlock,
    MessageCommandBlock,
    MessageFileEditBlock,
    MessageNoticeBlock,
    MessageThinkingBlock,
    MessageToolBlock,
    Session,
    SessionSummary,
} from '../../../src/types/index';

/** The one clock every fixture uses. */
export const NOW = '2026-12-13T12:00:00.000Z';

let sequence = 0;

/** Monotonic id, so two fixtures never collide. */
export function nextId(prefix: string): string {
    sequence++;
    return `${prefix}-${sequence}`;
}

/** ISO timestamp `minutes` away from a base time (negative = in the past). */
export function minutesFrom(base: string, minutes: number): string {
    return new Date(Date.parse(base) + minutes * 60_000).toISOString();
}

/* ── Summaries & sessions ─────────────────────────────────────────────────── */

/** A session summary with plausible defaults; every field can be overridden. */
export function makeSummary(overrides: Partial<SessionSummary> & { id?: string } = {}): SessionSummary {
    const id = overrides.id ?? nextId('agent-session');
    const createdAt = overrides.createdAt ?? minutesAgo(30);
    return {
        id,
        title: 'Fixture agent run',
        source: 'copilot',
        workspaceId: 'ws-fixture',
        workspacePath: 'C:\\ws',
        model: 'gpt-4o',
        filePath: `C:\\ws\\.fixture\\${id}.jsonl`,
        messageCount: 2,
        userMessageCount: 1,
        assistantMessageCount: 1,
        createdAt,
        updatedAt: overrides.updatedAt ?? createdAt,
        userTokens: 1_000,
        assistantTokens: 2_000,
        hasActionBlock: true,
        ...overrides,
    };
}

/** A parsed session around a summary and its messages. */
export function makeSession(summary: SessionSummary, messages: Message[]): Session {
    return {
        id: summary.id,
        title: summary.title,
        source: summary.source,
        workspaceId: summary.workspaceId,
        workspacePath: summary.workspacePath,
        model: summary.model,
        messages,
        filePath: summary.filePath,
        createdAt: summary.createdAt,
        updatedAt: summary.updatedAt,
        hasActionBlock: summary.hasActionBlock,
    };
}

/** A user turn. */
export function userMessage(content: string, timestamp: string): Message {
    return { id: nextId('msg'), role: 'user', content, codeBlocks: [], timestamp };
}

/** An assistant turn built from blocks (prose is included only when given). */
export function assistantMessage(blocks: MessageBlock[], timestamp: string, content = ''): Message {
    return { id: nextId('msg'), role: 'assistant', content, codeBlocks: [], timestamp, blocks };
}

/* ── Block factories ──────────────────────────────────────────────────────── */

export function textBlock(text: string): MessageBlock {
    return { kind: 'text', text };
}

export function thinkingBlock(text = 'Analysing the request', startedAt?: string): MessageThinkingBlock {
    return { kind: 'thinking', text, ...(startedAt ? { startedAt } : {}) };
}

export function toolBlock(overrides: Partial<MessageToolBlock> = {}): MessageToolBlock {
    return {
        kind: 'tool',
        toolId: 'manage_todo_list',
        label: 'Read the workspace',
        ...overrides,
    };
}

export function commandBlock(commandText: string, overrides: Partial<MessageCommandBlock> = {}): MessageCommandBlock {
    return { kind: 'command', commandText, ...overrides };
}

export function fileEditBlock(filePath: string, overrides: Partial<MessageFileEditBlock> = {}): MessageFileEditBlock {
    return { kind: 'fileEdit', operation: 'patch', filePath, ...overrides };
}

export function noticeBlock(
    variant: MessageNoticeBlock['variant'],
    text: string,
    overrides: Partial<MessageNoticeBlock> = {}
): MessageNoticeBlock {
    return { kind: 'notice', variant, text, ...overrides };
}


/** ISO timestamp `minutes` before `NOW`. */
export function minutesAgo(minutes: number): string {
    return minutesFrom(NOW, -minutes);
}


/* ── Event factories ──────────────────────────────────────────────────────── */

function eventBase(timestamp: string) {
    return {
        id: nextId('event'),
        timestamp,
        tool: 'copilot' as const,
        sessionId: 'fixture-session',
    };
}

export function toolCallEvent(timestamp: string, overrides: Partial<ToolCallEvent> = {}): ToolCallEvent {
    return { ...eventBase(timestamp), type: 'toolCall', toolName: 'view', ...overrides };
}

export function commandEvent(timestamp: string, overrides: Partial<CommandEvent> = {}): CommandEvent {
    return { ...eventBase(timestamp), type: 'command', commandText: 'npm test', ...overrides };
}

export function fileOperationEvent(
    timestamp: string,
    filePath: string,
    overrides: Partial<FileOperationEvent> = {}
): FileOperationEvent {
    return { ...eventBase(timestamp), type: 'fileOperation', operationType: 'patch', filePath, ...overrides };
}

export function diffEvent(timestamp: string, filePath: string, overrides: Partial<DiffEvent> = {}): DiffEvent {
    return { ...eventBase(timestamp), type: 'diff', filePath, diffText: '@@ -1 +1 @@\n-a\n+b', ...overrides };
}

export function errorEvent(
    timestamp: string,
    message = 'Command failed',
    overrides: Partial<ErrorEvent> = {}
): ErrorEvent {
    return { ...eventBase(timestamp), type: 'error', message, severity: 'error', ...overrides };
}

export function plannerStepEvent(timestamp: string, overrides: Partial<PlannerStepEvent> = {}): PlannerStepEvent {
    return {
        ...eventBase(timestamp),
        type: 'plannerStep',
        description: 'Step',
        stepType: 'plan',
        ...overrides,
    };
}

/** Project a session's blocks into events — the same path the ingest pipeline uses. */
export function eventsOf(session: Session): LogEvent[] {
    return projectSessionToEvents(session);
}

/* ── The canonical data sets (E2E and perf guards) ────────────────────────── */

/** 27 live executions, none terminal — the roadmap's Live example (R15/R16). */
export function liveSet(): AgentExecutionInput[] {
    const inputs: AgentExecutionInput[] = [];
    const push = (count: number, make: (index: number) => AgentExecutionInput): void => {
        for (let index = 0; index < count; index++) { inputs.push(make(index)); }
    };

    // 10 running with an open tool.
    push(10, (index) => ({
        summary: makeSummary({ id: `live-running-${index}`, title: `Running task ${index}` }),
        signals: { inFlightTool: true, lastActivityAt: minutesAgo(2) },
    }));
    // 6 stuck: the open tool has been silent past the 10-minute threshold.
    push(6, (index) => ({
        summary: makeSummary({ id: `live-stuck-${index}`, title: `Stuck task ${index}` }),
        signals: { inFlightTool: true, lastActivityAt: minutesAgo(30) },
    }));
    // 5 waiting for a confirmation.
    push(5, (index) => ({
        summary: makeSummary({ id: `live-waiting-${index}`, title: `Waiting task ${index}` }),
        signals: { lastNoticeVariant: 'confirmation', lastActivityAt: minutesAgo(5) },
    }));
    // 4 spawned and not started: no activity, updatedAt === createdAt.
    push(4, (index) => ({
        summary: makeSummary({
            id: `live-queued-${index}`,
            title: `Queued task ${index}`,
            createdAt: minutesAgo(5),
            updatedAt: minutesAgo(5),
        }),
    }));
    // 2 with unusable timestamps — idle, low confidence, still live (§10.5 E.1).
    push(2, (index) => ({
        summary: makeSummary({
            id: `live-unknown-${index}`,
            title: `Unknown task ${index}`,
            createdAt: 'not-a-date',
            updatedAt: 'not-a-date',
        }),
    }));
    return inputs;
}

/** 12 terminal executions: 6 clean conclusions, 4 failures, 2 quiet endings. */
export function completedSet(): AgentExecutionInput[] {
    const inputs: AgentExecutionInput[] = [];

    for (let index = 0; index < 6; index++) {
        // A clean final message with no provider verdict: finished, but its
        // outcome is `partial`/`unknown`, never `succeeded` (completion ≠ success).
        inputs.push({
            summary: makeSummary({
                id: `done-concluded-${index}`,
                title: `Finished task ${index}`,
                createdAt: minutesAgo(300),
                updatedAt: minutesAgo(200),
            }),
            signals: { concluded: true, lastActivityAt: minutesAgo(200) },
        });
    }
    for (let index = 0; index < 4; index++) {
        // A failure the user has already seen: still in Completed and All, no
        // longer in Live (§10.5 E.1).
        inputs.push({
            summary: makeSummary({
                id: `done-failed-${index}`,
                title: `Failed task ${index}`,
                createdAt: minutesAgo(240),
                updatedAt: minutesAgo(180),
            }),
            signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(180) },
            acknowledged: true,
        });
    }
    for (let index = 0; index < 2; index++) {
        inputs.push({
            summary: makeSummary({
                id: `done-quiet-${index}`,
                title: `Abandoned task ${index}`,
                createdAt: minutesAgo(400),
                updatedAt: minutesAgo(300),
            }),
            signals: { concluded: false, lastActivityAt: minutesAgo(300) },
        });
    }
    return inputs;
}

/** 200 executions / 5 000 events — the §3.6 snapshot budget fixture. */
export function perfSet(): AgentExecutionInput[] {
    const inputs: AgentExecutionInput[] = [];
    for (let index = 0; index < 200; index++) {
        const startedAt = minutesAgo(120 + index);
        const summary = makeSummary({
            id: `perf-${index}`,
            title: `Perf task ${index}`,
            createdAt: startedAt,
            updatedAt: minutesAgo(60 + index),
        });
        const events: LogEvent[] = [];
        for (let step = 0; step < 25; step++) {
            const at = minutesFrom(startedAt, step * 2);
            if (step % 5 === 4) {
                events.push(commandEvent(at));
            } else if (step % 3 === 0) {
                events.push(fileOperationEvent(at, `C:\\ws\\src\\file-${index}-${step}.ts`));
            } else {
                events.push(toolCallEvent(at, { success: true }));
            }
        }
        inputs.push({ summary, events, signals: { concluded: true, lastActivityAt: minutesAgo(60 + index) } });
    }
    return inputs;
}

/* ── Executions (renderer + section fixtures, Phase 5) ────────────────────── */

/**
 * A complete `AgentExecution` with plausible defaults.
 *
 * `makeExecution` exists so the card renderer and the section controller are
 * tested against the *shape the engine produces*, not a hand-written object
 * that drifts from it.
 */
export function makeExecution(overrides: Partial<AgentExecution> = {}): AgentExecution {
    const id = overrides.executionId ?? nextId('exec');
    return {
        executionId: id,
        agentId: 'source:copilot',
        attempt: 1,
        agentKind: 'primary',
        evidenceGrade: 'observed',
        admissionBasis: 'provider-context',
        parentSessionId: overrides.parentSessionId ?? `session-${id}`,
        source: 'copilot',
        goal: `Goal for ${id}`,
        model: 'gpt-4o',
        startedAt: minutesAgo(12),
        lastActivityAt: minutesAgo(2),
        status: 'running',
        statusBasis: 'in-flight-tool',
        statusConfidence: 'high',
        progress: { percent: 40, basis: 'phase-heuristic', confidence: 'low' },
        tokens: { input: 1_200, output: 800, total: 2_000, level: 'green', estimated: true },
        outcome: { kind: 'unknown', basis: 'none', confidence: 'low' },
        activity: [1, 0, 2, 1, 0, 3, 1, 0, 2, 1, 0, 1],
        isDemo: false,
        ...overrides,
    };
}

/** `n` unnamed executions — the volume fixture for the render cap. */
export function executionBatch(count: number, prefix = 'batch'): AgentExecution[] {
    return Array.from({ length: count }, (_value, index) => makeExecution({
        executionId: `${prefix}-${index + 1}`,
        parentSessionId: `${prefix}-session-${index + 1}`,
        goal: `${prefix} task ${index + 1}`,
    }));
}

/* ── The summary-strip fixtures (Phase 6, the roadmap's own examples) ─────── */

/** Push `count` inputs built by `make` into `inputs`. */
function pushInputs(
    inputs: AgentExecutionInput[],
    count: number,
    make: (index: number) => AgentExecutionInput,
): void {
    for (let index = 0; index < count; index++) { inputs.push(make(index)); }
}

/**
 * The roadmap's Live header example: **27 executions — 18 running, 4 waiting,
 * 2 stuck, 1 failed, 2 completed**.
 *
 * The two completed rows are part of the 27 because the roadmap's mock counts
 * them (`Active Agents: 27 … Complete 2`); they are terminal, so the Live grid
 * shows 25 cards while the strip accounts for all 27.
 */
export function roadmapLiveSet(): AgentExecution[] {
    const inputs: AgentExecutionInput[] = [];
    pushInputs(inputs, 18, (index) => ({
        summary: makeSummary({ id: `roadmap-running-${index}`, title: `Running task ${index}` }),
        signals: { inFlightTool: true, lastActivityAt: minutesAgo(2) },
    }));
    pushInputs(inputs, 4, (index) => ({
        summary: makeSummary({ id: `roadmap-waiting-${index}`, title: `Waiting task ${index}` }),
        signals: { lastNoticeVariant: 'confirmation', lastActivityAt: minutesAgo(5) },
    }));
    pushInputs(inputs, 2, (index) => ({
        summary: makeSummary({ id: `roadmap-stuck-${index}`, title: `Stuck task ${index}` }),
        signals: { inFlightTool: true, lastActivityAt: minutesAgo(30) },
    }));
    pushInputs(inputs, 1, (index) => ({
        summary: makeSummary({ id: `roadmap-failed-${index}`, title: `Broken task ${index}` }),
        signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(30) },
    }));
    pushInputs(inputs, 2, (index) => ({
        summary: makeSummary({
            id: `roadmap-done-${index}`,
            title: `Finished task ${index}`,
            createdAt: minutesAgo(80),
            updatedAt: minutesAgo(20),
        }),
        signals: { concluded: true, lastActivityAt: minutesAgo(20) },
    }));
    return buildExecutions(inputs, { now: NOW });
}

/**
 * The Addition's Completed header example: **12 completed — 9 succeeded,
 * 2 failed, 1 partial**, so the rate reads `9 of 12 with known outcome`.
 */
export function roadmapCompletedSet(): AgentExecution[] {
    const inputs: AgentExecutionInput[] = [];
    pushInputs(inputs, 9, (index) => ({
        summary: makeSummary({
            id: `roadmap-ok-${index}`,
            title: `Succeeded task ${index}`,
            createdAt: minutesAgo(180),
            updatedAt: minutesAgo(60),
        }),
        signals: { concluded: true, terminalRecord: 'success', lastActivityAt: minutesAgo(60) },
    }));
    pushInputs(inputs, 2, (index) => ({
        summary: makeSummary({
            id: `roadmap-bad-${index}`,
            title: `Failed task ${index}`,
            createdAt: minutesAgo(200),
            updatedAt: minutesAgo(90),
        }),
        signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(90) },
        // A historical failure the user has already seen: Completed's card, not a
        // live one — otherwise the Live strip would keep asking for attention.
        acknowledged: true,
    }));
    pushInputs(inputs, 1, (index) => ({
        summary: makeSummary({
            id: `roadmap-half-${index}`,
            title: `Half-done task ${index}`,
            createdAt: minutesAgo(220),
            updatedAt: minutesAgo(100),
        }),
        signals: { concluded: true, lastActivityAt: minutesAgo(100) },
    }));
    return buildExecutions(inputs, { now: NOW });
}


