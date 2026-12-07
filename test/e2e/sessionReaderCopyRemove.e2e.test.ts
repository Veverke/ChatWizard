/**
 * test/e2e/sessionReaderCopyRemove.e2e.test.ts
 *
 * End-to-end coverage for the reader's **copy + paste** and **turn removal**
 * workflows, single turn and multi-turn selection, over the whole real chain:
 *
 *   the real reader script (booted from `SessionWebviewPanel._getShellHtml()`
 *   against a minimal DOM, driven with real clicks / key presses)
 *     → the exact messages it posts to the host
 *       → `SessionWebviewPanel.show()`'s real `onDidReceiveMessage` handler
 *         → the real SQLite chat DB (`chatwizard-cache.db`), the real sidecar
 *           metadata store and the real system clipboard
 *         → the real `render` payload streamed back
 *           → the real reader script renders it again
 *
 * Nothing in that chain is re-implemented here: the tests fail when the
 * webview's message names/fields drift, when the toolbar gating regresses, when
 * the payload format changes, or when removal stops persisting.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { CacheManager } from '../../src/cache/cacheManager';
import { SidecarMetadataStore } from '../../src/index/sidecarMetadataStore';
import { SessionWebviewPanel } from '../../src/views/sessionWebviewPanel';
import { friendlySourceName } from '../../src/ui/sourceUi';
import { bootReaderWebview, ReaderWebviewHarness } from '../helpers/readerWebviewHarness';
import { removeTempDir } from '../helpers/fsCleanup';
import type { Message, Session } from '../../src/types/index';

const SESSION_ID = 'e2e-reader';

/** What the reader shows (and copies) as the assistant's role label. */
const ASSISTANT = friendlySourceName('copilot');

type HostPost = { type?: string; [key: string]: any };

function msg(id: string, role: 'user' | 'assistant', content: string, blocks?: Message['blocks']): Message {
    return { id, role, content, codeBlocks: [], timestamp: '2024-01-01T00:00:00Z', blocks };
}

/**
 * Six turns, including one that carries **only reasoning chips** — the case the
 * old "copy as reference" handled and a naive copy implementation drops.
 */
function makeSession(): Session {
    return {
        id: SESSION_ID,
        title: 'Reader e2e',
        source: 'copilot',
        workspaceId: 'ws-e2e',
        filePath: path.join(os.tmpdir(), `${SESSION_ID}.jsonl`),
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        model: 'gpt-4',
        messages: [
            msg('m0', 'user', 'first prompt'),
            msg('m1', 'assistant', 'first answer alpha'),
            msg('m2', 'user', 'second prompt'),
            msg('m3', 'assistant', '', [{ kind: 'thinking', text: 'weighed the retry options' }]),
            msg('m4', 'user', 'third prompt'),
            msg('m5', 'assistant', 'third answer gamma'),
        ],
    };
}

interface Reader {
    session: Session;
    cache: CacheManager;
    sidecar: SidecarMetadataStore;
    dir: string;
    /** Everything the host posted to the reader. */
    hostPosts: HostPost[];
    view: ReaderWebviewHarness;
    /** The `render` payload currently on screen. */
    render: any;
    /** Posts a message to the host exactly like the reader script does. */
    send(message: unknown): void;
    /** Sends `ready` and waits for the initial render to be on screen. */
    attach(): Promise<void>;
    /** Re-opens the reader (fresh panel + fresh page) for the same session. */
    reopen(): Promise<void>;
}

/** Polls until `probe` returns a value (or throws after `timeoutMs`). */
async function waitFor<T>(probe: () => T | undefined | false, label: string, timeoutMs = 8000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = probe();
        if (value !== undefined && value !== false) { return value as T; }
        if (Date.now() > deadline) { throw new Error(`timed out waiting for ${label}`); }
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

/**
 * Polls the **real** system clipboard until `predicate` accepts its contents.
 * Copying is fire-and-forget from the webview's point of view, so every clipboard
 * assertion waits instead of assuming the host finished.
 */
async function waitForClipboardText(predicate: (text: string) => boolean, label: string): Promise<string> {
    const deadline = Date.now() + 8000;
    for (;;) {
        const text = await vscode.env.clipboard.readText();
        if (predicate(text)) { return text; }
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${label}; clipboard held ${JSON.stringify(text)}`);
        }
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

/**
 * Opens the session reader the way the extension does: a real `show()` call with
 * a capturing panel, a real SQLite chat DB and a real sidecar store. The reader
 * page is booted from the shell HTML the panel actually received, so every
 * interaction below travels the production path.
 */
async function openReader(sandbox: sinon.SinonSandbox, options: { withCacheDb?: boolean } = {}): Promise<Reader> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-reader-e2e-'));
    const session = makeSession();
    const cache = new CacheManager(dir);
    const sidecar = new SidecarMetadataStore(dir);

    cache.upsertSession(session);
    // A bookmark and a note on turns that are removed later.
    await sidecar.addBookmark(SESSION_ID, {
        messageIndex: 1, note: 'follow up', createdAt: '2024-01-02T00:00:00Z',
    });
    await sidecar.upsertAnnotation(SESSION_ID, {
        messageIndex: 2, text: 'worth keeping', createdAt: '2024-01-02T00:00:00Z',
    });
    SessionWebviewPanel._cacheStore = options.withCacheDb === false ? undefined : cache;
    SessionWebviewPanel._sidecarStore = sidecar;
    SessionWebviewPanel._onSessionMutated = (mutated: Session) => { cache.upsertSession(mutated); };
    SessionWebviewPanel._onSidecarChanged = () => { /* no-op */ };

    const shell = { html: '' };
    let handlers: Array<(message: any) => void> = [];

    sandbox.stub(vscode.window, 'createWebviewPanel').callsFake(() => ({
        webview: {
            get html(): string { return shell.html; },
            set html(value: string) { shell.html = value; },
            postMessage: (message: HostPost) => {
                reader.hostPosts.push(message);
                return Promise.resolve(true);
            },
            onDidReceiveMessage: (handler: (message: any) => void) => {
                handlers.push(handler);
                return { dispose: () => { /* no-op */ } };
            },
            asWebviewUri: (uri: vscode.Uri) => uri,
            cspSource: 'test',
        },
        reveal: () => { /* no-op */ },
        onDidDispose: () => ({ dispose: () => { /* no-op */ } }),
        dispose: () => { /* no-op */ },
        title: session.title,
        visible: true,
        active: true,
        viewColumn: vscode.ViewColumn.One,
    }) as unknown as vscode.WebviewPanel);

    const reader: Reader = {
        session, cache, sidecar, dir,
        hostPosts: [],
        view: undefined as unknown as ReaderWebviewHarness,
        render: undefined,
        send(message: unknown): void {
            for (const handler of handlers) { handler(message); }
        },
        async attach(): Promise<void> {
            SessionWebviewPanel._panels.delete(SESSION_ID);
            SessionWebviewPanel._panelState.delete(SESSION_ID);
            SessionWebviewPanel._renderCache.clear();

            reader.hostPosts = [];
            handlers = [];
            shell.html = '';

            SessionWebviewPanel.show(
                { subscriptions: [] } as unknown as vscode.ExtensionContext,
                reader.session
            );

            assert.ok(shell.html.startsWith('<!DOCTYPE html>'), 'the panel received the reader shell');
            // Every message the page posts is bridged into the panel's real
            // handler — including the `ready` handshake it sends on load.
            reader.view = bootReaderWebview(shell.html, message => reader.send(message));
            assert.deepStrictEqual(reader.view.posted[0], { type: 'ready' }, 'the reader signals ready');

            reader.render = await waitFor(
                () => reader.hostPosts.find(post => post.type === 'render'),
                'the initial render payload'
            );
            reader.view.receive(reader.render);
        },
        async reopen(): Promise<void> {
            await reader.attach();
        },
    };

    return reader;
}

// ── Shared helpers ────────────────────────────────────────────────────────────

/** The rendered turn whose original message index is `index`. */
function turn(reader: Reader, index: number): any {
    const found = reader.view.turns().find(t => t.getAttribute('data-msg-idx') === String(index));
    assert.ok(found, `turn ${index} is rendered`);
    return found;
}

function closeReader(reader: Reader | undefined): void {
    if (!reader) { return; }
    try { reader.cache.close(); } catch { /* already closed */ }
    removeTempDir(reader.dir);
}

/**
 * Both features round-trip through the real system clipboard, the real SQLite
 * chat DB and the real sidecar store, and a cold test host can be slow to answer
 * the first clipboard call — so these suites get a wider budget than the 10 s
 * default. Every wait inside a test still has its own hard deadline.
 */
const SUITE_TIMEOUT_MS = 30_000;

/** Puts the panel statics back the way the extension found them. */
function resetPanelStatics(): void {
    SessionWebviewPanel._panels.clear();
    SessionWebviewPanel._panelState.clear();
    SessionWebviewPanel._renderCache.clear();
    SessionWebviewPanel._cacheStore = undefined;
    SessionWebviewPanel._sidecarStore = undefined;
    SessionWebviewPanel._onSessionMutated = undefined;
    SessionWebviewPanel._onSidecarChanged = undefined;
}

// ── Copy + paste ──────────────────────────────────────────────────────────────

suite('Session reader — copy + paste (end-to-end)', function (this: Mocha.Suite) {
    this.timeout(SUITE_TIMEOUT_MS);

    let sandbox: sinon.SinonSandbox;
    let reader: Reader;
    let info: sinon.SinonStub;
    let warn: sinon.SinonStub;

    setup(async () => {
        sandbox = sinon.createSandbox();
        info = sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined as never);
        warn = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined as never);
        reader = await openReader(sandbox);
        await reader.attach();
        await vscode.env.clipboard.writeText('<clipboard-sentinel>');
    });

    teardown(() => {
        sandbox.restore();
        closeReader(reader);
        resetPanelStatics();
    });

    test('the opened reader shows every turn with a copy + paste button and a checkbox', () => {
        const turns = reader.view.turns();
        assert.strictEqual(turns.length, 6, 'all six turns are on screen');
        for (const el of turns) {
            const idx = el.getAttribute('data-msg-idx');
            assert.ok(el.querySelector('.cw-copy-turn-btn'), `turn ${idx} carries the 📋 copy + paste button`);
            assert.ok(el.querySelector('.cw-turn-check'), `turn ${idx} carries the multi-select checkbox`);
            assert.ok(el.querySelector('.cw-remove-btn'), `turn ${idx} carries the ⊗ remove button`);
        }
        assert.strictEqual(reader.render.canRemove, true, 'the chat DB is available, so removal is offered');
        assert.strictEqual(reader.view.el('multi-copy-btn').disabled, true, 'Copy + Paste starts disabled');
        assert.strictEqual(reader.view.el('multi-remove-btn').disabled, true, 'Remove starts disabled');
        assert.strictEqual(warn.called, false);
    });

    test('copy + paste of a single turn reaches the clipboard as its full text', async () => {
        turn(reader, 1).querySelector('.cw-copy-turn-btn').click();

        const text = await waitForClipboardText(t => t.includes('first answer alpha'), 'the turn on the clipboard');
        assert.strictEqual(text, `[Session: Reader e2e] R1 · ${ASSISTANT}\nfirst answer alpha`);
        assert.ok(info.calledWith('Turn copied to clipboard.'), 'the user is told what happened');
    });

    test('copy + paste of a turn with only reasoning chips copies the chip trail', async () => {
        turn(reader, 3).querySelector('.cw-copy-turn-btn').click();

        const text = await waitForClipboardText(
            t => t.includes('weighed the retry options'),
            'the reasoning trail on the clipboard'
        );
        assert.ok(text.startsWith(`[Session: Reader e2e] R2 · ${ASSISTANT}`), 'the label identifies the turn');
        assert.ok(text.includes('[Thinking]'), 'the chip is not silently dropped');
    });

    test('multi-turn selection copies only the ticked turns, in conversation order', async () => {
        reader.view.el('multi-select-btn').click();

        turn(reader, 5).click();     // tick the last turn first
        turn(reader, 1).click();     // then an earlier one
        assert.strictEqual(reader.view.el('multi-copy-label').textContent, 'Copy + Paste (2)',
            'the button reports the size of the selection');

        reader.view.el('multi-copy-btn').click();

        const text = await waitForClipboardText(t => t.includes('third answer gamma'), 'both turns on the clipboard');
        assert.strictEqual(
            text,
            `[Session: Reader e2e] R1 · ${ASSISTANT}\nfirst answer alpha\n\n` +
            `[Session: Reader e2e] R3 · ${ASSISTANT}\nthird answer gamma`
        );
        assert.ok(info.calledWith('2 turns copied to clipboard.'));
    });

    test('the bulk actions are enabled only while the selection toggle is on', () => {
        const copy = reader.view.el('multi-copy-btn');
        const remove = reader.view.el('multi-remove-btn');
        const toggle = reader.view.el('multi-select-btn');

        assert.strictEqual(copy.disabled, true);
        assert.strictEqual(remove.disabled, true);

        toggle.click();
        assert.strictEqual(reader.view.document.body.classList.contains('cw-multi-select'), true,
            'the mode class is what reveals the checkboxes');
        assert.strictEqual(copy.disabled, false, 'Copy + Paste is enabled by the toggle');
        assert.strictEqual(remove.disabled, false, 'Remove is enabled by the toggle');

        toggle.click();
        assert.strictEqual(reader.view.document.body.classList.contains('cw-multi-select'), false);
        assert.strictEqual(copy.disabled, true, 'untoggling disables Copy + Paste again');
        assert.strictEqual(remove.disabled, true, 'untoggling disables Remove again');
        assert.strictEqual(reader.view.document.querySelectorAll('.cw-multi-selected').length, 0,
            'the selection is cleared with the mode');
    });

    test('a turn click only selects while the multi-turn mode is on', () => {
        turn(reader, 0).click();
        assert.strictEqual(reader.view.document.querySelectorAll('.cw-multi-selected').length, 0,
            'a plain click does not start a multi-turn selection');
        assert.strictEqual(turn(reader, 0).classList.contains('cw-selected'), true,
            'the single-turn outline is unaffected');

        reader.view.el('multi-select-btn').click();
        turn(reader, 0).click();
        assert.strictEqual(turn(reader, 0).classList.contains('cw-multi-selected'), true,
            'in the mode, a click ticks the turn');
        const checked = reader.view.document.querySelectorAll('.cw-turn-check').filter((box: any) => box.checked);
        assert.strictEqual(checked.length, 1, 'the checkbox mirrors the selection');
    });

    test('copying is read-only: no chat DB write and no re-render', async () => {
        turn(reader, 1).querySelector('.cw-copy-turn-btn').click();
        await waitForClipboardText(t => t.includes('first answer alpha'), 'the first copy');

        reader.view.el('multi-select-btn').click();
        turn(reader, 0).click();
        reader.view.el('multi-copy-btn').click();
        await waitForClipboardText(t => t.includes('first prompt'), 'the second copy');

        assert.strictEqual(reader.cache.getRemovedTurnCount(SESSION_ID), 0, 'nothing was removed');
        assert.ok(reader.session.messages.every(m => !m.removed), 'the session is untouched');
        assert.strictEqual(reader.hostPosts.filter(p => p.type === 'render').length, 1,
            'the reader was not re-rendered');
    });
});

// ── Turn removal ──────────────────────────────────────────────────────────────

suite('Session reader — turn removal (end-to-end)', function (this: Mocha.Suite) {
    this.timeout(SUITE_TIMEOUT_MS);

    let sandbox: sinon.SinonSandbox;
    let reader: Reader;
    let warn: sinon.SinonStub;

    setup(async () => {
        sandbox = sinon.createSandbox();
        sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined as never);
        warn = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined as never);
        reader = await openReader(sandbox);
        await reader.attach();
    });

    teardown(() => {
        sandbox.restore();
        closeReader(reader);
        resetPanelStatics();
    });

    /** The `render` payload the host streams after a mutation. */
    function nextRender(minRemoved: number): Promise<any> {
        return waitFor(
            () => reader.hostPosts.filter(p => p.type === 'render' && (p.removedTurnCount ?? 0) >= minRemoved)[0],
            `a render with ${minRemoved} removed turn(s)`
        );
    }

    test('the per-turn ⊗ removes the turn, persists it and re-renders without it', async () => {
        turn(reader, 1).querySelector('.cw-remove-btn').click();

        await waitFor(() => reader.cache.getRemovedTurnCount(SESSION_ID) === 1, 'the removal to be persisted');
        assert.strictEqual(warn.called, false, 'a single turn is removed without a confirmation dialog');
        assert.strictEqual(reader.session.messages[1].removed, true, 'the turn is flagged');

        const render = await nextRender(1);
        assert.strictEqual(render.total, 5, 'the conversation shrank by one turn');
        assert.strictEqual(render.removedTurnCount, 1);
        assert.ok(!render.messagesHtml.includes('first answer alpha'), 'the removed turn is not rendered');
        assert.ok(render.messagesHtml.includes('third answer gamma'), 'the other turns stay');

        reader.view.receive(render);
        assert.strictEqual(
            reader.view.turns().some(t => t.getAttribute('data-msg-idx') === '1'),
            false,
            'the reader no longer shows the removed turn'
        );

        // The chat DB keeps the payload for the "original full conversation".
        const removed = reader.cache.getRemovedTurns(SESSION_ID);
        assert.strictEqual(removed.length, 1);
        assert.strictEqual(removed[0].messageId, 'm1');
        assert.strictEqual(removed[0].content, 'first answer alpha');
        assert.ok(reader.cache.getOriginalSession(SESSION_ID)!.messages.some(m => m.content === 'first answer alpha'),
            'the original conversation keeps the removed turn');

        // The bookmark that described the removed turn is gone.
        const bookmarks = await reader.sidecar.getBookmarks(SESSION_ID);
        assert.strictEqual(bookmarks.some(b => b.messageIndex === 1), false, 'its bookmark was dropped');
    });

    test('the toolbar Remove deletes every ticked turn after one confirmation', async () => {
        warn.resolves('Remove' as never);

        reader.view.el('multi-select-btn').click();
        turn(reader, 1).click();
        turn(reader, 2).click();
        reader.view.el('multi-remove-btn').click();

        const confirm = await waitFor(() => (warn.called ? warn : undefined), 'the confirmation dialog');
        assert.strictEqual(confirm.callCount, 1, 'one dialog covers the whole batch');
        assert.deepStrictEqual(confirm.firstCall.args[1], { modal: true });
        assert.match(String(confirm.firstCall.args[0]), /remove 2 turns/);

        await waitFor(() => reader.cache.getRemovedTurnCount(SESSION_ID) === 2, 'both removals to be persisted');
        assert.strictEqual(reader.session.messages[1].removed, true);
        assert.strictEqual(reader.session.messages[2].removed, true);

        const render = await nextRender(2);
        assert.strictEqual(render.removedTurnCount, 2);
        assert.strictEqual(render.total, 4, 'both turns are gone from the conversation');
        assert.strictEqual(
            reader.hostPosts.filter(p => p.type === 'render' && p.removedTurnCount === 2).length,
            1,
            'the batch is re-rendered once, not once per turn'
        );

        reader.view.receive(render);
        assert.strictEqual(reader.view.turns().length, 4);
        assert.strictEqual(reader.view.document.querySelectorAll('.cw-multi-selected').length, 0,
            'the selection is reset by the re-render');
        assert.strictEqual(reader.view.el('multi-copy-btn').disabled, false,
            'the mode itself survives the re-render');

        const annotations = await reader.sidecar.getAnnotations(SESSION_ID);
        assert.strictEqual(annotations.some(a => a.messageIndex === 2), false, 'its note was dropped');
    });

    test('dismissing the confirmation leaves the conversation untouched', async () => {
        warn.resolves(undefined as never);

        reader.view.el('multi-select-btn').click();
        turn(reader, 1).click();
        turn(reader, 2).click();
        reader.view.el('multi-remove-btn').click();

        await waitFor(() => warn.called, 'the confirmation dialog');
        await new Promise(resolve => setTimeout(resolve, 200));

        assert.strictEqual(reader.cache.getRemovedTurnCount(SESSION_ID), 0, 'nothing was persisted');
        assert.ok(reader.session.messages.every(m => !m.removed), 'the session is untouched');
        assert.strictEqual(reader.hostPosts.filter(p => p.type === 'render').length, 1, 'no re-render happened');
        assert.strictEqual(reader.view.turns().length, 6, 'the reader still shows every turn');
    });

    test('re-opening the reader keeps the removed turns out of the transcript', async () => {
        turn(reader, 3).querySelector('.cw-remove-btn').click();
        await waitFor(() => reader.cache.getRemovedTurnCount(SESSION_ID) === 1, 'the removal to be persisted');

        const render = await nextRender(1);
        reader.view.receive(render);

        await reader.reopen();

        assert.strictEqual(reader.render.removedTurnCount, 1, 'the reopened reader reports the removal');
        assert.strictEqual(reader.render.total, 5);
        assert.strictEqual(
            reader.view.turns().some(t => t.getAttribute('data-msg-idx') === '3'),
            false,
            'the chip-only turn stays removed after the reader is re-opened'
        );
    });
});

// ── No chat DB ────────────────────────────────────────────────────────────────

suite('Session reader — without the chat DB (end-to-end)', function (this: Mocha.Suite) {
    this.timeout(SUITE_TIMEOUT_MS);

    let sandbox: sinon.SinonSandbox;
    let reader: Reader;

    setup(async () => {
        sandbox = sinon.createSandbox();
        sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined as never);
        sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined as never);
        reader = await openReader(sandbox, { withCacheDb: false });
        await reader.attach();
    });

    teardown(() => {
        sandbox.restore();
        closeReader(reader);
        resetPanelStatics();
    });

    test('removal is not offered, while copy + paste still works', async () => {
        assert.strictEqual(reader.render.canRemove, false, 'the host reports that removal cannot be persisted');
        assert.strictEqual(reader.view.document.body.classList.contains('cw-no-remove'), true,
            'the per-turn ⊗ buttons are hidden');

        reader.view.el('multi-select-btn').click();
        assert.strictEqual(reader.view.el('multi-copy-btn').disabled, false, 'copying needs no chat DB');
        assert.strictEqual(reader.view.el('multi-remove-btn').disabled, true,
            'Remove stays disabled without a chat DB');

        turn(reader, 1).querySelector('.cw-copy-turn-btn').click();
        const text = await waitForClipboardText(t => t.includes('first answer alpha'), 'the copied turn');
        assert.strictEqual(text, `[Session: Reader e2e] R1 · ${ASSISTANT}\nfirst answer alpha`);
    });
});
