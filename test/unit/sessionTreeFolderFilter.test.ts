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

/**
 * The Sessions view must never look *broken* because a folder filter is on.
 *
 * A folder filter hides every chat outside the chosen folders — in Group by
 * Folder that removes the whole `(uncategorized)` bucket, and in Group by Date it
 * leaves a single date group holding the one chat. Bug report: creating a folder
 * and moving a chat into it made the `(uncategorized)` node disappear, and
 * switching to Group by Date showed only that chat under one bucket.
 *
 * Covered here: the filter summary the view announces, the one-click
 * `clearFolderFilter()`, and the checkbox selection mode giving its filter back
 * when it is switched off (the tick that used to survive with no checkbox left).
 */
suite('SessionTreeProvider — folder filter is always visible and clearable', () => {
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

    test('no folder criteria → no summary, no folder filter', () => {
        assert.strictEqual(provider.hasFolderFilter(), false);
        assert.strictEqual(provider.getFolderFilterSummary(), null);

        provider.setFilter({ title: 'docs' }); // an unrelated criterion does not count
        assert.strictEqual(provider.hasFolderFilter(), false);
        assert.strictEqual(provider.getFolderFilterSummary(), null);
    });

    test('the summary names the ticked folder paths and the name term', () => {
        provider.setFilter({ folderIds: [branching] });
        assert.strictEqual(provider.hasFolderFilter(), true);
        assert.strictEqual(provider.getFolderFilterSummary(), 'Git/Branching');

        provider.setFilter({ folderIds: [git, docs] });
        assert.strictEqual(provider.getFolderFilterSummary(), 'Git, Docs');

        provider.setFilter({ folderIds: [git, branching, docs] });
        assert.strictEqual(provider.getFolderFilterSummary(), 'Git, Git/Branching, Docs');

        provider.setFilter({ folderName: 'git' });
        assert.strictEqual(provider.getFolderFilterSummary(), 'name contains "git"');

        // The two ways of choosing folders are both named.
        provider.setFilter({ folderName: 'git', folderIds: [docs] });
        assert.strictEqual(provider.getFolderFilterSummary(), 'name contains "git" · Docs');
    });

    test('the summary truncates long selections with +N', async () => {
        await store.createFolder('Alpha');
        await store.createFolder('Beta');
        const extra = await store.createFolder('Gamma');
        provider.setFilter({ folderIds: [git, branching, docs, extra.id] });
        const summary = provider.getFolderFilterSummary();
        assert.ok(summary?.endsWith('+1'), `summary was: ${summary}`);
    });

    test('a ticked folder hides (uncategorized) — clearing brings every chat back', () => {
        const idsOf = (items: readonly { id?: string }[]): string[] =>
            items.map(item => item.id ?? '').filter(Boolean);

        // Before: every chat is visible and the unfiled one sits in (uncategorized).
        assert.deepStrictEqual(visibleIds(provider), ['s1', 's2', 's3', 's4']);
        assert.ok(idsOf(provider.getChildren()).includes('folder:__uncategorized__'));

        // Ticking a folder (what a checkbox click writes) hides everything else:
        // (uncategorized) disappears entirely — the reported "broken tree".
        provider.setFilter({ folderIds: [docs] });
        assert.deepStrictEqual(visibleIds(provider), ['s3']);
        assert.ok(!idsOf(provider.getChildren()).includes('folder:__uncategorized__'));

        // The one-click way out restores the whole history.
        assert.strictEqual(provider.clearFolderFilter(), true);
        assert.deepStrictEqual(visibleIds(provider), ['s1', 's2', 's3', 's4']);
        assert.ok(idsOf(provider.getChildren()).includes('folder:__uncategorized__'));
        assert.strictEqual(provider.hasFolderFilter(), false);
        assert.ok(!provider.getDescription().includes('⊘'));
    });

    test('switching the checkbox selection mode off drops the folders it ticked', () => {
        provider.setFolderCheckboxMode(true);
        provider.setFilter({ folderIds: [branching] });
        assert.deepStrictEqual(visibleIds(provider), ['s2']);
        assert.strictEqual(provider.isFolderCheckboxMode(), true);

        // Turning the checkboxes off used to leave the filter behind with nothing
        // left to untick — the tree stayed filtered (and looked broken) forever.
        provider.setFolderCheckboxMode(false);
        assert.strictEqual(provider.isFolderCheckboxMode(), false);
        assert.strictEqual(provider.hasFolderFilter(), false);
        assert.deepStrictEqual(visibleIds(provider), ['s1', 's2', 's3', 's4']);
    });

    test('the name filter survives leaving the checkbox mode (only ticks belong to it)', () => {
        provider.setFolderCheckboxMode(true);
        provider.setFilter({ folderName: 'docs' });
        provider.setFolderCheckboxMode(false);
        assert.strictEqual(provider.hasFolderFilter(), true);
        assert.deepStrictEqual(visibleIds(provider), ['s3']);
    });

    test('clearFolderFilter keeps the other criteria and leaves the checkbox mode', () => {
        provider.setFolderCheckboxMode(true);
        provider.setFilter({ title: 'branch', folderIds: [git] });
        assert.deepStrictEqual(visibleIds(provider), ['s2']);

        assert.strictEqual(provider.clearFolderFilter(), true);
        assert.strictEqual(provider.isFolderCheckboxMode(), false);
        assert.deepStrictEqual(visibleIds(provider), ['s2'], 'the title criterion must survive');
        assert.deepStrictEqual(provider.getFilter().title, 'branch');

        // Nothing left to clear.
        assert.strictEqual(provider.clearFolderFilter(), false);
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

        // A folder created by hand inside the classification tree is **yours**:
        // it must not inflate the category count (the reported bug).
        await autoStore.createFolder('Mine', undefined, { origin: 'auto', manual: true });
        assert.deepStrictEqual(provider.getContextTreeStats(), { categories: 2, userFolders: 1 });
        const after = provider.getDescription();
        assert.ok(after.includes('2 categories'), `description was: ${after}`);
        assert.ok(after.includes('1 user folder'), `description was: ${after}`);
        assert.ok(!after.includes('3 categories'), `user folders must not count as categories: ${after}`);
    });

    test('folders of your own tree are user folders, never categories', async () => {
        const summaries = [makeSummary('s1', 'Merge conflict')];
        const autoStore = new FolderStore(dir, AUTO_FOLDER_FILE);
        await autoStore.replaceTree([{ name: 'Git', sessionIds: ['s1'] }]);

        const userStore = new FolderStore(dir);
        const mine = await userStore.createFolder('My Project');
        await userStore.createFolder('Sub', mine.id);

        const provider = new SessionTreeProvider(makeIndex(summaries));
        provider.setAutoFolderStore(autoStore);
        provider.setFolderStore(userStore);
        provider.setGroupMode('context');

        assert.deepStrictEqual(provider.getContextTreeStats(), { categories: 1, userFolders: 2 });
        const description = provider.getDescription();
        assert.ok(description.includes('1 category'), `description was: ${description}`);
        assert.ok(description.includes('2 user folders'), `description was: ${description}`);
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

    test('user folders are counted separately and never as categories', () => {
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
                ['Docs', []],       // a folder the user created (empty, still rendered)
                ['Mine', []],       // another one
            ]),
            total: 1,
            usedLlm: true,
            categoryOrder: ['Git', 'Docs', 'Mine'],
            // The shared structure says Docs + Mine are *user* folders.
            userCategories: ['Docs', 'Mine'],
            userFolderCount: 2,
        } as unknown as KbEngineResult;

        const payload = KbDashboardPanel.buildPayload(result) as {
            categoryCount: number;
            userFolderCount: number;
            slices: unknown[];
        };
        assert.strictEqual(payload.categoryCount, 1, 'only the computed category counts as a category');
        assert.strictEqual(payload.userFolderCount, 2);
        assert.strictEqual(payload.slices.length, 3, 'user folders still render as slices');
    });

    test('the shell renders the labels that show it', () => {
        const html = KbDashboardPanel.getShellHtml();
        assert.ok(html.includes('id="category-count-label"'), 'the KB header is missing the category-count label');
    });
});

suite('KB dashboard — classifying overlay', () => {
    test('the shell carries an overlay with a spinner and a label', () => {
        const html = KbDashboardPanel.getShellHtml();
        assert.ok(html.includes('id="classifying-overlay"'), 'the classifying overlay is missing');
        assert.ok(html.includes('id="classifying-label"'), 'the classifying overlay has no label');
        assert.ok(html.includes('.visible'), 'the overlay has no way to be shown/hidden');
        assert.ok(!html.includes('classifying-chip'), 'the tiny header chip must be gone');
    });

    test('a "classifying" message shows/hides the overlay', () => {
        const html = KbDashboardPanel.getShellHtml();
        assert.ok(
            /classifying-overlay[\s\S]*visible/.test(html),
            'setClassifying() must toggle the overlay',
        );
        assert.ok(
            html.includes("msg.type === 'classifying'"),
            'the webview must handle the classifying message',
        );
    });
});
