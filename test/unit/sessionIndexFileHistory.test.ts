/**
 * test/unit/sessionIndexFileHistory.test.ts
 *
 * `SessionIndex.getSummariesForFile()` — the precomputed file-history index.
 *
 * Why it matters (HP-1): the CodeLens provider runs for **every** opened file
 * and the status-bar item refreshes on **every** active-editor switch. Both used
 * to answer "which sessions touched this file?" by walking every session × every
 * sidecar path through `sessionTouchesFile` / `sessionMentionsFile`, recomputed
 * from scratch on each call — O(sessions × paths) per file, growing with the
 * user's entire history. Issue #110 removed the synchronous disk I/O from that
 * loop but left the loop itself. The inverted index moves the scan into the
 * cache build, so each lookup costs O(path depth + matches).
 *
 * The index must stay *behaviour-identical* to the four loops it replaced:
 *  - three matching tiers (exact → path suffix → basename) for sidecar entity
 *    paths, but **exact only** for `importantFiles` / Chronicle `importantFiles`
 *    (`sessionTouchesFile` never does fuzzy matching),
 *  - the same retention window as `getAllSummaries()`,
 *  - `updatedAt`-descending order and sidecar custom titles.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { SessionIndex } from '../../src/index/sessionIndex';
import { SidecarMetadataStore } from '../../src/index/sidecarMetadataStore';
import { ExtractedEntities, Session, SessionMetadata } from '../../src/types/index';
import { normalisePath } from '../../src/utils/pathNormaliser';
import { removeTempDir } from '../helpers/fsCleanup';

/** An absolute path that need not exist (`normalisePath` falls back to `path.resolve`). */
function abs(...parts: string[]): string {
    return normalisePath(path.join(os.tmpdir(), 'cw-hp1', ...parts));
}

function makeSession(overrides: Partial<Session> & { id: string }): Session {
    return {
        title: `Session ${overrides.id}`,
        source: 'copilot',
        workspaceId: 'ws',
        workspacePath: '/ws',
        messages: [],
        filePath: `/store/${overrides.id}.jsonl`,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        ...overrides,
    };
}

function entities(filePaths: string[]): ExtractedEntities {
    return { filePaths, functionNames: [], errors: [], decisions: [] };
}

/** Wires a sidecar cache whose `entities.filePaths` are the given session paths. */
function withSidecarPaths(index: SessionIndex, pathsBySession: Record<string, string[]>): void {
    const cache = new Map<string, SessionMetadata>();
    for (const [id, filePaths] of Object.entries(pathsBySession)) {
        cache.set(id, { sessionId: id, entities: entities(filePaths) });
    }
    index.setSidecarStore(new SidecarMetadataStore(os.tmpdir()), cache);
}

function ids(index: SessionIndex, target: string): string[] {
    return index.getSummariesForFile(target).map(s => s.id);
}

suite('SessionIndex.getSummariesForFile (HP-1 file-history index)', () => {
    suite('exact matches', () => {
        test('matches a session whose importantFiles list contains the path', () => {
            const target = abs('proj', 'src', 'target.ts');
            const index = new SessionIndex();
            index.batchUpsert([
                makeSession({ id: 'hit', importantFiles: [abs('proj', 'other.ts'), target] }),
                makeSession({ id: 'miss', importantFiles: [abs('proj', 'other.ts')] }),
            ]);

            assert.deepStrictEqual(ids(index, target), ['hit']);
        });

        test('matches a session through chronicleData.importantFiles', () => {
            const target = abs('proj', 'src', 'chronicle.ts');
            const index = new SessionIndex();
            index.batchUpsert([
                makeSession({
                    id: 'chronicle',
                    chronicleData: {
                        overview: null, workDone: null, technicalDetails: null,
                        nextSteps: null, createdAt: null, importantFiles: [target],
                    },
                }),
            ]);

            assert.deepStrictEqual(ids(index, target), ['chronicle']);
        });

        test('matches a sidecar entity path that is the same absolute file', () => {
            const target = abs('proj', 'src', 'entity.ts');
            const index = new SessionIndex();
            index.upsert(makeSession({ id: 's1' }));
            withSidecarPaths(index, { s1: [target] });

            assert.deepStrictEqual(ids(index, target), ['s1']);
        });

        test('returns nothing for an unrelated path', () => {
            const index = new SessionIndex();
            index.upsert(makeSession({ id: 's1', importantFiles: [abs('proj', 'a.ts')] }));
            withSidecarPaths(index, { s1: [abs('proj', 'b.ts')] });

            assert.deepStrictEqual(ids(index, abs('proj', 'c.ts')), []);
        });

        test('an empty query path is answered without touching the index', () => {
            const index = new SessionIndex();
            index.upsert(makeSession({ id: 's1', importantFiles: [abs('a.ts')] }));
            assert.deepStrictEqual(index.getSummariesForFile(''), []);
        });
    });

    suite('fuzzy tiers (sidecar entity paths only)', () => {
        test('matches a multi-segment relative path by suffix', () => {
            const target = abs('proj', 'src', 'deep', 'suffix.ts');
            const index = new SessionIndex();
            index.upsert(makeSession({ id: 's1' }));
            withSidecarPaths(index, { s1: ['src/deep/suffix.ts'] });

            assert.deepStrictEqual(ids(index, target), ['s1']);
        });

        test('matches a bare filename by basename', () => {
            const target = abs('proj', 'anywhere', 'basename.ts');
            const index = new SessionIndex();
            index.upsert(makeSession({ id: 's1' }));
            withSidecarPaths(index, { s1: ['basename.ts'] });

            assert.deepStrictEqual(ids(index, target), ['s1']);
        });

        test('basename matching is case-insensitive (mirrors sessionMentionsFile tier 3)', () => {
            const target = abs('proj', 'src', 'CaseName.ts');
            const index = new SessionIndex();
            index.upsert(makeSession({ id: 's1' }));
            withSidecarPaths(index, { s1: ['casename.ts'] });

            assert.deepStrictEqual(ids(index, target), ['s1']);
        });

        test('importantFiles never matches fuzzily (sessionTouchesFile is exact-only)', () => {
            const target = abs('proj', 'src', 'only-exact.ts');
            const index = new SessionIndex();
            // A *relative* entry: sessionTouchesFile() can only ever match it exactly,
            // and cheapNormalisePath() resolves it against the process CWD, not the
            // workspace — so it must not be reported as a hit.
            index.upsert(makeSession({ id: 's1', importantFiles: ['only-exact.ts'] }));

            assert.deepStrictEqual(ids(index, target), []);
        });
    });

    suite('result shape', () => {
        test('orders matches by updatedAt descending', () => {
            const target = abs('proj', 'src', 'ordered.ts');
            const index = new SessionIndex();
            index.batchUpsert([
                makeSession({ id: 'old', importantFiles: [target], updatedAt: '2026-01-01T00:00:00.000Z' }),
                makeSession({ id: 'new', importantFiles: [target], updatedAt: '2026-06-01T00:00:00.000Z' }),
                makeSession({ id: 'mid', importantFiles: [target], updatedAt: '2026-03-01T00:00:00.000Z' }),
            ]);

            assert.deepStrictEqual(ids(index, target), ['new', 'mid', 'old']);
        });

        test('returns summaries carrying source/updatedAt and the sidecar custom title', () => {
            const target = abs('proj', 'src', 'titled.ts');
            const index = new SessionIndex();
            index.upsert(makeSession({
                id: 's1', source: 'claude', importantFiles: [target],
                updatedAt: '2026-05-05T10:00:00.000Z',
            }));
            const cache = new Map<string, SessionMetadata>([
                ['s1', { sessionId: 's1', customTitle: 'Renamed by the user' }],
            ]);
            index.setSidecarStore(new SidecarMetadataStore(os.tmpdir()), cache);

            const [summary] = index.getSummariesForFile(target);
            assert.strictEqual(summary.id, 's1');
            assert.strictEqual(summary.title, 'Renamed by the user');
            assert.strictEqual(summary.source, 'claude');
            assert.strictEqual(summary.updatedAt, '2026-05-05T10:00:00.000Z');
        });
    });

    suite('cache invalidation', () => {
        const target = abs('proj', 'src', 'invalidate.ts');

        test('upsert() makes a new session visible', () => {
            const index = new SessionIndex();
            index.upsert(makeSession({ id: 'first', importantFiles: [target] }));
            assert.deepStrictEqual(ids(index, target), ['first']);

            index.upsert(makeSession({
                id: 'second', importantFiles: [target], updatedAt: '2027-01-01T00:00:00.000Z',
            }));
            assert.deepStrictEqual(ids(index, target), ['second', 'first']);
        });

        test('remove() drops the session', () => {
            const index = new SessionIndex();
            index.upsert(makeSession({ id: 'gone', importantFiles: [target] }));
            assert.deepStrictEqual(ids(index, target), ['gone']);

            index.remove('gone');
            assert.deepStrictEqual(ids(index, target), []);
        });

        test('batchUpsert() and clear() refresh the index', () => {
            const index = new SessionIndex();
            index.upsert(makeSession({ id: 'single', importantFiles: [target] }));
            assert.deepStrictEqual(ids(index, target), ['single']);

            index.batchUpsert([makeSession({ id: 'bulk', importantFiles: [target] })]);
            assert.deepStrictEqual(ids(index, target).sort(), ['bulk', 'single']);

            index.clear();
            assert.deepStrictEqual(ids(index, target), []);
        });

        test('setSidecarStore() picks up newly extracted entity paths', () => {
            const index = new SessionIndex();
            index.upsert(makeSession({ id: 's1' }));
            withSidecarPaths(index, { s1: [] });
            assert.deepStrictEqual(ids(index, target), []);

            withSidecarPaths(index, { s1: [target] });
            assert.deepStrictEqual(ids(index, target), ['s1']);
        });

        test('refreshSidecarMeta() picks up entity paths written after activation', async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-hp1-meta-'));
            try {
                const store = new SidecarMetadataStore(dir);
                const index = new SessionIndex();
                index.upsert(makeSession({ id: 's1' }));
                await store.set('s1', { sessionId: 's1', entities: entities([]) });
                index.setSidecarStore(store, await store.load());
                assert.deepStrictEqual(ids(index, target), []);

                await store.set('s1', { sessionId: 's1', entities: entities([target]) });
                await index.refreshSidecarMeta('s1');

                assert.deepStrictEqual(ids(index, target), ['s1']);
            } finally {
                removeTempDir(dir);
            }
        });
    });

    suite('retention window', () => {
        test('sessions outside the retention window are not reported', () => {
            const target = abs('proj', 'src', 'retained.ts');
            const index = new SessionIndex();
            index.batchUpsert([
                makeSession({
                    id: 'recent', importantFiles: [target],
                    updatedAt: new Date().toISOString(),
                }),
                makeSession({
                    id: 'ancient', importantFiles: [target],
                    updatedAt: '2000-01-01T00:00:00.000Z',
                }),
            ]);

            index.setRetentionDays(30);
            assert.deepStrictEqual(ids(index, target), ['recent']);
        });
    });

    suite('no per-lookup rescan', () => {
        const target = abs('proj', 'src', 'hot-path-needle.ts');

        function bigIndex(): SessionIndex {
            const index = new SessionIndex();
            const sessions: Session[] = [];
            for (let i = 0; i < 300; i++) {
                sessions.push(makeSession({ id: `s${i}`, importantFiles: [abs('proj', 'src', `f${i}.ts`)] }));
            }
            index.batchUpsert(sessions);
            return index;
        }

        test('repeated lookups reuse the built index instead of rescanning', () => {
            const index = bigIndex();
            index.getSummariesForFile(target); // prime

            const spy = sinon.spy(index as unknown as Record<string, unknown>, '_buildFileHistoryIndex');
            try {
                for (let i = 0; i < 100; i++) {
                    assert.deepStrictEqual(index.getSummariesForFile(target), []);
                }
                assert.strictEqual(spy.callCount, 0,
                    `lookups must not rebuild the index (rebuilt ${spy.callCount}× over 100 lookups)`);
            } finally {
                spy.restore();
            }
        });

        test('a mutation rebuilds the index exactly once, lazily', () => {
            const index = bigIndex();
            index.getSummariesForFile(target); // prime

            const spy = sinon.spy(index as unknown as Record<string, unknown>, '_buildFileHistoryIndex');
            try {
                index.upsert(makeSession({ id: 'added', importantFiles: [target] }));
                assert.strictEqual(spy.callCount, 0, 'invalidation must not rebuild eagerly');

                assert.deepStrictEqual(ids(index, target), ['added']);
                assert.strictEqual(spy.callCount, 1, 'exactly one rebuild for the first lookup after a change');
            } finally {
                spy.restore();
            }
        });
    });
});

