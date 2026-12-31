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
}

/**
 * What Phase 2 checks its candidates against (P1-C handoff).
 *
 * `normalised` and `ids` are plain data, so the index can be serialised into a
 * report or a scan checkpoint; `isPresent` is the lookup.
 */
export interface SuppressionIndex {
    /** Ids of the rules already present, sorted. */
    ids: string[];
    /** Normalised token streams of the rules already present, sorted. */
    normalised: string[];
    /** True when the wording matches an existing rule, whatever its punctuation. */
    isPresent(wording: string): boolean;
}

/** Builds the suppression index from ingested rules. Deterministic. */
export function buildSuppressionIndex(rules: readonly SuppressibleRule[]): SuppressionIndex {
    const normalisedSet = new Set<string>();
    for (const rule of rules) {
        if (rule.normalised) { normalisedSet.add(rule.normalised); }
    }
    const normalised = [...normalisedSet].sort();
    const ids = [...new Set(rules.map(rule => rule.id))].sort();
    return {
        ids,
        normalised,
        isPresent: (wording: string): boolean => normalisedSet.has(normaliseRuleText(wording)),
    };
}
