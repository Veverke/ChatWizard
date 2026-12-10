/**
 * src/logs/scopedEventQuery.ts
 *
 * The one way a Commands-view section reads the event store.
 *
 * Every section needs the same three things: a base query (event kinds, agent),
 * the shared view filters (search, workspace scope, failures) and a row budget
 * so a huge store cannot stall the extension host. Doing that with a single
 * `getEvents({ limit })` call is wrong in two ways:
 *
 *   1. **The cap counted the wrong rows.** `limit` was applied to the *whole*
 *      store and the filters ran afterwards, so a busy neighbouring repository
 *      (or a section-level predicate such as "diff candidates only", which
 *      discards every `patch` file operation) consumed the budget and the
 *      active workspace silently lost its older rows. The Diff Explorer showed
 *      "272 changes across 69 files" for a repository that had thousands,
 *      because the newest rows of two other repositories filled the page.
 *   2. **The scope now runs in SQL, the rest still runs here.** The workspace
 *      scope is pushed into the query (`LogEventFilter.workspacePaths`) so the
 *      cap applies to the scoped set; the remaining filters stay pure and are
 *      applied to every row this module keeps.
 *
 * The query is paged until the budget is filled with *matching* rows or the
 * store runs out — so `limit` really means "at most N rows the section shows".
 * `capped` tells the caller that older matching rows exist and were not read,
 * which the sections surface in their subtitles instead of pretending the
 * history starts there.
 */

import { LogViewFilters, matchesLogFilters } from './logFilters';
import { MAX_EVENTS_PER_QUERY } from './logEventStore';
import { LogEvent, LogEventFilter } from './types';

// Why the default page is the section's own budget
// ------------------------------------------------
// `getEvents` hydrates — JSON-parses — every row of a page *before* the
// `accept` predicate and `matchesLogFilters` run here, so a page larger than
// the section can render pays to parse rows that are discarded immediately.
// In a host profile of the shipped extension that over-fetch made up the
// majority of the per-refresh cost: a 5 000-row page feeding a 2 000-row
// section, four sections per refresh, tens of refreshes per minute.
//
// The paging loop still covers the case where a full page yields too few
// matching rows (e.g. a Diff Explorer page made mostly of `patch` file
// operations it does not render), so a smaller page costs round-trips, never
// correctness.

/**
 * Safety valve: a store that ignored `offset` would otherwise loop forever.
 * At 100 pages this is 100x the section budget, far more than any real store.
 */
const MAX_PAGES = 100;

/** Anything that can answer `getEvents` (the store or the `LogService`). */
export interface ScopedEventSource {
    getEvents(filter?: LogEventFilter): LogEvent[];
}

/** How a section wants the store read. */
export interface ScopedEventQuery {
    /** Base store filter: kinds, agent, ordering (newest first by default). */
    filter?: LogEventFilter;
    /** Shared view filters applied to every row (search, scope, failures). */
    filters?: LogViewFilters;
    /** Extra section predicate (e.g. "diff candidates only"). */
    accept?: (event: LogEvent) => boolean;
    /** Maximum number of *matching* rows to return. */
    limit: number;
    /** Rows per round-trip (defaults to the section's own `limit` — see the note above). */
    pageSize?: number;
}

/** The rows a section renders, plus whether older rows were left behind. */
export interface ScopedEventResult {
    events: LogEvent[];
    /** True when `limit` stopped the scan (older matching rows may exist). */
    capped: boolean;
}

/**
 * Read the store until `limit` matching events are collected or it runs dry.
 *
 * The workspace scope is pushed into the query when the caller's filters carry
 * one, so the store's own row cap applies to the active workspace instead of
 * the whole database; every row is then re-checked with `matchesLogFilters`
 * (same predicate the tests use) plus the optional section predicate.
 */
export function queryScopedEvents(
    source: ScopedEventSource,
    query: ScopedEventQuery
): ScopedEventResult {
    const limit = Math.max(1, Math.floor(query.limit));
    const requestedPageSize = Math.floor(query.pageSize ?? limit);
    const pageSize = Math.min(
        Math.max(1, requestedPageSize),
        MAX_EVENTS_PER_QUERY
    );

    const filters = query.filters ?? {};
    const storeFilter: LogEventFilter = {
        ...query.filter,
        workspacePaths: filters.workspacePaths,
        order: query.filter?.order ?? 'desc',
    };

    const events: LogEvent[] = [];
    let offset = 0;

    for (let page = 0; page < MAX_PAGES; page++) {
        const rows = source.getEvents({ ...storeFilter, limit: pageSize, offset });
        if (rows.length === 0) {
            return { events, capped: false };
        }

        for (let index = 0; index < rows.length; index++) {
            const row = rows[index];
            if (query.accept && !query.accept(row)) { continue; }
            if (!matchesLogFilters(row, filters)) { continue; }
            events.push(row);
            if (events.length >= limit) {
                // A short page is the store's last page, so nothing is left
                // behind; a full one may hide more rows (say so — a truncated
                // list must not look like the whole history).
                const exhausted = rows.length < pageSize && index === rows.length - 1;
                return { events, capped: !exhausted };
            }
        }

        // A short page means the store had nothing more to offer.
        if (rows.length < pageSize) {
            return { events, capped: false };
        }
        offset += rows.length;
    }

    return { events, capped: true };
}
