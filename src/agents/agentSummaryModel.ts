/**
 * src/agents/agentSummaryModel.ts
 *
 * Per-mode header aggregates for the summary strip (Phase 5 renders them).
 *
 * Counts add up per mode; `problemCount` is the number the "Only problematic"
 * chip (R14) will show — `waiting-input` + `stuck` + a `failed` that is not
 * acknowledged. Outcome counts are present in `completed`/`all` only: the Live
 * view answers "what needs me", not "what did it cost" (Addition §3.A).
 *
 * Pure; an empty snapshot yields zeros and `overallProgress.percent === null`
 * (never `NaN`, never `0 %`).
 */

import { AgentAggregate, AgentExecution, AgentOutcomeKind, AgentStatus, AgentViewMode } from './types';

/** Statuses counted as "needs attention" (R14). */
const PROBLEM_STATUSES: readonly AgentStatus[] = ['waiting-input', 'stuck'];

/** Per-mode aggregate over the executions the mode/scope currently shows. */
export function summarise(executions: readonly AgentExecution[], mode: AgentViewMode): AgentAggregate {
    const statusCounts: Partial<Record<AgentStatus, number>> = {};
    let problemCount = 0;
    let acknowledgedCount = 0;
    let tokenTotal = 0;
    let costTotal = 0;
    let pricedCount = 0;
    let progressTotal = 0;
    let progressKnown = 0;

    for (const execution of executions) {
        statusCounts[execution.status] = (statusCounts[execution.status] ?? 0) + 1;

        if (PROBLEM_STATUSES.includes(execution.status)
            || (execution.status === 'failed' && execution.acknowledged !== true)) {
            problemCount++;
        }
        if (execution.acknowledged === true) { acknowledgedCount++; }

        tokenTotal += execution.tokens.total;
        if (execution.estimatedCostUsd !== undefined) {
            costTotal += execution.estimatedCostUsd;
            pricedCount++;
        }

        if (execution.progress.percent !== null) {
            progressTotal += execution.progress.percent;
            progressKnown++;
        }
    }

    const aggregate: AgentAggregate = {
        mode,
        total: executions.length,
        statusCounts,
        problemCount,
        acknowledgedCount,
        overallProgress: {
            percent: progressKnown > 0 ? Math.round(progressTotal / progressKnown) : null,
            knownCount: progressKnown,
        },
        tokens: { total: tokenTotal },
    };

    if (pricedCount > 0) { aggregate.tokens.estimatedCostUsd = costTotal; }
    if (mode !== 'live') { aggregate.outcomeCounts = countOutcomes(executions); }

    return aggregate;
}

/** Outcome tallies for the Completed/All strip. */
export function countOutcomes(executions: readonly AgentExecution[]): Partial<Record<AgentOutcomeKind, number>> {
    const counts: Partial<Record<AgentOutcomeKind, number>> = {};
    for (const execution of executions) {
        counts[execution.outcome.kind] = (counts[execution.outcome.kind] ?? 0) + 1;
    }
    return counts;
}
