/**
 * src/agents/sources/sessionAgentSource.ts
 *
 * The real-data adapter (work plan Phase 3): live executions derived from the
 * session index + **one** log query + `LiveSessionTracker`; completed
 * executions read from the durable history store — never from the log store,
 * never by hydrating a session body.
 *
 * Every dependency is injected (`getSummaries`, `getEvents`,
 * `getActiveLiveSessions`, `history`, `acknowledgements`, `getConfig`,
 * `now`), so this module imports no `vscode` and no `SessionIndex`, and the
 * tests can assert the budgets on stubs instead of by timing (§10.4).
 *
 * Admission happens **at the boundary**, from the summary's persisted
 * `hasActionBlock` flag (§3.7) — never from the event projection: a busy store
 * caps at 5 000 newest rows, which would make an old admitted chat look like a
 * conversation.
 */

import { LogEvent, LogEventFilter } from '../../logs/types';
import { SessionSummary } from '../../types/index';
import { admit } from '../agentAdmission';
import { buildExecutions, DEFAULT_AGENT_THRESHOLDS } from '../agentExecutionBuilder';
import { IAgentExecutionHistoryStore } from '../agentExecutionHistoryStore';
import { capabilityFor } from '../agentSourceCapabilities';
import { AgentStatusThresholds } from '../agentStatusClassifier';
import { AgentExecution } from '../types';
import { emptySourceResult, mergeAgentScopes, AgentSource, AgentSourceCollectContext, AgentSourceResult } from './agentSource';

/** `LogService.getEvents` row cap (§3.6; the store's own maximum). */
export const SESSION_SOURCE_EVENT_LIMIT = 5_000;

/** `chatwizard.agents.activityWindowMinutes` default (§5.4). */
export const DEFAULT_ACTIVITY_WINDOW_MINUTES = 120;

/** `chatwizard.agents.stuckAfterMinutes` default (§5.4). */
export const DEFAULT_STUCK_AFTER_MINUTES = 10;

/**
 * Completed rows loaded per refresh. The setting arrives in Phase 5
 * (`chatwizard.agents.completedLimit`); until then the source uses this default.
 */
export const DEFAULT_COMPLETED_LIMIT = 200;

/** The knobs the wiring site injects (`chatwizard.agents.*`). */
export interface AgentSourceConfig {
    /** Master switch — when false nothing is derived and nothing is queried. */
    enabled: boolean;
    activityWindowMinutes: number;
    stuckAfterMinutes: number;
    /** How many completed rows one collect loads. */
    completedLimit: number;
    /** Optional inclusive bounds on `endedAt` (the Completed view's time filter, Phase 7). */
    from?: string;
    to?: string;
}

/**
 * Upper bound on the conversations one collect keeps for the "Include
 * conversations" toggle (Phase 7). They are cheap (summary-only, no action
 * blocks) but a bound keeps a pathological index from bloating the snapshot.
 */
export const MAX_COLLECTED_CONVERSATIONS = 100;


/** The acknowledgement lookup the source joins onto live rows. */
export interface AgentAcknowledgementLookup {
    isAcknowledged(executionId: string): boolean;
}

/** A live-session entry, structurally identical to `LiveSessionTracker.getActive()`. */
export interface ActiveLiveSession {
    sessionId: string;
}

export interface SessionAgentSourceOptions {
    /** `SessionIndex.getAllSummaries()` — summaries only, never `get()` (§3.6). */
    getSummaries: () => readonly SessionSummary[];
    /** `LogService.getEvents` — called at most once per collect. */
    getEvents: (filter?: LogEventFilter) => readonly LogEvent[];
    /** `LiveSessionTracker.getActive()` — which files the watcher just wrote. */
    getActiveLiveSessions: (windowMs?: number) => readonly ActiveLiveSession[];
    /** Durable terminal history (Phase 2). */
    history: IAgentExecutionHistoryStore;
    /** Join acknowledgements onto live failures (Phase 2's store, narrow view). */
    acknowledgements?: AgentAcknowledgementLookup;
    /** Read at collect time, so a settings change needs no reload. */
    getConfig: () => AgentSourceConfig;
    /** Injected clock (defaults to `new Date()`); tests pin it. */
    now?: () => Date;
    log?: (line: string) => void;
}


/** Minutes → milliseconds, clamping garbage to the default. */
function windowMsOf(minutes: number | undefined, fallback: number): number {
    const value = typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? minutes : fallback;
    return Math.round(value * 60_000);
}

/** A history limit, clamped to a sane range. */
function completedLimitOf(limit: number | undefined): number {
    if (typeof limit !== 'number' || !Number.isFinite(limit)) { return DEFAULT_COMPLETED_LIMIT; }
    return Math.max(0, Math.floor(limit));
}

/**
 * Is this session inside the activity window?
 *
 * The window is measured on the **activity**, not the session's age
 * (Phase 1 decision 1): a two-hour-old agent still writing is live, and an
 * ancient session whose timestamps are unreadable is exactly the
 * low-confidence `idle` row §10.5 E.1 keeps in Live — so an unparseable
 * timestamp is included rather than silently dropped.
 */
export function withinActivityWindow(summary: SessionSummary, nowMs: number, windowMs: number): boolean {
    const updated = Date.parse(summary.updatedAt);
    const created = Date.parse(summary.createdAt);
    const cutoff = nowMs - windowMs;
    if (!Number.isFinite(updated)) { return true; }
    if (updated >= cutoff) { return true; }
    return Number.isFinite(created) && created >= cutoff;
}

/** Group the one event read by session; events without a session id are unusable here. */
function groupBySession(events: readonly LogEvent[]): Map<string, LogEvent[]> {
    const bySession = new Map<string, LogEvent[]>();
    for (const event of events) {
        if (!event || typeof event.sessionId !== 'string' || event.sessionId.length === 0) { continue; }
        const bucket = bySession.get(event.sessionId);
        if (bucket) {
            bucket.push(event);
        } else {
            bySession.set(event.sessionId, [event]);
        }
    }
    return bySession;
}

/** Thresholds from the injected config, with the documented defaults. */
export function thresholdsFromConfig(config: AgentSourceConfig): AgentStatusThresholds {
    return {
        activityWindowMinutes: typeof config.activityWindowMinutes === 'number' && Number.isFinite(config.activityWindowMinutes)
            ? config.activityWindowMinutes
            : DEFAULT_AGENT_THRESHOLDS.activityWindowMinutes,
        stuckAfterMinutes: typeof config.stuckAfterMinutes === 'number' && Number.isFinite(config.stuckAfterMinutes)
            ? config.stuckAfterMinutes
            : DEFAULT_AGENT_THRESHOLDS.stuckAfterMinutes,
    };
}


/** Live + completed executions from the index, the log store and history. */
export class SessionAgentSource implements AgentSource {
    readonly id = 'session';

    private readonly _options: SessionAgentSourceOptions;
    private readonly _reported = new Set<string>();

    constructor(options: SessionAgentSourceOptions) {
        this._options = options;
    }

    collect(context: AgentSourceCollectContext): AgentSourceResult {
        const config = this._options.getConfig();
        if (!config.enabled) { return emptySourceResult(); }

        const now = context.now ?? this._options.now?.() ?? new Date();
        const thresholds = context.thresholds ?? thresholdsFromConfig(config);
        const windowMs = windowMsOf(config.activityWindowMinutes, DEFAULT_ACTIVITY_WINDOW_MINUTES);

        // Merge once here so the two scopes this source reports are already
        // de-duplicated: a finished chat whose clean conclusion the event
        // projection cannot see is the history row's card, not a stale
        // "running" observation (see `mergeAgentScopes`).
        const live = this._collectLive(now, windowMs, thresholds);
        const merged = mergeAgentScopes([{
            live: live.executions,
            completed: this._collectCompleted(config),
            conversations: live.conversations,
            excludedConversations: live.excludedConversations,
        }]);
        const result: AgentSourceResult = { live: merged.live, completed: merged.completed };
        if ((merged.excludedConversations ?? 0) > 0) {
            result.excludedConversations = merged.excludedConversations;
        }
        // Present only when non-empty, so a result with no conversations keeps
        // the documented `{ live, completed }` shape every caller relies on.
        if ((merged.conversations?.length ?? 0) > 0) {
            result.conversations = merged.conversations;
        }
        return result;
    }

    /* ── Live: index + one event read + tracker ───────────────────────────── */

    private _collectLive(
        now: Date,
        windowMs: number,
        thresholds: AgentStatusThresholds
    ): { executions: AgentSourceResult['live']; conversations: AgentExecution[]; excludedConversations: number } {
        try {
            const nowMs = now.getTime();
            const candidates: SessionSummary[] = [];
            const conversationCandidates: SessionSummary[] = [];
            let excludedConversations = 0;
            for (const summary of this._options.getSummaries()) {
                if (!summary || typeof summary.id !== 'string' || summary.id.length === 0) { continue; }
                // An archived session's source file is gone; it belongs to history.
                if (summary.archived === true) { continue; }
                // Admission first: the persisted flag decides, the log store never does.
                const admission = admit({ hasActionBlock: summary.hasActionBlock }, capabilityFor(summary.source));
                if (!admission.admitted) {
                    // Counted for the Live empty state ("14 chats used no tools"),
                    // and never for a source the artifact cannot describe at all.
                    if (admission.basis === 'conversation' && withinActivityWindow(summary, nowMs, windowMs)) {
                        excludedConversations++;
                        // Kept for the "Include conversations" toggle (Phase 7):
                        // the same collect, no second query.
                        if (conversationCandidates.length < MAX_COLLECTED_CONVERSATIONS) {
                            conversationCandidates.push(summary);
                        }
                    }
                    continue;
                }
                if (!withinActivityWindow(summary, nowMs, windowMs)) { continue; }
                candidates.push(summary);
            }
            if (candidates.length === 0 && conversationCandidates.length === 0) {
                return { executions: [], conversations: [], excludedConversations };
            }

            // Conversations are built through the same engine (so the card's
            // wording, tokens and honesty markers are identical), flagged so no
            // aggregate, scope or acknowledgement ever treats them as a run. No
            // events are read for them: a conversation has no action blocks by
            // definition, so there is nothing an event scan could add — and a
            // collect that finds only conversations must cost zero log queries.
            const buildConversations = (): AgentExecution[] => conversationCandidates.length === 0
                ? []
                : buildExecutions(
                    conversationCandidates.map((summary) => ({ summary, conversation: true })),
                    { now, thresholds },
                );

            if (candidates.length === 0) {
                this._reported.delete('live');
                return { executions: [], conversations: buildConversations(), excludedConversations };
            }

            // Exactly one log query per collect (§3.6), bounded to the window.
            const windowStart = new Date(nowMs - windowMs).toISOString();
            const events = this._options.getEvents({ from: windowStart, limit: SESSION_SOURCE_EVENT_LIMIT });
            const bySession = groupBySession(events);
            const activeSessions = new Set(
                this._options.getActiveLiveSessions(windowMs).map((entry) => entry.sessionId)
            );

            const executions = buildExecutions(
                candidates.map((summary) => ({
                    summary,
                    events: bySession.get(summary.id),
                    isLive: activeSessions.has(summary.id),
                    acknowledged: this._options.acknowledgements?.isAcknowledged(summary.id) === true,
                })),
                { now, thresholds }
            );

            this._reported.delete('live');
            return { executions, conversations: buildConversations(), excludedConversations };
        } catch (error) {
            this._reportFailure('live', error);
            return { executions: [], conversations: [], excludedConversations: 0 };
        }
    }

    /* ── Completed: history only, no log scan ─────────────────────────────── */

    private _collectCompleted(config: AgentSourceConfig): AgentSourceResult['completed'] {
        try {
            const rows = this._options.history.list({
                from: config.from,
                to: config.to,
                limit: completedLimitOf(config.completedLimit),
            });
            this._reported.delete('completed');
            return [...rows];
        } catch (error) {
            this._reportFailure('completed', error);
            return [];
        }
    }

    /* ── Failure isolation ────────────────────────────────────────────────── */

    /** One line per broken path, not one per refresh. */
    private _reportFailure(scope: string, error: unknown): void {
        if (this._reported.has(scope)) { return; }
        this._reported.add(scope);
        const detail = error instanceof Error ? error.message : String(error);
        this._options.log?.(`[agents] ${scope} source failed (non-fatal): ${detail}`);
    }
}
