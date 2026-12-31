// src/instructions/ingest.ts
//
// Read-only ingest of the instruction files that already exist (Phase 1 / P1-C).
//
// Every rule the adapters find is registered as `origin: 'existing'` and
// `status: 'already-present'`, with its scope, its conditions and a
// normalised-token key. Three promises are structural, not best-effort:
//
//   1. **Nothing is written.** {@link InstructionFs} has no write method, so this
//      module cannot write even by accident; it never reformats and never "fixes"
//      frontmatter.
//   2. **A rule present in several files is one rule with several sources**, so
//      the user sees "you already said this, in these three places" instead of
//      three suggestions.
//   3. **The suppression index it publishes** ({@link IngestResult.suppression}) is
//      what Phase 2 checks discovered candidates against.

import { instructionsPathKey } from './paths';
import type { InstructionConditions, InstructionRecord, InstructionScope } from './registry';
import { extractRulesFromFile, type RuleSpan } from './ruleSpans';
import {
    buildSuppressionIndex,
    ingestedRuleId,
    normaliseRuleText,
    ruleTokenKey,
    type SuppressionIndex,
} from './ruleKey';
import { BUILT_IN_ADAPTERS } from './adapters/index';
import { nodeInstructionFs, readTextIfPresent } from './adapters/fs';
import type {
    AdapterRoot,
    AdapterVerification,
    DiscoveredFile,
    DiscoveredScope,
    InstructionAdapter,
    InstructionFs,
    RejectedLocation,
} from './adapters/types';

/** Which harness claims a span, and how strongly it can vouch for it. */
export interface RuleClaim {
    adapterId: string;
    harness: string;
    formatId: string;
    verification: AdapterVerification;
    /** False when this format reads no frontmatter, so its globs do not apply to it. */
    honoursConditions: boolean;
}

/** One file carrying one rule. */
export interface RuleSource {
    file: string;
    span: RuleSpan;
    scope: InstructionScope;
    /** Every adapter that claims this exact span (one file can serve several harnesses). */
    claims: RuleClaim[];
    /** The strongest state across the claims. */
    verification: AdapterVerification;
    /** Discovery-chain position (`0` = nearest the working directory). */
    order?: number;
    /** The adapter's note for this file, when it had one. */
    note?: string;
}

/** One ingested instruction: the same wording, wherever it appears. */
export interface IngestedRule {
    /** `existing_<tokenKey>` — opaque and stable for the same wording. */
    id: string;
    tokenKey: string;
    /** Normalised token stream, the suppression key. */
    normalised: string;
    /** The wording, exactly as the first (deterministically chosen) source wrote it. */
    wording: string;
    origin: 'existing';
    status: 'already-present';
    extractedBy: 'file-ingest';
    /** Every scope the rule is present in. */
    scopes: InstructionScope[];
    /** The conditions of the chosen source. */
    conditions: InstructionConditions;
    sources: RuleSource[];
    /** Every harness whose files carry it. */
    harnesses: string[];
    /** The registry record this rule contributes (`evidence` empty, as allowed for `existing`). */
    record: InstructionRecord;
}

/** One inspected file. */
export interface IngestedFile {
    file: string;
    scope: InstructionScope;
    formatIds: string[];
    harnesses: string[];
    claims: RuleClaim[];
    verification: AdapterVerification;
    notes: string[];
    rules: number;
    /** Exact size of the file, so "how big is my instruction set" starts from facts. */
    bytes: number;
    order?: number;
}

export interface IngestInput {
    root: AdapterRoot;
    /** Which scopes to read; both by default. */
    scopes?: readonly DiscoveredScope[];
    /** The adapters to use; the built-ins by default, injectable for tests. */
    adapters?: readonly InstructionAdapter[];
    /** The filesystem seam. Required — there is no default that touches a real disk. */
    fs?: InstructionFs;
}

export interface IngestResult {
    rules: IngestedRule[];
    files: IngestedFile[];
    /** Locations that look like instruction files and are not, with the reason. */
    rejected: RejectedLocation[];
    /** Locations that exist but could not be read. */
    unreadable: RejectedLocation[];
    /** Facts about the pass itself (a missing home directory, truncation, …). */
    notes: string[];
    /** The Phase 2 handoff: which wordings are already present. */
    suppression: SuppressionIndex;
}

/**
 * The strongest verification state of a set of claims.
 *
 * `enabled-unverified` beats `unknown`: a file that one harness provably reads is
 * at least that well established, whatever another harness thinks of it.
 */
function strongestVerification(claims: readonly RuleClaim[]): AdapterVerification {
    return claims.some(claim => claim.verification === 'enabled-unverified')
        ? 'enabled-unverified'
        : 'unknown';
}

/** The claim one adapter makes about one file. */
function claimFor(
    discoveredFile: DiscoveredFile,
    adapters: readonly InstructionAdapter[],
): RuleClaim {
    const adapter = adapters.find(candidate => candidate.id === discoveredFile.adapterId);
    const format = adapter?.formats.find(candidate => candidate.id === discoveredFile.formatId);
    return {
        adapterId: discoveredFile.adapterId,
        harness: discoveredFile.harness,
        formatId: discoveredFile.formatId,
        verification: discoveredFile.verification,
        honoursConditions: (format?.conditionFields.length ?? 0) > 0,
    };
}

/** Every frontmatter field any claiming format cares about. */
function conditionFieldsFor(
    claims: readonly RuleClaim[],
    adapters: readonly InstructionAdapter[],
): string[] {
    const fields: string[] = [];
    for (const claim of claims) {
        const adapter = adapters.find(candidate => candidate.id === claim.adapterId);
        const format = adapter?.formats.find(candidate => candidate.id === claim.formatId);
        for (const field of format?.conditionFields ?? []) {
            if (!fields.includes(field.field)) { fields.push(field.field); }
        }
    }
    return fields.sort();
}

/** Adds a claim once per (adapter, format). */
function addClaim(claims: RuleClaim[], claim: RuleClaim): void {
    const exists = claims.some(candidate =>
        candidate.adapterId === claim.adapterId && candidate.formatId === claim.formatId);
    if (!exists) { claims.push(claim); }
}

/** Sources in a deterministic order: by path, then by first line. */
function sortSources(sources: RuleSource[]): RuleSource[] {
    return [...sources].sort((a, b) => {
        const byFile = instructionsPathKey(a.file).localeCompare(instructionsPathKey(b.file));
        return byFile !== 0 ? byFile : a.span.startLine - b.span.startLine;
    });
}

/** Rejections in a deterministic order. */
function byPath(a: RejectedLocation, b: RejectedLocation): number {
    return instructionsPathKey(a.file).localeCompare(instructionsPathKey(b.file));
}

/**
 * Reads every instruction file the adapters find and registers its rules.
 *
 * De-duplication happens on the normalised token stream, never on the raw text,
 * so `- Always run the tests.` in one file and `Always run the tests` in another
 * become one rule with two sources.
 */
export async function ingestExistingInstructions(input: IngestInput): Promise<IngestResult> {
    const adapters = input.adapters ?? BUILT_IN_ADAPTERS;
    const fs = input.fs ?? nodeInstructionFs;
    const scopes: readonly DiscoveredScope[] = input.scopes ?? ['workspace', 'user'];
    const notes: string[] = [];

    if (scopes.includes('user') && !input.root.userHome) {
        notes.push('user scope was not inspected: no home directory was provided');
    }
    if (scopes.includes('workspace') && !input.root.workspaceRoot) {
        notes.push('workspace scope was not inspected: no workspace folder is open');
    }

    const rejected: RejectedLocation[] = [];
    const unreadable: RejectedLocation[] = [];
    const discoveredFiles = new Map<string, { file: DiscoveredFile; claims: RuleClaim[] }>();

    for (const adapter of adapters) {
        for (const scope of scopes) {
            const detected = await adapter.detect(input.root, scope, fs);
            rejected.push(...detected.rejected);
            unreadable.push(...detected.unreadable);
            for (const file of detected.files) {
                const key = instructionsPathKey(file.file);
                const existing = discoveredFiles.get(key);
                const claim = claimFor(file, adapters);
                if (!existing) {
                    discoveredFiles.set(key, { file, claims: [claim] });
                    continue;
                }
                addClaim(existing.claims, claim);
                // Keep the strongest statement any adapter made about the file.
                if (existing.file.verification !== 'enabled-unverified'
                    && file.verification === 'enabled-unverified') {
                    existing.file = file;
                }
            }
        }
    }

    const rulesByKey = new Map<string, IngestedRule>();
    const files: IngestedFile[] = [];

    for (const { file: discovered, claims } of discoveredFiles.values()) {
        const text = await readTextIfPresent(fs, discovered.file);
        if (text === null) {
            unreadable.push({
                file: discovered.file,
                adapterId: discovered.adapterId,
                harness: discovered.harness,
                reason: 'the file could not be read; it is reported here rather than silently ignored',
            });
            continue;
        }

        const extract = extractRulesFromFile({
            file: discovered.file,
            text,
            conditionFields: conditionFieldsFor(claims, adapters),
        });

        files.push({
            file: discovered.file,
            scope: discovered.scope,
            formatIds: claims.map(claim => claim.formatId).sort(),
            harnesses: [...new Set(claims.map(claim => claim.harness))].sort(),
            claims,
            verification: strongestVerification(claims),
            notes: extract.notes,
            rules: extract.spans.length,
            bytes: Buffer.byteLength(text, 'utf8'),
            order: discovered.order,
        });

        for (const span of extract.spans) {
            const normalised = normaliseRuleText(span.text);
            if (normalised === '') { continue; }
            const tokenKey = ruleTokenKey(span.text);
            const source: RuleSource = {
                file: discovered.file,
                span,
                scope: discovered.scope,
                claims,
                verification: strongestVerification(claims),
                order: discovered.order,
                note: discovered.note,
            };
            const existing = rulesByKey.get(tokenKey);
            if (existing) {
                existing.sources.push(source);
                existing.harnesses = [...new Set([
                    ...existing.harnesses,
                    ...claims.map(claim => claim.harness),
                ])].sort();
                existing.scopes = [...new Set([...existing.scopes, source.scope])].sort();
                continue;
            }
            rulesByKey.set(tokenKey, {
                id: ingestedRuleId(tokenKey),
                tokenKey,
                normalised,
                wording: span.text,
                origin: 'existing',
                status: 'already-present',
                extractedBy: 'file-ingest',
                scopes: [source.scope],
                conditions: span.conditions,
                sources: [source],
                harnesses: [...new Set(claims.map(claim => claim.harness))].sort(),
                record: buildRecord(tokenKey, span, source),
            });
        }
    }

    const rules = [...rulesByKey.values()]
        .map(rule => ({ ...rule, sources: sortSources(rule.sources) }))
        .sort((a, b) => a.tokenKey.localeCompare(b.tokenKey));
    files.sort((a, b) => instructionsPathKey(a.file).localeCompare(instructionsPathKey(b.file)));
    rejected.sort(byPath);
    unreadable.sort(byPath);

    return {
        rules,
        files,
        rejected,
        unreadable,
        notes,
        // The files are carried into the index so a Phase 2 candidate can name
        // *which* instruction file already says the same thing.
        suppression: buildSuppressionIndex(rules.map(rule => ({
            ...rule,
            files: rule.sources.map(source => source.file),
        }))),
    };
}

/**
 * The registry record for an ingested rule.
 *
 * `confidence.value` is deliberately neutral: the wording is certain (it is in
 * the file), its endorsement is not scored, and Phase 1 must not pretend that
 * ingest is validation.
 */
function buildRecord(tokenKey: string, span: RuleSpan, source: RuleSource): InstructionRecord {
    return {
        id: ingestedRuleId(tokenKey),
        wording: span.text,
        category: 'other',
        conditions: span.conditions,
        scope: source.scope === 'global' ? 'global' : (source.scope === 'project' ? 'project' : 'workspace'),
        evidence: [],
        confidence: { value: 0.5, evidenceType: 'directive' },
        extractedBy: 'file-ingest',
        origin: 'existing',
        status: 'already-present',
        revision: 1,
    };
}

