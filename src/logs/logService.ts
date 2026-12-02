/**
 * src/logs/logService.ts
 *
 * Phase 1 â€” Facade over the logs subsystem.
 *
 * This is the deliverable API from the work plan:
 *
 *   logService.getEvents({ sessionId, type })
 *
 * It owns the SqlLogEventStore (storage/indexing) and the LogSourceRegistry
 * (source config), exposing a single entry point for the rest of ChatWizard.
 * Events enter through **one** path — `ingestSession(session)` — which projects
 * the Session the session index already parsed; no per-tool adapter reads a chat
 * artifact a second time.
 */

import { Session } from '../types/index';
import { LogEvent, LogEventFilter } from './types';
import {
    ILogEventStore,
    LogEventStore,
    LogStoreStats,
    InMemoryLogEventStore,
    LOG_SCHEMA_VERSION,
    MAX_EVENTS_PER_QUERY,
} from './logEventStore';
import { projectSessionToEvents } from './projectSessionToEvents';
import { createLogger } from '../utils/logger';
import { LogSourceRegistry, LogSourceConfig } from './logSourceRegistry';

export interface ILogService {
    /** Query normalized agent log events (the Phase 1 deliverable). */
    getEvents(filter?: LogEventFilter): LogEvent[];
    /** Persist one normalized event. */
    ingestEvent(event: LogEvent): void;
    /** Persist many normalized events in a single transaction. */
    ingestEvents(events: LogEvent[]): void;
    /** Remove all events attached to a chat session. */
    removeEventsForSession(sessionId: string): number;
    /**
     * Stamp (or refresh) the cached chat title on every stored event of a
     * session and return how many rows were updated.
     *
     * The Commands view labels each session group with the chat title the
     * Sessions view shows. It resolves that live from the session index, but
     * that index only holds the currently-scoped sessions â€” so harvesters call
     * this once per ingested session to keep a durable copy of the title next
     * to the events.
     */
    stampSessionTitle(sessionId: string, title: string | undefined): number;
    /** Remove events parsed from a given source log file. */
    removeBySourcePath(sourcePath: string): number;
    /** Number of stored events that were parsed from a given source file. */
    getEventCountForSource(sourcePath: string): number;
    /**
     * Project one parsed `Session` into `agent_events`.
     *
     * **The single ingest entry point.** Every source goes through it: the
     * session index emits an event when a chat file is read or re-read, the
     * Session it already parsed is handed over, and the Commands view shows a
     * projection of that same Session. There is no second read of the artifact
     * and no second interpretation of its format.
     *
     * Rows previously derived from the same session are dropped first: ids are
     * stable, so an update is an upsert, but a *vanished* block (a pruned turn,
     * a shorter re-parse) must not linger as a ghost row.
     */
    ingestSession(session: Session): { ingested: number; errors: string[] };
    /** Drop every stored event. */
    clear(): void;
    /** Registered log source configs (optionally only enabled ones). */
    getSources(enabledOnly?: boolean): LogSourceConfig[];
    /** Aggregate storage statistics. */
    getStats(): LogStoreStats;
    /** The wrapped store (for callers that need raw access). */
    readonly store: ILogEventStore;
    /** The wrapped source registry. */
    readonly registry: LogSourceRegistry;
    /** True when events are persisted to SQLite (false = in-memory fallback). */
    readonly isPersistent: boolean;
    /**
     * Why the SQLite store could not be used, when the service fell back to
     * the in-memory store. `undefined` for a healthy persistent store.
     */
    readonly storeError?: Error;
    dispose(): void;
}

/** Diagnostics for the logs subsystem (shared "Chat Wizard" output channel). */
const logServiceLog = createLogger().withContext('WatchLogs');

/**
 * LogService â€” owns storage + registry.
 *
 * `storeDir` is the directory where `chatwizard-log-events.db` is created.
 * Pass the same shared cache directory used by the session cache so events
 * survive across IDEs.
 */
export class LogService implements ILogService {
    public readonly store: ILogEventStore;
    public readonly registry: LogSourceRegistry;
    /** Set when the SQLite store could not be opened and memory was used. */
    public readonly storeError?: Error;

    /**
     * @param storeDir Directory that would hold `chatwizard-log-events.db`.
     *
     * The SQLite backend is preferred; if it cannot be opened (missing native
     * binding in the extension dev host / non-VS Code IDE, unwritable cache
     * dir, newer shared schema, â€¦) the service degrades to an in-memory store
     * instead of throwing. Throwing here used to abort the whole watch-logs
     * UI registration (empty panels + "command not found" on refresh).
     */
    constructor(storeDir: string, registry?: LogSourceRegistry) {
        this.registry = registry ?? new LogSourceRegistry();

        const sqliteStore = new LogEventStore(storeDir);
        try {
            sqliteStore.open();
            this.store = sqliteStore;
        } catch (err) {
            try { sqliteStore.close(); } catch { /* ignore partial open */ }
            const reason = err instanceof Error ? err.message : String(err);
            this.storeError = err instanceof Error ? err : new Error(reason);
            const memoryStore = new InMemoryLogEventStore(storeDir, reason);
            memoryStore.open();
            this.store = memoryStore;
        }
    }

    /** True when events survive a restart (SQLite backend in use). */
    get isPersistent(): boolean {
        return this.store.isPersistent;
    }

    /**
     * Query normalized events.
     *
     * Phase 4 hardening: a store that cannot be queried (native binding
     * mismatch, corrupt DB, partially-closed handle, â€¦) degrades to "no events"
     * instead of throwing into a tree provider â€” the panels stay usable and the
     * reason lands in the Chat Wizard output channel.
     */
    getEvents(filter?: LogEventFilter): LogEvent[] {
        try {
            return this.store.getEvents(filter);
        } catch (err) {
            logServiceLog.warn('getEvents failed (returning no events): %s', err);
            return [];
        }
    }

    ingestEvent(event: LogEvent): void {
        this.store.upsertEvent(event);
    }

    ingestEvents(events: LogEvent[]): void {
        this.store.upsertEvents(events);
    }

    removeEventsForSession(sessionId: string): number {
        return this.store.removeEventsForSession(sessionId);
    }

    /**
     * Stamp the cached chat title on every stored event of a session.
     *
     * Cheap no-op when the title is blank or already current (harvesters run
     * this on every upsert), so calling it after each ingest keeps the
     * Commands view labels in sync with the Sessions view without extra IO.
     */
    stampSessionTitle(sessionId: string, title: string | undefined): number {
        const trimmed = title?.trim();
        if (!sessionId || !trimmed) { return 0; }

        let events: LogEvent[];
        try {
            events = this.store.getEvents({ sessionId, limit: MAX_EVENTS_PER_QUERY });
        } catch (err) {
            logServiceLog.warn('stampSessionTitle query failed (skipped): %s', err);
            return 0;
        }

        const updated = events
            .filter((event) => event.sessionTitle !== trimmed)
            .map((event) => ({ ...event, sessionTitle: trimmed }));

        if (updated.length === 0) { return 0; }
        try {
            this.store.upsertEvents(updated);
        } catch (err) {
            logServiceLog.warn('stampSessionTitle write failed (skipped): %s', err);
            return 0;
        }
        return updated.length;
    }

    removeBySourcePath(sourcePath: string): number {
        return this.store.removeBySourcePath(sourcePath);
    }

    getEventCountForSource(sourcePath: string): number {
        return this.store.countBySourcePath(sourcePath);
    }

    /**
     * Project one parsed `Session` into `agent_events`.
     *
     * **The single ingest entry point.** Every source goes through it: the
     * session index emits an event when a chat file is read or re-read, the
     * Session it already parsed is handed over, and the Commands view shows a
     * projection of that same Session — no second read of the artifact and no
     * second interpretation of its format.
     *
     * Rows previously derived from the same session are dropped first: ids are
     * stable, so an update is an upsert, but a *vanished* block (a pruned turn,
     * a shorter re-parse) must not linger as a ghost row. The delete is a single
     * indexed statement, and the insert is one transaction.
     */
    ingestSession(session: Session): { ingested: number; errors: string[] } {
        const events = projectSessionToEvents(session);
        const errors = session.parseErrors ?? [];

        try {
            this.store.removeEventsForSession(session.id);
            if (events.length > 0) {
                this.store.upsertEvents(events);
            }
        } catch (err) {
            logServiceLog.warn('ingestSession write failed (session %s): %s', session.id, err);
            return { ingested: 0, errors: [...errors, err instanceof Error ? err.message : String(err)] };
        }
        return { ingested: events.length, errors };
    }

    clear(): void {
        this.store.clear();
    }

    getSources(enabledOnly = false): LogSourceConfig[] {
        return enabledOnly ? this.registry.enabled() : this.registry.all();
    }

    getStats(): LogStoreStats {
        try {
            return this.store.getStats();
        } catch (err) {
            logServiceLog.warn('getStats failed (reporting empty stats): %s', err);
            return {
                totalEvents: 0,
                byType: {
                    command: 0,
                    fileOperation: 0,
                    diff: 0,
                    toolCall: 0,
                    error: 0,
                    plannerStep: 0,
                },
                tools: [],
                schemaVersion: LOG_SCHEMA_VERSION,
            };
        }
    }

    dispose(): void {
        this.store.close();
    }
}

// Re-export the source-side shapes so callers can import everything from here.
export type { LogSourceConfig, LogFileFormat } from './logSourceRegistry';
