// test/e2e/analyticsAggregate.e2e.test.ts
//
// End-to-end regression suite for the shared analytics aggregate (audit HP-4).
//
// The finding: Analytics, the Analytics side-bar view and Model Usage each
// recomputed the *same* roll-ups over the *whole* history whenever anything
// changed - and the Analytics path did it by hydrating every session body
// (`getAllSummaries().map(get)`) first. A rescan, an import or a live append
// therefore cost several independent O(N) passes over the same data, growing
// with the user's history.
//
// The fix is `AnalyticsService`: one incrementally maintained aggregate that all
// of those surfaces read. The regression risk of a change like that is *not*
// that the extension throws - it is that a number silently moves, that an
// incremental update drifts from the index, or that "shared" turns back into
// "computed once per reader". So this suite asserts, over a REAL `SessionIndex`:
//
//   1. the numbers are identical to the engine that produced them before
//      (`computeAnalytics()` / `computeModelUsage()`), which stays in the tree,
//   2. incremental updates (`upsert`, `remove`, `batch`, retention, a sidecar
//      title, a live append) always agree with the same engine run over the
//      index as it is,
//   3. a burst of changes costs ONE aggregation, not one per change and not one
//      per reader,
//   4. a live append patches the mirror instead of rebuilding it (and a bulk
//      change re-mirrors it exactly once),
//   5. the counts no longer need a message body (only `topTerms` does), and a
//      repeated read re-uses the cached result,
//   6. the real surfaces (the Analytics editor tab, the Analytics side-bar view
//      and the Model Usage view) read the one shared instance.

import * as assert from 'assert';
import { SessionIndex } from '../../src/index/sessionIndex';
import { AnalyticsService, analyticsServiceFor } from '../../src/analytics/analyticsService';
import { computeAnalytics, AnalyticsData, SessionMetrics } from '../../src/analytics/analyticsEngine';
import { computeModelUsage } from '../../src/analytics/modelUsageEngine';
import { countTokens } from '../../src/analytics/tokenCounter';
import { AnalyticsPanel } from '../../src/analytics/analyticsPanel';
import { AnalyticsViewProvider } from '../../src/analytics/analyticsViewProvider';
import { ModelUsageViewProvider } from '../../src/analytics/modelUsageViewProvider';
import { SidecarMetadataStore } from '../../src/index/sidecarMetadataStore';
import { Message, Session, SessionMetadata, SessionSource } from '../../src/types/index';

// ── Fixtures ────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const SOURCES: SessionSource[] = ['copilot', 'claude', 'cline', 'cursor', 'windsurf', 'roocode'];
const MODELS = ['gpt-4o', 'claude-sonnet-4', 'gemini-2.5-pro', undefined];
const WORKSPACES = ['c:/src/alpha', 'c:/src/beta', '/home/dev/gamma'];

function msg(id: string, role: 'user' | 'assistant', content: string): Message {
    return { id, role, content, codeBlocks: [] };
}

/**
 * A session with two user turns and two assistant turns, so both the prompt
 * count and the token estimate are non-trivial, spread over models, sources,
 * workspaces and days.
 */
function makeSession(i: number, overrides: Partial<Session> = {}): Session {
    const day = 1 + (i % 28);
    const updatedAt = `2026-03-${String(day).padStart(2, '0')}T${String(10 + (i % 12)).padStart(2, '0')}:00:00.000Z`;
    const topic = `topic${i}`;
    return {
        id: `s-${i}`,
        title: `Session ${i}`,
        source: SOURCES[i % SOURCES.length],
        workspaceId: `ws-${i % WORKSPACES.length}`,
        workspacePath: WORKSPACES[i % WORKSPACES.length],
        model: MODELS[i % MODELS.length],
        messages: [
            msg(`s-${i}-0`, 'user', `please refactor the ${topic} parser and add tests`),
            msg(`s-${i}-1`, 'assistant', `here is the ${topic} parser with tests added`),
            msg(`s-${i}-2`, 'user', `now make the ${topic} handler stream its output`),
            msg(`s-${i}-3`, 'assistant', `done - the ${topic} handler streams now`),
        ],
        filePath: `/store/s-${i}.jsonl`,
        createdAt: updatedAt,
        updatedAt,
        ...overrides,
    };
}

/** Sessions spread over recent and distant days, for the retention tests. */
function makeDatedSession(id: string, daysAgo: number): Session {
    const updatedAt = new Date(Date.now() - daysAgo * DAY_MS).toISOString();
    return makeSession(0, {
        id,
        title: `Session ${id}`,
        updatedAt,
        createdAt: updatedAt,
        messages: [msg(`${id}-0`, 'user', `prompt for ${id}`), msg(`${id}-1`, 'assistant', `reply for ${id}`)],
    });
}

/**
 * The pre-fix implementation, kept as the reference: hydrate every body,
 * aggregate with the engine, pass summaries so tokens come from the index's
 * estimates. Every number the service reports must match this.
 */
function legacyAnalytics(index: SessionIndex): AnalyticsData {
    const summaries = index.getAllSummaries();
    const sessions = summaries
        .map(s => index.get(s.id))
        .filter((s): s is Session => s !== undefined);
    return computeAnalytics(sessions, countTokens, summaries);
}

/**
 * `legacyAnalytics`, but with the titles the index *reports* (sidecar
 * `customTitle` applied) instead of the raw titles on the hydrated bodies.
 *
 * This is the one deliberate difference in what a dashboard *displays* (the
 * other, in the numbers, is that a session whose body can no longer be
 * re-hydrated still counts): the pre-fix editor tab took `sessionTitle` from the
 * body it had hydrated (the parsed title), while Model Usage already ran over the
 * summary list (the custom title) — so renaming a chat left the two dashboards
 * disagreeing. `AnalyticsService` reads summaries, so both now show what the
 * Sessions tree shows. Every other field is produced by the same code
 * (`aggregateSessionMetrics()`) over the same ordered set.
 */
function legacyAnalyticsWithEffectiveTitles(index: SessionIndex): AnalyticsData {
    const data = legacyAnalytics(index);
    const titles = new Map(index.getAllSummaries().map(s => [s.id, s.title]));
    const withTitle = (m: SessionMetrics): SessionMetrics => ({
        ...m,
        sessionTitle: titles.get(m.sessionId) ?? m.sessionTitle,
    });
    return {
        ...data,
        longestByMessages: data.longestByMessages.map(withTitle),
        longestByTokens: data.longestByTokens.map(withTitle),
    };
}

function seedIndex(count = 40): SessionIndex {
    const index = new SessionIndex();
    index.batchUpsert(Array.from({ length: count }, (_, i) => makeSession(i)));
    return index;
}

/** The March 2026 window every seeded session falls into, plus a sub-window. */
const FROM = new Date(2026, 2, 1);
const TO = new Date(2026, 2, 31);
const NARROW_FROM = new Date(2026, 2, 10);
const NARROW_TO = new Date(2026, 2, 20);


// ── 1. The numbers must not move ────────────────────────────────────────────

suite('Analytics aggregate — identical numbers (HP-4)', () => {
    test('getAnalytics() equals the engine over the hydrated index, field for field', () => {
        const index = seedIndex();
        const service = new AnalyticsService(index);

        assert.deepStrictEqual(service.getAnalytics(), legacyAnalytics(index));
    });

    test('getAnalytics() reports the roll-ups the dashboard renders', () => {
        const index = seedIndex();
        const data = new AnalyticsService(index).getAnalytics();

        assert.strictEqual(data.totalSessions, 40);
        assert.strictEqual(data.totalPrompts, 80, 'two user turns per session');
        assert.strictEqual(data.totalResponses, 80, 'two assistant turns per session');
        assert.strictEqual(data.dailyActivity.length, 28, '28 distinct March days');
        assert.strictEqual(data.projectActivity.length, WORKSPACES.length);
        assert.strictEqual(data.timeSpanDays, 28);
        assert.strictEqual(data.oldestDate, '2026-03-01');
        assert.strictEqual(data.newestDate, '2026-03-28');
        assert.strictEqual(data.sessionCountsBySource['copilot'], 7);
        assert.strictEqual(data.sessionCountsBySource['aider'], 0, 'every contributed source stays seeded at 0');
        assert.ok(data.topTerms.length > 0, 'top terms come from the user prompts');
    });

    test('getModelUsage() equals the engine over the same summaries, for any window', () => {
        const index = seedIndex();
        const service = new AnalyticsService(index);
        const summaries = index.getAllSummaries();

        assert.deepStrictEqual(
            service.getModelUsage(FROM, TO),
            computeModelUsage(summaries, FROM, TO),
        );
        assert.deepStrictEqual(
            service.getModelUsage(NARROW_FROM, NARROW_TO),
            computeModelUsage(summaries, NARROW_FROM, NARROW_TO),
            'a narrower window must agree too',
        );
    });
});


// ── 2. An incremental update must never drift from the index ────────────────

suite('Analytics aggregate — incremental updates stay exact (HP-4)', () => {
    test('a new session (rescan / import) is reflected exactly', () => {
        const index = seedIndex(20);
        const service = new AnalyticsService(index);
        service.getAnalytics();

        index.upsert(makeSession(500, { id: 's-new', updatedAt: '2026-03-31T23:00:00.000Z' }));

        assert.deepStrictEqual(service.getAnalytics(), legacyAnalytics(index));
        assert.deepStrictEqual(service.getModelUsage(FROM, TO), computeModelUsage(index.getAllSummaries(), FROM, TO));
    });

    test('a live append to an existing session is reflected exactly', () => {
        const index = seedIndex(20);
        const service = new AnalyticsService(index);
        service.getAnalytics();

        const grown = makeSession(3);
        grown.updatedAt = '2026-03-30T09:00:00.000Z';
        grown.messages = [
            ...grown.messages,
            msg('s-3-4', 'user', 'one more thing about the topic3 cache'),
            msg('s-3-5', 'assistant', 'added the topic3 cache'),
        ];
        index.upsert(grown);

        const data = service.getAnalytics();
        assert.deepStrictEqual(data, legacyAnalytics(index));
        assert.strictEqual(data.totalPrompts, 41, 'the appended turn is counted once');
    });

    test('a removal is reflected exactly', () => {
        const index = seedIndex(20);
        const service = new AnalyticsService(index);
        service.getAnalytics();

        index.remove('s-7');

        assert.deepStrictEqual(service.getAnalytics(), legacyAnalytics(index));
    });

    test('a batch (import) is reflected exactly', () => {
        const index = seedIndex(10);
        const service = new AnalyticsService(index);
        service.getAnalytics();

        index.batchUpsert(Array.from({ length: 15 }, (_, i) => makeSession(100 + i)));

        assert.deepStrictEqual(service.getAnalytics(), legacyAnalytics(index));
    });

    test('a retention change is reflected exactly, for both roll-ups', () => {
        const index = new SessionIndex();
        index.batchUpsert([
            makeDatedSession('recent', 1),
            makeDatedSession('older', 10),
            makeDatedSession('ancient', 400),
        ]);
        const service = new AnalyticsService(index);
        assert.strictEqual(service.getAnalytics().totalSessions, 3);

        index.setRetentionDays(30);

        const data = service.getAnalytics();
        assert.deepStrictEqual(data, legacyAnalytics(index));
        assert.strictEqual(data.totalSessions, 2, 'the 400-day-old session left the window');
        assert.deepStrictEqual(
            service.getModelUsage(new Date(2000, 0, 1), new Date(2100, 0, 1)),
            computeModelUsage(index.getAllSummaries(), new Date(2000, 0, 1), new Date(2100, 0, 1)),
        );
    });


    test('an upsert outside the retention window never enters the aggregate', () => {
        const index = new SessionIndex();
        index.batchUpsert([makeDatedSession('recent', 1), makeDatedSession('older', 10)]);
        index.setRetentionDays(30);
        const service = new AnalyticsService(index);
        assert.strictEqual(service.getAnalytics().totalSessions, 2);

        // A live append / re-parse of a session the index withholds: the
        // incremental path must apply the same retention filter as the cache.
        index.upsert(makeDatedSession('ancient', 400));

        const data = service.getAnalytics();
        assert.deepStrictEqual(data, legacyAnalytics(index));
        assert.strictEqual(data.totalSessions, 2, 'a session the index withholds must not be counted');
    });

    test('a clear empties the aggregate', () => {
        const index = seedIndex(5);
        const service = new AnalyticsService(index);
        service.getAnalytics();

        index.clear();

        const data = service.getAnalytics();
        assert.deepStrictEqual(data, legacyAnalytics(index));
        assert.strictEqual(data.totalSessions, 0);
        assert.deepStrictEqual(data.topTerms, []);
    });

    test('tied updatedAt values land exactly where the index puts them', () => {
        const index = new SessionIndex();
        const service = new AnalyticsService(index);
        const tied = '2026-03-15T12:00:00.000Z';
        index.upsert(makeSession(0, { id: 'tie-a', updatedAt: tied }));
        index.upsert(makeSession(1, { id: 'tie-b', updatedAt: tied }));
        index.upsert(makeSession(2, { id: 'tie-c', updatedAt: tied }));
        service.getAnalytics();

        // One more session at the same instant, added *after* the aggregate was
        // built: it must land exactly where the summary cache puts it.
        index.upsert(makeSession(3, { id: 'tie-d', updatedAt: tied }));

        const data = service.getAnalytics();
        assert.deepStrictEqual(data, legacyAnalytics(index));
        assert.deepStrictEqual(
            data.longestByTokens.map(m => m.sessionId),
            legacyAnalytics(index).longestByTokens.map(m => m.sessionId),
            'equal totals must be ordered like the index reports them',
        );

        // A tie is ordered by creation date, then by id (issue #112) — not by the
        // order the upserts happened to arrive in. Insert an id that sorts
        // *before* the rows already mirrored, and the aggregate must still match
        // a from-scratch build.
        index.upsert(makeSession(4, { id: 'tie-z', updatedAt: tied }));
        service.getAnalytics();
        assert.deepStrictEqual(service.getAnalytics(), legacyAnalytics(index),
            'an appended tie keeps the index order');

        index.upsert(makeSession(5, { id: 'tie-a2', updatedAt: tied }));
        assert.deepStrictEqual(service.getAnalytics(), legacyAnalytics(index),
            'a tie that sorts before its neighbours is inserted, not appended');
    });

    test('a sidecar custom title reaches the aggregate exactly like the engine', () => {
        const index = seedIndex(12);
        const service = new AnalyticsService(index);
        assert.ok(
            service.getAnalytics().longestByMessages.every(m => !m.sessionTitle.startsWith('Renamed')),
            'precondition: no custom titles yet',
        );

        // The user renames a chat: the index re-derives its summaries and the
        // aggregate must report the effective (custom) title, not the parsed one.
        const meta = new Map<string, SessionMetadata>([
            ['s-4', { sessionId: 's-4', customTitle: 'Renamed by the user' }],
        ]);
        index.setSidecarStore({} as unknown as SidecarMetadataStore, meta);

        const data = service.getAnalytics();
        assert.deepStrictEqual(data, legacyAnalyticsWithEffectiveTitles(index),
            'the aggregate is the engine over the index, with the titles the tree shows');
        assert.ok(
            data.longestByMessages.some(m => m.sessionTitle === 'Renamed by the user'),
            'the dashboard must show the title the tree shows',
        );
    });
});

// ── 3. One aggregate per change, not per change *and* per reader ────────────

suite('Analytics aggregate — computed once, shared by every reader (HP-4)', () => {
    test('a burst of 30 changes costs one aggregation, and repeat reads cost none', () => {
        const index = seedIndex(20);
        const service = new AnalyticsService(index);
        service.getAnalytics();
        const warm = service.stats;

        for (let i = 0; i < 30; i++) {
            index.upsert(makeSession(200 + i, { id: `burst-${i}` }));
        }
        const data = service.getAnalytics();
        const afterBurst = service.stats;

        assert.strictEqual(afterBurst.rollupBuilds, warm.rollupBuilds + 1,
            '30 index changes must collapse into one aggregation');
        assert.strictEqual(afterBurst.topTermBuilds, warm.topTermBuilds + 1,
            '30 index changes must collapse into one top-terms pass');
        assert.deepStrictEqual(data, legacyAnalytics(index));

        service.getAnalytics();
        service.getAnalytics();
        assert.deepStrictEqual(service.stats, afterBurst,
            'a read with nothing changed must not recompute anything');
    });

    test('model usage is memoized per data version and window', () => {
        const index = seedIndex(20);
        const service = new AnalyticsService(index);

        const first = service.getModelUsage(FROM, TO);
        assert.strictEqual(service.stats.modelUsageBuilds, 1);
        assert.strictEqual(service.getModelUsage(FROM, TO), first, 'the cached payload is reused');
        assert.strictEqual(service.stats.modelUsageBuilds, 1);

        service.getModelUsage(NARROW_FROM, NARROW_TO);
        assert.strictEqual(service.stats.modelUsageBuilds, 2, 'a different window is a different query');

        index.upsert(makeSession(400, { id: 'mu-new', updatedAt: '2026-03-29T00:00:00.000Z' }));
        const afterChange = service.getModelUsage(FROM, TO);
        assert.strictEqual(service.stats.modelUsageBuilds, 3, 'a change invalidates the memo');
        assert.deepStrictEqual(afterChange, computeModelUsage(index.getAllSummaries(), FROM, TO));
    });

    test('a live append patches the mirror instead of rebuilding it', () => {
        const index = seedIndex(20);
        const service = new AnalyticsService(index);
        service.getAnalytics();
        const warm = service.stats;
        assert.strictEqual(warm.rowRebuilds, 1, 'the first read mirrors the index once');

        for (let i = 0; i < 10; i++) {
            index.upsert(makeSession(300 + i, { id: `live-${i}` }));
        }
        const data = service.getAnalytics();

        assert.strictEqual(service.stats.rowRebuilds, warm.rowRebuilds,
            'single-session changes must not re-mirror the whole history');
        assert.strictEqual(service.stats.rows, 30);
        assert.deepStrictEqual(data, legacyAnalytics(index));
    });

    test('a bulk change re-mirrors the set exactly once', () => {
        const index = seedIndex(20);
        const service = new AnalyticsService(index);
        service.getAnalytics();
        const warm = service.stats;

        // A bulk change is the one case where taking the index's own filtered,
        // ordered, custom-titled list is cheaper than replaying rows one by one.
        index.batchUpsert(Array.from({ length: 5 }, (_, i) => makeSession(600 + i)));

        assert.deepStrictEqual(service.getAnalytics(), legacyAnalytics(index));
        assert.strictEqual(service.stats.rowRebuilds, warm.rowRebuilds + 1,
            'a batch must re-mirror once, not once per session');

        service.getAnalytics();
        assert.strictEqual(service.stats.rowRebuilds, warm.rowRebuilds + 1,
            'and the re-mirror must not be repeated by the next read');
    });
});


// ── 4. The counts no longer depend on a loadable message body ───────────────

suite('Analytics aggregate — no body hydration for the counts (HP-4)', () => {
    /** A dropped-body index (HP-2 warm start) with a counting loader. */
    function droppedBodyIndex(sessions: Session[]): { index: SessionIndex; hydrations: () => number } {
        const bodies = new Map(sessions.map(s => [s.id, s]));
        let count = 0;
        const index = new SessionIndex();
        index.setBodyLoader(id => { count++; return bodies.get(id); });
        index.setResidentBodyBudget(1);
        index.batchUpsert(sessions, { retainBodies: false });
        return { index, hydrations: () => count };
    }

    test('model usage never hydrates a body', () => {
        const sessions = Array.from({ length: 12 }, (_, i) => makeSession(i));
        const { index, hydrations } = droppedBodyIndex(sessions);
        assert.strictEqual(index.residentBodyCount, 0, 'the warm start keeps no bodies');

        const service = new AnalyticsService(index);
        const data = service.getModelUsage(FROM, TO);

        assert.deepStrictEqual(data, computeModelUsage(index.getAllSummaries(), FROM, TO));
        assert.strictEqual(hydrations(), 0, 'counts must come from summaries alone');
    });

    test('the dashboard counts need no body either; only top terms read content once', () => {
        const sessions = Array.from({ length: 12 }, (_, i) => makeSession(i));
        const { index, hydrations } = droppedBodyIndex(sessions);
        const service = new AnalyticsService(index);

        const first = service.getAnalytics();
        const afterFirst = hydrations();
        assert.ok(afterFirst > 0, 'top terms are the one content-derived figure');

        const second = service.getAnalytics();
        assert.deepStrictEqual(second, first);
        assert.strictEqual(hydrations(), afterFirst, 'a repeat read re-uses the cached aggregate');
        assert.strictEqual(service.stats.topTermBuilds, 1);

        const reference = new SessionIndex();
        reference.batchUpsert(sessions);
        assert.deepStrictEqual(first, legacyAnalytics(reference),
            'a fully re-hydratable index reports the same numbers');
    });

    test('counts survive an unreadable cache (only top terms degrade)', () => {
        const sessions = Array.from({ length: 8 }, (_, i) => makeSession(i));
        const index = new SessionIndex();
        index.setBodyLoader(() => { throw new Error('cache unavailable'); });
        index.setResidentBodyBudget(1);
        index.batchUpsert(sessions, { retainBodies: false });

        const data = new AnalyticsService(index).getAnalytics();

        assert.deepStrictEqual(data.topTerms, [], 'no bodies means no term counts - the documented price');
        const reference = new SessionIndex();
        reference.batchUpsert(sessions);
        assert.deepStrictEqual(
            { ...data, topTerms: [] },
            { ...legacyAnalytics(reference), topTerms: [] },
            'every count still matches a fully materialised index',
        );
    });
});


// ── 5. The real surfaces read that one instance ─────────────────────────────

type MessageHandler = (msg: unknown) => void;

interface MockWebview {
    html: string;
    options: Record<string, unknown>;
    postMessageCalls: unknown[];
    messageHandlers: MessageHandler[];
    postMessage(msg: unknown): Promise<boolean>;
    onDidReceiveMessage(h: MessageHandler): { dispose: () => void };
}

function makeWebviewView(): {
    webview: MockWebview;
    visible: boolean;
    onDidChangeVisibility(h: () => void): { dispose: () => void };
} {
    const webview: MockWebview = {
        html: '',
        options: {},
        postMessageCalls: [],
        messageHandlers: [],
        postMessage(msg: unknown): Promise<boolean> {
            webview.postMessageCalls.push(msg);
            return Promise.resolve(true);
        },
        onDidReceiveMessage(h: MessageHandler): { dispose: () => void } {
            webview.messageHandlers.push(h);
            return { dispose: () => { /* no-op */ } };
        },
    };
    return {
        webview,
        visible: true,
        onDidChangeVisibility(): { dispose: () => void } {
            return { dispose: () => { /* no-op */ } };
        },
    };
}

const CANCEL_TOKEN = {
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose: () => { /* no-op */ } }),
};

/** Lets a provider's `setImmediate` data push run before the assertions. */
function flushImmediate(): Promise<void> {
    return new Promise<void>(resolve => { setImmediate(resolve); });
}

/** The `update` messages a webview received, in order. */
function updatePayloads(view: { webview: { postMessageCalls: unknown[] } }): unknown[] {
    return view.webview.postMessageCalls
        .filter((m): m is { type: string; data: unknown } =>
            typeof m === 'object' && m !== null && (m as { type?: string }).type === 'update')
        .map(m => m.data);
}

suite('Analytics aggregate — the real surfaces share it (HP-4)', () => {
    test('one service per index, and the Analytics panel reads it', () => {
        const index = seedIndex(15);
        const shared = analyticsServiceFor(index);
        assert.strictEqual(analyticsServiceFor(index), shared, 'memoized per index');

        const fromPanel = AnalyticsPanel.build(index);
        assert.deepStrictEqual(fromPanel, legacyAnalytics(index));

        const warm = shared.stats;
        assert.deepStrictEqual(AnalyticsPanel.build(index), fromPanel);
        assert.strictEqual(shared.stats.rollupBuilds, warm.rollupBuilds, 'a second reader must not re-aggregate');
        assert.strictEqual(shared.stats.topTermBuilds, warm.topTermBuilds);

        index.upsert(makeSession(900, { id: 'panel-new', updatedAt: '2026-03-29T00:00:00.000Z' }));
        assert.deepStrictEqual(AnalyticsPanel.build(index), legacyAnalytics(index),
            'the panel sees the change without a full rebuild');
    });

    test('the Analytics side-bar view posts the shared aggregate', async () => {
        const index = seedIndex(15);
        const shared = analyticsServiceFor(index);
        const provider = new AnalyticsViewProvider(index);
        const view = makeWebviewView();

        provider.resolveWebviewView(
            view as unknown as import('vscode').WebviewView,
            {} as import('vscode').WebviewViewResolveContext,
            CANCEL_TOKEN,
        );
        view.webview.messageHandlers.forEach(h => h({ type: 'ready' }));
        await flushImmediate();

        const posted = updatePayloads(view);
        assert.strictEqual(posted.length, 1, 'the view posts one payload when it becomes ready');
        assert.deepStrictEqual(posted[0], shared.getAnalytics());
        assert.strictEqual((posted[0] as AnalyticsData).totalSessions, 15);

        // A second `ready` (the webview re-mounting) re-posts the cached result.
        const warm = shared.stats;
        view.webview.messageHandlers.forEach(h => h({ type: 'ready' }));
        await flushImmediate();
        const twice = updatePayloads(view);
        assert.strictEqual(twice.length, 2, 'the view answers each `ready`');
        assert.deepStrictEqual(twice[1], twice[0]);
        assert.strictEqual(shared.stats.rollupBuilds, warm.rollupBuilds,
            'a second reader must not re-aggregate');
        assert.strictEqual(shared.stats.topTermBuilds, warm.topTermBuilds,
            'and must not re-read a body for the top terms');
    });

    test('the Model Usage view posts the shared aggregate, not a second pass', () => {
        const index = seedIndex(15);
        const shared = analyticsServiceFor(index);
        const context = { subscriptions: [] } as unknown as import('vscode').ExtensionContext;
        const provider = new ModelUsageViewProvider(context, index);
        const view = makeWebviewView();

        provider.resolveWebviewView(
            view as unknown as import('vscode').WebviewView,
            {} as import('vscode').WebviewViewResolveContext,
            CANCEL_TOKEN,
        );
        view.webview.messageHandlers.forEach(h => h({ type: 'setDateRange', from: '2026-03-01', to: '2026-03-31' }));

        const posted = updatePayloads(view);
        assert.ok(posted.length >= 1, 'the view must post an update');

        // Same window the provider parsed, so the comparison is TZ-independent.
        const expected = shared.getModelUsage(new Date('2026-03-01'), new Date('2026-03-31'));
        assert.deepStrictEqual(posted[posted.length - 1], expected);
        assert.strictEqual((posted[posted.length - 1] as { totalSessions: number }).totalSessions, 15);
        assert.strictEqual(shared.stats.modelUsageBuilds, 1, 'one pass for the whole window');
    });
});

