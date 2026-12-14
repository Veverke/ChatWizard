/**
 * src/agents/agentExecutionHistoryStore.ts
 *
 * Durable execution history (work plan Phase 2, R19 / §5.2).
 *
 * The Completed view must survive a closed panel, a window reload and a full
 * VS Code restart, so history is written at **ingest time** by the watcher /
 * index pipeline — never by the panel. Two properties make that possible:
 *
 *  1. **Terminal only.** A row that says `running` forever after a crash would
 *     be a lie in the Completed view, and live state is cheap to recompute.
 *  2. **Idempotent.** `execution_id` is the provider composite, so re-parsing a
 *     session updates its row (goal rename, refined outcome) instead of
 *     inserting a duplicate.
 *
 * Storage is SQLite on the **existing cache database**: the `CacheManager`
 * already owns that file handle, and opening a second connection to the same
 * file would buy a write lock per batch for nothing (§5.2). The handle is
 * injected as a provider (`database()`), so this module needs no `vscode` and
 * no knowledge of where the cache lives.
 *
 * No row is ever invented: a demo execution, an open execution and an
 * `inferred` delegation are all refused here (§3.7, Phase 2 "Identity").
 */

import type BetterSqlite3 from 'better-sqlite3';
import { SessionSource } from '../types/index';
import { tokenLevel } from './agentTokenMeter';
import {
    AgentConfidence,
    AgentEvidenceGrade,
    AgentExecution,
    AgentOutcome,
    AgentOutcomeBasis,
    AgentOutcomeKind,
    AgentProgress,
    AgentProgressBasis,
    AgentProgressConfidence,
    AgentStatus,
    AgentStatusBasis,
} from './types';

/* ── Public contract ──────────────────────────────────────────────────────── */

/**
 * Which history rows a caller wants.
 *
 * The bounds are inclusive and apply to `endedAt` (Completed is ordered by when
 * work finished, not started). `limit` is applied after ordering, newest first.
 */
export interface HistoryQuery {
    /** Inclusive lower bound on `endedAt` (ISO). */
    from?: string;
    /** Inclusive upper bound on `endedAt` (ISO). */
    to?: string;
    /** Restrict to one parent session. */
    parentSessionId?: string;
    /** Row cap, newest first. `undefined`/`0` means "no cap". */
    limit?: number;
}

/** Retention knobs (`chatwizard.agents.history.*`), read on every prune. */
export interface HistoryLimits {
    /** Hard cap on stored executions; the oldest `endedAt` rows go first. */
    maxExecutions?: number;
    /** Optional age cap in days; `0` disables it. */
    retentionDays?: number;
}

/** Default `chatwizard.agents.history.maxExecutions` (§5.4). */
export const DEFAULT_HISTORY_MAX_EXECUTIONS = 5_000;

export interface IAgentExecutionHistoryStore {
    /** Insert or update terminal executions. Returns the number of rows written. */
    upsert(rows: readonly AgentExecution[]): number;
    /** Newest-first rows inside the query's bounds. */
    list(query?: HistoryQuery): AgentExecution[];
    /** One row by `executionId`, or `undefined`. */
    get(id: string): AgentExecution | undefined;
    /** Total stored rows. */
    count(): number;
    /** Enforce `maxExecutions` / `retentionDays`. Returns the number of rows removed. */
    prune(): number;
    /**
     * Delete rows by id. Needed when a previously terminal execution is resumed
     * (the same session keeps writing): the Completed view must not keep a
     * finished card for work that is running again.
     */
    remove(ids: readonly string[]): number;
    dispose(): void;
}

/* ── Schema (shared with the cache database's migration path) ─────────────── */

/**
 * `agent_executions` — every column the Addition's persistence list names,
 * plus the fields `AgentExecution` cannot be reconstructed without
 * (`status_confidence`, the progress step counts, the outcome confidence and
 * the activity buckets).
 *
 * `CREATE TABLE IF NOT EXISTS` keeps this additive: an existing cache is
 * upgraded in place and every other table (sessions, tags, notes, folders,
 * removed turns) survives untouched.
 */
export const AGENT_EXECUTIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_executions (
    execution_id        TEXT PRIMARY KEY,
    agent_id            TEXT NOT NULL,
    agent_kind          TEXT NOT NULL,
    evidence_grade      TEXT NOT NULL,
    admission_basis     TEXT NOT NULL,
    native_execution_id TEXT,
    parent_execution_id TEXT,
    attempt             INTEGER NOT NULL DEFAULT 1,
    parent_session_id   TEXT NOT NULL,
    source              TEXT NOT NULL,
    goal                TEXT NOT NULL,
    model               TEXT,
    started_at          TEXT NOT NULL,
    last_activity_at    TEXT,
    ended_at            TEXT NOT NULL,
    status              TEXT NOT NULL,
    status_basis        TEXT NOT NULL,
    status_confidence   TEXT NOT NULL,
    progress_percent    REAL,
    progress_basis      TEXT NOT NULL,
    progress_completed_steps INTEGER,
    progress_total_steps     INTEGER,
    progress_confidence      TEXT NOT NULL,
    outcome_kind        TEXT NOT NULL,
    outcome_basis       TEXT NOT NULL,
    outcome_confidence  TEXT NOT NULL,
    outcome_summary     TEXT,
    tokens_input        INTEGER NOT NULL DEFAULT 0,
    tokens_output       INTEGER NOT NULL DEFAULT 0,
    tokens_estimated    INTEGER NOT NULL DEFAULT 0,
    cost_usd            REAL,
    files_touched       TEXT,
    activity            TEXT NOT NULL DEFAULT '[]',
    acknowledged        INTEGER NOT NULL DEFAULT 0,
    is_demo             INTEGER NOT NULL DEFAULT 0,
    updated_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_executions_ended_at ON agent_executions(ended_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_executions_session  ON agent_executions(parent_session_id);
CREATE INDEX IF NOT EXISTS idx_agent_executions_status   ON agent_executions(status);
`;

/* ── Row shape ────────────────────────────────────────────────────────────── */

export interface DbAgentExecutionRow {
    execution_id: string;
    agent_id: string;
    agent_kind: string;
    evidence_grade: string;
    admission_basis: string;
    native_execution_id: string | null;
    parent_execution_id: string | null;
    attempt: number;
    parent_session_id: string;
    source: string;
    goal: string;
    model: string | null;
    started_at: string;
    last_activity_at: string | null;
    ended_at: string;
    status: string;
    status_basis: string;
    status_confidence: string;
    progress_percent: number | null;
    progress_basis: string;
    progress_completed_steps: number | null;
    progress_total_steps: number | null;
    progress_confidence: string;
    outcome_kind: string;
    outcome_basis: string;
    outcome_confidence: string;
    outcome_summary: string | null;
    tokens_input: number;
    tokens_output: number;
    tokens_estimated: number;
    cost_usd: number | null;
    files_touched: string | null;
    activity: string;
    acknowledged: number;
    is_demo: number;
    updated_at: string;
}

/* ── Shared helpers ───────────────────────────────────────────────────────── */

/** Why a candidate was refused — logged once per batch, never thrown (§3.7). */
export function rejectReason(execution: AgentExecution): 'open' | 'demo' | 'inferred' | undefined {
    if (execution.isDemo) { return 'demo'; }
    if (execution.evidenceGrade === 'inferred') { return 'inferred'; }
    if (execution.endedAt === undefined) { return 'open'; }
    return undefined;
}

/** Newest-first by `endedAt`, then by id so the order is total and stable. */
export function compareHistoryRows(a: AgentExecution, b: AgentExecution): number {
    const aEnd = Date.parse(a.endedAt ?? '');
    const bEnd = Date.parse(b.endedAt ?? '');
    if (Number.isFinite(aEnd) && Number.isFinite(bEnd) && aEnd !== bEnd) { return bEnd - aEnd; }
    return a.executionId.localeCompare(b.executionId);
}

/** Apply the query's bounds to an in-memory row (same semantics as the SQL). */
function matchesQuery(execution: AgentExecution, query: HistoryQuery): boolean {
    if (execution.endedAt === undefined) { return false; }
    if (query.parentSessionId && execution.parentSessionId !== query.parentSessionId) { return false; }
    if (query.from) {
        const from = Date.parse(query.from);
        if (Number.isFinite(from) && Date.parse(execution.endedAt) < from) { return false; }
    }
    if (query.to) {
        const to = Date.parse(query.to);
        if (Number.isFinite(to) && Date.parse(execution.endedAt) > to) { return false; }
    }
    return true;
}

/** Defensive copy so a caller can never mutate a stored row through the array. */
function copyExecution(execution: AgentExecution): AgentExecution {
    const copy: AgentExecution = {
        ...execution,
        progress: { ...execution.progress },
        tokens: { ...execution.tokens },
        outcome: { ...execution.outcome },
        activity: [...execution.activity],
    };
    if (execution.filesTouched) { copy.filesTouched = [...execution.filesTouched]; }
    return copy;
}

/** Parse a JSON column, tolerating a hand-edited or older database. */
function parseJson<T>(raw: string | null, fallback: T): T {
    if (!raw) { return fallback; }
    try {
        return JSON.parse(raw) as T;
    } catch {
        return fallback;
    }
}


/* ── SQLite implementation ────────────────────────────────────────────────── */

export interface SqliteAgentExecutionHistoryOptions {
    /**
     * The open cache connection.
     *
     * A provider because the cache opens before this store is constructed and
     * closes after it is disposed; `null` means "SQLite unavailable", in which
     * case history degrades to empty with one explanatory log line (§9 item 5).
     */
    database: () => BetterSqlite3.Database | null;
    /**
     * Read-time acknowledgement join. The acknowledgement store owns that
     * state, so history never becomes a second source of truth.
     */
    isAcknowledged?: (executionId: string) => boolean;
    /** Live retention limits (the settings can change while the extension runs). */
    limits?: () => HistoryLimits;
    /** Injected clock for `updated_at`. */
    now?: () => Date;
    /** Sink for the one-line diagnostics (the extension's output channel). */
    log?: (line: string) => void;
}

const UPSERT_SQL = `
INSERT INTO agent_executions (
    execution_id, agent_id, agent_kind, evidence_grade, admission_basis,
    native_execution_id, parent_execution_id, attempt, parent_session_id, source,
    goal, model, started_at, last_activity_at, ended_at, status, status_basis,
    status_confidence, progress_percent, progress_basis, progress_completed_steps,
    progress_total_steps, progress_confidence, outcome_kind, outcome_basis,
    outcome_confidence, outcome_summary, tokens_input, tokens_output,
    tokens_estimated, cost_usd, files_touched, activity, acknowledged, is_demo,
    updated_at
) VALUES (
    @executionId, @agentId, @agentKind, @evidenceGrade, @admissionBasis,
    @nativeExecutionId, @parentExecutionId, @attempt, @parentSessionId, @source,
    @goal, @model, @startedAt, @lastActivityAt, @endedAt, @status, @statusBasis,
    @statusConfidence, @progressPercent, @progressBasis, @progressCompletedSteps,
    @progressTotalSteps, @progressConfidence, @outcomeKind, @outcomeBasis,
    @outcomeConfidence, @outcomeSummary, @tokensInput, @tokensOutput,
    @tokensEstimated, @costUsd, @filesTouched, @activity, @acknowledged, @isDemo,
    @updatedAt
)
ON CONFLICT(execution_id) DO UPDATE SET
    agent_id = excluded.agent_id,
    agent_kind = excluded.agent_kind,
    evidence_grade = excluded.evidence_grade,
    admission_basis = excluded.admission_basis,
    native_execution_id = excluded.native_execution_id,
    parent_execution_id = excluded.parent_execution_id,
    attempt = excluded.attempt,
    parent_session_id = excluded.parent_session_id,
    source = excluded.source,
    goal = excluded.goal,
    model = excluded.model,
    started_at = excluded.started_at,
    last_activity_at = excluded.last_activity_at,
    ended_at = excluded.ended_at,
    status = excluded.status,
    status_basis = excluded.status_basis,
    status_confidence = excluded.status_confidence,
    progress_percent = excluded.progress_percent,
    progress_basis = excluded.progress_basis,
    progress_completed_steps = excluded.progress_completed_steps,
    progress_total_steps = excluded.progress_total_steps,
    progress_confidence = excluded.progress_confidence,
    outcome_kind = excluded.outcome_kind,
    outcome_basis = excluded.outcome_basis,
    outcome_confidence = excluded.outcome_confidence,
    outcome_summary = excluded.outcome_summary,
    tokens_input = excluded.tokens_input,
    tokens_output = excluded.tokens_output,
    tokens_estimated = excluded.tokens_estimated,
    cost_usd = excluded.cost_usd,
    files_touched = excluded.files_touched,
    activity = excluded.activity,
    acknowledged = excluded.acknowledged,
    is_demo = excluded.is_demo,
    updated_at = excluded.updated_at
`;

/** SQLite-backed history on the shared cache connection. */
export class SqliteAgentExecutionHistoryStore implements IAgentExecutionHistoryStore {
    private readonly _database: () => BetterSqlite3.Database | null;
    private readonly _isAcknowledged?: (executionId: string) => boolean;
    private readonly _limits?: () => HistoryLimits;
    private readonly _now: () => Date;
    private readonly _log?: (line: string) => void;

    /** Prepared statements, keyed by SQL (`list()` builds its SQL from the query). */
    private readonly _statements = new Map<string, BetterSqlite3.Statement>();
    private _schemaReady = false;
    private _disposed = false;
    private _reportedNoDatabase = false;

    constructor(options: SqliteAgentExecutionHistoryOptions) {
        this._database = options.database;
        this._isAcknowledged = options.isAcknowledged;
        this._limits = options.limits;
        this._now = options.now ?? (() => new Date());
        this._log = options.log;
    }


    /* ── Public API ───────────────────────────────────────────────────────── */

    upsert(rows: readonly AgentExecution[]): number {
        if (rows.length === 0) { return 0; }

        const storable: AgentExecution[] = [];
        let refusedInferred = 0;
        for (const row of rows) {
            const reason = rejectReason(row);
            if (reason === undefined) {
                storable.push(row);
            } else if (reason === 'inferred') {
                refusedInferred++;
            }
        }
        if (refusedInferred > 0) {
            this._log?.(
                `[agents] history: ignored ${refusedInferred} inferred execution(s) — ` +
                'a mention has no durable identity (§3.7)'
            );
        }
        // Only terminal, non-demo, identified rows are persisted. Anything else
        // is a contract outcome rather than a failure, so it is not logged.
        if (storable.length === 0) { return 0; }

        const db = this._openDatabase();
        if (!db) { return 0; }

        try {
            const statement = this._statement(UPSERT_SQL);
            const updatedAt = this._now().toISOString();
            const write = db.transaction((batch: readonly AgentExecution[]): number => {
                let written = 0;
                for (const execution of batch) {
                    statement.run(toRowValues(execution, updatedAt));
                    written++;
                }
                return written;
            });
            return write(storable);
        } catch (error) {
            this._fail('upsert', error);
            return 0;
        }
    }

    list(query: HistoryQuery = {}): AgentExecution[] {
        const db = this._openDatabase();
        if (!db) { return []; }

        // A bound that is not a parseable date is "no bound" — the in-memory
        // implementation reads it the same way, so the two can never diverge.
        const from = query.from && Number.isFinite(Date.parse(query.from)) ? query.from : undefined;
        const to = query.to && Number.isFinite(Date.parse(query.to)) ? query.to : undefined;

        const clauses: string[] = ['ended_at IS NOT NULL'];
        const params: unknown[] = [];
        if (query.parentSessionId) {
            clauses.push('parent_session_id = ?');
            params.push(query.parentSessionId);
        }
        if (from) {
            clauses.push('ended_at >= ?');
            params.push(from);
        }
        if (to) {
            clauses.push('ended_at <= ?');
            params.push(to);
        }
        const limit = typeof query.limit === 'number' && query.limit > 0 ? Math.floor(query.limit) : undefined;
        const sql =
            'SELECT * FROM agent_executions WHERE ' + clauses.join(' AND ') +
            ' ORDER BY ended_at DESC, execution_id ASC' +
            (limit === undefined ? '' : ' LIMIT ?');
        if (limit !== undefined) { params.push(limit); }

        try {
            const rows = (params.length > 0
                ? this._statement(sql).all(...params)
                : this._statement(sql).all()) as DbAgentExecutionRow[];
            return rows.map((row) => this._toExecution(row));
        } catch (error) {
            this._fail('list', error);
            return [];
        }
    }

    get(id: string): AgentExecution | undefined {
        if (!id) { return undefined; }
        const db = this._openDatabase();
        if (!db) { return undefined; }
        try {
            const row = this._statement('SELECT * FROM agent_executions WHERE execution_id = ?')
                .get(id) as DbAgentExecutionRow | undefined;
            return row ? this._toExecution(row) : undefined;
        } catch (error) {
            this._fail('get', error);
            return undefined;
        }
    }

    count(): number {
        const db = this._openDatabase();
        if (!db) { return 0; }
        try {
            const row = this._statement('SELECT COUNT(*) AS cnt FROM agent_executions')
                .get() as { cnt: number } | undefined;
            return row?.cnt ?? 0;
        } catch (error) {
            this._fail('count', error);
            return 0;
        }
    }


    prune(): number {
        const db = this._openDatabase();
        if (!db) { return 0; }

        const limits = this._limits?.() ?? {};
        const retentionDays = Number.isFinite(limits.retentionDays) ? (limits.retentionDays ?? 0) : 0;
        const maxExecutions = Number.isFinite(limits.maxExecutions)
            ? Math.floor(limits.maxExecutions ?? DEFAULT_HISTORY_MAX_EXECUTIONS)
            : DEFAULT_HISTORY_MAX_EXECUTIONS;

        let removed = 0;
        try {
            if (retentionDays > 0) {
                const cutoff = new Date(this._now().getTime() - retentionDays * 86_400_000).toISOString();
                removed += this._statement('DELETE FROM agent_executions WHERE ended_at < ?')
                    .run(cutoff).changes;
            }
            if (maxExecutions >= 0) {
                removed += this._statement(`
                    DELETE FROM agent_executions WHERE execution_id NOT IN (
                        SELECT execution_id FROM agent_executions
                        ORDER BY ended_at DESC, execution_id ASC
                        LIMIT ?
                    )`).run(maxExecutions).changes;
            }
        } catch (error) {
            this._fail('prune', error);
        }
        return removed;
    }

    remove(ids: readonly string[]): number {
        const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
        if (unique.length === 0) { return 0; }
        const db = this._openDatabase();
        if (!db) { return 0; }

        let removed = 0;
        try {
            // SQLite's default variable cap is 999; 500 keeps the batch safe and
            // still makes a typical coalesced refresh a single transaction.
            for (let start = 0; start < unique.length; start += 500) {
                const chunk = unique.slice(start, start + 500);
                const placeholders = chunk.map(() => '?').join(', ');
                const sql = `DELETE FROM agent_executions WHERE execution_id IN (${placeholders})`;
                const run = db.transaction((): number => this._statement(sql).run(...chunk).changes);
                removed += run();
            }
        } catch (error) {
            this._fail('remove', error);
        }
        return removed;
    }

    /**
     * Does **not** close the connection: the cache manager owns it and closes it
     * with the extension. Disposing only releases this store's statements.
     */
    dispose(): void {
        this._disposed = true;
        this._statements.clear();
    }

    /* ── Internals ────────────────────────────────────────────────────────── */

    /** The connection, with the schema ensured once, or `null` when unavailable. */
    private _openDatabase(): BetterSqlite3.Database | null {
        if (this._disposed) { return null; }
        const db = this._database();
        if (!db) {
            if (!this._reportedNoDatabase) {
                this._reportedNoDatabase = true;
                this._log?.(
                    '[agents] execution history is unavailable (no SQLite cache) — ' +
                    'the Completed view starts empty; nothing is faked (§9 item 5)'
                );
            }
            return null;
        }
        if (!this._schemaReady) {
            try {
                db.exec(AGENT_EXECUTIONS_SCHEMA_SQL);
                this._schemaReady = true;
            } catch (error) {
                this._fail('schema', error);
            }
        }
        return db;
    }

    /** Prepare once per SQL text; the statement set is tiny (one per query shape). */
    private _statement(sql: string): BetterSqlite3.Statement {
        const cached = this._statements.get(sql);
        if (cached) { return cached; }
        const db = this._database();
        if (!db) { throw new Error('agent execution history: no database'); }
        const statement = db.prepare(sql);
        this._statements.set(sql, statement);
        return statement;
    }


    /** Map a row to the domain type, applying the acknowledgement join. */
    private _toExecution(row: DbAgentExecutionRow): AgentExecution {
        const outcome: AgentOutcome = {
            kind: row.outcome_kind as AgentOutcomeKind,
            basis: row.outcome_basis as AgentOutcomeBasis,
            confidence: row.outcome_confidence === 'high' ? 'high' : 'low',
        };
        if (row.outcome_summary) { outcome.summary = row.outcome_summary; }

        const progress: AgentProgress = {
            percent: row.progress_percent ?? null,
            basis: row.progress_basis as AgentProgressBasis,
            confidence: row.progress_confidence as AgentProgressConfidence,
        };
        if (row.progress_completed_steps !== null) { progress.completedSteps = row.progress_completed_steps; }
        if (row.progress_total_steps !== null) { progress.totalSteps = row.progress_total_steps; }

        const total = row.tokens_input + row.tokens_output;
        const execution: AgentExecution = {
            executionId: row.execution_id,
            agentId: row.agent_id,
            attempt: row.attempt,
            agentKind: row.agent_kind === 'delegated' ? 'delegated' : 'primary',
            evidenceGrade: row.evidence_grade as AgentEvidenceGrade,
            admissionBasis: row.admission_basis as AgentExecution['admissionBasis'],
            parentSessionId: row.parent_session_id,
            source: row.source as SessionSource,
            goal: row.goal,
            startedAt: row.started_at,
            endedAt: row.ended_at,
            status: row.status as AgentStatus,
            statusBasis: row.status_basis as AgentStatusBasis,
            statusConfidence: row.status_confidence as AgentConfidence,
            progress,
            tokens: {
                input: row.tokens_input,
                output: row.tokens_output,
                total,
                level: tokenLevel(total),
                estimated: row.tokens_estimated === 1,
            },
            outcome,
            isDemo: row.is_demo === 1,
            activity: parseJson<number[]>(row.activity, []),
        };

        if (row.native_execution_id) { execution.nativeExecutionId = row.native_execution_id; }
        if (row.parent_execution_id) { execution.parentExecutionId = row.parent_execution_id; }
        if (row.model) { execution.model = row.model; }
        if (row.last_activity_at) { execution.lastActivityAt = row.last_activity_at; }
        if (row.cost_usd !== null) { execution.estimatedCostUsd = row.cost_usd; }
        const files: string[] = parseJson<string[]>(row.files_touched, []);
        if (files.length > 0) { execution.filesTouched = files; }

        const acknowledged = this._isAcknowledged
            ? this._safeAcknowledged(row.execution_id)
            : row.acknowledged === 1;
        if (acknowledged) { execution.acknowledged = true; }

        return execution;
    }

    /** The acknowledgement store must never be able to break a history read. */
    private _safeAcknowledged(id: string): boolean {
        try {
            return this._isAcknowledged?.(id) === true;
        } catch {
            return false;
        }
    }

    /** Log one explanatory line and drop the statements (the DB may be closed). */
    private _fail(operation: string, error: unknown): void {
        this._statements.clear();
        const detail = error instanceof Error ? error.message : String(error);
        this._log?.(`[agents] history ${operation} failed (non-fatal): ${detail}`);
    }
}

/* ── Row mapping ──────────────────────────────────────────────────────────── */

/** `AgentExecution` → the flat bind object `UPSERT_SQL` expects. */
function toRowValues(execution: AgentExecution, updatedAt: string) {
    return {
        executionId: execution.executionId,
        agentId: execution.agentId,
        agentKind: execution.agentKind,
        evidenceGrade: execution.evidenceGrade,
        admissionBasis: execution.admissionBasis,
        nativeExecutionId: execution.nativeExecutionId ?? null,
        parentExecutionId: execution.parentExecutionId ?? null,
        attempt: execution.attempt,
        parentSessionId: execution.parentSessionId,
        source: execution.source,
        goal: execution.goal,
        model: execution.model ?? null,
        startedAt: execution.startedAt,
        lastActivityAt: execution.lastActivityAt ?? null,
        endedAt: execution.endedAt ?? '',
        status: execution.status,
        statusBasis: execution.statusBasis,
        statusConfidence: execution.statusConfidence,
        progressPercent: execution.progress.percent,
        progressBasis: execution.progress.basis,
        progressCompletedSteps: execution.progress.completedSteps ?? null,
        progressTotalSteps: execution.progress.totalSteps ?? null,
        progressConfidence: execution.progress.confidence,
        outcomeKind: execution.outcome.kind,
        outcomeBasis: execution.outcome.basis,
        outcomeConfidence: execution.outcome.confidence,
        outcomeSummary: execution.outcome.summary ?? null,
        tokensInput: execution.tokens.input,
        tokensOutput: execution.tokens.output,
        tokensEstimated: execution.tokens.estimated ? 1 : 0,
        costUsd: execution.estimatedCostUsd ?? null,
        filesTouched: execution.filesTouched && execution.filesTouched.length > 0
            ? JSON.stringify(execution.filesTouched)
            : null,
        activity: JSON.stringify(execution.activity ?? []),
        acknowledged: execution.acknowledged === true ? 1 : 0,
        isDemo: execution.isDemo ? 1 : 0,
        updatedAt,
    };
}


/* ── In-memory implementation (unit / E2E parity) ─────────────────────────── */

export interface InMemoryHistoryOptions {
    limits?: () => HistoryLimits;
    isAcknowledged?: (executionId: string) => boolean;
    now?: () => Date;
    log?: (line: string) => void;
}

/**
 * The identical contract without SQLite, for tests that exercise the ingest
 * hook, the pruning cascade and the Completed query in a plain Node process.
 */
export class InMemoryAgentExecutionHistoryStore implements IAgentExecutionHistoryStore {
    private readonly _rows = new Map<string, AgentExecution>();
    private readonly _limits?: () => HistoryLimits;
    private readonly _isAcknowledged?: (executionId: string) => boolean;
    private readonly _now: () => Date;
    private readonly _log?: (line: string) => void;
    private _disposed = false;

    constructor(options: InMemoryHistoryOptions = {}) {
        this._limits = options.limits;
        this._isAcknowledged = options.isAcknowledged;
        this._now = options.now ?? (() => new Date());
        this._log = options.log;
    }

    upsert(rows: readonly AgentExecution[]): number {
        if (this._disposed) { return 0; }
        let written = 0;
        let inferred = 0;
        for (const row of rows) {
            const reason = rejectReason(row);
            if (reason === 'inferred') { inferred++; continue; }
            if (reason !== undefined) { continue; }
            this._rows.set(row.executionId, copyExecution(row));
            written++;
        }
        if (inferred > 0) {
            this._log?.(
                `[agents] history: ignored ${inferred} inferred execution(s) — ` +
                'a mention has no durable identity (§3.7)'
            );
        }
        return written;
    }

    list(query: HistoryQuery = {}): AgentExecution[] {
        if (this._disposed) { return []; }
        const matched = [...this._rows.values()]
            .filter((execution) => matchesQuery(execution, query))
            .sort(compareHistoryRows);
        const limit = typeof query.limit === 'number' && query.limit > 0 ? Math.floor(query.limit) : undefined;
        const rows = limit === undefined ? matched : matched.slice(0, limit);
        return rows.map((execution) => this._materialise(execution));
    }

    get(id: string): AgentExecution | undefined {
        if (this._disposed || !id) { return undefined; }
        const row = this._rows.get(id);
        return row ? this._materialise(row) : undefined;
    }

    count(): number {
        return this._disposed ? 0 : this._rows.size;
    }

    prune(): number {
        if (this._disposed) { return 0; }
        const limits = this._limits?.() ?? {};
        const retentionDays = limits.retentionDays ?? 0;
        const maxExecutions = limits.maxExecutions ?? DEFAULT_HISTORY_MAX_EXECUTIONS;
        let removed = 0;

        if (retentionDays > 0) {
            const cutoff = this._now().getTime() - retentionDays * 86_400_000;
            for (const [id, row] of [...this._rows]) {
                const ended = Date.parse(row.endedAt ?? '');
                if (Number.isFinite(ended) && ended < cutoff) {
                    this._rows.delete(id);
                    removed++;
                }
            }
        }

        // A negative cap means "no cap", matching the SQLite implementation
        // (the setting's minimum is 0, so this is a guard, not a feature).
        if (maxExecutions >= 0) {
            const ordered = [...this._rows.values()].sort(compareHistoryRows);
            for (const row of ordered.slice(Math.max(maxExecutions, 0))) {
                this._rows.delete(row.executionId);
                removed++;
            }
        }
        return removed;
    }

    remove(ids: readonly string[]): number {
        if (this._disposed) { return 0; }
        let removed = 0;
        for (const id of new Set(ids)) {
            if (this._rows.delete(id)) { removed++; }
        }
        return removed;
    }

    dispose(): void {
        this._disposed = true;
        this._rows.clear();
    }

    private _materialise(row: AgentExecution): AgentExecution {
        const copy = copyExecution(row);
        if (this._isAcknowledged) {
            try {
                if (this._isAcknowledged(row.executionId)) {
                    copy.acknowledged = true;
                } else {
                    delete copy.acknowledged;
                }
            } catch {
                // The join is advisory; never break a read over it.
            }
        }
        return copy;
    }
}

