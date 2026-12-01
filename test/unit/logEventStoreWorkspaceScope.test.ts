/**
 * test/unit/logEventStoreWorkspaceScope.test.ts
 *
 * The Commands view is scoped to the open workspace. That scope used to run
 * only in memory, *after* the store had already applied its row cap — so the
 * newest rows of every other repository filled the page and the active
 * workspace looked almost empty (the Diff Explorer showing a few hundred
 * changes from the last hour while a day of edits was stored).
 *
 * These tests pin the scope where it has to live: inside the query, so `limit`
 * counts the rows of the workspace the user is looking at. They run against
 * both backends — the SQLite store and the in-memory fallback — because the
 * panels use whichever one opened.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { InMemoryLogEventStore, LogEventStore } from '../../src/logs/logEventStore';
import { DiffEvent, FileOperationEvent, LogEvent } from '../../src/logs/types';

function tmpDir(): string {
    const d = path.join(os.tmpdir(), `cw-log-scope-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(d, { recursive: true });
    return d;
}

function makeDiff(id: string, timestamp: string, workspacePath: string | undefined, filePath?: string): LogEvent {
    const event: DiffEvent = {
        type: 'diff',
        id,
        timestamp,
        tool: 'cline',
        sessionId: `sess-${id}`,
        filePath: filePath ?? path.join(workspacePath ?? '/repo', 'src', `${id}.ts`),
        diffText: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n',
    };
    if (workspacePath !== undefined) { event.workspacePath = workspacePath; }
    return event;
}

function makeFileOp(id: string, timestamp: string, workspacePath: string): LogEvent {
    const event: FileOperationEvent = {
        type: 'fileOperation',
        id,
        timestamp,
        tool: 'cline',
        sessionId: `sess-${id}`,
        operationType: 'delete',
        filePath: path.join(workspacePath, 'scripts', `${id}.js`),
        workspacePath,
    };
    return event;
}

const repo = path.join('C:', 'src', 'mine', 'ChatWizard');
const otherRepo = path.join('C:', 'src', 'mine', 'vscode-extension-analytics');

/** The three spellings the store actually receives for the same folder. */
const spellings = [repo, repo.toLowerCase(), repo.replace(/\\/g, '/')];

suite('LogEventStore — workspace scope inside the query (SQLite)', () => {
    let dir: string;
    let store: LogEventStore;

    setup(() => {
        dir = tmpDir();
        store = new LogEventStore(dir);
        store.open();
    });

    teardown(() => {
        try { store.close(); } catch { /* ignore */ }
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('a root matches itself, anything below it and every stored spelling', () => {
        store.upsertEvents([
            makeDiff('exact', '2026-01-01T10:00:00.000Z', repo),
            makeDiff('nested', '2026-01-01T10:01:00.000Z', path.join(repo, 'src', 'logs')),
            makeDiff('lower', '2026-01-01T10:02:00.000Z', repo.toLowerCase()),
            makeDiff('forward', '2026-01-01T10:03:00.000Z', repo.replace(/\\/g, '/')),
            makeDiff('neighbour', '2026-01-01T10:04:00.000Z', otherRepo),
            makeDiff('sibling-prefix', '2026-01-01T10:05:00.000Z', `${repo}-legacy`),
        ]);

        const ids = store.getEvents({ workspacePaths: [repo] }).map((e) => e.id).sort();
        assert.deepStrictEqual(ids, ['exact', 'forward', 'lower', 'nested']);
    });

    test('events without a workspace are kept (they cannot be attributed)', () => {
        store.upsertEvents([
            makeDiff('scoped', '2026-01-01T10:00:00.000Z', repo),
            makeDiff('orphan', '2026-01-01T10:01:00.000Z', undefined),
        ]);

        assert.deepStrictEqual(
            store.getEvents({ workspacePaths: [repo] }).map((e) => e.id).sort(),
            ['orphan', 'scoped']
        );
    });

    test('no scope means every workspace', () => {
        store.upsertEvents([
            makeDiff('mine', '2026-01-01T10:00:00.000Z', repo),
            makeDiff('other', '2026-01-01T10:01:00.000Z', otherRepo),
        ]);

        assert.strictEqual(store.getEvents({}).length, 2);
        assert.strictEqual(store.getEvents({ workspacePaths: [] }).length, 2);
    });

    test('the row cap counts the scoped rows, not the store', () => {
        // Ten newer changes in the neighbouring repository, two older ones in
        // the active workspace: a global `limit` used to return only the
        // neighbour's rows, so the section looked like it had no history.
        const events: LogEvent[] = [];
        for (let i = 0; i < 10; i++) {
            events.push(makeDiff(`other-${i}`, `2026-02-01T10:${String(i).padStart(2, '0')}:00.000Z`, otherRepo));
        }
        events.push(makeDiff('mine-old', '2026-01-01T10:00:00.000Z', repo));
        events.push(makeDiff('mine-older', '2026-01-01T09:00:00.000Z', repo));
        store.upsertEvents(events);

        assert.deepStrictEqual(
            store.getEvents({ workspacePaths: [repo], limit: 2 }).map((e) => e.id),
            ['mine-old', 'mine-older']
        );
    });

    test('the scope can be combined with the other facets', () => {
        store.upsertEvents([
            makeDiff('d1', '2026-01-01T10:00:00.000Z', repo),
            makeFileOp('f1', '2026-01-01T10:01:00.000Z', repo),
            makeFileOp('f2', '2026-01-01T10:02:00.000Z', otherRepo),
        ]);

        assert.deepStrictEqual(
            store.getEvents({ workspacePaths: [repo], types: ['fileOperation'] }).map((e) => e.id),
            ['f1']
        );
    });
});
suite('LogEventStore — workspace scope inside the query (in-memory fallback)', () => {
    const openMemory = (): InMemoryLogEventStore => {
        const memory = new InMemoryLogEventStore(path.join(os.tmpdir(), 'cw-memory-scope'));
        memory.open();
        return memory;
    };

    test('matches the same spellings as the SQLite store', () => {
        const memory = openMemory();
        memory.upsertEvents(spellings.map((spelling, index) =>
            makeDiff(`s${index}`, `2026-01-01T10:0${index}:00.000Z`, spelling)));

        try {
            assert.deepStrictEqual(
                memory.getEvents({ workspacePaths: [repo] }).map((e) => e.id).sort(),
                ['s0', 's1', 's2']
            );
        } finally {
            memory.close();
        }
    });

    test('keeps unattributable events and drops other repositories', () => {
        const memory = openMemory();
        memory.upsertEvents([
            makeDiff('mine', '2026-01-01T10:00:00.000Z', repo),
            makeDiff('orphan', '2026-01-01T10:01:00.000Z', undefined),
            makeDiff('other', '2026-01-01T10:02:00.000Z', otherRepo),
        ]);

        try {
            assert.deepStrictEqual(
                memory.getEvents({ workspacePaths: [repo] }).map((e) => e.id).sort(),
                ['mine', 'orphan']
            );
        } finally {
            memory.close();
        }
    });

    test('the row cap counts the scoped rows', () => {
        const memory = openMemory();
        const events: LogEvent[] = [];
        for (let i = 0; i < 5; i++) {
            events.push(makeDiff(`other-${i}`, `2026-02-01T10:0${i}:00.000Z`, otherRepo));
        }
        events.push(makeDiff('mine', '2026-01-01T10:00:00.000Z', repo));
        memory.upsertEvents(events);

        try {
            assert.deepStrictEqual(
                memory.getEvents({ workspacePaths: [repo], limit: 1 }).map((e) => e.id),
                ['mine']
            );
        } finally {
            memory.close();
        }
    });
});


