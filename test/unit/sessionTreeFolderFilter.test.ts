/**
 * test/unit/sessionTreeFolderFilter.test.ts
 *
 * Tests for the Sessions view's **Filter by Folder** criterion and the
 * folder-row checkboxes that drive it, plus the header metadata added to
 * Group by Context and to the Knowledge Base dashboard.
 *
 * Covered:
 *   • filter by selected folder IDs (subfolders included, both trees)
 *   • filter by folder-name term (matches the folder path)
 *   • filter summary + `hasActiveFilter()` wiring
 *   • folder rows render checkboxes only while the mode is on
 *   • Group by Context header metadata: categories + user-created folders
 *   • KB dashboard header metadata: category count
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { FolderStore } from '../../src/index/folderStore';
import type { SessionIndex } from '../../src/index/sessionIndex';
import { SessionTreeProvider, FolderGroupTreeItem } from '../../src/views/sessionTreeProvider';
import { KbDashboardPanel } from '../../src/analytics/kbDashboardPanel';
import type { KbEngineResult } from '../../src/analytics/kbEngine';
import type { SessionSummary } from '../../src/types/index';

const AUTO_FOLDER_FILE = 'chatwizard-auto-folders.json';

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-folder-filter-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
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

/** Sorted IDs of the sessions the view is showing. */
function visibleIds(provider: SessionTreeProvider): string[] {
    return provider.getSortedSummaries().map(s => s.id).sort();
}

/** Root folder rows of the current grouping. */
function rootFolders(provider: SessionTreeProvider): FolderGroupTreeItem[] {
    return provider.getChildren()
        .filter((item): item is FolderGroupTreeItem => item instanceof FolderGroupTreeItem);
}


suite('SessionTreeProvider — Filter by Folder', () => {
    let dir: string;
    let store: FolderStore;
    let git: string;
    let branching: string;
    let docs: string;
    let provider: SessionTreeProvider;

    setup(async () => {
        dir = tmpDir();
        store = new FolderStore(dir);
        const summaries = [
            makeSummary('s1', 'Merge conflict', '2024-01-03T00:00:00Z'),
            makeSummary('s2', 'Create branch', '2024-01-02T00:00:00Z'),
            makeSummary('s3', 'Write docs', '2024-01-01T00:00:00Z'),
            makeSummary('s4', 'Loose chat', '2024-01-01T00:00:00Z'),
        ];
        const gitFolder = await store.createFolder('Git');
        const branchingFolder = await store.createFolder('Branching', gitFolder.id);
        const docsFolder = await store.createFolder('Docs');
        git = gitFolder.id;
        branching = branchingFolder.id;
        docs = docsFolder.id;
        await store.moveSessionToFolder('s1', git);
        await store.moveSessionToFolder('s2', branching);
        await store.moveSessionToFolder('s3', docs);

        provider = new SessionTreeProvider(makeIndex(summaries));
        provider.setFolderStore(store);
        provider.setGroupMode('folder');
    });

    teardown(() => {
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('a selected folder keeps its own sessions and its subfolders', () => {
        provider.setFilter({ folderIds: [git] });
        assert.deepStrictEqual(visibleIds(provider), ['s1', 's2']);

        provider.setFilter({ folderIds: [branching] });
        assert.deepStrictEqual(visibleIds(provider), ['s2']);
    });

    test('several selected folders are OR-ed; sessions outside them are hidden', () => {
        provider.setFilter({ folderIds: [branching, docs] });
        assert.deepStrictEqual(visibleIds(provider), ['s2', 's3']);
        assert.ok(!visibleIds(provider).includes('s4'), 'an unfiled session must be hidden');
    });

    test('the folder-name term matches the folder path (case-insensitive)', () => {
        provider.setFilter({ folderName: 'git' });
        assert.deepStrictEqual(visibleIds(provider), ['s1', 's2'], '"Git/Branching" must match "git" too');

        provider.setFilter({ folderName: 'branch' });
        assert.deepStrictEqual(visibleIds(provider), ['s2']);

        provider.setFilter({ folderName: 'nothing-matches' });
        assert.deepStrictEqual(visibleIds(provider), [], 'a term that matches no folder keeps nothing');
    });

    test('name and selection combine (AND)', () => {
        provider.setFilter({ folderName: 'git', folderIds: [branching] });
        assert.deepStrictEqual(visibleIds(provider), ['s2']);
    });

    test('the filter is active and named in the view description', () => {
        provider.setFilter({ folderName: 'git' });
        assert.strictEqual(provider.hasActiveFilter(), true);
        assert.ok(
            provider.getDescription().includes('folder:"git"'),
            `description was: ${provider.getDescription()}`,
        );

        provider.setFilter({ folderIds: [git] });
        assert.ok(
            provider.getDescription().includes('folder:Git'),
            `description was: ${provider.getDescription()}`,
        );

        provider.clearFilter();
        assert.strictEqual(provider.hasActiveFilter(), false);
        assert.deepStrictEqual(visibleIds(provider), ['s1', 's2', 's3', 's4']);
    });

    test('moving a session into a filtered folder re-evaluates the filter', async () => {
        provider.setFilter({ folderIds: [git] });
        assert.deepStrictEqual(visibleIds(provider), ['s1', 's2']);

        // FolderStore.save() emits onDidChange → the provider drops its caches.
        await store.moveSessionToFolder('s4', branching);
        assert.deepStrictEqual(visibleIds(provider), ['s1', 's2', 's4']);
    });


    test('folder rows only render checkboxes while the checkbox mode is on', () => {
        const before = rootFolders(provider).find(item => item.label === 'Git');
        assert.ok(before, 'the Git folder must be rendered');
        assert.strictEqual(before!.checkboxState, undefined, 'no checkbox outside the selection mode');

        provider.setFolderCheckboxMode(true);
        const unchecked = rootFolders(provider).find(item => item.label === 'Git');
        assert.strictEqual(unchecked?.checkboxState, vscode.TreeItemCheckboxState.Unchecked);

        provider.setFilter({ folderIds: [git] });
        const rows = rootFolders(provider);
        assert.strictEqual(rows.find(item => item.label === 'Git')?.checkboxState, vscode.TreeItemCheckboxState.Checked);
        assert.strictEqual(rows.find(item => item.label === 'Docs')?.checkboxState, vscode.TreeItemCheckboxState.Unchecked);

        provider.setFolderCheckboxMode(false);
        assert.strictEqual(rootFolders(provider).find(item => item.label === 'Git')?.checkboxState, undefined);
    });

    test('a folder of the auto-classified tree can be filtered too', async () => {
        const autoStore = new FolderStore(dir, AUTO_FOLDER_FILE);
        const tree = await autoStore.replaceTree([{ name: 'Kubernetes', sessionIds: ['s4'] }]);
        const autoFolder = Array.from(tree.values())[0];

        const autoProvider = new SessionTreeProvider(makeIndex([
            makeSummary('s1', 'Git chat'),
            makeSummary('s4', 'Cluster chat'),
        ]));
        autoProvider.setFolderStore(store);
        autoProvider.setAutoFolderStore(autoStore);
        autoProvider.setGroupMode('context');

        autoProvider.setFilter({ folderIds: [autoFolder.id] });
        assert.deepStrictEqual(autoProvider.getSortedSummaries().map(s => s.id), ['s4']);
    });
});

suite('SessionTreeProvider — Group by Context header metadata', () => {
    let dir: string;

    setup(() => { dir = tmpDir(); });
    teardown(() => {
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('the description reports the category count and the user-created folders', async () => {
        const summaries = [makeSummary('s1', 'Merge conflict'), makeSummary('s2', 'Write docs')];
        const autoStore = new FolderStore(dir, AUTO_FOLDER_FILE);
        await autoStore.replaceTree([
            { name: 'Git', sessionIds: ['s1'], children: [{ name: 'Branching', sessionIds: [] }] },
            { name: 'Docs', sessionIds: ['s2'] },
        ]);

        const provider = new SessionTreeProvider(makeIndex(summaries));
        provider.setAutoFolderStore(autoStore);
        provider.setGroupMode('context');

        assert.deepStrictEqual(provider.getContextTreeStats(), { categories: 2, userFolders: 0 });
        const description = provider.getDescription();
        assert.ok(description.includes('2 categories'), `description was: ${description}`);
        assert.ok(description.includes('0 user folders'), `description was: ${description}`);

        // A folder created with Create Folder in the context tree counts as yours.
        await autoStore.createFolder('Mine', undefined, { origin: 'auto', manual: true });
        assert.deepStrictEqual(provider.getContextTreeStats(), { categories: 3, userFolders: 1 });
        const after = provider.getDescription();
        assert.ok(after.includes('3 categories'), `description was: ${after}`);
        assert.ok(after.includes('1 user folder'), `description was: ${after}`);
    });

    test('no metadata before the tree exists', () => {
        const provider = new SessionTreeProvider(makeIndex([makeSummary('s1', 'One')]));
        provider.setAutoFolderStore(new FolderStore(dir, AUTO_FOLDER_FILE));
        provider.setGroupMode('context');

        assert.strictEqual(provider.getContextTreeStats(), null);
        assert.ok(provider.getDescription().includes('context (auto)'));
        assert.ok(!provider.getDescription().includes('categories'));
    });
});

suite('KB dashboard — category count header metadata', () => {
    test('the payload carries the number of top-level categories', () => {
        const entry = {
            sessionId: 's1',
            type: 'Git',
            subtype: 'Branching',
            title: 'Merge conflict',
            summary: 'How to resolve merge conflicts',
            tags: [],
            createdAt: '2024-01-01T00:00:00Z',
            usedLlm: true,
        };
        const result = {
            entries: [entry],
            grouped: new Map<string, unknown[]>([
                ['Git', [entry]],
                ['Docs', []],       // an (empty) folder the user created
            ]),
            total: 1,
            usedLlm: true,
            categoryOrder: ['Git', 'Docs'],
        } as unknown as KbEngineResult;

        const payload = KbDashboardPanel.buildPayload(result) as { categoryCount: number; slices: unknown[] };
        assert.strictEqual(payload.categoryCount, 2);
        assert.strictEqual(payload.slices.length, 2);
    });

    test('the shell renders the label that shows it', () => {
        const html = KbDashboardPanel.getShellHtml();
        assert.ok(html.includes('id="category-count-label"'), 'the KB header is missing the category-count label');
    });
});
