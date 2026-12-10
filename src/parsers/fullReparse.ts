/**
 * src/parsers/fullReparse.ts
 *
 * Re-reading a **capped** transcript in full.
 *
 * Some sources are parsed against a read budget — Copilot's agent host reads at
 * most 50 MB / 50 000 events of `events.jsonl`, and the Cline parsers refuse a
 * transcript file over 50 MB or an array over 50 000 turns — because such a
 * transcript would otherwise cost a full read on every startup and on every
 * live append. The chat then holds only what the parser was willing to read and
 * is flagged ✂ in the Sessions view.
 *
 * That flag is only useful if there is a way out of it, so this module is the
 * one place that lifts the budget: given an indexed session whose transcript
 * outgrew it, re-parse the source with the budget removed and return the
 * complete session.
 *
 * Callers: the reader's "Load all messages" (`SessionWebviewPanel._reparseFull`,
 * wired in `extension.ts`). It is a deliberate, user-initiated read of one file
 * — never part of the startup or live-index path.
 */

import * as fs from 'fs';
import * as path from 'path';
import { ParseResult, Session } from '../types/index';
import { parseClineTask, parseClineV4Session } from './cline';
import { parseCopilotAgentSession } from './copilotAgent';

/** Sources that share the Cline on-disk layouts (and therefore its budgets). */
function clineFlavour(session: Session): 'cline' | 'roocode' | undefined {
    if (session.source === 'cline') { return 'cline'; }
    if (session.source === 'roocode') { return 'roocode'; }
    return undefined;
}

/** True for a session this module knows how to re-read in full. */
export function canReparseInFull(session: Session): boolean {
    if (session.source === 'copilot') {
        return path.basename(session.filePath) === 'events.jsonl';
    }
    if (!clineFlavour(session)) { return false; }
    // Both Cline layouts are directories: `tasks/<id>/api_conversation_history.json`
    // (legacy, also Roo Code) and `sessions/<id>/<id>{,.messages}.json` (4.x).
    try {
        if (!fs.statSync(session.filePath).isDirectory()) { return false; }
    } catch {
        return false;
    }
    return isLegacyClineTask(session.filePath)
        || fs.existsSync(path.join(session.filePath, `${path.basename(session.filePath)}.json`));
}

/** True when the directory is the legacy Cline/Roo Code task layout. */
function isLegacyClineTask(dir: string): boolean {
    return fs.existsSync(path.join(dir, 'api_conversation_history.json'));
}

/**
 * A re-read only counts when it actually produced a conversation: an empty
 * transcript or an epoch timestamp means the source could not be read, and the
 * caller must leave the reader exactly as it was. Flags the user set (archived,
 * user-archived) are not on disk, so they are carried over.
 */
function accept(parsed: ParseResult, original: Session): Session | undefined {
    const session = parsed.session;
    if (session.messages.length === 0) { return undefined; }
    if (session.createdAt === new Date(0).toISOString()) { return undefined; }
    return {
        ...session,
        ...(original.archived ? { archived: original.archived } : {}),
        ...(original.userArchived ? { userArchived: original.userArchived } : {}),
    };
}

/**
 * Re-parses a capped session with the parser's read budget lifted.
 *
 * Resolves to `undefined` — never throws — when the source cannot be re-read
 * (unreadable file, a source with no budgeted parser, or a transcript that came
 * back empty), so a caller can leave the reader exactly as it was.
 *
 * @param session The indexed session (`session.filePath` locates the source).
 */
export async function reparseSessionInFull(session: Session): Promise<Session | undefined> {
    if (!canReparseInFull(session)) { return undefined; }

    try {
        if (session.source === 'copilot') {
            return accept(
                parseCopilotAgentSession(
                    path.dirname(session.filePath),
                    session.workspaceId,
                    { fullRead: true }
                ),
                session
            );
        }

        const flavour = clineFlavour(session);
        if (!flavour) { return undefined; }
        const dir = session.filePath;
        const result = isLegacyClineTask(dir)
            ? await parseClineTask(dir, undefined, flavour, { fullRead: true })
            : await parseClineV4Session(dir, undefined, flavour, { fullRead: true });
        return accept(result, session);
    } catch {
        return undefined;
    }
}
