/**
 * test/unit/agents.historyStore.test.ts
 *
 * Phase 2 — the durable execution history store (R19).
 *
 * The unit-level proof for "history must not depend on the dashboard being
 * open" is the instance-restart test: write with store A, dispose it, open
 * store B on the same file, read the same rows.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import BetterSqlite3 from 'better-sqlite3';
import {
    AGENT_EXECUTIONS_SCHEMA_SQL,
    DEFAULT_HISTORY_MAX_EXECUTIONS,
    HistoryLimits,
    InMemoryAgentExecutionHistoryStore,
    SqliteAgentExecutionHistoryStore,
} from '../../src/agents/agentExecutionHistoryStore';
import { buildExecutions } from '../../src/agents/agentExecutionBuilder';
import { applyFilter } from '../../src/agents/agentFilterEngine';
import { AgentExecution } from '../../src/agents/types';
import { CacheManager } from '../../src/cache/cacheManager';
import { CACHE_SCHEMA_VERSION } from '../../src/cache/schemaVersion';
import { NOW, assistantMessage, makeSession, makeSummary, minutesAgo, userMessage } from '../fixtures/agents/agents';

const context = { now: NOW };

/** A temporary directory per test. */
function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-agent-history-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** A finished, successful execution (the Cline 4.x terminal-record shape). */
function succeeded(id: string, overrides: { endedAgo?: number; model?: string } = {}): AgentExecution {
    const endedAgo = overrides.endedAgo ?? 60;
    const summary = makeSummary({
        id,
        title: `Task ${id}`,
        createdAt: minutesAgo(endedAgo + 30),
        updatedAt: minutesAgo(endedAgo),
        model: overrides.model ?? 'gpt-4o',
    });
    const [execution] = buildExecutions([{
        summary,
        signals: { concluded: true, lastActivityAt: minutesAgo(endedAgo), terminalRecord: 'success' },
    }], context);
    return execution;
}

/** A finished failure. */
function failed(id: string, endedAgo = 30): AgentExecution {
    const summary = makeSummary({
        id,
        title: `Broken ${id}`,
        createdAt: minutesAgo(endedAgo + 30),
        updatedAt: minutesAgo(endedAgo),
    });
    const [execution] = buildExecutions([{
        summary,
        signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(endedAgo) },
    }], context);
    return execution;
}

/** An execution that is still running — never storable. */
function running(id: string): AgentExecution {
    const summary = makeSummary({ id, title: `Running ${id}`, createdAt: minutesAgo(10), updatedAt: minutesAgo(2) });
    const [execution] = buildExecutions([{
        summary,
        signals: { inFlightTool: true, lastActivityAt: minutesAgo(2) },
    }], context);
    return execution;
}

interface Harness {
    dir: string;
    dbPath: string;
    db: BetterSqlite3.Database;
    store: SqliteAgentExecutionHistoryStore;
    logs: string[];
    reopen: (limits?: HistoryLimits) => void;
}

/** A store on a raw SQLite file, reopened in place to prove persistence. */
function harness(): Harness {
    const dir = tmpDir();
    const dbPath = path.join(dir, 'history.db');
    const logs: string[] = [];
    let db = new BetterSqlite3(dbPath);
    let store = new SqliteAgentExecutionHistoryStore({
        database: () => db,
        log: (line) => logs.push(line),
        now: () => new Date(NOW),
    });

    const state: Harness = {
        dir,
        dbPath,
        get db() { return db; },
        get store() { return store; },
        logs,
        reopen(limits?: HistoryLimits) {
            store.dispose();
            db.close();
            db = new BetterSqlite3(dbPath);
            store = new SqliteAgentExecutionHistoryStore({
                database: () => db,
                log: (line) => logs.push(line),
                now: () => new Date(NOW),
                limits: limits ? () => limits : undefined,
            });
        },
    };
    return state;
}

suite('SqliteAgentExecutionHistoryStore — storage contract', () => {
    let h: Harness;

    setup(() => { h = harness(); });

    teardown(() => {
        try { h.store.dispose(); } catch { /* ignore */ }
        try { h.db.close(); } catch { /* ignore */ }
        try { fs.rmSync(h.dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('a terminal execution round-trips through get(), field by field', () => {
        const execution = succeeded('session-a');
        assert.strictEqual(h.store.upsert([execution]), 1);

        const row = h.store.get('session-a');
        assert.ok(row, 'the row must exist');
        assert.strictEqual(row.executionId, execution.executionId);
        assert.strictEqual(row.agentId, execution.agentId);
        assert.strictEqual(row.parentSessionId, execution.parentSessionId);
        assert.strictEqual(row.source, execution.source);
        assert.strictEqual(row.goal, execution.goal);
        assert.strictEqual(row.model, execution.model);
        assert.strictEqual(row.startedAt, execution.startedAt);
        assert.strictEqual(row.endedAt, execution.endedAt);
        assert.strictEqual(row.status, execution.status);
        assert.strictEqual(row.statusBasis, execution.statusBasis);
        assert.strictEqual(row.statusConfidence, execution.statusConfidence);
        assert.strictEqual(row.outcome.kind, 'succeeded');
        assert.strictEqual(row.outcome.basis, execution.outcome.basis);
        assert.strictEqual(row.outcome.confidence, execution.outcome.confidence);
        assert.deepStrictEqual(row.progress, execution.progress);
        assert.deepStrictEqual(row.tokens, execution.tokens);
        assert.strictEqual(row.estimatedCostUsd, execution.estimatedCostUsd);
        assert.deepStrictEqual(row.activity, execution.activity);
        assert.strictEqual(row.attempt, execution.attempt);
        assert.strictEqual(row.agentKind, execution.agentKind);
        assert.strictEqual(row.evidenceGrade, execution.evidenceGrade);
        assert.strictEqual(row.admissionBasis, execution.admissionBasis);
        assert.strictEqual(row.isDemo, false);
    });

    test('filesTouched and the outcome summary survive the round-trip', () => {
        const summary = makeSummary({ id: 'files', createdAt: minutesAgo(120), updatedAt: minutesAgo(60) });
        const session = makeSession(summary, [
            userMessage('edit the parser', minutesAgo(110)),
            assistantMessage([
                { kind: 'fileEdit', operation: 'patch', filePath: 'C:\\ws\\src\\parser.ts' },
            ], minutesAgo(60), 'done'),
        ]);
        const [execution] = buildExecutions([{
            summary,
            messages: session.messages,
            signals: { concluded: true, lastActivityAt: minutesAgo(60), terminalRecord: 'success' },
        }], context);

        h.store.upsert([execution]);
        const row = h.store.get('files');
        assert.deepStrictEqual(row?.filesTouched, ['src/parser.ts']);
        assert.strictEqual(row?.outcome.summary, undefined, 'no artifact text, no summary — never generated');
    });

    test('a second upsert of the same id updates the row instead of duplicating it', () => {
        const execution = succeeded('same-id');
        h.store.upsert([execution]);
        const refined: AgentExecution = { ...execution, goal: 'Renamed goal' };
        assert.strictEqual(h.store.upsert([refined]), 1);

        assert.strictEqual(h.store.count(), 1);
        assert.strictEqual(h.store.get('same-id')?.goal, 'Renamed goal');
    });

    test('re-indexing the same sessions twice does not duplicate rows', () => {
        const first = [succeeded('dup-1'), succeeded('dup-2')];
        h.store.upsert(first);
        h.store.upsert(first);
        assert.strictEqual(h.store.count(), 2);
    });

    test('open, demo and inferred executions are refused', () => {
        const open = running('still-running');
        const demo: AgentExecution = { ...succeeded('demo'), isDemo: true };
        const inferred: AgentExecution = { ...succeeded('mention'), evidenceGrade: 'inferred' };

        assert.strictEqual(h.store.upsert([open, demo, inferred]), 0);
        assert.strictEqual(h.store.count(), 0);
        assert.ok(
            h.logs.some((line) => line.includes('inferred execution(s)')),
            'an inferred delegation is rejected with a logged warning'
        );
    });

    test('list returns newest-first inside the time bound, and honours the limit', () => {
        h.store.upsert([
            succeeded('oldest', { endedAgo: 300 }),
            succeeded('newest', { endedAgo: 10 }),
            succeeded('middle', { endedAgo: 100 }),
        ]);

        assert.deepStrictEqual(
            h.store.list().map((row) => row.executionId),
            ['newest', 'middle', 'oldest']
        );
        assert.deepStrictEqual(
            h.store.list({ limit: 2 }).map((row) => row.executionId),
            ['newest', 'middle']
        );
        assert.deepStrictEqual(
            h.store.list({ from: minutesAgo(100) }).map((row) => row.executionId),
            ['newest', 'middle'],
            'from is inclusive'
        );
        assert.deepStrictEqual(
            h.store.list({ from: minutesAgo(200), to: minutesAgo(50) }).map((row) => row.executionId),
            ['middle']
        );
        assert.deepStrictEqual(h.store.list({ parentSessionId: 'missing' }), []);
    });

    test('a completed execution survives a store reopen (the R19 unit-level proof)', () => {
        h.store.upsert([succeeded('durable'), failed('durable-failure')]);
        const before = h.store.list();

        h.reopen();

        const after = h.store.list();
        assert.strictEqual(after.length, 2);
        assert.deepStrictEqual(after.map((row) => row.executionId), before.map((row) => row.executionId));
        assert.deepStrictEqual(after, before, 'every persisted field is identical after the reopen');
    });


    test('pruning past maxExecutions drops the oldest ended_at rows first', () => {
        h.store.upsert([
            succeeded('keep-newest', { endedAgo: 10 }),
            succeeded('keep-middle', { endedAgo: 20 }),
            succeeded('drop-oldest', { endedAgo: 300 }),
        ]);

        const capped = new SqliteAgentExecutionHistoryStore({
            database: () => h.db,
            log: (line) => h.logs.push(line),
            limits: () => ({ maxExecutions: 2 }),
        });

        assert.strictEqual(capped.prune(), 1);
        assert.deepStrictEqual(capped.list().map((row) => row.executionId), ['keep-newest', 'keep-middle']);
        assert.strictEqual(capped.count(), 2);
    });

    test('retentionDays removes only rows older than the cutoff', () => {
        h.store.upsert([
            succeeded('recent', { endedAgo: 60 }),          // 1 hour ago
            succeeded('stale', { endedAgo: 60 * 48 }),     // 2 days ago
        ]);

        const limited = new SqliteAgentExecutionHistoryStore({
            database: () => h.db,
            log: (line) => h.logs.push(line),
            now: () => new Date(NOW),
            limits: () => ({ retentionDays: 1, maxExecutions: DEFAULT_HISTORY_MAX_EXECUTIONS }),
        });

        assert.strictEqual(limited.prune(), 1);
        assert.deepStrictEqual(limited.list().map((row) => row.executionId), ['recent']);
    });

    test('a maxExecutions of 0 keeps no history (the setting is honoured literally)', () => {
        h.store.upsert([succeeded('gone-a'), succeeded('gone-b')]);
        const limited = new SqliteAgentExecutionHistoryStore({
            database: () => h.db,
            log: (line) => h.logs.push(line),
            limits: () => ({ maxExecutions: 0 }),
        });
        assert.strictEqual(limited.prune(), 2);
        assert.strictEqual(limited.count(), 0);
    });

    test('acknowledgement is joined at read time and never stored as truth', () => {
        h.store.upsert([failed('ack-me')]);
        const acknowledged = new Set<string>(['ack-me']);
        const joined = new SqliteAgentExecutionHistoryStore({
            database: () => h.db,
            isAcknowledged: (id) => acknowledged.has(id),
        });

        const row = joined.get('ack-me');
        assert.strictEqual(row?.acknowledged, true);
        assert.strictEqual(row?.status, 'failed', 'acknowledgement is a scope, not a status');
        assert.strictEqual(
            h.store.get('ack-me')?.acknowledged,
            undefined,
            'the history row itself never claims the acknowledgement'
        );

        // Live loses it; Completed and All keep it (§10.5 E.1).
        const rows = joined.list();
        assert.strictEqual(applyFilter(rows, { mode: 'live' }).length, 0);
        assert.strictEqual(applyFilter(rows, { mode: 'completed' }).length, 1);
        assert.strictEqual(applyFilter(rows, { mode: 'all' }).length, 1);
    });

    test('an acknowledgement join that throws cannot break a history read', () => {
        h.store.upsert([failed('throws')]);
        const joined = new SqliteAgentExecutionHistoryStore({
            database: () => h.db,
            isAcknowledged: () => { throw new Error('sidecar exploded'); },
        });
        assert.strictEqual(joined.list().length, 1);
        assert.strictEqual(joined.get('throws')?.acknowledged, undefined);
    });

    test('remove() deletes rows and reports the count, idempotently', () => {
        h.store.upsert([succeeded('r1'), succeeded('r2')]);
        assert.strictEqual(h.store.remove(['r1', 'missing', '']), 1);
        assert.strictEqual(h.store.remove(['r1']), 0);
        assert.deepStrictEqual(h.store.list().map((row) => row.executionId), ['r2']);
    });


    test('a store without a database degrades to empty with one explanatory line', () => {
        const logs: string[] = [];
        const store = new SqliteAgentExecutionHistoryStore({
            database: () => null,
            log: (line) => logs.push(line),
        });

        assert.strictEqual(store.upsert([succeeded('ignored')]), 0);
        assert.deepStrictEqual(store.list(), []);
        assert.strictEqual(store.get('ignored'), undefined);
        assert.strictEqual(store.count(), 0);
        assert.strictEqual(store.prune(), 0);
        assert.strictEqual(store.remove(['ignored']), 0);
        assert.strictEqual(logs.length, 1, 'exactly one line, not one per call (§9 item 5)');
        assert.ok(logs[0].includes('unavailable'));
    });

    test('a closed connection is reported once and never thrown into the ingest path', () => {
        h.store.upsert([succeeded('before-close')]);
        h.db.close();

        assert.strictEqual(h.store.upsert([succeeded('after-close')]), 0);
        assert.deepStrictEqual(h.store.list(), []);
        assert.ok(h.logs.some((line) => line.includes('non-fatal')), 'the failure is logged, not thrown');
    });
});

suite('InMemoryAgentExecutionHistoryStore — same contract', () => {
    test('upsert / list / get / count / remove behave like the SQLite store', () => {
        const store = new InMemoryAgentExecutionHistoryStore({ now: () => new Date(NOW) });
        store.upsert([succeeded('m-old', { endedAgo: 300 }), succeeded('m-new', { endedAgo: 10 }), running('m-open')]);

        assert.strictEqual(store.count(), 2);
        assert.deepStrictEqual(store.list().map((row) => row.executionId), ['m-new', 'm-old']);
        assert.strictEqual(store.get('m-open'), undefined);
        assert.deepStrictEqual(store.list({ limit: 1 }).map((row) => row.executionId), ['m-new']);

        assert.strictEqual(store.remove(['m-old']), 1);
        assert.strictEqual(store.count(), 1);
    });

    test('pruning and retention match the SQLite implementation', () => {
        const limits: HistoryLimits = { maxExecutions: 2, retentionDays: 1 };
        const store = new InMemoryAgentExecutionHistoryStore({ now: () => new Date(NOW), limits: () => limits });
        store.upsert([
            succeeded('stale', { endedAgo: 60 * 48 }),
            succeeded('keep-a', { endedAgo: 30 }),
            succeeded('keep-b', { endedAgo: 10 }),
        ]);

        // The stale row goes by retention; two rows remain and the cap is two.
        assert.strictEqual(store.prune(), 1);
        assert.deepStrictEqual(store.list().map((row) => row.executionId), ['keep-b', 'keep-a']);
    });

    test('in-memory list matches the SQL bound semantics and ordering', () => {
        const store = new InMemoryAgentExecutionHistoryStore();
        const base = succeeded('b-row');
        store.upsert([base, { ...base, executionId: 'a-row', parentSessionId: 'a-row' }]);

        assert.deepStrictEqual(store.list().map((row) => row.executionId), ['a-row', 'b-row']);
        assert.strictEqual(store.list({ from: 'not-a-date' }).length, 2, 'an unparseable bound is no bound');
        assert.strictEqual(store.list({ parentSessionId: 'a-row' }).length, 1);
    });

    test('a negative cap means "no cap"', () => {
        const store = new InMemoryAgentExecutionHistoryStore({ limits: () => ({ maxExecutions: -1 }) });
        store.upsert([succeeded('neg-a'), succeeded('neg-b')]);
        assert.strictEqual(store.prune(), 0);
        assert.strictEqual(store.count(), 2);
    });

    test('dispose() empties the store and makes every read empty', () => {
        const store = new InMemoryAgentExecutionHistoryStore();
        store.upsert([succeeded('d1')]);
        store.dispose();
        assert.deepStrictEqual(store.list(), []);
        assert.strictEqual(store.count(), 0);
        assert.strictEqual(store.upsert([succeeded('d2')]), 0);
        assert.strictEqual(store.remove(['d1']), 0);
        assert.strictEqual(store.prune(), 0);
        assert.strictEqual(store.get('d1'), undefined);
    });
});


suite('schema migration (v12 → the history table)', () => {
    test('opening an existing cache creates agent_executions and keeps every row', () => {
        const dir = tmpDir();
        let cache: CacheManager | undefined;
        try {
            // 1. A real cache at the current schema, with one session row.
            cache = new CacheManager(dir);
            cache.open();
            const summary = makeSummary({ id: 'legacy-session', title: 'Legacy chat' });
            cache.upsertSessions([makeSession(summary, [
                userMessage('keep me', minutesAgo(30)),
                assistantMessage([], minutesAgo(20), 'kept'),
            ])]);

            // 2. Recreate the pre-v13 state: no history table, version 12.
            cache.database?.exec('DROP TABLE agent_executions; PRAGMA user_version = 12;');
            cache.close();

            // 3. Opening the cache must migrate in place.
            const upgraded = new CacheManager(dir);
            upgraded.open();
            try {
                const version = upgraded.database?.pragma('user_version', { simple: true }) as number;
                assert.strictEqual(version, CACHE_SCHEMA_VERSION);

                const tables = upgraded.database!
                    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                    .all() as { name: string }[];
                const names = tables.map((table) => table.name);
                for (const expected of ['sessions', 'messages', 'tags', 'session_notes', 'agent_executions']) {
                    assert.ok(names.includes(expected), `${expected} must exist after the migration`);
                }

                const kept = upgraded.database!
                    .prepare('SELECT id FROM sessions WHERE id = ?')
                    .get('legacy-session') as { id: string } | undefined;
                assert.strictEqual(kept?.id, 'legacy-session', 'existing cache data survives untouched');

                // The store needs no DDL of its own on a migrated cache.
                const store = new SqliteAgentExecutionHistoryStore({
                    database: () => upgraded.database,
                });
                assert.strictEqual(store.upsert([succeeded('post-migration')]), 1);
                assert.strictEqual(store.count(), 1);
            } finally {
                upgraded.close();
            }
        } finally {
            try { cache?.close(); } catch { /* ignore */ }
            try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
        }
    });

    test('the exported DDL is idempotent, so the store can ensure its own table', () => {
        const dir = tmpDir();
        const db = new BetterSqlite3(path.join(dir, 'bare.db'));
        try {
            db.exec(AGENT_EXECUTIONS_SCHEMA_SQL);
            db.exec(AGENT_EXECUTIONS_SCHEMA_SQL);
            const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
            assert.ok(tables.some((table) => table.name === 'agent_executions'));
            const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[];
            for (const index of ['idx_agent_executions_ended_at', 'idx_agent_executions_session', 'idx_agent_executions_status']) {
                assert.ok(indexes.some((entry) => entry.name === index), `${index} must exist`);
            }
        } finally {
            db.close();
            try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
        }
    });
});


suite('SqliteAgentExecutionHistoryStore — edges', () => {
    let h: Harness;

    setup(() => { h = harness(); });

    teardown(() => {
        try { h.store.dispose(); } catch { /* ignore */ }
        try { h.db.close(); } catch { /* ignore */ }
        try { fs.rmSync(h.dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('upsert([]) is a no-op, not an empty transaction', () => {
        assert.strictEqual(h.store.upsert([]), 0);
        assert.strictEqual(h.store.count(), 0);
    });

    test('rows with the same end time order by id, so the list is deterministic', () => {
        const base = succeeded('b-row');
        h.store.upsert([base, { ...base, executionId: 'a-row', parentSessionId: 'a-row' }]);
        assert.deepStrictEqual(h.store.list().map((row) => row.executionId), ['a-row', 'b-row']);
    });

    test('an unparseable time bound is ignored instead of matching nothing', () => {
        h.store.upsert([succeeded('bound-check')]);
        assert.strictEqual(h.store.list({ from: 'not-a-date', to: 'never' }).length, 1);
    });

    test('a corrupt JSON column reads as empty instead of throwing', () => {
        h.store.upsert([succeeded('corrupt-json')]);
        h.db.prepare("UPDATE agent_executions SET files_touched = 'not json', activity = 'nope' WHERE execution_id = ?")
            .run('corrupt-json');

        const row = h.store.get('corrupt-json');
        assert.strictEqual(row?.filesTouched, undefined);
        assert.deepStrictEqual(row?.activity, []);
    });

    test('dispose() stops reads and writes; the cache still owns the connection', () => {
        h.store.upsert([succeeded('before-dispose')]);
        h.store.dispose();

        assert.deepStrictEqual(h.store.list(), []);
        assert.strictEqual(h.store.get('before-dispose'), undefined);
        assert.strictEqual(h.store.count(), 0);
        assert.strictEqual(h.store.upsert([succeeded('after-dispose')]), 0);
        assert.strictEqual(h.store.prune(), 0);
        assert.strictEqual(h.store.remove(['before-dispose']), 0);

        // The connection is still open — the cache manager's, not ours.
        const stillThere = h.db.prepare('SELECT COUNT(*) AS cnt FROM agent_executions').get() as { cnt: number };
        assert.strictEqual(stillThere.cnt, 1);
    });

    test('a delegated execution round-trips its native identity and ordinal', () => {
        const summary = makeSummary({ id: 'parent-session', createdAt: minutesAgo(120), updatedAt: minutesAgo(60) });
        const [delegated] = buildExecutions([{
            summary,
            signals: { concluded: true, lastActivityAt: minutesAgo(60), terminalRecord: 'success' },
            nativeExecutionId: 'run-7',
            parentExecutionId: 'parent-session',
            agentKind: 'delegated',
            actorName: 'explorer',
            attempt: 2,
        }], context);

        assert.strictEqual(delegated.executionId, 'copilot:parent-session:run-7');
        h.store.upsert([delegated]);

        const row = h.store.get('copilot:parent-session:run-7');
        assert.strictEqual(row?.nativeExecutionId, 'run-7');
        assert.strictEqual(row?.parentExecutionId, 'parent-session');
        assert.strictEqual(row?.agentKind, 'delegated');
        assert.strictEqual(row?.attempt, 2);
        assert.strictEqual(row?.agentId, 'source:copilot#role:explorer');
    });

    test('remove() handles more than the SQLite variable cap in one call', () => {
        const base = succeeded('bulk-0');
        const rows: AgentExecution[] = [];
        for (let index = 0; index < 600; index++) {
            rows.push({
                ...base,
                executionId: `bulk-${index}`,
                parentSessionId: `bulk-${index}`,
                endedAt: new Date(Date.parse(base.endedAt!) + index * 1_000).toISOString(),
            });
        }
        assert.strictEqual(h.store.upsert(rows), 600);
        assert.strictEqual(h.store.remove(rows.map((row) => row.executionId)), 600);
        assert.strictEqual(h.store.count(), 0);
    });

    test('a negative cap means "no cap" (the SQLite implementation too)', () => {
        h.store.upsert([succeeded('neg-sql-a'), succeeded('neg-sql-b')]);
        const uncapped = new SqliteAgentExecutionHistoryStore({
            database: () => h.db,
            limits: () => ({ maxExecutions: -1, retentionDays: -1 }),
        });
        assert.strictEqual(uncapped.prune(), 0);
        assert.strictEqual(uncapped.count(), 2);

        const uncappedMemory = new InMemoryAgentExecutionHistoryStore({ limits: () => ({ maxExecutions: -1 }) });
        uncappedMemory.upsert([succeeded('neg-mem-a'), succeeded('neg-mem-b')]);
        assert.strictEqual(uncappedMemory.prune(), 0);
        assert.strictEqual(uncappedMemory.count(), 2);
    });

    test('acknowledged state, outcome summary and planner steps round-trip', () => {
        const row = succeeded('rich-row', { model: 'mystery-model' });
        assert.strictEqual(row.estimatedCostUsd, undefined, 'an unpriced model has no cost');
        row.acknowledged = true;
        row.progress = { percent: 100, basis: 'native-todo', completedSteps: 3, totalSteps: 3, confidence: 'high' };
        row.outcome = { ...row.outcome, summary: 'All tests pass' };

        h.store.upsert([row]);

        // Without a join predicate the row's own acknowledgement is read back.
        const stored = h.store.get('rich-row');
        assert.strictEqual(stored?.acknowledged, true);
        assert.strictEqual(stored?.estimatedCostUsd, undefined);
        assert.deepStrictEqual(stored?.progress, row.progress);
        assert.strictEqual(stored?.outcome.summary, 'All tests pass');

        // The acknowledgement join overrides the mirror in both directions.
        const joined = new SqliteAgentExecutionHistoryStore({
            database: () => h.db,
            isAcknowledged: () => false,
        });
        assert.strictEqual(joined.get('rich-row')?.acknowledged, undefined);
    });

    test('non-finite limits fall back to the documented defaults', () => {
        h.store.upsert([succeeded('safe')]);
        const limited = new SqliteAgentExecutionHistoryStore({
            database: () => h.db,
            limits: () => ({ maxExecutions: Number.NaN, retentionDays: Number.NaN }),
        });
        assert.strictEqual(limited.prune(), 0);
        assert.strictEqual(limited.count(), 1);
    });
});

