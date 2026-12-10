// test/suite/codeBlockCache.test.ts
//
// Tests for S4: getAllCodeBlocks() / getAllPrompts() caching in SessionIndex.
// Verifies same-reference cache hits and invalidation on mutations.

import * as assert from 'assert';
import { SessionIndex } from '../../src/index/sessionIndex';
import { Session, CodeBlock } from '../../src/types/index';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCodeBlock(sessionId: string, messageIndex: number, i: number): CodeBlock {
    return { language: 'typescript', content: `const x${i} = ${i};`, sessionId, messageIndex };
}

function makeSession(i: number, blockCount = 2): Session {
    const id = `s-${i}`;
    const codeBlocks = Array.from({ length: blockCount }, (_, b) => makeCodeBlock(id, 1, b));
    return {
        id,
        title: `Session ${i}`,
        source: 'claude' as const,
        workspaceId: 'ws',
        workspacePath: '/project',
        messages: [
            { id: `m-${i}-0`, role: 'user', content: `prompt ${i}`, codeBlocks: [] },
            { id: `m-${i}-1`, role: 'assistant', content: `response ${i}`, codeBlocks },
        ],
        filePath: `/tmp/${id}.jsonl`,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
    };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

suite('CodeBlock & Prompt Cache (S4)', () => {

    let index: SessionIndex;

    setup(() => {
        index = new SessionIndex();
    });

    // ------------------------------------------------------------------
    // getAllCodeBlocks — cache identity
    // ------------------------------------------------------------------

    test('two consecutive getAllCodeBlocks() calls return the same array reference', () => {
        index.upsert(makeSession(1));
        const a = index.getAllCodeBlocks();
        const b = index.getAllCodeBlocks();
        assert.strictEqual(a, b, 'Should return the same cached array reference');
    });

    test('getAllCodeBlocks() cache is invalidated after upsert', () => {
        index.upsert(makeSession(1));
        const a = index.getAllCodeBlocks();
        index.upsert(makeSession(2));
        const b = index.getAllCodeBlocks();
        assert.notStrictEqual(a, b, 'Cache must be invalidated after upsert');
    });

    test('getAllCodeBlocks() cache is invalidated after remove', () => {
        index.upsert(makeSession(1));
        const a = index.getAllCodeBlocks();
        index.remove('s-1');
        const b = index.getAllCodeBlocks();
        assert.notStrictEqual(a, b, 'Cache must be invalidated after remove');
    });

    test('getAllCodeBlocks() cache is invalidated after batchUpsert', () => {
        index.upsert(makeSession(1));
        const a = index.getAllCodeBlocks();
        index.batchUpsert([makeSession(2), makeSession(3)]);
        const b = index.getAllCodeBlocks();
        assert.notStrictEqual(a, b, 'Cache must be invalidated after batchUpsert');
    });

    test('getAllCodeBlocks() returns correct count', () => {
        index.batchUpsert([makeSession(1, 3), makeSession(2, 2)]);
        assert.strictEqual(index.getAllCodeBlocks().length, 5);
    });

    // ------------------------------------------------------------------
    // getCodeBlockCount — no allocation
    // ------------------------------------------------------------------

    test('getCodeBlockCount() matches getAllCodeBlocks().length', () => {
        index.batchUpsert([makeSession(1, 4), makeSession(2, 1), makeSession(3, 0)]);
        assert.strictEqual(index.getCodeBlockCount(), index.getAllCodeBlocks().length);
    });

    test('getCodeBlockCount() works without calling getAllCodeBlocks() first', () => {
        index.batchUpsert([makeSession(1, 3), makeSession(2, 2)]);
        // Do NOT call getAllCodeBlocks() first — count must traverse sessions directly
        const count = index.getCodeBlockCount();
        assert.strictEqual(count, 5);
    });

    test('getCodeBlockCount() returns 0 on empty index', () => {
        assert.strictEqual(index.getCodeBlockCount(), 0);
    });

    // ------------------------------------------------------------------
    // getAllPrompts — cache identity
    // ------------------------------------------------------------------

    test('two consecutive getAllPrompts() calls return the same array reference', () => {
        index.upsert(makeSession(1));
        const a = index.getAllPrompts();
        const b = index.getAllPrompts();
        assert.strictEqual(a, b, 'Should return the same cached prompt array reference');
    });

    test('getAllPrompts() cache is invalidated after upsert', () => {
        index.upsert(makeSession(1));
        const a = index.getAllPrompts();
        index.upsert(makeSession(2));
        const b = index.getAllPrompts();
        assert.notStrictEqual(a, b, 'Prompt cache must be invalidated after upsert');
    });

    test('getAllPrompts() cache is invalidated after remove', () => {
        index.upsert(makeSession(1));
        const a = index.getAllPrompts();
        index.remove('s-1');
        const b = index.getAllPrompts();
        assert.notStrictEqual(a, b, 'Prompt cache must be invalidated after remove');
    });

    test('getAllPrompts() returns one prompt per user message', () => {
        index.batchUpsert([makeSession(1), makeSession(2), makeSession(3)]);
        // Each session has 1 user message
        assert.strictEqual(index.getAllPrompts().length, 3);
    });

    // ------------------------------------------------------------------
    // Empty batchUpsert does NOT invalidate cache
    // ------------------------------------------------------------------

    test('empty batchUpsert does not invalidate caches', () => {
        index.upsert(makeSession(1));
        const blocks = index.getAllCodeBlocks();
        const prompts = index.getAllPrompts();
        index.batchUpsert([]);
        assert.strictEqual(index.getAllCodeBlocks(), blocks, 'Empty batchUpsert must not invalidate code block cache');
        assert.strictEqual(index.getAllPrompts(), prompts, 'Empty batchUpsert must not invalidate prompt cache');
    });

    // ------------------------------------------------------------------
    // Performance
    // ------------------------------------------------------------------

    test('getAllCodeBlocks() with 500 sessions + 10 blocks each: a cache hit does not rebuild', () => {
        const sessions = Array.from({ length: 500 }, (_, i) => makeSession(i, 10));
        index.batchUpsert(sessions);

        // Cold build: what one `getAllCodeBlocks()` over 5 000 blocks costs.
        const coldStart = performance.now();
        const cold = index.getAllCodeBlocks();
        const coldMs = performance.now() - coldStart;

        // A hit returns the cached array by reference, so it must cost a
        // fraction of a build. Best-of-N rather than a single sample: this ran
        // on a macos-latest runner at 29.31ms for a property read — a stall
        // elsewhere on the VM, not a cache miss — and a lone `performance.now()`
        // delta of a sub-millisecond operation cannot be a gate on a shared
        // machine. A rebuild would cost ~`coldMs` on *every* sample.
        const attempts = 20;
        let best = Number.POSITIVE_INFINITY;
        for (let i = 0; i < attempts; i++) {
            const t0 = performance.now();
            const cached = index.getAllCodeBlocks();
            const elapsed = performance.now() - t0;
            assert.strictEqual(cached, cold, 'a warm call must return the cached array, not a rebuild');
            best = Math.min(best, elapsed);
        }

        // The absolute 10ms floor keeps the original intent ("a hit is cheap"),
        // the cold build keeps a rebuild from sneaking in under that floor.
        const budgetMs = Math.max(10, coldMs);
        assert.ok(
            best < budgetMs,
            `Cache hit should stay under ${budgetMs.toFixed(2)}ms (best of ${attempts}) ` +
            `but got ${best.toFixed(2)}ms — the cold build took ${coldMs.toFixed(2)}ms`,
        );
    });
});
