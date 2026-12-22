/**
 * test/unit/sessionTreeGroupSort.test.ts
 *
 * The Sessions view's single **Sort Sessions…** button has to order the chats
 * in *every* grouping mode — not just the flat list.
 *
 * The regression this guards: each group row expanded its children through its
 * own `.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))`. Choosing
 * Title / Length / Model / Workspace (or a multi-key stack) therefore reordered
 * the flat list and nothing else: inside a date bucket, a folder, a tag group
 * or the `(uncategorized)` / `(unclassified)` buckets every chat stayed
 * newest-first, whatever the button said.
 *
 * Group children now follow `_buildOrderedSummaries()` — pins, then the sort
 * stack, then a manual drag order — so date ↓ is only the *default*, and pins
 * keep floating to the top of their row.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FolderStore } from '../../src/index/folderStore';
import { SessionIndex } from '../../src/index/sessionIndex';
import { SidecarMetadataStore } from '../../src/index/sidecarMetadataStore';
import {
    ContextGroupTreeItem,
    DateGroupTreeItem,
    FolderGroupTreeItem,
    getDateBucket,
    SessionTreeItem,
    SessionTreeProvider,
} from '../../src/views/sessionTreeProvider';
import type { Session } from '../../src/types/index';

const MINUTE = 60_000;

/** An ISO timestamp `minutes` in the past — every fixture lands in one date bucket. */
function ago(minutes: number): string {
    return new Date(Date.now() - minutes * MINUTE).toISOString();
}

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-group-sort-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** `count` messages — the only thing the "length" sort looks at. */
function messages(id: string, count: number): Session['messages'] {
    return Array.from({ length: count }, (_, i) => ({
        id: `${id}-${i}`,
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `message ${i}`,
        codeBlocks: [],
    }));
}

function makeSession(
    id: string,
    title: string,
    updatedAt: string,
    extra: Partial<Session> = {},
): Session {
    return {
        id,
        title,
        source: 'cline',
        workspaceId: 'ws',
        workspacePath: 'c:/src/project',
        messages: messages(id, 4),
        filePath: `c:/src/project/${id}`,
        createdAt: updatedAt,
        updatedAt,
        ...extra,
    };
}

/** Session ids under a row, in the order the tree draws them. */
function idsUnder(
    provider: SessionTreeProvider,
    node?: Parameters<SessionTreeProvider['getChildren']>[0],
): string[] {
    return provider.getChildren(node)
        .filter((n): n is SessionTreeItem => n instanceof SessionTreeItem)
        .map(n => n.summary.id);
}

/**
 * The fixtures are built so that **title order and date order disagree** — a
 * test where "newest" is also "alphabetically first" would pass without the fix.
 *  - `oldest` / "Alpha chat" — the older one, alphabetically first;
 *  - `newest` / "Zebra chat" — the newer one, alphabetically last.
 */
suite('Group rows honour the sort button', () => {
    let dir: string;

    setup(() => { dir = tmpDir(); });
    teardown(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    function seedTwo(index: SessionIndex): void {
        index.upsert(makeSession('oldest', 'Alpha chat', ago(120)));
        index.upsert(makeSession('newest', 'Zebra chat', ago(30)));
    }

    /** The bucket both fixtures land in, whatever day the suite runs on. */
    const BUCKET = getDateBucket(ago(30));

    function bucketRow(provider: SessionTreeProvider): DateGroupTreeItem {
        const row = provider.getChildren().find(
            (n): n is DateGroupTreeItem => n instanceof DateGroupTreeItem && n.bucketLabel === BUCKET,
        );
        assert.ok(row, `expected a "${BUCKET}" bucket`);
        return row;
    }

    // ------------------------------------------------------------------
    // Date buckets
    // ------------------------------------------------------------------

    test('the default sort still shows the newest chat first inside a bucket', () => {
        const index = new SessionIndex();
        seedTwo(index);
        const provider = new SessionTreeProvider(index);
        provider.setGroupMode('date');

        assert.deepStrictEqual(idsUnder(provider, bucketRow(provider)), ['newest', 'oldest'],
            'date ↓ (the default) must keep its newest-first order');
    });

    test('a title sort reorders the chats inside a date bucket', () => {
        const index = new SessionIndex();
        seedTwo(index);
        const provider = new SessionTreeProvider(index);
        provider.setGroupMode('date');

        // Exactly what "Sort Sessions… → Title ↑" does.
        provider.setSortStack([{ key: 'title', direction: 'asc' }]);

        assert.deepStrictEqual(idsUnder(provider, bucketRow(provider)), ['oldest', 'newest'],
            'a title sort must reorder the bucket, not just the flat list');
    });

    test('chats sharing a last-activity stamp fall back to their creation date', () => {
        const index = new SessionIndex();
        // Same last turn — a restored batch, or stamps with a second of
        // resolution. Only the creation date separates them, and the
        // oldest-created one is inserted first on purpose: the old comparator
        // had no tie-break at all and kept exactly this order (issue #112).
        index.upsert(makeSession('created-first', 'Alpha chat', ago(30), { createdAt: ago(600) }));
        index.upsert(makeSession('created-last', 'Zebra chat', ago(30), { createdAt: ago(120) }));

        const provider = new SessionTreeProvider(index);
        provider.setGroupMode('date');

        assert.deepStrictEqual(idsUnder(provider, bucketRow(provider)), ['created-last', 'created-first'],
            'same last turn: the chat that was started later is the more recent one');
    });

    test('a chat with an unusable activity stamp is bucketed by its creation date', () => {
        const index = new SessionIndex();
        index.upsert(makeSession('broken', 'Broken stamp', '', { createdAt: ago(30) }));

        const provider = new SessionTreeProvider(index);
        provider.setGroupMode('date');

        const buckets = provider.getChildren()
            .filter((n): n is DateGroupTreeItem => n instanceof DateGroupTreeItem);
        assert.deepStrictEqual(buckets.map(b => b.bucketLabel), [BUCKET],
            'a missing updatedAt falls back to createdAt — never the literal "undefined NaN" bucket');
        assert.deepStrictEqual(idsUnder(provider, buckets[0]), ['broken']);
    });

    test('a length sort reorders the chats inside a date bucket', () => {
        const index = new SessionIndex();
        index.upsert(makeSession('short', 'Alpha chat', ago(30), { messages: messages('short', 2) }));
        index.upsert(makeSession('long', 'Zebra chat', ago(120), { messages: messages('long', 9) }));

        const provider = new SessionTreeProvider(index);
        provider.setGroupMode('date');
        provider.setSortMode('length'); // its default direction is ↓ → most messages first

        assert.deepStrictEqual(idsUnder(provider, bucketRow(provider)), ['long', 'short'],
            'the length sort must reach inside the bucket too');
    });

    test('pins stay on top of their bucket under a non-date sort', () => {
        const index = new SessionIndex();
        seedTwo(index);
        const provider = new SessionTreeProvider(index);
        provider.setGroupMode('date');
        provider.pin('newest');
        provider.setSortStack([{ key: 'title', direction: 'asc' }]);

        assert.deepStrictEqual(idsUnder(provider, bucketRow(provider)), ['newest', 'oldest'],
            'a pinned chat still floats above its bucket');
    });

    test('switching the sort twice inside a group re-orders it each time', () => {
        const index = new SessionIndex();
        seedTwo(index);
        const provider = new SessionTreeProvider(index);
        provider.setGroupMode('date');
        const row = bucketRow(provider);

        provider.setSortStack([{ key: 'title', direction: 'asc' }]);
        assert.deepStrictEqual(idsUnder(provider, row), ['oldest', 'newest']);

        provider.setSortStack([{ key: 'title', direction: 'desc' }]);
        assert.deepStrictEqual(idsUnder(provider, row), ['newest', 'oldest'],
            'the group must not serve a stale sorted cache');
    });

    // ------------------------------------------------------------------
    // Folder groups (Group by Folder)
    // ------------------------------------------------------------------

    test('a folder row orders its chats by the sort button', async () => {
        const store = new FolderStore(dir);
        const work = await store.createFolder('Work');
        await store.moveSessionToFolder('oldest', work.id);
        await store.moveSessionToFolder('newest', work.id);

        const index = new SessionIndex();
        seedTwo(index);

        const provider = new SessionTreeProvider(index);
        provider.setFolderStore(store);
        provider.setGroupMode('folder');

        const row = (provider.getChildren() as FolderGroupTreeItem[])
            .find(r => r.folder.name === 'Work');
        assert.ok(row, 'expected the "Work" folder row');
        assert.deepStrictEqual(idsUnder(provider, row), ['newest', 'oldest'], 'default: newest first');

        provider.setSortStack([{ key: 'title', direction: 'asc' }]);
        assert.deepStrictEqual(idsUnder(provider, row), ['oldest', 'newest'],
            'Title ↑ reorders the folder ("Alpha chat" before "Zebra chat")');
    });

    test('the (uncategorized) bucket orders its chats by the sort button', async () => {
        const store = new FolderStore(dir);
        const work = await store.createFolder('Work');
        await store.moveSessionToFolder('filed', work.id);

        const index = new SessionIndex();
        seedTwo(index);
        index.upsert(makeSession('filed', 'Middle chat', ago(60)));

        const provider = new SessionTreeProvider(index);
        provider.setFolderStore(store);
        provider.setGroupMode('folder');
        provider.setSortStack([{ key: 'title', direction: 'asc' }]);

        const row = provider.getChildren().find(n => n.id === 'folder:__uncategorized__');
        assert.ok(row, 'expected the (uncategorized) row');
        assert.deepStrictEqual(idsUnder(provider, row), ['oldest', 'newest'],
            'the loose chats follow the sort button as well');
    });

    // ------------------------------------------------------------------
    // Tag groups (Group by Tag)
    // ------------------------------------------------------------------

    test('a tag group orders its chats by the sort button', async () => {
        const index = new SessionIndex();
        seedTwo(index);

        const store = new SidecarMetadataStore(dir);
        await store.patch('oldest', { tags: ['work'] });
        await store.patch('newest', { tags: ['work'] });
        index.setSidecarStore(store, await store.load());

        const provider = new SessionTreeProvider(index);
        provider.setGroupMode('tag');
        provider.setSortStack([{ key: 'title', direction: 'asc' }]);

        const row = provider.getChildren()
            .find((n): n is ContextGroupTreeItem => n instanceof ContextGroupTreeItem && n.groupKey === 'work');
        assert.ok(row, 'expected the "work" tag group');
        assert.deepStrictEqual(idsUnder(provider, row), ['oldest', 'newest'],
            'the tag group follows the sort button too');
    });

    // ------------------------------------------------------------------
    // Group by Context
    // ------------------------------------------------------------------

    test('a Group by Context category orders its chats by the sort button', async () => {
        const autoStore = new FolderStore(dir, 'chatwizard-auto-folders.json');
        await autoStore.replaceTree([{ name: 'Git', sessionIds: ['oldest', 'newest'] }]);

        const index = new SessionIndex();
        seedTwo(index);

        const provider = new SessionTreeProvider(index);
        provider.setAutoFolderStore(autoStore);
        provider.setGroupMode('context');
        provider.setSortStack([{ key: 'title', direction: 'asc' }]);

        const row = provider.getChildren()
            .find((n): n is FolderGroupTreeItem => n instanceof FolderGroupTreeItem && n.folder.name === 'Git');
        assert.ok(row, 'expected the "Git" category row');
        assert.deepStrictEqual(idsUnder(provider, row), ['oldest', 'newest'],
            'a context category follows the sort button as well');
    });
});
