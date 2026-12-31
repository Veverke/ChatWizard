// src/instructions/effectiveSet.ts
//
// The effective-set resolver (Phase 1 / P1-D), the module the whole phase exists
// for: given a workspace and a selected harness, state honestly
//
//   available  — every instruction found in every file an adapter can read,
//   applicable — the subset expected to apply for this harness (+ file context),
//   loaded     — what a specific agent execution actually included (never provable
//                today, so this set is empty and says so),
//
// with a reason on every entry that is *not* applicable and an exact byte count
// beside the token estimate.
//
// Boundary requirements this file honours (work plan §"Phase-specific boundary"):
//   - **Harness-agnostic core.** No format name appears below: formats, their
//     locations and their frontmatter fields are data supplied by adapters, and
//     the resolver takes the adapter list as a parameter, so a synthetic
//     third-party adapter works unchanged.
//   - **No `vscode` import** and no direct disk access: file access is the
//     injected `InstructionFs`.
//   - **No writing.** There is no write path here, by construction.

import { countTokens } from '../utils/tokenizer';

import { BUILT_IN_ADAPTERS, UNKNOWN_HARNESS } from './adapters/index';
import type {
    AdapterVerification,
    DiscoveredScope,
    InstructionAdapter,
    InstructionFs,
    RejectedLocation,
    SourcesChecked,
    VerificationState,
} from './adapters/types';
import { relativeDisplayPath } from './adapters/fs';
import { FORMATTER_CONTRACT_VERSION, renderForBudget } from './formatterStub';
import { matchesAnyGlob, matchesEveryPath, normaliseGlobPath } from './globMatch';
import {
    ingestExistingInstructions,
    type IngestedFile,
    type IngestedRule,
    type RuleClaim,
    type RuleSource,
} from './ingest';
import { instructionsPathKey } from './paths';
import type { InstructionConditions, InstructionScope } from './registry';

/** Default soft budget, labelled an estimate everywhere it is shown (decision D7). */
export const DEFAULT_WARN_TOKENS = 2000;
/** Default blocking budget, still an estimate and not a hard cap (decision D7). */
export const DEFAULT_BLOCK_TOKENS = 8000;
/** How every token figure must be labelled. */
export const TOKEN_ESTIMATE_LABEL = '≈ tokens (estimate, ±10%)';
/** Why `loaded` is empty, in the words the report uses. */
export const LOADED_EMPTY_REASON =
    'nothing is claimed as loaded: a plain model call cannot be introspected, so "loaded by <harness>" '
    + 'cannot be proven today';

/** What the caller knows about the file(s) in play. */
export interface EffectiveSetContext {
    /** Absolute path of the file the user is asking about. */
    filePath?: string;
    /** Workspace-relative path, when the caller already has one. */
    relativePath?: string;
}

/** The two thresholds, both estimates. */
export interface BudgetThresholds {
    warnTokens: number;
    blockTokens: number;
}

export interface EffectiveSetInput {
    /** The selected harness id, or {@link UNKNOWN_HARNESS} when the caller cannot tell. */
    harness: string;
    /** Absolute path of the workspace folder. */
    workspaceRoot?: string;
    /** The harness's working directory, when it differs from the workspace folder. */
    workingDirectory?: string;
    /** Absolute path of the home directory (user scope). */
    userHome?: string;
    /** Environment, injected so an adapter that resolves a location from it can be tested. */
    env?: Readonly<Record<string, string | undefined>>;
    /** Optional file context, used to evaluate glob conditions. */
    context?: EffectiveSetContext;
    /** Scopes to read; both by default. */
    scopes?: readonly DiscoveredScope[];
    /** Threshold overrides (the host reads the two settings). */
    budget?: Partial<BudgetThresholds>;
    /** Adapters to use; the built-ins by default. */
    adapters?: readonly InstructionAdapter[];
    /** The filesystem seam. */
    fs?: InstructionFs;
}

/** One rule as the resolver presents it. */
export interface EffectiveSetEntry {
    /** The registry id of the ingested rule (`existing_<tokenKey>`). */
    instructionId: string;
    tokenKey: string;
    wording: string;
    /** The file the chosen span lives in. */
    sourceFile: string;
    /** Line range, headings and conditions of that span. */
    span: { startLine: number; endLine: number; headingPath: string[]; text: string };
    scope: InstructionScope;
    conditions: InstructionConditions;
    /** True when the rule belongs to the *applicable* set. */
    included: boolean;
    /** Always present: an exclusion is never silent. */
    reason: string;
    verification: VerificationState;
    harness: string;
    /** Every file carrying this rule, with its own scope and claims. */
    sources: RuleSource[];
}

/** Size accounting for the applicable set. */
export interface EffectiveSetBudget {
    /** Exact UTF-8 bytes of the rendered set (the one non-estimate). */
    bytes: number;
    /** {@link TOKEN_ESTIMATE_LABEL}: an estimate from `src/utils/tokenizer.ts`. */
    estimatedTokens: number;
    /** Bytes of rule wording alone. */
    wordingBytes: number;
    /** Bytes the formatter adds (headings, separators, bullet markers). */
    overheadBytes: number;
    warnTokens: number;
    blockTokens: number;
    /** `ok` | `warn` | `block` — thresholds are advisory, never enforced here. */
    state: 'ok' | 'warn' | 'block';
    /** Version of the formatter contract the bytes were computed with. */
    formatterContract: number;
    /** The rendered text itself, so a caller can show or diff exactly what was counted. */
    text: string;
}

/** One inspected file, as the resolver reports it. */
export interface EffectiveFile {
    file: string;
    scope: InstructionScope;
    harnesses: string[];
    formatIds: string[];
    verification: AdapterVerification;
    /** Rules the file contributed in total. */
    rules: number;
    /** Rules from this file that made it into the applicable set. */
    applicableRules: number;
    /** Exact file size. */
    bytes: number;
    order?: number;
    notes: string[];
}

/** One (file, claim) pair that matches the selected harness. */
interface HarnessClaimRef {
    source: RuleSource;
    claim: RuleClaim;
}

/** Every claim the selected harness makes about a rule. */
function claimsForHarness(rule: IngestedRule, harness: string): HarnessClaimRef[] {
    const refs: HarnessClaimRef[] = [];
    for (const source of rule.sources) {
        for (const claim of source.claims) {
            if (claim.harness === harness) { refs.push({ source, claim }); }
        }
    }
    return refs;
}

/**
 * The source the entry reports.
 *
 * Strongest verification first, then the nearest file on a discovery chain, then
 * path and line — so the same tree always yields the same span.
 */
function pickPrimary(refs: readonly HarnessClaimRef[]): HarnessClaimRef {
    const strength = (ref: HarnessClaimRef): number => (
        ref.claim.verification === 'enabled-unverified' ? 0 : 1
    );
    return [...refs].sort((a, b) => {
        if (strength(a) !== strength(b)) { return strength(a) - strength(b); }
        const orderA = a.source.order ?? Number.MAX_SAFE_INTEGER;
        const orderB = b.source.order ?? Number.MAX_SAFE_INTEGER;
        if (orderA !== orderB) { return orderA - orderB; }
        const byFile = instructionsPathKey(a.source.file).localeCompare(instructionsPathKey(b.source.file));
        return byFile !== 0 ? byFile : a.source.span.startLine - b.source.span.startLine;
    })[0];
}

/** `"a/**", "b/**"` — a glob list as the reason text shows it. */
function quoteGlobs(globs: readonly string[]): string {
    return globs.map(glob => `"${glob}"`).join(', ');
}

/** The path a file context resolves to, or `null` when none was given. */
export function resolveContextPath(
    workspaceRoot: string | undefined,
    context: EffectiveSetContext | undefined,
): string | null {
    if (!context) { return null; }
    if (context.relativePath && context.relativePath.trim().length > 0) {
        return normaliseGlobPath(context.relativePath);
    }
    if (!context.filePath || context.filePath.trim().length === 0) { return null; }
    if (workspaceRoot && context.filePath.startsWith(workspaceRoot)) {
        return normaliseGlobPath(relativeDisplayPath(workspaceRoot, context.filePath));
    }
    return normaliseGlobPath(context.filePath);
}

interface EntryVerdict {
    included: boolean;
    reason: string;
    verification: VerificationState;
    primary?: HarnessClaimRef;
}

/** Why nothing is applicable when the harness is unknown. */
function unknownHarnessReason(harness: string, knownHarnesses: readonly string[]): string {
    const label = harness === UNKNOWN_HARNESS ? 'no harness was selected' : `"${harness}" is not a harness this build knows`;
    return `${label}; applicability cannot be decided (known harnesses: ${knownHarnesses.join(', ')})`;
}

/**
 * The applicability decision for one rule, in a fixed order of checks:
 * harness known → claimed by that harness → load state provable → conditions met.
 *
 * Every branch returns a reason, so the caller can never drop a rule silently.
 */
function evaluateRule(
    rule: IngestedRule,
    harness: string,
    harnessKnown: boolean,
    knownHarnesses: readonly string[],
    contextPath: string | null,
    caseSensitive: boolean,
): EntryVerdict {
    if (!harnessKnown) {
        return {
            included: false,
            reason: unknownHarnessReason(harness, knownHarnesses),
            verification: 'unknown',
        };
    }

    const refs = claimsForHarness(rule, harness);
    if (refs.length === 0) {
        return {
            included: false,
            reason: `harness mismatch: this rule is carried only by ${rule.harnesses.join(', ')}`,
            verification: 'unknown',
        };
    }

    const primary = pickPrimary(refs);
    if (primary.claim.verification === 'unknown') {
        return {
            included: false,
            reason: primary.source.note
                ? `load state unknown: ${primary.source.note}`
                : 'load state unknown: the adapter cannot verify that this file is loaded',
            verification: 'unknown',
            primary,
        };
    }

    const globs = primary.source.span.conditions.appliesTo ?? [];
    if (!primary.claim.honoursConditions || globs.length === 0) {
        return {
            included: true,
            reason: 'applies: documented location for this harness, and the rule is unconditional',
            verification: 'enabled-unverified',
            primary,
        };
    }
    if (contextPath === null) {
        // A whole-tree glob does not depend on the context, so refusing to evaluate
        // it would exclude a rule that applies everywhere — and the priming file
        // ChatWizard itself installs is scoped `applyTo: "**"`.
        if (matchesEveryPath(globs)) {
            return {
                included: true,
                reason: `applies: applyTo ${quoteGlobs(globs)} matches every file, so it does not depend on a file context`,
                verification: 'enabled-unverified',
                primary,
            };
        }
        return {
            included: false,
            reason: `conditional: applyTo ${quoteGlobs(globs)} — no file context was selected, so it cannot be evaluated`,
            verification: 'enabled-unverified',
            primary,
        };
    }
    if (!matchesAnyGlob(globs, contextPath, { caseSensitive })) {
        return {
            included: false,
            reason: `applyTo mismatch: ${quoteGlobs(globs)} does not match the selected context "${contextPath}"`,
            verification: 'enabled-unverified',
            primary,
        };
    }
    return {
        included: true,
        reason: `conditional: applyTo ${quoteGlobs(globs)} matches the selected context "${contextPath}"`,
        verification: 'enabled-unverified',
        primary,
    };
}

/** The resolved set for one harness and one workspace. */
export interface EffectiveSetResult {
    harness: string;
    /** False when the harness id is not one this build knows. */
    harnessKnown: boolean;
    /** The resolved context path the globs were evaluated against, if any. */
    contextPath: string | null;
    workspaceRoot: string | null;
    /** The three sets, as instruction ids. */
    sets: {
        available: string[];
        applicable: string[];
        loaded: string[];
    };
    /** Every available rule, with its inclusion state and reason. */
    entries: EffectiveSetEntry[];
    files: EffectiveFile[];
    rejected: RejectedLocation[];
    unreadable: RejectedLocation[];
    budget: EffectiveSetBudget;
    notes: string[];
    /** Citations for every claim the report rests on. */
    sourcesChecked: SourcesChecked[];
    /** What each adapter admits it does not inspect. */
    notInspected: string[];
}

/** What each adapter admits it does not inspect, labelled per adapter. */
function collectNotInspected(adapters: readonly InstructionAdapter[]): string[] {
    const notes: string[] = [];
    for (const adapter of adapters) {
        for (const note of adapter.notInspected) {
            notes.push(`${adapter.label}: ${note}`);
        }
    }
    return notes;
}

/** Every citation, de-duplicated and sorted, so the report is reproducible. */
function collectCitations(adapters: readonly InstructionAdapter[]): SourcesChecked[] {
    const seen = new Map<string, SourcesChecked>();
    for (const adapter of adapters) {
        for (const citation of adapter.sourcesChecked) {
            seen.set(`${citation.url}|${citation.date}`, citation);
        }
    }
    return [...seen.values()].sort((a, b) => (
        a.url === b.url ? a.date.localeCompare(b.date) : a.url.localeCompare(b.url)
    ));
}

/** A threshold that is a non-negative integer, or the default. */
function threshold(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.round(value)
        : fallback;
}

/**
 * Maps one ingested file to its report row.
 *
 * `applicableRules` counts entries whose *reported* span is this file, so the
 * per-file numbers add up to the size of the applicable set instead of double
 * counting a rule that appears in several files.
 */
function toEffectiveFile(file: IngestedFile, applicable: readonly EffectiveSetEntry[]): EffectiveFile {
    const key = instructionsPathKey(file.file);
    return {
        file: file.file,
        scope: file.scope,
        harnesses: file.harnesses,
        formatIds: file.formatIds,
        verification: file.verification,
        rules: file.rules,
        applicableRules: applicable.filter(entry => instructionsPathKey(entry.sourceFile) === key).length,
        bytes: file.bytes,
        order: file.order,
        notes: file.notes,
    };
}


/**
 * Resolves the three sets for one harness.
 *
 * Reads only. The outbound shape is the Phase 4 webview contract: `sets` gives the
 * three id lists, `entries` gives every rule with its reason and verification
 * state, and `budget` gives the estimate plus the exact byte count.
 */
export async function resolveEffectiveSet(input: EffectiveSetInput): Promise<EffectiveSetResult> {
    const adapters = input.adapters ?? BUILT_IN_ADAPTERS;
    const harness = input.harness;
    const harnessKnown = adapters.some(adapter => adapter.harness === harness);
    const knownHarnesses = [...new Set(adapters.map(adapter => adapter.harness))].sort();

    const warnTokens = threshold(input.budget?.warnTokens, DEFAULT_WARN_TOKENS);
    const blockTokens = threshold(input.budget?.blockTokens, DEFAULT_BLOCK_TOKENS);
    // Windows and macOS compare paths case-insensitively; Linux does not. The
    // choice is recorded in the report's notes so a reader can reproduce it.
    const caseSensitive = process.platform !== 'win32' && process.platform !== 'darwin';

    const ingest = await ingestExistingInstructions({
        root: {
            workspaceRoot: input.workspaceRoot,
            workingDirectory: input.workingDirectory,
            userHome: input.userHome,
            env: input.env,
        },
        scopes: input.scopes,
        adapters,
        fs: input.fs,
    });

    const contextPath = resolveContextPath(input.workspaceRoot, input.context);

    const entries: EffectiveSetEntry[] = ingest.rules.map(rule => {
        const verdict = evaluateRule(
            rule,
            harness,
            harnessKnown,
            knownHarnesses,
            contextPath,
            caseSensitive,
        );
        const source = verdict.primary?.source ?? rule.sources[0];
        const appliesTo = source.span.conditions.appliesTo ?? [];
        return {
            instructionId: rule.id,
            tokenKey: rule.tokenKey,
            wording: rule.wording,
            sourceFile: source.file,
            span: {
                startLine: source.span.startLine,
                endLine: source.span.endLine,
                headingPath: source.span.headingPath,
                text: source.span.text,
            },
            scope: appliesTo.length > 0 ? 'file' : source.scope,
            conditions: source.span.conditions,
            included: verdict.included,
            reason: verdict.reason,
            verification: verdict.verification,
            harness,
            sources: rule.sources,
        };
    });
    entries.sort((a, b) => a.instructionId.localeCompare(b.instructionId));

    const applicable = entries.filter(entry => entry.included);
    const rendered = renderForBudget(
        applicable.map(entry => ({ wording: entry.wording, scope: entry.scope })),
    );
    const estimatedTokens = countTokens(rendered.text);
    const state: EffectiveSetBudget['state'] = estimatedTokens >= blockTokens
        ? 'block'
        : (estimatedTokens >= warnTokens ? 'warn' : 'ok');

    const notes: string[] = [...ingest.notes, LOADED_EMPTY_REASON];
    if (!harnessKnown) {
        notes.push(unknownHarnessReason(harness, knownHarnesses));
    }
    if (contextPath === null) {
        notes.push('no file context was selected, so any rule with a glob condition is reported as conditional');
    }
    if (warnTokens > blockTokens) {
        notes.push(
            `the warning threshold (${warnTokens}) is above the blocking threshold (${blockTokens}); `
            + 'check chatwizard.instructions.budget.warnTokens and .blockTokens',
        );
    }
    if (blockTokens === 0) {
        notes.push('a blocking threshold of 0 reports every set as blocking; set it above 0 to use it');
    }
    notes.push(`token figures are ${TOKEN_ESTIMATE_LABEL}; "bytes" is exact; path matching is `
        + `${caseSensitive ? 'case-sensitive' : 'case-insensitive'} on this platform`);

    return {
        harness,
        harnessKnown,
        contextPath,
        workspaceRoot: input.workspaceRoot ?? null,
        sets: {
            available: entries.map(entry => entry.instructionId),
            applicable: applicable.map(entry => entry.instructionId),
            loaded: [],
        },
        entries,
        files: ingest.files.map(file => toEffectiveFile(file, applicable)),
        rejected: ingest.rejected,
        unreadable: ingest.unreadable,
        budget: {
            bytes: rendered.bytes,
            estimatedTokens,
            wordingBytes: rendered.wordingBytes,
            overheadBytes: rendered.overheadBytes,
            warnTokens,
            blockTokens,
            state,
            formatterContract: FORMATTER_CONTRACT_VERSION,
            text: rendered.text,
        },
        notes,
        sourcesChecked: collectCitations(adapters),
        notInspected: collectNotInspected(adapters),
    };
}



