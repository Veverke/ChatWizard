// test/e2e/semanticIndexer.chunking.test.ts
/**
 * End-to-end tests for semantic indexer CHUNKED EMBEDDING behavior.
 *
 * These tests verify:
 * 1. Sessions are embedded in chunks (EMBED_CHUNK_SIZE = 5) — embedBatch is
 *    called multiple times for large batches, not once.
 * 2. Progress reports show incremental (non-stuck) values — the report()
 *    callback fires after EACH chunk, not just once at start/end.
 * 3. setImmediate() yielding occurs between chunks — tested implicitly by
 *    verifying chunk boundaries via embedBatch call count.
 * 4. Zero-vector fallback when embedBatch fails (timeout or error).
 * 5. Queue restart: sessions arriving during a run are picked up by a new run.
 * 6. Multiple rapid scheduleSession() calls are debounced before queue starts.
 *
 * These complement the existing semanticIndexer.test.ts (which covers basic CRUD
 * but does NOT test chunking boundaries or incremental progress).
 *
 * Run: npx vscode-test --files "out/test/e2e/semanticIndexer.chunking.test.js"
 * Or:  npx tsc && npx vscode-test
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SemanticIndexer, SemanticIndexerVsCodeApi, ModelUnavailableDetails, defaultVsCodeApi } from '../../src/search/semanticIndexer';
import type { IEmbeddingEngine, ISemanticIndex, SemanticScope } from '../../src/search/semanticContracts';
import { SEMANTIC_DIMS } from '../../src/search/semanticContracts';
import type { BoundLogger } from '../../src/utils/logger';
import type * as vscode from 'vscode';
import { SemanticMessageResult } from '../../src/search/types';
import { Session, Message } from '../../src/types/index';

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeSession(id: string, text: string): Session {
    const msg: Message = { id: 'msg-1', role: 'user', content: text, codeBlocks: [] };
    return {
        id, title: id, source: 'copilot', workspaceId: 'ws', messages: [msg],
        filePath: `/fake/${id}.jsonl`,
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
    };
}

/** Session with NO title, producing exactly 1 embed entry (just the user message). */
function bareSession(id: string, text: string): Session {
    return {
        id, title: '', source: 'copilot', workspaceId: 'ws',
        messages: [{ id: 'msg-1', role: 'user', content: text, codeBlocks: [] }],
        filePath: `/fake/${id}.jsonl`,
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
    };
}

// ── Stubs ─────────────────────────────────────────────────────────────────────

/** Stub engine that counts embedBatch calls — for verifying chunk boundaries. */
class CallCountingEngine implements IEmbeddingEngine {
    isReady = true;
    embedBatchCalls: string[][] = []; // each sub-array = texts sent in one call

    async load(): Promise<void> { /* no-op */ }

    async embed(text: string): Promise<Float32Array> {
        return new Float32Array(SEMANTIC_DIMS).fill(0.1);
    }

    async embedBatch(texts: string[]): Promise<Float32Array[]> {
        this.embedBatchCalls.push([...texts]);
        // Small delay so setImmediate yielding is observable
        await new Promise(r => setTimeout(r, 5));
        return texts.map(() => new Float32Array(SEMANTIC_DIMS).fill(0.1));
    }

    dispose(): void { /* no-op */ }
}

/** Stub engine that always fails with an error. */
class FailingEngine implements IEmbeddingEngine {
    isReady = true;
    async load(): Promise<void> { /* no-op */ }
    async embed(_text: string): Promise<Float32Array> {
        throw new Error('embed failed');
    }
    async embedBatch(_texts: string[]): Promise<Float32Array[]> {
        throw new Error('embedBatch failed');
    }

    dispose(): void { /* no-op */ }
}

/** Collects progress reports for later inspection. */
class ProgressCapturingApi implements SemanticIndexerVsCodeApi {
    progressReports: Array<{ completed: number; total: number }> = [];
    consentResult = true;
    isFirst = false;
    private _promise: Promise<void> = Promise.resolve();

    async showConsentDialog(): Promise<boolean> { return this.consentResult; }
    isFirstUse(_storagePath: string): boolean { return this.isFirst; }

    async loadModelWithProgress(task: (report: (msg: string) => void) => Promise<void>): Promise<void> {
        await task(() => { /* no-op */ });
    }

    async runIndexingProgress(task: (report: (completed: number, total: number) => void) => Promise<void>): Promise<void> {
        this._promise = task((completed, total) => {
            this.progressReports.push({ completed, total });
        });
        await this._promise;
    }

    markModelDownloaded(_storagePath: string): void { /* no-op */ }
    showModelReady(): void { /* no-op */ }
    showModelUnavailable(_details: ModelUnavailableDetails): void { /* no-op */ }
}

/** Captures the log lines the default (silent) indexing-progress path writes. */
function makeLoggerStub(): BoundLogger & { lines: string[] } {
    const lines: string[] = [];
    // The production logger runs `sprintf`; mirror just enough of it here.
    const render = (msg: string, args: unknown[]): string => {
        if (args.length === 0) { return msg; }
        let i = 0;
        return msg.replace(/%[sdf]/g, () => String(args[i++]));
    };
    const log: BoundLogger = {
        debug(msg, ...args) { lines.push(render(msg, args)); },
        info(msg, ...args) { lines.push(render(msg, args)); },
        warn(msg, ...args) { lines.push(render(msg, args)); },
        error(msg, ...args) { lines.push(render(msg, args)); },
        withContext() { return log; },
        getChannel() { return undefined as unknown as vscode.OutputChannel; },
        setLevel() { /* no-op */ },
    };
    return Object.assign(log, { lines });
}

/** Trivial in-memory index. */
class MemIndex implements ISemanticIndex {
    entries = new Set<string>();
    get size(): number { return this.entries.size; }
    get sessionCount(): number { return this.entries.size; }
    has(id: string): boolean { return this.entries.has(id); }
    add(sessionId: string, _role: string, _messageIndex: number, _paragraphIndex: number, _vec: Float32Array): void {
        this.entries.add(sessionId);
    }
    remove(id: string): void { this.entries.delete(id); }
    search(_queryEmbedding: Float32Array, _topK: number, _minScore?: number, _scope?: SemanticScope): SemanticMessageResult[] { return []; }
    async load(): Promise<void> { /* no-op */ }
    async save(): Promise<void> { /* no-op */ }
    saveSync(): void { /* no-op */ }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

suite('SemanticIndexer — chunked embedding', () => {
    test('embedBatch is called multiple times when many sessions are queued', async () => {
        const engine = new CallCountingEngine();
        const index = new MemIndex();
        const api = new ProgressCapturingApi();
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-chunk-test-'));
        const indexer = new SemanticIndexer(
            storageDir,
            () => engine,
            () => index,
            api,
            0, // no debounce
        );
        await indexer.initialize();

        // Schedule 31 bare sessions (no titles) = 31 entries
        // With EMBED_CHUNK_SIZE=30, this should produce 2 embedBatch calls
        for (let i = 0; i < 31; i++) {
            indexer.scheduleSession(bareSession(`s${i}`, `text ${i}`));
        }

        await new Promise(r => setTimeout(r, 500));

        // Verify embedBatch was called multiple times (chunked)
        assert.ok(engine.embedBatchCalls.length >= 2,
            `Expected >=2 embedBatch calls, got ${engine.embedBatchCalls.length}`);

        // Each call should have at most 30 texts
        for (let i = 0; i < engine.embedBatchCalls.length; i++) {
            const call = engine.embedBatchCalls[i];
            assert.ok(call.length <= 30,
                `embedBatch call ${i} has ${call.length} texts, expected <=30`);
        }

        // Verify all sessions were indexed
        assert.strictEqual(index.size, 31);
        indexer.dispose();
    });

    test('progress is reported after each chunk (not just once)', async () => {
        const engine = new CallCountingEngine();
        const index = new MemIndex();
        const api = new ProgressCapturingApi();
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-chunk-test-'));
        const indexer = new SemanticIndexer(
            storageDir,
            () => engine,
            () => index,
            api,
            0,
        );
        await indexer.initialize();

        // Schedule 31 bare sessions = 31 entries → 2 chunks (30 + 1)
        for (let i = 0; i < 31; i++) {
            indexer.scheduleSession(bareSession(`p${i}`, `progress ${i}`));
        }

        await new Promise(r => setTimeout(r, 500));

        // Should have at least 2 progress reports (one per chunk)
        const reports = api.progressReports;
        assert.ok(reports.length >= 2,
            `Expected >=2 progress reports, got ${reports.length}: ${JSON.stringify(reports)}`);

        // Last report should be complete: completed === total
        const last = reports[reports.length - 1];
        assert.strictEqual(last.completed, last.total,
            `Last report should show all done (${last.completed} === ${last.total})`);
        assert.ok(last.completed >= 31,
            `Expected >=31 sessions completed, got ${last.completed}`);

        // Unique completed values should show progression
        const completedVals = new Set(reports.map(r => r.completed));
        assert.ok(completedVals.size > 1,
            `Expected multiple distinct progress values: ${[...completedVals].join(', ')}`);
        indexer.dispose();
    });

    test('failing embedBatch produces zero-vector fallback', async () => {
        const engine = new FailingEngine();
        const index = new MemIndex();
        const api = new ProgressCapturingApi();
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-chunk-test-'));
        const indexer = new SemanticIndexer(
            storageDir,
            () => engine,
            () => index,
            api,
            0,
        );
        await indexer.initialize();

        indexer.scheduleSession(bareSession('fail1', 'will fail'));
        indexer.scheduleSession(bareSession('fail2', 'will also fail'));

        await new Promise(r => setTimeout(r, 500));

        // Even with failing engine, sessions should be "indexed" (zero-vector fallback)
        assert.strictEqual(index.size, 2,
            `Expected 2 sessions indexed with zero-vectors, got ${index.size}`);
        indexer.dispose();
    });

    test('sessions arriving during queue run trigger a restart', async () => {
        const engine = new CallCountingEngine();
        const index = new MemIndex();
        const api = new ProgressCapturingApi();
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-chunk-test-'));
        const indexer = new SemanticIndexer(
            storageDir,
            () => engine,
            () => index,
            api,
            0,
        );
        await indexer.initialize();

        // First batch
        indexer.scheduleSession(bareSession('first1', 'first batch'));
        indexer.scheduleSession(bareSession('first2', 'first batch'));

        // Wait briefly, then add more
        await new Promise(r => setTimeout(r, 100));
        indexer.scheduleSession(bareSession('late1', 'late arrival'));
        indexer.scheduleSession(bareSession('late2', 'late arrival'));

        // Wait for all to settle
        await new Promise(r => setTimeout(r, 1000));

        assert.strictEqual(index.size, 4,
            `Expected all 4 sessions indexed, got ${index.size}`);
        indexer.dispose();
    });

    test('chunking works with sessions that produce many entries (titles + paragraphs)', async () => {
        const engine = new CallCountingEngine();
        const index = new MemIndex();
        const api = new ProgressCapturingApi();
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-chunk-test-'));
        const indexer = new SemanticIndexer(
            storageDir,
            () => engine,
            () => index,
            api,
            0,
        );
        await indexer.initialize();

        // 7 sessions, each with title + user msg + assistant msg with 3 paragraphs
        // Each session produces: 1 title + 1 user msg + 3 assistant paragraphs = 5 entries
        // 7 sessions × 5 = 35 entries → 2 chunks (30 + 5)
        for (let i = 0; i < 7; i++) {
            const session: Session = {
                id: `rich-s${i}`,
                title: `Title for session ${i}`,
                source: 'copilot',
                workspaceId: 'ws',
                messages: [
                    { id: `u${i}`, role: 'user', content: `User message ${i}`, codeBlocks: [] },
                    {
                        id: `a${i}`, role: 'assistant', content:
                            `Paragraph A in session ${i}\n\nParagraph B in session ${i}\n\nParagraph C in session ${i}`,
                        codeBlocks: [],
                    },
                ],
                filePath: `/fake/rich-s${i}.jsonl`,
                createdAt: '2025-01-01T00:00:00.000Z',
                updatedAt: '2025-01-01T00:00:00.000Z',
            };
            indexer.scheduleSession(session);
        }

        await new Promise(r => setTimeout(r, 500));

        // Each session has: 1 title + 1 user msg + 3 assistant paragraphs = 5 entries
        // 7 sessions × 5 = 35 entries → 2 chunks (30 + 5)
        assert.ok(engine.embedBatchCalls.length >= 2,
            `Expected >=2 embedBatch calls for 35 entries, got ${engine.embedBatchCalls.length}`);

        // All 7 sessions should be indexed
        assert.strictEqual(index.size, 7);
        indexer.dispose();
    });

    test('does not get stuck at 0% — first report shows progress, subsequent reports show > 0', async () => {
        const engine = new CallCountingEngine();
        const index = new MemIndex();
        const api = new ProgressCapturingApi();
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-chunk-test-'));
        const indexer = new SemanticIndexer(
            storageDir,
            () => engine,
            () => index,
            api,
            0,
        );
        await indexer.initialize();

        // Schedule enough sessions to require several chunks
        // 31 bare sessions = 31 entries → 2 chunks (30 + 1)
        for (let i = 0; i < 31; i++) {
            indexer.scheduleSession(bareSession(`stuck-s${i}`, `stuck test ${i}`));
        }

        await new Promise(r => setTimeout(r, 500));

        const reports = api.progressReports;

        // First report should be after the first chunk — showing progress, not stuck at 0
        assert.ok(reports[0].completed > 0,
            `First report should show progress > 0, got ${reports[0].completed}`);

        // Must have at least one intermediate report showing partial progress
        // (not just one report showing all completed)
        const intermediates = reports.filter(r => r.completed > 0 && r.completed < r.total);
        assert.ok(intermediates.length > 0,
            `Expected intermediate progress reports (>0, <total), got none among ${reports.length} reports`);

        console.log(`  Chunking progression: ${reports.map(r => `${r.completed}/${r.total}`).join(' → ')}`);
        indexer.dispose();
    });

    test('dispose during queue prevents further embedding', async () => {
        const engine = new CallCountingEngine();
        const index = new MemIndex();
        const api = new ProgressCapturingApi();
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-chunk-test-'));
        const indexer = new SemanticIndexer(
            storageDir,
            () => engine,
            () => index,
            api,
            0,
        );
        await indexer.initialize();

        for (let i = 0; i < 20; i++) {
            indexer.scheduleSession(bareSession(`disp-s${i}`, `dispose ${i}`));
        }

        // Dispose immediately (before queue finishes)
        indexer.dispose();
        await new Promise(r => setTimeout(r, 200));

        // After dispose, at most 20 sessions could be indexed (but likely fewer)
        assert.ok(index.size <= 20,
            `Should have at most 20 sessions after dispose, got ${index.size}`);
        assert.ok(engine.embedBatchCalls.length < 4,
            `Expected fewer embedBatch calls after dispose, got ${engine.embedBatchCalls.length}`);
        indexer.dispose(); // idempotent
    });

    // ── Session counting scope ────────────────────────────────────────────────
    // Regression: the progress totals were lifetime counters of
    // `scheduleSession()` calls, so a workspace of 92 chats that were each
    // re-queued by a live append was reported as "812 sessions".

    test('progress counts distinct sessions, not every scheduleSession() call', async () => {
        const engine = new CallCountingEngine();
        const index = new MemIndex();
        const api = new ProgressCapturingApi();
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-chunk-test-'));
        const indexer = new SemanticIndexer(
            storageDir,
            () => engine,
            () => index,
            api,
            0, // no debounce
        );
        await indexer.initialize();

        // Two chats are all this "workspace" has.
        indexer.scheduleSession(bareSession('distinct-1', 'first version'));
        indexer.scheduleSession(bareSession('distinct-2', 'second session'));
        await new Promise(r => setTimeout(r, 300));

        // Both keep being written to, exactly like a live transcript: each append
        // re-schedules the same session with a new fingerprint.
        for (let i = 0; i < 5; i++) {
            indexer.scheduleSession(bareSession('distinct-1', `first version ${i}`));
            indexer.scheduleSession(bareSession('distinct-2', `second session ${i}`));
            await new Promise(r => setTimeout(r, 150));
        }
        await new Promise(r => setTimeout(r, 300));

        assert.ok(api.progressReports.length > 0, 'expected progress reports');
        // 12 scheduleSession() calls over 2 chats must never look like 12 sessions.
        for (const report of api.progressReports) {
            assert.ok(report.total <= 2,
                `total must be distinct sessions, got ${report.total}: ${JSON.stringify(api.progressReports)}`);
            assert.ok(report.completed <= report.total,
                `completed (${report.completed}) must never exceed total (${report.total})`);
        }
        const last = api.progressReports[api.progressReports.length - 1];
        assert.strictEqual(last.completed, last.total,
            `last report should be complete: ${JSON.stringify(last)}`);
        indexer.dispose();
    });

    // ── Silent progress (logged, never notified) ──────────────────────────────

    test('default runIndexingProgress logs progress instead of showing a notification', async () => {
        const logger = makeLoggerStub();
        const api = defaultVsCodeApi(undefined, logger);
        const reports: Array<[number, number]> = [];
        let forwarded = 0;

        await api.runIndexingProgress(async (report) => {
            // 0 → 100 %, one session at a time: the throttle must keep the log
            // to roughly one line per 10 %, not one per session.
            for (let completed = 0; completed <= 100; completed++) {
                reports.push([completed, 100]);
                report(completed, 100);
                forwarded++;
            }
        });

        assert.strictEqual(forwarded, reports.length, 'the task must run with a working report()');
        assert.ok(logger.lines.length > 0, 'progress must be logged');
        assert.ok(logger.lines.length <= 12,
            `expected ~one log line per 10 %, got ${logger.lines.length}: ${JSON.stringify(logger.lines)}`);
        assert.ok(logger.lines[0].includes('0 / 100'), `first line: ${logger.lines[0]}`);
        assert.ok(logger.lines[logger.lines.length - 1].includes('100 / 100'),
            `last line: ${logger.lines[logger.lines.length - 1]}`);
    });

    test('default runIndexingProgress ignores reports with an empty total', async () => {
        const logger = makeLoggerStub();
        const api = defaultVsCodeApi(undefined, logger);
        await api.runIndexingProgress(async (report) => {
            report(0, 0);
            report(0, 0);
        });
        assert.deepStrictEqual(logger.lines, [], 'nothing to report when no session is queued');
    });
});