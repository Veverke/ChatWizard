/**
 * src/agents/agentSummaryModel.ts
 *
 * Per-mode header aggregates for the summary strip (Phase 6 renders them).
 *
 * The strip answers two different questions, so the aggregate carries two
 * different blocks and lets the mode decide which one is meaningful:
 *
 *  - **Live — "how bad is it?"** `problemCount` is the number the "Only
 *    problematic" chip (R14) shows — `waiting-input` + `stuck` + a `failed` that
 *    is not acknowledged — and `overallProgress` is the mean of the executions
 *    whose progress is actually known.
 *  - **Completed — "how did it go?"** `outcomeCounts` plus a `successRate` in
 *    which **`unknown` outcomes are excluded from the numerator and the
 *    denominator**: counting them as failures would make the product look worse
 *    than reality, counting them as successes would be a lie (Phase 6's
 *    "success-rate maths is a trap" note).
 *
 * Pure; an empty set yields zeros and `overallProgress.percent === null` /
 * `successRate.percent === null` (never `NaN`, never `0 %`).
 */

import { AgentAggregate, AgentExecution, AgentOutcomeKind, AgentStatus, AgentViewMode } from './types';

/** Statuses counted as "needs attention" (R14). */
const PROBLEM_STATUSES: readonly AgentStatus[] = ['waiting-input', 'stuck'];

/** Outcomes that count as a *known* outcome for the success rate (never `unknown`). */
const KNOWN_OUTCOMES: readonly AgentOutcomeKind[] = ['succeeded', 'partial', 'failed'];

/** Parse an ISO timestamp, tolerating garbage. */
function parseTime(value: string | undefined): number | undefined {
    if (typeof value !== 'string' || value.length === 0) { return undefined; }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}

/** Per-mode aggregate over the executions the mode/scope currently shows. */
export function summarise(executions: readonly AgentExecution[], mode: AgentViewMode): AgentAggregate {
    const statusCounts: Partial<Record<AgentStatus, number>> = {};
    let problemCount = 0;
    let acknowledgedCount = 0;
    let tokenTotal = 0;
    let costTotal = 0;
    let pricedCount = 0;
    let estimatedTokenCount = 0;
    let progressTotal = 0;
    let progressKnown = 0;
    let progressHeuristic = 0;
    let reconstructedCount = 0;
    let demoCount = 0;
    let totalDurationMs = 0;
    let agentRunCount = 0;

    for (const execution of executions) {
        // A conversation is not an agent run (§3.7): it is rendered as a card
        // when the user asks for it, but never counted in a status or outcome
        // aggregate — the strip always describes agent runs.
        if (execution.conversation === true) { continue; }
        agentRunCount++;
        statusCounts[execution.status] = (statusCounts[execution.status] ?? 0) + 1;

        if (PROBLEM_STATUSES.includes(execution.status)
            || (execution.status === 'failed' && execution.acknowledged !== true)) {
            problemCount++;
        }
        if (execution.acknowledged === true) { acknowledgedCount++; }
        if (execution.evidenceGrade !== 'observed') { reconstructedCount++; }
        if (execution.isDemo === true) { demoCount++; }

        tokenTotal += execution.tokens.total;
        if (execution.tokens.estimated === true) { estimatedTokenCount++; }
        if (execution.estimatedCostUsd !== undefined) {
            costTotal += execution.estimatedCostUsd;
            pricedCount++;
        }

        if (execution.progress.percent !== null) {
            progressTotal += execution.progress.percent;
            progressKnown++;
            if (execution.progress.basis === 'phase-heuristic') { progressHeuristic++; }
        }

        // Only finished rows contribute a duration: an open run has no total yet.
        const started = parseTime(execution.startedAt);
        const ended = parseTime(execution.endedAt);
        if (started !== undefined && ended !== undefined) {
            totalDurationMs += Math.max(0, ended - started);
        }
    }

    const aggregate: AgentAggregate = {
        mode,
        total: agentRunCount,
        statusCounts,
        problemCount,
        acknowledgedCount,
        overallProgress: {
            percent: progressKnown > 0 ? Math.round(progressTotal / progressKnown) : null,
            knownCount: progressKnown,
            heuristicCount: progressHeuristic,
        },
        tokens: { total: tokenTotal },
        estimatedTokenCount,
        reconstructedCount,
        demoCount,
    };

    if (pricedCount > 0) { aggregate.tokens.estimatedCostUsd = costTotal; }

    if (mode !== 'live') {
        const outcomeCounts = countOutcomes(executions);
        aggregate.outcomeCounts = outcomeCounts;
        aggregate.successRate = successRateOf(outcomeCounts);
        aggregate.totalDurationMs = totalDurationMs;
    }

    return aggregate;
}

/** Outcome tallies for the Completed/All strip. Conversations are not runs. */
export function countOutcomes(executions: readonly AgentExecution[]): Partial<Record<AgentOutcomeKind, number>> {
    const counts: Partial<Record<AgentOutcomeKind, number>> = {};
    for (const execution of executions) {
        if (execution.conversation === true) { continue; }
        counts[execution.outcome.kind] = (counts[execution.outcome.kind] ?? 0) + 1;
    }
    return counts;
}

/**
 * `succeeded ÷ (succeeded + partial + failed)`.
 *
 * `unknown` is in neither the numerator nor the denominator — it is reported as
 * its own bucket instead. When nothing is known the rate is `null`, never `0 %`
 * (a scope with no evidence is not a scope that failed everything).
 */
export function successRateOf(
    outcomeCounts: Partial<Record<AgentOutcomeKind, number>>
): { percent: number | null; knownCount: number } {
    let known = 0;
    for (const kind of KNOWN_OUTCOMES) { known += outcomeCounts[kind] ?? 0; }
    if (known <= 0) { return { percent: null, knownCount: 0 }; }
    const succeeded = outcomeCounts.succeeded ?? 0;
    return { percent: Math.round((succeeded / known) * 100), knownCount: known };
}

/** True when a status is one of the two that always need a human (R14). */
export function isProblemStatus(status: AgentStatus): boolean {
    return PROBLEM_STATUSES.includes(status);
}

/**
 * A fresh aggregate for a mode — the shape every consumer can rely on even when
 * no snapshot has been published yet.
 */
export function emptyAggregate(mode: AgentViewMode): AgentAggregate {
    return summarise([], mode);
}

