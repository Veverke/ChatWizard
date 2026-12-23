// src/views/entityFacets.ts
// History-level entity facets — "which chats mention this file / PR / error?".
//
// The reader's Entities row (./sessionEntities.ts) is scoped to one saved chat:
// it answers "where in this conversation?". These facets are the same idea at
// the whole-history level, so the Sessions view can be narrowed to the chats
// that mention a specific artifact — the `Chat Wizard: Filter by Entity…`
// command, its criterion inside `Filter Sessions…`, and the reader's
// "all chats" action all read from here.
//
// Only entity types that (a) name a concrete artifact, (b) are extracted
// deterministically for every session and (c) have no better home elsewhere are
// offered:
//
//   Files          `entities.filePaths`     — the file a chat was about
//   Pull Requests  `entities.pullRequests`  — structured, carries its URL
//   Errors         `entities.errors`        — grouped by short identity
//
// Deliberately excluded, and the reasons are not cosmetic:
//
//   Languages / Frameworks / APIs / Concepts / Tools — LLM-only, so coverage is
//     uneven (`extractEntitiesSmart` falls back to regex when the LM API is
//     away) and the type vocabulary is unbounded; a facet built on them would
//     silently omit chats. Languages is also already a Code Blocks grouping.
//   Function names — an order of magnitude more values per chat than the rest
//     combined, with a low-signal tail that full-text search already covers.
//   Decisions and Uris — phrases and noise, not identities.
//
// Everything here is a pure function over already-extracted metadata, so the
// model is unit-testable and the host only has to feed it a `SessionIndex`.

import type { ExtractedEntities, PullRequestEntity } from '../types/index';
import type { SessionIndex } from '../index/sessionIndex';
import { buildPullRequestSearchTerms, compareAlphabetically } from './sessionEntities';
import { cheapNormalisePath } from '../utils/pathNormaliser';

// ─── Types ────────────────────────────────────────────────────────────────────

/** The entity types offered at whole-history level. */
export type EntityFacetType = 'files' | 'pullRequests' | 'errors';

/** One entry of the first (`Entity type`) picker. */
export interface EntityFacetTypeDef {
    key: EntityFacetType;
    /** Human-readable label (`Files`, `Pull Requests`, `Errors`). */
    label: string;
    /** Codicon prefix used by the picker / command title. */
    icon: string;
    /** One-line explanation shown under the picker row. */
    description: string;
}

/**
 * The facet types, in picker order.
 *
 * Unlike the reader's dropdowns (sorted alphabetically), this order is
 * deliberate: the two types that identify a chat best come first, and Errors
 * — the widest net — last.
 */
export const ENTITY_FACET_TYPES: readonly EntityFacetTypeDef[] = [
    {
        key: 'files',
        label: 'Files',
        icon: '$(file-code)',
        description: 'Source files the chat mentions.',
    },
    {
        key: 'pullRequests',
        label: 'Pull Requests',
        icon: '$(git-pull-request)',
        description: 'PRs / MRs the chat references (GitHub, GitLab, Bitbucket, Azure DevOps).',
    },
    {
        key: 'errors',
        label: 'Errors',
        icon: '$(error)',
        description: 'Error names, codes and HTTP statuses the chat hit.',
    },
];

/** `files` → `Files`, `pullRequests` → `Pull Requests`, … */
export function entityFacetLabel(type: EntityFacetType): string {
    const def = ENTITY_FACET_TYPES.find(candidate => candidate.key === type);
    return def ? def.label : type;
}

/**
 * One value of a facet — e.g. `src/auth.ts`, `#123` or `TypeError` — plus the
 * sessions that mention it.
 */
export interface EntityFacetValue {
    /** What the picker shows and what the filter summary reports. */
    label: string;
    /**
     * Normalised comparison key: lower-cased, whitespace-collapsed, `/`
     * separators (see `normalizeFacetValue`). Two spellings of the same value
     * share a key, which is what keeps one file from becoming two entries.
     */
    key: string;
    /** Sessions that mention this value. */
    sessionIds: ReadonlySet<string>;
    /** `sessionIds.size`, precomputed — the picker shows it and sorting uses it. */
    count: number;
    /** Alternative spellings to search inside a transcript (a PR's URL path). */
    searchTerms?: readonly string[];
    /** Platform page of the value, when it has one (pull requests). */
    url?: string;
}

/** One session's contribution to the facets — its extracted entities. */
export interface EntityFacetSource {
    sessionId: string;
    /** `ExtractedEntities.filePaths` — raw, as extracted. */
    filePaths?: readonly string[];
    /** `ExtractedEntities.errors` — raw, as extracted. */
    errors?: readonly string[];
    /** `ExtractedEntities.pullRequests` — structured. */
    pullRequests?: readonly PullRequestEntity[];
}

/** The three facets, keyed by type. */
export interface EntityFacets {
    files: EntityFacetValue[];
    pullRequests: EntityFacetValue[];
    errors: EntityFacetValue[];
}

// ─── Normalisation ────────────────────────────────────────────────────────────

/**
 * Normalises a facet value for comparison: forward slashes, collapsed
 * whitespace, case-insensitive.
 *
 * Case-insensitivity is the convention the rest of the entity code already
 * follows (`normalizeEntityValues` de-duplicates the same way), and it keeps
 * `C:/Repo/Src/Auth.ts` and `c:/repo/src/auth.ts` from splitting one file into
 * two entries. The label keeps the first spelling seen, so the picker still
 * shows the path as the chat wrote it.
 */
export function normalizeFacetValue(raw: string | undefined | null): string {
    if (typeof raw !== 'string') { return ''; }
    return raw.replace(/\\/g, '/').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Normalises what the user typed (or what a caller passed) into the same shape
 * as `EntityFacetValue.key`, dropping a leading `#` so `#123` finds the PR
 * `123@owner/repo`.
 */
export function normalizeFacetQuery(raw: string | undefined | null): string {
    return normalizeFacetValue(raw).replace(/^#+/, '');
}

/**
 * `TypeError: …` / `JsonWebTokenError` → the exception name, including the bare
 * `Error: …` / `Exception: …` form the extractor also records.
 */
const ERROR_NAMED_RE = /^\s*((?:[A-Za-z_]\w*)?(?:Error|Exception))\b/;

/** `404 Not Found` (the extractor only records statuses with a reason phrase). */
const ERROR_HTTP_RE = /^\s*(\d{3}\s+[A-Za-z][A-Za-z' /-]*?)\s*$/;

/** `ENOENT`, `SQLITE_BUSY`, `ERR_MODULE_NOT_FOUND`, `EAI_AGAIN`, … */
const ERROR_CODE_RE = /^\s*([A-Z][A-Z0-9_]{2,})\b/;

/**
 * The short identity of an extracted error — `TypeError`, `SQLITE_BUSY`,
 * `404 Not Found` — or the whole value when it has no recognisable shape.
 *
 * The extractor records error *messages* (`TypeError: Cannot read properties
 * of undefined (reading 'x')`), which are unique per incident. Grouping a
 * history-wide facet by the full message would produce thousands of one-chat
 * entries; the exception name / code / status is the part a developer actually
 * searches for. The reader keeps showing the full message — that dropdown is
 * scoped to one chat, where long values are an asset.
 */
export function shortErrorIdentity(raw: string | undefined | null): string {
    const value = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    if (!value) { return ''; }

    const http = ERROR_HTTP_RE.exec(value);
    if (http) { return http[1].trim(); }

    const named = ERROR_NAMED_RE.exec(value);
    if (named) { return named[1]; }

    const code = ERROR_CODE_RE.exec(value);
    if (code) { return code[1]; }

    return value;
}

// ─── Builders ─────────────────────────────────────────────────────────────────

/** Accumulator used while grouping; materialised by `toFacetValue`. */
interface MutableFacetValue {
    label: string;
    key: string;
    ids: Set<string>;
    url?: string;
    searchTerms?: string[];
}

/** Materialises one accumulator into the public shape. */
function toFacetValue(value: MutableFacetValue): EntityFacetValue {
    const facet: EntityFacetValue = {
        label: value.label,
        key: value.key,
        sessionIds: value.ids,
        count: value.ids.size,
    };
    if (value.url) { facet.url = value.url; }
    if (value.searchTerms && value.searchTerms.length > 0) {
        facet.searchTerms = value.searchTerms;
    }
    return facet;
}

/** Adds one session to a facet value, creating it when missing. */
function addSource(
    map: Map<string, MutableFacetValue>,
    key: string,
    label: string,
    sessionId: string,
): void {
    const existing = map.get(key);
    if (existing) {
        existing.ids.add(sessionId);
        return;
    }
    map.set(key, { label, key, ids: new Set([sessionId]) });
}

/**
 * Orders a finished facet: most-mentioned first, alphabetically inside a tie.
 *
 * This is the one place the two entity views order differently — the reader's
 * dropdown is alphabetical because it holds a handful of values, while a
 * history-wide facet holds hundreds and the popular ones are what you scroll
 * for. Alphabetical remains the tie-breaker, so the order is deterministic.
 */
function sortByPrevalence(values: EntityFacetValue[]): EntityFacetValue[] {
    return values.sort((a, b) => b.count - a.count || compareAlphabetically(a.label, b.label));
}

/**
 * Builds the `Files` facet from the extracted file paths.
 *
 * `resolveSessions` is what makes the facet *honest*: the sessions the picker
 * reports for `src/auth.ts` are the ones the filter will actually show. The
 * host passes `SessionIndex.getSummariesForFile`, i.e. the same matcher the
 * File History panel, the status bar, the CodeLens and the MCP tool use — so a
 * picked file cannot land on an empty tree, and Chronicle `importantFiles`
 * (edited files the transcript never names) are included on the same footing.
 *
 * Without a resolver (tests, callers holding only metadata) each value reports
 * the sessions whose extracted paths contain it.
 */
export function buildFileFacet(
    sources: readonly EntityFacetSource[],
    resolveSessions?: (value: string) => readonly string[],
): EntityFacetValue[] {
    const map = new Map<string, MutableFacetValue>();

    for (const source of sources) {
        for (const raw of source.filePaths ?? []) {
            if (typeof raw !== 'string') { continue; }
            const label = raw.replace(/\\/g, '/').trim();
            const key = normalizeFacetValue(label);
            if (key === '') { continue; }
            addSource(map, key, label, source.sessionId);
        }
    }

    if (resolveSessions) {
        for (const value of map.values()) {
            value.ids = new Set(resolveSessions(value.label));
        }
    }

    return sortByPrevalence(
        Array.from(map.values()).filter(value => value.ids.size > 0).map(toFacetValue),
    );
}

/**
 * Builds the `Errors` facet, grouped by `shortErrorIdentity` so every
 * `TypeError: …` variant in the history lands on one entry.
 */
export function buildErrorFacet(sources: readonly EntityFacetSource[]): EntityFacetValue[] {
    const map = new Map<string, MutableFacetValue>();

    for (const source of sources) {
        for (const raw of source.errors ?? []) {
            const identity = shortErrorIdentity(raw);
            const key = normalizeFacetValue(identity);
            if (key === '') { continue; }
            addSource(map, key, identity, source.sessionId);
        }
    }

    return sortByPrevalence(Array.from(map.values()).map(toFacetValue));
}

/** Pull request entry — keeps the number and repository the label rule needs. */
interface MutablePullRequestFacet extends MutableFacetValue {
    number: number;
    repo: string;
}

/**
 * Builds the `Pull Requests` facet.
 *
 * Values are labelled the way the reader labels them: `#123`, and
 * `owner/repo#123` for every entry whose number is used by more than one
 * repository in the history — a bare `#123` pointing at five repositories'
 * chats would be a lie rather than a shortcut.
 *
 * Each value carries its platform `url` (the picked reference is clickable)
 * and `searchTerms` (a PR that only appears as a URL is still findable when
 * the chat is opened). Entries are ordered by prevalence, then by number
 * descending so the newest PRs surface first within a tie.
 */
export function buildPullRequestFacet(sources: readonly EntityFacetSource[]): EntityFacetValue[] {
    const map = new Map<string, MutablePullRequestFacet>();

    for (const source of sources) {
        for (const pullRequest of source.pullRequests ?? []) {
            if (!pullRequest || typeof pullRequest.number !== 'number') { continue; }
            if (!Number.isFinite(pullRequest.number) || pullRequest.number <= 0) { continue; }

            const repo = (pullRequest.repo ?? '').trim();
            const key = `${pullRequest.number}@${repo.toLowerCase()}`;
            let entry = map.get(key);
            if (!entry) {
                entry = {
                    label: `#${pullRequest.number}`,
                    key,
                    ids: new Set<string>(),
                    number: pullRequest.number,
                    repo,
                };
                map.set(key, entry);
            }
            entry.ids.add(source.sessionId);
            if (!entry.url && pullRequest.url) { entry.url = pullRequest.url; }

            const terms = buildPullRequestSearchTerms(pullRequest);
            if (terms.length > 0) {
                entry.searchTerms = Array.from(new Set([...(entry.searchTerms ?? []), ...terms]));
            }
        }
    }

    // A number used by several repositories needs the repository in its label.
    const reposPerNumber = new Map<number, Set<string>>();
    for (const entry of map.values()) {
        const repos = reposPerNumber.get(entry.number) ?? new Set<string>();
        repos.add(entry.repo);
        reposPerNumber.set(entry.number, repos);
    }
    for (const entry of map.values()) {
        const repos = reposPerNumber.get(entry.number);
        if (repos && repos.size > 1 && entry.repo) {
            entry.label = `${entry.repo}#${entry.number}`;
        }
    }

    const values = Array.from(map.values()).filter(value => value.ids.size > 0);
    values.sort((a, b) =>
        b.ids.size - a.ids.size
        || b.number - a.number
        || compareAlphabetically(a.repo, b.repo));

    return values.map(toFacetValue);
}

// ─── Lookup ───────────────────────────────────────────────────────────────────

/**
 * Finds the facet values a query refers to.
 *
 * Resolution order — the first tier that matches wins:
 *  1. the normalised key (a value picked from the list, or its exact spelling);
 *  2. the normalised label (a caller passing what the picker showed);
 *  3. every value whose key or label *contains* the query — the free-text path,
 *     matching the `entityValue` semantics the MCP entity filter already uses.
 *
 * Returns `[]` when nothing matches; the caller decides whether that is an
 * "no chats mention this" message or a fall back to plain text search.
 */
export function resolveFacetValues(
    values: readonly EntityFacetValue[],
    query: string | undefined | null,
): EntityFacetValue[] {
    const normalized = normalizeFacetQuery(query);
    if (normalized === '') { return []; }

    const exact = values.filter(value => value.key === normalized);
    if (exact.length > 0) { return exact; }

    const byLabel = values.filter(value =>
        normalizeFacetValue(value.label) === normalized
        || normalizeFacetQuery(value.label) === normalized);
    if (byLabel.length > 0) { return byLabel; }

    return values.filter(value =>
        value.key.includes(normalized) || normalizeFacetValue(value.label).includes(normalized));
}

/** Union of the sessions behind a set of facet values. */
export function sessionsOfFacetValues(values: readonly EntityFacetValue[]): Set<string> {
    const sessionIds = new Set<string>();
    for (const value of values) {
        for (const id of value.sessionIds) { sessionIds.add(id); }
    }
    return sessionIds;
}

/**
 * Maps a reader entity-group key (`filePaths`, `errors`, `pullRequests`) to the
 * facet type that can answer "which other chats mention this?".
 *
 * Returns `undefined` for every type deliberately not faceted, which is how the
 * reader knows to hide its "all chats" action for Functions, Decisions, URIs
 * and the semantic sub-types.
 */
export function facetTypeOfReaderGroup(groupKey: string | undefined | null): EntityFacetType | undefined {
    switch (groupKey) {
        case 'filePaths':    return 'files';
        case 'errors':       return 'errors';
        case 'pullRequests': return 'pullRequests';
        default:             return undefined;
    }
}

// ─── Index wiring ─────────────────────────────────────────────────────────────

/**
 * Collects one facet source per session that has extracted entities.
 *
 * Sessions without a sidecar entry (not swept yet, or never opened) simply do
 * not contribute — the pickers report what has been extracted so far, which is
 * the same staleness the reader already tolerates (it re-extracts on open).
 */
export function collectEntityFacetSources(index: SessionIndex): EntityFacetSource[] {
    const sources: EntityFacetSource[] = [];
    for (const summary of index.getAllSummaries()) {
        const entities: ExtractedEntities | undefined = index.getSidecarMeta(summary.id)?.entities;
        if (!entities) { continue; }
        sources.push({
            sessionId: summary.id,
            filePaths: entities.filePaths,
            errors: entities.errors,
            pullRequests: entities.pullRequests,
        });
    }
    return sources;
}

/**
 * Builds all three facets from the index.
 *
 * `Files` resolves through `getSummariesForFile` (the one file matcher every
 * file-history surface shares), using `cheapNormalisePath` so building the
 * facet stays a pure string operation with no disk I/O per value.
 *
 * Cost is O(distinct file paths) resolver calls, each O(path depth + matches)
 * against the already-built `_fileHistoryIndex`. That is why this runs on
 * demand — when the picker opens or the reader asks for one entity — instead of
 * eagerly on every index change. Memoise here if a caller ever needs it hot.
 */
export function buildEntityFacets(index: SessionIndex): EntityFacets {
    const sources = collectEntityFacetSources(index);
    return {
        files: buildFileFacet(
            sources,
            value => index.getSummariesForFile(cheapNormalisePath(value)).map(summary => summary.id),
        ),
        pullRequests: buildPullRequestFacet(sources),
        errors: buildErrorFacet(sources),
    };
}




