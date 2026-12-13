/**
 * src/agents/agentOutcomeClassifier.ts
 *
 * Outcome derivation — §10.5 E.3. **Completion is not success** (Addition §3.A):
 * an execution that ended is `unknown` until the artifact shows otherwise, and
 * an execution that is still open is always `unknown`.
 *
 * The grade gate (§10.5): `succeeded` requires `evidenceGrade === 'observed'`.
 * A `reconstructed` execution caps at `partial` (clean finish, unverified) or
 * `unknown` (no terminal record). `failed` still requires error evidence — a
 * grade never *invents* one.
 *
 * Pure: no clock, no I/O, never throws.
 */

import { AgentConfidence, AgentEvidenceGrade, AgentOutcome, AgentOutcomeBasis, AgentOutcomeKind } from './types';

export interface AgentOutcomeSignals {
    evidenceGrade: AgentEvidenceGrade;
    /** True while the execution is still running — an open execution is never `succeeded`. */
    open: boolean;
    /** Provider-recorded verdict (Cline 4.x `status`/`exit_code`, once the parser surfaces it). */
    terminalRecord?: 'success' | 'failure';
    /** The final tool call errored, or the execution ended on an error notice. */
    toolError?: boolean;
    /** A clean final assistant message with nothing after it. */
    concluded?: boolean;
    /** Every planner step is complete (when the artifact records steps). */
    plannerAllComplete?: boolean;
    /** A command or diff followed the last mutation. */
    verificationAfterLastMutation?: boolean;
    /** The execution ended only because it went quiet (§10.5 E.2 last resort). */
    endedByInactivity?: boolean;
    /** Artifact text only — never generated. */
    summary?: string;
}

function outcome(
    kind: AgentOutcomeKind,
    basis: AgentOutcomeBasis,
    confidence: AgentConfidence,
    summary: string | undefined
): AgentOutcome {
    if (summary && summary.trim().length > 0) {
        return { kind, basis, confidence, summary };
    }
    return { kind, basis, confidence };
}

/**
 * Classify one execution's outcome. First match wins; the precedence below is
 * the documented conflict resolution (failure evidence outranks a success
 * claim, a terminal record outranks a guess from the message flow).
 */
export function classifyOutcome(signals: AgentOutcomeSignals): AgentOutcome {
    // 0 — An open execution is always unknown, whatever evidence it carries so far.
    if (signals.open) {
        return outcome('unknown', 'none', 'low', undefined);
    }

    // 1 — Failure evidence.
    if (signals.terminalRecord === 'failure') {
        return outcome('failed', 'terminal-record', 'high', signals.summary);
    }
    if (signals.toolError === true) {
        return outcome('failed', 'tool-error', 'high', signals.summary);
    }

    // 2 — A provider-recorded success. Only an observed execution may claim it.
    if (signals.terminalRecord === 'success') {
        if (signals.evidenceGrade === 'observed') {
            return outcome('succeeded', 'terminal-record', 'high', signals.summary);
        }
        return outcome('partial', 'terminal-record', 'low', signals.summary);
    }

    // 3 — A clean final message, every planner step done, verification after the last mutation.
    const verified = signals.verificationAfterLastMutation === true;
    const plannerDone = signals.plannerAllComplete === true;
    if (signals.concluded === true && verified && plannerDone) {
        if (signals.evidenceGrade === 'observed') {
            return outcome('succeeded', 'final-message', 'high', signals.summary);
        }
        return outcome('partial', 'final-message', 'low', signals.summary);
    }

    // 4 — A clean final message without full verification.
    if (signals.concluded === true) {
        return outcome('partial', 'final-message', 'low', signals.summary);
    }

    // 5 — Ended because it went quiet, with no conclusive message.
    if (signals.endedByInactivity === true) {
        return outcome('unknown', 'heuristic', 'low', signals.summary);
    }

    // 6 — Everything else: no evidence, no claim.
    return outcome('unknown', 'none', 'low', signals.summary);
}
