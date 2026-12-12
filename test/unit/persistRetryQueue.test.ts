/**
 * test/unit/persistRetryQueue.test.ts
 *
 * Feature 24d — a cache write that lost a SQLite write-lock race is deferred
 * and retried in the background instead of being thrown out of a watcher timer.
 *
 * The regression this guards: five VS Code windows sharing
 * `%LOCALAPPDATA%\ChatWizard\chatwizard-cache.db` produced 58
 * `SqliteError: database is locked` throws, each of which reached the extension
 * host as an *uncaught error* (the counter in *Show Running Extensions*).
 */

import * as assert from 'assert';
import { PersistRetryQueue, isSqliteBusyError } from '../../src/cache/persistRetryQueue';
import { Session, SessionSource } from '../../src/types/index';

/** The error better-sqlite3 raises while another window holds the write lock. */
function busyError(): Error {
    const err = new Error('database is locked') as Error & { code: string };
    err.code = 'SQLITE_BUSY';
    return err;
}

function makeSession(id: string): Session {
    return {
        id,
        source: 'copilot' as SessionSource,
        title: id,
        messages: [],
        workspaceId: 'ws1',
        workspacePath: '/ws1',
        filePath: `/ws1/${id}.jsonl`,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
    };
}

/** Resolves once `predicate()` holds; fails after `timeoutMs`. */
function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const tick = (): void => {
            if (predicate()) { resolve(); return; }
            if (Date.now() - started > timeoutMs) {
                reject(new Error('timed out waiting for the condition'));
                return;
            }
            setTimeout(tick, 10);
        };
        tick();
    });
}

suite('PersistRetryQueue — a busy cache DB no longer escapes as an uncaught error', () => {
    test('isSqliteBusyError recognises the lock family and nothing else', () => {
        assert.strictEqual(isSqliteBusyError(busyError()), true);
        assert.strictEqual(isSqliteBusyError({ code: 'SQLITE_BUSY_SNAPSHOT' }), true);
        assert.strictEqual(isSqliteBusyError({ code: 'SQLITE_LOCKED' }), true);
        assert.strictEqual(isSqliteBusyError(new Error('database table is locked')), true);
        assert.strictEqual(isSqliteBusyError(new Error('SQLITE_CORRUPT: malformed')), false);
        assert.strictEqual(isSqliteBusyError({ code: 'SQLITE_CORRUPT' }), false);
        assert.strictEqual(isSqliteBusyError(undefined), false);
        assert.strictEqual(isSqliteBusyError('database is locked'), false);
    });

    test('a failing write is retried and lands once the lock is gone', async () => {
        const lines: string[] = [];
        const sessions = new Map([['s1', makeSession('s1')]]);
        const persisted: string[][] = [];
        let failures = 2;

        const queue = new PersistRetryQueue({
            resolve: (id) => sessions.get(id),
            persist: (batch) => {
                if (failures > 0) {
                    failures--;
                    throw busyError();
                }
                persisted.push(batch.map(s => s.id));
            },
            log: (line) => lines.push(line),
            retryDelaysMs: [10, 10, 10, 10],
        });

        // The write failed synchronously in the watcher; hand it to the queue.
        queue.defer([makeSession('s1')]);
        assert.strictEqual(queue.pendingCount, 1, 'the session is pending while the DB is busy');

        await waitFor(() => queue.pendingCount === 0);

        assert.deepStrictEqual(persisted, [['s1']], 'the retry writes the session exactly once');
        assert.strictEqual(lines.filter(l => l.startsWith('[warn]')).length, 1, 'one warn, not one per append');
        assert.ok(lines.some(l => l.startsWith('[info]') && l.includes('writable again')));
        queue.dispose();
    });

    test('repeated failing appends collapse into one retry batch', () => {
        const sessions = new Map([['s1', makeSession('s1')], ['s2', makeSession('s2')]]);
        const batches: string[][] = [];
        let busy = true;

        const queue = new PersistRetryQueue({
            resolve: (id) => sessions.get(id),
            persist: (batch) => {
                if (busy) { throw busyError(); }
                batches.push(batch.map(s => s.id));
            },
            log: () => { /* silence */ },
        });

        queue.defer([makeSession('s1')]);
        queue.defer([makeSession('s1')]);
        queue.defer([makeSession('s2')]);
        assert.strictEqual(queue.pendingCount, 2);

        busy = false;
        assert.strictEqual(queue.flush(), 0);
        assert.deepStrictEqual(batches, [['s1', 's2']]);
        queue.dispose();
    });

    test('a session removed from the index is dropped instead of written', () => {
        let wrote = false;

        const queue = new PersistRetryQueue({
            resolve: () => undefined,           // deleted before the retry ran
            persist: () => { wrote = true; },
            log: () => { /* silence */ },
        });
        queue.defer([makeSession('gone')]);

        assert.strictEqual(queue.flush(), 0);
        assert.strictEqual(wrote, false, 'nothing to persist, so nothing is written');
        queue.dispose();
    });

    test('a permanent failure gives up without throwing', () => {
        const lines: string[] = [];
        const queue = new PersistRetryQueue({
            resolve: (id) => makeSession(id),
            persist: () => { throw new Error('SQLITE_CORRUPT: database disk image is malformed'); },
            log: (line) => lines.push(line),
            retryDelaysMs: [1, 1],
        });

        queue.defer([makeSession('s1')]);
        assert.doesNotThrow(() => queue.flush());
        assert.strictEqual(queue.pendingCount, 0, 'a corrupt DB is not retried forever');
        assert.ok(lines.some(l => l.startsWith('[warn]') && l.includes('gave up')));
        queue.dispose();
    });

    test('the attempt budget is bounded, then reported', () => {
        const lines: string[] = [];
        let attempts = 0;
        const queue = new PersistRetryQueue({
            resolve: (id) => makeSession(id),
            persist: () => { attempts++; throw busyError(); },
            log: (line) => lines.push(line),
            retryDelaysMs: [1, 1, 1],
        });

        queue.defer([makeSession('s1')]);
        for (let i = 0; i < 10 && queue.pendingCount > 0; i++) { queue.flush(); }

        assert.strictEqual(attempts, 3, 'stops after the retry budget');
        assert.strictEqual(queue.pendingCount, 0);
        assert.ok(lines.some(l => l.includes('gave up after 3 attempt(s)')));
        queue.dispose();
    });

    test('dispose cancels the scheduled retry', async () => {
        let attempts = 0;
        const queue = new PersistRetryQueue({
            resolve: (id) => makeSession(id),
            persist: () => { attempts++; throw busyError(); },
            log: () => { /* silence */ },
            retryDelaysMs: [20],
        });

        queue.defer([makeSession('s1')]);
        queue.dispose();
        await new Promise(resolve => setTimeout(resolve, 60));

        assert.strictEqual(attempts, 0, 'a disposed queue never writes');
        assert.strictEqual(queue.pendingCount, 0);
    });

    test('the deferred body is written, not a copy re-read from the index', () => {
        const fresh = makeSession('s1');
        fresh.title = 'fresh';
        const stale = makeSession('s1');
        stale.title = 'stale';
        let written: Session[] = [];

        const queue = new PersistRetryQueue({
            resolve: () => stale,               // the index still holds the older body
            persist: (batch) => { written = batch; },
            log: () => { /* silence */ },
        });
        queue.defer([fresh]);
        queue.flush();

        assert.strictEqual(written.length, 1);
        assert.strictEqual(written[0].title, 'fresh', 'the body that failed to write wins');
        queue.dispose();
    });

    test('deferring nothing does not schedule a write', async () => {
        let attempts = 0;
        const queue = new PersistRetryQueue({
            resolve: (id) => makeSession(id),
            persist: () => { attempts++; },
            log: () => { /* silence */ },
            retryDelaysMs: [1],
        });

        queue.defer([]);
        await new Promise(resolve => setTimeout(resolve, 30));

        assert.strictEqual(attempts, 0);
        queue.dispose();
    });
});
