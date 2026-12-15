/**
 * test/unit/agents.sessionSource.test.ts
 *
 * Phase 3 â€” the live adapter's budget and honesty rules: one log query per
 * collect, admission at the boundary (from the persisted flag, never from the
 * events), the activity window, history-only Completed reads and failure
 * isolation.
 */

import * as assert from 'assert';
import { AgentExecution } from '../../src/agents/types';
import {
    HistoryQuery,
    IAgentExecutionHistoryStore,
} from '../../src/agents/agentExecutionHistoryStore';
import {
    AgentSourceConfig,
    DEFAULT_COMPLETED_LIMIT,
    SessionAgentSource,
    SESSION_SOURCE_EVENT_LIMIT,
    thresholdsFromConfig,
    withinActivityWindow,
} from '../../src/agents/sources/sessionAgentSource';
import { LogEvent, LogEventFilter } from '../../src/logs/types';
import { SessionSummary } from '../../src/types/index';
import {
    NOW,
    makeSummary,
    minutesAgo,
    toolCallEvent,
} from '../fixtures/agents/agents';

const THRESHOLDS = { activityWindowMinutes: 120, stuckAfterMinutes: 10 };

function config(overrides: Partial<AgentSourceConfig> = {}): AgentSourceConfig {
    return {
        enabled: true,
        activityWindowMinutes: 120,
        stuckAfterMinutes: 10,
        completedLimit: 200,
        ...overrides,
    };
}

/** A history store that records what the source asked for. */
class StubHistory implements IAgentExecutionHistoryStore {
    readonly queries: HistoryQuery[] = [];
    rows: AgentExecution[] = [];
    failOnList = false;

    upsert(): number { return 0; }
    list(query: HistoryQuery = {}): AgentExecution[] {
        this.queries.push(query);
        if (this.failOnList) { throw new Error('history unavailable'); }
        return [...this.rows];
    }
    get(): AgentExecution | undefined { return undefined; }
    count(): number { return this.rows.length; }
    prune(): number { return 0; }
    remove(): number { return 0; }
    dispose(): void { /* nothing to release */ }
}

/** A history row, so the Completed read has something real to return. */
function completedRow(id: string): AgentExecution {
    return {
        executionId: id,
        agentId: 'source:cline',
        attempt: 1,
        agentKind: 'primary',
        evidenceGrade: 'observed',
        admissionBasis: 'provider-context',
        parentSessionId: id,
        source: 'cline',
        goal: `Finished ${id}`,
        startedAt: minutesAgo(90),
        endedAt: minutesAgo(30),
        status: 'completed',
        statusBasis: 'activity-recency',
        statusConfidence: 'high',
        progress: { percent: 95, basis: 'phase-heuristic', confidence: 'low' },
        tokens: { input: 1, output: 2, total: 3, level: 'green', estimated: true },
        outcome: { kind: 'partial', basis: 'final-message', confidence: 'low' },
        isDemo: false,
        activity: [],
    };
}

interface Stubs {
    readonly events: LogEvent[];
    eventQueries: LogEventFilter[];
    throwOnEvents: boolean;
    activeSessions: string[];
}

function makeSource(
    summaries: SessionSummary[],
    history: StubHistory,
    stubs: Stubs,
    cfg: AgentSourceConfig = config(),
    logs: string[] = []
): SessionAgentSource {
    return new SessionAgentSource({
        getSummaries: () => summaries,
        getEvents: (filter) => {
            stubs.eventQueries.push(filter ?? {});
            if (stubs.throwOnEvents) { throw new Error('log store on fire'); }
            return stubs.events;
        },
        getActiveLiveSessions: () => stubs.activeSessions.map((sessionId) => ({ sessionId })),
        history,
        getConfig: () => cfg,
        log: (line) => logs.push(line),
    });
}

function context(): { now: Date; thresholds: typeof THRESHOLDS } {
    return { now: new Date(NOW), thresholds: THRESHOLDS };
}

suite('SessionAgentSource â€” live scope', () => {
    test('reads the index, queries the log store exactly once and honours the activity window', () => {
        const history = new StubHistory();
        const stubs: Stubs = {
            events: [toolCallEvent(minutesAgo(2), { sessionId: 'active', success: true })],
            eventQueries: [],
            throwOnEvents: false,
            activeSessions: ['active'],
        };
        const source = makeSource([
            makeSummary({ id: 'active', createdAt: minutesAgo(15), updatedAt: minutesAgo(2) }),
            makeSummary({ id: 'quiet', createdAt: minutesAgo(40), updatedAt: minutesAgo(30) }),
            // Outside the 120-minute activity window: not a live candidate.
            makeSummary({ id: 'abandoned', createdAt: minutesAgo(600), updatedAt: minutesAgo(400) }),
        ], history, stubs);

        const result = source.collect(context());

        assert.deepStrictEqual(result.live.map((execution) => execution.executionId), ['active', 'quiet']);
        assert.strictEqual(stubs.eventQueries.length, 1, 'exactly one log query per collect');
        assert.strictEqual(stubs.eventQueries[0].limit, SESSION_SOURCE_EVENT_LIMIT);
        assert.strictEqual(stubs.eventQueries[0].from, new Date(Date.parse(NOW) - 120 * 60_000).toISOString());
        assert.strictEqual(history.queries.length, 1, 'the completed read still happens');

        const active = result.live.find((execution) => execution.executionId === 'active');
        assert.strictEqual(active?.status, 'running');
        assert.strictEqual(active?.isDemo, false);
    });

    test('a long-running session stays in the window because the window is measured on activity', () => {
        const longRunning = makeSummary({ id: 'long', createdAt: minutesAgo(600), updatedAt: minutesAgo(1) });
        assert.strictEqual(withinActivityWindow(longRunning, Date.parse(NOW), 120 * 60_000), true);
        const stale = makeSummary({ id: 'stale', createdAt: minutesAgo(600), updatedAt: minutesAgo(300) });
        assert.strictEqual(withinActivityWindow(stale, Date.parse(NOW), 120 * 60_000), false);
    });

    test('a text-only chat is dropped before the log store is consulted', () => {
        const history = new StubHistory();
        const stubs: Stubs = {
            // Even events proving work cannot admit it: admission reads the flag.
            events: [toolCallEvent(minutesAgo(1), { sessionId: 'chat-only', success: true })],
            eventQueries: [],
            throwOnEvents: false,
            activeSessions: [],
        };
        const source = makeSource([
            makeSummary({ id: 'chat-only', hasActionBlock: false, updatedAt: minutesAgo(1) }),
        ], history, stubs);

        const result = source.collect(context());

        assert.deepStrictEqual(result.live, []);
        assert.strictEqual(stubs.eventQueries.length, 0, 'no candidate â†’ no log query');
    });

    test('rejected conversations are counted for the empty state, inside the window only', () => {
        const history = new StubHistory();
        const stubs: Stubs = { events: [], eventQueries: [], throwOnEvents: false, activeSessions: [] };
        const source = makeSource([
            // Two conversations the admission rule refuses…
            makeSummary({ id: 'talk-1', hasActionBlock: false, updatedAt: minutesAgo(5) }),
            makeSummary({ id: 'talk-2', hasActionBlock: false, updatedAt: minutesAgo(20) }),
            // …and one long outside the 120-minute window: not part of the count.
            makeSummary({ id: 'talk-old', hasActionBlock: false, updatedAt: minutesAgo(600), createdAt: minutesAgo(610) }),
        ], history, stubs);

        const result = source.collect(context());

        assert.deepStrictEqual(result.live, []);
        assert.strictEqual(result.excludedConversations, 2, 'the Live empty state quotes this number');
        assert.strictEqual(stubs.eventQueries.length, 0, 'counting conversations needs no event read');
    });

    test('a source with no conversations reports no count at all', () => {
        const history = new StubHistory();
        const stubs: Stubs = { events: [], eventQueries: [], throwOnEvents: false, activeSessions: [] };
        const source = makeSource([], history, stubs);

        const result = source.collect(context());

        assert.deepStrictEqual(result, { live: [], completed: [] }, 'the empty result keeps its documented shape');
    });

    test('an archived session is history, never a live candidate', () => {
        const history = new StubHistory();
        const stubs: Stubs = { events: [], eventQueries: [], throwOnEvents: false, activeSessions: [] };
        const source = makeSource([
            makeSummary({ id: 'archived', archived: true, updatedAt: minutesAgo(1) }),
        ], history, stubs);

        assert.deepStrictEqual(source.collect(context()).live, []);
        assert.strictEqual(stubs.eventQueries.length, 0);
    });

    test('a session with no events degrades to activity-recency instead of disappearing', () => {
        const history = new StubHistory();
        const stubs: Stubs = { events: [], eventQueries: [], throwOnEvents: false, activeSessions: [] };
        const source = makeSource([
            makeSummary({ id: 'silent', createdAt: minutesAgo(20), updatedAt: minutesAgo(20) }),
        ], history, stubs);

        const [execution] = source.collect(context()).live;
        assert.strictEqual(execution.executionId, 'silent');
        // `updatedAt === createdAt` with no events means "spawned, nothing yet" (§10.2 row 8).
        assert.strictEqual(execution.status, 'queued');
        assert.strictEqual(execution.statusBasis, 'activity-recency');
        assert.strictEqual(execution.statusConfidence, 'low');
    });
});


suite('SessionAgentSource â€” completed scope', () => {
    test('reads history with the configured bounds and limit, never the log store', () => {
        const history = new StubHistory();
        history.rows = [completedRow('done-1')];
        const stubs: Stubs = { events: [], eventQueries: [], throwOnEvents: false, activeSessions: [] };
        const source = makeSource([], history, stubs, config({
            completedLimit: 7,
            from: minutesAgo(600),
            to: NOW,
        }));

        const result = source.collect(context());

        assert.deepStrictEqual(result.completed.map((execution) => execution.executionId), ['done-1']);
        assert.deepStrictEqual(history.queries[0], {
            from: minutesAgo(600),
            to: NOW,
            limit: 7,
        });
        assert.strictEqual(stubs.eventQueries.length, 0);
    });
});

suite('SessionAgentSource â€” failure isolation & the master switch', () => {
    test('a throwing log store is logged once and yields an empty live scope', () => {
        const logs: string[] = [];
        const history = new StubHistory();
        const stubs: Stubs = { events: [], eventQueries: [], throwOnEvents: true, activeSessions: [] };
        const source = makeSource([makeSummary({ updatedAt: minutesAgo(1) })], history, stubs, config(), logs);

        assert.doesNotThrow(() => source.collect(context()));
        assert.doesNotThrow(() => source.collect(context()));
        assert.deepStrictEqual(source.collect(context()).live, []);
        assert.strictEqual(logs.filter((line) => line.includes('log store on fire')).length, 1, 'one line, not one per refresh');
    });

    test('a throwing history store leaves the live scope working', () => {
        const logs: string[] = [];
        const history = new StubHistory();
        history.failOnList = true;
        const stubs: Stubs = {
            events: [toolCallEvent(minutesAgo(1), { sessionId: 'live', success: true })],
            eventQueries: [],
            throwOnEvents: false,
            activeSessions: [],
        };
        const source = makeSource(
            [makeSummary({ id: 'live', createdAt: minutesAgo(5), updatedAt: minutesAgo(1) })],
            history,
            stubs,
            config(),
            logs
        );

        const result = source.collect(context());
        assert.strictEqual(result.live.length, 1);
        assert.deepStrictEqual(result.completed, []);
        assert.strictEqual(logs.filter((line) => line.includes('history unavailable')).length, 1);
    });

    test('the master switch stops every query', () => {
        const history = new StubHistory();
        const stubs: Stubs = { events: [], eventQueries: [], throwOnEvents: false, activeSessions: [] };
        const source = makeSource([makeSummary({ updatedAt: minutesAgo(1) })], history, stubs, config({ enabled: false }));

        assert.deepStrictEqual(source.collect(context()), { live: [], completed: [] });
        assert.strictEqual(stubs.eventQueries.length, 0);
        assert.strictEqual(history.queries.length, 0);
    });
});


suite('SessionAgentSource — defensive paths', () => {
    test('thresholdsFromConfig falls back to the documented defaults for garbage', () => {
        assert.deepStrictEqual(thresholdsFromConfig(config({
            activityWindowMinutes: Number.NaN,
            stuckAfterMinutes: Number.NaN,
        })), { activityWindowMinutes: 120, stuckAfterMinutes: 10 });
        assert.deepStrictEqual(thresholdsFromConfig(config({
            activityWindowMinutes: 30,
            stuckAfterMinutes: 5,
        })), { activityWindowMinutes: 30, stuckAfterMinutes: 5 });
    });

    test('a collect without a clock or thresholds uses the injected ones', () => {
        const history = new StubHistory();
        const stubs: Stubs = { events: [], eventQueries: [], throwOnEvents: false, activeSessions: [] };
        const source = new SessionAgentSource({
            getSummaries: () => [makeSummary({ id: 'fallback', createdAt: minutesAgo(5), updatedAt: minutesAgo(1) })],
            getEvents: (filter) => { stubs.eventQueries.push(filter ?? {}); return []; },
            getActiveLiveSessions: () => [],
            history,
            getConfig: () => config({ activityWindowMinutes: 60 }),
            now: () => new Date(NOW),
        });

        const result = source.collect({} as unknown as Parameters<SessionAgentSource['collect']>[0]);
        assert.strictEqual(result.live.length, 1);
        assert.strictEqual(stubs.eventQueries[0].from, new Date(Date.parse(NOW) - 60 * 60_000).toISOString());
    });

    test('garbage window and limit settings fall back instead of querying nothing', () => {
        const history = new StubHistory();
        const stubs: Stubs = {
            events: [
                toolCallEvent(minutesAgo(2), { sessionId: 'multi', success: true }),
                toolCallEvent(minutesAgo(1), { sessionId: 'multi', success: true }),
                // No session id: unusable here, never a crash.
                { ...toolCallEvent(minutesAgo(1)), sessionId: undefined } as unknown as LogEvent,
            ],
            eventQueries: [],
            throwOnEvents: false,
            activeSessions: [],
        };
        const source = makeSource(
            [makeSummary({ id: 'multi', createdAt: minutesAgo(10), updatedAt: minutesAgo(1) })],
            history,
            stubs,
            config({ activityWindowMinutes: Number.NaN, completedLimit: Number.NaN })
        );

        const result = source.collect(context());
        assert.strictEqual(result.live.length, 1, 'two events for one session produce one card');
        assert.strictEqual(stubs.eventQueries[0].from, new Date(Date.parse(NOW) - 120 * 60_000).toISOString());
        assert.strictEqual(history.queries[0].limit, DEFAULT_COMPLETED_LIMIT);
    });

    test('a non-Error failure is still reported as a readable line', () => {
        const logs: string[] = [];
        const history = new StubHistory();
        const source = new SessionAgentSource({
            getSummaries: () => [makeSummary({ updatedAt: minutesAgo(1) })],
            getEvents: () => { throw 'disk gone'; },
            getActiveLiveSessions: () => [],
            history,
            getConfig: () => config(),
            log: (line) => logs.push(line),
        });

        const result = source.collect(context());
        assert.deepStrictEqual(result.live, []);
        assert.ok(logs.some((line) => line.includes('disk gone')));
    });
});

