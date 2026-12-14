/**
 * src/agents/agentHistoryIngest.ts
 *
 * The ingest hook (work plan Phase 2, R19): on a coalesced index change, build
 * executions for the changed sessions and persist the **terminal** ones.
 *
 * This is what makes history independent of the dashboard. The panel is never
 * created during indexing, so a history written by the panel would only exist
 * for sessions the user happened to look at — and would be lost the moment the
 * panel closed. Instead the watcher/index pipeline (the only thing that *always*
 * runs) feeds this subscriber, exactly once per quiet window.
 *
 * Failure isolation is part of the contract: this subscriber runs inside the
 * watcher's debounce callback, where no caller can catch a throw, so a failing
 * store is logged once and swallowed — a history problem is never a chat
 * problem (Phase 2 "The ingest hook must not block indexing").
 */

import { Session, SessionSummary } from '../types/index';
import { buildExecutions, DEFAULT_AGENT_THRESHOLDS } from './agentExecutionBuilder';
import { AgentStatusThresholds } from './agentStatusClassifier';
import {
    DEFAULT_HISTORY_MAX_EXECUTIONS,
    IAgentExecutionHistoryStore,
} from './agentExecutionHistoryStore';
import { AgentExecution } from './types';

/** How long index events are coalesced before one batch write (§3.6). */
export const HISTORY_COALESCE_MS = 250;

export interface AgentHistoryIngestOptions {
    store: IAgentExecutionHistoryStore;
    /**
     * `toSummary` — injected so `src/agents/**` never imports the session index
     * (the index already imports the admission rule from this folder).
     */
    summarise: (session: Session) => SessionSummary;
    /** Injected clock (status/outcome derivation is time-dependent). */
    now?: () => Date;
    /** Live thresholds (`chatwizard.agents.*`, Phase 3 settings). */
    thresholds?: () => AgentStatusThresholds;
    /**
     * `chatwizard.agents.enabled` — the master switch. When it is off nothing is
     * queued and nothing is written (§5.4), so an opted-out user pays no writes.
     * A throwing getter fails open: a broken setting must not silently stop
     * history.
     */
    enabled?: () => boolean;
    /** Live cap (`chatwizard.agents.history.maxExecutions`). */
    maxExecutions?: () => number;
    /** Coalescing window in ms; defaults to `HISTORY_COALESCE_MS`. */
    coalesceMs?: number;
    /** Sink for the one-line diagnostics (the extension's output channel). */
    log?: (line: string) => void;
}

export class AgentHistoryIngest {
    private readonly _options: AgentHistoryIngestOptions;
    private readonly _pending = new Map<string, Session>();
    private _timer: ReturnType<typeof setTimeout> | undefined;
    private _disposed = false;
    private _failureReported = false;

    constructor(options: AgentHistoryIngestOptions) {
        this._options = options;
    }

    /** Sessions waiting for the next coalesced flush (diagnostics and tests). */
    get pendingCount(): number {
        return this._pending.size;
    }

    /** Queue sessions from one index event. The latest version of an id wins. */
    submit(sessions: readonly Session[]): void {
        if (this._disposed || sessions.length === 0) { return; }
        if (!this._isEnabled()) { return; }
        for (const session of sessions) {
            if (session && typeof session.id === 'string' && session.id.length > 0) {
                this._pending.set(session.id, session);
            }
        }
        this._schedule();
    }

    /**
     * Build and persist the queued sessions now.
     *
     * Returns the number of history rows written (tests use it; the watcher
     * ignores it). Never throws.
     */
    flush(): number {
        this._clearTimer();
        if (this._disposed) { return 0; }

        const sessions = [...this._pending.values()];
        this._pending.clear();
        if (sessions.length === 0) { return 0; }
        // The switch may have been turned off while this batch was queued.
        if (!this._isEnabled()) { return 0; }

        try {
            const now = (this._options.now ?? (() => new Date()))();
            const executions = buildExecutions(
                sessions.map((session) => ({
                    summary: this._options.summarise(session),
                    messages: session.messages,
                })),
                { now, thresholds: this._options.thresholds?.() ?? DEFAULT_AGENT_THRESHOLDS }
            );

            const terminal: AgentExecution[] = [];
            const reopened: string[] = [];
            for (const execution of executions) {
                if (execution.isDemo) { continue; }
                if (execution.endedAt !== undefined) {
                    terminal.push(execution);
                } else {
                    // The same session kept writing after we persisted it as
                    // finished: the Completed view must not keep that card.
                    reopened.push(execution.executionId);
                }
            }

            const written = terminal.length > 0 ? this._options.store.upsert(terminal) : 0;
            if (reopened.length > 0) { this._options.store.remove(reopened); }
            if (written > 0) { this._pruneIfNeeded(); }
            this._failureReported = false;
            return written;
        } catch (error) {
            if (!this._failureReported) {
                this._failureReported = true;
                const detail = error instanceof Error ? error.message : String(error);
                this._options.log?.(`[agents] history ingest failed (non-fatal): ${detail}`);
            }
            return 0;
        }
    }

    /**
     * Drops anything still queued: those sessions are re-ingested from the
     * cache on the next start, and writing during deactivation would race the
     * cache's own close.
     */
    dispose(): void {
        this._disposed = true;
        this._clearTimer();
        this._pending.clear();
    }

    /* ── Internals ────────────────────────────────────────────────────────── */

    /** True unless the master switch was explicitly turned off. */
    private _isEnabled(): boolean {
        try {
            return this._options.enabled?.() !== false;
        } catch {
            // Fail open: a broken setting must not silently stop history.
            return true;
        }
    }

    private _schedule(): void {
        if (this._timer !== undefined) { return; }
        const window = this._options.coalesceMs ?? HISTORY_COALESCE_MS;
        this._timer = setTimeout(() => {
            this._timer = undefined;
            this.flush();
        }, Math.max(0, window));
    }

    private _clearTimer(): void {
        if (this._timer === undefined) { return; }
        clearTimeout(this._timer);
        this._timer = undefined;
    }

    /**
     * Enforce the cap after a batch that wrote rows (§3.6). A COUNT per batch is
     * cheap next to the batch write itself, and pruning only runs when the cap
     * is actually exceeded.
     */
    private _pruneIfNeeded(): void {
        const max = this._options.maxExecutions?.() ?? DEFAULT_HISTORY_MAX_EXECUTIONS;
        if (!Number.isFinite(max)) { return; }
        if (this._options.store.count() <= max) { return; }
        const removed = this._options.store.prune();
        if (removed > 0) {
            this._options.log?.(`[agents] history pruned ${removed} execution(s) — cap ${Math.floor(max)}`);
        }
    }
}

