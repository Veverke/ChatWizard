/**
 * test/unit/sessionWebviewPanel.renderSignature.test.ts
 *
 * Regression tests for "the reader keeps showing the pre-upgrade, prose-only
 * transcript" — the complaint that reasoning / tool / edit chips never appeared
 * for a chat that had already been rendered once.
 *
 * The reader caches rendered HTML per message and used to key that cache on
 * `session.updatedAt` alone. `updatedAt` is derived from the *transcript's* own
 * timestamps, so a **re-parse** that gains information the earlier parse did not
 * have (the block pass that fills `messages[].blocks`, a changed
 * `chatwizard.maxBlockPayloadChars`, a re-projection after the execution-pipeline
 * cutover) leaves it byte-identical: the stale prose-only HTML was served
 * forever, even on reopen.
 *
 * Covered here:
 *   • `sessionRenderSignature` moves when blocks are added and stays put for a
 *     retitle;
 *   • the render-cache key therefore changes, and the dead entry is retired;
 *   • `refreshSession()` re-streams an **open** reader that gained blocks, is a
 *     no-op when the rendered output cannot have changed, and ignores sessions
 *     with no reader open.
 */

import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
import { SessionWebviewPanel } from '../../src/views/sessionWebviewPanel';
import { sessionRenderSignature } from '../../src/utils/messageBlocks';
import type { Message, MessageBlock, Session } from '../../src/types/index';

type Posted = { [key: string]: any };

const SESSION_ID = 'render-signature-session';

function message(id: string, role: 'user' | 'assistant', content: string, blocks?: MessageBlock[]): Message {
    const msg: Message = { id, role, content, codeBlocks: [], timestamp: '2024-01-01T00:00:00Z' };
    if (blocks && blocks.length > 0) { msg.blocks = blocks; }
    return msg;
}

function thinking(title: string, text: string): MessageBlock {
    return { kind: 'thinking', text, title };
}

function makeSession(messages: Message[], title = 'Render signature'): Session {
    return {
        id: SESSION_ID,
        title,
        source: 'copilot',
        workspaceId: 'ws1',
        filePath: path.join(os.tmpdir(), `${SESSION_ID}.jsonl`),
        createdAt: '2024-01-01T00:00:00Z',
        // Deliberately identical in every scenario: a transcript timestamp does
        // not move when the *parser* learns something new.
        updatedAt: '2024-01-01T00:00:00Z',
        model: 'gpt-4',
        messages,
    };
}

/** The prose-only parse of a turn (what a pre-blocks build produced). */
function proseOnlySession(): Session {
    return makeSession([
        message('m1', 'user', 'implement phase 1'),
        message('m2', 'assistant', 'I will read the work plan.\n\n'),
    ]);
}

/** The same turn after the block pass: reasoning + a tool chip. */
function withBlocksSession(): Session {
    return makeSession([
        message('m1', 'user', 'implement phase 1'),
        message('m2', 'assistant', 'I will read the work plan.\n\n', [
            thinking('Reviewed work-plan.md', 'Let me start by reading the work plan.'),
            { kind: 'text', text: 'I will read the work plan.\n\n' },
            { kind: 'tool', toolId: 'read_files', label: 'Read work-plan.md' },
        ]),
    ]);
}

/** Flush the `setImmediate` chain `_startStream` uses to post its chunks. */
async function flush(): Promise<void> {
    for (let i = 0; i < 5; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
}

/**
 * Registers a fake open reader for `session`, mirroring the state `show()` sets:
 * the panel state, its render signature and the rendered-HTML cache entry the
 * panel would have created for it.
 */
function openReader(session: Session): { posted: Posted[]; state: any; cachedKey: string } {
    const posted: Posted[] = [];
    const visibleMessages = (SessionWebviewPanel as any)._visibleMessagesOf(session);
    const renderedMessages = new Array<string | null>(visibleMessages.length).fill('<p>stale prose HTML</p>');
    const state: any = {
        session,
        visibleMessages,
        renderedMessages,
        renderSignature: sessionRenderSignature(session),
        windowStart: 0,
        windowEnd: visibleMessages.length,
        streamVersion: 1,
        streamInFlight: false,
        assistantLabel: 'Copilot',
        panel: { webview: { postMessage: (m: Posted) => { posted.push(m); return true; } } },
    };
    (SessionWebviewPanel as any)._panelState.set(SESSION_ID, state);

    const cachedKey = (SessionWebviewPanel as any)._renderCacheKey(session);
    (SessionWebviewPanel as any)._renderCache.set(cachedKey, renderedMessages);
    return { posted, state, cachedKey };
}

function closeReader(): void {
    (SessionWebviewPanel as any)._panelState.delete(SESSION_ID);
    (SessionWebviewPanel as any)._renderCacheForget(SESSION_ID);
}

suite('Reader render signature — a re-parse must not serve stale HTML', () => {
    suiteSetup(() => {
        // Keep the reader's LRU cache deterministic across the suite.
        (SessionWebviewPanel as any)._renderCache.clear();
    });

    teardown(() => {
        closeReader();
    });

    test('the signature moves when a turn gains blocks, with `updatedAt` unchanged', () => {
        const before = proseOnlySession();
        const after = withBlocksSession();

        assert.strictEqual(before.updatedAt, after.updatedAt);
        assert.notStrictEqual(
            sessionRenderSignature(before),
            sessionRenderSignature(after),
            'a parse that added blocks must produce a different render signature'
        );
        // Both the block count and the non-text block count are part of it.
        assert.ok(sessionRenderSignature(after).includes('.b3.'), sessionRenderSignature(after));
        assert.ok(sessionRenderSignature(after).includes('.n2.'), sessionRenderSignature(after));
    });

    test('the signature does not move for a retitle', () => {
        const session = withBlocksSession();
        const retitled: Session = { ...session, title: 'Renamed by the user' };
        assert.strictEqual(
            sessionRenderSignature(session),
            sessionRenderSignature(retitled),
            'purely metadata changes must not force a re-render'
        );
    });

    test('the render-cache key changes, so the stale HTML is never reused', () => {
        const staleKey = (SessionWebviewPanel as any)._renderCacheKey(proseOnlySession());
        const freshKey = (SessionWebviewPanel as any)._renderCacheKey(withBlocksSession());

        assert.notStrictEqual(staleKey, freshKey, 'the key must include what is rendered, not only `updatedAt`');

        (SessionWebviewPanel as any)._renderCache.set(staleKey, ['<p>stale prose HTML</p>']);
        assert.strictEqual(
            (SessionWebviewPanel as any)._renderCache.get(freshKey),
            undefined,
            'the re-parsed session must not resolve to the previously rendered HTML'
        );
    });

    test('`refreshSession` re-streams an open reader that gained blocks', async () => {
        const { posted, state } = openReader(proseOnlySession());
        const reParsed = withBlocksSession();

        SessionWebviewPanel.refreshSession(reParsed);
        await flush();

        const renders = posted.filter((m) => m.type === 'render');
        assert.strictEqual(renders.length, 1, 'the open reader must be re-rendered exactly once');
        const html = String(renders[0].messagesHtml);
        assert.ok(html.includes('cw-block-chip-thinking'), 'the re-render must carry the reasoning chip');
        assert.ok(html.includes('Thought'), 'the reasoning chip must be labelled');
        assert.ok(html.includes('Read work-plan.md'), 'the tool chip must be included as well');
        assert.ok(!html.includes('stale prose HTML'), 'the stale per-message HTML must not be reused');

        assert.strictEqual(state.session, reParsed, 'the panel must adopt the re-parsed session');
        assert.strictEqual(state.renderSignature, sessionRenderSignature(reParsed));
        assert.strictEqual(state.streamVersion, 2, 'the previous stream must be superseded');
    });

    test('`refreshSession` retires the dead render-cache entry', async () => {
        const { cachedKey } = openReader(proseOnlySession());
        const reParsed = withBlocksSession();

        SessionWebviewPanel.refreshSession(reParsed);
        await flush();

        const cache = (SessionWebviewPanel as any)._renderCache;
        assert.strictEqual(cache.has(cachedKey), false, 'the pre-parse HTML must be dropped');
        const freshKey = (SessionWebviewPanel as any)._renderCacheKey(reParsed);
        assert.ok(cache.has(freshKey), 'the new render must be cached under the new key');
        const cached = cache.get(freshKey) as (string | null)[];
        assert.strictEqual(cached.length, 2, 'one entry per visible message');
        assert.ok(
            cached.every((html) => html === null || !html.includes('stale prose HTML')),
            'no message may be served from the pre-parse HTML'
        );
    });

    test('`refreshSession` is a no-op when the rendered output cannot have changed', async () => {
        const session = withBlocksSession();
        const { posted, state } = openReader(session);

        SessionWebviewPanel.refreshSession({ ...session, title: 'Retitled while open' });
        await flush();

        assert.strictEqual(posted.length, 0, 'a retitle must not re-render the transcript');
        assert.strictEqual(state.session.title, 'Retitled while open', 'the new title is still adopted');
    });

    test('`refreshSession` ignores a session with no reader open', async () => {
        // No `openReader()` call: the panel state map has no entry for it.
        SessionWebviewPanel.refreshSession(withBlocksSession());
        await flush();
        assert.strictEqual((SessionWebviewPanel as any)._panelState.has(SESSION_ID), false);
    });
});
