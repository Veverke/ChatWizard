/**
 * src/utils/sessionRecency.ts
 *
 * **One definition of "when was this chat last active?"** — issue #112.
 *
 * A date group ("Last Week", "Last Month", …) is only useful if the chats
 * inside it are ordered by their *activity*, and if "activity" means the same
 * thing to the bucket label, the tree, the index and the exports. It used to
 * mean three slightly different things:
 *
 *  - the date sort compared `updatedAt` as a **string** (`localeCompare`), which
 *    only agrees with time order while every producer writes the exact same ISO
 *    shape — a stamp carrying a timezone offset sorts before a UTC one that is
 *    actually *later*;
 *  - nothing used `createdAt` at all, so two chats sharing a last-turn stamp (a
 *    second of resolution, a `new Date(0)` fallback, a whole batch of sessions
 *    restored from the cache) kept whatever order the index happened to hand
 *    over — a chat that was just used could sit below an older one;
 *  - a session whose `updatedAt` could not be parsed fell into a bucket literally
 *    labelled `undefined NaN`.
 *
 * Every consumer now goes through this module: the last activity is `updatedAt`
 * (with `createdAt` as the fallback for a missing/unparsable stamp), the order is
 * that instant descending, ties are broken by the newer `createdAt`, and an exact
 * tie falls back to the id so the list is stable across refreshes.
 */

/** The two timestamps every session summary carries. */
export interface SessionRecencyFields {
    createdAt: string;
    updatedAt: string;
}

/** Recency fields plus the identity used to break an exact tie deterministically. */
export interface SessionRecencyOrderable extends SessionRecencyFields {
    id: string;
}

/**
 * Milliseconds for an ISO timestamp, or `undefined` when it is missing or
 * unparsable. `Date.parse` understands every ISO shape the parsers emit
 * (milliseconds or not, `Z` or a numeric offset), unlike string comparison.
 */
export function parseSessionTime(iso: string | undefined | null): number | undefined {
    if (!iso) { return undefined; }
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? undefined : ms;
}

/**
 * The instant a chat was last active, in milliseconds (0 when neither stamp is
 * usable, i.e. sorts as the oldest possible).
 *
 * `updatedAt` is the activity stamp; `createdAt` is only the **fallback** for a
 * session whose activity stamp is missing or unparsable. It is deliberately not
 * a floor: several parsers write `new Date()` as a creation fallback (the moment
 * the chat was *indexed*), and promoting that above a real activity stamp would
 * make an old chat look like it was used just now and move it into "This Week".
 */
export function sessionActivityTime(summary: SessionRecencyFields): number {
    return parseSessionTime(summary.updatedAt) ?? sessionCreatedTime(summary);
}

/** When the chat was created, in milliseconds (0 when unusable). */
export function sessionCreatedTime(summary: SessionRecencyFields): number {
    return parseSessionTime(summary.createdAt) ?? 0;
}

/**
 * The ISO string carrying the chat's activity instant — `updatedAt` normally,
 * `createdAt` when the activity stamp is missing or unusable.
 *
 * This is what date grouping buckets on, so a chat can never be labelled
 * `undefined NaN`, and the bucket a row is filed under always agrees with the
 * order it is drawn in.
 */
export function sessionActivityIso(summary: SessionRecencyFields): string {
    return parseSessionTime(summary.updatedAt) !== undefined
        ? summary.updatedAt
        : (summary.createdAt || summary.updatedAt);
}

/**
 * Sort comparator (**newest activity first**, i.e. the `Date ↓` direction).
 *
 * Returns a negative number when `a` belongs before `b`. Equal activity falls
 * back to the later `createdAt`, then to the id — both immutable, so the order
 * is a stable total order that the incremental summary-cache insertion can rely
 * on (see `SessionIndex._applyToSummaryCache`).
 */
export function compareSessionRecency(a: SessionRecencyOrderable, b: SessionRecencyOrderable): number {
    const byActivity = sessionActivityTime(b) - sessionActivityTime(a);
    if (byActivity !== 0) { return byActivity; }

    const byCreation = sessionCreatedTime(b) - sessionCreatedTime(a);
    if (byCreation !== 0) { return byCreation; }

    return a.id.localeCompare(b.id);
}
