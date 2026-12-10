/**
 * src/parsers/sessionAcceptance.ts
 *
 * One rule for "did this parse produce a session worth indexing?".
 *
 * Every collector and live handler used to answer it with
 * `messages.length === 0 || createdAt === epoch`, which silently dropped a
 * **capped** chat: when a Cline transcript is over the parser's read budget the
 * parser deliberately does not read a single turn, so the session it returns has
 * no messages — yet it is exactly the row the user needs to see, because the way
 * out of the cap is the reader's "Load all messages" on that row.
 *
 * A session carrying `Session.truncated` is therefore accepted with zero
 * messages. Everything else that came back empty is still a skip.
 */

import { Session } from '../types/index';

/**
 * True when a parse result belongs in the index.
 *
 * @param session The session a parser returned (capped or complete).
 */
export function isIndexableSession(session: Session): boolean {
    if (session.createdAt === new Date(0).toISOString()) { return false; }
    return session.messages.length > 0 || session.truncated !== undefined;
}