/**
 * test/unit/sessionIndexFilePaths.test.ts
 *
 * `SessionIndex.getAllFilePaths()` — the set the warm-start reconciliation pass
 * diffs disk against.
 *
 * Why it matters: `ChatWizardWatcher.start()` skips `buildInitialIndex()` when
 * the cache restored at least one session. A chat that was created while its
 * workspace was out of scope is not in the cache, and no watcher event fires for
 * a file that already exists — so without reconciliation it stays invisible
 * forever. The pass parses only files *not* in this set, which means the set must
 * (a) contain every restored session's file and (b) never be stale after the
 * index changes, or a live update would be skipped or re-parsed needlessly.
 */

import * as assert from 'assert';
import * as path from 'path';
import { SessionIndex } from '../../src/index/sessionIndex';
import { Session } from '../../src/types/index';

function makeSession(id: string, filePath?: string): Session {
    return {
        id,
        title: `Session ${id}`,
        source: 'copilot',
        workspaceId: 'ws-1',
        workspacePath: '/ws',
        messages: [],
        filePath: filePath ?? '',
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:00.000Z',
    };
}

function file(name: string): string {
    return path.normalize(path.join(path.sep, 'store', 'chatSessions', name));
}

suite('SessionIndex.getAllFilePaths', () => {
    test('returns the file path of every indexed session', () => {
        const index = new SessionIndex();
        index.batchUpsert([
            makeSession('a', file('a.jsonl')),
            makeSession('b', file('b.jsonl')),
        ]);
        assert.deepStrictEqual([...index.getAllFilePaths()].sort(), [file('a.jsonl'), file('b.jsonl')]);
    });

    test('several sessions parsed from one file yield one path', () => {
        const index = new SessionIndex();
        index.batchUpsert([
            makeSession('cursor-1', file('state.vscdb')),
            makeSession('cursor-2', file('state.vscdb')),
        ]);
        assert.deepStrictEqual([...index.getAllFilePaths()], [file('state.vscdb')]);
    });

    test('sessions without a filePath contribute nothing', () => {
        const index = new SessionIndex();
        index.batchUpsert([makeSession('no-file'), makeSession('with-file', file('c.jsonl'))]);
        assert.deepStrictEqual([...index.getAllFilePaths()], [file('c.jsonl')]);
    });

    test('upsert and remove invalidate the cached set', () => {
        const index = new SessionIndex();
        index.upsert(makeSession('a', file('a.jsonl')));
        assert.deepStrictEqual([...index.getAllFilePaths()], [file('a.jsonl')]);

        index.upsert(makeSession('b', file('b.jsonl')));
        assert.deepStrictEqual([...index.getAllFilePaths()].sort(), [file('a.jsonl'), file('b.jsonl')]);

        index.remove('a');
        assert.deepStrictEqual([...index.getAllFilePaths()], [file('b.jsonl')]);
    });

    test('batchUpsert invalidates the cached set', () => {
        const index = new SessionIndex();
        index.batchUpsert([makeSession('a', file('a.jsonl'))]);
        assert.strictEqual(index.getAllFilePaths().size, 1);

        index.batchUpsert([makeSession('b', file('b.jsonl'))]);
        assert.strictEqual(index.getAllFilePaths().size, 2);
    });

    test('clear invalidates the cached set', () => {
        const index = new SessionIndex();
        index.batchUpsert([makeSession('a', file('a.jsonl'))]);
        assert.strictEqual(index.getAllFilePaths().size, 1);

        index.clear();
        assert.strictEqual(index.getAllFilePaths().size, 0);
    });
});
