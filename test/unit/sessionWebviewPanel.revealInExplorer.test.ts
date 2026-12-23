// test/unit/sessionWebviewPanel.revealInExplorer.test.ts
//
// Unit tests for the reader's "📂 Reveal in Explorer" metadata-header link:
// the shell markup / click wiring, the handler that delegates to the
// archive-aware reveal used by the Sessions tree command, and the fallback
// that reveals the session's own path.

import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { SessionWebviewPanel } from '../../src/views/sessionWebviewPanel';
import { sessionContextValue } from '../../src/views/sessionTreeProvider';
import type { Session } from '../../src/types/index';

const PANEL_ID = 'reveal-session';

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: PANEL_ID,
        title: 'Reveal me',
        source: 'copilot',
        workspaceId: 'ws1',
        filePath: 'C:\\tmp\\sessions\\reveal-session.jsonl',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        messages: [],
        ...overrides,
    };
}

function setPanelState(session: Session): void {
    (SessionWebviewPanel as any)._panelState.set(PANEL_ID, { session });
}

suite('SessionWebviewPanel – Reveal in Explorer link', () => {
    const originalReveal = SessionWebviewPanel._revealSessionFile;

    teardown(() => {
        (SessionWebviewPanel as any)._panelState.delete(PANEL_ID);
        SessionWebviewPanel._revealSessionFile = originalReveal;
    });

    // ── Shell markup / wiring ─────────────────────────────────────────────────

    test('metadata header carries a clickable "Reveal in Explorer" link', () => {
        const html = (SessionWebviewPanel as any)._getShellHtml() as string;

        assert.ok(html.includes('id="session-reveal-link"'), 'link element present');
        assert.ok(html.includes('class="cw-meta-location"'), 'link lives in the metadata header');
        assert.ok(html.includes('Reveal in Explorer'), 'link label present');
        assert.ok(
            html.includes('with the session file selected'),
            'tooltip explains the file is selected in the opened folder'
        );
        assert.ok(html.includes('.session-meta .cw-meta-location a'), 'link styling present');
    });

    test('link click posts the revealInExplorer message to the extension host', () => {
        const html = (SessionWebviewPanel as any)._getShellHtml() as string;

        assert.ok(
            html.includes("vscode.postMessage({ type: 'revealInExplorer' })"),
            'click handler posts the reveal request'
        );
    });

    // ── Handler ───────────────────────────────────────────────────────────────

    test('_revealInExplorer delegates to the wired archive-aware handler', async () => {
        const session = makeSession();
        setPanelState(session);

        const calls: Array<[string, string, boolean]> = [];
        SessionWebviewPanel._revealSessionFile = (id, filePath, archived) => {
            calls.push([id, filePath, archived]);
        };

        await SessionWebviewPanel._revealInExplorer(PANEL_ID);

        assert.deepStrictEqual(calls, [[PANEL_ID, session.filePath, false]]);
    });

    test('_revealInExplorer flags archived sessions so the archive copy is revealed', async () => {
        setPanelState(makeSession({ archived: true }));

        let archivedArg: boolean | undefined;
        SessionWebviewPanel._revealSessionFile = (_id, _path, archived) => { archivedArg = archived; };

        await SessionWebviewPanel._revealInExplorer(PANEL_ID);

        assert.strictEqual(archivedArg, true);
    });

    test('_revealInExplorer ignores a panel that is no longer open', async () => {
        let called = false;
        SessionWebviewPanel._revealSessionFile = () => { called = true; };

        await SessionWebviewPanel._revealInExplorer('no-such-panel');

        assert.strictEqual(called, false, 'no reveal without a session');
    });

    test('without wiring, _revealInExplorer reveals the session path via revealFileInOS', async () => {
        const session = makeSession();
        setPanelState(session);
        SessionWebviewPanel._revealSessionFile = undefined;

        const sandbox = sinon.createSandbox();
        const executed: Array<{ command: string; args: unknown[] }> = [];
        sandbox.stub(vscode.commands, 'executeCommand').callsFake(((command: string, ...args: unknown[]) => {
            // The live extension writes context keys (`setContext`) in the
            // background through this same API; those are not command routing
            // and must not be counted as the action under test.
            if (command !== 'setContext') {
                executed.push({ command, args });
            }
            return Promise.resolve(undefined);
        }) as never);

        try {
            await SessionWebviewPanel._revealInExplorer(PANEL_ID);
        } finally {
            sandbox.restore();
        }

        assert.strictEqual(executed.length, 1);
        assert.strictEqual(executed[0].command, 'revealFileInOS');
        const uri = executed[0].args[0] as vscode.Uri;
        // `Uri.file()` normalises the drive letter to lower case on Windows.
        assert.strictEqual(uri.fsPath.toLowerCase(), session.filePath.toLowerCase());
    });
});

// ---------------------------------------------------------------------------
// Sessions view context menu — the same "Reveal in Explorer" action
// ---------------------------------------------------------------------------

suite('Sessions view context menu – Reveal in Explorer', () => {

    /**
     * The contextValue a session row really carries — built with the production
     * rule (`sessionContextValue`), source segment included, so this suite tests
     * the menu against the strings the tree actually publishes.
     */
    function makeContextValue(pinned: boolean, archived: boolean, userArchived: boolean, status?: string): string {
        return sessionContextValue('copilot', { pinned, archived, userArchived, status });
    }

    /** Evaluates the `viewItem` regex of a menu `when` clause against a contextValue. */
    function whenMatches(when: string, contextValue: string): boolean {
        const m = /=~\s*\/(.*)\//.exec(when);
        return m ? new RegExp(m[1]).test(contextValue) : false;
    }

    function revealMenuItem(): { command: string; when: string; group: string } {
        const extension = vscode.extensions.getExtension('Veverke.chatwizard');
        assert.ok(extension, 'ChatWizard extension must be installed in the test host');
        const menus = extension!.packageJSON?.contributes?.menus?.['view/item/context'] ?? [];
        const item = menus.find((m: any) => m.command === 'chatwizard.revealSessionInExplorer');
        assert.ok(item, 'revealSessionInExplorer must be contributed to the session item context menu');
        return item;
    }

    test('right-clicking a chat offers "Reveal in Explorer"', () => {
        const item = revealMenuItem();

        assert.strictEqual(item.group, '3_reveal@1');
        assert.ok(whenMatches(item.when, makeContextValue(false, false, false)),
            'a plain session shows the action');
    });

    test('pinned, archived and user-archived chats keep the action', () => {
        const item = revealMenuItem();

        assert.ok(whenMatches(item.when, makeContextValue(true, false, false)), 'pinned');
        assert.ok(whenMatches(item.when, makeContextValue(false, true, false)), 'archived');
        assert.ok(whenMatches(item.when, makeContextValue(false, false, true)), 'user-archived');
    });

    test('chats that carry a status (contextValue suffix) keep the action', () => {
        const item = revealMenuItem();

        for (const status of ['open', 'revisit', 'resolved']) {
            assert.ok(whenMatches(item.when, makeContextValue(false, false, false, status)),
                `status "${status}" must not hide the action`);
            assert.ok(whenMatches(item.when, makeContextValue(true, false, false, status)),
                `pinned + status "${status}" must not hide the action`);
            assert.ok(whenMatches(item.when, makeContextValue(false, true, false, status)),
                `archived + status "${status}" must not hide the action`);
        }
    });

    test('folder rows do not offer the session action', () => {
        const item = revealMenuItem();

        assert.strictEqual(whenMatches(item.when, 'sessionFolder'), false);
        assert.strictEqual(whenMatches(item.when, 'dateGroup'), false);
        assert.strictEqual(whenMatches(item.when, 'loadMore'), false);
    });
});
