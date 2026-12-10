/**
 * src/parsers/fullReparse.ts
 *
 * Re-reading a **capped** transcript in full.
 *
 * Some sources are parsed against a read budget (Copilot's agent host reads at
 * most 50 MB / 50 000 events of `events.jsonl`), because an agent session logs
 * every tool event and a routinely sized transcript would otherwise cost a full
 * replay on every startup. The chat then holds only the *head* of the
 * conversation and is flagged ✂ in the Sessions view.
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

import * as path from 'path';
import { Session } from '../types/index';
import { parseCopilotAgentSession } from './copilotAgent';

/** True for a session this module knows how to re-read in full. */
export function canReparseInFull(session: Session): boolean {
    return session.source === 'copilot'
        && path.basename(session.filePath) === 'events.jsonl';
}

/**
 * Re-parses a capped session with the parser's read budget lifted.
 *
 * Returns `undefined` — never throws — when the source cannot be re-read
 * (unreadable file, a source with no budgeted parser, or a transcript that came
 * back empty), so a caller can leave the reader exactly as it was.
 *
 * @param session The indexed session (`session.filePath` locates the source).
 */
export function reparseSessionInFull(session: Session): Session | undefined {
    if (!canReparseInFull(session)) { return undefined; }

    try {
        const result = parseCopilotAgentSession(
            path.dirname(session.filePath),
            session.workspaceId,
            { fullRead: true }
        );
        if (result.session.messages.length === 0) { return undefined; }
        if (result.session.createdAt === new Date(0).toISOString()) { return undefined; }
        return result.session;
    } catch {
        return undefined;
    }
}
