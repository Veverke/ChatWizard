// test/unit/sourceWatcher.test.ts
// Unit tests for the ISourceWatcher interface contract.
// Tests use a simple in-memory stub to verify:
//   - buildIndex() calls run concurrently (all sources in flight at once)
//   - startWatching() is called after buildIndex()
//   - dispose() cleans up all watchers
//
// Concurrency is asserted structurally (how many buildIndex() calls overlap)
// rather than with wall-clock comparisons: on a loaded CI runner a single
// event-loop stall can make a genuinely parallel run slower than sum(delays),
// which made the previous `parallelMs < sumMs` assertion flaky on macOS.

import * as assert from 'assert';
import { ISourceWatcher } from '../../src/watcher/ISourceWatcher';
import { Session } from '../../src/types/index';

// ---- helpers ----------------------------------------------------------------

function makeSession(id: string): Session {
    return {
        id,
        title: `Session ${id}`,
        source: 'cline' as Session['source'],
        workspaceId: 'ws1',
        workspacePath: '/tmp/ws',
        filePath: `/tmp/sessions/${id}.jsonl`,
        messages: [
            { id: `msg-${id}`, role: 'user', content: 'hello', timestamp: new Date().toISOString(), codeBlocks: [] },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    };
}

/**
 * Records how many `buildIndex()` calls are in flight at the same time.
 *
 * Used instead of timer arithmetic: `maxActive === watchers.length` proves the
 * orchestration indexes every source concurrently, while a serial
 * `for … of await` loop peaks at 1. This is deterministic regardless of how
 * slowly the runner schedules timers.
 */
class ConcurrencyProbe {
    public maxActive = 0;
    private _active = 0;

    public enter(): void {
        this._active++;
        if (this._active > this.maxActive) {
            this.maxActive = this._active;
        }
    }

    public exit(): void {
        this._active--;
    }
}

/**
 * Stub watcher that records calls and returns a fixed session.
 * `buildDelay` controls simulated async work duration.
 * An optional `probe` observes buildIndex() overlap.
 */
class StubSourceWatcher implements ISourceWatcher {
    public readonly sourceId: string;
    private readonly _session: Session;
    private readonly _buildDelay: number;
    private readonly _probe?: ConcurrencyProbe;

    public buildIndexCallCount = 0;
    public startWatchingCallCount = 0;
    public disposeCallCount = 0;

    constructor(id: string, buildDelay = 0, probe?: ConcurrencyProbe) {
        this.sourceId = id;
        this._session = makeSession(id);
        this._buildDelay = buildDelay;
        this._probe = probe;
    }

    async buildIndex(): Promise<Session[]> {
        this.buildIndexCallCount++;
        this._probe?.enter();
        try {
            if (this._buildDelay > 0) {
                await new Promise<void>(r => setTimeout(r, this._buildDelay));
            }
            return [this._session];
        } finally {
            this._probe?.exit();
        }
    }

    startWatching(): void {
        this.startWatchingCallCount++;
    }

    dispose(): void {
        this.disposeCallCount++;
    }
}

// ---- tests ------------------------------------------------------------------

suite('ISourceWatcher contract', () => {
    test('buildIndex returns sessions', async () => {
        const watcher = new StubSourceWatcher('test-src');
        const sessions = await watcher.buildIndex();
        assert.strictEqual(sessions.length, 1);
        assert.strictEqual(sessions[0].id, 'test-src');
    });

    test('startWatching is called after buildIndex', async () => {
        const watcher = new StubSourceWatcher('watcher-src');
        await watcher.buildIndex();
        watcher.startWatching();
        assert.strictEqual(watcher.buildIndexCallCount, 1);
        assert.strictEqual(watcher.startWatchingCallCount, 1);
    });

    test('dispose cleans up', () => {
        const watcher = new StubSourceWatcher('dispose-src');
        watcher.dispose();
        assert.strictEqual(watcher.disposeCallCount, 1);
    });

    test('parallel buildIndex keeps every source in flight at once (max vs sum)', async () => {
        const DELAY = 50; // ms per source — just needs to exceed timer jitter
        const probe = new ConcurrencyProbe();
        const watchers: ISourceWatcher[] = [
            new StubSourceWatcher('s1', DELAY, probe),
            new StubSourceWatcher('s2', DELAY, probe),
            new StubSourceWatcher('s3', DELAY, probe),
        ];

        // Parallel (as ChatWizardWatcher does via Promise.all)
        const allSessions = (await Promise.all(watchers.map(w => w.buildIndex()))).flat();

        assert.strictEqual(allSessions.length, 3, 'all sessions returned');

        // Parallel means max(duration), not sum(durations): every source must be
        // building at the same instant. Asserted structurally so a busy runner
        // cannot fail the test the way `parallelMs < delay * n` did.
        assert.strictEqual(
            probe.maxActive,
            watchers.length,
            `expected all ${watchers.length} sources in flight together, saw at most ${probe.maxActive}`
        );
    });

    test('serial buildIndex orchestration is detected as non-parallel (guard)', async () => {
        const DELAY = 10;
        const probe = new ConcurrencyProbe();
        const watchers: ISourceWatcher[] = [
            new StubSourceWatcher('s1', DELAY, probe),
            new StubSourceWatcher('s2', DELAY, probe),
        ];

        // Serial orchestration: awaited one at a time — max concurrency is 1.
        for (const watcher of watchers) {
            await watcher.buildIndex();
        }

        assert.strictEqual(probe.maxActive, 1, 'a serial loop never overlaps two sources');
    });

    test('sourceId is read-only identifier', () => {
        const watcher = new StubSourceWatcher('my-source');
        assert.strictEqual(watcher.sourceId, 'my-source');
    });

    test('multiple dispose calls are safe', () => {
        const watcher = new StubSourceWatcher('double-dispose');
        watcher.dispose();
        watcher.dispose(); // second call should not throw
        assert.strictEqual(watcher.disposeCallCount, 2);
    });
});

suite('ISourceWatcher parallel orchestration pattern', () => {
    test('all sources are indexed even if one returns empty', async () => {
        class EmptyWatcher extends StubSourceWatcher {
            async buildIndex(): Promise<Session[]> {
                this.buildIndexCallCount++;
                return [];
            }
        }

        const watchers: ISourceWatcher[] = [
            new StubSourceWatcher('src-a'),
            new EmptyWatcher('src-b'),
            new StubSourceWatcher('src-c'),
        ];

        const results = (await Promise.all(watchers.map(w => w.buildIndex()))).flat();
        assert.strictEqual(results.length, 2);
        assert.ok(results.some(s => s.id === 'src-a'));
        assert.ok(results.some(s => s.id === 'src-c'));
    });

    test('one failing source does not prevent others from completing', async () => {
        class FailingWatcher implements ISourceWatcher {
            readonly sourceId = 'failing';
            async buildIndex(): Promise<Session[]> { throw new Error('simulated failure'); }
            startWatching(): void { /* no-op */ }
            dispose(): void { /* no-op */ }
        }

        const watchers = [
            new StubSourceWatcher('ok1'),
            new FailingWatcher(),
            new StubSourceWatcher('ok2'),
        ];

        // Orchestrator wraps each in a catch (defensive pattern)
        const results = (await Promise.all(
            watchers.map(w => w.buildIndex().catch(() => [] as Session[]))
        )).flat();

        assert.strictEqual(results.length, 2);
        assert.ok(results.every(s => s.id === 'ok1' || s.id === 'ok2'));
    });
});