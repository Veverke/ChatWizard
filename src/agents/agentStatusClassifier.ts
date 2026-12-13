/**
 * src/agents/agentStatusClassifier.ts
 *
 * Status derivation — §10.2, implemented verbatim except for two documented
 * readings of the table (both required for the invariants it states):
 *
 * 1. **The activity window, not the session's age.** Rows 2–3 ask whether the
 *    execution has been quiet for `activityWindowMinutes`. Read as
 *    `now − startedAt`, any agent still working after two hours would match row
 *    3 (`idle`) before row 7/8 (`running`) could run — the opposite of what the
 *    dashboard exists to show.
 * 2. **An open tool outranks the quiet window.** Row 3 requires *no* in-flight
 *    tool; a quiet execution with an open tool is `stuck` (row 6), which is the
 *    invariant "a quiet agent with nothing open is … `idle`, never `stuck`"
 *    read in the other direction.
 * 3. **A concluded turn is an ended execution, and recorded failure evidence
 *    outranks staleness.** `completed` must not wait two hours: a run whose
 *    final assistant message already arrived is finished (§10.5 E.2's first
 *    terminal rule), and an execution whose newest record is an error is
 *    `failed` even if that error is older than the activity window.
 *
 * Pure: every input arrives as a parameter, `now` included; nothing throws, and
 * a missing/invalid timestamp falls through to `idle` with low confidence.
 */

import { MessageNoticeVariant } from '../types/index';
import { LogEventType } from '../logs/types';
import {
    AgentConfidence,
    AgentEvidenceGrade,
    AgentStatus,
    AgentStatusBasis,
} from './types';

/** Thresholds come from settings in Phase 3; the engine only receives them. */
export interface AgentStatusThresholds {
    /** How far back an activity counts as "live" (`chatwizard.agents.activityWindowMinutes`, default 120). */
    activityWindowMinutes: number;
    /** No activity for longer than this with work in flight → `stuck` (default 10). */
    stuckAfterMinutes: number;
}

/** Subset of `MessageBlock['kind']` that a status signal can name. */
export type MessageBlockKind = 'text' | 'thinking' | 'tool' | 'command' | 'fileEdit' | 'notice';

/** Everything the classifier is allowed to look at (§10.2 "Inputs per execution"). */
export interface AgentStatusSignals {
    /** ISO start timestamp. */
    startedAt?: string;
    /** ISO timestamp of the newest record the artifact holds. */
    lastActivityAt?: string;
    /** Kind of the newest record, when the adapter knows it. */
    lastActivityKind?: 'none' | 'assistant-message' | MessageBlockKind | LogEventType;
    /** True when the artifact holds an unfinished tool call. */
    inFlightTool?: boolean;
    /** Variant of the newest notice, when the newest record is a notice. */
    lastNoticeVariant?: MessageNoticeVariant;
    /**
     * True when the newest activity is an error (an error notice, or a tool
     * block with `status === 'error'`) with no later successful activity.
     */
    lastActivityIsError?: boolean;
    /** What carried the error evidence, so the basis stays honest. */
    errorEvidence?: 'notice' | 'tool';
    /** True when the final assistant message concludes the turn and nothing followed it. */
    concluded?: boolean;
    /** `summary.interrupted` — the last turn is a user message with no answer. */
    interrupted?: boolean;
    /** True when `LiveSessionTracker` saw the file written within `min(stuckAfter, 2 min)`. */
    isLive?: boolean;
    /** `Addition III` grade — gates what the status may claim (§3.7). */
    evidenceGrade: AgentEvidenceGrade;
    /** Demo executions let the synthetic source pick a status (§10.2 row 1). */
    isDemo?: boolean;
    demoStatus?: AgentStatus;
}

export interface AgentStatusResult {
    status: AgentStatus;
    basis: AgentStatusBasis;
    confidence: AgentConfidence;
    /** ISO timestamp of the newest activity, when the artifact recorded one. */
    lastActivityAt?: string;
    /**
     * True when the execution ended (§10.5 E.2): `completed`, `failed`, or the
     * inactivity boundary reached with nothing in flight. A `failed` execution
     * is terminal but may still require attention — that is the Live scope's
     * business, not the status's.
     */
    terminal: boolean;
}

/** Parse an ISO timestamp into epoch ms; `undefined` for missing/invalid values. */
function parseTime(value: string | undefined): number | undefined {
    if (typeof value !== 'string' || value.length === 0) { return undefined; }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}

/** `now` as epoch ms, accepting a Date or an ISO string. */
function nowMs(now: Date | string): number {
    if (now instanceof Date) { return now.getTime(); }
    const parsed = parseTime(now);
    // A caller that cannot supply a usable clock gets an inert classifier result
    // rather than an exception: `Date.now()` is never read here (determinism).
    return parsed ?? 0;
}

/** Minute distance between two epoch values. */
function minutesBetween(now: number, then: number): number {
    return (now - then) / 60_000;
}

/**
 * `running` is only claimable by an `observed` execution; a `reconstructed` one
 * is rendered as "recently active" with low confidence (§3.7, §10.2).
 */
function runningConfidence(grade: AgentEvidenceGrade): AgentConfidence {
    return grade === 'observed' ? 'high' : 'low';
}

/** Build the result, normalising the "quiet" fields every rule shares. */
function result(
    status: AgentStatus,
    basis: AgentStatusBasis,
    confidence: AgentConfidence,
    lastActivityAt: string | undefined,
    terminal: boolean
): AgentStatusResult {
    return { status, basis, confidence, lastActivityAt, terminal };
}

/**
 * Classify one execution. First match wins; never throws.
 */
export function classifyStatus(
    signals: AgentStatusSignals,
    now: Date | string,
    thresholds: AgentStatusThresholds
): AgentStatusResult {
    const nowValue = nowMs(now);
    const startedRaw = parseTime(signals.startedAt);
    const lastRaw = parseTime(signals.lastActivityAt);

    // Clock-skew guard: a timestamp in the future is treated as "now" and the
    // claim is downgraded. Durations are never rendered negative.
    const skew = (startedRaw !== undefined && startedRaw > nowValue)
        || (lastRaw !== undefined && lastRaw > nowValue);
    const last = lastRaw === undefined ? undefined : Math.min(lastRaw, nowValue);
    const started = startedRaw === undefined ? undefined : Math.min(startedRaw, nowValue);

    const quietMinutes = last === undefined ? undefined : minutesBetween(nowValue, last);
    const ageMinutes = started === undefined ? undefined : minutesBetween(nowValue, started);
    const lastActivityAt = last === undefined ? undefined : new Date(last).toISOString();
    const lowIfSkewed = (confidence: AgentConfidence): AgentConfidence => (skew ? 'low' : confidence);

    const activityWindow = thresholds.activityWindowMinutes;
    const stuckAfter = thresholds.stuckAfterMinutes;
    const inFlight = signals.inFlightTool === true;

    // 1 — Demo executions decide their own status, using these same rules.
    if (signals.isDemo && signals.demoStatus) {
        return result(signals.demoStatus, 'demo', 'high', lastActivityAt, false);
    }

    // 2 — The turn concluded with nothing in flight: the execution ended (§10.5 E.2).
    if (signals.concluded === true && !inFlight) {
        return result('completed', 'activity-recency', lowIfSkewed('high'), lastActivityAt, true);
    }

    // 3 — The newest record is a failure. Recorded evidence outranks staleness.
    if (signals.lastActivityIsError) {
        const basis: AgentStatusBasis = signals.errorEvidence === 'tool' ? 'in-flight-tool' : 'notice';
        return result('failed', basis, lowIfSkewed('high'), lastActivityAt, true);
    }

    // 4 — Waiting for the user: a confirmation/limit notice, or an interrupted turn.
    //     `interrupted` is ChatWizard-derived, so a `reconstructed` execution may
    //     only claim it from a provider-recorded notice (§10.2 preamble).
    if (signals.lastNoticeVariant === 'confirmation' || signals.lastNoticeVariant === 'limit') {
        return result('waiting-input', 'notice', lowIfSkewed('high'), lastActivityAt, false);
    }
    if (signals.interrupted === true && signals.evidenceGrade === 'observed') {
        return result('waiting-input', 'notice', lowIfSkewed('high'), lastActivityAt, false);
    }

    // 5 — Work in flight and silent beyond the stuck threshold.
    if (inFlight && quietMinutes !== undefined && quietMinutes > stuckAfter) {
        return result('stuck', 'in-flight-tool', lowIfSkewed('high'), lastActivityAt, false);
    }

    // 6 — Work in flight.
    if (inFlight) {
        return result('running', 'in-flight-tool', lowIfSkewed(runningConfidence(signals.evidenceGrade)), lastActivityAt, false);
    }

    // 7 — The source is writing the file right now.
    if (signals.isLive === true && quietMinutes !== undefined && quietMinutes <= stuckAfter) {
        return result('running', 'activity-recency', lowIfSkewed(runningConfidence(signals.evidenceGrade)), lastActivityAt, false);
    }

    // 8 — Spawned but nothing happened yet.
    if (last === undefined && ageMinutes !== undefined && ageMinutes < activityWindow) {
        return result('queued', 'activity-recency', 'low', undefined, false);
    }

    // 9 — Quiet past the activity window with nothing in flight: ended by inactivity.
    if (quietMinutes !== undefined && quietMinutes > activityWindow) {
        return result('idle', 'activity-recency', 'low', lastActivityAt, true);
    }

    // 10 — Recent activity, not live, nothing in flight: "recently active".
    if (quietMinutes !== undefined) {
        return result('running', 'activity-recency', 'low', lastActivityAt, false);
    }

    // 11 — Missing or unusable timestamps.
    return result('idle', 'activity-recency', 'low', lastActivityAt, false);
}

