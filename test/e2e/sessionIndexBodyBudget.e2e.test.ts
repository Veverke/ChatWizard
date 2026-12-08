/**
 * test/e2e/sessionIndexBodyBudget.e2e.test.ts
 *
 * Audit HP‑2 — **the whole session history must not stay resident**.
 *
 * The in-memory index used to hold the full `Session` — every message, every
 * code block — of every chat for the entire process lifetime, and it dropped
 * every derived cache on every write. Memory therefore grew with the user's
 * total history (hundreds of MB on a year of Copilot/Claude usage) and a live
 * chat re-invalidated the O(N) aggregates every few seconds.
 *
 * The fix has three parts, and each one is guarded here against the real code:
 *
 *  1. **Warm start is summaries-only.** `CacheIntegration.loadIntoIndex()` wires
 *     the SQLite cache in as the index's body loader and caps the resident
 *     bodies, then `CacheManager.loadAll()` streams the cache in chunks and
 *     hands over summaries only. Nothing is lost — a body comes back through
 *     `CacheManager.getSession()` when a surface opens it.
 *  2. **Bodies are bounded, never assumed.** The LRU window drops only bodies
 *     that were marked persisted (or arrived from the cache), so a session that
 *     was parsed but not yet written — an archive restore — can never vanish.
 *  3. **Single-session writes patch the caches.** `upsert()` / `remove()` update
 *     the summary cache in place instead of throwing it away, and leave the
 *     file-history index to rebuild lazily.
 *
 * The suites below drive the **real** `CacheIntegration`, the **real**
 * `CacheManager` (a real `chatwizard-cache.db` in a temp folder) and the real
 * `SessionIndex`; only the body loader is faked where a deterministic
 * LRU/budget assertion needs it.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { CacheIntegration } from '../../src/cache/cacheIntegration';
import { DEFAULT_RESIDENT_BODY_BUDGET, SessionIndex } from '../../src/index/sessionIndex';
import type { CodeBlock, Message, Session } from '../../src/types/index';
import { normalisePath } from '../../src/utils/pathNormaliser';
import { removeTempDir } from '../helpers/fsCleanup';

// ── Helpers ────────────────────────────────────────────────────────────────

function message(id: string, role: 'user' | 'assistant', content: string): Message {
    return { id, role, content, codeBlocks: [], timestamp: '2026-01-01T00:00:00Z' };
}

function codeBlock(sessionId: string, messageIndex: number, index: number): CodeBlock {
    return {
        language: 'typescript',
        content: `export const v${index} = ${index};`,
        sessionId,
        messageIndex,
        blockIndexInMessage: index,
    };
}

/**
 * A session with real message payloads and fenced code blocks — the memory the
 * budget is supposed to keep out of the heap.
 */
function makeSession(id: string, overrides: Partial<Session> = {}): Session {
    const blocks = [codeBlock(id, 1, 0), codeBlock(id, 1, 1)];
    return {
        id,
        title: `Chat ${id}`,
        source: 'claude',
        workspaceId: 'ws-e2e',
        workspacePath: '/project',
        model: 'claude-sonnet-4-6',
        filePath: `/store/${id}.jsonl`,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        messages: [
            message(`${id}-u0`, 'user', `prompt of ${id}`),
            { ...message(`${id}-a1`, 'assistant', `answer of ${id} about needle-${id}`), codeBlocks: blocks },
            message(`${id}-u2`, 'user', `follow-up of ${id}`),
            message(`${id}-a3`, 'assistant', `closing answer of ${id}`),
        ],
        ...overrides,
    };
}

/** A loader over a fixed set of sessions, counting how often it is hit. */
function fakeLoader(sessions: Session[]): { load: (id: string) => Session | undefined; calls: string[] } {
    const byId = new Map(sessions.map(s => [s.id, s]));
    const calls: string[] = [];
    return {
        calls,
        load: (id: string): Session | undefined => {
            calls.push(id);
            const original = byId.get(id);
            // A fresh copy every time: proves the index really re-read the body
            // instead of holding on to the object it was handed at ingest.
            return original ? JSON.parse(JSON.stringify(original)) as Session : undefined;
        },
    };
}

// ── 1. Warm start over the real cache: summaries in, bodies on demand ──────

suite('E2E: HP-2 warm start keeps summaries, not session bodies', () => {
    const SESSION_COUNT = 60;
    let dir: string;
    let integration: CacheIntegration;
    let index: SessionIndex;
    let originals: Session[];

    setup(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-hp2-e2e-'));
        integration = new CacheIntegration(dir);
        index = new SessionIndex();
        originals = Array.from({ length: SESSION_COUNT }, (_, i) => makeSession(`s${i}`));
        integration.cacheManager.upsertSessions(originals);
        await integration.loadIntoIndex(index);
    });

    teardown(() => {
        integration.dispose();
        removeTempDir(dir);
    });

    test('the restore keeps no session body resident', () => {
        assert.strictEqual(index.size, SESSION_COUNT, 'every cached session is indexed');
        assert.strictEqual(index.residentBodyCount, 0,
            `a warm start must not hold message bodies (held ${index.residentBodyCount})`);
        assert.ok(index.hasBodyLoader, 'the cache is wired in as the body source');
    });

    test('summaries are complete without any body in memory', () => {
        const summaries = index.getAllSummaries();
        assert.strictEqual(summaries.length, SESSION_COUNT);
        const byId = new Map(summaries.map(s => [s.id, s]));
        for (const original of originals) {
            const summary = byId.get(original.id);
            assert.ok(summary, `summary for ${original.id} is missing`);
            assert.strictEqual(summary.messageCount, original.messages.length);
            assert.strictEqual(summary.userMessageCount, 2);
            assert.strictEqual(summary.assistantMessageCount, 2);
            assert.strictEqual(summary.filePath, original.filePath);
            assert.strictEqual(summary.source, original.source);
        }
        assert.strictEqual(index.residentBodyCount, 0, 'reading summaries must not hydrate bodies');
    });

    test('get() re-hydrates the exact conversation from the cache', () => {
        const original = originals[7];
        const hydrated = index.get(original.id);
        assert.ok(hydrated, 'a restored session must still be readable');
        assert.strictEqual(hydrated.messages.length, original.messages.length);
        assert.deepStrictEqual(
            hydrated.messages.map(m => m.content),
            original.messages.map(m => m.content),
        );
        assert.deepStrictEqual(
            hydrated.messages[1].codeBlocks.map(b => b.content),
            original.messages[1].codeBlocks.map(b => b.content),
            'code blocks survive the round-trip through the cache',
        );
        assert.strictEqual(index.residentBodyCount, 1, 'only the opened conversation is resident');
    });

    test('listings that need content still see every session', () => {
        assert.strictEqual(index.getAllCodeBlocks().length, SESSION_COUNT * 2,
            'the Code Blocks view must not lose blocks of un-hydrated sessions');
        assert.strictEqual(index.getAllPrompts().length, SESSION_COUNT * 2,
            'the Prompt Library must not lose prompts of un-hydrated sessions');
        assert.strictEqual(index.getCodeBlockCount(), SESSION_COUNT * 2);

        const hit = index.search('needle-s42');
        assert.deepStrictEqual(hit.map(s => s.id), ['s42'], 'search still matches message content');

        assert.strictEqual(index.getAllFilePaths().size, SESSION_COUNT);
        assert.strictEqual(index.getSummariesBySource('claude').length, SESSION_COUNT);
        assert.strictEqual(index.getSummariesByWorkspace('ws-e2e').length, SESSION_COUNT);
    });

    test('the resident window stays bounded while every body is touched', () => {
        for (const original of originals) { index.get(original.id); }
        assert.ok(index.residentBodyCount <= DEFAULT_RESIDENT_BODY_BUDGET,
            `resident bodies ${index.residentBodyCount} exceed the budget ${DEFAULT_RESIDENT_BODY_BUDGET}`);
        assert.ok(index.residentBodyCount > 0, 'the most recently opened conversations stay hot');
        // The oldest ones were dropped, and are still readable.
        assert.ok(index.get(originals[0].id), 'an evicted body is reloaded on demand');
    });

    test('a session removed from the cache is reported as unknown, not resurrected', () => {
        const doomed = originals[3];
        integration.cacheManager.removeSession(doomed.id);
        assert.strictEqual(index.get(doomed.id), undefined,
            'a body the cache no longer holds must not be invented');
    });
});

// ── 2. The LRU window and its safety rule ──────────────────────────────────

suite('E2E: HP-2 resident bodies are an LRU window, and only reloadable ones move', () => {
    test('dropped bodies are reloaded, and the evicted ones are the oldest', () => {
        const sessions = Array.from({ length: 20 }, (_, i) => makeSession(`l${i}`));
        const loader = fakeLoader(sessions);
        const index = new SessionIndex();
        index.setBodyLoader(loader.load);
        index.setResidentBodyBudget(5);
        index.batchUpsert(sessions, { retainBodies: false });

        assert.strictEqual(index.residentBodyCount, 0, 'a summary-only batch holds no bodies');

        for (const session of sessions) {
            assert.ok(index.get(session.id), `${session.id} must be readable`);
        }
        assert.ok(index.residentBodyCount <= 5,
            `resident bodies ${index.residentBodyCount} exceed the budget`);
        assert.strictEqual(loader.calls.length, 20, 'every body came from the loader');

        // The most recently touched sessions stay resident: reading them again
        // must not go back to the loader.
        const callsBefore = loader.calls.length;
        index.get('l19');
        index.get('l18');
        assert.strictEqual(loader.calls.length, callsBefore,
            'the tail of the LRU window is served from memory');

        // The head was evicted, so it is re-read — and still complete.
        const reloaded = index.get('l0');
        assert.strictEqual(loader.calls.length, callsBefore + 1);
        assert.strictEqual(reloaded?.messages.length, 4);
    });

    test('a body that was never persisted is never dropped', () => {
        const sessions = [makeSession('parsed'), makeSession('archived')];
        const loader = fakeLoader([sessions[0]]); // only one of them is in the cache
        const index = new SessionIndex();
        index.setBodyLoader(loader.load);
        index.setResidentBodyBudget(1);
        index.batchUpsert(sessions); // parsed in this session → bodies kept

        assert.strictEqual(index.residentBodyCount, 2,
            'nothing may be dropped before it is known to be reloadable');

        // Persist only the first one, then let the budget do its work.
        index.markPersisted(['parsed']);
        assert.strictEqual(index.residentBodyCount, 1, 'the persisted body is evictable');
        assert.strictEqual(index.get('archived')?.id, 'archived',
            'the unpersisted (archive-restored) session is still there');
    });

    test('without a loader every body stays resident, exactly as before', () => {
        const sessions = Array.from({ length: 10 }, (_, i) => makeSession(`n${i}`));
        const index = new SessionIndex();
        index.batchUpsert(sessions, { retainBodies: false }); // no loader → the flag is ignored

        assert.strictEqual(index.residentBodyCount, 10);
        assert.strictEqual(index.get('n3'), sessions[3], 'no copy, no re-hydration');
    });
});

// ── 3. Content-derived paths over a fully dropped history ──────────────────

suite('E2E: HP-2 derived queries stream bodies instead of requiring them resident', () => {
    test('prompts, code blocks, counts, search and file history agree with the originals', () => {
        const sessions = [
            makeSession('a', { importantFiles: ['/project/src/a.ts'] }),
            makeSession('b', { importantFiles: ['/project/src/b.ts'] }),
            makeSession('c', { source: 'copilot', workspaceId: 'ws-other' }),
        ];
        const loader = fakeLoader(sessions);
        const index = new SessionIndex();
        index.setBodyLoader(loader.load);
        index.setResidentBodyBudget(1);
        index.batchUpsert(sessions, { retainBodies: false });

        const prompts = index.getAllPrompts();
        assert.deepStrictEqual(
            Array.from(new Set(prompts.map(p => p.sessionId))).sort(),
            ['a', 'b', 'c'],
            'every session contributes its prompts',
        );

        const blocks = index.getAllCodeBlocks();
        assert.strictEqual(blocks.length, 6, 'two blocks per session');
        assert.strictEqual(new Set(blocks.map(b => b.sessionId)).size, 3);

        assert.deepStrictEqual(index.search('needle-b').map(s => s.id), ['b']);
        assert.deepStrictEqual(
            index.search('needle-c', { source: 'copilot' }).map(s => s.id),
            ['c'],
        );
        assert.deepStrictEqual(index.search('needle-c', { source: 'claude' }), []);

        assert.deepStrictEqual(
            index.getSummariesForFile(normalisePath('/project/src/a.ts')).map(s => s.id),
            ['a'],
            'the file-history index works without an importantFiles body in memory',
        );
        assert.strictEqual(index.getSummariesBySource('copilot').length, 1);

        assert.ok(index.residentBodyCount <= 1,
            `streaming must not end up holding the history (held ${index.residentBodyCount})`);
    });
});

// ── 4. Single-session writes patch the caches instead of dropping them ─────

suite('E2E: HP-2 a live append patches the summary cache instead of rebuilding it', () => {
    function seededIndex(): SessionIndex {
        const index = new SessionIndex();
        index.batchUpsert([
            makeSession('old', { updatedAt: '2026-01-01T00:00:00Z' }),
            makeSession('mid', { updatedAt: '2026-02-01T00:00:00Z' }),
            makeSession('new', { updatedAt: '2026-03-01T00:00:00Z' }),
        ]);
        index.getAllSummaries(); // build the cache once
        return index;
    }

    test('an upsert updates one entry in place, in sorted position', () => {
        const index = seededIndex();
        const cacheBefore = index.getAllSummaries();
        const rebuild = sinon.spy(index as unknown as Record<string, unknown>, '_buildSummaryCache');
        try {
            index.upsert(makeSession('old', { title: 'Bumped', updatedAt: '2026-04-01T00:00:00Z' }));
            const cache = index.getAllSummaries();

            assert.strictEqual(cache, cacheBefore, 'the cached array is reused, not replaced');
            assert.strictEqual(rebuild.callCount, 0, 'no full rebuild for one appended chat');
            assert.deepStrictEqual(cache.map(s => s.id), ['old', 'new', 'mid']);
            assert.strictEqual(cache[0].title, 'Bumped');
            assert.strictEqual(cache.length, 3, 'no duplicate entry for the re-upserted session');
        } finally {
            rebuild.restore();
        }
    });

    test('a remove drops exactly one entry', () => {
        const index = seededIndex();
        const cache = index.getAllSummaries();
        const rebuild = sinon.spy(index as unknown as Record<string, unknown>, '_buildSummaryCache');
        try {
            index.remove('mid');
            assert.strictEqual(rebuild.callCount, 0, 'no full rebuild for one removal');
            assert.deepStrictEqual(cache.map(s => s.id), ['new', 'old']);
        } finally {
            rebuild.restore();
        }
    });

    test('an upsert still invalidates the content listings and the file-history index lazily', () => {
        const index = seededIndex();
        const fileIndex = sinon.spy(index as unknown as Record<string, unknown>, '_buildFileHistoryIndex');
        try {
            index.upsert(makeSession('another', { importantFiles: ['/project/src/x.ts'] }));
            assert.strictEqual(fileIndex.callCount, 0, 'invalidation must not rebuild eagerly');
            assert.deepStrictEqual(
                index.getSummariesForFile(normalisePath('/project/src/x.ts')).map(s => s.id),
                ['another'],
                'the new session is visible to the file-history lookup',
            );
            assert.strictEqual(fileIndex.callCount, 1, 'exactly one lazy rebuild');
        } finally {
            fileIndex.restore();
        }
    });
});
