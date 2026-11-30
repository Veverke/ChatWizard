/**
 * test/unit/sessionTreeContextMode.test.ts
 *
 * Tests the Sessions view's "Group by Context" mode: the auto-classified folder
 * tree is rendered from its own store, **plus** the user's own folders — a folder
 * you create is yours in both grouping modes — and a classification run in flight
 * shows a spinner instead of a partial topic tree.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { FolderStore } from '../../src/index/folderStore';
import type { SessionIndex } from '../../src/index/sessionIndex';
import { SessionTreeProvider, FolderGroupTreeItem, ClassifyingTreeItem } from '../../src/views/sessionTreeProvider';
import type { SessionSummary } from '../../src/types/index';

const AUTO_FOLDER_FILE = 'chatwizard-auto-folders.json';

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-tree-context-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function makeSummary(id: string, title: string, updatedAt = '2024-01-01T00:00:00Z'): SessionSummary {
    return {
        id,
        title,
        source: 'copilot',
        workspaceId: 'ws',
        workspacePath: '/ws',
        filePath: `/ws/${id}.jsonl`,
        messageCount: 2,
        userMessageCount: 1,
        assistantMessageCount: 1,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt,
    };
}

/** Minimal SessionIndex stand-in for tree rendering. */
function makeIndex(summaries: SessionSummary[]): SessionIndex {
    return {
        size: summaries.length,
        getAllSummaries: () => summaries,
        get: () => undefined,
        getSidecarMeta: () => undefined,
        addChangeListener: () => ({ dispose: () => { /* no-op */ } }),
        addTypedChangeListener: () => ({ dispose: () => { /* no-op */ } }),
    } as unknown as SessionIndex;
}

suite('SessionTreeProvider — Group by Context', () => {
    let dir: string;

    setup(() => { dir = tmpDir(); });
    teardown(() => {
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('renders the auto-classified folder tree', async () => {
        const summaries = [makeSummary('s1', 'Merge conflict help'), makeSummary('s2', 'Cleanup branches')];
        const autoStore = new FolderStore(dir, AUTO_FOLDER_FILE);
        await autoStore.replaceTree([{
            name: 'Git',
            sessionIds: ['s1'],
            children: [{ name: 'Branching', sessionIds: ['s2'] }],
        }]);

        const provider = new SessionTreeProvider(makeIndex(summaries));
        provider.setAutoFolderStore(autoStore);
        provider.setGroupMode('context');

        const roots = provider.getChildren();
        assert.strictEqual(roots.length, 1);

        const root = roots[0] as FolderGroupTreeItem;
        assert.strictEqual(root.label, 'Git');
        assert.strictEqual(root.origin, 'auto');
        assert.ok(root.id?.startsWith('autoFolder:'), `unexpected id: ${root.id}`);

        const children = provider.getChildren(root);
        assert.strictEqual(children.length, 2);
        const childFolder = children[0] as FolderGroupTreeItem;
        assert.strictEqual(childFolder.label, 'Branching');
        assert.strictEqual(childFolder.origin, 'auto');

        const directSession = children[1] as { summary?: SessionSummary };
        assert.strictEqual(directSession.summary?.id, 's1');
    });

    test('shows a placeholder before the first classification', () => {
        const provider = new SessionTreeProvider(makeIndex([makeSummary('s1', 'Anything')]));
        const emptyStore = new FolderStore(dir, AUTO_FOLDER_FILE);
        void emptyStore.load();
        provider.setAutoFolderStore(emptyStore);
        provider.setGroupMode('context');

        const roots = provider.getChildren();
        assert.strictEqual(roots.length, 1);
        assert.strictEqual(provider.hasAutoFolders(), false);
    });

    test('the manual folder mode never shows auto-classified folders', async () => {
        const summaries = [makeSummary('s1', 'One')];
        const autoStore = new FolderStore(dir, AUTO_FOLDER_FILE);
        await autoStore.replaceTree([{ name: 'Git', sessionIds: ['s1'] }]);

        const provider = new SessionTreeProvider(makeIndex(summaries));
        provider.setAutoFolderStore(autoStore);
        provider.setFolderStore(new FolderStore(dir));
        provider.setGroupMode('folder');

        const roots = provider.getChildren();
        assert.ok(!roots.some(r => (r as FolderGroupTreeItem).folder?.name === 'Git'));
    });

    test('the view description names the active grouping mode', async () => {
        const provider = new SessionTreeProvider(makeIndex([makeSummary('s1', 'One')]));
        provider.setAutoFolderStore(new FolderStore(dir, AUTO_FOLDER_FILE));
        provider.setGroupMode('context');
        assert.ok(provider.getDescription().includes('context (auto)'));
        assert.strictEqual(provider.isGrouped(), true);
    });

    test('auto folders resolve their parent for tree reveal', async () => {
        const summaries = [makeSummary('s1', 'One')];
        const autoStore = new FolderStore(dir, AUTO_FOLDER_FILE);
        await autoStore.replaceTree([{
            name: 'Git',
            children: [{ name: 'Branching', sessionIds: ['s1'] }],
        }]);

        const provider = new SessionTreeProvider(makeIndex(summaries));
        provider.setAutoFolderStore(autoStore);
        provider.setGroupMode('context');

        const root = provider.getChildren()[0] as FolderGroupTreeItem;
        const child = provider.getChildren(root)[0] as FolderGroupTreeItem;
        const parent = provider.getParent(child) as FolderGroupTreeItem;

        assert.ok(parent instanceof FolderGroupTreeItem);
        assert.strictEqual(parent.label, 'Git');
        assert.strictEqual(parent.origin, 'auto');
    });

    test('shows an (unclassified) bucket for sessions the classifier did not place', async () => {
        const summaries = [
            makeSummary('s1', 'One'),
            makeSummary('s2', 'Two', '2024-02-02T00:00:00Z'),
        ];
        const autoStore = new FolderStore(dir, AUTO_FOLDER_FILE);
        await autoStore.replaceTree([{ name: 'Git', sessionIds: ['s1'] }]);

        const provider = new SessionTreeProvider(makeIndex(summaries));
        provider.setAutoFolderStore(autoStore);
        provider.setGroupMode('context');

        const roots = provider.getChildren();
        assert.strictEqual(roots.length, 2);

        const bucket = roots[1] as vscode.TreeItem;
        assert.strictEqual(bucket.label, '(unclassified)');
        assert.strictEqual(bucket.contextValue, 'autoFolderUnclassified');

        const children = provider.getChildren(bucket);
        assert.strictEqual(children.length, 1);
        assert.strictEqual((children[0] as { summary?: SessionSummary }).summary?.id, 's2');

        // Tree reveal for an unplaced session resolves to the bucket.
        const parent = provider.getParent(children[0]) as vscode.TreeItem;
        assert.strictEqual(parent.id, 'autoFolder:__unclassified__');
    });
});

suite('SessionTreeProvider — a user folder lives in both grouping modes', () => {
    let dir: string;

    setup(() => { dir = tmpDir(); });
    teardown(() => {
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    /** Root rows as `name → origin`. */
    function rootRows(provider: SessionTreeProvider): Array<{ name: string; origin?: string }> {
        return provider.getChildren().map(item => item instanceof FolderGroupTreeItem
            ? { name: item.folder.name, origin: item.origin }
            : { name: String(item.label) });
    }

    test('a folder created under Group by Folder is listed under Group by Context too', async () => {
        const summaries = [makeSummary('s1', 'One'), makeSummary('s2', 'Two')];
        const autoStore = new FolderStore(dir, AUTO_FOLDER_FILE);
        await autoStore.replaceTree([{ name: 'Git', sessionIds: ['s1'] }]);

        // What "Create Folder" writes: the user's own tree.
        const userStore = new FolderStore(dir);
        const mine = await userStore.createFolder('My Project');
        await userStore.moveSessionToFolder('s1', mine.id);

        const provider = new SessionTreeProvider(makeIndex(summaries));
        provider.setAutoFolderStore(autoStore);
        provider.setFolderStore(userStore);

        // Group by Folder: the folder is there (with its chat).
        provider.setGroupMode('folder');
        assert.ok(rootRows(provider).some(r => r.name === 'My Project'));

        // Group by Context: the same folder is listed after the categories.
        provider.setGroupMode('context');
        const rows = rootRows(provider);
        assert.deepStrictEqual(rows.map(r => r.name), ['Git', 'My Project', '(unclassified)']);
        assert.strictEqual(
            rows[1].origin,
            'user',
            'it must stay a *user* folder row (folder actions on it edit your tree)',
        );

        // Its chat is reachable from that row, and it is not also "unclassified".
        const userRow = provider.getChildren()
            .find((item): item is FolderGroupTreeItem =>
                item instanceof FolderGroupTreeItem && item.origin === 'user');
        assert.ok(userRow, 'the user folder row must be rendered');
        assert.deepStrictEqual(
            provider.getChildren(userRow).map(c => (c as { summary?: SessionSummary }).summary?.id),
            ['s1'],
        );
        const bucket = provider.getChildren().find(item => item.id === 'autoFolder:__unclassified__');
        assert.ok(bucket, 'the other chat is still unclassified');
        assert.deepStrictEqual(
            provider.getChildren(bucket).map(c => (c as { summary?: SessionSummary }).summary?.id),
            ['s2'],
        );
    });

    test('expanding a user folder row in Context mode reveals its subfolders', async () => {
        const summaries = [makeSummary('s1', 'One')];
        const userStore = new FolderStore(dir);
        const root = await userStore.createFolder('Root');
        const sub = await userStore.createFolder('Sub', root.id);
        await userStore.moveSessionToFolder('s1', sub.id);

        const provider = new SessionTreeProvider(makeIndex(summaries));
        provider.setAutoFolderStore(new FolderStore(dir, AUTO_FOLDER_FILE));
        provider.setFolderStore(userStore);
        provider.setGroupMode('context');

        const rootRow = provider.getChildren()
            .find((item): item is FolderGroupTreeItem => item instanceof FolderGroupTreeItem);
        assert.ok(rootRow, 'the user folder must be rendered even with no classification yet');
        assert.strictEqual(rootRow.label, 'Root');

        const children = provider.getChildren(rootRow);
        const subRow = children.find((item): item is FolderGroupTreeItem => item instanceof FolderGroupTreeItem);
        assert.strictEqual(subRow?.label, 'Sub');
        assert.strictEqual(subRow?.origin, 'user');

        // Reveal resolves through the user tree.
        const parent = provider.getParent(subRow!) as FolderGroupTreeItem;
        assert.strictEqual(parent.label, 'Root');
    });
});


suite('SessionTreeProvider — spinner while a classification runs', () => {
    let dir: string;

    setup(() => { dir = tmpDir(); });
    teardown(() => {
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('no topic folder is listed while the run is in flight', async () => {
        const summaries = [makeSummary('s1', 'One'), makeSummary('s2', 'Two')];
        const autoStore = new FolderStore(dir, AUTO_FOLDER_FILE);
        await autoStore.replaceTree([
            { name: 'Git', sessionIds: ['s1'] },
            { name: 'Docs', sessionIds: ['s2'] },
        ]);

        const provider = new SessionTreeProvider(makeIndex(summaries));
        provider.setAutoFolderStore(autoStore);
        provider.setGroupMode('context');
        assert.strictEqual(provider.getChildren().length, 2, 'both categories before the run');

        provider.setClassificationBusy(true, 'Classifying 12 chats…');
        const rows = provider.getChildren();
        assert.strictEqual(rows.length, 1, 'only the spinner row may remain');
        const spinner = rows[0] as ClassifyingTreeItem;
        assert.ok(spinner instanceof ClassifyingTreeItem);
        assert.strictEqual(spinner.id, 'autoFolder:__classifying__');
        assert.strictEqual((spinner.iconPath as vscode.ThemeIcon).id, 'loading~spin');
        assert.strictEqual(spinner.description, 'Classifying 12 chats…');

        // The title says what the view is doing instead of reporting categories.
        const description = provider.getDescription();
        assert.ok(description.includes('classifying…'), `description was: ${description}`);
        assert.ok(!description.includes('categor'), `no partial category count while running: ${description}`);

        provider.setClassificationBusy(false);
        assert.strictEqual(provider.getChildren().length, 2, 'the categories come back when the run ends');
        assert.ok(!provider.getChildren().some(item => item instanceof ClassifyingTreeItem));
        assert.ok(provider.getDescription().includes('2 categories'));
    });

    test('the spinner does not affect the other grouping modes', () => {
        const provider = new SessionTreeProvider(makeIndex([makeSummary('s1', 'One')]));
        provider.setAutoFolderStore(new FolderStore(dir, AUTO_FOLDER_FILE));
        provider.setFolderStore(new FolderStore(dir));
        provider.setGroupMode('folder');
        provider.setClassificationBusy(true, 'Classifying 3 chats…');

        assert.ok(!provider.getChildren().some(item => item instanceof ClassifyingTreeItem));
        assert.ok(!provider.getDescription().includes('classifying…'));
    });
});

