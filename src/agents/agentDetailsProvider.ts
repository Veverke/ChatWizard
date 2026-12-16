/**
 * src/agents/agentDetailsProvider.ts
 *
 * The drawer's **one** data path (work plan Phase 8, §3.6 "Drawer open").
 *
 * Budgets this module exists to keep:
 *  - **0** history queries, ever — the drawer is not a history reader;
 *  - **0** snapshot rebuilds — the execution comes from the snapshot the grid
 *    already renders;
 *  - **exactly one** `getEvents` per `(executionId, snapshotGeneration)`, on
 *    demand, scoped to the parent session and bounded by
 *    `chatwizard.agents.details.eventLimit`;
 *  - **0** additional reads per 1 Hz tick, mode switch or plain refresh at the
 *    same generation.
 *
 * It never throws: a failing log store yields snapshot-only details with
 * `execution`/`resources` marked unavailable and one log line, so a broken
 * store cannot take the drawer (or the grid beside it) down.
 *
 * No `vscode` import: the store, the registry and the clock are injected.
 */

import { LogEvent, LogEventFilter } from '../logs/types';
import { buildAgentDetails, DEFAULT_AGENT_DETAILS_EVENT_LIMIT, detailsEventLimit } from './agentDetailsModel';
import { AgentDetails, AgentExecution } from './types';

/** The drawer asks for one execution's details. */
export interface IAgentDetailsProvider {
    getDetails(executionId: string): AgentDetails | undefined;
    dispose(): void;
}

/** The snapshot the provider resolves executions from (0 queries). */
export interface AgentDetailsSnapshot {
    generation: number;
    live?: AgentExecution[];
    completed?: AgentExecution[];
    all?: AgentExecution[];
    conversations?: AgentExecution[];
}

/** The snapshot source: `AgentRegistry` satisfies it structurally. */
export interface AgentDetailsSnapshotSource {
    getSnapshot(): AgentDetailsSnapshot;
}

/** The one read the drawer performs. `LogService` satisfies this structurally. */
export interface AgentDetailsLogSource {
    getEvents(filter?: LogEventFilter): LogEvent[];
}

export interface AgentDetailsProviderDeps {
    /** `AgentRegistry` (or a test double): the grid's own read model. */
    readModel: AgentDetailsSnapshotSource;
    /** `LogService`: the one scoped read per open. Never the history store. */
    logSource: AgentDetailsLogSource;
    /** `chatwizard.agents.details.eventLimit`, read per open (untrusted value). */
    eventLimit?: () => unknown;
    /** Injected clock — the drawer's elapsed value is computed from it. */
    now?: () => Date;
    /** Bounded LRU size (default 20, §5.2). */
    maxEntries?: number;
    log?: (line: string) => void;
}

/** The LRU bound the plan names. */
export const DEFAULT_AGENT_DETAILS_MEMO_ENTRIES = 20;

/** Find one execution in the published snapshot (all, live, completed, conversations). */
export function findExecution(
    snapshot: AgentDetailsSnapshot | undefined,
    executionId: string,
): AgentExecution | undefined {
    const groups: Array<readonly AgentExecution[] | undefined> = [
        snapshot?.all,
        snapshot?.live,
        snapshot?.completed,
        snapshot?.conversations,
    ];
    for (const group of groups) {
        if (!Array.isArray(group)) { continue; }
        const found = group.find((execution) => execution?.executionId === executionId);
        if (found) { return found; }
    }
    return undefined;
}

/**
 * Snapshot lookup → one bounded `getEvents` → `buildAgentDetails`, memoised by
 * `(executionId, snapshotGeneration)`.
 */
export class SessionAgentDetailsProvider implements IAgentDetailsProvider {
    private readonly _deps: AgentDetailsProviderDeps;
    private readonly _memo = new Map<string, AgentDetails>();
    private readonly _maxEntries: number;
    private _disposed = false;

    constructor(deps: AgentDetailsProviderDeps) {
        this._deps = deps;
        const configured = deps.maxEntries;
        this._maxEntries = typeof configured === 'number' && Number.isFinite(configured) && configured > 0
            ? Math.floor(configured)
            : DEFAULT_AGENT_DETAILS_MEMO_ENTRIES;
    }

    /** How many entries the bound currently holds (leak guards read this). */
    get memoSize(): number {
        return this._memo.size;
    }

    getDetails(executionId: string): AgentDetails | undefined {
        if (this._disposed) { return undefined; }
        if (typeof executionId !== 'string' || executionId.trim().length === 0) { return undefined; }
        try {
            return this._resolve(executionId.trim());
        } catch (error) {
            // Last line of defence: a drawer must never throw into the message loop.
            this._log(`details could not be built for ${executionId}: ${String(error)}`);
            return undefined;
        }
    }

    dispose(): void {
        if (this._disposed) { return; }
        this._disposed = true;
        this._memo.clear();
    }

    /* ── Internals ────────────────────────────────────────────────────────── */

    private _resolve(executionId: string): AgentDetails | undefined {
        const snapshot = this._readSnapshot();
        const execution = findExecution(snapshot, executionId);
        // Unknown id: 0 reads, no drawer (G.5 "never describes a card that is not in the grid").
        if (!execution) { return undefined; }

        const generation = typeof snapshot?.generation === 'number' ? snapshot.generation : 0;
        const key = `${executionId}@${generation}`;
        const cached = this._memo.get(key);
        if (cached) {
            // Touch: a hit makes the entry the most recently used one.
            this._memo.delete(key);
            this._memo.set(key, cached);
            return cached;
        }

        const eventLimit = detailsEventLimit(this._readLimit());
        const events = this._readEvents(execution, eventLimit);
        const details = buildAgentDetails(execution, events, this._now(), { eventLimit });
        this._remember(key, details);
        return details;
    }

    private _readSnapshot(): AgentDetailsSnapshot | undefined {
        try {
            return this._deps.readModel.getSnapshot();
        } catch (error) {
            this._log(`snapshot unavailable: ${String(error)}`);
            return undefined;
        }
    }

    /** Exactly one scoped read — or `undefined` when the store failed. */
    private _readEvents(execution: AgentExecution, eventLimit: number): LogEvent[] | undefined {
        const filter: LogEventFilter = {
            // The log store's filter is singular (`sessionId`); the plan's
            // `sessionIds: [parentSessionId]` is this one value.
            sessionId: execution.parentSessionId,
            from: execution.startedAt,
            limit: eventLimit,
        };
        try {
            const events = this._deps.logSource.getEvents(filter);
            return Array.isArray(events) ? events : [];
        } catch (error) {
            this._log(`event detail unavailable for ${execution.executionId} — ${String(error)}`);
            return undefined;
        }
    }

    private _readLimit(): unknown {
        try {
            return this._deps.eventLimit?.() ?? DEFAULT_AGENT_DETAILS_EVENT_LIMIT;
        } catch {
            return DEFAULT_AGENT_DETAILS_EVENT_LIMIT;
        }
    }

    private _now(): Date {
        try {
            const value = this._deps.now?.();
            return value instanceof Date ? value : new Date();
        } catch {
            return new Date();
        }
    }

    /** Insert and evict beyond the bound — an unbounded detail cache is a defect. */
    private _remember(key: string, details: AgentDetails): void {
        this._memo.delete(key);
        this._memo.set(key, details);
        while (this._memo.size > this._maxEntries) {
            const oldest = this._memo.keys().next();
            if (oldest.done) { return; }
            this._memo.delete(oldest.value);
        }
    }

    private _log(line: string): void {
        this._deps.log?.(`[agents] details: ${line}`);
    }
}

/** The factory the extension wires. */
export function sessionAgentDetailsProvider(deps: AgentDetailsProviderDeps): SessionAgentDetailsProvider {
    return new SessionAgentDetailsProvider(deps);
}