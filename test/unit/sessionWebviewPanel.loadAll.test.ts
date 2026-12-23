// test/unit/sessionWebviewPanel.loadAll.test.ts
// Unit tests for the "Load all messages" control of the session reader:
// the full-transcript batch streamer and the search/Ctrl+F integration that
// makes a search cover the whole conversation instead of the initial excerpt.

import * as assert from 'assert';
import { SessionWebviewPanel } from '../../src/views/sessionWebviewPanel';

type Posted = { [key: string]: any };

const PANEL_ID = 'load-all-session';

interface Harness {
    state:   any;
    posted:  Posted[];
}

function makeHarness(total: number, windowEnd: number): Harness {
    const posted: Posted[] = [];
    const visibleMessages = Array.from({ length: total }, (_, i) => ({
        msg: { role: i % 2 === 0 ? 'user' : 'assistant', content: `message ${i}` },
        origIdx: i,
    }));
    const state: any = {
        session: {
            id: PANEL_ID, title: 'Load all', source: 'cline',
            messages: [], createdAt: '', updatedAt: '',
        },
        visibleMessages,
        renderedMessages: new Array(total).fill(null),
        windowStart: 0,
        windowEnd,
        streamVersion: 1,
        assistantLabel: 'Cline',
        panel: { webview: { postMessage: (m: Posted) => { posted.push(m); return true; } } },
    };
    (SessionWebviewPanel as any)._panelState.set(PANEL_ID, state);
    return { state, posted };
}

suite('SessionWebviewPanel – Load all messages', () => {
    teardown(() => {
        (SessionWebviewPanel as any)._panelState.delete(PANEL_ID);
        SessionWebviewPanel._renderCache.clear();
    });

    test('streams every remaining message in CHUNK_SIZE batches', async () => {
        const { state, posted } = makeHarness(95, 50);

        await SessionWebviewPanel._loadAllMessages(PANEL_ID);

        const chunks = posted.filter(m => m.type === 'appendChunk');
        assert.strictEqual(chunks.length, 3, 'expected 3 batches for 45 remaining messages');
        assert.deepStrictEqual(chunks.map(c => c.newWindowEnd), [70, 90, 95]);
        assert.deepStrictEqual(chunks.map(c => c.hasMore), [true, true, false]);
        assert.ok(chunks.every(c => c.loadAll === true), 'batches must be flagged loadAll');
        assert.strictEqual(state.windowEnd, 95, 'window end must reach the last message');
    });

    test('batches cover the remaining messages once, in order', async () => {
        const { posted } = makeHarness(95, 50);

        await SessionWebviewPanel._loadAllMessages(PANEL_ID);

        const indices = posted
            .filter(m => m.type === 'appendChunk')
            .flatMap(m => [...String(m.messagesHtml).matchAll(/data-msg-idx="(\d+)"/g)]
                .map(mm => Number(mm[1])));
        assert.deepStrictEqual(indices, Array.from({ length: 45 }, (_, i) => 50 + i));
    });

    test('sends exactly one terminating loadAllDone message', async () => {
        const { posted } = makeHarness(95, 50);

        await SessionWebviewPanel._loadAllMessages(PANEL_ID);

        const done = posted.filter(m => m.type === 'loadAllDone');
        assert.strictEqual(done.length, 1);
        assert.strictEqual(done[0].hasMore, false);
        assert.strictEqual(done[0].loaded, 95);
        assert.strictEqual(done[0].total, 95);
    });

    test('terminates immediately when everything is already loaded', async () => {
        const { posted } = makeHarness(95, 95);

        await SessionWebviewPanel._loadAllMessages(PANEL_ID);

        assert.strictEqual(posted.length, 1, 'only the terminator is posted');
        assert.strictEqual(posted[0].type, 'loadAllDone');
        assert.strictEqual(posted[0].hasMore, false);
    });

    test('aborts without a terminator when a newer render supersedes it', async () => {
        const { state, posted } = makeHarness(95, 50);

        const streaming = SessionWebviewPanel._loadAllMessages(PANEL_ID);
        state.streamVersion = 2; // panel re-shown while streaming
        await streaming;

        assert.strictEqual(posted.filter(m => m.type === 'loadAllDone').length, 0);
        assert.ok(state.windowEnd < 95, 'streaming must stop on abort');
    });

    test('waits for the initial window stream before appending', async () => {
        const { state, posted } = makeHarness(95, 50);
        state.streamInFlight = true;

        const streaming = SessionWebviewPanel._loadAllMessages(PANEL_ID);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.strictEqual(posted.length, 0, 'no batch may overlap the initial stream');

        state.streamInFlight = false;
        await streaming;

        assert.strictEqual(state.windowEnd, 95);
        assert.strictEqual(posted.filter(m => m.type === 'appendChunk').length, 3);
    });

    test('load-more also waits for the initial stream (no duplicate appends)', async () => {
        const { state, posted } = makeHarness(95, 50);
        state.streamInFlight = true;

        const loading = SessionWebviewPanel._loadMoreMessages(PANEL_ID);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.strictEqual(posted.length, 0, 'no chunk may overlap the initial stream');

        state.streamInFlight = false;
        await loading;

        assert.strictEqual(posted.length, 1);
        assert.strictEqual(state.windowEnd, 70);
    });

    test('unknown panel id is ignored', async () => {
        await SessionWebviewPanel._loadAllMessages('does-not-exist');
    });
});

/**
 * The "Load all messages" button on a **capped** chat.
 *
 * The messages past the parser's read budget are not in the session at all, so
 * streaming harder cannot reach them: the host has to re-read the transcript
 * without the budget first. That re-read is the whole point of the ✂ flag — the
 * regression it prevents is a button that spins and produces nothing.
 */
suite('SessionWebviewPanel – Load all messages on a capped transcript', () => {
    const CAPPED_ID = 'capped-session';
    const TRUNCATION = { limit: 'bytes' as const, kept: 50 * 1024 * 1024, totalBytes: 173_510_741 };

    interface CappedHarness {
        state: any;
        posted: Posted[];
        reparseCalls: number;
        setReparse(fn: ((session: any) => Promise<any>) | undefined): void;
    }

    function messages(count: number, from = 0): any[] {
        return Array.from({ length: count }, (_, i) => ({
            id: `m-${from + i}`,
            role: (from + i) % 2 === 0 ? 'user' : 'assistant',
            content: `message ${from + i}`,
            codeBlocks: [],
        }));
    }

    function sessionWith(count: number, truncated: boolean): any {
        return {
            id: CAPPED_ID,
            title: 'Troubleshoot failed deployment validation',
            source: 'copilot',
            workspaceId: 'copilot-agent',
            filePath: 'c:\\Users\\me\\.copilot\\session-state\\s1\\events.jsonl',
            messages: messages(count),
            createdAt: '2026-11-24T11:35:26.080Z',
            updatedAt: '2026-11-24T12:00:00.000Z',
            ...(truncated ? { truncated: TRUNCATION } : {}),
        };
    }

    function makeCappedHarness(cappedCount: number): CappedHarness {
        const posted: Posted[] = [];
        const session = sessionWith(cappedCount, true);
        const visibleMessages = SessionWebviewPanel._visibleMessagesOf(session);
        const state: any = {
            session,
            visibleMessages,
            renderedMessages: new Array(visibleMessages.length).fill(null),
            renderSignature: '',
            windowStart: 0,
            windowEnd: visibleMessages.length, // everything it has is already on screen
            streamVersion: 1,
            assistantLabel: 'Copilot',
            panel: { webview: { postMessage: (m: Posted) => { posted.push(m); return true; } } },
        };
        (SessionWebviewPanel as any)._panelState.set(CAPPED_ID, state);

        const harness: CappedHarness = {
            state,
            posted,
            reparseCalls: 0,
            setReparse(fn) {
                (SessionWebviewPanel as any)._reparseFull = fn
                    ? async (s: any) => { harness.reparseCalls++; return fn(s); }
                    : undefined;
            },
        };
        return harness;
    }

    teardown(() => {
        (SessionWebviewPanel as any)._panelState.delete(CAPPED_ID);
        (SessionWebviewPanel as any)._reparseFull = undefined;
        SessionWebviewPanel._renderCache.clear();
    });

    test('re-reads the whole transcript, then streams every message it found', async () => {
        const harness = makeCappedHarness(60);
        harness.setReparse(async () => sessionWith(95, false));

        await SessionWebviewPanel._loadAllMessages(CAPPED_ID);

        assert.strictEqual(harness.reparseCalls, 1, 'the source is re-read exactly once');
        assert.strictEqual(harness.state.session.truncated, undefined,
            'the reader now shows a complete transcript');
        assert.strictEqual(harness.state.visibleMessages.length, 95);
        assert.strictEqual(harness.state.windowEnd, 95, 'every recovered message is loaded');

        const done = harness.posted.filter(m => m.type === 'loadAllDone');
        assert.strictEqual(done.length, 1);
        assert.strictEqual(done[0].total, 95);
        assert.strictEqual(done[0].hasMore, false);

        // The turns the cap had hidden really reach the DOM, in order. Only the
        // `loadAll` batches are considered: the re-render of the adopted session
        // streams its own initial window first.
        const indices = harness.posted
            .filter(m => m.type === 'appendChunk' && m.loadAll === true)
            .flatMap(m => [...String(m.messagesHtml).matchAll(/data-msg-idx="(\d+)"/g)]
                .map(mm => Number(mm[1])));
        assert.deepStrictEqual(indices, Array.from({ length: 45 }, (_, i) => 50 + i));
    });

    test('a second "Load all messages" does not re-read the source', async () => {
        const harness = makeCappedHarness(60);
        harness.setReparse(async () => sessionWith(95, false));

        await SessionWebviewPanel._loadAllMessages(CAPPED_ID);
        await SessionWebviewPanel._loadAllMessages(CAPPED_ID);

        assert.strictEqual(harness.reparseCalls, 1,
            'the transcript is no longer capped, so there is nothing to re-read');
    });

    test('a failed re-read keeps the turns it has and says why, once', async () => {
        const harness = makeCappedHarness(60);
        harness.setReparse(async () => undefined);

        await SessionWebviewPanel._loadAllMessages(CAPPED_ID);

        assert.strictEqual(harness.posted.filter(m => m.type === 'appendChunk').length, 0,
            'nothing may be streamed from a session that did not change');
        const failures = harness.posted.filter(m => m.type === 'truncationLoadFailed');
        assert.strictEqual(failures.length, 1, 'the user is told, in place');
        assert.match(String(failures[0].message), /later turns are missing/);
        assert.match(String(failures[0].message), /still shows every turn/);
        assert.strictEqual(harness.state.session.truncated, TRUNCATION,
            'the chat stays flagged as capped (the button is the retry)');
    });

    test('a re-read that still comes back capped is reported, not silently accepted', async () => {
        const harness = makeCappedHarness(60);
        harness.setReparse(async () => sessionWith(60, true));

        await SessionWebviewPanel._loadAllMessages(CAPPED_ID);

        assert.strictEqual(harness.posted.filter(m => m.type === 'truncationLoadFailed').length, 1);
        assert.strictEqual(harness.state.session.truncated, TRUNCATION);
    });

    test('with no re-parse wired, the capped chat reports instead of pretending', async () => {
        const harness = makeCappedHarness(60);
        harness.setReparse(undefined);

        await SessionWebviewPanel._loadAllMessages(CAPPED_ID);

        assert.strictEqual(harness.posted.filter(m => m.type === 'truncationLoadFailed').length, 1);
    });

    test('a complete chat never touches the re-parse hook', async () => {
        const harness = makeCappedHarness(60);
        harness.state.session = sessionWith(60, false);
        harness.setReparse(async () => { throw new Error('must not be called'); });

        await SessionWebviewPanel._loadAllMessages(CAPPED_ID);

        assert.strictEqual(harness.reparseCalls, 0);
        assert.strictEqual(harness.posted.filter(m => m.type === 'truncationLoadFailed').length, 0);
    });
});


suite('SessionWebviewPanel – Load all messages UI wiring', () => {
    const html = (SessionWebviewPanel as any)._getShellHtml() as string;

    test('"Load all messages" button sits at the top of the chat (sticky toolbar)', () => {
        const toolbarStart = html.indexOf('<div class="toolbar">');
        const containerStart = html.indexOf('id="messages-container"');
        assert.ok(toolbarStart > -1 && containerStart > toolbarStart, 'toolbar precedes the messages');
        const toolbar = html.slice(toolbarStart, containerStart);
        assert.ok(toolbar.includes('id="load-all-btn"'), 'load-all button lives in the top toolbar');
        assert.ok(toolbar.includes('>Load all messages<'), 'button is labelled');
    });

    test('button carries a spinner that only shows while loading', () => {
        assert.ok(html.includes('id="load-all-btn-label"'), 'label span is present');
        assert.ok(html.includes('#load-all-btn .cw-spinner'), 'spinner styling is present');
        assert.ok(html.includes('@keyframes cw-spin'), 'spinner animation is present');
        assert.ok(html.includes("classList.toggle('cw-loading', _loadingAll)"), 'spinner toggled while loading');
    });

    test('Ctrl+F loads the whole transcript before searching', () => {
        const at = html.indexOf("e.key === 'f'");
        assert.ok(at > -1, 'Ctrl+F handler is present');
        const handler = html.slice(at, at + 600);
        assert.ok(/startLoadAll\(\)/.test(handler), 'Ctrl+F starts a full load');
    });

    test('a search queues itself behind the full load instead of searching the excerpt', () => {
        const at = html.indexOf('function runSearch(');
        assert.ok(at > -1, 'runSearch is present');
        const body = html.slice(at, at + 1200);
        assert.ok(/_pendingSearchQuery = query/.test(body), 'search term is queued');
        assert.ok(/startLoadAll\(\);/.test(body), 'search starts a full load');
        assert.ok(/if \(_loadingAll\) \{ return; \}/.test(body), 'search waits for the load to finish');
    });

    test('completion re-runs the queued search and clears the spinner', () => {
        const at = html.indexOf('function finishLoadAll(');
        assert.ok(at > -1, 'finishLoadAll is present');
        const body = html.slice(at, at + 900);
        assert.ok(/_loadingAll = false/.test(body), 'spinner state cleared');
        assert.ok(/runSearch\(query, entitySearch\)/.test(body), 'queued search re-runs (keeping its matching rule)');
    });

    test('a capped chat keeps the button even when nothing is left to stream', () => {
        // The rest of a capped transcript is not in memory at all, so hiding the
        // button when `_hasMore` is false would hide the only way to get it.
        assert.ok(
            html.includes("loadAllBtn.style.display = (_hasMore || !!_truncation) ? 'inline-block' : 'none';"),
            'the button visibility must consider the cap, not only the loaded window'
        );
        // One name, every chat: the label must NOT be swapped for a different
        // wording when the transcript is capped.
        const at = html.indexOf('function updateLoadAllButton(');
        assert.ok(at > -1, 'updateLoadAllButton is present');
        const body = html.slice(at, at + 900);
        assert.ok(/loadAllLbl\.textContent = _loadingAll/.test(body), 'the label is set from the load state');
        assert.ok(/'Load all messages'/.test(body), 'the settled label reads "Load all messages"');
        assert.ok(!/'Load full transcript'/.test(body), 'the renamed label is gone');
    });

    test('a capped chat shows a partial-transcript banner that can load the rest', () => {
        assert.ok(html.includes('truncation-banner'), 'banner styling is present');
        assert.ok(html.includes('Partial transcript'), 'banner wording is present');
        assert.ok(/Press <em>Load all messages<\/em>/.test(html),
            'the banner points at the button by its real name');
        assert.ok(!/Partial transcript[\s\S]{0,400}Parse errors/.test(html), 'the two banners stay distinct');
    });

    test('a failed full read is reported in place instead of a silent no-op', () => {
        assert.ok(html.includes("data.type === 'truncationLoadFailed'"), 'host message is handled');
        assert.ok(html.includes('showTruncationLoadFailure'), 'failure is rendered');
        const at = html.indexOf("data.type === 'truncationLoadFailed'");
        const body = html.slice(at, at + 500);
        assert.ok(/_loadingAll = false/.test(body), 'the spinner is released so the retry is possible');
    });
});
