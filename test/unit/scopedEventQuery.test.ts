/**
 * test/unit/scopedEventQuery.test.ts
 *
 * `queryScopedEvents` is the contract between a Commands-view section and the
 * store: "give me at most N rows *this section can show*".
 *
 * The bug it fixes is a cap that counted the wrong rows — a single
 * `getEvents({ limit })` call spent the budget on rows the section then threw
 * away (another workspace's rows, or `patch` file operations that the Diff
 * Explorer represents with their paired DiffEvent), so a full day of work could
 * render as a few hundred rows. These tests drive the paging directly on the
 * in-memory store (no VS Code host needed beyond the test runner).
 */

import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
import { InMemoryLogEventStore } from '../../src/logs/logEventStore';
import { isDiffCandidate } from '../../src/logs/diffExplorerProvider';
import { queryScopedEvents } from '../../src/logs/scopedEventQuery';
import { DiffEvent, FileOperationEvent, LogEvent } from '../../src/logs/types';

const repo = path.join('C:', 'src', 'mine', 'ChatWizard');
const otherRepo = path.join('C:', 'src', 'mine', 'analytics');

function diff(id: string, minute: number): LogEvent {
    const event: DiffEvent = {
        type: 'diff',
        id,
        timestamp: `2026-01-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
        tool: 'cline',
        sessionId: `sess-${id}`,
        workspacePath: repo,
        filePath: path.join(repo, 'src', `${id}.ts`),
        diffText: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n',
    };
    return event;
}

function patchOp(id: string, minute: number, workspacePath = repo): LogEvent {
    const event: FileOperationEvent = {
        type: 'fileOperation',
        id,
        timestamp: `2026-01-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
        tool: 'cline',
        sessionId: `sess-${id}`,
        workspacePath,
        filePath: path.join(workspacePath, 'src', `${id}.ts`),
        operationType: 'patch',
    };
    return event;
}

function withStore(events: LogEvent[], run: (store: InMemoryLogEventStore) => void): void {
    const store = new InMemoryLogEventStore(path.join(os.tmpdir(), 'cw-scoped-query'));
    store.open();
    store.upsertEvents(events);
    try {
        run(store);
    } finally {
        store.close();
    }
}

suite('queryScopedEvents — row budget', () => {
    test('returns everything when the store holds fewer matches than the budget', () => {
        withStore([diff('a', 1), diff('b', 2)], (store) => {
            const result = queryScopedEvents(store, { limit: 10 });
            assert.deepStrictEqual(result.events.map((e) => e.id), ['b', 'a'], 'newest first');
            assert.strictEqual(result.capped, false, 'nothing was left behind');
        });
    });

    test('stops at the budget and says so', () => {
        withStore([diff('a', 1), diff('b', 2), diff('c', 3)], (store) => {
            const result = queryScopedEvents(store, { limit: 2 });
            assert.deepStrictEqual(result.events.map((e) => e.id), ['c', 'b']);
            assert.strictEqual(result.capped, true, 'older rows exist and were not read');
        });
    });

    test('pages through the store to fill the budget with matching rows', () => {
        // Two patch file operations (dropped by the section predicate) are the
        // newest rows, so one page of size 3 cannot fill a budget of 2 — the
        // section must keep reading until the *matching* rows run out.
        withStore([diff('d1', 1), diff('d2', 2), patchOp('p1', 5), patchOp('p2', 6)], (store) => {
            const result = queryScopedEvents(store, {
                accept: isDiffCandidate,
                limit: 2,
                pageSize: 3,
            });

            assert.deepStrictEqual(result.events.map((e) => e.id), ['d2', 'd1']);
            assert.strictEqual(result.capped, false, 'the store ran out before the budget did');
        });
    });

    test('a budget filled by a full page is reported as capped', () => {
        // The last page was full, so older matches may exist: the section must
        // say so rather than imply the history ends here.
        withStore([diff('a', 1), diff('b', 2), diff('c', 3)], (store) => {
            const result = queryScopedEvents(store, { limit: 2, pageSize: 2 });
            assert.deepStrictEqual(result.events.map((e) => e.id), ['c', 'b']);
            assert.strictEqual(result.capped, true);
        });
    });

    test('an exact multiple of the page size still reports exhaustion correctly', () => {
        withStore([diff('a', 1), diff('b', 2)], (store) => {
            const result = queryScopedEvents(store, { limit: 5, pageSize: 2 });
            assert.deepStrictEqual(result.events.map((e) => e.id), ['b', 'a']);
            assert.strictEqual(result.capped, false);
        });
    });
});

suite('queryScopedEvents — scope and filters', () => {
    test('the workspace scope is pushed into the store query', () => {
        withStore([diff('mine', 1), patchOp('theirs', 2, otherRepo), diff('mine2', 3)], (store) => {
            const seen: Array<string[] | undefined> = [];
            const spy = {
                getEvents: (filter?: Parameters<typeof store.getEvents>[0]) => {
                    seen.push(filter?.workspacePaths);
                    return store.getEvents(filter);
                },
            };

            const result = queryScopedEvents(spy, {
                filters: { workspacePaths: [repo] },
                limit: 10,
            });

            assert.deepStrictEqual(seen[0], [repo], 'the store must see the scope, not just the caller');
            assert.deepStrictEqual(result.events.map((e) => e.id), ['mine2', 'mine']);
        });
    });

    test('search narrows the rows and the budget follows the matches', () => {
        withStore([diff('alpha', 1), diff('beta', 2), diff('alpha2', 3)], (store) => {
            const result = queryScopedEvents(store, {
                filters: { search: 'alpha' },
                limit: 1,
            });

            assert.deepStrictEqual(result.events.map((e) => e.id), ['alpha2']);
            assert.strictEqual(result.capped, true, 'a second match was left behind');
        });
    });

    test('an empty store is not reported as capped', () => {
        withStore([], (store) => {
            const result = queryScopedEvents(store, { limit: 10 });
            assert.deepStrictEqual(result.events, []);
            assert.strictEqual(result.capped, false);
        });
    });
});
