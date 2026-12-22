// src/analytics/analyticsService.ts
//
// Audit HP‑4 — one shared, incremental aggregate instead of a full O(N)
// recompute in every provider on every index change.
//
// Before this service, each consumer re-derived the same numbers from the
// whole history whenever *anything* changed:
//   - the Analytics dashboard/side-bar view hydrated **every** session body
//     (`getAllSummaries().map(get)`) and re-aggregated it, and
//   - Model Usage re-walked every summary and rebuilt its nested
//     model → workspace → session maps.
// A rescan, an import or a live-chat append therefore triggered several
// independent O(N) passes over the same data. `computeAnalytics()` itself is
// cheap once the bodies are in hand; the cost was hydrating them, over and over.
//
// `AnalyticsService` owns the aggregates instead:
//   - it mirrors the index's (retention-filtered, custom-titled) summary list as
//     lightweight rows — counts and pre-computed token estimates only, no
//     message content — and patches one row per `upsert` / `remove` instead of
//     rebuilding;
//   - the content-free roll-ups (`aggregateSessionMetrics()`) are computed
//     **lazily and once per data version**, so N changes between two reads cost
//     one aggregation, and a closed panel costs nothing at all;
//   - model usage is memoized per (data version, date window);
//   - the only figure that needs message text — `topTerms` — is computed from
//     streamed bodies once per data version, not once per refresh.
//
// Numbers are unchanged by construction: the aggregation lives in
// `analyticsEngine.ts` (shared with `computeAnalytics()`), and model usage is
// still `computeModelUsage()` over the very same ordered summary list the
// provider used to pass it.
//
// Two deliberate differences, both in favour of agreeing with the rest of the
// UI: a session whose body can no longer be re-hydrated still counts (the old
// code dropped `get()`'s `undefined`), and a table's `sessionTitle` is the
// effective (sidecar `customTitle`) title - the pre-fix editor tab read the
// parsed title off a hydrated body while Model Usage already read the summary
// list, so a renamed chat left the two dashboards disagreeing.

import { ModelUsageData, Session, SessionSource, SessionSummary } from '../types/index';
import type { SessionIndex, SessionIndexEvent } from '../index/sessionIndex';
import { toSummary } from '../index/sessionIndex';
import { compareSessionRecency } from '../utils/sessionRecency';
import {
    aggregateSessionMetrics,
    AnalyticsData,
    AnalyticsRollup,
    computeTopTerms,
    SessionMetricEntry,
    SessionMetrics,
    TopTerm,
} from './analyticsEngine';
import { computeModelUsage, toDateStr } from './modelUsageEngine';

/**
 * The slice of `SessionIndex` this service needs.
 *
 * Only `getAllSummaries()` is mandatory: everything else is optional so that
 * partial test doubles keep working. The real index satisfies all of it.
 */
export interface AnalyticsSourceIndex {
    getAllSummaries(): SessionSummary[];
    /** Body source for the content-derived `topTerms` pass (HP‑2's LRU/cache). */
    get?(sessionId: string): Session | undefined;
    /** Effective title (sidecar `customTitle` applied). */
    getTitleFor?(sessionId: string): string | undefined;
    /** Retention window predicate, so an incremental row matches the cache. */
    isWithinRetention?(updatedAt: string): boolean;
    /** Bumped by every mutation — the staleness guard for the row mirror. */
    readonly version?: number;
    addTypedChangeListener?(fn: (event: SessionIndexEvent) => void): { dispose: () => void };
}

/**
 * One session's contribution, in the shape all the roll-ups need.
 *
 * Deliberately content-free: a row is built from the `SessionSummary` (which
 * already carries message counts *and* the token estimate), so maintaining it
 * costs no cache read and no tokenization.
 */
interface AggregateRow {
    summary: SessionSummary;
    /** `workspacePath ?? workspaceId` — `projectActivity`'s key. */
    projectKey: string;
    source: SessionSource;
    userMessageCount: number;
    assistantMessageCount: number;
    userTokens: number;
    assistantTokens: number;
}

/** How many times each derived result had to be (re)computed. Diagnostic hook. */
export interface AnalyticsServiceStats {
    /** Sessions currently mirrored. */
    rows: number;
    /** Full row-mirror rebuilds (a `batch`/`clear`/retention/sidecar reload). */
    rowRebuilds: number;
    /** `aggregateSessionMetrics()` passes since construction. */
    rollupBuilds: number;
    /** `topTerms` passes (the only body-reading one) since construction. */
    topTermBuilds: number;
    /** `computeModelUsage()` passes since construction. */
    modelUsageBuilds: number;
}

function toRow(summary: SessionSummary): AggregateRow {
    return {
        summary,
        projectKey: summary.workspacePath ?? summary.workspaceId,
        source: summary.source,
        userMessageCount: summary.userMessageCount ?? 0,
        assistantMessageCount: summary.assistantMessageCount ?? 0,
        userTokens: summary.userTokens ?? 0,
        assistantTokens: summary.assistantTokens ?? 0,
    };
}

function toMetrics(row: AggregateRow): SessionMetrics {
    const userMessageCount = row.userMessageCount;
    const assistantMessageCount = row.assistantMessageCount;
    const userTokens = row.userTokens;
    const assistantTokens = row.assistantTokens;
    return {
        sessionId: row.summary.id,
        sessionTitle: row.summary.title,
        sessionSource: row.summary.source,
        workspacePath: row.summary.workspacePath,
        updatedAt: row.summary.updatedAt,
        userMessageCount,
        assistantMessageCount,
        totalMessageCount: userMessageCount + assistantMessageCount,
        userTokens,
        assistantTokens,
        totalTokens: userTokens + assistantTokens,
    };
}

/**
 * Shared, incrementally maintained analytics aggregates (audit HP‑4).
 *
 * One instance per `SessionIndex`, obtained through `analyticsServiceFor()` so
 * that every surface (the Analytics editor tab, the Analytics side-bar view and
 * Model Usage) reads the same numbers from the same pass.
 */
export class AnalyticsService {
    /** Rows in `getAllSummaries()` order (the order that decides ties). */
    private _rows: AggregateRow[] = [];
    private _rowById = new Map<string, AggregateRow>();
    /** The summary array the rows mirror — its identity is the staleness signal. */
    private _list: SessionSummary[] | null = null;
    /** The `index.version` the rows already reflect. */
    private _version: number | undefined = undefined;
    /** Bumped whenever the row set changes; validates every cached result. */
    private _rowVersion = 0;

    private _rollup: { rowVersion: number; data: AnalyticsRollup } | null = null;
    private _topTerms: { rowVersion: number; data: TopTerm[] } | null = null;
    private _modelUsage: { rowVersion: number; from: string; to: string; data: ModelUsageData } | null = null;

    private _builds = { rollup: 0, topTerms: 0, modelUsage: 0, rowRebuilds: 0 };
    private readonly _subscription: { dispose: () => void } | null;

    constructor(private readonly _index: AnalyticsSourceIndex) {
        this._subscription = this._index.addTypedChangeListener?.(event => { this._onChange(event); }) ?? null;
    }

    /** Detaches from the index. The aggregates themselves hold no external resource. */
    dispose(): void {
        this._subscription?.dispose();
    }

    /** Recompute counters — the guard for "one aggregation per change, not per reader". */
    get stats(): AnalyticsServiceStats {
        return {
            rows: this._rows.length,
            rowRebuilds: this._builds.rowRebuilds,
            rollupBuilds: this._builds.rollup,
            topTermBuilds: this._builds.topTerms,
            modelUsageBuilds: this._builds.modelUsage,
        };
    }

    // ── Public results ───────────────────────────────────────────────────────

    /**
     * The Analytics dashboard payload. Identical, field for field, to
     * `computeAnalytics(summaries.map(get), countTokens, summaries)` — but the
     * counts come from summaries, so no conversation has to be loaded for them.
     */
    getAnalytics(): AnalyticsData {
        this._sync();
        const rollup = this._rollupData();
        return { ...rollup, topTerms: this._topTermData() };
    }

    /**
     * Model usage for an inclusive day window. Memoized per (data version,
     * window), so a refresh with nothing changed — a visibility toggle, a
     * repeated `ready`, a second reader — is free.
     */
    getModelUsage(from: Date, to: Date): ModelUsageData {
        this._sync();
        const fromKey = toDateStr(from);
        const toKey = toDateStr(to);
        const cached = this._modelUsage;
        if (cached && cached.rowVersion === this._rowVersion && cached.from === fromKey && cached.to === toKey) {
            return cached.data;
        }

        // Same input, same engine, same output as the provider used to compute:
        // `getAllSummaries()` is already `updatedAt`-descending and carries the
        // effective (custom) titles.
        const data = computeModelUsage(this._index.getAllSummaries(), from, to);
        this._builds.modelUsage++;
        this._modelUsage = { rowVersion: this._rowVersion, from: fromKey, to: toKey, data };
        return data;
    }

    // ── Index mirror ─────────────────────────────────────────────────────────

    /**
     * Brings the row mirror in line with the index.
     *
     * Single-session changes are applied incrementally by the typed listener, so
     * this only has to catch what that path cannot mirror one-for-one — a bulk
     * `batch`/`clear`, a sidecar or retention reload that replaced the summary
     * array, or a change that happened before the listener was attached.
     */
    private _sync(): void {
        const list = this._index.getAllSummaries();
        if (this._list === list && this._version === this._index.version) { return; }

        this._rows = [];
        this._rowById.clear();
        for (const summary of list) {
            const row = toRow(summary);
            this._rowById.set(row.summary.id, row);
            this._rows.push(row);
        }
        this._list = list;
        this._version = this._index.version;
        this._rowVersion++;
        this._builds.rowRebuilds++;
    }

    private _onChange(event: SessionIndexEvent): void {
        switch (event.type) {
            case 'upsert':
                if (event.session) { this._apply(event.session); } else { this._invalidate(); }
                break;
            case 'remove':
                this._drop(event.sessionId);
                break;
            case 'batch':
            case 'clear':
                // A bulk change replaces the derived listings wholesale; taking
                // the index's own filtered/ordered/titled list is both cheaper
                // and less error-prone than replaying thousands of rows.
                this._invalidate();
                break;
        }
    }

    /** Marks the mirror stale without touching a single row — resolved by the next read. */
    private _invalidate(): void {
        this._list = null;
        this._version = this._index.version;
        this._rowVersion++;
    }

    /** Mirrors one `upsert` — the live-chat path, so it never rebuilds the set. */
    private _apply(session: Session): void {
        const existing = this._rowById.get(session.id);
        if (existing) { this._removeRow(existing); }
        this._version = this._index.version;

        // Exactly what `_applyToSummaryCache()` does: a session outside the
        // retention window is not part of the visible set.
        const visible = this._index.isWithinRetention?.(session.updatedAt) ?? true;
        if (visible) {
            this._insertOrdered(toRow(this._effectiveSummary(session)));
        }
        this._rowVersion++;
    }

    /** Mirrors one `remove`. */
    private _drop(sessionId: string): void {
        const existing = this._rowById.get(sessionId);
        if (existing) { this._removeRow(existing); }
        this._version = this._index.version;
        this._rowVersion++;
    }

    /** The summary the index reports for this session (custom title applied). */
    private _effectiveSummary(session: Session): SessionSummary {
        const summary = toSummary(session);
        const custom = this._index.getTitleFor?.(session.id);
        return custom ? { ...summary, title: custom } : summary;
    }

    private _removeRow(row: AggregateRow): void {
        this._rowById.delete(row.summary.id);
        const at = this._rows.indexOf(row);
        if (at >= 0) { this._rows.splice(at, 1); }
    }

    /**
     * Inserts a row at its activity-descending position, with **exactly the
     * comparator the index's summary cache uses** (`compareSessionRecency`: last
     * activity, then newer creation date, then id). Sharing the comparator is
     * what keeps this mirror and `getAllSummaries()` in the same order — the
     * downstream tie-breaking compares the two.
     */
    private _insertOrdered(row: AggregateRow): void {
        const rows = this._rows;
        let lo = 0;
        let hi = rows.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (compareSessionRecency(row.summary, rows[mid].summary) < 0) { hi = mid; } else { lo = mid + 1; }
        }
        rows.splice(lo, 0, row);
        this._rowById.set(row.summary.id, row);
    }

    // ── Derived results ──────────────────────────────────────────────────────

    /** The content-free roll-ups, computed once per data version. */
    private _rollupData(): AnalyticsRollup {
        const cached = this._rollup;
        if (cached && cached.rowVersion === this._rowVersion) { return cached.data; }

        const entries: SessionMetricEntry[] = this._rows.map(row => ({
            metric: toMetrics(row),
            workspaceKey: row.projectKey,
            source: row.source,
        }));
        const data = aggregateSessionMetrics(entries);
        this._builds.rollup++;
        this._rollup = { rowVersion: this._rowVersion, data };
        return data;
    }

    /** Top terms — the one pass that reads bodies, cached per data version. */
    private _topTermData(): TopTerm[] {
        const cached = this._topTerms;
        if (cached && cached.rowVersion === this._rowVersion) { return cached.data; }

        const data = computeTopTerms(this._hydratedSessions());
        this._builds.topTerms++;
        this._topTerms = { rowVersion: this._rowVersion, data };
        return data;
    }

    /** Streams bodies through the index, so the peak stays the LRU window (HP‑2). */
    private *_hydratedSessions(): Generator<Session> {
        for (const row of this._rows) {
            const session = this._index.get?.(row.summary.id);
            if (session) { yield session; }
        }
    }
}

/** One service per index, so unrelated call sites cannot end up with two aggregates. */
const _services = new WeakMap<SessionIndex, AnalyticsService>();

/**
 * Returns the `AnalyticsService` for `index`, creating it on first use.
 *
 * Memoizing on the index (rather than handing out a new one) is what makes the
 * aggregate *shared*: the panel, the side-bar view and Model Usage all read the
 * result of one pass, no matter which of them is opened first.
 */
export function analyticsServiceFor(index: SessionIndex): AnalyticsService {
    let service = _services.get(index);
    if (!service) {
        service = new AnalyticsService(index);
        _services.set(index, service);
    }
    return service;
}
