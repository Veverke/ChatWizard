// src/instructions/ruleKey.ts
//
// The identity of a rule *as text*, used to
//
//   - merge one rule that appears in several files into one entry with several
//     sources (Phase 1 / P1-C),
//   - publish the suppression index Phase 2 needs, so discovery cannot propose a
//     rule the user already wrote (`status: 'already-present'`).
//
// The key is a hash of the normalised token stream, never of the raw bytes:
// `- Always run the tests.` and `Always run the tests` are the same instruction,
// while `- Never run the tests` must not collide with it. Hash rather than the
// token string itself because keys end up in ids, logs and diffs.

import { sha256Hex } from './hash';

/**
 * Normalised token stream of a rule's wording.
 *
 * Lowercases, drops Markdown emphasis/list punctuation, and collapses every run
 * of whitespace — and every other punctuation mark — to a single space. Nothing
 * is stemmed or reordered: two rules are "the same" only when their words are.
 */
export function normaliseRuleText(wording: string): string {
    return wording
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(Boolean)
        .join(' ');
}

/** Short, stable key of a rule's wording (`sha256` prefix, 16 hex chars). */
export function ruleTokenKey(wording: string): string {
    return sha256Hex(normaliseRuleText(wording)).slice(0, 16);
}

/** The registry id of an ingested rule. Opaque, and stable for the same wording. */
export function ingestedRuleId(tokenKey: string): string {
    return `existing_${tokenKey}`;
}

/** A rule already present on disk, reduced to what suppression needs. */
export interface SuppressibleRule {
    id: string;
    tokenKey: string;
    normalised: string;
    /** The instruction files that carry it (Phase 2 suppression evidence). */
    files?: readonly string[];
}

/** One entry of the suppression index: one wording, every place it appears. */
export interface SuppressionEntry {
    /** Normalised token stream of the wording. */
    normalised: string;
    /** `existing_…` ids of the rules carrying it, sorted. */
    ruleIds: string[];
    /** Instruction files carrying it, sorted. */
    files: string[];
}

/** What a suppression lookup found. */
export interface SuppressionMatch {
    entry: SuppressionEntry;
    /** `exact` for the same normalised words, `near` for a near-duplicate. */
    match: 'exact' | 'near';
    /** Token-overlap figure for a `near` match (`0..1`); `1` for `exact`. */
    similarity: number;
}

/**
 * What Phase 2 checks its candidates against (P1-C handoff).
 *
 * `normalised`, `entries` and `ids` are plain data, so the index can be
 * serialised into a report or a scan checkpoint; `isPresent`/`lookup` are the
 * lookups.
 */
export interface SuppressionIndex {
    /** Ids of the rules already present, sorted. */
    ids: string[];
    /** Normalised token streams of the rules already present, sorted. */
    normalised: string[];
    /** One entry per wording, with the files that carry it (Phase 2). */
    entries: SuppressionEntry[];
    /** True when the wording matches an existing rule, whatever its punctuation. */
    isPresent(wording: string): boolean;
    /**
     * The existing rule that already says this, `exact` first and then the
     * closest near-duplicate above {@link NEAR_DUPLICATE_THRESHOLD}.
     */
    lookup(wording: string): SuppressionMatch | null;
}

/**
 * Token overlap above which two wordings are treated as the same instruction.
 *
 * Deliberately conservative: "Always run the tests" and "Always run the full
 * test suite" must collapse, while "Never run the tests" must not. Measured as
 * Jaccard similarity over the normalised token set.
 */
export const NEAR_DUPLICATE_THRESHOLD = 0.8;

/** The distinct word tokens of a normalised stream. */
function tokens(normalised: string): string[] {
    return normalised === '' ? [] : normalised.split(' ');
}

/** Jaccard similarity of two token sets (`0..1`). */
export function tokenSimilarity(a: string, b: string): number {
    const left = new Set(tokens(a));
    const right = new Set(tokens(b));
    if (left.size === 0 || right.size === 0) { return 0; }
    let shared = 0;
    for (const token of left) {
        if (right.has(token)) { shared += 1; }
    }
    return shared / (left.size + right.size - shared);
}

/** Builds the suppression index from ingested rules. Deterministic. */
export function buildSuppressionIndex(rules: readonly SuppressibleRule[]): SuppressionIndex {
    const byNormalised = new Map<string, { ruleIds: Set<string>; files: Set<string> }>();
    for (const rule of rules) {
        if (!rule.normalised) { continue; }
        const entry = byNormalised.get(rule.normalised)
            ?? { ruleIds: new Set<string>(), files: new Set<string>() };
        entry.ruleIds.add(rule.id);
        for (const file of rule.files ?? []) { entry.files.add(file); }
        byNormalised.set(rule.normalised, entry);
    }
    const entries: SuppressionEntry[] = [...byNormalised.entries()]
        .map(([normalised, values]) => ({
            normalised,
            ruleIds: [...values.ruleIds].sort(),
            files: [...values.files].sort(),
        }))
        .sort((a, b) => a.normalised.localeCompare(b.normalised));

    const normalisedSet = new Map(entries.map(entry => [entry.normalised, entry]));
    const normalised = entries.map(entry => entry.normalised);
    const ids = [...new Set(entries.flatMap(entry => entry.ruleIds))].sort();

    return {
        ids,
        normalised,
        entries,
        isPresent: (wording: string): boolean => normalisedSet.has(normaliseRuleText(wording)),
        lookup: (wording: string): SuppressionMatch | null => {
            const key = normaliseRuleText(wording);
            if (key === '') { return null; }
            const exact = normalisedSet.get(key);
            if (exact) { return { entry: exact, match: 'exact', similarity: 1 }; }

            let best: SuppressionMatch | null = null;
            for (const entry of entries) {
                const similarity = tokenSimilarity(key, entry.normalised);
                if (similarity < NEAR_DUPLICATE_THRESHOLD) { continue; }
                if (best === null || similarity > best.similarity) {
                    best = { entry, match: 'near', similarity: Math.round(similarity * 100) / 100 };
                }
            }
            return best;
        },
    };
}
