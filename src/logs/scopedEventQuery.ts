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

/**
 * Rows requested per store round-trip.
 *
 * One full request is the common case (`limit` is at most the store's own row
 * cap), so a section normally needs a single query; the paging loop only runs
 * on when the budget is still unfilled after a full page — e.g. a Diff Explorer
 * page made mostly of `patch` file operations it does not render.
 */
export const DEFAULT_SCOPED_EVENT_PAGE_SIZE = MAX_EVENTS_PER_QUERY;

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
    /** Rows per round-trip (defaults to `DEFAULT_SCOPED_EVENT_PAGE_SIZE`). */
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
    const requestedPageSize = Math.floor(query.pageSize ?? DEFAULT_SCOPED_EVENT_PAGE_SIZE);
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
