/**
 * test/unit/folderExport.test.ts
 *
 * Session collection for **Export Folder to Markdown…** (Sessions view context
 * menu on a folder row).
 *
 * The command itself only adds a save dialog around this function, so the
 * interesting behaviour — a folder means the folder **and all of its nested
 * child folders**, de-duplicated, newest first, chats missing from the index
 * skipped — is tested here without any UI.
 */

import * as assert from 'assert';
import { collectFolderSessions } from '../../src/export/exportCommands';
import type { Session, SessionFolder } from '../../src/types/index';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function folder(partial: Partial<SessionFolder> & { id: string; name: string }): SessionFolder {
    return {
        parentId: null,
        sessionIds: [],
        childFolderIds: [],
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        origin: 'user',
        ...partial,
    };
}

function session(id: string, updatedAt: string): Session {
    return {
        id,
        title: `Session ${id}`,
        source: 'copilot',
        workspaceId: 'ws',
        workspacePath: '/ws',
        messages: [{ id: `${id}-u`, role: 'user', content: 'Hi', codeBlocks: [], timestamp: updatedAt }],
        filePath: `/ws/${id}.jsonl`,
        createdAt: updatedAt,
        updatedAt,
    };
}

/** Builds a Map plus a matching index lookup. */
function tree(folders: SessionFolder[], sessions: Session[]) {
    const map = new Map(folders.map(f => [f.id, f]));
    return {
        map,
        getSession: (id: string): Session | undefined => sessions.find(s => s.id === id),
    };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

suite('folder export — collectFolderSessions', () => {

    test('collects the chats filed directly in the folder, newest first', () => {
        const root = folder({ id: 'root', name: 'Git', sessionIds: ['a', 'b'] });
        const { map, getSession } = tree([root], [
            session('a', '2024-01-01T00:00:00Z'),
            session('b', '2024-03-01T00:00:00Z'),
        ]);

        const out = collectFolderSessions(root, map, getSession);
        assert.deepStrictEqual(out.map(s => s.id), ['b', 'a']);
    });

    test('includes nested child folders at every level', () => {
        const root = folder({ id: 'root', name: 'Git', sessionIds: ['rootChat'], childFolderIds: ['sub'] });
        const sub = folder({ id: 'sub', name: 'Branching', parentId: 'root', sessionIds: ['subChat'], childFolderIds: ['leaf'] });
        const leaf = folder({ id: 'leaf', name: 'Merge', parentId: 'sub', sessionIds: ['leafChat'] });
        const other = folder({ id: 'other', name: 'Docs', sessionIds: ['otherChat'] });

        const { map, getSession } = tree([root, sub, leaf, other], [
            session('rootChat', '2024-01-01T00:00:00Z'),
            session('subChat', '2024-01-02T00:00:00Z'),
            session('leafChat', '2024-01-03T00:00:00Z'),
            session('otherChat', '2024-01-04T00:00:00Z'),
        ]);

        const ids = collectFolderSessions(root, map, getSession).map(s => s.id);
        assert.deepStrictEqual(ids, ['leafChat', 'subChat', 'rootChat'],
            'descendants are included, folders outside the subtree are not');
    });

    test('a subfolder exported on its own brings its own subtree only', () => {
        const root = folder({ id: 'root', name: 'Git', sessionIds: ['rootChat'], childFolderIds: ['sub'] });
        const sub = folder({ id: 'sub', name: 'Branching', parentId: 'root', sessionIds: ['subChat'], childFolderIds: ['leaf'] });
        const leaf = folder({ id: 'leaf', name: 'Merge', parentId: 'sub', sessionIds: ['leafChat'] });
        const { map, getSession } = tree([root, sub, leaf], [
            session('rootChat', '2024-01-01T00:00:00Z'),
            session('subChat', '2024-01-02T00:00:00Z'),
            session('leafChat', '2024-01-03T00:00:00Z'),
        ]);

        const ids = collectFolderSessions(sub, map, getSession).map(s => s.id);
        assert.deepStrictEqual(ids, ['leafChat', 'subChat']);
    });

    test('de-duplicates a chat that appears in two folders of the subtree', () => {
        const root = folder({ id: 'root', name: 'Root', sessionIds: ['shared'], childFolderIds: ['sub'] });
        const sub = folder({ id: 'sub', name: 'Sub', parentId: 'root', sessionIds: ['shared'] });
        const { map, getSession } = tree([root, sub], [session('shared', '2024-01-01T00:00:00Z')]);

        assert.strictEqual(collectFolderSessions(root, map, getSession).length, 1);
    });

    test('skips chats that are not in the index any more', () => {
        const root = folder({ id: 'root', name: 'Root', sessionIds: ['gone', 'here'] });
        const { map, getSession } = tree([root], [session('here', '2024-01-01T00:00:00Z')]);

        assert.deepStrictEqual(collectFolderSessions(root, map, getSession).map(s => s.id), ['here']);
    });

    test('survives a broken (circular) tree without looping forever', () => {
        const root = folder({ id: 'root', name: 'Root', sessionIds: ['a'], childFolderIds: ['child'] });
        const child = folder({ id: 'child', name: 'Child', parentId: 'root', sessionIds: ['b'], childFolderIds: ['root'] });
        const { map, getSession } = tree([root, child], [
            session('a', '2024-01-01T00:00:00Z'),
            session('b', '2024-01-02T00:00:00Z'),
        ]);

        const ids = collectFolderSessions(root, map, getSession).map(s => s.id);
        assert.deepStrictEqual(ids, ['b', 'a']);
    });

    test('without a folder map only the row\'s own chats are exported', () => {
        const root = folder({ id: 'root', name: 'Root', sessionIds: ['a'], childFolderIds: ['sub'] });
        const { getSession } = tree([root], [session('a', '2024-01-01T00:00:00Z')]);

        assert.deepStrictEqual(collectFolderSessions(root, null, getSession).map(s => s.id), ['a']);
    });
});
