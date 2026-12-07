/**
 * test/unit/sessionWebviewPanel.copyTurns.test.ts
 *
 * Unit tests for the reader's copy + paste flows:
 *   - the per-turn 📋 button and the multi-turn checkbox every turn renders;
 *   - `_turnCopySections` / `_turnsCopyText` — the clipboard payload (full text,
 *     stable P/R labels, conversation order, invisible turns skipped);
 *   - `_copyTurns` — the clipboard write + the report shown to the user;
 *   - `_removeTurns` — batch removal behind one confirmation, persisted per turn
 *     and re-rendered once.
 */

import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { SessionWebviewPanel } from '../../src/views/sessionWebviewPanel';
import { messageRawText, renderMessage, VisibleMessage } from '../../src/views/sessionRenderer';
import type { Message, RemovedTurn, Session } from '../../src/types/index';

type Posted = { [key: string]: any };

const PANEL_ID = 'copy-turns-session';

function msg(id: string, role: 'user' | 'assistant', content: string): Message {
    return { id, role, content, codeBlocks: [], timestamp: '2024-01-01T00:00:00Z' };
}

function makeSession(): Session {
    return {
        id: PANEL_ID,
        title: 'Turn copy',
        source: 'copilot',
        workspaceId: 'ws1',
        filePath: path.join(os.tmpdir(), `${PANEL_ID}.jsonl`),
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        model: 'gpt-4',
        messages: [
            msg('m1', 'user', 'first prompt'),
            msg('m2', 'assistant', 'first answer haystack'),
            msg('m3', 'user', 'second prompt'),
            msg('m4', 'assistant', 'second answer'),
        ],
    };
}

function visibleOf(session: Session): VisibleMessage[] {
    return session.messages
        .map((m, i) => ({ msg: m, origIdx: i, nextRemoved: session.messages[i + 1]?.removed === true }))
        .filter(v => !v.msg.removed);
}

interface Harness {
    session: Session;
    posted: Posted[];
}

function makeHarness(): Harness {
    const session = makeSession();
    const visibleMessages = visibleOf(session);
    const posted: Posted[] = [];
    const state: any = {
        session,
        visibleMessages,
        renderedMessages: new Array(visibleMessages.length).fill(null),
        windowStart: 0,
        windowEnd: visibleMessages.length,
        streamVersion: 1,
        assistantLabel: 'Copilot',
        panel: { webview: { postMessage: (m: Posted) => { posted.push(m); return true; } } },
    };
    (SessionWebviewPanel as any)._panelState.set(PANEL_ID, state);
    return { session, posted };
}

/** Minimal stand-in for the SQLite cache (the chat DB). */
function makeFakeStore(session: Session): any {
    const removed: RemovedTurn[] = [];
    return {
        dbPath: path.join(os.tmpdir(), 'chatwizard-cache.db'),
        removeTurn(_sessionId: string, messageIndex: number, message: Message): RemovedTurn {
            const record: RemovedTurn = {
                messageId: message.id,
                messageIndex,
                role: message.role,
                content: message.content,
                timestamp: message.timestamp,
                removedAt: '2024-01-02T00:00:00Z',
            };
            removed.push(record);
            return record;
        },
        getRemovedTurns: () => [...removed],
        getRemovedTurnCount: () => removed.length,
        getOriginalSession: () => session,
    };
}

/**
 * Stub the clipboard write. Newer VS Code builds expose
 * `vscode.env.clipboard.writeText` as non-configurable, so the whole clipboard
 * object is swapped in that case (same helper as `logsCommands.test.ts`).
 */
function stubClipboardWrite(sandbox: sinon.SinonSandbox): sinon.SinonStub {
    try {
        return sandbox.stub(vscode.env.clipboard, 'writeText').resolves();
    } catch {
        const writeText = sandbox.stub().resolves();
        sandbox.stub(vscode.env, 'clipboard').value({ writeText } as unknown as vscode.Clipboard);
        return writeText;
    }
}

suite('SessionWebviewPanel – copy + paste of turns', () => {
    const originalStore = SessionWebviewPanel._cacheStore;
    const originalMutated = SessionWebviewPanel._onSessionMutated;
    let sandbox: sinon.SinonSandbox;

    setup(() => { sandbox = sinon.createSandbox(); });

    teardown(() => {
        sandbox.restore();
        (SessionWebviewPanel as any)._panelState.delete(PANEL_ID);
        (SessionWebviewPanel as any)._panels.delete(PANEL_ID);
        SessionWebviewPanel._renderCache.clear();
        SessionWebviewPanel._cacheStore = originalStore;
        SessionWebviewPanel._onSessionMutated = originalMutated;
    });

    test('every rendered turn carries a copy + paste button bound to its original index', () => {
        const session = makeSession();
        const visible = visibleOf(session);
        const html = renderMessage(session.messages[2], 2, 1, visible, 'Copilot', undefined, 'P2');

        assert.ok(html.includes('class="cw-copy-turn-btn"'), 'copy + paste button is rendered');
        assert.ok(html.includes('data-msg-orig-idx="2"'), 'button points at the original index');
        assert.ok(html.includes('&#128203;'), 'button uses the clipboard glyph');
    });

    test('every rendered turn carries a multi-turn checkbox bound to its original index', () => {
        const session = makeSession();
        const visible = visibleOf(session);
        const html = renderMessage(session.messages[0], 0, 0, visible, 'Copilot', undefined, 'P1');

        assert.ok(html.includes('class="cw-turn-check"'), 'selection checkbox is rendered');
        assert.ok(html.includes('data-msg-orig-idx="0"'), 'checkbox points at the original index');
    });

    test('messageRawText falls back to the chip trail when a turn has no prose', () => {
        const aborted: Message = {
            id: 'm9',
            role: 'assistant',
            content: '',
            codeBlocks: [],
            timestamp: '2024-01-01T00:00:00Z',
            blocks: [{ kind: 'thinking', text: 'weighed the options' }],
        };

        assert.ok(messageRawText(aborted).includes('weighed the options'));
        assert.strictEqual(messageRawText(msg('m10', 'user', 'plain prompt')), 'plain prompt');
    });

    test('a single turn copies as a full, labelled block', () => {
        const session = makeSession();

        const text = SessionWebviewPanel._turnsCopyText(session, [1], 'Copilot');

        assert.strictEqual(
            text,
            '[Session: Turn copy] R1 · Copilot\nfirst answer haystack'
        );
    });

    test('several turns copy in conversation order, whatever order they were picked in', () => {
        const session = makeSession();

        const text = SessionWebviewPanel._turnsCopyText(session, [3, 0], 'Copilot');

        assert.strictEqual(
            text,
            '[Session: Turn copy] P1 · You\nfirst prompt\n\n' +
            '[Session: Turn copy] R2 · Copilot\nsecond answer'
        );
    });

    test('removed turns are skipped and the remaining labels stay stable', () => {
        const session = makeSession();
        session.messages[1].removed = true;

        const sections = SessionWebviewPanel._turnCopySections(session, [1, 3], 'Copilot');

        assert.strictEqual(sections.length, 1, 'the removed turn is not copied');
        assert.ok(sections[0].startsWith('[Session: Turn copy] R1 · Copilot'), 'labels count visible turns');
    });

    test('_copyTurns writes the turns to the clipboard and reports the count', async () => {
        makeHarness();
        const clipboard = stubClipboardWrite(sandbox);
        const info = sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined as never);

        await SessionWebviewPanel._copyTurns(PANEL_ID, [0, 1]);

        assert.ok(clipboard.calledOnce, 'the clipboard is written once');
        const copied = String(clipboard.firstCall.args[0]);
        assert.ok(copied.includes('first prompt'));
        assert.ok(copied.includes('first answer haystack'));
        assert.ok(info.calledOnce);
        assert.ok(/2 turns copied/i.test(String(info.firstCall.args[0])));
    });

    test('_copyTurns reports a single turn in the singular', async () => {
        makeHarness();
        const clipboard = stubClipboardWrite(sandbox);
        const info = sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined as never);

        await SessionWebviewPanel._copyTurns(PANEL_ID, [2]);

        assert.ok(clipboard.calledOnce);
        assert.strictEqual(info.firstCall.args[0], 'Turn copied to clipboard.');
    });

    test('_copyTurns asks for a selection instead of writing an empty clipboard', async () => {
        makeHarness();
        const clipboard = stubClipboardWrite(sandbox);
        const warn = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined as never);

        await SessionWebviewPanel._copyTurns(PANEL_ID, []);

        assert.strictEqual(clipboard.called, false, 'nothing is copied');
        assert.ok(warn.calledOnce);
    });

    test('_removeTurns removes every selected turn after one confirmation', async () => {
        const { session, posted } = makeHarness();
        SessionWebviewPanel._cacheStore = makeFakeStore(session);
        let mutated: Session | undefined;
        SessionWebviewPanel._onSessionMutated = (s: Session) => { mutated = s; };
        const confirm = sandbox.stub(vscode.window, 'showWarningMessage').resolves('Remove' as never);

        await SessionWebviewPanel._removeTurns(PANEL_ID, [1, 3]);

        assert.strictEqual(confirm.callCount, 1, 'a single confirmation covers the whole batch');
        assert.deepStrictEqual(confirm.firstCall.args[1], { modal: true });
        assert.strictEqual(session.messages[1].removed, true);
        assert.strictEqual(session.messages[3].removed, true);
        assert.ok(!session.messages[0].removed && !session.messages[2].removed, 'the prompts stay');
        assert.strictEqual(mutated?.id, PANEL_ID, 'the mutated session is re-published once');

        const renders = posted.filter(m => m.type === 'render');
        assert.strictEqual(renders.length, 1, 'the reader is re-rendered once');
        assert.ok(!renders[0].messagesHtml.includes('first answer haystack'));
        assert.ok(renders[0].messagesHtml.includes('second prompt'));
        assert.strictEqual(renders[0].removedTurnCount, 2);
    });

    test('_removeTurns keeps every turn when the confirmation is dismissed', async () => {
        const { session, posted } = makeHarness();
        SessionWebviewPanel._cacheStore = makeFakeStore(session);
        sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined as never);

        await SessionWebviewPanel._removeTurns(PANEL_ID, [1, 3]);

        assert.ok(session.messages.every(m => !m.removed), 'nothing is removed');
        assert.strictEqual(posted.length, 0, 'nothing is re-rendered');
    });

    test('_removeTurns does not confirm a duplicated index of a single turn', async () => {
        const { session } = makeHarness();
        SessionWebviewPanel._cacheStore = makeFakeStore(session);
        const confirm = sandbox.stub(vscode.window, 'showWarningMessage').resolves('Remove' as never);

        await SessionWebviewPanel._removeTurns(PANEL_ID, [2, 2]);

        assert.strictEqual(confirm.called, false, 'a single turn needs no confirmation');
        assert.strictEqual(session.messages[2].removed, true);
    });

    test('_removeTurns ignores indices that do not exist', async () => {
        const { session, posted } = makeHarness();
        SessionWebviewPanel._cacheStore = makeFakeStore(session);
        sandbox.stub(vscode.window, 'showWarningMessage').resolves('Remove' as never);

        await SessionWebviewPanel._removeTurns(PANEL_ID, [99, -1, NaN]);

        assert.ok(session.messages.every(m => !m.removed));
        assert.strictEqual(posted.length, 0, 'nothing is re-rendered');
    });

    test('_removeTurns explains that removal needs the chat DB', async () => {
        const { session, posted } = makeHarness();
        SessionWebviewPanel._cacheStore = undefined;
        const warn = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined as never);

        await SessionWebviewPanel._removeTurns(PANEL_ID, [1, 3]);

        assert.ok(warn.calledOnce);
        assert.ok(/persistent cache/i.test(String(warn.firstCall.args[0])));
        assert.ok(session.messages.every(m => !m.removed));
        assert.strictEqual(posted.length, 0);
    });

    test('_removeTurns asks for a selection instead of doing nothing silently', async () => {
        const { posted } = makeHarness();
        SessionWebviewPanel._cacheStore = makeFakeStore(makeSession());
        const warn = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined as never);

        await SessionWebviewPanel._removeTurns(PANEL_ID, []);

        assert.ok(warn.calledOnce);
        assert.strictEqual(posted.length, 0);
    });
});

suite('SessionWebviewPanel – multi-turn selection UI wiring', () => {
    const html = (SessionWebviewPanel as any)._getShellHtml() as string;

    function toolbarHtml(): string {
        const start = html.indexOf('<div class="toolbar">');
        const end   = html.indexOf('id="messages-container"');
        return html.slice(start, end);
    }

    test('the toolbar carries the multi-selection toggle and both bulk actions', () => {
        const toolbar = toolbarHtml();
        assert.ok(toolbar.includes('id="multi-select-btn"'), 'the toggle lives in the top toolbar');
        assert.ok(toolbar.includes('id="multi-copy-btn"'), 'Copy + Paste lives in the top toolbar');
        assert.ok(toolbar.includes('id="multi-remove-btn"'), 'Remove lives in the top toolbar');
        assert.ok(toolbar.includes('Copy + Paste</span>'), 'the copy button is labelled');
    });

    test('both bulk actions start disabled and are only enabled by the toggle', () => {
        const toolbar = toolbarHtml();
        assert.ok(/id="multi-copy-btn"[^>]*disabled/.test(toolbar), 'Copy + Paste starts disabled');
        assert.ok(/id="multi-remove-btn"[^>]*disabled/.test(toolbar), 'Remove starts disabled');
        assert.ok(html.includes('multiCopyBtn.disabled = !_multiSelect'), 'the toggle drives the copy button');
        assert.ok(html.includes('multiRemoveBtn.disabled = !_multiSelect'), 'the toggle drives the remove button');
    });

    test('the toggle reveals the per-turn checkboxes and drives the selection', () => {
        assert.ok(html.includes('body.cw-multi-select .cw-turn-check'), 'checkboxes are revealed in multi mode');
        assert.ok(html.includes("document.body.classList.toggle('cw-multi-select', _multiSelect)"));
        assert.ok(html.includes('setMultiSelectMode(!_multiSelect)'), 'the toolbar toggle flips the mode');
        assert.ok(html.includes("command: 'copyTurns'"), 'the copy button posts the selection');
        assert.ok(html.includes("type: 'removeTurns'"), 'the remove button posts the selection');
    });

    test('the per-turn copy + paste button posts its own index', () => {
        assert.ok(html.includes("closest('.cw-copy-turn-btn')"));
        assert.ok(html.includes("command: 'copyTurn'"));
    });

    test('the reader script parses as valid JavaScript', () => {
        const start = html.indexOf('<script>');
        const end   = html.lastIndexOf('</script>');
        assert.ok(start > -1 && end > start, 'the shell has an inline script');

        const script = html.slice(start + '<script>'.length, end);
        try {
            // A TypeScript cast or any other non-JS syntax inside the template
            // literal would abort the whole script block in the webview, leaving
            // the reader with a dead toolbar.
            // eslint-disable-next-line no-new-func
            new Function(script);
        } catch (err) {
            assert.fail(`the reader script must parse as JavaScript — V8 says: ${(err as Error).message}`);
        }
    });
});
