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
 */

import * as vscode from 'vscode';
import type { SessionSource } from '../types/index';
import { isNewerVersion } from '../utils/semver';

/** First VS Code release that reliably reveals a chat session via `vscode.open`. */
export const COPILOT_CHAT_DEEP_LINK_MIN_VERSION = '1.147.0';

/** Local chat-session scheme (`LocalChatSessionUri.scheme`). */
export const LOCAL_CHAT_SESSION_SCHEME = 'vscode-chat-session';

/** Authority VS Code writes for local editor sessions (`localChatSessionType`). */
export const LOCAL_CHAT_SESSION_AUTHORITY = 'local';

/** Scheme Copilot Chat registers for Copilot CLI sessions (`copilotcli:/<id>`). */
export const COPILOT_CLI_SCHEME = 'copilotcli';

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
}

export const defaultOriginalChatHost: OriginalChatHost = {
    get version(): string { return vscode.version; },
    openResource: (uri) => vscode.commands.executeCommand('vscode.open', uri),
    createTerminal: (options) => vscode.window.createTerminal(options),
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
        if (isNewerVersion(COPILOT_CHAT_DEEP_LINK_MIN_VERSION, host.version)) {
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
            return { status: 'failed', reason: describeError(err) };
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
