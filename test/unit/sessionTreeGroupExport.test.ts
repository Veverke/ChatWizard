/**
 * test/unit/sessionTreeGroupExport.test.ts
 *
 * **Export Group to Markdown…** — the context menu that used to be offered on
 * folder rows only. It must work on *every* grouping row: date buckets
 * ("Last Week"), branch / tag groups (including the system `[no branch
 * recorded]` and `(untagged)` parents), the `(uncategorized)` folder row of
 * Group by Folder and the `(unclassified)` row of Group by Context.
 *
 * The export is fed by `SessionTreeProvider.getSessionsUnderNode`, so these
 * tests also lock the two grouping bugs fixed alongside it:
 *  - branch rows grouped by `gitContext` but filtered their children by
 *    `chronicleData` only, so a real branch row expanded to nothing;
 *  - the `(unclassified)` bucket listed chats that were actually filed in the
 *    user's own folders, contradicting its own count.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { FolderStore } from '../../src/index/folderStore';
import { SessionIndex, toSummary } from '../../src/index/sessionIndex';
import {
    SessionTreeProvider,
    SessionTreeItem,
    DateGroupTreeItem,
    ContextGroupTreeItem,
    FolderGroupTreeItem,
    LoadMoreTreeItem,
} from '../../src/views/sessionTreeProvider';
import { groupExportLabel } from '../../src/export/exportCommands';
import type { Session, SessionMetadata, SessionSummary } from '../../src/types/index';

const AUTO_FOLDER_FILE = 'chatwizard-auto-folders.json';

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-group-export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function makeSession(id: string, updatedAt: string, extra: Partial<Session> = {}): Session {
    return {
        id,
        title: `Session ${id}`,
        source: 'cline',
        workspaceId: 'ws',
        workspacePath: 'c:/src/project',
        messages: [{ id: `${id}-0`, role: 'user', content: 'Hi', codeBlocks: [], timestamp: updatedAt }],
        filePath: `c:/src/project/${id}`,
        createdAt: updatedAt,
        updatedAt,
        ...extra,
    };
}

/** Minimal SessionIndex stand-in (summaries derived from the sessions). */
function makeIndex(
    sessions: Session[],
    sidecar: Map<string, SessionMetadata> = new Map(),
): SessionIndex {
    const byId = new Map(sessions.map(s => [s.id, s]));
    return {
        size: sessions.length,
        getAllSummaries: (): SessionSummary[] => sessions.map(toSummary),
        get: (id: string) => byId.get(id),
        getSidecarMeta: (id: string) => sidecar.get(id),
        addChangeListener: () => ({ dispose: () => { /* no-op */ } }),
        addTypedChangeListener: () => ({ dispose: () => { /* no-op */ } }),
    } as unknown as SessionIndex;
}

/** Session ids under a node, in tree order. */
function idsUnder(
    provider: SessionTreeProvider,
    node: Parameters<SessionTreeProvider['getSessionsUnderNode']>[0],
): string[] {
    return provider.getSessionsUnderNode(node).map(s => s.id);
}


suite('Export Group — every grouping row is exportable', () => {
    let dir: string;

    setup(() => { dir = tmpDir(); });
    teardown(() => {
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    // -----------------------------------------------------------------------
    // Date buckets
    // -----------------------------------------------------------------------

    test('a date bucket (e.g. "March 2020") exports exactly its chats', () => {
        const now = new Date().toISOString();
        const provider = new SessionTreeProvider(makeIndex([
            makeSession('thisWeek', now),
            makeSession('ancient', '2020-03-04T10:00:00Z'),
        ]));
        provider.setGroupMode('date');

        const rows = provider.getChildren() as DateGroupTreeItem[];
        const thisWeek = rows.find(r => r.bucketLabel === 'This Week');
        const march = rows.find(r => r.bucketLabel === 'March 2020');
        assert.ok(thisWeek, 'a "This Week" bucket must be rendered');
        assert.ok(march, 'a "March 2020" bucket must be rendered');

        assert.deepStrictEqual(idsUnder(provider, thisWeek), ['thisWeek']);
        assert.deepStrictEqual(idsUnder(provider, march), ['ancient']);
        assert.strictEqual(groupExportLabel(thisWeek), 'This Week');
    });

    // -----------------------------------------------------------------------
    // Branch / tag groups
    // -----------------------------------------------------------------------

    test('a branch group exports its chats when the branch came from gitContext', () => {
        const now = new Date().toISOString();
        const provider = new SessionTreeProvider(makeIndex([
            makeSession('a', now, { gitContext: { branch: 'main', repoRoot: 'c:/src/project' } }),
            makeSession('b', now, { gitContext: { branch: 'feature/x', repoRoot: 'c:/src/project' } }),
            makeSession('c', now),
        ]));
        provider.setGroupMode('branch');

        const rows = provider.getChildren() as ContextGroupTreeItem[];
        assert.deepStrictEqual(
            rows.map(r => r.groupKey).sort(),
            ['[no branch recorded]', 'feature/x', 'main'],
        );

        const main = rows.find(r => r.groupKey === 'main');
        assert.ok(main);
        // Regression: the children filter used to read chronicleData only.
        assert.deepStrictEqual(
            provider.getChildren(main).map(c => (c as SessionTreeItem).summary.id),
            ['a'],
        );
        assert.deepStrictEqual(idsUnder(provider, main), ['a']);
        assert.strictEqual(groupExportLabel(main), 'main');
    });

    test('a Copilot chat is grouped by the branch Chronicle recorded', () => {
        const now = new Date().toISOString();
        const provider = new SessionTreeProvider(makeIndex([
            makeSession('p', now, {
                source: 'copilot',
                chronicleData: {
                    overview: null, workDone: null, technicalDetails: null,
                    nextSteps: null, createdAt: null, branch: 'release/2.1',
                },
            }),
        ]));
        provider.setGroupMode('branch');

        const row = (provider.getChildren() as ContextGroupTreeItem[])[0];
        assert.strictEqual(row.groupKey, 'release/2.1');
        assert.deepStrictEqual(idsUnder(provider, row), ['p']);
    });

    test('the [no branch recorded] parent exports the chats without a branch', () => {
        const now = new Date().toISOString();
        const provider = new SessionTreeProvider(makeIndex([
            makeSession('a', now, { gitContext: { branch: 'main', repoRoot: 'c:/src/project' } }),
            makeSession('noBranch1', now),
            makeSession('noBranch2', now),
        ]));
        provider.setGroupMode('branch');

        const row = (provider.getChildren() as ContextGroupTreeItem[])
            .find(r => r.groupKey === '[no branch recorded]');
        assert.ok(row, 'the fallback parent must exist');
        assert.deepStrictEqual(idsUnder(provider, row).sort(), ['noBranch1', 'noBranch2']);
        assert.strictEqual(groupExportLabel(row), '[no branch recorded]');
    });

    test('the (untagged) parent exports the chats without tags', () => {
        const now = new Date().toISOString();
        const sidecar = new Map<string, SessionMetadata>([
            ['tagged', { sessionId: 'tagged', tags: ['auth'] }],
        ]);
        const provider = new SessionTreeProvider(makeIndex([
            makeSession('tagged', now),
            makeSession('plain1', now),
            makeSession('plain2', now),
        ], sidecar));
        provider.setGroupMode('tag');

        const rows = provider.getChildren() as ContextGroupTreeItem[];
        const untagged = rows.find(r => r.groupKey === '(untagged)');
        assert.ok(untagged, 'the (untagged) parent must exist');
        assert.deepStrictEqual(idsUnder(provider, untagged).sort(), ['plain1', 'plain2']);
        assert.strictEqual(groupExportLabel(untagged), '(untagged)');

        const auth = rows.find(r => r.groupKey === 'auth');
        assert.ok(auth, 'the tagged group is rendered next to it');
        assert.deepStrictEqual(idsUnder(provider, auth), ['tagged']);
    });
});


suite('Export Group — system buckets and folder rows', () => {
    let dir: string;

    setup(() => { dir = tmpDir(); });
    teardown(() => {
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    const now = new Date().toISOString();

    test('the (uncategorized) folder row exports the chats that are in no folder', async () => {
        const store = new FolderStore(dir);
        const git = await store.createFolder('Git');
        await store.moveSessionToFolder('filed', git.id);

        const provider = new SessionTreeProvider(makeIndex([
            makeSession('filed', now),
            makeSession('loose1', now),
            makeSession('loose2', now),
        ]));
        provider.setFolderStore(store);
        provider.setGroupMode('folder');

        const row = provider.getChildren().find(item => item.id === 'folder:__uncategorized__');
        assert.ok(row, 'Group by Folder renders an (uncategorized) row');
        assert.deepStrictEqual(idsUnder(provider, row).sort(), ['loose1', 'loose2']);
        assert.strictEqual(groupExportLabel(row), '(uncategorized)');
    });

    test('the (unclassified) row exports only chats that are in no folder at all', async () => {
        const autoStore = new FolderStore(dir, AUTO_FOLDER_FILE);
        await autoStore.replaceTree([{ name: 'Git', sessionIds: ['class', 'inUserFolder'] }]);

        const userStore = new FolderStore(dir);
        const mine = await userStore.createFolder('Mine');
        await userStore.moveSessionToFolder('inUserFolder', mine.id);

        const provider = new SessionTreeProvider(makeIndex([
            makeSession('class', now),
            makeSession('inUserFolder', now),
            makeSession('loose', now),
        ]));
        provider.setAutoFolderStore(autoStore);
        provider.setFolderStore(userStore);
        provider.setGroupMode('context');

        const row = provider.getChildren().find(item => item.id === 'autoFolder:__unclassified__');
        assert.ok(row, 'Group by Context renders an (unclassified) row');

        // Regression: a chat filed in the user's own folder was listed here *and*
        // under that folder, while the row's own count excluded it.
        assert.deepStrictEqual(idsUnder(provider, row), ['loose']);
        assert.strictEqual(groupExportLabel(row), '(unclassified)');
    });

    test('a folder row includes its nested subfolders, without duplicates', async () => {
        const store = new FolderStore(dir);
        const git = await store.createFolder('Git');
        const branching = await store.createFolder('Branching', git.id);
        await store.moveSessionToFolder('rootChat', git.id);
        await store.moveSessionToFolder('nestedChat', branching.id);

        const provider = new SessionTreeProvider(makeIndex([
            makeSession('rootChat', now),
            makeSession('nestedChat', now),
        ]));
        provider.setFolderStore(store);
        provider.setGroupMode('folder');

        const row = (provider.getChildren() as FolderGroupTreeItem[])
            .find(item => item.folder.name === 'Git');
        assert.ok(row);
        assert.deepStrictEqual(idsUnder(provider, row).sort(), ['nestedChat', 'rootChat']);
    });

    test('rows that are not groups are not exportable', () => {
        const summary = toSummary(makeSession('x', now));

        assert.strictEqual(groupExportLabel(new SessionTreeItem(summary)), undefined, 'a chat');
        assert.strictEqual(groupExportLabel(new LoadMoreTreeItem(5)), undefined, '"load more"');
        assert.strictEqual(groupExportLabel(undefined), undefined);

        // A folder row keeps its own export (which also brings nested folders), so
        // the group command must not claim it.
        const index = makeIndex([makeSession('x', now)]);
        const folderRow = new FolderGroupTreeItem(
            {
                id: 'f', name: 'Git', parentId: null, sessionIds: [], childFolderIds: [],
                createdAt: now, updatedAt: now, origin: 'user',
            },
            { totalChats: 0, totalSizeBytes: 0, totalSizeFormatted: '0 B', sources: [], models: [] },
            index,
            [],
        );
        assert.strictEqual(groupExportLabel(folderRow), undefined);
    });
});


suite('Export Group — context-menu wiring', () => {

    /** Evaluates a `viewItem == a || viewItem == b` clause for a contextValue. */
    function whenMatches(when: string, contextValue: string): boolean {
        return when.split('||')
            .map(part => part.trim())
            .some(part => {
                const m = /^viewItem\s*==\s*(\S+)$/.exec(part);
                return m ? m[1] === contextValue : false;
            });
    }

    function exportGroupMenuItem(): { command: string; when: string; group: string } {
        const extension = vscode.extensions.getExtension('Veverke.chatwizard');
        assert.ok(extension, 'ChatWizard extension must be installed in the test host');
        const menus = extension!.packageJSON?.contributes?.menus?.['view/item/context'] ?? [];
        const item = menus.find((m: { command?: string }) => m.command === 'chatwizard.exportGroup');
        assert.ok(item, 'exportGroup must be contributed to the Sessions item context menu');
        return item;
    }

    test('the command is declared for every grouping row', () => {
        const item = exportGroupMenuItem();

        assert.strictEqual(item.group, '2_export@1');
        for (const contextValue of ['dateGroup', 'contextGroup', 'folderUncategorized', 'autoFolderUnclassified']) {
            assert.ok(whenMatches(item.when, contextValue), `"${contextValue}" rows must offer the export`);
        }
    });

    test('chats, folders and placeholders keep their existing export entries', () => {
        const item = exportGroupMenuItem();

        assert.ok(!whenMatches(item.when, 'session'), 'a chat has its own Export Session…');
        assert.ok(!whenMatches(item.when, 'session.pinned'));
        assert.ok(!whenMatches(item.when, 'sessionFolder'), 'a folder has Export Folder… (nested folders included)');
        assert.ok(!whenMatches(item.when, 'autoFolder'));
        assert.ok(!whenMatches(item.when, 'autoFolderClassifying'));
        assert.ok(!whenMatches(item.when, 'loadMore'));
    });
});
