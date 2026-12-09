// test/suite/semanticIndexer.test.ts

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SemanticIndexer, SemanticIndexerVsCodeApi, ModelUnavailableDetails } from '../../src/search/semanticIndexer';
import { SemanticIndex } from '../../src/search/semanticIndex';
import { IEmbeddingEngine, ISemanticIndex, SEMANTIC_DIMS, SemanticScope } from '../../src/search/semanticContracts';
import { SemanticSearchResult, SemanticMessageResult } from '../../src/search/types';
import { Session, Message } from '../../src/types/index';

// ── Session fixture ───────────────────────────────────────────────────────────

function makeSession(id: string, text: string): Session {
    const msg: Message = { id: 'msg-1', role: 'user', content: text, codeBlocks: [] };
    return {
        id, title: id, source: 'copilot', workspaceId: 'ws', messages: [msg],
        filePath: `/fake/${id}.jsonl`, createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z',
    };
}

// ── Stub factories ────────────────────────────────────────────────────────────

/** Creates a SemanticIndexerVsCodeApi stub that records the interactions under test. */
function makeVsCodeApiStub(opts: {
    consentResult?: boolean;
    isFirstUse?: boolean;
} = {}): SemanticIndexerVsCodeApi & {
    loadProgressCallCount: number;
    indexingProgressCallCount: number;
    consentCallCount: number;
    modelUnavailableCount: number;
    modelReadyCount: number;
    lastUnavailable: ModelUnavailableDetails | undefined;
} {
    const counts = {
        loadProgressCallCount: 0,
        indexingProgressCallCount: 0,
        consentCallCount: 0,
        modelUnavailableCount: 0,
        modelReadyCount: 0,
    };
    let lastUnavailable: ModelUnavailableDetails | undefined;
    return {
        get loadProgressCallCount() { return counts.loadProgressCallCount; },
        get indexingProgressCallCount() { return counts.indexingProgressCallCount; },
        get consentCallCount() { return counts.consentCallCount; },
        get modelUnavailableCount() { return counts.modelUnavailableCount; },
        get modelReadyCount() { return counts.modelReadyCount; },
        get lastUnavailable() { return lastUnavailable; },
        async showConsentDialog(): Promise<boolean> {
            counts.consentCallCount++;
            return opts.consentResult ?? true;
        },
        isFirstUse(_storagePath: string): boolean {
            return opts.isFirstUse ?? false;
        },
        async loadModelWithProgress(task: (report: (msg: string) => void) => Promise<void>): Promise<void> {
            counts.loadProgressCallCount++;
            await task(() => { /* no-op */ });
        },
        async runIndexingProgress(task: (report: (completed: number, total: number) => void) => Promise<void>): Promise<void> {
            counts.indexingProgressCallCount++;
            await task(() => { /* no-op */ });
        },
        markModelDownloaded(_storagePath: string): void { /* no-op in tests */ },
        showModelReady(): void { counts.modelReadyCount++; },
        showModelUnavailable(details: ModelUnavailableDetails): void {
            counts.modelUnavailableCount++;
            lastUnavailable = details;
        },
    };
}

/** Creates a stub IEmbeddingEngine. */
function makeEngineStub(opts: {
    ready?: boolean;
    loadDelay?: number;
    embedResult?: Float32Array;
    loadError?: Error;
    embedError?: Error;
} = {}): IEmbeddingEngine & { loadCallCount: number; embedCallCount: number; lastEmbedText: string | undefined } {
    const state = { loadCallCount: 0, embedCallCount: 0, lastEmbedText: undefined as string | undefined };
    let ready = opts.ready ?? false;
    return {
        get isReady() { return ready; },
        async load(_onProgress?: (msg: string) => void): Promise<void> {
            state.loadCallCount++;
            if (opts.loadError) { throw opts.loadError; }
            if (opts.loadDelay) {
                await new Promise(r => setTimeout(r, opts.loadDelay));
            }
            ready = true;
        },
        async embed(text: string): Promise<Float32Array> {
            state.embedCallCount++;
            state.lastEmbedText = text;
            if (opts.embedError) { throw opts.embedError; }
            return opts.embedResult ?? new Float32Array(SEMANTIC_DIMS).fill(0.1);
        },
        async embedBatch(texts: string[]): Promise<Float32Array[]> {
            state.embedCallCount += texts.length;
            state.lastEmbedText = texts[texts.length - 1];
            if (opts.embedError) { throw opts.embedError; }
            const base = opts.embedResult ?? new Float32Array(SEMANTIC_DIMS).fill(0.1);
            return texts.map(() => new Float32Array(base));
        },
        get loadCallCount() { return state.loadCallCount; },
        get embedCallCount() { return state.embedCallCount; },
        get lastEmbedText() { return state.lastEmbedText; },
        dispose(): void { /* no-op in tests */ },
    };
}

/** Creates a stub ISemanticIndex. */
function makeIndexStub(): ISemanticIndex & {
    entries: Map<string, Float32Array>;
    saveCalled: number;
    loadCalled: number;
    lastSavedPath: string | undefined;
    lastLoadedPath: string | undefined;
} {
    const entries = new Map<string, Float32Array>();
    const state = { saveCalled: 0, loadCalled: 0, lastSavedPath: undefined as string | undefined, lastLoadedPath: undefined as string | undefined };
    return {
        entries,
        get saveCalled() { return state.saveCalled; },
        get loadCalled() { return state.loadCalled; },
        get lastSavedPath() { return state.lastSavedPath; },
        get lastLoadedPath() { return state.lastLoadedPath; },
        get size() { return entries.size; },
        get sessionCount() {
            const ids = new Set<string>();
            for (const key of entries.keys()) { ids.add(key.split('::').slice(0, -3).join('::')); }
            return ids.size;
        },
        add(sessionId: string, role: 'user' | 'assistant', messageIndex: number, paragraphIndex: number, v: Float32Array) {
            entries.set(`${sessionId}::${role}::${messageIndex}::${paragraphIndex}`, v);
        },
        remove(id: string) {
            for (const k of entries.keys()) {
                if (k.startsWith(`${id}::`)) { entries.delete(k); }
            }
        },
        has(id: string) { return [...entries.keys()].some(k => k.startsWith(`${id}::`)); },
        search(_q: Float32Array, topK: number): SemanticMessageResult[] {
            return [...entries.keys()].slice(0, topK).map(k => {
                const parts = k.split('::');
                return {
                    sessionId: parts.slice(0, parts.length - 3).join('::'),
                    role: parts[parts.length - 3] as 'user' | 'assistant',
                    messageIndex: parseInt(parts[parts.length - 2], 10),
                    paragraphIndex: parseInt(parts[parts.length - 1], 10),
                    score: 1,
                };
            });
        },
        async save(filePath: string) {
            state.saveCalled++;
            state.lastSavedPath = filePath;
        },
        async load(filePath: string) {
            state.loadCalled++;
            state.lastLoadedPath = filePath;
        },
        saveSync(filePath: string): void {
            state.saveCalled++;
            state.lastSavedPath = filePath;
        },
    };
}

/** Builds a ready SemanticIndexer with stubs wired (bypasses first-use check and dialog). */
async function makeReadyIndexer(engineOpts: Parameters<typeof makeEngineStub>[0] = {}) {
    const engine = makeEngineStub(engineOpts);
    const index = makeIndexStub();
    const api = makeVsCodeApiStub({ isFirstUse: false });
    const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-indexer-test-'));
    const indexer = new SemanticIndexer(
        storageDir,
        (_cacheDir) => engine,
        () => index,
        api,
        0,
    );
    await indexer.initialize();
    return { indexer, engine, index, api, storageDir };
}

// ── isReady / indexedCount ────────────────────────────────────────────────────

suite('SemanticIndexer.isReady', () => {
    test('is false before initialize()', () => {
        const engine = makeEngineStub();
        const index = makeIndexStub();
        const api = makeVsCodeApiStub();
        const indexer = new SemanticIndexer('/storage', () => engine, () => index, api);
        assert.strictEqual(indexer.isReady, false);
    });

    test('is true after successful initialize()', async () => {
        const { indexer } = await makeReadyIndexer();
        assert.strictEqual(indexer.isReady, true);
        indexer.dispose();
    });

    test('is false when user declines consent dialog', async () => {
        const engine = makeEngineStub();
        const index = makeIndexStub();
        const api = makeVsCodeApiStub({ isFirstUse: true, consentResult: false });
        const indexer = new SemanticIndexer('/storage', () => engine, () => index, api);
        await indexer.initialize();
        assert.strictEqual(indexer.isReady, false);
        indexer.dispose();
    });
});

suite('SemanticIndexer.indexedCount', () => {
    test('reflects the number of distinct sessions, not vector entries', async () => {
        const { indexer, index } = await makeReadyIndexer();
        assert.strictEqual(indexer.indexedCount, 0);
        index.add('s1', 'user', 0, 0, new Float32Array(SEMANTIC_DIMS));
        assert.strictEqual(indexer.indexedCount, 1);
        // A second vector for the same chat (an assistant paragraph) must not
        // look like a second session: `index.size` counts entries.
        index.add('s1', 'assistant', 1, 0, new Float32Array(SEMANTIC_DIMS));
        assert.strictEqual(index.size, 2);
        assert.strictEqual(indexer.indexedCount, 1);
        index.add('s2', 'user', 0, 0, new Float32Array(SEMANTIC_DIMS));
        assert.strictEqual(index.size, 3);
        assert.strictEqual(indexer.indexedCount, 2);
        indexer.dispose();
    });
});

// ── initialize() ──────────────────────────────────────────────────────────────

suite('SemanticIndexer.initialize', () => {
    test('calls engine.load() and index.load() once', async () => {
        const engine = makeEngineStub();
        const index = makeIndexStub();
        const api = makeVsCodeApiStub({ isFirstUse: false });
        const indexer = new SemanticIndexer('/storage', () => engine, () => index, api);
        await indexer.initialize();
        assert.strictEqual(engine.loadCallCount, 1);
        assert.strictEqual(index.loadCalled, 1);
        indexer.dispose();
    });

    test('is idempotent — second call is a no-op', async () => {
        const { indexer, engine, index } = await makeReadyIndexer();
        await indexer.initialize();
        assert.strictEqual(engine.loadCallCount, 1);
        assert.strictEqual(index.loadCalled, 1);
        indexer.dispose();
    });

    test('passes storage path to index.load()', async () => {
        const engine = makeEngineStub();
        const index = makeIndexStub();
        const api = makeVsCodeApiStub({ isFirstUse: false });
        const indexer = new SemanticIndexer('/my/storage', () => engine, () => index, api);
        await indexer.initialize();
        const expectedPath = path.join('/my/storage', 'semantic-embeddings.bin');
        assert.strictEqual(index.lastLoadedPath, expectedPath, `expected ${expectedPath}, got ${index.lastLoadedPath}`);
        indexer.dispose();
    });

    test('shows consent dialog on first use', async () => {
        let dialogShown = false;
        const engine = makeEngineStub();
        const index = makeIndexStub();
        const api: SemanticIndexerVsCodeApi = {
            isFirstUse: () => true,
            async showConsentDialog() { dialogShown = true; return true; },
            async loadModelWithProgress(task) { await task(() => {}); },
            async runIndexingProgress(task) { await task(() => {}); },
            markModelDownloaded(_storagePath: string): void { /* no-op */ },
            showModelReady(): void { /* no-op */ },
            showModelUnavailable(_details: ModelUnavailableDetails): void { /* no-op */ },
        };
        const indexer = new SemanticIndexer('/storage', () => engine, () => index, api);
        await indexer.initialize();
        assert.strictEqual(dialogShown, true);
        indexer.dispose();
    });

    test('does NOT show dialog if not first use', async () => {
        let dialogShown = false;
        const engine = makeEngineStub();
        const index = makeIndexStub();
        const api: SemanticIndexerVsCodeApi = {
            isFirstUse: () => false,
            async showConsentDialog() { dialogShown = true; return true; },
            async loadModelWithProgress(task) { await task(() => {}); },
            async runIndexingProgress(task) { await task(() => {}); },
            markModelDownloaded(_storagePath: string): void { /* no-op */ },
            showModelReady(): void { /* no-op */ },
            showModelUnavailable(_details: ModelUnavailableDetails): void { /* no-op */ },
        };
        const indexer = new SemanticIndexer('/storage', () => engine, () => index, api);
        await indexer.initialize();
        assert.strictEqual(dialogShown, false);
        indexer.dispose();
    });

    test('decline consent: does not call engine.load()', async () => {
        const engine = makeEngineStub();
        const index = makeIndexStub();
        const api = makeVsCodeApiStub({ isFirstUse: true, consentResult: false });
        const indexer = new SemanticIndexer('/storage', () => engine, () => index, api);
        await indexer.initialize();
        assert.strictEqual(engine.loadCallCount, 0);
        indexer.dispose();
    });

    test('calls loadModelWithProgress during model loading', async () => {
        const engine = makeEngineStub();
        const index = makeIndexStub();
        const api = makeVsCodeApiStub({ isFirstUse: true });
        const indexer = new SemanticIndexer('/storage', () => engine, () => index, api);
        await indexer.initialize();
        assert.strictEqual(api.loadProgressCallCount, 1, 'loadModelWithProgress should be called once during initialize()');
        indexer.dispose();
    });

    test('model load failure degrades gracefully instead of throwing', async () => {
        const engine = makeEngineStub({ loadError: new Error('fetch failed') });
        const index = makeIndexStub();
        const api = makeVsCodeApiStub({ isFirstUse: false });
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-indexer-fail-'));
        const indexer = new SemanticIndexer(storageDir, () => engine, () => index, api);

        await indexer.initialize(); // resolves — the extension keeps working

        assert.strictEqual(indexer.isReady, false);
        assert.ok(indexer.modelLoadError, 'modelLoadError should be set');
        assert.match(indexer.modelLoadError ?? '', /fetch failed/);
        assert.strictEqual(api.modelUnavailableCount, 1, 'one notification only');
        assert.strictEqual(api.lastUnavailable?.kind, 'blocked');
        assert.ok(
            fs.existsSync(path.join(storageDir, 'models', '.chatwizard-model-failed')),
            'failure marker should be recorded',
        );
        await assert.rejects(() => indexer.search('query', 5), /unavailable/i);
        indexer.dispose();
    });

    test('a recorded failure suppresses consent + download progress on the next start', async () => {
        const engine = makeEngineStub();
        const index = makeIndexStub();
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-indexer-retry-'));
        fs.mkdirSync(path.join(storageDir, 'models'), { recursive: true });
        fs.writeFileSync(
            path.join(storageDir, 'models', '.chatwizard-model-failed'),
            JSON.stringify({ at: new Date().toISOString(), kind: 'blocked', message: 'fetch failed' }),
        );
        // isFirstUse=true would normally trigger the consent dialog and the
        // "Downloading AI model…" progress notification.
        const api = makeVsCodeApiStub({ isFirstUse: true });
        const indexer = new SemanticIndexer(storageDir, () => engine, () => index, api);

        await indexer.initialize();

        assert.strictEqual(api.consentCallCount, 0, 'consent was already given');
        assert.strictEqual(api.loadProgressCallCount, 0, 'no download notification on retry');
        assert.strictEqual(engine.loadCallCount, 1);
        assert.strictEqual(indexer.isReady, true);
        assert.ok(
            !fs.existsSync(path.join(storageDir, 'models', '.chatwizard-model-failed')),
            'marker cleared after a successful load',
        );
        indexer.dispose();
    });

    test('repeated failures do not repeat the notification', async () => {
        const engine = makeEngineStub({ loadError: new Error('fetch failed') });
        const index = makeIndexStub();
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-indexer-notify-'));
        fs.mkdirSync(path.join(storageDir, 'models'), { recursive: true });
        fs.writeFileSync(
            path.join(storageDir, 'models', '.chatwizard-model-failed'),
            JSON.stringify({
                at: new Date().toISOString(),
                kind: 'blocked',
                message: 'fetch failed',
                noticeAt: new Date().toISOString(),
            }),
        );
        const api = makeVsCodeApiStub({ isFirstUse: false });
        const indexer = new SemanticIndexer(storageDir, () => engine, () => index, api);

        await indexer.initialize();

        assert.strictEqual(indexer.isReady, false);
        assert.strictEqual(api.modelUnavailableCount, 0, 'notice was shown recently');
        indexer.dispose();
    });
});

// ── scheduleSession() ─────────────────────────────────────────────────────────

suite('SemanticIndexer.scheduleSession', () => {
    test('triggers engine.embed() for a new session', async () => {
        const { indexer, engine } = await makeReadyIndexer();
        indexer.scheduleSession(makeSession('s1', 'hello world'));
        // Wait for async queue to drain
        await new Promise(r => setTimeout(r, 20));
        // 1 title + 1 user message = 2 embed calls
        assert.strictEqual(engine.embedCallCount, 2);
        indexer.dispose();
    });

    test('adds embedding to the index after embedding', async () => {
        const { indexer, index } = await makeReadyIndexer();
        indexer.scheduleSession(makeSession('s1', 'hello world'));
        await new Promise(r => setTimeout(r, 20));
        assert.ok(index.has('s1'), 'session should be in the index');
        indexer.dispose();
    });

    test('skips sessions already in the index', async () => {
        const { indexer, engine, index } = await makeReadyIndexer();
        index.add('s1', 'user', 0, 0, new Float32Array(SEMANTIC_DIMS));
        indexer.scheduleSession(makeSession('s1', 'hello world'));
        await new Promise(r => setTimeout(r, 20));
        assert.strictEqual(engine.embedCallCount, 0, 'already-indexed session must be skipped');
        indexer.dispose();
    });

    test('re-embeds changed sessions but skips unchanged updates', async () => {
        const { indexer, engine } = await makeReadyIndexer();
        const original = makeSession('s1', 'hello world');
        indexer.scheduleSession(original);
        await new Promise(r => setTimeout(r, 30));
        assert.strictEqual(engine.embedCallCount, 2);

        indexer.scheduleSession(original);
        await new Promise(r => setTimeout(r, 20));
        assert.strictEqual(engine.embedCallCount, 2, 'unchanged session must be skipped');

        indexer.scheduleSession(makeSession('s1', 'updated world'));
        await new Promise(r => setTimeout(r, 30));
        assert.strictEqual(engine.embedCallCount, 4, 'changed session must be re-embedded');
        indexer.dispose();
    });

    test('restores fingerprints and embeds only changed sessions after reload', async () => {
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-fingerprint-test-'));
        const api = makeVsCodeApiStub({ isFirstUse: false });
        const firstEngine = makeEngineStub();
        const firstIndexer = new SemanticIndexer(
            storageDir,
            () => firstEngine,
            () => new SemanticIndex(),
            api,
            0,
        );
        await firstIndexer.initialize();
        firstIndexer.scheduleSession(makeSession('s1', 'original world'));
        await new Promise(r => setTimeout(r, 30));
        firstIndexer.dispose();

        const secondEngine = makeEngineStub();
        const secondIndexer = new SemanticIndexer(
            storageDir,
            () => secondEngine,
            () => new SemanticIndex(),
            api,
            0,
        );
        await secondIndexer.initialize();
        secondIndexer.scheduleSession(makeSession('s1', 'original world'));
        await new Promise(r => setTimeout(r, 20));
        assert.strictEqual(secondEngine.embedCallCount, 0, 'unchanged cached session must not re-embed');

        secondIndexer.scheduleSession(makeSession('s1', 'changed world'));
        await new Promise(r => setTimeout(r, 30));
        assert.strictEqual(secondEngine.embedCallCount, 2, 'changed cached session must re-embed');
        secondIndexer.dispose();
    });

    test('drops partial embeddings when a session changes during an in-flight batch', async () => {
        const engine = makeEngineStub();
        const batches: string[][] = [];
        let releaseSecondBatch!: () => void;
        let secondBatchStarted!: () => void;
        const secondBatchReady = new Promise<void>(resolve => { secondBatchStarted = resolve; });
        const realEmbedBatch = engine.embedBatch.bind(engine);
        let batchNumber = 0;
        engine.embedBatch = async (texts: string[]) => {
            batchNumber++;
            batches.push([...texts]);
            if (batchNumber === 2) {
                secondBatchStarted();
                await new Promise<void>(resolve => { releaseSecondBatch = resolve; });
            }
            return realEmbedBatch(texts);
        };

        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-inflight-test-'));
        const index = makeIndexStub();
        const api = makeVsCodeApiStub({ isFirstUse: false });
        const indexer = new SemanticIndexer(storageDir, () => engine, () => index, api, 0);
        await indexer.initialize();

        const makeLargeSession = (content: string): Session => ({
            ...makeSession('s1', content),
            messages: Array.from({ length: 31 }, (_, i) => ({
                id: `msg-${i}`,
                role: 'user' as const,
                content: `${content} ${i}`,
                codeBlocks: [],
            })),
        });

        indexer.scheduleSession(makeLargeSession('original'));
        await secondBatchReady;
        indexer.scheduleSession(makeLargeSession('updated'));
        releaseSecondBatch();

        for (let i = 0; i < 50 && indexer.isIndexing; i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.strictEqual(batches.length, 4, 'updated session should be embedded after stale work is discarded');
        assert.ok(batches[2].every(text => text.startsWith('updated') || text === 's1'));
        assert.ok(batches[3].every(text => text.startsWith('updated')));
        assert.strictEqual(index.size, 32, 'index should contain only the updated session entries');
        indexer.dispose();
    });

    test('is a no-op if indexer is not ready', async () => {
        const engine = makeEngineStub();
        const index = makeIndexStub();
        const api = makeVsCodeApiStub({ isFirstUse: false });
        const indexer = new SemanticIndexer('/storage', () => engine, () => index, api);
        // Not initialized
        indexer.scheduleSession(makeSession('s1', 'hello world'));
        await new Promise(r => setTimeout(r, 20));
        assert.strictEqual(engine.embedCallCount, 0);
    });

    test('queues multiple sessions and processes them all', async () => {
        const { indexer, engine, index } = await makeReadyIndexer();
        indexer.scheduleSession(makeSession('s1', 'text one'));
        indexer.scheduleSession(makeSession('s2', 'text two'));
        indexer.scheduleSession(makeSession('s3', 'text three'));
        await new Promise(r => setTimeout(r, 50));
        // 3 sessions × (1 title + 1 message) = 6 embed calls
        assert.strictEqual(engine.embedCallCount, 6);
        assert.ok(index.has('s1'));
        assert.ok(index.has('s2'));
        assert.ok(index.has('s3'));
        indexer.dispose();
    });

    test('retries on transient embed failure and eventually indexes all sessions', async () => {
        let callCount = 0;
        const engine = makeEngineStub();
        const originalEmbedBatch = engine.embedBatch.bind(engine);
        // Make the first embedBatch call throw, subsequent calls succeed
        (engine as { embedBatch: (texts: string[]) => Promise<Float32Array[]> }).embedBatch = async (texts: string[]) => {
            callCount++;
            if (callCount === 1) { throw new Error('transient error'); }
            return originalEmbedBatch(texts);
        };
        const index = makeIndexStub();
        const api = makeVsCodeApiStub({ isFirstUse: false });
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-indexer-test-'));
        const indexer = new SemanticIndexer(storageDir, () => engine, () => index, api, 0);
        await indexer.initialize();

        // Use sessions with no title so each session produces exactly 1 embed entry.
        const s1: Session = { id: 's1', title: '', source: 'copilot', workspaceId: 'ws',
            messages: [{ id: 'm1', role: 'user', content: 'will fail then retry', codeBlocks: [] }],
            filePath: '/fake/s1.jsonl', createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' };
        const s2: Session = { id: 's2', title: '', source: 'copilot', workspaceId: 'ws',
            messages: [{ id: 'm2', role: 'user', content: 'will succeed on retry', codeBlocks: [] }],
            filePath: '/fake/s2.jsonl', createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' };
        indexer.scheduleSession(s1);
        indexer.scheduleSession(s2);
        await new Promise(r => setTimeout(r, 50));

        // With the batch-parallel approach, all sessions' entries are sent in a
        // single embedBatch call. On transient failure the batch stays in the queue;
        // on retry (second call) it succeeds, so both sessions get indexed.
        assert.ok(index.has('s1'), 's1 should be indexed after retry');
        assert.ok(index.has('s2'), 's2 should be indexed after retry');
        indexer.dispose();
    });

    test('calls runIndexingProgress while queue is non-empty', async () => {
        const { indexer, api } = await makeReadyIndexer({ loadDelay: 0 });
        indexer.scheduleSession(makeSession('s1', 'session text'));
        await new Promise(r => setTimeout(r, 30));
        assert.ok(api.indexingProgressCallCount >= 1, 'runIndexingProgress should have been called');
        indexer.dispose();
    });

    test('runIndexingProgress resolves after queue drains', async () => {
        const { indexer, api } = await makeReadyIndexer();
        indexer.scheduleSession(makeSession('s1', 'text'));
        await new Promise(r => setTimeout(r, 50));
        // Queue has drained — runIndexingProgress task must have resolved
        assert.strictEqual(indexer.isIndexing, false);
        assert.ok(api.indexingProgressCallCount >= 1);
        indexer.dispose();
    });
});

// ── removeSession() ───────────────────────────────────────────────────────────

suite('SemanticIndexer.removeSession', () => {
    test('removes session from the index', async () => {
        const { indexer, index } = await makeReadyIndexer();
        index.add('s1', 'user', 0, 0, new Float32Array(SEMANTIC_DIMS));
        indexer.removeSession('s1');
        assert.ok(!index.has('s1'));
        indexer.dispose();
    });

    test('is a no-op for unknown session IDs', async () => {
        const { indexer, index } = await makeReadyIndexer();
        assert.doesNotThrow(() => indexer.removeSession('unknown'));
        assert.strictEqual(index.size, 0);
        indexer.dispose();
    });
});

// ── search() ──────────────────────────────────────────────────────────────────

suite('SemanticIndexer.search', () => {
    test('rejects if not ready', async () => {
        const engine = makeEngineStub();
        const index = makeIndexStub();
        const api = makeVsCodeApiStub();
        const indexer = new SemanticIndexer('/storage', () => engine, () => index, api);
        await assert.rejects(
            () => indexer.search('query', 10),
            /not ready/,
        );
    });

    test('embeds query and delegates to index.search()', async () => {
        const { indexer, engine, index } = await makeReadyIndexer();
        index.add('s1', 'user', 0, 0, new Float32Array(SEMANTIC_DIMS).fill(0.5));

        const results = await indexer.search('find authentication', 10);
        assert.strictEqual(engine.embedCallCount, 1);
        assert.strictEqual(engine.lastEmbedText, 'find authentication');
        assert.ok(results.length >= 1);
        assert.strictEqual(results[0].sessionId, 's1');
        indexer.dispose();
    });

    test('returns empty array when index is empty', async () => {
        const { indexer } = await makeReadyIndexer();
        const results = await indexer.search('any query', 10);
        assert.deepStrictEqual(results, []);
        indexer.dispose();
    });

    test('respects topK limit', async () => {
        // makeIndexStub.search slices to topK
        const { indexer, index } = await makeReadyIndexer();
        for (let i = 0; i < 5; i++) {
            index.add(`s${i}`, 'user', 0, i, new Float32Array(SEMANTIC_DIMS));
        }
        const results = await indexer.search('query', 3);
        assert.ok(results.length <= 3);
        indexer.dispose();
    });
});

// ── dispose() ─────────────────────────────────────────────────────────────────

suite('SemanticIndexer.dispose', () => {
    test('is idempotent — multiple calls do not throw', async () => {
        const { indexer } = await makeReadyIndexer();
        assert.doesNotThrow(() => { indexer.dispose(); indexer.dispose(); });
    });

    test('triggers a final save', async () => {
        const { indexer, index } = await makeReadyIndexer();
        index.add('s1', 'user', 0, 0, new Float32Array(SEMANTIC_DIMS));
        indexer.dispose();
        // Fire-and-forget save is async; give it a tick to run
        await new Promise(r => setTimeout(r, 10));
        assert.ok(index.saveCalled >= 1, 'dispose should trigger a save');
    });

    test('drains queue without embedding remaining items', async () => {
        const engine = makeEngineStub({ loadDelay: 0 });
        const index = makeIndexStub();
        const api = makeVsCodeApiStub({ isFirstUse: false });
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-indexer-test-'));
        const indexer = new SemanticIndexer(storageDir, () => engine, () => index, api);
        await indexer.initialize();

        // Schedule many sessions, then immediately dispose
        for (let i = 0; i < 20; i++) {
            indexer.scheduleSession(makeSession(`s${i}`, `text ${i}`));
        }
        indexer.dispose();
        await new Promise(r => setTimeout(r, 50));

        // Should not have embedded all 20 sessions (some were drained)
        // At minimum it must not throw; the exact count depends on timing
        assert.ok(engine.embedCallCount <= 20);
    });

    test('scheduleSession after dispose is a no-op', async () => {
        const { indexer, engine } = await makeReadyIndexer();
        indexer.dispose();
        indexer.scheduleSession(makeSession('s1', 'text'));
        await new Promise(r => setTimeout(r, 20));
        assert.strictEqual(engine.embedCallCount, 0);
    });
});



// ── embedBatch sanity guard ───────────────────────────────────────────────────

suite('SemanticIndexer — embedBatch sanity guard', () => {
    test('tolerates short and all-zero vectors returned by the engine', async () => {
        const { indexer, engine, index } = await makeReadyIndexer();

        // Exercise the fast zero-vector probe: undersized vector, all-zero
        // vector, then a healthy one.
        engine.embedBatch = async (texts: string[]) => texts.map((_text, i) => {
            if (i === 0) { return new Float32Array([0, 0]); }
            if (i === 1) { return new Float32Array(SEMANTIC_DIMS); }
            return new Float32Array(SEMANTIC_DIMS).fill(0.25);
        });

        indexer.scheduleSession(makeSession('s1', 'first paragraph. second paragraph. third paragraph.'));
        await new Promise(r => setTimeout(r, 60));

        assert.ok(index.size > 0, 'indexing must continue even when the engine returns junk vectors');
        indexer.dispose();
    });
});

