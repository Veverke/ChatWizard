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
import { SessionTreeItem, sessionContextValue } from '../../src/views/sessionTreeProvider';
import type { OriginalChatRef } from '../../src/commands/openOriginalChat';
import type { Session, SessionSummary } from '../../src/types/index';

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

    test('the link is decided by the host (supported source, not archived, VS Code floor)', () => {
        const html = shellHtml();

        assert.ok(
            html.includes('var showOriginalChat = !!data.canOpenOriginalChat;'),
            'render shows the link only when the host says the action can work'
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

/** Splits a `when` clause on a top-level operator (`||` / `&&`). */
function splitTopLevel(expr: string, op: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let inRegex = false;
    let start = 0;
    for (let i = 0; i < expr.length; i++) {
        const ch = expr[i];
        if (inRegex) {
            if (ch === '\\') { i++; continue; }
            if (ch === '/') { inRegex = false; }
            continue;
        }
        if (ch === '/') {
            let prev = i - 1;
            while (prev >= 0 && expr[prev] === ' ') { prev--; }
            if (expr[prev] === '~') { inRegex = true; continue; }
        }
        if (ch === '(') { depth++; continue; }
        if (ch === ')') { depth--; continue; }
        if (depth === 0 && expr.startsWith(op, i)) {
            parts.push(expr.slice(start, i));
            i += op.length - 1;
            start = i + 1;
        }
    }
    parts.push(expr.slice(start));
    return parts.map(part => part.trim()).filter(part => part.length > 0);
}

/**
 * Evaluates the subset of VS Code's `when` grammar the contributed menus use:
 * `||`, `&&`, `!`, parentheses, `viewItem =~ /…/`, `viewItem == '…'`, and bare
 * context keys whose value the test supplies.
 */
function evaluateWhen(when: string, contextValue: string, keys: Record<string, boolean> = {}): boolean {
    const expr = when.trim();
    const orParts = splitTopLevel(expr, '||');
    if (orParts.length > 1) { return orParts.some(part => evaluateWhen(part, contextValue, keys)); }
    const andParts = splitTopLevel(expr, '&&');
    if (andParts.length > 1) { return andParts.every(part => evaluateWhen(part, contextValue, keys)); }
    if (expr.startsWith('(') && expr.endsWith(')')) {
        return evaluateWhen(expr.slice(1, -1), contextValue, keys);
    }
    if (expr.startsWith('!')) { return !evaluateWhen(expr.slice(1), contextValue, keys); }
    if (/^true$/i.test(expr)) { return true; }
    if (/^false$/i.test(expr)) { return false; }

    const regex = /^viewItem\s*=~\s*\/([\s\S]*)\/$/.exec(expr);
    if (regex) { return new RegExp(regex[1]).test(contextValue); }

    const equals = /^viewItem\s*==\s*'?([^']*)'?$/.exec(expr);
    if (equals) { return contextValue === equals[1]; }

    return keys[expr] === true;
}

suite('Sessions view context menu — Open original chat', () => {
    const COPILOT_KEY = 'chatwizard.canOpenCopilotOriginalChat';
    type Row = Parameters<typeof sessionContextValue>[1];

    function contributions(command: string): Array<{ command: string; when: string; group: string }> {
        const extension = vscode.extensions.getExtension('Veverke.chatwizard');
        assert.ok(extension, 'ChatWizard extension must be installed in the test host');
        const menus = extension!.packageJSON?.contributes?.menus?.['view/item/context'] ?? [];
        return menus.filter((m: any) => m.command === command);
    }

    /** Whether any contribution of `command` is offered for this row. */
    function offered(command: string, contextValue: string, keys: Record<string, boolean> = {}): boolean {
        const items = contributions(command);
        assert.ok(items.length > 0, `${command} must be contributed to the session item menu`);
        return items.some(item => evaluateWhen(item.when, contextValue, keys));
    }

    function row(source: Parameters<typeof sessionContextValue>[0], state: Row = {}): string {
        return sessionContextValue(source, state);
    }

    const openCopilot = row('copilot');
    const pinnedCopilot = row('copilot', { pinned: true });
    const archivedCopilot = row('copilot', { archived: true });
    const userArchivedCopilot = row('copilot', { userArchived: true });

    test('a Copilot chat offers the action, and only where the deep link works', () => {
        assert.ok(offered('chatwizard.openOriginalChat', openCopilot, { [COPILOT_KEY]: true }));
        assert.ok(offered('chatwizard.openOriginalChat', pinnedCopilot, { [COPILOT_KEY]: true }));

        assert.strictEqual(offered('chatwizard.openOriginalChat', openCopilot, { [COPILOT_KEY]: false }), false);
        assert.strictEqual(offered('chatwizard.openOriginalChat', pinnedCopilot, { [COPILOT_KEY]: false }), false);
    });

    test('a Claude Code chat offers the action on every VS Code build', () => {
        assert.ok(offered('chatwizard.openOriginalChat', row('claude'), { [COPILOT_KEY]: false }));
        assert.ok(offered('chatwizard.openOriginalChat', row('claude'), { [COPILOT_KEY]: true }));
        assert.ok(offered('chatwizard.openOriginalChat', row('claude', { pinned: true }), { [COPILOT_KEY]: false }));
    });

    test('sources with no reopen entry point never offer the action', () => {
        const unsupported = ['cline', 'roocode', 'cursor', 'windsurf', 'aider', 'antigravity', 'continue',
            'amazonq', 'geminiCodeAssist', 'zed', 'tabnine'] as const;
        for (const source of unsupported) {
            assert.strictEqual(
                offered('chatwizard.openOriginalChat', row(source), { [COPILOT_KEY]: true }),
                false,
                `${source} must not offer the action`
            );
        }
    });

    test('archived chats never offer the action (their origin is gone)', () => {
        for (const contextValue of [archivedCopilot, userArchivedCopilot, row('claude', { userArchived: true })]) {
            assert.strictEqual(
                offered('chatwizard.openOriginalChat', contextValue, { [COPILOT_KEY]: true }),
                false,
                contextValue
            );
        }
    });

    test('a status suffix does not hide the action', () => {
        for (const status of ['open', 'revisit', 'resolved']) {
            assert.ok(offered('chatwizard.openOriginalChat', row('copilot', { status }), { [COPILOT_KEY]: true }), status);
            assert.ok(
                offered('chatwizard.openOriginalChat', row('claude', { pinned: true, status }), { [COPILOT_KEY]: false }),
                status
            );
        }
    });

    test('folder and group rows do not offer the session action', () => {
        for (const contextValue of ['sessionFolder', 'dateGroup', 'contextGroup', 'loadMore', 'autoFolder', 'loading']) {
            assert.strictEqual(
                offered('chatwizard.openOriginalChat', contextValue, { [COPILOT_KEY]: true }),
                false,
                contextValue
            );
        }
    });

    test('every source in the SessionSource union survives the contextValue grammar', () => {
        const sources = ['copilot', 'claude', 'cline', 'roocode', 'cursor', 'windsurf', 'aider', 'antigravity',
            'continue', 'amazonq', 'geminiCodeAssist', 'zed', 'tabnine'] as const;
        for (const source of sources) {
            assert.strictEqual(row(source), `session.src-${source}`);
        }
    });

    test('the other session menu entries still match every row state', () => {
        const anyState = [openCopilot, pinnedCopilot, archivedCopilot, userArchivedCopilot, row('claude'), row('cline')];
        for (const contextValue of anyState) {
            for (const command of ['chatwizard.revealSessionInExplorer', 'chatwizard.addTagFromTree',
                'chatwizard.removeTagFromTree', 'chatwizard.setSessionStatus', 'chatwizard.addBookmark',
                'chatwizard.removeBookmark']) {
                assert.ok(offered(command, contextValue), `${command} must stay available for ${contextValue}`);
            }
        }

        for (const contextValue of [openCopilot, row('claude'), row('cline')]) {
            for (const command of ['chatwizard.exportSession', 'chatwizard.archiveSession',
                'chatwizard.moveSessionToFolder', 'chatwizard.regenerateSummary', 'chatwizard.regenerateTitle']) {
                assert.ok(offered(command, contextValue), `${command} must stay available for ${contextValue}`);
            }
            assert.ok(offered('chatwizard.pinSession', contextValue), `pin must be offered for ${contextValue}`);
            assert.strictEqual(offered('chatwizard.unpinSession', contextValue), false,
                `unpin must not be offered for ${contextValue}`);
        }

        for (const command of ['chatwizard.exportSession', 'chatwizard.archiveSession',
            'chatwizard.moveSessionToFolder', 'chatwizard.regenerateSummary', 'chatwizard.regenerateTitle']) {
            assert.ok(offered(command, pinnedCopilot), `${command} must stay available for ${pinnedCopilot}`);
        }
        assert.ok(offered('chatwizard.unpinSession', pinnedCopilot));
        assert.strictEqual(offered('chatwizard.pinSession', pinnedCopilot), false);

        for (const contextValue of [archivedCopilot, userArchivedCopilot]) {
            assert.ok(offered('chatwizard.deleteArchivedSession', contextValue), `delete must be offered for ${contextValue}`);
            assert.strictEqual(offered('chatwizard.pinSession', contextValue), false);
            assert.strictEqual(offered('chatwizard.archiveSession', contextValue), false);
        }

        for (const contextValue of ['sessionFolder', 'dateGroup', 'loadMore']) {
            assert.strictEqual(offered('chatwizard.exportSession', contextValue), false);
            assert.strictEqual(offered('chatwizard.archiveSession', contextValue), false);
        }
    });

    test('SessionTreeItem publishes the source in its contextValue', () => {
        assert.strictEqual(new SessionTreeItem(makeSummary({ source: 'claude' })).contextValue, 'session.src-claude');
        assert.strictEqual(
            new SessionTreeItem(makeSummary({ source: 'cursor', archived: true })).contextValue,
            'session.archived',
            'an archived row carries no source segment — nothing may be offered for it'
        );
        assert.strictEqual(
            new SessionTreeItem(makeSummary({ source: 'copilot' }), true, undefined, undefined, undefined, 'resolved')
                .contextValue,
            'session.pinned.resolved.src-copilot'
        );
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

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id: 'context-value-session',
        title: 'Context value',
        source: 'copilot',
        workspaceId: 'ws',
        workspacePath: '/repo',
        filePath: '/storage/context-value-session.jsonl',
        messageCount: 2,
        userMessageCount: 1,
        assistantMessageCount: 1,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        ...overrides,
    };
}

