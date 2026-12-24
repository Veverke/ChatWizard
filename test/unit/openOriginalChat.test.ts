/**
 * test/unit/openOriginalChat.test.ts
 *
 * Tests for "Open original chat": the resource a Copilot session maps to, the
 * Claude Code resume command, and the dispatch that decides between them.
 *
 * The VS Code surface is injected (`OriginalChatHost`) so the outcomes —
 * including the version floor, which cannot be read from a stub — are asserted
 * without a real chat session or terminal.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    AGENTS_WINDOW_OPEN_SESSION_COMMAND,
    COPILOT_CHAT_DEEP_LINK_MIN_VERSION,
    OPEN_ORIGINAL_CHAT_CONTEXT_KEY,
    REOPENABLE_SOURCES,
    canOpenOriginalChat,
    claudeResumeCommand,
    claudeTerminalName,
    copilotSessionResource,
    encodeLocalSessionId,
    isCopilotAgentHostSession,
    isReopenableSource,
    openOriginalChat,
    supportsCopilotOriginalChat,
    type OriginalChatHost,
    type OriginalChatRef,
} from '../../src/commands/openOriginalChat';
import { removeTempDir } from '../helpers/fsCleanup';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface FakeTerminal {
    name: string;
    cwd?: string;
    shown: number;
    sent: Array<{ text: string; addNewLine: boolean | undefined }>;
}

interface FakeHost extends OriginalChatHost {
    opened: string[];
    terminals: FakeTerminal[];
    failWith?: string;
    /** Sessions routed through the Agents Window command. */
    agentsWindow: string[];
    agentsWindowFailWith?: string;
}

function makeHost(version = COPILOT_CHAT_DEEP_LINK_MIN_VERSION): FakeHost {
    const host: FakeHost = {
        version,
        opened: [],
        terminals: [],
        agentsWindow: [],
        openResource: (uri: vscode.Uri) => {
            if (host.failWith) { return Promise.reject(new Error(host.failWith)); }
            host.opened.push(uri.toString());
            return Promise.resolve(undefined);
        },
        openAgentHostSession: (uri: vscode.Uri) => {
            if (host.agentsWindowFailWith) { return Promise.reject(new Error(host.agentsWindowFailWith)); }
            host.agentsWindow.push(uri.toString());
            return Promise.resolve(undefined);
        },
        createTerminal: (options: vscode.TerminalOptions) => {
            const terminal: FakeTerminal = {
                name: options.name ?? '',
                cwd: options.cwd as string | undefined,
                shown: 0,
                sent: [],
            };
            host.terminals.push(terminal);
            return {
                show: () => { terminal.shown++; },
                sendText: (text: string, addNewLine?: boolean) => {
                    terminal.sent.push({ text, addNewLine });
                },
            };
        },
    };
    return host;
}

function makeRef(overrides: Partial<OriginalChatRef> = {}): OriginalChatRef {
    return {
        id: '1770f6a1-84d8-4c3d-9a5b-0f4d1c2b3e4f',
        source: 'copilot',
        title: 'Add retry to the HTTP client',
        filePath: 'C:\\Users\\dev\\AppData\\Roaming\\Code\\User\\workspaceStorage\\abc\\chatSessions\\1770f6a1.jsonl',
        ...overrides,
    };
}

function makeTmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-open-original-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}


// ---------------------------------------------------------------------------
// Copilot session resources
// ---------------------------------------------------------------------------

suite('openOriginalChat — Copilot session resource', () => {
    test('Chat-view transcripts use VS Code\'s local chat-session scheme', () => {
        const uri = copilotSessionResource({ id: 'abc', filePath: '/storage/chatSessions/abc.jsonl' });

        assert.strictEqual(uri.scheme, 'vscode-chat-session');
        assert.strictEqual(uri.authority, 'local');
        assert.strictEqual(uri.path, '/YWJj');
        // Exactly the shape `LocalChatSessionUri.forSession` builds.
        assert.strictEqual(uri.toString(), 'vscode-chat-session://local/YWJj');
    });

    test('the id is base64url-encoded without padding, like VS Code writes it', () => {
        const encoded = encodeLocalSessionId('a?b/c+d=e');

        assert.match(encoded, /^[A-Za-z0-9_-]+$/, encoded);
        assert.ok(!encoded.endsWith('='), 'padding is stripped');
        assert.strictEqual(Buffer.from(encoded, 'base64url').toString('utf8'), 'a?b/c+d=e');
    });

    test('CLI / agent-host transcripts use the copilotcli scheme', () => {
        const uri = copilotSessionResource({
            id: 'session-42',
            filePath: 'C:\\Users\\dev\\.copilot\\session-state\\session-42\\events.jsonl',
        });

        assert.strictEqual(uri.scheme, 'copilotcli');
        assert.strictEqual(uri.path, '/session-42');
    });

    test('session-state is recognised with either path separator', () => {
        assert.strictEqual(isCopilotAgentHostSession('/home/dev/.copilot/session-state/x/events.jsonl'), true);
        assert.strictEqual(isCopilotAgentHostSession('C:\\dev\\.copilot\\session-state\\x\\events.jsonl'), true);
        assert.strictEqual(isCopilotAgentHostSession('/storage/chatSessions/x.jsonl'), false);
        assert.strictEqual(isCopilotAgentHostSession(''), false);
        assert.strictEqual(isCopilotAgentHostSession(undefined), false);
    });
});

// ---------------------------------------------------------------------------
// Claude Code resume
// ---------------------------------------------------------------------------

suite('openOriginalChat — Claude Code resume', () => {
    test('builds the resume command from the transcript id', () => {
        assert.strictEqual(
            claudeResumeCommand('8b1d1b4e-1c2d-4f3a-9e8d-7c6b5a4f3e2d'),
            'claude --resume 8b1d1b4e-1c2d-4f3a-9e8d-7c6b5a4f3e2d'
        );
    });

    test('refuses ids that would inject a second shell statement', () => {
        assert.strictEqual(claudeResumeCommand('abc; rm -rf /'), undefined);
        assert.strictEqual(claudeResumeCommand('abc && whoami'), undefined);
        assert.strictEqual(claudeResumeCommand('$(whoami)'), undefined);
        assert.strictEqual(claudeResumeCommand('   '), undefined);
        assert.strictEqual(claudeResumeCommand(''), undefined);
    });

    test('terminal title names the chat and flattens newlines', () => {
        assert.strictEqual(
            claudeTerminalName({ id: 'id', title: 'Add retry\nto the client' }),
            'Claude Code: Add retry to the client'
        );
    });

    test('terminal title falls back to the id and is capped', () => {
        assert.strictEqual(claudeTerminalName({ id: 'abc-123' }), 'Claude Code: abc-123');

        const name = claudeTerminalName({ id: 'id', title: 'x'.repeat(200) });
        assert.ok(name.startsWith('Claude Code: '), name);
        assert.ok(name.length <= 'Claude Code: '.length + 40, name);
        assert.ok(name.endsWith('…'), name);
    });
});

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

suite('openOriginalChat — dispatch', () => {
    let tmpDir: string | undefined;

    teardown(() => {
        if (tmpDir) { removeTempDir(tmpDir); tmpDir = undefined; }
    });

    test('Copilot below the version floor never attempts the deep link', async () => {
        const host = makeHost('1.100.0');

        const outcome = await openOriginalChat(makeRef(), host);

        assert.deepStrictEqual(outcome, {
            status: 'vscode-too-old',
            required: COPILOT_CHAT_DEEP_LINK_MIN_VERSION,
            current: '1.100.0',
        });
        assert.strictEqual(host.opened.length, 0);
    });

    test('Copilot opens the session resource through vscode.open', async () => {
        const host = makeHost();

        const outcome = await openOriginalChat(makeRef(), host);

        const expected = 'vscode-chat-session://local/MTc3MGY2YTEtODRkOC00YzNkLTlhNWItMGY0ZDFjMmIzZTRm';
        assert.deepStrictEqual(outcome, { status: 'opened', target: expected });
        assert.deepStrictEqual(host.opened, [expected]);
    });

    test('a failing vscode.open is reported, never thrown', async () => {
        const host = makeHost();
        host.failWith = 'no opener found for vscode-chat-session';

        const outcome = await openOriginalChat(makeRef(), host);

        assert.strictEqual(outcome.status, 'failed');
        assert.match((outcome as { reason: string }).reason, /no opener found/);
    });

    test('Claude resumes in the workspace folder that still exists', async () => {
        tmpDir = makeTmpDir();
        const host = makeHost();

        const outcome = await openOriginalChat(makeRef({
            source: 'claude',
            id: '8b1d1b4e-1c2d-4f3a-9e8d-7c6b5a4f3e2d',
            filePath: 'C:\\Users\\dev\\.claude\\projects\\repo\\8b1d1b4e.jsonl',
            workspacePath: tmpDir,
        }), host);

        assert.deepStrictEqual(outcome, {
            status: 'opened',
            target: 'claude --resume 8b1d1b4e-1c2d-4f3a-9e8d-7c6b5a4f3e2d',
        });
        assert.strictEqual(host.terminals.length, 1);
        assert.strictEqual(host.terminals[0].cwd, tmpDir);
        assert.strictEqual(host.terminals[0].shown, 1);
        assert.deepStrictEqual(host.terminals[0].sent, [{
            text: 'claude --resume 8b1d1b4e-1c2d-4f3a-9e8d-7c6b5a4f3e2d',
            addNewLine: true,
        }]);
    });

    test('Claude drops a workspace folder that no longer exists', async () => {
        const host = makeHost();

        await openOriginalChat(makeRef({
            source: 'claude',
            id: 'abc',
            workspacePath: path.join(os.tmpdir(), 'cw-open-original-missing-folder'),
        }), host);

        assert.strictEqual(host.terminals.length, 1);
        assert.strictEqual(host.terminals[0].cwd, undefined);
    });

    test('an unsafe Claude id never reaches a terminal', async () => {
        const host = makeHost();

        const outcome = await openOriginalChat(makeRef({ source: 'claude', id: 'abc; rm -rf /' }), host);

        assert.strictEqual(outcome.status, 'failed');
        assert.strictEqual(host.terminals.length, 0);
    });

    test('archived sessions are refused without touching the source tool', async () => {
        const host = makeHost();

        assert.deepStrictEqual(await openOriginalChat(makeRef({ archived: true }), host), { status: 'archived' });
        assert.deepStrictEqual(
            await openOriginalChat(makeRef({ userArchived: true }), host),
            { status: 'archived' }
        );
        assert.strictEqual(host.opened.length, 0);
        assert.strictEqual(host.terminals.length, 0);
    });

    test('sources without a reopen entry point report themselves', async () => {
        const host = makeHost();

        const outcome = await openOriginalChat(makeRef({ source: 'cursor' }), host);

        assert.deepStrictEqual(outcome, { status: 'unsupported-source', source: 'cursor' });
        assert.strictEqual(host.opened.length, 0);
        assert.strictEqual(host.terminals.length, 0);
    });
});

// ---------------------------------------------------------------------------
// Copilot CLI / agent-host sessions — the route when `copilotcli:` has no editor
// ---------------------------------------------------------------------------

suite('openOriginalChat — agent-host fallback', () => {
    const AGENT_HOST_ID = '835430fa-8711-46b0-ac09-c62ec00d76cf';
    const noEditor = 'Unable to resolve resource copilotcli:/' + AGENT_HOST_ID;

    /** A Copilot CLI / agent-host transcript (`<home>/session-state/<id>/…`). */
    function agentHostRef(overrides: Partial<OriginalChatRef> = {}): OriginalChatRef {
        return makeRef({
            id: AGENT_HOST_ID,
            filePath: `C:\\Users\\dev\\.copilot\\session-state\\${AGENT_HOST_ID}\\events.jsonl`,
            ...overrides,
        });
    }

    test('an unopenable agent-host session opens in the Agents Window instead', async () => {
        const host = makeHost();
        host.failWith = noEditor;

        const outcome = await openOriginalChat(agentHostRef(), host);

        assert.deepStrictEqual(outcome, {
            status: 'opened',
            target: `${AGENTS_WINDOW_OPEN_SESSION_COMMAND} copilotcli:/${AGENT_HOST_ID}`,
        });
        assert.deepStrictEqual(host.agentsWindow, [`copilotcli:/${AGENT_HOST_ID}`]);
    });

    test('the deep link is still the first route', async () => {
        const host = makeHost();

        await openOriginalChat(agentHostRef(), host);

        assert.strictEqual(host.opened.length, 1);
        assert.strictEqual(host.opened[0], `copilotcli:/${AGENT_HOST_ID}`);
        assert.strictEqual(host.agentsWindow.length, 0);
    });

    test('a chat-view session never falls back to the Agents Window', async () => {
        const host = makeHost();
        host.failWith = 'no opener found for vscode-chat-session';

        const outcome = await openOriginalChat(makeRef(), host);

        assert.strictEqual(outcome.status, 'failed');
        assert.match((outcome as { reason: string }).reason, /no opener found/);
        assert.strictEqual(host.agentsWindow.length, 0);
    });

    test('both routes failing reports both reasons', async () => {
        const host = makeHost();
        host.failWith = noEditor;
        host.agentsWindowFailWith = 'command not found';

        const outcome = await openOriginalChat(agentHostRef(), host);

        assert.strictEqual(outcome.status, 'failed');
        const reason = (outcome as { reason: string }).reason;
        assert.match(reason, /Unable to resolve resource/);
        assert.match(reason, /command not found/);
    });

    test('a host without the fallback reports the deep-link failure', async () => {
        const host = makeHost();
        host.failWith = noEditor;
        delete host.openAgentHostSession;

        const outcome = await openOriginalChat(agentHostRef(), host);

        assert.deepStrictEqual(outcome, { status: 'failed', reason: noEditor });
        assert.strictEqual(host.agentsWindow.length, 0);
    });
});

// ---------------------------------------------------------------------------
// Availability rule — what every entry point (menu entry, reader link) keys on
// ---------------------------------------------------------------------------

suite('openOriginalChat — availability', () => {

    test('only Copilot and Claude Code have a reopen entry point', () => {
        assert.deepStrictEqual([...REOPENABLE_SOURCES], ['copilot', 'claude']);
        assert.strictEqual(isReopenableSource('copilot'), true);
        assert.strictEqual(isReopenableSource('claude'), true);
        for (const source of ['cline', 'roocode', 'cursor', 'windsurf', 'aider', 'antigravity', 'continue',
            'amazonq', 'geminiCodeAssist', 'zed', 'tabnine'] as const) {
            assert.strictEqual(isReopenableSource(source), false, `${source} must not be reopenable`);
        }
    });

    test('the Copilot floor is the deep-link version, boundaries included', () => {
        assert.strictEqual(supportsCopilotOriginalChat(COPILOT_CHAT_DEEP_LINK_MIN_VERSION), true);
        assert.strictEqual(supportsCopilotOriginalChat('1.150.0'), true);
        assert.strictEqual(supportsCopilotOriginalChat('2.0.0'), true);
        assert.strictEqual(supportsCopilotOriginalChat('1.146.9'), false);
        assert.strictEqual(supportsCopilotOriginalChat('1.85.0'), false);
    });

    test('a Copilot chat is offered only where the deep link works', () => {
        const session = { source: 'copilot' as const, archived: false, userArchived: false };

        assert.strictEqual(canOpenOriginalChat(session, COPILOT_CHAT_DEEP_LINK_MIN_VERSION), true);
        assert.strictEqual(canOpenOriginalChat(session, '1.146.9'), false);
    });

    test('a Claude Code chat is offered on every build', () => {
        const session = { source: 'claude' as const, archived: false, userArchived: false };

        assert.strictEqual(canOpenOriginalChat(session, '1.85.0'), true);
        assert.strictEqual(canOpenOriginalChat(session, '1.999.0'), true);
    });

    test('archived chats are never offered, whatever the source', () => {
        assert.strictEqual(
            canOpenOriginalChat({ source: 'copilot', archived: true, userArchived: false },
                COPILOT_CHAT_DEEP_LINK_MIN_VERSION),
            false
        );
        assert.strictEqual(
            canOpenOriginalChat({ source: 'claude', archived: false, userArchived: true }, '1.999.0'),
            false
        );
    });

    test('sources without an entry point are never offered', () => {
        for (const source of ['cline', 'cursor', 'windsurf', 'continue'] as const) {
            assert.strictEqual(
                canOpenOriginalChat({ source, archived: false, userArchived: false }, '1.999.0'),
                false,
                source
            );
        }
    });

    test('the menu context key names the Copilot capability', () => {
        assert.strictEqual(OPEN_ORIGINAL_CHAT_CONTEXT_KEY, 'chatwizard.canOpenCopilotOriginalChat');
    });
});

