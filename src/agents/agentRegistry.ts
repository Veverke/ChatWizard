/**
 * src/agents/agentRegistry.ts
 *
 * The dashboard's read-model (work plan §5.1): it collects every registered
 * `AgentSource`, merges + de-duplicates their executions, and publishes one
 * immutable snapshot per coalesced refresh.
 *
 * Three behaviours are load-bearing and tested:
 *
 *  1. **Nothing is collected until somebody is listening.** `requestRefresh`
 *     (the watcher's demand) is dropped when no consumer is subscribed, so a
 *     closed dashboard costs zero CPU and zero queries (§3.6).
 *  2. **Coalescing.** A burst of index events produces one collect; a demand
 *     that arrives while a collect is in flight schedules exactly one
 *     follow-up. Waiters resolve with the snapshot their demand produced.
 *  3. **Failure isolation + stale results.** A throwing/rejecting source is
 *     logged once and excluded; a result that settles after `dispose()` (or
 *     after a newer collection superseded it) is discarded, never published.
 *
 * Pure TypeScript: no `vscode`, no timers other than the coalescing window
 * (injected as `coalesceMs`), and the clock is injected. Consumers apply view
 * modes and filters to `snapshot.all` in memory — a mode switch never
 * re-queries a source (§3.6).
 */

import { applyFilter } from './agentFilterEngine';
import { computeFacets } from './agentFilterEngine';
import { summarise } from './agentSummaryModel';
import { AgentStatusThresholds } from './agentStatusClassifier';
import {
    AgentSource,
    AgentSourceCollectContext,
    AgentSourceFailure,
    AgentSourceResult,
    emptySourceResult,
    mergeAgentScopes,
} from './sources/agentSource';
import { AgentAggregate, AgentExecution, AgentFacets, AgentViewMode } from './types';

/** How long demands are coalesced before one collect (§3.6 "≤ 2 s under a burst"). */
export const DEFAULT_REGISTRY_COALESCE_MS = 250;

/** What the panel renders: one coalesced read-model per refresh. */
export interface AgentRegistrySnapshot {
    /**
     * Live observations (as the sources reported them). Excluded: terminal runs
     * that history already knows — those are the history row's job.
     */
    live: AgentExecution[];
    /** Finished runs inside the completed limit (history + just-finished observations). */
    completed: AgentExecution[];
    /**
     * The authoritative de-duplicated union. View modes and filters are applied
     * to this set at read time; `live`/`completed` are the raw scopes.
     */
    all: AgentExecution[];
    /**
     * Chats the admission rule rejected (§3.7), kept for the "Include
     * conversations" toggle (Phase 7). Never in `live`/`completed`/`all`, never
     * counted by `summaryByMode`, never acknowledged.
     */
    conversations: AgentExecution[];
    /** Facets from the unfiltered union, so a filter never hides its own reset option. */
    facets: AgentFacets;
    /** Header aggregates per mode, computed once per refresh. */
    summaryByMode: Record<AgentViewMode, AgentAggregate>;
    /** ISO timestamp the snapshot was built at. */
    generatedAt: string;
    /** Monotonic snapshot counter (the drawer memoises its one event read per generation). */
    generation: number;
    /** Sources that failed during this refresh — the UI says why a scope is empty. */
    failures: readonly AgentSourceFailure[];
    /**
     * Chats the admission rule rejected inside the activity window (§3.7).
     *
     * The Live empty state quotes it ("14 chats used no tools"), so the reason a
     * scope is empty is explainable without a second query.
     */
    excludedConversations: number;
}

export interface AgentRegistryOptions {
    sources: readonly AgentSource[];
    /** Master switch (`chatwizard.agents.enabled`); false publishes an empty snapshot. */
    isEnabled?: () => boolean;
    /** `chatwizard.agents.activityWindowMinutes` / `.stuckAfterMinutes`, read per refresh. */
    getThresholds?: () => AgentStatusThresholds;
    /** Injected clock (defaults to `new Date()`). */
    now?: () => Date;
    /** Coalescing window in ms; defaults to `DEFAULT_REGISTRY_COALESCE_MS`. */
    coalesceMs?: number;
    log?: (line: string) => void;
}

/** One source's outcome for one collection. */
interface CollectOutcome {
    sourceId: string;
    result?: AgentSourceResult;
    failure?: string;
}

/** Build the published snapshot from a merged union. */
export function buildAgentSnapshot(
    merged: {
        live: AgentExecution[];
        completed: AgentExecution[];
        all: AgentExecution[];
        conversations?: AgentExecution[];
        excludedConversations?: number;
    },
    generatedAt: string,
    generation: number,
    failures: readonly AgentSourceFailure[]
): AgentRegistrySnapshot {
    return {
        live: merged.live,
        completed: merged.completed,
        all: merged.all,
        conversations: merged.conversations ?? [],
        facets: computeFacets(merged.all),
        summaryByMode: summariseByMode(merged.all),
        generatedAt,
        generation,
        failures: [...failures],
        excludedConversations: Math.max(0, Math.floor(merged.excludedConversations ?? 0)),
    };
}

/** The header aggregates for every mode, computed from one union (§3.6: in memory). */
export function summariseByMode(all: readonly AgentExecution[]): Record<AgentViewMode, AgentAggregate> {
    return {
        live: summarise(applyFilter(all, { mode: 'live' }), 'live'),
        completed: summarise(applyFilter(all, { mode: 'completed' }), 'completed'),
        all: summarise(applyFilter(all, { mode: 'all' }), 'all'),
    };
}

/**
 * Apply an acknowledgement to an already-published snapshot (Phase 7).
 *
 * The store is the source of truth, but the grid must not wait for the next
 * collect to stop showing a failure the user just acknowledged. This returns a
 * **new** snapshot with the affected row's flag set and the aggregates
 * recomputed; the requested refresh then reconciles with what the stores read.
 * Pure: the input is never mutated, and nothing is written here.
 */
export function applyAcknowledgement(
    snapshot: AgentRegistrySnapshot,
    executionId: string,
    acknowledged: boolean,
): AgentRegistrySnapshot {
    const patched = (execution: AgentExecution): AgentExecution => {
        if (execution.executionId !== executionId) { return execution; }
        if (execution.conversation === true) { return execution; }
        const next: AgentExecution = { ...execution };
        if (acknowledged) { next.acknowledged = true; } else { delete next.acknowledged; }
        return next;
    };
    const all = snapshot.all.map(patched);
    return {
        ...snapshot,
        live: snapshot.live.map(patched),
        completed: snapshot.completed.map(patched),
        all,
        summaryByMode: summariseByMode(all),
    };
}

/** Keep only well-formed rows; a broken source must not poison the snapshot. */
function normaliseResult(result: AgentSourceResult | undefined): AgentSourceResult {
    if (!result) { return emptySourceResult(); }
    const live = Array.isArray(result.live) ? result.live.filter(isExecution) : [];
    const completed = Array.isArray(result.completed) ? result.completed.filter(isExecution) : [];
    const rawExcluded = result.excludedConversations;
    const excluded = typeof rawExcluded === 'number' && Number.isFinite(rawExcluded)
        ? Math.max(0, Math.floor(rawExcluded))
        : 0;
    // Kept out of the object unless non-zero, so an empty result stays exactly
    // `{ live: [], completed: [] }` for every caller and every test.
    return excluded > 0 ? { live, completed, excludedConversations: excluded } : { live, completed };
}

function isExecution(value: unknown): value is AgentExecution {
    return typeof value === 'object'
        && value !== null
        && typeof (value as AgentExecution).executionId === 'string'
        && (value as AgentExecution).executionId.length > 0;
}

/** Collects every source, coalesces refreshes and publishes snapshots. */
export class AgentRegistry {
    private readonly _options: AgentRegistryOptions;
    private readonly _listeners = new Set<() => void>();
    private readonly _reportedFailures = new Set<string>();
    private _snapshot: AgentRegistrySnapshot;
    private _timer: ReturnType<typeof setTimeout> | undefined;
    private _collecting = false;
    private _followUp = false;
    private _disposed = false;
    /** Collections started (diagnostics + the stale-result guard). */
    private _issued = 0;
    /** Snapshots published (monotonic `generation`). */
    private _generation = 0;
    /** Demands waiting for a snapshot. */
    private _waiters: Array<() => void> = [];
    /** Demands folded into the collection that is running right now. */
    private _cycleWaiters: Array<() => void> = [];

    constructor(options: AgentRegistryOptions) {
        this._options = options;
        this._snapshot = buildAgentSnapshot({ live: [], completed: [], all: [] }, this._safeIsoNow(), 0, []);
    }

    /** How many consumers are observing; 0 means `requestRefresh` is a no-op. */
    get consumerCount(): number {
        return this._listeners.size;
    }

    /** The last published snapshot (`generation` 0 before the first publish). */
    getSnapshot(): AgentRegistrySnapshot {
        return this._snapshot;
    }

    /**
     * Subscribe a consumer. The **first** consumer starts the first collect, so
     * a dashboard that is never opened never pays for one (§3.6). Returns a
     * disposable; the registry never collects spontaneously again once the last
     * consumer leaves.
     */
    onDidChange(listener: () => void): { dispose(): void } {
        if (this._disposed) { return { dispose: () => undefined }; }
        this._listeners.add(listener);
        if (this._listeners.size === 1) {
            void this.refresh('consumer-attached');
        }
        return { dispose: () => { this._listeners.delete(listener); } };
    }

    /**
     * Explicit demand: always collects (the caller is a consumer by asking) and
     * resolves with the snapshot its demand produced. Demands inside the
     * coalescing window share one collection; a demand during an in-flight
     * collection schedules exactly one follow-up.
     */
    refresh(reason: string = 'manual'): Promise<AgentRegistrySnapshot> {
        if (this._disposed) { return Promise.resolve(this._snapshot); }
        const result = new Promise<AgentRegistrySnapshot>((resolve) => {
            this._waiters.push(() => resolve(this._snapshot));
        });
        this._schedule(reason);
        return result;
    }

    /**
     * Automatic demand (an index event, a live write, a settings change). It is
     * dropped while nobody is observing: the read-model's whole job is to serve
     * a consumer, and collecting for no one would re-query the log store on
     * every watcher event (§3.6 "Whole-panel work while hidden = 0").
     */
    requestRefresh(reason: string = 'index'): void {
        if (this._disposed || this._listeners.size === 0) { return; }
        this._schedule(reason);
    }

    /** Stops timers, releases sources, resolves pending demands. Idempotent. */
    dispose(): void {
        if (this._disposed) { return; }
        this._disposed = true;
        this._followUp = false;
        if (this._timer !== undefined) {
            clearTimeout(this._timer);
            this._timer = undefined;
        }
        for (const source of this._options.sources) {
            try {
                source.dispose?.();
            } catch {
                // A source that cannot release is not allowed to break shutdown.
            }
        }
        this._listeners.clear();
        this._resolveAll();
    }


    /* ── Internals ────────────────────────────────────────────────────────── */

    private _now(): Date {
        try {
            return this._options.now?.() ?? new Date();
        } catch {
            return new Date();
        }
    }

    /** ISO for an empty snapshot even when the injected clock is unusable. */
    private _safeIsoNow(): string {
        try {
            return this._now().toISOString();
        } catch {
            return new Date().toISOString();
        }
    }

    private _thresholds(): AgentStatusThresholds {
        try {
            const thresholds = this._options.getThresholds?.();
            if (thresholds) { return thresholds; }
        } catch {
            // Fall back to the documented defaults below.
        }
        return { activityWindowMinutes: 120, stuckAfterMinutes: 10 };
    }

    private _enabled(): boolean {
        try {
            return this._options.isEnabled?.() !== false;
        } catch {
            // A broken setting read must not silently disable the dashboard.
            return true;
        }
    }

    private _schedule(reason: string): void {
        if (this._disposed) { return; }
        if (this._collecting) {
            // Exactly one follow-up for any number of demands during a collect.
            this._followUp = true;
            return;
        }
        if (this._timer !== undefined) { return; }
        const window = this._options.coalesceMs ?? DEFAULT_REGISTRY_COALESCE_MS;
        this._timer = setTimeout(() => {
            this._timer = undefined;
            void this._collect(reason);
        }, Math.max(0, window));
    }

    private async _collect(reason: string): Promise<void> {
        if (this._disposed) {
            this._resolveAll();
            return;
        }
        if (this._collecting) {
            this._followUp = true;
            return;
        }

        this._collecting = true;
        this._cycleWaiters = this._waiters;
        this._waiters = [];
        const waiters = this._cycleWaiters;
        const issued = ++this._issued;

        try {
            const now = this._now();
            if (!this._enabled()) {
                // Master switch off: publish an honest empty state without a query.
                this._publish(buildAgentSnapshot(
                    { live: [], completed: [], all: [] },
                    now.toISOString(),
                    ++this._generation,
                    []
                ));
                return;
            }

            const context: AgentSourceCollectContext = {
                now,
                thresholds: this._thresholds(),
                reason,
            };
            const outcomes = await Promise.all(
                this._options.sources.map((source) => this._collectOne(source, context, issued))
            );
            if (this._disposed || issued !== this._issued) { return; }

            const results: AgentSourceResult[] = [];
            const failures: AgentSourceFailure[] = [];
            for (const outcome of outcomes) {
                if (outcome.result) { results.push(outcome.result); }
                if (outcome.failure) { failures.push({ sourceId: outcome.sourceId, message: outcome.failure }); }
            }

            const merged = mergeAgentScopes(results);
            this._publish(buildAgentSnapshot(merged, now.toISOString(), ++this._generation, failures));
        } catch (error) {
            // The registry itself failing is the one thing worse than a source
            // failing: log it once, keep the last good snapshot.
            this._reportFailure('registry', error);
        } finally {
            this._collecting = false;
            this._cycleWaiters = [];
            for (const resolve of waiters) { resolve(); }
            if (this._followUp && !this._disposed) {
                this._followUp = false;
                this._schedule('follow-up');
            } else {
                this._followUp = false;
            }
        }
    }

    /** Collect one source; never throws, never publishes a superseded result. */
    private async _collectOne(
        source: AgentSource,
        context: AgentSourceCollectContext,
        issued: number
    ): Promise<CollectOutcome> {
        try {
            const collected = await source.collect(context);
            if (this._disposed || issued !== this._issued) { return { sourceId: source.id }; }
            this._reportedFailures.delete(source.id);
            return { sourceId: source.id, result: normaliseResult(collected) };
        } catch (error) {
            return { sourceId: source.id, failure: this._reportFailure(source.id, error) };
        }
    }

    /** One line per broken source, not one per refresh. */
    private _reportFailure(key: string, error: unknown): string {
        const detail = error instanceof Error ? error.message : String(error);
        if (!this._reportedFailures.has(key)) {
            this._reportedFailures.add(key);
            this._options.log?.(`[agents] source "${key}" failed (non-fatal): ${detail}`);
        }
        return detail;
    }

    /** Publish once and notify every consumer once. */
    private _publish(snapshot: AgentRegistrySnapshot): void {
        this._snapshot = snapshot;
        for (const listener of [...this._listeners]) {
            try {
                listener();
            } catch {
                // A consumer's bug must not break the read model.
            }
        }
    }

    private _resolveAll(): void {
        const waiters = [...this._waiters, ...this._cycleWaiters];
        this._waiters = [];
        this._cycleWaiters = [];
        for (const resolve of waiters) { resolve(); }
    }
}
