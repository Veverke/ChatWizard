/**
 * src/agents/agentFilterEngine.ts
 *
 * View scope + the five filter dimensions (§10.5 E.1, R10–R14).
 *
 * Mode is a **scope**, not a filter substitute: `live` is not "alive only", it
 * also contains a `failed` execution until it is acknowledged (Addition §1), and
 * every dimension applies identically in all three modes.
 *
 * Pure: no clock, no queries. Filters are applied in memory to the snapshot, so
 * switching a mode or a chip never re-reads the index, the log store or history
 * (§3.6).
 */

import { friendlySourceName } from '../ui/sourceUi';
import {
    AgentExecution,
    AgentFacet,
    AgentFacets,
    AgentFilter,
    AgentStatus,
    AgentViewMode,
} from './types';

/** Statuses that need the user's attention (R14's "only problematic"). */
export const PROBLEMATIC_STATUSES: readonly AgentStatus[] = ['waiting-input', 'stuck'];

/** An execution whose end is known (E.2). */
export function isTerminal(execution: AgentExecution): boolean {
    return execution.endedAt !== undefined;
}

/** True when the execution appears in the given view mode's scope (E.1). */
export function inModeScope(execution: AgentExecution, mode: AgentViewMode): boolean {
    switch (mode) {
        case 'live':
            // A conversation does no work, so it is never "work in flight".
            if (execution.conversation === true) { return false; }
            // A failed execution is not "alive" but requires attention until
            // acknowledged — exactly the Addition's wording (§10.5 E.1).
            if (execution.status === 'failed') { return execution.acknowledged !== true; }
            return !isTerminal(execution) && execution.status !== 'completed';
        case 'completed':
            return isTerminal(execution);
        case 'all':
        default:
            return true;
    }
}

/**
 * Does one execution count as "problematic" in a scope (R14, Phase 7)?
 *
 * The same button must answer the question each mode asks, so the mapping is
 * per mode and stated in the UI tooltip:
 *  - **Live** — an attention state: `waiting-input`, `stuck`, unacknowledged `failed`;
 *  - **Completed** — a bad result: `failed` or `partial` outcome;
 *  - **All** — the union of both.
 *
 * A conversation is never problematic: it is not an agent run, so there is
 * nothing to handle.
 */
export function isProblematic(execution: AgentExecution, mode: AgentViewMode): boolean {
    if (execution.conversation === true) { return false; }
    const liveProblem = PROBLEMATIC_STATUSES.includes(execution.status)
        || (execution.status === 'failed' && execution.acknowledged !== true);
    const outcomeProblem = execution.outcome.kind === 'failed' || execution.outcome.kind === 'partial';
    switch (mode) {
        case 'live':
            return liveProblem;
        case 'completed':
            return outcomeProblem;
        case 'all':
        default:
            return liveProblem || outcomeProblem;
    }
}

/** Urgency rank for the Live ordering: most urgent first. */
const LIVE_URGENCY: Readonly<Record<AgentStatus, number>> = {
    'waiting-input': 0,
    'stuck': 1,
    'failed': 2,
    'queued': 3,
    'running': 4,
    'idle': 5,
    'completed': 6,
};

function timeOf(value: string | undefined): number | undefined {
    if (!value) { return undefined; }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}

/** Descending by `endedAt`; entries without one sort after those with one. */
function byEndedDesc(a: AgentExecution, b: AgentExecution): number {
    const aEnd = timeOf(a.endedAt);
    const bEnd = timeOf(b.endedAt);
    if (aEnd !== undefined && bEnd !== undefined) { return bEnd - aEnd; }
    if (aEnd !== undefined) { return -1; }
    if (bEnd !== undefined) { return 1; }
    return (timeOf(b.startedAt) ?? 0) - (timeOf(a.startedAt) ?? 0);
}

/** Mode-specific ordering (E.1). */
function compareForMode(a: AgentExecution, b: AgentExecution, mode: AgentViewMode): number {
    if (mode === 'live') {
        const urgency = LIVE_URGENCY[a.status] - LIVE_URGENCY[b.status];
        if (urgency !== 0) { return urgency; }
        // "then longest-running"
        return (timeOf(a.startedAt) ?? 0) - (timeOf(b.startedAt) ?? 0);
    }
    return byEndedDesc(a, b);
}

/** Inclusive ISO bounds on `startedAt`. No bound means "no time filter", not "unknown excluded". */
function withinTime(execution: AgentExecution, from: string | undefined, to: string | undefined): boolean {
    const fromTime = timeOf(from);
    const toTime = timeOf(to);
    if (fromTime === undefined && toTime === undefined) { return true; }

    const started = timeOf(execution.startedAt);
    if (started === undefined) { return false; }
    if (fromTime !== undefined && started < fromTime) { return false; }
    if (toTime !== undefined && started > toTime) { return false; }
    return true;
}

/** A status chip / "only problematic" match. */
function matchesProblemFilter(execution: AgentExecution, filter: AgentFilter): boolean {
    const statuses = filter.statuses?.filter((value): value is AgentStatus => typeof value === 'string');
    if (statuses && statuses.length > 0 && !statuses.includes(execution.status)) { return false; }
    if (!filter.onlyProblematic) { return true; }
    return isProblematic(execution, filter.mode);
}


/**
 * Apply the mode scope and every filter dimension, then order the result.
 * Never throws; an unknown mode behaves like `all`.
 *
 * Conversations (§3.7) are only admitted into the result when the filter asks
 * for them — the default path never sees them, so every existing count keeps
 * meaning "agent runs".
 */
export function applyFilter(executions: readonly AgentExecution[], filter: AgentFilter): AgentExecution[] {
    const goalQuery = filter.goal?.trim().toLowerCase();
    const modelQuery = filter.model?.trim().toLowerCase();
    const includeConversations = filter.includeConversations === true;

    const matched = executions.filter((execution) => {
        if (execution.conversation === true && !includeConversations) { return false; }
        if (!inModeScope(execution, filter.mode)) { return false; }
        if (filter.sessionId && execution.parentSessionId !== filter.sessionId) { return false; }
        if (!withinTime(execution, filter.from, filter.to)) { return false; }
        if (modelQuery && execution.model?.trim().toLowerCase() !== modelQuery) { return false; }
        if (goalQuery && !execution.goal.toLowerCase().includes(goalQuery)) { return false; }
        return matchesProblemFilter(execution, filter);
    });

    return matched.sort((a, b) => compareForMode(a, b, filter.mode));
}

/** Counts per scope, computed from the unfiltered set. */
export function countByMode(executions: readonly AgentExecution[]): Record<AgentViewMode, number> {
    const counts: Record<AgentViewMode, number> = { live: 0, completed: 0, all: 0 };
    for (const execution of executions) {
        if (execution.conversation === true) { continue; }
        counts.all++;
        if (inModeScope(execution, 'live')) { counts.live++; }
        if (inModeScope(execution, 'completed')) { counts.completed++; }
    }
    return counts;
}

/** Sorted facet values: most frequent first, then alphabetically. */
function toFacets(counts: Map<string, AgentFacet>): AgentFacet[] {
    return [...counts.values()].sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label));
}

/**
 * Facets (R10, R12, R14) from the **unfiltered** set: a filter must never hide
 * the option that resets it.
 */
export function computeFacets(executions: readonly AgentExecution[]): AgentFacets {
    const sessions = new Map<string, AgentFacet>();
    const models = new Map<string, AgentFacet>();
    const statuses = new Map<string, AgentFacet>();
    const sources = new Map<string, AgentFacet>();

    const bump = (map: Map<string, AgentFacet>, value: string, label: string, source?: string): void => {
        const existing = map.get(value);
        if (existing) { existing.count++; return; }
        map.set(value, source ? { value, label, count: 1, source } : { value, label, count: 1 });
    };

    for (const execution of executions) {
        bump(sessions, execution.parentSessionId, execution.goal, execution.source);
        bump(statuses, execution.status, execution.status);
        bump(sources, execution.source, friendlySourceName(execution.source));
        if (execution.model) { bump(models, execution.model, execution.model); }
    }

    return {
        sessions: toFacets(sessions),
        models: toFacets(models),
        statuses: toFacets(statuses),
        sources: toFacets(sources),
    };
}

/**
 * Facets for **one mode's** unfiltered set (Phase 7).
 *
 * A filter that hides every model must still list every model present in the
 * mode, and switching the mode must recompute the options — otherwise the
 * picker offers values that can never match the page being shown.
 */
export function facetsForMode(
    executions: readonly AgentExecution[],
    mode: AgentViewMode,
    options: { includeConversations?: boolean } = {},
): AgentFacets {
    const scoped = executions.filter((execution) => {
        if (execution.conversation === true && options.includeConversations !== true) { return false; }
        return inModeScope(execution, mode);
    });
    return computeFacets(scoped);
}

