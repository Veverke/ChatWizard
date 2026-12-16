/**
 * src/agents/types.ts
 *
 * The Agent Observatory's domain model (work plan §5.3, finalised in Phase 1).
 *
 * Two types carry the whole feature:
 *  - `AgentActor`     — who/what performed the work; stable across executions.
 *  - `AgentExecution` — one attempt at a goal: what the grid renders and what the
 *                       history store persists.
 *
 * Zero runtime code. Every module under `src/agents/**` is plain TypeScript with
 * no `vscode` import, so the derivation engine is unit-testable in a plain Node
 * host and the one adapter that touches VS Code stays thin (§1, §5.1).
 */

import { SessionSource } from '../types/index';

/* ── Status ───────────────────────────────────────────────────────────────── */

/** The seven-state model (§10.2). Completion is *not* a status of success — see `AgentOutcome`. */
export type AgentStatus =
    | 'queued'
    | 'running'
    | 'waiting-input'
    | 'stuck'
    | 'failed'
    | 'completed'
    | 'idle';

/**
 * How the status was derived — surfaced in the tooltip so the UI never
 * over-claims (§3.3). A `reconstructed` execution is rendered as
 * "recently active", never as a confident `running`.
 */
export type AgentStatusBasis =
    | 'activity-recency'
    | 'in-flight-tool'
    | 'planner-step'
    | 'notice'
    | 'demo';

/** Confidence carried by status / outcome claims (§10.2, §10.5). */
export type AgentConfidence = 'high' | 'low';

/* ── Outcome (completion ≠ success, Addition §3.A) ────────────────────────── */

export type AgentOutcomeKind = 'succeeded' | 'partial' | 'failed' | 'unknown';

export type AgentOutcomeBasis =
    | 'terminal-record'
    | 'final-message'
    | 'tool-error'
    | 'heuristic'
    | 'none';

export interface AgentOutcome {
    kind: AgentOutcomeKind;
    basis: AgentOutcomeBasis;
    confidence: AgentConfidence;
    /** One-line result/evidence, populated only from artifact text — never generated. */
    summary?: string;
}

/* ── Progress (§10.3) ─────────────────────────────────────────────────────── */

export type AgentProgressBasis =
    | 'native-planner'
    | 'native-todo'
    | 'phase-heuristic'
    | 'unknown';

export type AgentProgressConfidence = 'high' | 'medium' | 'low';

export interface AgentProgress {
    /** `null` renders as `…` with no arc fill — never as a fake 0 %. */
    percent: number | null;
    basis: AgentProgressBasis;
    completedSteps?: number;
    totalSteps?: number;
    confidence: AgentProgressConfidence;
}

/* ── Tokens (R7) ──────────────────────────────────────────────────────────── */

/** Token meter thresholds are 25 000 / 100 000 (R7). */
export type AgentTokenLevel = 'green' | 'amber' | 'red';

export interface AgentTokenUsage {
    input: number;
    output: number;
    total: number;
    level: AgentTokenLevel;
    /**
     * True when the counts were derived from message text rather than recorded
     * by the provider — the UI renders an `est.` prefix (§3.3).
     */
    estimated: boolean;
}

/* ── Actor vs execution (Addition §5) ─────────────────────────────────────── */

/**
 * The actor — stable across executions.
 *
 * `id` is derived from the source (plus a role name only when the artifact
 * names one) and never from the goal: otherwise every new goal would invent a
 * new "agent" and the history would carry no meaning (Phase 1 notes).
 */
export interface AgentActor {
    /** `source:<source>` or `source:<source>#role:<name>` when the artifact names one. */
    id: string;
    /** Display label ("GitHub Copilot", "Claude Code", …). */
    label: string;
    source: SessionSource;
    /** Most recent model seen for this actor. */
    model?: string;
    /** `primary` = the source's default agent; `delegated` = a named child agent. */
    kind: 'primary' | 'delegated';
    /** Role name, only when the artifact names one. Never invented (§3.7). */
    name?: string;
}

/** One attempt at a goal — what the grid renders and the history stores. */
export interface AgentExecution {
    /** Provider composite: `<sessionId>` or `<source>:<sessionId>:<nativeExecutionId>`. */
    executionId: string;
    /** FK to `AgentActor.id`. */
    agentId: string;
    /** Ordinal of this execution within its parent session (§3.7). */
    attempt: number;
    /** `primary` = the run the user started; `delegated` = a child invocation. */
    agentKind: 'primary' | 'delegated';
    /** `Addition III` visibility ladder (§3.7) — gates what the card may claim. */
    evidenceGrade: AgentEvidenceGrade;
    /** Why this context became an execution — or why it did not (§3.7). */
    admissionBasis: AdmissionOutcome['basis'];
    /** Provider-native execution id, when the artifact carries one. */
    nativeExecutionId?: string;
    /** Parent execution for a delegated run, when identifiable. */
    parentExecutionId?: string;
    parentSessionId: string;
    source: SessionSource;
    /** Never empty (falls back to `(untitled session)`). */
    goal: string;
    model?: string;
    /** ISO timestamp. */
    startedAt: string;
    lastActivityAt?: string;
    /** ISO timestamp — present only when the execution is terminal (§10.5 E.2). */
    endedAt?: string;
    status: AgentStatus;
    statusBasis: AgentStatusBasis;
    statusConfidence: AgentConfidence;
    progress: AgentProgress;
    tokens: AgentTokenUsage;
    estimatedCostUsd?: number;
    /** `unknown` while live — an open execution is never `succeeded` (§10.5). */
    outcome: AgentOutcome;
    /** Repo-relative, de-duplicated (from `fileOperation` / `diff` events). */
    filesTouched?: string[];
    /** Set by the acknowledgement store, never by the classifier (§10.2). */
    acknowledged?: boolean;
    /**
     * A chat the admission rule rejected as an agent run (§3.7) and that the
     * "Include conversations" toggle (Phase 7) surfaces as a **conversation**.
     *
     * Never counted in the status/outcome aggregates, never acknowledged (there
     * is nothing to handle) and never part of the Live scope — a chat that only
     * exchanged text is not work in flight.
     */
    conversation?: boolean;
    /**
     * Context-window utilisation, **only** when the provider artifact records
     * the window (Appendix A column **l**). No source records it today, so the
     * drawer omits the row instead of estimating it from token counts (§3.3).
     */
    contextWindow?: { usedTokens: number; windowTokens: number };
    isDemo: boolean;
    /** Bucketed event counts for the activity sparkline. */
    activity: number[];
}

/* ── Source classes & evidence grades (§3.7) ──────────────────────────────── */

export type AgentSourceClass = 'run' | 'task' | 'chat' | 'unsupported';

export type AgentEvidenceGrade = 'observed' | 'reconstructed' | 'inferred';

/** Declared per source, pinned to a parser generation — never inferred at runtime. */
export interface SourceCapability {
    source: SessionSource;
    /** How the artifact is classified: an agent invocation, a task, a plain chat, or nothing usable. */
    class: AgentSourceClass;
    /** Best grade the artifact supports when identity and start are present. */
    grade: Exclude<AgentEvidenceGrade, 'inferred'>;
    /** True only when the artifact can name a delegated agent *and* give it an identity. */
    namesDelegations: boolean;
    /** Free-text reason shown in the drawer and the degradation matrix. */
    note?: string;
}

export interface AdmissionOutcome {
    admitted: boolean;
    basis: 'provider-context' | 'work-evidence' | 'conversation' | 'unsupported-source';
    grade?: AgentEvidenceGrade;
}

/* ── View modes / scope (§10.5 E.1) ───────────────────────────────────────── */

/** `Live` is the default on first open and after a restart (R15). */
export type AgentViewMode = 'live' | 'completed' | 'all';


/* ── Filter, facets, aggregates, snapshot (R10–R15) ──────────────────────── */

/**
 * A *scope* (`mode`) plus the five filter dimensions (R10–R14). Mode is not a
 * filter substitute: a status filter works identically in all three modes.
 */
export interface AgentFilter {
    mode: AgentViewMode;
    /** Parent session id — the session-title filter (R10). */
    sessionId?: string;
    /** Inclusive lower bound on `startedAt` (ISO). R11. */
    from?: string;
    /** Inclusive upper bound on `startedAt` (ISO). R11. */
    to?: string;
    /** Exact model value — R12. */
    model?: string;
    /** Case-insensitive substring over goal + session title — R13. */
    goal?: string;
    /** Status chips (**multi-select**), matched with OR — R14. */
    statuses?: AgentStatus[];
    /**
     * One-click "Only problematic". Per mode (R14): Live = `waiting-input` +
     * `stuck` + unacknowledged `failed`; Completed = `failed` + `partial`
     * outcomes; All = the union.
     */
    onlyProblematic?: boolean;
    /**
     * Surfaces chats the admission rule rejected (§3.7) — labelled
     * `conversation`, never counted as agent runs. Off by default.
     */
    includeConversations?: boolean;
}

export interface AgentFacet {
    value: string;
    label: string;
    count: number;
    /** Set on session facets so the picker can group by source (Phase 7). */
    source?: string;
}

/** Facets come from the *unfiltered* set so a filter never hides its own reset option. */
export interface AgentFacets {
    sessions: AgentFacet[];
    models: AgentFacet[];
    statuses: AgentFacet[];
    sources: AgentFacet[];
}

/** Per-mode header aggregates (`agentSummaryModel.ts`). */
export interface AgentAggregate {
    mode: AgentViewMode;
    total: number;
    statusCounts: Partial<Record<AgentStatus, number>>;
    /** Present in `completed`/`all` only — completion is not success (Addition §3.A). */
    outcomeCounts?: Partial<Record<AgentOutcomeKind, number>>;
    /** `waiting-input` + `stuck` + `failed` that is not acknowledged (§10.5). */
    problemCount: number;
    acknowledgedCount: number;
    /**
     * Mean of the executions whose progress is known; `percent` is `null` when
     * none is (§10.3). `heuristicCount` is how many of those came from the phase
     * heuristic — the strip marks the mean with `~` when it is above zero.
     */
    overallProgress: { percent: number | null; knownCount: number; heuristicCount: number };
    /**
     * Present in `completed`/`all` only. `percent` is `null` — never `0 %` —
     * when nothing has a known outcome; `unknown` outcomes are excluded from
     * both the numerator and the denominator (they are neither success nor
     * failure, and counting them either way would be a lie).
     */
    successRate?: { percent: number | null; knownCount: number };
    /** Present in `completed`/`all` only — summed duration of the rows whose end is known. */
    totalDurationMs?: number;
    tokens: { total: number; estimatedCostUsd?: number };
    /** Rows whose token counts were derived from text rather than recorded (`est.`). */
    estimatedTokenCount: number;
    /** Rows pieced together from persisted artifacts — the legend's "partial record". */
    reconstructedCount: number;
    /** Rows produced by the synthetic demo source ("demo data"). */
    demoCount: number;
}

/** What the panel renders — one coalesced read-model per refresh (§5.1). */
export interface AgentSnapshot {
    mode: AgentViewMode;
    filter: AgentFilter;
    executions: AgentExecution[];
    facets: AgentFacets;
    summary: AgentAggregate;
    /** Matching executions before the render cap (§3.6). */
    totalMatching: number;
    /** ISO timestamp the snapshot was built at. */
    generatedAt: string;
    /** Monotonic counter — the drawer memoises its one event read per generation. */
    generation: number;
}

/* ── Addition II: interaction & drawer (finalised in Phase 8) ─────────────── */

/** The drawer's four sections. `overview` is the default focus. */
export type AgentDetailsSection = 'overview' | 'execution' | 'resources' | 'health';

/** Individually clickable card regions — one mapping, six entry points (G.1). */
export type AgentCardRegion = 'card' | 'status' | 'elapsed' | 'progress' | 'tokens' | 'goal';

/** Wide puts the drawer beside the grid; narrow replaces the grid with the drawer. */
export type AgentDashboardLayout = 'wide' | 'narrow';

export interface AgentToolInvocation {
    /** Tool/command name as recorded. */
    name: string;
    /** File or command, when the event carries one. */
    target?: string;
    startedAt: string;
    completedAt?: string;
    status: 'ok' | 'error' | 'in-flight';
}

/** One planner step as the drawer lists it (Appendix G.6: `pending` says so). */
export interface AgentPlannerStep {
    label: string;
    state: 'done' | 'active' | 'pending';
}

/** Overview — everything the persisted row alone proves (0 queries). */
export interface AgentDetailsOverview {
    goal: string;
    status: AgentStatus;
    statusBasis: AgentStatusBasis;
    statusConfidence: AgentConfidence;
    /** The status as the drawer may word it (`reconstructed` refuses `running`). */
    statusLabel: string;
    parentSessionId: string;
    model?: string;
    /** Who/what performed the work; never invented (§3.7). */
    actor: { id: string; label: string; kind: 'primary' | 'delegated' };
    startedAt: string;
    lastActivityAt?: string;
    endedAt?: string;
    /** `now − startedAt`, clamped at 0 (clock skew never produces a negative). */
    elapsedMs?: number;
    /** `endedAt − startedAt` for a terminal row, clamped at 0. */
    durationMs?: number;
    attempt: number;
    filesTouched: number;
    evidenceGrade: AgentEvidenceGrade;
    admissionBasis: AdmissionOutcome['basis'];
    /** One sentence: "observed — GitHub Copilot session" (§3.7). */
    evidenceNote: string;
    /** The outcome as the drawer may show it (never stronger than `unknown`). */
    outcome: AgentOutcome;
    acknowledged: boolean;
    conversation: boolean;
}

/** Execution — built from one bounded, scoped event read. */
export interface AgentDetailsExecution {
    progress: AgentProgress;
    plannerSteps?: AgentPlannerStep[];
    /** Bucketed activity between start and end — same resolution as the card's sparkline. */
    timeline: Array<{ at: string; count: number }>;
    currentOperation?: string;
    /** ≤ `details.eventLimit`, newest first. */
    toolInvocations: AgentToolInvocation[];
    /** Invocations dropped by the limit ("+N more"). */
    truncatedCount: number;
}

/** Resources — token accounting plus the two series the drawer draws. */
export interface AgentDetailsResources {
    tokens: AgentTokenUsage;
    estimatedCostUsd?: number;
    /**
     * Per-bucket token estimate derived from the activity buckets — always
     * marked `est.`, because providers record totals, not a per-bucket split.
     */
    tokenSeries: number[];
    tokenSeriesEstimated: boolean;
    /** Present only when the artifact records a context window (§3.3, Appendix A **l**). */
    contextUtilization?: { usedTokens: number; windowTokens: number };
}

/** Health — what is wrong, or the explicit statement that nothing is recorded. */
export interface AgentDetailsHealth {
    sinceLastActivityMs?: number;
    /** Present only when the status is `stuck`, with the basis that produced it. */
    stall?: { basis: AgentStatusBasis; detail: string };
    /** Same tool + target repeated consecutively — a stall smell. */
    repeatedOperations: Array<{ signature: string; count: number }>;
    /** Newest first, bounded by `details.eventLimit`. */
    errors: Array<{ at: string; message: string; severity?: string }>;
    /** Errors dropped by the limit. */
    errorsTruncated: number;
    acknowledged: boolean;
    conversation: boolean;
}

/**
 * What the drawer renders. Everything here is derived; `undefined` means
 * "not observable" and is rendered as an explicit neutral state — never as a
 * zero, a guess or a blank (Appendix G.6).
 */
export interface AgentDetails {
    executionId: string;
    /** The section the drawer was opened at (the live selection lives in `AgentDrawerState`). */
    focus: AgentDetailsSection;
    overview: AgentDetailsOverview;
    execution: AgentDetailsExecution;
    resources: AgentDetailsResources;
    health: AgentDetailsHealth;
    /** Sections that could not be built because the source record is gone. */
    unavailable: AgentDetailsSection[];
    isDemo: boolean;
}

/** The resolved bound on one drawer open (`chatwizard.agents.details.eventLimit`, §5.4). */
export interface AgentDetailsLimits {
    /** Max events read and rendered (tool invocations, errors, planner steps, timeline). */
    eventLimit: number;
}

export interface AgentDrawerState {
    open: boolean;
    executionId?: string;
    focus: AgentDetailsSection;
    layout: AgentDashboardLayout;
    /** The card that opened the drawer (its `data-card-id`) — focus returns here on close. */
    returnFocusTo?: string;
}
