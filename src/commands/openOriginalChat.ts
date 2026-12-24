/**
 * src/commands/openOriginalChat.ts
 *
 * "Open original chat" — take the user back to the conversation in the tool
 * that produced it.
 *
 * Only two sources expose an entry point ChatWizard can drive:
 *
 *   • **GitHub Copilot** — VS Code's own chat-session resources. `vscode.open`
 *     on a session resource is routed through the opener service, so the
 *     session is revealed in its chat tab (or the Chat view) instead of the
 *     JSON transcript being opened as text. Verified in VS Code 1.147.
 *       - Chat-view sessions (`…/chatSessions/<id>.jsonl`) use the local
 *         session scheme, built exactly like VS Code's
 *         `LocalChatSessionUri.forSession`: `vscode-chat-session://local/<b64>`
 *         with the id base64url-encoded, unpadded.
 *       - Copilot CLI / agent-host sessions (`…/session-state/<id>/…`) use the
 *         CLI scheme: `copilotcli:/<id>`.
 *
 *     The CLI scheme is only routable while the **extension-host** Copilot CLI
 *     chat session provider is registered: VS Code exposes a chat editor for
 *     every scheme a chat session content provider claims (`chatResolver`
 *     registers `vscode-chat-session` and each provider scheme). Newer builds
 *     hand Copilot CLI chats to the **agent host** instead and leave the
 *     extension-host CLI provider *unregistered* — `copilotcli:` then has no
 *     editor, `vscode.open` falls through to a text editor, and the open fails
 *     with `Unable to resolve resource copilotcli:/<id>`. For an agent-host
 *     session the same resource is opened through VS Code's own
 *     `workbench.action.chat.openSessionInAgentsWindow` command instead, and
 *     only when *that* fails too does the caller fall back to the transcript.
 *   • **Claude Code** — the transcript is `<sessionId>.jsonl`, and the CLI
 *     reopens it with `claude --resume <sessionId>` in that project folder.
 *
 * Every other source keeps the existing "Reveal in Explorer" route: their
 * storage is private (Cursor's shared `state.vscdb`, Cline/Roo task folders,
 * …) and has no supported reopen entry point.
 *
 * Archived sessions are refused up front: ChatWizard archives a session
 * *because* the source tool no longer has it, so there is nothing to open —
 * the caller offers the archive copy instead.
 *
 * Because of that, no entry point is *offered* where the action cannot work:
 * `canOpenOriginalChat()` is the single rule the Sessions-view menu entry and
 * the reader's header link both key on (supported source, not archived, and a
 * VS Code build with the chat-session opener Copilot needs).
 */

import * as vscode from 'vscode';
import type { SessionSource } from '../types/index';
import { isNewerVersion } from '../utils/semver';

/** First VS Code release that reliably reveals a chat session via `vscode.open`. */
export const COPILOT_CHAT_DEEP_LINK_MIN_VERSION = '1.147.0';

/**
 * Sources whose conversation ChatWizard can genuinely reopen in the producing
 * tool. Everything else (Cursor's shared `state.vscdb`, Cline/Roo task folders,
 * …) has no supported entry point, so no entry point is offered for it.
 */
export const REOPENABLE_SOURCES = ['copilot', 'claude'] as const;

/** A source "Open original chat" can act on. */
export type ReopenableSource = typeof REOPENABLE_SOURCES[number];

/**
 * Context key the Sessions-view menu keys on for the **Copilot** case: the chat
 * session opener it targets does not exist on older builds, so the entry is
 * withdrawn there instead of offering a command that would only report the
 * version floor. Claude Code resumes in a terminal and needs no minimum.
 */
export const OPEN_ORIGINAL_CHAT_CONTEXT_KEY = 'chatwizard.canOpenCopilotOriginalChat';

/** True when this host can reveal a Copilot chat session through `vscode.open`. */
export function supportsCopilotOriginalChat(version: string): boolean {
    return !isNewerVersion(COPILOT_CHAT_DEEP_LINK_MIN_VERSION, version);
}

/** True for the sources ChatWizard knows how to reopen. */
export function isReopenableSource(source: SessionSource): source is ReopenableSource {
    return (REOPENABLE_SOURCES as readonly string[]).includes(source);
}

/** Local chat-session scheme (`LocalChatSessionUri.scheme`). */
export const LOCAL_CHAT_SESSION_SCHEME = 'vscode-chat-session';

/** Authority VS Code writes for local editor sessions (`localChatSessionType`). */
export const LOCAL_CHAT_SESSION_AUTHORITY = 'local';

/** Scheme Copilot Chat registers for Copilot CLI sessions (`copilotcli:/<id>`). */
export const COPILOT_CLI_SCHEME = 'copilotcli';

/**
 * VS Code command that opens a chat session resource in the Agents Window.
 *
 * The route for agent-host sessions: with the extension-host Copilot CLI chat
 * session provider unregistered (the default on newer builds), `copilotcli:`
 * has no chat editor at all and `vscode.open` fails, while the Agents Window
 * resolves the very same `copilotcli:/<id>` resource out of its session list.
 * Older builds simply reject the (unknown) command, so it is only ever used as
 * a fallback.
 */
export const AGENTS_WINDOW_OPEN_SESSION_COMMAND = 'workbench.action.chat.openSessionInAgentsWindow';

/** The parts of a `Session` / `SessionSummary` this feature needs. */
export interface OriginalChatRef {
    id: string;
    source: SessionSource;
    title?: string;
    filePath?: string;
    workspacePath?: string;
    archived?: boolean;
    userArchived?: boolean;
}

export type OpenOriginalChatOutcome =
    | { status: 'opened'; target: string }
    | { status: 'unsupported-source'; source: SessionSource }
    | { status: 'archived' }
    | { status: 'vscode-too-old'; required: string; current: string }
    | { status: 'failed'; reason: string };

/**
 * VS Code APIs the opener needs. Kept as a parameter so the dispatch logic is
 * testable without a running workbench (`vscode.version` cannot be stubbed).
 */
export interface OriginalChatHost {
    /** `vscode.version` of the host running the extension. */
    version: string;
    /** `vscode.open` — routed through the opener service, not the editor service. */
    openResource(uri: vscode.Uri): Thenable<unknown>;
    createTerminal(options: vscode.TerminalOptions): Pick<vscode.Terminal, 'show' | 'sendText'>;
    /**
     * Opens a Copilot CLI / agent-host session resource in the Agents Window.
     *
     * Only needed when `vscode.open` cannot open `copilotcli:/<id>` because the
     * extension-host chat session provider (the one that registers that
     * scheme's editor) is not running — newer builds serve those chats from the
     * agent host. Optional so hosts without the command keep working: a missing
     * implementation just means "no fallback".
     */
    openAgentHostSession?(resource: vscode.Uri): Thenable<unknown>;
}

export const defaultOriginalChatHost: OriginalChatHost = {
    get version(): string { return vscode.version; },
    openResource: (uri) => vscode.commands.executeCommand('vscode.open', uri),
    createTerminal: (options) => vscode.window.createTerminal(options),
    openAgentHostSession: (resource) =>
        vscode.commands.executeCommand(AGENTS_WINDOW_OPEN_SESSION_COMMAND, resource),
};

/** Longest session title used in the terminal tab title. */
const MAX_TERMINAL_NAME = 40;

/** Claude Code session ids are UUID-like; anything else never reaches a shell. */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** True for Copilot CLI / agent-host sessions (`<COPILOT_HOME>/session-state/<id>/…`). */
export function isCopilotAgentHostSession(filePath: string | undefined): boolean {
    return !!filePath && /[\\/]session-state[\\/]/.test(filePath);
}

/**
 * base64url without padding — exactly what `LocalChatSessionUri.forSession`
 * writes (`encodeBase64(…, padding: false, urlSafe: true)`).
 */
export function encodeLocalSessionId(sessionId: string): string {
    return Buffer.from(sessionId, 'utf8').toString('base64url');
}

/**
 * The resource VS Code itself would use for this Copilot session: the local
 * chat-session scheme for Chat-view sessions, `copilotcli:` for CLI sessions.
 */
export function copilotSessionResource(
    session: Pick<OriginalChatRef, 'id' | 'filePath'>
): vscode.Uri {
    if (isCopilotAgentHostSession(session.filePath)) {
        return vscode.Uri.from({ scheme: COPILOT_CLI_SCHEME, path: '/' + session.id });
    }
    return vscode.Uri.from({
        scheme: LOCAL_CHAT_SESSION_SCHEME,
        authority: LOCAL_CHAT_SESSION_AUTHORITY,
        path: '/' + encodeLocalSessionId(session.id),
    });
}

/**
 * Shell command that resumes a Claude Code transcript, or `undefined` when the
 * id is not safe to hand to a shell (an id read from a file is untrusted input).
 */
export function claudeResumeCommand(sessionId: string): string | undefined {
    return SAFE_SESSION_ID.test(sessionId) ? `claude --resume ${sessionId}` : undefined;
}

/** Terminal tab title for a Claude Code resume ("Claude Code: Add retry to…"). */
export function claudeTerminalName(session: Pick<OriginalChatRef, 'title' | 'id'>): string {
    const title = (session.title ?? '').replace(/[\r\n\t]+/g, ' ').trim();
    const label = title.length > 0 ? title : session.id;
    const trimmed = label.length > MAX_TERMINAL_NAME
        ? label.slice(0, MAX_TERMINAL_NAME - 1) + '…'
        : label;
    return `Claude Code: ${trimmed}`;
}

/** Whether `dirPath` still exists and is a directory (best effort). */
async function isDirectory(dirPath: string): Promise<boolean> {
    try {
        const stat = await vscode.workspace.fs.stat(vscode.Uri.file(dirPath));
        return stat.type === vscode.FileType.Directory;
    } catch {
        return false;
    }
}

/**
 * Whether "Open original chat" can actually do something for this session on
 * this host — the **one** rule behind every entry point (Sessions-view context
 * menu, reader header link, direct command call).
 *
 * A chat is reopenable only when the source tool still has it (an archived
 * session's origin is gone, that is why it was archived), the source publishes
 * an entry point ChatWizard can drive, and — for Copilot — the running VS Code
 * has the chat-session opener the deep link relies on. Offering the action
 * anywhere else would only end in "not really supported", so it is not offered.
 */
export function canOpenOriginalChat(
    session: Pick<OriginalChatRef, 'source' | 'archived' | 'userArchived'>,
    version: string,
): boolean {
    if (session.archived || session.userArchived) { return false; }
    if (session.source === 'copilot') { return supportsCopilotOriginalChat(version); }
    return session.source === 'claude';
}

function describeError(err: unknown): string {
    if (err instanceof Error) { return err.message; }
    const text = String(err ?? '').trim();
    return text.length > 0 ? text : 'unknown error';
}

/**
 * Open `session` in the tool that produced it.
 *
 * Never throws: every failure is reported as an outcome so the caller owns the
 * user-facing message and the fallback.
 */
export async function openOriginalChat(
    session: OriginalChatRef,
    host: OriginalChatHost = defaultOriginalChatHost,
): Promise<OpenOriginalChatOutcome> {
    if (session.archived || session.userArchived) {
        return { status: 'archived' };
    }

    if (session.source === 'copilot') {
        if (!supportsCopilotOriginalChat(host.version)) {
            return {
                status: 'vscode-too-old',
                required: COPILOT_CHAT_DEEP_LINK_MIN_VERSION,
                current: host.version,
            };
        }
        const resource = copilotSessionResource(session);
        try {
            await host.openResource(resource);
            return { status: 'opened', target: resource.toString() };
        } catch (err) {
            // `copilotcli:` has an editor only while the extension-host CLI chat
            // session provider is registered. Agent-host builds do not register
            // it, so `vscode.open` falls through to the text editor and the file
            // service answers `Unable to resolve resource copilotcli:/<id>`. The
            // same resource is a first-class session for the Agents Window, so
            // try that before reporting a failure.
            const deepLinkFailure = describeError(err);
            const agentHost = isCopilotAgentHostSession(session.filePath);
            if (!agentHost || !host.openAgentHostSession) {
                return { status: 'failed', reason: deepLinkFailure };
            }
            try {
                await host.openAgentHostSession(resource);
                return {
                    status: 'opened',
                    target: `${AGENTS_WINDOW_OPEN_SESSION_COMMAND} ${resource.toString()}`,
                };
            } catch (fallbackErr) {
                return {
                    status: 'failed',
                    reason: `${deepLinkFailure}; ${AGENTS_WINDOW_OPEN_SESSION_COMMAND} also failed (${describeError(fallbackErr)})`,
                };
            }
        }
    }

    if (session.source === 'claude') {
        const command = claudeResumeCommand(session.id);
        if (!command) {
            return { status: 'failed', reason: `"${session.id}" is not a Claude Code session id.` };
        }
        // Claude Code resolves transcripts per project folder, so the resume
        // has to run where the chat happened — when that folder still exists.
        const cwd = session.workspacePath && await isDirectory(session.workspacePath)
            ? session.workspacePath
            : undefined;
        const terminal = host.createTerminal({ name: claudeTerminalName(session), cwd });
        terminal.show();
        terminal.sendText(command, true);
        return { status: 'opened', target: command };
    }

    return { status: 'unsupported-source', source: session.source };
}
