// src/views/sessionEntities.ts
// Pure helpers backing the two entity dropdowns in the session reader:
//   1st dropdown — entity type (Files, Tools, Languages, Pull Requests, …),
//                  sorted alphabetically
//   2nd dropdown — entity values of the selected type, sorted
//
// The grouping happens in the extension host (not the webview) so it is unit-testable
// and the webview only has to build <option> elements from an already-sorted payload.
//
// Semantic entities produced by the LLM pass are stored as `[type] value`
// (e.g. `[tool] Docker`, `[language] TypeScript`). They are split into one group
// per sub-type and the `[type]` marker is stripped from the values, so neither the
// dropdown nor the search it triggers ever sees the marker.
//
// Pull requests are the one structured type: each value carries the URL of the
// PR on its platform, so the reader can show a clickable reference next to the
// dropdowns (`EntityTypeGroup.urls`).
//
// Every value offered by the dropdowns must be findable in the transcript: the
// LLM is not allowed to add a group to the row only to send the reader into
// "No matches". `buildEntityTypeGroups` therefore takes the rendered transcript
// text and drops semantic / pull-request values that do not occur in it, and the
// reader searches a picked value as a whole entity (see `buildEntityTermRegex`).

import type { ExtractedEntities, PullRequestEntity } from '../types/index';

/** Field name of a regex-extracted entity type in `ExtractedEntities`. */
export type EntityTypeKey = 'filePaths' | 'functionNames' | 'errors' | 'decisions' | 'uris';

/** One entry of the first (entity type) dropdown plus its (sorted) second-dropdown values. */
export interface EntityTypeGroup {
    /** Stable identifier — `ExtractedEntities` field, or `semantic:<type>` for LLM sub-types. */
    key: string;
    /** Human-readable type label shown in the first dropdown (e.g. `Files`, `Tools`). */
    label: string;
    /** Entity values of this type — de-duplicated, sorted, never empty. */
    items: string[];
    /**
     * Value → URL for entity types whose values link somewhere (pull requests).
     * Absent when no value of the group has a known URL; values missing from the
     * map are simply not clickable.
     */
    urls?: Record<string, string>;
    /**
     * Value → alternative search terms for entity types whose value can appear
     * in the transcript under another spelling (a PR is `#123` in prose but
     * `…/pull/123` in a link). The reader searches the value first and only
     * tries these terms when that search finds nothing. Absent when the value
     * has no alternates.
     */
    searchTerms?: Record<string, string[]>;
}

/** Group label of the pull-request entity type. */
export const PULL_REQUEST_GROUP_LABEL = 'Pull Requests';

/** Stable group key of the pull-request entity type. */
export const PULL_REQUEST_GROUP_KEY = 'pullRequests';

/** Regex-extracted entity types, in declaration order (the final list is sorted by label). */
export const ENTITY_TYPE_DEFS: ReadonlyArray<{ key: EntityTypeKey; label: string }> = [
    { key: 'filePaths',     label: 'Files' },
    { key: 'functionNames', label: 'Functions' },
    { key: 'errors',        label: 'Errors' },
    { key: 'decisions',     label: 'Decisions' },
    { key: 'uris',          label: 'Uris' },
];

/**
 * Display labels for the `[type] value` prefixes written by `entityLlmExtractor`
 * (`[framework] React`, `[api] GraphQL`, `[concept] …`, `[tool] …`, `[language] …`).
 * Plural forms are accepted too, so values written by other extractors or by
 * older versions group correctly instead of producing a duplicate type.
 */
const SEMANTIC_TYPE_LABELS: Readonly<Record<string, string>> = {
    api:        'APIs',
    apis:       'APIs',
    framework:  'Frameworks',
    frameworks: 'Frameworks',
    library:    'Libraries',
    libraries:  'Libraries',
    concept:    'Concepts',
    concepts:   'Concepts',
    tool:       'Tools',
    tools:      'Tools',
    language:   'Languages',
    languages:  'Languages',
    protocol:   'Protocols',
    protocols:  'Protocols',
};

/** Group label used for semantic values that carry no `[type]` prefix. */
export const DEFAULT_SEMANTIC_LABEL = 'Concepts';

/** Matches a leading `[type]` marker — e.g. `[tool] Docker` → type `tool`, value `Docker`. */
const SEMANTIC_PREFIX_RE = /^\s*\[([A-Za-z][\w .+-]{0,29})\]\s*/;

/**
 * URL path segments that introduce a PR number, one per supported platform:
 * GitHub `/pull/`, Bitbucket `/pull-requests/`, GitLab `/-/merge_requests/`,
 * Azure DevOps `/pullrequest/`. Longest first so `/pull/` never claims a
 * Bitbucket path by accident.
 */
const PULL_REQUEST_URL_PREFIXES = ['/pull-requests/', '/merge_requests/', '/pullrequest/', '/pull/'] as const;

/**
 * Alternative spellings the reader searches when the dropdown value (`#123`)
 * does not occur in the transcript.
 *
 * A PR is frequently present only as its platform URL — `#123` never appears in
 * prose — so the path suffix of the known URL (`/pull/123`, `/merge_requests/123`,
 * …) is the one term guaranteed to be in the conversation. Returns `[]` when no
 * PR URL is known: without a link the `#123` spelling is the only one possible.
 */
export function buildPullRequestSearchTerms(pullRequest: PullRequestEntity): string[] {
    if (!pullRequest?.url) { return []; }

    for (const prefix of PULL_REQUEST_URL_PREFIXES) {
        if (pullRequest.url.includes(prefix)) {
            return [`${prefix}${pullRequest.number}`];
        }
    }
    return [];
}

/** A semantic entity split into its optional `[type]` marker and its bare value. */
export interface SemanticValue {
    /** Lower-cased `[type]` marker, or `null` when the value had no prefix. */
    type: string | null;
    /** The entity itself, with the marker (and surrounding whitespace) removed. */
    value: string;
}

/**
 * Splits a semantic entity into its `[type]` marker and its bare value —
 * e.g. `[tool] Docker` → `{ type: 'tool', value: 'Docker' }`.
 *
 * Values without a marker (or with malformed brackets) are returned untouched
 * under the default `Concepts` type, so nothing is dropped.
 */
export function parseSemanticValue(raw: string): SemanticValue {
    if (typeof raw !== 'string') { return { type: null, value: '' }; }

    const match = SEMANTIC_PREFIX_RE.exec(raw);
    if (!match) { return { type: null, value: raw.trim() }; }

    const type = match[1].trim().toLowerCase();
    return {
        type: type === '' ? null : type,
        value: raw.slice(match[0].length).trim(),
    };
}

/** `library` → `Libraries`, `protocol` → `Protocols`, `concepts` → `Concepts`. */
function pluralize(word: string): string {
    if (word.endsWith('s')) { return word; }             // already plural (or "status" — good enough)
    if (/[^aeiou]y$/i.test(word)) { return word.slice(0, -1) + 'ies'; }
    return word + 's';
}

/** Upper-cases the first character, leaving the rest untouched. */
function capitalize(word: string): string {
    return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * Maps a `[type]` marker to the label shown in the first dropdown:
 * known LLM types use their fixed label (`tool` → `Tools`), unknown types get a
 * title-cased plural label (`database` → `Databases`), and missing markers fall
 * back to `Concepts`.
 */
export function semanticTypeLabel(type?: string | null): string {
    const normalized = (type ?? '').trim().toLowerCase();
    if (normalized === '') { return DEFAULT_SEMANTIC_LABEL; }

    const known = SEMANTIC_TYPE_LABELS[normalized];
    if (known) { return known; }

    return capitalize(pluralize(normalized));
}


/**
 * Alphabetical comparison that is case-insensitive, with a deterministic
 * case-sensitive tie-breaker so equal words keep a stable order everywhere.
 */
export function compareAlphabetically(a: string, b: string): number {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    if (la < lb) { return -1; }
    if (la > lb) { return 1; }
    if (a < b) { return -1; }
    if (a > b) { return 1; }
    return 0;
}

/**
 * Trims, drops empty entries and de-duplicates values case-insensitively
 * (keeping the first spelling seen), then sorts them alphabetically.
 */
export function normalizeEntityValues(values: readonly string[] | undefined | null): string[] {
    if (!values || values.length === 0) { return []; }

    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of values) {
        if (typeof raw !== 'string') { continue; }
        const value = raw.trim();
        if (value === '') { continue; }
        const key = value.toLowerCase();
        if (seen.has(key)) { continue; }
        seen.add(key);
        result.push(value);
    }
    return result.sort(compareAlphabetically);
}

/** One "word" character — the boundary unit shared with the reader's search. */
const WORD_CHAR_RE = /\w/;

/** Escapes a value so it matches literally inside a `RegExp`. */
function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds the case-insensitive regex that matches an entity value as the entity
 * itself rather than as part of a longer word.
 *
 * Picking `Go` used to jump through every "going", "mongo" or "django" in the
 * chat, because the reader searched the raw value as a substring. A plain `\b`
 * is not the fix: it cannot match values that start or end with a non-word
 * character (`C#`, `#12`, `.NET`), since `#`, `.` and `+` are not word
 * characters. So a boundary is required only on an end that is a word
 * character, and the value is otherwise matched literally. The reader carries
 * the same rule in its `entityRxSource()` helper, which is what actually runs
 * inside the webview.
 */
export function buildEntityTermRegex(term: string): RegExp {
    const value = term.trim();
    if (value === '') { return /(?!)/; } // never matches an empty value

    const source = escapeRegExp(value);
    const left   = WORD_CHAR_RE.test(source.charAt(0)) ? String.raw`(?<!\w)` : '';
    const right  = WORD_CHAR_RE.test(source.charAt(source.length - 1)) ? String.raw`(?!\w)` : '';
    return new RegExp(left + source + right, 'i');
}

/**
 * True when `value` occurs in `text` as that whole entity value
 * (case-insensitive) — `Go` matches "run `go build`" but not "going", `C#`
 * matches "the C# project", `#12` does not match "#123".
 */
export function entityValueOccursInText(value: string, text: string): boolean {
    if (!value || !text) { return false; }
    return buildEntityTermRegex(value).test(text);
}

/** Mutable accumulator used while grouping — normalized/sorted at the end. */
interface MutableEntityGroup {
    key: string;
    label: string;
    values: string[];
}

/** Adds values to the group with the same label, or creates it when missing. */
function addValues(
    groups: Map<string, MutableEntityGroup>,
    label: string,
    key: string,
    values: readonly string[],
): void {
    if (values.length === 0) { return; }

    const dedupeKey = label.toLowerCase();
    const existing = groups.get(dedupeKey);
    if (existing) {
        existing.values.push(...values);
        return;
    }
    groups.set(dedupeKey, { key, label, values: [...values] });
}

/**
 * Builds the `Pull Requests` group from the PRs the extractor identified.
 *
 * Values are the PR numbers the reader searches for (`#123`), ordered by
 * number — ascending, so the dropdown reads like a PR list rather than like an
 * alphabetical one (`#1`, `#10`, `#2`). When two repositories in the same
 * session share a number, the repository is prepended to *both* labels
 * (`owner/repo#123`) so the two entries stay distinguishable in the dropdown
 * (and in the search they trigger).
 *
 * `urls` maps each label to its platform URL, which is what makes the picked
 * reference clickable in the reader.
 *
 * Returns `undefined` when the session references no PR.
 */
export function buildPullRequestGroup(
    pullRequests?: readonly PullRequestEntity[] | null,
): EntityTypeGroup | undefined {
    if (!pullRequests || pullRequests.length === 0) { return undefined; }

    // One record per (repo, number): persisted metadata may predate the
    // extractor's own de-duplication, and a record with a URL beats one without.
    const byKey = new Map<string, PullRequestEntity>();
    for (const pullRequest of pullRequests) {
        if (!pullRequest || typeof pullRequest.number !== 'number') { continue; }
        if (!Number.isFinite(pullRequest.number) || pullRequest.number <= 0) { continue; }

        const key = `${pullRequest.number}@${(pullRequest.repo ?? '').toLowerCase()}`;
        const existing = byKey.get(key);
        if (!existing || (!existing.url && pullRequest.url)) {
            byKey.set(key, pullRequest);
        }
    }

    const sorted = Array.from(byKey.values())
        .sort((a, b) => a.number - b.number || compareAlphabetically(a.repo ?? '', b.repo ?? ''));
    if (sorted.length === 0) { return undefined; }

    // A number used by more than one repository needs the repository in its label.
    const numberCounts = new Map<number, number>();
    for (const pullRequest of sorted) {
        numberCounts.set(pullRequest.number, (numberCounts.get(pullRequest.number) ?? 0) + 1);
    }

    const items: string[] = [];
    const urls: Record<string, string> = {};
    const searchTerms: Record<string, string[]> = {};
    const seenLabels = new Set<string>();

    for (const pullRequest of sorted) {
        const collides = (numberCounts.get(pullRequest.number) ?? 0) > 1;
        const label = collides && pullRequest.repo
            ? `${pullRequest.repo}#${pullRequest.number}`
            : `#${pullRequest.number}`;
        if (seenLabels.has(label)) { continue; }
        seenLabels.add(label);
        items.push(label);
        if (pullRequest.url) { urls[label] = pullRequest.url; }
        const terms = buildPullRequestSearchTerms(pullRequest);
        if (terms.length > 0) { searchTerms[label] = terms; }
    }

    if (items.length === 0) { return undefined; }

    const group: EntityTypeGroup = {
        key: PULL_REQUEST_GROUP_KEY,
        label: PULL_REQUEST_GROUP_LABEL,
        items,
    };
    if (Object.keys(urls).length > 0) { group.urls = urls; }
    if (Object.keys(searchTerms).length > 0) { group.searchTerms = searchTerms; }
    return group;
}

/**
 * Drops the values of a group the reader could not find in `transcriptText`.
 *
 * Only semantic values and pull requests are checked: regex entities were
 * extracted from that same text, so they are always searchable. A PR counts as
 * found when either its `#123` label or one of its alternative search terms
 * (the URL path suffix) occurs in the chat. Groups left without values are
 * dropped, and `urls` / `searchTerms` entries of removed values are pruned so
 * the payload sent to the webview stays exact.
 */
function dropUnsearchableValues(
    groups: EntityTypeGroup[],
    transcriptText: string,
    pullRequestSearchTerms?: Record<string, string[]>,
): EntityTypeGroup[] {
    const occurs = (value: string): boolean => entityValueOccursInText(value, transcriptText);
    const kept: EntityTypeGroup[] = [];

    for (const group of groups) {
        const isPullRequest = group.key === PULL_REQUEST_GROUP_KEY;
        const isSemantic    = group.key.startsWith('semantic:');
        if (!isPullRequest && !isSemantic) { kept.push(group); continue; }

        group.items = group.items.filter(item =>
            occurs(item) || (isPullRequest && (pullRequestSearchTerms?.[item] ?? []).some(term => occurs(term))),
        );
        if (group.items.length === 0) { continue; }

        const remaining = new Set(group.items);
        if (group.urls) {
            for (const key of Object.keys(group.urls)) {
                if (!remaining.has(key)) { delete group.urls[key]; }
            }
            if (Object.keys(group.urls).length === 0) { delete group.urls; }
        }
        if (group.searchTerms) {
            for (const key of Object.keys(group.searchTerms)) {
                if (!remaining.has(key)) { delete group.searchTerms[key]; }
            }
            if (Object.keys(group.searchTerms).length === 0) { delete group.searchTerms; }
        }
        kept.push(group);
    }

    return kept;
}

/**
 * Builds the dropdown model: only entity types that actually have values,
 * sorted alphabetically by label, each with sorted values.
 *
 * Semantic entities (`[type] value`) are split into one group per sub-type —
 * `[tool] Docker` joins `Tools`, `[language] TypeScript` joins `Languages`, …
 * — and the `[type]` marker is stripped from the value, so the dropdown (and the
 * search it triggers) only ever contains the entity itself. Unprefixed semantic
 * values keep falling back to `Concepts`.
 *
 * `Pull Requests` is built from structured PR entities (`entities.pullRequests`)
 * and is the only group carrying `urls`, so picking one can offer a clickable
 * reference to the PR platform. Its values keep their numeric order, and it
 * carries `searchTerms` so a PR that appears only as a URL is still found.
 *
 * When `transcriptText` is given (the title plus the turns the reader renders),
 * semantic and pull-request values that do not occur in it are dropped: the
 * dropdown's one job is to search the chat, and an LLM-named value the
 * transcript never spells out used to be listed only to land on "No matches"
 * (a hallucinated `Languages → C#` was the visible symptom). Matching uses the
 * same whole-value boundaries as the reader's search, so `Go` survives when
 * the chat says "`go build`" but not when it only says "going". Structured
 * regex entities are always kept — they were extracted from that very text.
 *
 * Returns `[]` when there is nothing to show.
 */
export function buildEntityTypeGroups(
    entities?: ExtractedEntities | null,
    transcriptText?: string | null,
): EntityTypeGroup[] {
    if (!entities) { return []; }

    const groups = new Map<string, MutableEntityGroup>();

    // 0. Pull requests — structured values whose labels carry a platform URL.
    const pullRequestGroup = buildPullRequestGroup(entities.pullRequests);
    if (pullRequestGroup) {
        groups.set(PULL_REQUEST_GROUP_LABEL.toLowerCase(), {
            key: pullRequestGroup.key,
            label: pullRequestGroup.label,
            values: [...pullRequestGroup.items],
        });
    }

    // 1. Regex-extracted entities (Files, Functions, Errors, Decisions, Uris)
    for (const def of ENTITY_TYPE_DEFS) {
        addValues(groups, def.label, def.key, normalizeEntityValues(entities[def.key]));
    }

    // 2. Semantic entities — one bucket per `[type]` sub-type, marker stripped
    const semanticBuckets = new Map<string, MutableEntityGroup>();
    for (const raw of entities.semantic ?? []) {
        if (typeof raw !== 'string') { continue; }

        const parsed = parseSemanticValue(raw);
        if (parsed.value === '') { continue; }

        const label = semanticTypeLabel(parsed.type);
        const bucketKey = label.toLowerCase();
        const bucket = semanticBuckets.get(bucketKey);
        if (bucket) {
            bucket.values.push(parsed.value);
        } else {
            semanticBuckets.set(bucketKey, {
                key: `semantic:${parsed.type ?? 'concept'}`,
                label,
                values: [parsed.value],
            });
        }
    }
    for (const bucket of semanticBuckets.values()) {
        addValues(groups, bucket.label, bucket.key, bucket.values);
    }

    const result: EntityTypeGroup[] = Array.from(groups.values())
        .map(group => ({
            key: group.key,
            label: group.label,
            items: normalizeEntityValues(group.values),
        }))
        .filter(group => group.items.length > 0)
        .sort((a, b) => compareAlphabetically(a.label, b.label));

    // Pull requests keep their numeric order and their platform URLs instead of
    // the alphabetical order every other group uses (`#2` before `#10`).
    if (pullRequestGroup) {
        const target = result.find(group => group.label === pullRequestGroup.label);
        if (target) {
            const pullRequestItems = new Set(pullRequestGroup.items.map(item => item.toLowerCase()));
            target.items = [
                ...pullRequestGroup.items,
                ...target.items.filter(item => !pullRequestItems.has(item.toLowerCase())),
            ];

            if (pullRequestGroup.urls) {
                const urls: Record<string, string> = {};
                for (const item of target.items) {
                    const url = pullRequestGroup.urls[item];
                    if (url) { urls[item] = url; }
                }
                if (Object.keys(urls).length > 0) { target.urls = urls; }
            }

            // A PR that only appears as a URL is still reachable: the reader
            // falls back to the URL's path suffix when `#123` is not found.
            if (pullRequestGroup.searchTerms) {
                const searchTerms: Record<string, string[]> = {};
                for (const item of target.items) {
                    const terms = pullRequestGroup.searchTerms[item];
                    if (terms) { searchTerms[item] = terms; }
                }
                if (Object.keys(searchTerms).length > 0) { target.searchTerms = searchTerms; }
            }
        }
    }

    // Only values the reader can actually find are offered (see the JSDoc):
    // the subtitle/dropdown is a search shortcut, not an inventory.
    if (typeof transcriptText === 'string') {
        return dropUnsearchableValues(result, transcriptText, pullRequestGroup?.searchTerms);
    }

    return result;
}
