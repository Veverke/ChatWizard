/**
 * src/agents/agentDetailsModel.ts
 *
 * Pure builder for the **details drawer** (work plan Phase 8, `Addition II`).
 *
 * It turns one `AgentExecution` (everything the published snapshot proves) plus
 * one bounded event slice (everything the log store still holds) into the four
 * documented sections — Overview · Execution · Resources · Health — and is the
 * only place that decides what each section may claim.
 *
 * Three rules are load-bearing:
 *
 *  1. **No query, no clock, no `vscode`.** `now` is a parameter, the events are
 *     passed in, and nothing is persisted: the model is reproducible in a plain
 *     Node test.
 *  2. **The drawer must not lie** (Appendix G.6). A history-only execution keeps
 *     everything its persisted row proves and refuses the rest: the sections
 *     that need events are listed in `unavailable`, `unknown` stays visible, and
 *     the renderer states *why* a section is empty instead of filling it.
 *  3. **Bounded.** Tool invocations, errors and planner steps are capped by
 *     `details.eventLimit`; `truncatedCount` / `errorsTruncated` report the rest
 *     so the drawer can say "+N more" rather than pretending it showed all.
 *
 * Never throws: every input is treated as untrusted (a malformed event, a
 * missing timestamp, a future start) and degrades to an explicit neutral value.
 */

import { ErrorEvent, LogEvent, PlannerStepEvent } from '../logs/types';
import { friendlySourceName } from '../ui/sourceUi';
import { ACTIVITY_BUCKETS, bucketActivity } from './agentExecutionBuilder';
import { displayOutcome, formatDuration, isReconstructed, parseInstant } from './agentFormat';
import { statusEncoding } from './agentStatusEncoding';
import {
    AdmissionOutcome,
    AgentDetails,
    AgentDetailsHealth,
    AgentDetailsLimits,
    AgentDetailsOverview,
    AgentDetailsResources,
    AgentDetailsExecution,
    AgentExecution,
    AgentPlannerStep,
    AgentStatusBasis,
    AgentToolInvocation,
} from './types';

/** `chatwizard.agents.details.eventLimit` default (§5.4, §3.6). */
export const DEFAULT_AGENT_DETAILS_EVENT_LIMIT = 50;

/** The upper bound a stored setting is clamped to — a drawer is not a log viewer. */
export const MAX_AGENT_DETAILS_EVENT_LIMIT = 500;

/** The settings a caller resolves once per open. */
export interface AgentDetailsLimitsInput {
    eventLimit?: unknown;
}

const STATUS_BASIS_TEXT: Readonly<Record<AgentStatusBasis, string>> = {
    'activity-recency': 'activity recency',
    'in-flight-tool': 'an action is in flight',
    'planner-step': 'a planner step is active',
    notice: 'a notice is unanswered',
    demo: 'synthetic demo data',
};

const ADMISSION_LABELS: Readonly<Record<AdmissionOutcome['basis'], string>> = {
    'provider-context': 'provider-created execution context',
    'work-evidence': 'admitted on work evidence',
    conversation: 'a conversation, not an agent run',
    'unsupported-source': 'unsupported source',
};

/** Clamp the stored limit to something a drawer can render. */
export function detailsEventLimit(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        return DEFAULT_AGENT_DETAILS_EVENT_LIMIT;
    }
    return Math.min(MAX_AGENT_DETAILS_EVENT_LIMIT, Math.max(1, Math.floor(value)));
}

/** Normalise the limits object into the one number the model uses. */
export function detailsLimits(input: AgentDetailsLimitsInput | undefined): AgentDetailsLimits {
    return { eventLimit: detailsEventLimit(input?.eventLimit) };
}

/* ── Small, defensive readers ─────────────────────────────────────────────── */

function instantOf(value: string | undefined): number | undefined {
    return parseInstant(value);
}

function isoOf(ms: number): string {
    return new Date(ms).toISOString();
}

/** `ms` never negative: clock skew (a future start) must not produce `-3m`. */
function clampElapsed(ms: number): number {
    return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/** Safe array read: a malformed snapshot row must not throw. */
function listOf<T>(value: readonly T[] | undefined): T[] {
    return Array.isArray(value) ? [...value] : [];
}

function eventTime(event: LogEvent): number {
    const parsed = instantOf(event?.timestamp);
    return parsed === undefined ? 0 : parsed;
}

/** Newest first, stable for equal timestamps (the store's own order is kept). */
function newestFirst(events: readonly LogEvent[]): LogEvent[] {
    return [...events].sort((left, right) => eventTime(right) - eventTime(left));
}

/**
 * The one-sentence evidence note (§3.7): what this row is, and how it was
 * learned. An `inferred` delegation is named as a mention here and never
 * becomes a card.
 */
export function evidenceNoteFor(execution: AgentExecution): string {
    const source = friendlySourceName(execution.source);
    const kind = execution.agentKind === 'delegated' ? 'delegated agent session' : 'agent session';
    switch (execution.evidenceGrade) {
        case 'observed':
            return `observed — ${source} ${kind}`;
        case 'reconstructed':
            return `reconstructed — derived from the ${source} session record`;
        default:
            return `inferred — mentioned in the ${source} record; not shown as a card`;
    }
}

/* ── Overview (snapshot only: 0 queries) ──────────────────────────────────── */

function overviewFor(execution: AgentExecution, nowMs: number): AgentDetailsOverview {
    const startedAt = execution.startedAt;
    const startedMs = instantOf(startedAt);
    const endedMs = instantOf(execution.endedAt);
    const open = execution.endedAt === undefined;
    const elapsedMs = open && startedMs !== undefined ? clampElapsed(nowMs - startedMs) : undefined;
    const durationMs = startedMs !== undefined && endedMs !== undefined
        ? clampElapsed(endedMs - startedMs)
        : undefined;
    const status = statusEncoding(execution.status);
    return {
        goal: execution.goal,
        status: execution.status,
        statusBasis: execution.statusBasis,
        statusConfidence: execution.statusConfidence,
        // A `reconstructed` run is never called `running` (the card's rule, shared).
        statusLabel: isReconstructed(execution) && execution.status === 'running'
            ? 'Recently active'
            : status.label,
        parentSessionId: execution.parentSessionId,
        model: execution.model,
        actor: {
            id: execution.agentId,
            label: friendlySourceName(execution.source),
            kind: execution.agentKind,
        },
        startedAt,
        lastActivityAt: execution.lastActivityAt,
        endedAt: execution.endedAt,
        elapsedMs,
        durationMs,
        attempt: Number.isFinite(execution.attempt) ? execution.attempt : 1,
        filesTouched: listOf(execution.filesTouched).length,
        evidenceGrade: execution.evidenceGrade,
        admissionBasis: execution.admissionBasis,
        evidenceNote: evidenceNoteFor(execution),
        // Never stronger than `unknown` (Appendix G.6, §10.5).
        outcome: displayOutcome(execution),
        acknowledged: execution.acknowledged === true,
        conversation: execution.conversation === true,
    };
}

/* ── Execution (one bounded event slice) ──────────────────────────────────── */

const TARGET_KEYS: readonly string[] = [
    'file_path', 'filePath', 'path', 'target', 'command', 'pattern', 'query', 'glob', 'url',
];

/** The file/command a tool call acted on, when the arguments name one. */
function targetOf(argumentsOfTool: Record<string, unknown> | undefined): string | undefined {
    if (!argumentsOfTool || typeof argumentsOfTool !== 'object') { return undefined; }
    for (const key of TARGET_KEYS) {
        const value = argumentsOfTool[key];
        if (typeof value === 'string' && value.trim().length > 0) { return value; }
    }
    return undefined;
}

/**
 * A tool invocation as the drawer lists it. Only what the event records is
 * claimed: `in-flight` means "no result recorded", never a success.
 */
function invocationOf(event: LogEvent): AgentToolInvocation | undefined {
    if (event.type === 'toolCall') {
        const startedMs = instantOf(event.timestamp);
        const completedAt = startedMs !== undefined && typeof event.durationMs === 'number' && event.durationMs >= 0
            ? isoOf(startedMs + event.durationMs)
            : undefined;
        const status: AgentToolInvocation['status'] = event.success === false
            ? 'error'
            : event.success === true ? 'ok' : 'in-flight';
        return {
            name: event.toolName && event.toolName.trim().length > 0 ? event.toolName : 'tool',
            target: targetOf(event.arguments),
            startedAt: event.timestamp,
            completedAt,
            status,
        };
    }
    if (event.type === 'command') {
        return {
            name: event.shell ? `${event.shell} command` : 'command',
            target: event.commandText,
            startedAt: event.timestamp,
            completedAt: undefined,
            status: event.exitCode === undefined ? 'in-flight' : event.exitCode === 0 ? 'ok' : 'error',
        };
    }
    return undefined;
}

/** One line for "what is happening now" — only while the run is open. */
function operationOf(event: LogEvent): string | undefined {
    switch (event.type) {
        case 'toolCall': {
            const target = targetOf(event.arguments);
            return `${event.toolName || 'tool'}${target ? ` ${target}` : ''}`;
        }
        case 'command': return `$ ${event.commandText}`;
        case 'fileOperation': return `${event.operationType} ${event.filePath}`;
        case 'diff': return `edit ${event.filePath}`;
        case 'error': return `error: ${event.message}`;
        case 'plannerStep': return event.description;
        default: return undefined;
    }
}

/**
 * A planner step's state.
 *
 * A recorded `status` always wins. Without one, only the one unambiguous
 * `stepType` is honoured (`complete` → done); everything else stays `pending`
 * rather than guessing that a step is running (§3.3).
 */
function plannerStateOf(event: PlannerStepEvent): AgentPlannerStep['state'] {
    const status = typeof event.status === 'string' ? event.status.toLowerCase() : '';
    if (/complet|done|success|finish/.test(status)) { return 'done'; }
    if (/active|progress|running|start|execut/.test(status)) { return 'active'; }
    if (status.length > 0) { return 'pending'; }
    if (event.stepType === 'complete') { return 'done'; }
    if (event.stepType === 'execute') { return 'active'; }
    return 'pending';
}

/** Buckets → `{ at, count }` points, at the card sparkline's resolution. */
function timelineOf(
    buckets: readonly number[],
    fromMs: number,
    toMs: number,
): Array<{ at: string; count: number }> {
    const span = Math.max(1, toMs - fromMs);
    return buckets.map((count, index) => ({
        at: isoOf(fromMs + Math.floor((index / ACTIVITY_BUCKETS) * span)),
        count: Number.isFinite(count) ? Math.max(0, count) : 0,
    }));
}

/** Repeated `name + target` signatures, counted only when **consecutive**. */
export function repeatedOperationsOf(
    invocations: readonly AgentToolInvocation[],
): Array<{ signature: string; count: number }> {
    const ordered = [...invocations].sort((left, right) => {
        return (instantOf(left.startedAt) ?? 0) - (instantOf(right.startedAt) ?? 0);
    });
    const result: Array<{ signature: string; count: number }> = [];
    let previous: string | undefined;
    for (const invocation of ordered) {
        const signature = `${invocation.name}${invocation.target ? ` ${invocation.target}` : ''}`.trim();
        if (signature === previous && result.length > 0) {
            result[result.length - 1].count += 1;
            continue;
        }
        previous = signature;
        result.push({ signature, count: 1 });
    }
    return result.filter((entry) => entry.count > 1);
}

/** Distribute a total across buckets by weight, keeping the sum exact. */
export function distributeTokens(total: number, weights: readonly number[]): number[] {
    const safeTotal = Number.isFinite(total) && total > 0 ? Math.round(total) : 0;
    const safeWeights = weights.map((weight) => (Number.isFinite(weight) && weight > 0 ? weight : 0));
    const sum = safeWeights.reduce((left, right) => left + right, 0);
    if (safeTotal === 0 || sum === 0) { return safeWeights.map(() => 0); }
    const series = safeWeights.map((weight) => Math.round((safeTotal * weight) / sum));
    const drift = safeTotal - series.reduce((left, right) => left + right, 0);
    if (series.length > 0) { series[series.length - 1] += drift; }
    return series;
}

/* ── The builder ──────────────────────────────────────────────────────────── */

/**
 * `AgentExecution` + one bounded event slice + clock + limits → `AgentDetails`.
 *
 * `events === undefined` means the log store could not be read at all (the
 * provider's degraded path); an empty slice for a **terminal** execution means
 * the source record is gone. Both list `execution` and `resources` as
 * `unavailable` and fabricate nothing (Appendix G.6).
 */
export function buildAgentDetails(
    execution: AgentExecution,
    events: readonly LogEvent[] | undefined,
    now: Date,
    limits?: AgentDetailsLimitsInput | AgentDetailsLimits,
): AgentDetails {
    const nowMs = now instanceof Date ? now.getTime() : NaN;
    const safeNow = Number.isFinite(nowMs) ? nowMs : 0;
    const { eventLimit } = detailsLimits(limits);
    const slice = listOf(events);

    const overview = overviewFor(execution, safeNow);
    const startedMs = instantOf(execution.startedAt);
    const endedMs = instantOf(execution.endedAt);
    const open = execution.endedAt === undefined;
    const eventsUnavailable = events === undefined
        || execution.conversation === true
        || (slice.length === 0 && !open);

    const ordered = newestFirst(slice);

    // Tool invocations, newest first, bounded.
    const allInvocations = ordered
        .map((event) => invocationOf(event))
        .filter((invocation): invocation is AgentToolInvocation => invocation !== undefined);
    const toolInvocations = allInvocations.slice(0, eventLimit);

    // Activity timeline at the card's resolution, from the same slice.
    const fromMs = startedMs ?? (ordered.length > 0 ? eventTime(ordered[ordered.length - 1]) : safeNow);
    const toMs = endedMs ?? Math.max(safeNow, fromMs);
    const timeline = eventsUnavailable
        ? []
        : timelineOf(bucketActivity(slice, fromMs, toMs), fromMs, toMs);

    // Planner steps, oldest first (the order a plan is read in).
    const plannerSteps = eventsUnavailable ? [] : [...slice]
        .filter((event): event is PlannerStepEvent => event.type === 'plannerStep')
        .sort((left, right) => eventTime(left) - eventTime(right))
        .slice(0, eventLimit)
        .map((event) => ({ label: event.description, state: plannerStateOf(event) }));

    const newest = ordered.length > 0 ? ordered[0] : undefined;
    const currentOperation = !eventsUnavailable && open && newest ? operationOf(newest) : undefined;

    const executionSection: AgentDetailsExecution = {
        progress: execution.progress ?? { percent: null, basis: 'unknown', confidence: 'low' },
        plannerSteps: plannerSteps.length > 0 ? plannerSteps : undefined,
        timeline,
        currentOperation,
        toolInvocations: eventsUnavailable ? [] : toolInvocations,
        truncatedCount: eventsUnavailable ? 0 : Math.max(0, allInvocations.length - toolInvocations.length),
    };

    const activityBuckets = listOf(execution.activity);
    const resourcesSection: AgentDetailsResources = {
        tokens: execution.tokens ?? { input: 0, output: 0, total: 0, level: 'green', estimated: false },
        estimatedCostUsd: typeof execution.estimatedCostUsd === 'number' ? execution.estimatedCostUsd : undefined,
        tokenSeries: distributeTokens(execution.tokens?.total ?? 0, activityBuckets),
        // Providers record totals, never a per-bucket split: always `est.`.
        tokenSeriesEstimated: true,
        contextUtilization: execution.contextWindow,
    };

    const lastMs = instantOf(execution.lastActivityAt) ?? startedMs;
    const sinceLastActivityMs = lastMs !== undefined ? clampElapsed(safeNow - lastMs) : undefined;
    const errors = ordered.filter((event): event is ErrorEvent => event.type === 'error');
    const shownErrors = errors.slice(0, eventLimit);
    const basisText = STATUS_BASIS_TEXT[execution.statusBasis] ?? ADMISSION_LABELS[execution.admissionBasis];
    const healthSection: AgentDetailsHealth = {
        sinceLastActivityMs,
        stall: execution.status === 'stuck'
            ? {
                basis: execution.statusBasis,
                detail: sinceLastActivityMs !== undefined
                    ? `${formatDuration(sinceLastActivityMs)} without new activity — ${basisText}`
                    : `no activity recorded — ${basisText}`,
            }
            : undefined,
        repeatedOperations: eventsUnavailable ? [] : repeatedOperationsOf(toolInvocations),
        errors: shownErrors.map((event) => ({
            at: event.timestamp,
            message: String(event.message ?? ''),
            severity: event.severity,
        })),
        errorsTruncated: Math.max(0, errors.length - shownErrors.length),
        acknowledged: execution.acknowledged === true,
        conversation: execution.conversation === true,
    };

    return {
        executionId: execution.executionId,
        focus: 'overview',
        overview,
        execution: executionSection,
        resources: resourcesSection,
        health: healthSection,
        unavailable: eventsUnavailable ? ['execution', 'resources'] : [],
        isDemo: execution.isDemo === true,
    };
}
