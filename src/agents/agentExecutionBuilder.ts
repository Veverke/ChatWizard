/**
 * src/agents/agentExecutionBuilder.ts
 *
 * Composes `AgentExecution` (+ its `AgentActor`) from what the ingest pipeline
 * already has — a `SessionSummary`, the session's normalised log events, and
 * (when the caller read the session) its messages (Builder, §5.2).
 *
 * Signal precedence, highest first:
 *   1. explicit `signals` supplied by the caller (the source adapter / a demo source),
 *   2. the parsed messages (the artifact truth — statuses, notices, block kinds),
 *   3. the log events (a fallback: newest event kind, newest timestamp).
 *
 * That order matters because the dashboard reads summaries + events, while the
 * ingest path has the messages; both must produce the same execution, and the
 * richer input wins where it exists. Nothing here reads a clock, the filesystem
 * or `vscode`: `now` and the thresholds are parameters (Phase 1 "Determinism").
 */

import { LogEvent } from '../logs/types';
import { Message, MessageBlock, MessageNoticeVariant, SessionSummary } from '../types/index';
import { friendlySourceName } from '../ui/sourceUi';
import { admit } from './agentAdmission';
import { capabilityFor } from './agentSourceCapabilities';
import { classifyOutcome } from './agentOutcomeClassifier';
import { chronological, estimateProgress } from './agentProgressEstimator';
import { classifyStatus, AgentStatusSignals, AgentStatusThresholds } from './agentStatusClassifier';
import { meterTokens } from './agentTokenMeter';
import { AgentActor, AgentExecution, AgentProgress, AgentTokenUsage } from './types';

/** Settings defaults consumed by Phase 3 (`chatwizard.agents.*`). */
export const DEFAULT_AGENT_THRESHOLDS: AgentStatusThresholds = {
    activityWindowMinutes: 120,
    stuckAfterMinutes: 10,
};

/** Sparkline resolution for the card's activity strip (R8). */
export const ACTIVITY_BUCKETS = 12;

/** Goal text used when the artifact carries no usable title. */
export const UNTITLED_GOAL = '(untitled session)';

/** One execution candidate fed to the builder. */
export interface AgentExecutionInput {
    summary: SessionSummary;
    /** The parent session's events, any order. */
    events?: readonly LogEvent[];
    /** The parsed messages, when the caller has them (ingest time / fixtures). */
    messages?: readonly Message[];
    /**
     * Explicit signals the source adapter derived from the artifact. They win
     * over anything the builder can infer, and they are the only place a
     * provider-recorded terminal verdict can come from (§9 item 13).
     */
    signals?: Partial<AgentStatusSignals> & { terminalRecord?: 'success' | 'failure' };
    /** Provider-native execution id, when the artifact carries one (§3.7). */
    nativeExecutionId?: string;
    /** Parent execution id for a delegated run with its own identity. */
    parentExecutionId?: string;
    agentKind?: 'primary' | 'delegated';
    /** Role name, only when the artifact names one. */
    actorName?: string;
    /** `LiveSessionTracker` saw the file written just now. */
    isLive?: boolean;
    /** Set by the acknowledgement store (Phase 2), never derived here. */
    acknowledged?: boolean;
    /**
     * Build a **conversation** row instead of refusing it: a chat the admission
     * rule rejected (§3.7), only ever produced for the "Include conversations"
     * toggle (Phase 7). Never used by the ingest path.
     */
    conversation?: boolean;
    isDemo?: boolean;
    /** Explicit ordinal; otherwise assigned inside the parent session. */
    attempt?: number;
    /** Previously published progress — the monotonic guard (§10.3). */
    previousProgress?: AgentProgress;
}

/** The builder's clock + thresholds. Both are injected so tests are reproducible. */
export interface AgentBuildContext {
    now: Date | string;
    thresholds?: AgentStatusThresholds;
}

/** Parse an ISO timestamp, tolerating garbage. */
function parseTime(value: string | undefined): number | undefined {
    if (typeof value !== 'string' || value.length === 0) { return undefined; }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}

/** Newest valid timestamp among the candidates. */
function latestTime(candidates: (string | undefined)[]): string | undefined {
    let best: number | undefined;
    for (const candidate of candidates) {
        const parsed = parseTime(candidate);
        if (parsed !== undefined && (best === undefined || parsed > best)) { best = parsed; }
    }
    return best === undefined ? undefined : new Date(best).toISOString();
}


/** Status-relevant facts read from a parsed message list. */
interface MessageScan {
    lastActivityAt?: string;
    lastBlockKind?: MessageBlock['kind'];
    lastNoticeVariant?: MessageNoticeVariant;
    lastActivityIsError: boolean;
    errorEvidence?: 'notice' | 'tool';
    inFlightTool: boolean;
    concluded: boolean;
}

/**
 * Read the status-relevant facts from a parsed message list.
 *
 * Removed turns are skipped for the same reason `projectSessionToEvents` skips
 * them: they are no longer part of the conversation, so they cannot be its last
 * activity.
 */
export function scanMessages(messages: readonly Message[] | undefined): MessageScan {
    const scan: MessageScan = {
        lastActivityIsError: false,
        inFlightTool: false,
        concluded: false,
    };
    if (!messages || messages.length === 0) { return scan; }

    const live = messages.filter((message) => !message.removed);
    if (live.length === 0) { return scan; }

    const timestamps: (string | undefined)[] = [];
    let lastBlock: MessageBlock | undefined;

    for (const message of live) {
        timestamps.push(message.timestamp);
        for (const block of message.blocks ?? []) {
            if (!block || typeof block !== 'object') { continue; }
            lastBlock = block;
            if (block.kind === 'tool' || block.kind === 'command') {
                timestamps.push(block.startedAt, block.completedAt);
            }
            // An unfinished call anywhere means work is in flight.
            if (block.kind === 'tool' && block.status === 'running') { scan.inFlightTool = true; }
        }
    }

    const lastMessage = live[live.length - 1];
    scan.lastActivityAt = latestTime(timestamps) ?? lastMessage.timestamp;
    scan.lastBlockKind = lastBlock?.kind;
    if (lastBlock?.kind === 'notice') { scan.lastNoticeVariant = lastBlock.variant; }

    if (lastBlock?.kind === 'notice' && lastBlock.variant === 'error') {
        scan.lastActivityIsError = true;
        scan.errorEvidence = 'notice';
    } else if (lastBlock?.kind === 'tool' && lastBlock.status === 'error') {
        scan.lastActivityIsError = true;
        scan.errorEvidence = 'tool';
    }

    // "The turn concluded" = the conversation ends on an assistant message,
    // nothing in that turn is still open, and the newest record is not a failure.
    scan.concluded = lastMessage.role === 'assistant' && !scan.inFlightTool && !scan.lastActivityIsError;
    return scan;
}

/** Fallback signals when only the event projection is available. */
export function scanEvents(events: readonly LogEvent[]): Partial<MessageScan> {
    if (events.length === 0) { return {}; }
    const newest = events[events.length - 1];
    const scan: Partial<MessageScan> = { lastActivityAt: newest.timestamp };
    if (newest.type === 'error') {
        scan.lastActivityIsError = true;
        scan.errorEvidence = 'notice';
    }
    // A projected tool call whose outcome is unknown and which is the last
    // record is the only in-flight shape the event stream can express.
    if (newest.type === 'toolCall' && newest.success === undefined) {
        scan.inFlightTool = true;
    }
    return scan;
}

/** True when a command or diff followed the last mutation (§10.5 E.3). */
export function verificationAfterLastMutation(events: readonly LogEvent[]): boolean {
    let lastMutation = -1;
    let verified = false;
    for (let index = 0; index < events.length; index++) {
        const event = events[index];
        if (event.type === 'fileOperation' || event.type === 'diff') {
            lastMutation = index;
            verified = false;
        } else if (event.type === 'command' && lastMutation >= 0) {
            verified = true;
        }
    }
    return verified;
}

/** Normalise a path to repo-relative POSIX form, when the workspace root is known. */
export function repoRelativePath(filePath: string, workspacePath: string | undefined): string {
    const normalised = filePath.replace(/\\/g, '/');
    if (!workspacePath) { return normalised; }
    const root = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!root) { return normalised; }
    const prefix = `${root}/`;
    if (normalised.toLowerCase().startsWith(prefix.toLowerCase())) {
        return normalised.slice(prefix.length);
    }
    return normalised;
}

/** De-duplicated, repo-relative files the execution touched. */
export function filesTouchedBy(events: readonly LogEvent[], workspacePath: string | undefined): string[] | undefined {
    const seen = new Set<string>();
    const files: string[] = [];
    for (const event of events) {
        if (event.type !== 'fileOperation' && event.type !== 'diff') { continue; }
        if (!event.filePath) { continue; }
        const relative = repoRelativePath(event.filePath, workspacePath);
        if (!relative || seen.has(relative)) { continue; }
        seen.add(relative);
        files.push(relative);
    }
    return files.length > 0 ? files : undefined;
}

/**
 * Files named by `MessageFileEditBlock`s.
 *
 * The ingest path has the messages and may not have projected events yet (and
 * the history row must carry `filesTouched` either way), so the builder reads
 * both sources: the blocks when the caller read the session, the events when it
 * did not.
 */
export function filesTouchedInMessages(
    messages: readonly Message[] | undefined,
    workspacePath: string | undefined
): string[] {
    const seen = new Set<string>();
    const files: string[] = [];
    for (const message of messages ?? []) {
        if (message.removed) { continue; }
        for (const block of message.blocks ?? []) {
            if (!block || block.kind !== 'fileEdit' || !block.filePath) { continue; }
            const relative = repoRelativePath(block.filePath, workspacePath);
            if (!relative || seen.has(relative)) { continue; }
            seen.add(relative);
            files.push(relative);
        }
    }
    return files;
}

/** Merge the three signal sources, highest precedence first. */
function resolveSignals(input: AgentExecutionInput, events: readonly LogEvent[]): AgentStatusSignals {
    const explicit = input.signals ?? {};
    const hasMessages = (input.messages?.length ?? 0) > 0;
    const fromMessages = scanMessages(input.messages);
    const fromEvents = scanEvents(events);
    // A summary's `updatedAt` only proves activity when it moved past creation;
    // otherwise the session was spawned and nothing has been recorded yet, which
    // is exactly the `queued` case (§10.2 row 9).
    const summaryActivity = (parseTime(input.summary.updatedAt) ?? 0) > (parseTime(input.summary.createdAt) ?? 0)
        ? input.summary.updatedAt
        : undefined;

    return {
        startedAt: input.summary.createdAt,
        lastActivityAt:
            explicit.lastActivityAt
            ?? (hasMessages ? fromMessages.lastActivityAt : fromEvents.lastActivityAt)
            ?? summaryActivity,
        lastActivityKind:
            explicit.lastActivityKind
            ?? (hasMessages
                ? fromMessages.lastBlockKind
                : events.length > 0 ? events[events.length - 1].type : 'none'),
        inFlightTool:
            explicit.inFlightTool
            ?? (hasMessages ? fromMessages.inFlightTool : fromEvents.inFlightTool)
            ?? false,
        lastNoticeVariant:
            explicit.lastNoticeVariant
            ?? (hasMessages ? fromMessages.lastNoticeVariant : undefined),
        lastActivityIsError:
            explicit.lastActivityIsError
            ?? (hasMessages ? fromMessages.lastActivityIsError : fromEvents.lastActivityIsError)
            ?? false,
        errorEvidence:
            explicit.errorEvidence
            ?? (hasMessages ? fromMessages.errorEvidence : fromEvents.errorEvidence),
        concluded:
            explicit.concluded
            ?? (hasMessages ? fromMessages.concluded : false),
        interrupted: input.summary.interrupted,
        isLive: input.isLive,
        evidenceGrade: capabilityFor(input.summary.source).grade,
        isDemo: input.isDemo,
        demoStatus: explicit.demoStatus,
    };
}
/** The actor an execution belongs to — stable across goals (Phase 1 notes). */
export function actorFor(
    summary: SessionSummary,
    actorName?: string,
    agentKind: 'primary' | 'delegated' = 'primary'
): AgentActor {
    return {
        id: actorName ? `source:${summary.source}#role:${actorName}` : `source:${summary.source}`,
        label: friendlySourceName(summary.source),
        source: summary.source,
        model: summary.model,
        kind: agentKind,
        ...(actorName ? { name: actorName } : {}),
    };
}

/** `now` as epoch ms, tolerating a Date or an ISO string. */
function nowToMs(now: Date | string): number {
    const parsed = now instanceof Date ? now.getTime() : Date.parse(now);
    return Number.isFinite(parsed) ? parsed : 0;
}

/** Build one execution, or `undefined` when the context is not an agent run (§3.7). */
function buildOne(input: AgentExecutionInput, context: AgentBuildContext, attempt: number): AgentExecution | undefined {
    const summary = input.summary;
    const capability = capabilityFor(summary.source);
    const admission = admit({ hasActionBlock: summary.hasActionBlock }, capability);
    const conversation = input.conversation === true;
    if (!admission.admitted && !conversation) { return undefined; }

    const events = chronological(input.events ?? []);
    const signals = resolveSignals(input, events);
    const grade = admission.grade ?? capability.grade;
    const thresholds = context.thresholds ?? DEFAULT_AGENT_THRESHOLDS;

    const classified = classifyStatus({ ...signals, evidenceGrade: grade }, context.now, thresholds);
    // A provider-recorded verdict (Cline 4.x `status`/`exit_code`) is the strongest
    // terminal evidence there is (§10.5 E.2). The classifier's tables express it
    // as the closest honest status: `completed` on success, `failed` on failure,
    // acknowledged via the `notice` basis because the record *is* a notice.
    const terminalRecord = input.signals?.terminalRecord;
    const status = terminalRecord && !classified.terminal && !signals.inFlightTool
        ? {
            status: terminalRecord === 'failure' ? 'failed' as const : 'completed' as const,
            basis: 'notice' as const,
            confidence: 'high' as const,
            lastActivityAt: classified.lastActivityAt,
            terminal: true,
        }
        : classified;

    // A success record is itself a terminal signal, so the progress estimator may
    // report 100 (§10.3 "never report 100 unless a terminal signal exists").
    const concluded = signals.concluded === true || terminalRecord === 'success';
    const progress = estimateProgress({ events, concluded, previous: input.previousProgress });
    const open = !status.terminal;

    const outcome = classifyOutcome({
        evidenceGrade: grade,
        open,
        terminalRecord,
        // `failed` is the classifier's verdict that the newest record is an error.
        toolError: status.status === 'failed',
        concluded,
        plannerAllComplete: progress.basis === 'native-planner' && progress.percent === 100,
        verificationAfterLastMutation: verificationAfterLastMutation(events),
        endedByInactivity: status.status === 'idle' && status.terminal,
    });

    const tokens = meterTokens({
        inputTokens: summary.userTokens,
        outputTokens: summary.assistantTokens,
        model: summary.model,
        // Summary tokens are text-derived estimates (`toSummary()`), never recorded usage.
        estimated: true,
    });
    // Keep the cost off the token meter's payload: `AgentTokenUsage` is the
    // card's contract, `estimatedCostUsd` is the execution's (§5.3).
    const tokenUsage: AgentTokenUsage = {
        input: tokens.input,
        output: tokens.output,
        total: tokens.total,
        level: tokens.level,
        estimated: tokens.estimated,
    };

    const startedAt = summary.createdAt || summary.updatedAt;
    const lastActivityAt = signals.lastActivityAt ?? (status.terminal ? summary.updatedAt : undefined);
    const startedMs = parseTime(startedAt) ?? 0;
    const endedAt = status.terminal
        ? new Date(Math.max(parseTime(lastActivityAt) ?? startedMs, startedMs)).toISOString()
        : undefined;
    const toMs = endedAt ? parseTime(endedAt) ?? nowToMs(context.now) : nowToMs(context.now);

    const execution: AgentExecution = {
        executionId: input.nativeExecutionId
            ? `${summary.source}:${summary.id}:${input.nativeExecutionId}`
            : summary.id,
        agentId: actorFor(summary, input.actorName, input.agentKind).id,
        attempt,
        agentKind: input.agentKind ?? 'primary',
        evidenceGrade: grade,
        admissionBasis: admission.basis,
        parentSessionId: summary.id,
        source: summary.source,
        goal: summary.title?.trim() || UNTITLED_GOAL,
        startedAt,
        status: status.status,
        statusBasis: status.basis,
        statusConfidence: status.confidence,
        progress,
        tokens: tokenUsage,
        outcome,
        isDemo: input.isDemo === true,
        activity: bucketActivity(events, startedMs, toMs),
    };

    if (summary.model) { execution.model = summary.model; }
    if (input.nativeExecutionId) { execution.nativeExecutionId = input.nativeExecutionId; }
    if (input.parentExecutionId) { execution.parentExecutionId = input.parentExecutionId; }
    if (lastActivityAt) { execution.lastActivityAt = lastActivityAt; }
    if (endedAt) { execution.endedAt = endedAt; }
    if (tokens.estimatedCostUsd !== undefined) { execution.estimatedCostUsd = tokens.estimatedCostUsd; }
    const files = [
        ...new Set([
            ...(filesTouchedBy(events, summary.workspacePath) ?? []),
            ...filesTouchedInMessages(input.messages, summary.workspacePath),
        ]),
    ];
    if (files.length > 0) { execution.filesTouched = files; }
    if (input.acknowledged === true) { execution.acknowledged = true; }
    // A conversation is labelled as such everywhere and is never acknowledged.
    if (conversation) { execution.conversation = true; }

    return execution;
}

/**
 * Build every admitted execution.
 *
 * `attempt` numbers the executions of one parent session (never a guess at
 * retries, §3.7): the first run is 1, a resumed agent-host run is 2, and so on.
 */
export function buildExecutions(
    inputs: readonly AgentExecutionInput[],
    context: AgentBuildContext
): AgentExecution[] {
    const groups = new Map<string, AgentExecutionInput[]>();
    for (const input of inputs) {
        const key = input.summary.id;
        const group = groups.get(key);
        if (group) { group.push(input); } else { groups.set(key, [input]); }
    }

    const attempts = new Map<AgentExecutionInput, number>();
    for (const group of groups.values()) {
        const ordered = group
            .map((input, index) => ({
                input,
                index,
                at: parseTime(input.summary.createdAt) ?? Number.MAX_SAFE_INTEGER,
            }))
            .sort((a, b) => (a.at - b.at) || (a.index - b.index));
        ordered.forEach((entry, position) => attempts.set(entry.input, position + 1));
    }

    const executions: AgentExecution[] = [];
    for (const input of inputs) {
        const execution = buildOne(input, context, input.attempt ?? attempts.get(input) ?? 1);
        if (execution) { executions.push(execution); }
    }
    return executions;
}

/** Bucketed event counts between start and end (R8 sparkline). */
export function bucketActivity(events: readonly LogEvent[], fromMs: number, toMs: number): number[] {
    const buckets = new Array<number>(ACTIVITY_BUCKETS).fill(0);
    if (events.length === 0) { return buckets; }
    const span = Math.max(toMs - fromMs, 1);
    for (const event of events) {
        const parsed = parseTime(event.timestamp);
        if (parsed === undefined) { continue; }
        const offset = Math.floor(((parsed - fromMs) / span) * ACTIVITY_BUCKETS);
        buckets[Math.max(0, Math.min(ACTIVITY_BUCKETS - 1, offset))]++;
    }
    return buckets;
}
