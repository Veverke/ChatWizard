// test/unit/sessionWebviewPanel.openOriginalChat.test.ts
//
// Unit tests for the reader's "▶ Open original chat" metadata-header link:
// the shell markup / click wiring, the handler that delegates to the
// source-aware opener wired by extension.ts, the fallback that fires the
// `chatwizard.openOriginalChat` command, and the Sessions view menu entry.

import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { SessionWebviewPanel } from '../../src/views/sessionWebviewPanel';
import type { OriginalChatRef } from '../../src/commands/openOriginalChat';
import type { Session } from '../../src/types/index';

const PANEL_ID = 'open-original-session';

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: PANEL_ID,
        title: 'Open me where I came from',
        source: 'copilot',
        workspaceId: 'ws1',
        workspacePath: '/repo',
        filePath: '/storage/chatSessions/open-original-session.jsonl',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        messages: [],
        ...overrides,
    };
}

function setPanelState(session: Session): void {
    (SessionWebviewPanel as any)._panelState.set(PANEL_ID, { session });
}

function shellHtml(): string {
    return (SessionWebviewPanel as any)._getShellHtml() as string;
}

suite('SessionWebviewPanel — Open original chat link', () => {
    const originalHandler = SessionWebviewPanel._openOriginalChatSession;

    teardown(() => {
        (SessionWebviewPanel as any)._panelState.delete(PANEL_ID);
        SessionWebviewPanel._openOriginalChatSession = originalHandler;
    });

    // ── Shell markup / wiring ─────────────────────────────────────────────────

    test('metadata header carries a clickable "Open original chat" link', () => {
        const html = shellHtml();

        assert.ok(html.includes('id="session-original-chat-link"'), 'link element present');
        assert.ok(html.includes('class="cw-meta-location"'), 'link lives in the metadata header');
        assert.ok(html.includes('Open original chat'), 'link label present');
        assert.ok(
            html.includes('Open this conversation in the tool that produced it'),
            'tooltip names the sources that can be reopened'
        );
    });

    test('link click posts the openOriginalChat message to the extension host', () => {
        assert.ok(
            shellHtml().includes("vscode.postMessage({ type: 'openOriginalChat' })"),
            'click handler posts the open request'
        );
    });

    test('the link is limited to Copilot and Claude Code, and hidden for archived chats', () => {
        const html = shellHtml();

        assert.ok(
            html.includes("(data.source === 'copilot' || data.source === 'claude') && !data.archived"),
            'render only exposes the link for sources with a reopen entry point'
        );
        assert.ok(html.includes("id=\"session-original-chat-field\""), 'field toggled by the render pass');
    });

    test('the link sits before "Reveal in Explorer" so the file link stays last', () => {
        const html = shellHtml();

        const original = html.indexOf('id="session-original-chat-field"');
        const reveal = html.indexOf('id="session-reveal-field"');
        assert.ok(original > 0 && reveal > 0, 'both links are rendered');
        assert.ok(original < reveal, 'original-chat link precedes the reveal link');
    });

    // ── Handler ───────────────────────────────────────────────────────────────

    test('_openOriginalChat delegates the rendered session to the wired handler', async () => {
        const session = makeSession();
        setPanelState(session);

        const seen: OriginalChatRef[] = [];
        SessionWebviewPanel._openOriginalChatSession = (ref) => { seen.push(ref); };

        await SessionWebviewPanel._openOriginalChat(PANEL_ID);

        assert.strictEqual(seen.length, 1);
        assert.strictEqual(seen[0].id, PANEL_ID);
        assert.strictEqual(seen[0].source, 'copilot');
        assert.strictEqual(seen[0].filePath, session.filePath);
        assert.strictEqual(seen[0].workspacePath, '/repo');
        assert.strictEqual(seen[0].archived, false);
    });

    test('_openOriginalChat marks archived sessions so the opener can refuse them', async () => {
        setPanelState(makeSession({ archived: true }));

        let ref: OriginalChatRef | undefined;
        SessionWebviewPanel._openOriginalChatSession = (r) => { ref = r; };

        await SessionWebviewPanel._openOriginalChat(PANEL_ID);

        assert.strictEqual(ref?.archived, true);
    });

    test('_openOriginalChat ignores a panel that is no longer open', async () => {
        let called = false;
        SessionWebviewPanel._openOriginalChatSession = () => { called = true; };

        await SessionWebviewPanel._openOriginalChat('no-such-panel');

        assert.strictEqual(called, false, 'nothing is opened without a session');
    });

    test('without wiring, _openOriginalChat fires the command with the session reference', async () => {
        const session = makeSession({ source: 'claude' });
        setPanelState(session);
        SessionWebviewPanel._openOriginalChatSession = undefined;

        const sandbox = sinon.createSandbox();
        const executed: Array<{ command: string; args: unknown[] }> = [];
        sandbox.stub(vscode.commands, 'executeCommand').callsFake(((command: string, ...args: unknown[]) => {
            // The live extension writes context keys (`setContext`) through this
            // same API; those are not the action under test.
            if (command !== 'setContext') {
                executed.push({ command, args });
            }
            return Promise.resolve(undefined);
        }) as never);

        try {
            await SessionWebviewPanel._openOriginalChat(PANEL_ID);
        } finally {
            sandbox.restore();
        }

        assert.strictEqual(executed.length, 1);
        assert.strictEqual(executed[0].command, 'chatwizard.openOriginalChat');
        const ref = executed[0].args[0] as OriginalChatRef;
        assert.strictEqual(ref.id, PANEL_ID);
        assert.strictEqual(ref.source, 'claude');
        assert.strictEqual(ref.filePath, session.filePath);
    });
});


// ---------------------------------------------------------------------------
// Sessions view context menu — the same "Open original chat" action
// ---------------------------------------------------------------------------

suite('Sessions view context menu — Open original chat', () => {

    /** Adds a status suffix to the session tree item's contextValue. */
    function makeContextValue(pinned: boolean, archived: boolean, userArchived: boolean, status?: string): string {
        const suffix = status ? `.${status}` : '';
        if (pinned) { return `session.pinned${suffix}`; }
        if (userArchived) { return `session.userArchived${suffix}`; }
        if (archived) { return `session.archived${suffix}`; }
        return `session${suffix}`;
    }

    /** Evaluates the `viewItem` regex of a menu `when` clause against a contextValue. */
    function whenMatches(when: string, contextValue: string): boolean {
        const m = /=~\s*\/(.*)\//.exec(when);
        return m ? new RegExp(m[1]).test(contextValue) : false;
    }

    function openOriginalMenuItem(): { command: string; when: string; group: string } {
        const extension = vscode.extensions.getExtension('Veverke.chatwizard');
        assert.ok(extension, 'ChatWizard extension must be installed in the test host');
        const menus = extension!.packageJSON?.contributes?.menus?.['view/item/context'] ?? [];
        const item = menus.find((m: any) => m.command === 'chatwizard.openOriginalChat');
        assert.ok(item, 'openOriginalChat must be contributed to the session item context menu');
        return item;
    }

    test('right-clicking a chat offers "Open Original Chat"', () => {
        const item = openOriginalMenuItem();

        assert.strictEqual(item.group, '3_reveal@0');
        assert.ok(whenMatches(item.when, makeContextValue(false, false, false)));
    });

    test('pinned, archived and user-archived chats keep the action', () => {
        const item = openOriginalMenuItem();

        assert.ok(whenMatches(item.when, makeContextValue(true, false, false)), 'pinned');
        assert.ok(whenMatches(item.when, makeContextValue(false, true, false)), 'archived');
        assert.ok(whenMatches(item.when, makeContextValue(false, false, true)), 'user-archived');
    });

    test('chats that carry a status (contextValue suffix) keep the action', () => {
        const item = openOriginalMenuItem();

        for (const status of ['open', 'revisit', 'resolved']) {
            assert.ok(whenMatches(item.when, makeContextValue(false, false, false, status)),
                `status "${status}" must not hide the action`);
            assert.ok(whenMatches(item.when, makeContextValue(true, false, false, status)),
                `pinned + status "${status}" must not hide the action`);
        }
    });

    test('folder rows do not offer the session action', () => {
        const item = openOriginalMenuItem();

        assert.strictEqual(whenMatches(item.when, 'sessionFolder'), false);
        assert.strictEqual(whenMatches(item.when, 'dateGroup'), false);
        assert.strictEqual(whenMatches(item.when, 'loadMore'), false);
    });

    test('the command is registered and hidden from the Command Palette', () => {
        const extension = vscode.extensions.getExtension('Veverke.chatwizard');
        assert.ok(extension);

        const commands = extension!.packageJSON?.contributes?.commands ?? [];
        const command = commands.find((c: any) => c.command === 'chatwizard.openOriginalChat');
        assert.ok(command, 'command contribution present');
        assert.strictEqual(command.title, '▶ Open Original Chat');

        const palette = extension!.packageJSON?.contributes?.menus?.commandPalette ?? [];
        const hidden = palette.find((m: any) => m.command === 'chatwizard.openOriginalChat');
        assert.ok(hidden, 'palette entry present (hidden like the other action commands)');
        assert.strictEqual(hidden.when, 'false');
    });
});
