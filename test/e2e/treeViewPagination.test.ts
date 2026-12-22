// test/suite/treeViewPagination.test.ts

import * as assert from 'assert';
import { SessionIndex } from '../../src/index/sessionIndex';
import { Session } from '../../src/types/index';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSession(i: number): Session {
    const id = `sess-${i}`;
    const day = String((i % 28) + 1).padStart(2, '0');
    return {
        id,
        title: `Session ${i}`,
        source: 'claude' as const,
        workspaceId: 'ws-1',
        workspacePath: '/home/user/project',
        messages: [],
        filePath: `/tmp/${id}.jsonl`,
        createdAt: `2026-01-${day}T00:00:00.000Z`,
        updatedAt: `2026-01-${day}T00:00:00.000Z`,
    };
}

// ---------------------------------------------------------------------------
// Performance budgets
//
// The tree does only two things with the summary list: build it (once per index
// mutation) and re-read + slice it (on every refresh, filter change, scroll).
// They are measured apart because they cost different things - the build is
// O(n log n) in the number of sessions, a refresh must be effectively free.
//
// Wall-clock assertions on a shared CI runner are noisy: the test process can be
// descheduled mid-measurement (GC, a co-tenant job, an anti-virus scan). So the
// budgets are looser on CI and the refresh is judged on the median of several
// batches, exactly like the MessageRenderer benchmark. A real regression shows
// up in every batch and still fails; noise does not.
//
// (v1.8.1 release: the previous single-shot "cold build < 50 ms" assertion
// failed at 57.1 ms on macos-latest, having passed minutes earlier in the same
// job - it was timing the cold build, not the per-refresh path it claimed.)
// ---------------------------------------------------------------------------

const ON_CI = Boolean(process.env['CI']);

/** Cold build of 20,000 summaries: walk the heads, sort, build file-history index. */
const COLD_BUILD_BUDGET_MS = ON_CI ? 2000 : 300;
/** One warm refresh: cached getAllSummaries() + slice(0, 200). */
const WARM_REFRESH_BUDGET_MS = ON_CI ? 50 : 10;

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

suite('TreeView Pagination', () => {

    let index: SessionIndex;

    setup(() => {
        index = new SessionIndex();
    });

    // ------------------------------------------------------------------
    // Performance: getChildren() with 20,000 sessions
    // Simulates what getChildren() does: read the summaries, slice(0, 200).
    // The cold build and the warm refresh are asserted separately - see the
    // budget notes at the top of this file.
    // ------------------------------------------------------------------

    test('getChildren with 20,000 sessions: cold build stays linear, warm refresh stays cheap', () => {
        const sessions: Session[] = [];
        for (let i = 0; i < 20_000; i++) {
            sessions.push(makeSession(i));
        }
        index.batchUpsert(sessions);

        // Cold build: the first read pays for the sort and the file-history index.
        const coldStart = performance.now();
        const summaries = index.getAllSummaries();
        const coldElapsed = performance.now() - coldStart;

        assert.strictEqual(summaries.length, 20_000);
        assert.ok(
            coldElapsed < COLD_BUILD_BUDGET_MS,
            `cold build of ${summaries.length} summaries took ${coldElapsed.toFixed(1)} ms - expected < ${COLD_BUILD_BUDGET_MS} ms`
        );

        // Warm refresh: what getChildren() does on every tree refresh / filter change.
        const BATCHES = 5;
        const REFRESHES_PER_BATCH = 20;
        const samples: number[] = [];
        let lastPageLength = -1;
        for (let batch = 0; batch < BATCHES; batch++) {
            const t0 = performance.now();
            for (let r = 0; r < REFRESHES_PER_BATCH; r++) {
                lastPageLength = index.getAllSummaries().slice(0, 200).length;
            }
            samples.push((performance.now() - t0) / REFRESHES_PER_BATCH);
        }
        samples.sort((a, b) => a - b);
        const warmElapsed = samples[Math.floor(samples.length / 2)];

        assert.strictEqual(lastPageLength, 200);
        assert.ok(
            warmElapsed < WARM_REFRESH_BUDGET_MS,
            `warm page refresh took ${warmElapsed.toFixed(2)} ms (median of ${BATCHES} batches of ${REFRESHES_PER_BATCH}) - expected < ${WARM_REFRESH_BUDGET_MS} ms`
        );
    });

    // ------------------------------------------------------------------
    // Sort cache: second call returns same array reference (no re-sort)
    // ------------------------------------------------------------------

    test('sort cache: _buildOrderedSummaries returns same content on repeat call', () => {
        const sessions: Session[] = [];
        for (let i = 0; i < 1_000; i++) {
            sessions.push(makeSession(i));
        }
        index.batchUpsert(sessions);

        const summaries1 = index.getAllSummaries();
        const summaries2 = index.getAllSummaries();

        assert.strictEqual(summaries1.length, summaries2.length);
        assert.strictEqual(summaries1[0].id, summaries2[0].id);
    });

    // ------------------------------------------------------------------
    // Pagination logic
    // ------------------------------------------------------------------

    test('pagination: 20,000 items → page 1 has 200, remaining = 19,800', () => {
        const total = 20_000;
        const visibleCount = 200;
        const all = Array.from({ length: total }, (_, i) => i);
        const visible = all.slice(0, visibleCount);
        const remaining = total - visible.length;

        assert.strictEqual(visible.length, 200);
        assert.strictEqual(remaining, 19_800);
    });

    test('pagination: loadMore increases visible count by 200', () => {
        let visibleCount = 200;
        const total = 500;

        visibleCount += 200; // simulate loadMore
        const visible = Math.min(visibleCount, total);
        const remaining = total - visible;

        assert.strictEqual(visible, 400);
        assert.strictEqual(remaining, 100);
    });

    test('pagination: no LoadMore item when all items fit in first page', () => {
        const total = 150;
        const visibleCount = 200;
        const remaining = total - Math.min(visibleCount, total);

        assert.strictEqual(remaining, 0);
    });

    test('pagination: LoadMore item shown when sessions exceed page size', () => {
        const total = 201;
        const visibleCount = 200;
        const remaining = total - Math.min(visibleCount, total);

        assert.strictEqual(remaining, 1);
        assert.ok(remaining > 0, 'LoadMore item should be shown');
    });

    test('pagination: multiple loadMore cycles drain the list correctly', () => {
        const total = 650;
        let visibleCount = 200;

        // Page 1
        assert.strictEqual(Math.min(visibleCount, total), 200);
        assert.strictEqual(total - 200, 450); // remaining

        // Load more → page 2
        visibleCount += 200;
        assert.strictEqual(Math.min(visibleCount, total), 400);
        assert.strictEqual(total - 400, 250);

        // Load more → page 3
        visibleCount += 200;
        assert.strictEqual(Math.min(visibleCount, total), 600);
        assert.strictEqual(total - 600, 50);

        // Load more → page 4 (shows all)
        visibleCount += 200;
        assert.strictEqual(Math.min(visibleCount, total), total);
        assert.strictEqual(total - total, 0);
    });

    // ------------------------------------------------------------------
    // Cache invalidation on sort/filter change resets visible count
    // ------------------------------------------------------------------

    test('cache invalidation resets visible count to 200', () => {
        // Simulate state: user has loaded extra pages
        let visibleCount = 600;
        let cache: string[] | null = ['a', 'b', 'c'];

        // Simulate sort mode change → invalidate
        cache = null;
        visibleCount = 200;

        assert.strictEqual(cache, null);
        assert.strictEqual(visibleCount, 200);
    });

    test('cache invalidation on filter change resets visible count', () => {
        let visibleCount = 400;
        let cache: string[] | null = ['x'];

        // Simulate filter change → invalidate
        cache = null;
        visibleCount = 200;

        assert.strictEqual(cache, null);
        assert.strictEqual(visibleCount, 200);
    });

    // ------------------------------------------------------------------
    // Large index correctness
    // ------------------------------------------------------------------

    test('getAllSummaries returns correct count for 10,000 sessions', () => {
        const sessions: Session[] = [];
        for (let i = 0; i < 10_000; i++) {
            sessions.push(makeSession(i));
        }
        index.batchUpsert(sessions);

        const summaries = index.getAllSummaries();
        assert.strictEqual(summaries.length, 10_000);
    });

    test('getAllSummaries is sorted newest-first', () => {
        const sessions: Session[] = [];
        for (let i = 0; i < 100; i++) {
            const sess = makeSession(i);
            // Give each session a distinct date. `i` must be a *valid* wall-clock
            // time: the old `T${i}:00:00` string produced `T24:00:00` … `T99:00:00`
            // for most of the list, i.e. unparsable stamps that only sorted because
            // the comparison was lexicographic on the raw string.
            sess.updatedAt = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
            sessions.push(sess);
        }
        index.batchUpsert(sessions);

        const summaries = index.getAllSummaries();
        // First item should have the highest updatedAt (i=99)
        assert.ok(summaries[0].updatedAt > summaries[1].updatedAt,
            'Summaries should be sorted newest-first');
    });

    // ------------------------------------------------------------------
    // CodeBlock group lazy loading: children only computed on expand
    // ------------------------------------------------------------------

    test('lazy children: top-level returns groups, not leaf blocks', () => {
        // Simulate the two-level tree logic:
        // getChildren() with no arg → groups
        // getChildren(group) → leaf items
        const groupCount = 5;
        const blocksPerGroup = 3;

        // Simulate groups
        const groups = Array.from({ length: groupCount }, (_, i) => ({
            sessionId: `sess-${i}`,
            blocks: Array.from({ length: blocksPerGroup }, (_, j) => ({
                language: 'typescript',
                content: `const x = ${j};`,
            })),
        }));

        // Before expand: only group count items visible at top level
        const topLevel = groups.slice(0, 200);
        assert.strictEqual(topLevel.length, groupCount);

        // After expand of first group: only its blocks are returned
        const children = groups[0].blocks;
        assert.strictEqual(children.length, blocksPerGroup);
    });

    test('CodeBlock pagination: top-level groups are paginated', () => {
        const totalGroups = 300;
        const visibleGroupCount = 200;
        const groups = Array.from({ length: totalGroups }, (_, i) => ({ sessionId: `s-${i}` }));

        const visible = groups.slice(0, visibleGroupCount);
        const remaining = totalGroups - visible.length;

        assert.strictEqual(visible.length, 200);
        assert.strictEqual(remaining, 100);
    });
});
