/**
 * src/agents/sources/agentSource.ts
 *
 * The `AgentSource` port (work plan §5.1, Phase 3).
 *
 * A source turns *something the caller already has* into `AgentExecution`s:
 * the live adapter reads the session index, the log store and the tracker; the
 * demo adapter generates deterministic fixtures; a future provider adapter
 * adds one more implementation without touching the registry (§1 "O").
 *
 * **Contract — every implementation must honour all four points:**
 *  1. **One log query per collect.** `LogService.getEvents` is a scan, so a
 *     source may call it at most once per `collect()` (and not at all when it
 *     has no candidate). Never per session.
 *  2. **No `SessionIndex.get()`.** Bodies are re-hydrated from disk; reading
 *     them for a dashboard would re-parse every chat on every refresh. A
 *     source receives summaries + the event projection only (§3.6).
 *  3. **Never throws.** A failure is logged once by the source (or isolated by
 *     the registry) and that source contributes nothing; one broken source
 *     must never blank the dashboard.
 *  4. **Never writes.** No store, no history, no file, no SQLite mutation.
 *     History is written by the ingest hook, not by a reader (R19).
 *
 * Everything here is plain TypeScript: no `vscode`, no `fs`, no module state.
 */

import { AgentStatusThresholds } from '../agentStatusClassifier';
import { AgentExecution } from '../types';

/** What a source may read for one collect. Injected by the registry per refresh. */
export interface AgentSourceCollectContext {
    /** The clock the derivation uses — never `Date.now()` inside a source (§Phase 1 "Determinism"). */
    now: Date;
    /** Thresholds (`chatwizard.agents.activityWindowMinutes` / `.stuckAfterMinutes`). */
    thresholds: AgentStatusThresholds;
    /** Why the collect was requested (diagnostics only). */
    reason?: string;
}

/** One source's contribution to a snapshot. Both scopes are *observations*, not filters. */
export interface AgentSourceResult {
    /** Executions the source currently observes (may include a just-finished one). */
    live: AgentExecution[];
    /** Executions the source knows are finished (history rows, never live rows). */
    completed: AgentExecution[];
    /**
     * Chats the admission rule rejected as agent runs (§3.7), kept so the
     * "Include conversations" toggle (Phase 7) can surface them **without a
     * second query**. They are never part of `live`/`completed`/`all`, never
     * counted in an aggregate and never acknowledged.
     *
     * Present only when non-empty, so an empty result stays exactly
     * `{ live: [], completed: [] }`.
     */
    conversations?: AgentExecution[];
    /**
     * Chats inside the activity window that the admission rule rejected as
     * conversations (§3.7). Present only when non-zero, so an empty result stays
     * exactly `{ live: [], completed: [] }`.
     *
     * This is the number the Live empty state quotes ("14 chats used no tools")
     * — it comes from the same collect, never from a second query.
     */
    excludedConversations?: number;
}

/** A source failure, published so the UI can say *why* a section is empty. */
export interface AgentSourceFailure {
    sourceId: string;
    message: string;
}

/** The port. Implementations are interchangeable (§1 "L"). */
export interface AgentSource {
    /** Stable id used in diagnostics and the failure list (`session`, `demo`, …). */
    readonly id: string;
    /**
     * Collect one refresh's worth of executions.
     *
     * May return a promise (a future remote source); the registry handles both
     * and enforces the single-in-flight rule. Must never reject.
     */
    collect(context: AgentSourceCollectContext): AgentSourceResult | Promise<AgentSourceResult>;
    /** Release anything the source holds. */
    dispose?(): void;
}

/** An empty result a failing or disabled source can return. */
export function emptySourceResult(): AgentSourceResult {
    return { live: [], completed: [] };
}

/** A merged view over several source results (the registry's read-model input). */
export interface AgentScopeMerge extends AgentSourceResult {
    /**
     * The authoritative de-duplicated set: history rows plus live observations,
     * with the documented precedence (see `mergeAgentScopes`). View modes are
     * applied to *this* set at read time, so switching modes re-queries nothing.
     * Conversations are **not** in it — they are their own array.
     */
    all: AgentExecution[];
}

/** A persisted row outranks an observation unless activity resumed this long after it. */
export const RESUMED_AFTER_GRACE_MS = 60_000;

/**
 * Merge and de-duplicate the results of several sources (§5.1 "Merge").
 *
 * The subtle part is a just-finished execution: it exists as a live
 * observation and — a moment later — as a history row. Precedence:
 *
 *  - **a history row exists and the observation is not newer** → the history
 *    row wins. That is the normal case *and* the honest one: the live adapter
 *    reads summaries + the event projection, and a clean final assistant
 *    message emits no log event (Phase 0's inventory), so the observation
 *    cannot always see the conclusion while the ingest path — which has the
 *    messages — can. A row therefore outranks an observation that knows less.
 *  - **the observation has activity after the row's `endedAt`** → the
 *    observation wins: the chat resumed, and Completed must not keep a card
 *    for work that is running again (Phase 2 `remove(ids)` mirrors this).
 *  - **only one side present** → that side, so a run that finished before its
 *    history row was written still appears in Completed exactly once.
 */
export function mergeAgentScopes(results: readonly AgentSourceResult[]): AgentScopeMerge {
    const liveById = new Map<string, AgentExecution>();
    const completedById = new Map<string, AgentExecution>();
    const conversationsById = new Map<string, AgentExecution>();

    for (const result of results) {
        for (const conversation of result.conversations ?? []) {
            if (conversation && !conversationsById.has(conversation.executionId)) {
                conversationsById.set(conversation.executionId, conversation);
            }
        }
        for (const execution of result.completed) {
            if (!completedById.has(execution.executionId)) {
                completedById.set(execution.executionId, execution);
            }
        }
        for (const execution of result.live) {
            const existing = liveById.get(execution.executionId);
            if (!existing) {
                liveById.set(execution.executionId, execution);
                continue;
            }
            // Two sources observing the same run: keep the open one, it is newer.
            if (existing.endedAt !== undefined && execution.endedAt === undefined) {
                liveById.set(execution.executionId, execution);
            }
        }
    }

    /** Did the observation record activity after the persisted row ended? */
    const resumedAfter = (observation: AgentExecution, persisted: AgentExecution): boolean => {
        // A terminal observation never outranks a persisted row.
        if (observation.endedAt !== undefined) { return false; }
        const observedAt = parseTime(observation.lastActivityAt) ?? parseTime(observation.startedAt);
        const endedAt = parseTime(persisted.endedAt);
        if (observedAt === undefined || endedAt === undefined) { return false; }
        // A resume is minutes of new work, not the seconds between two readers.
        return observedAt > endedAt + RESUMED_AFTER_GRACE_MS;
    };

    const live: AgentExecution[] = [];
    for (const [id, execution] of liveById) {
        // Finished work is Completed's card, never a live observation.
        if (execution.endedAt !== undefined) { continue; }
        const persisted = completedById.get(id);
        if (persisted && !resumedAfter(execution, persisted)) { continue; }
        live.push(execution);
    }

    const completed: AgentExecution[] = [];
    for (const [id, execution] of completedById) {
        const observation = liveById.get(id);
        // The chat kept writing after it was persisted as finished.
        if (observation && resumedAfter(observation, execution)) { continue; }
        completed.push(execution);
    }
    // A run that finished before its history row was written still belongs to Completed.
    for (const [id, execution] of liveById) {
        if (execution.endedAt !== undefined && !completedById.has(id)) {
            completed.push(execution);
        }
    }

    const all = new Map<string, AgentExecution>(completedById);
    for (const [id, execution] of liveById) {
        const persisted = all.get(id);
        if (!persisted || (execution.endedAt === undefined && resumedAfter(execution, persisted))) {
            all.set(id, execution);
        }
    }

    const excludedConversations = results.reduce(
        (total, result) => total + Math.max(0, Math.floor(result.excludedConversations ?? 0)),
        0
    );

    const merged: AgentScopeMerge = {
        live,
        completed,
        all: [...all.values()],
    };
    if (excludedConversations > 0) { merged.excludedConversations = excludedConversations; }
    if (conversationsById.size > 0) { merged.conversations = [...conversationsById.values()]; }
    return merged;
}

/** Parse an ISO timestamp, tolerating garbage. */
function parseTime(value: string | undefined): number | undefined {
    if (typeof value !== 'string' || value.length === 0) { return undefined; }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}
