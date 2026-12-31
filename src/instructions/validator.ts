// src/instructions/validator.ts
//
// The validator (Phase 3 / P3-A, P3-B, P3-C): find real problems in the effective
// set, and say what kind of problem each one is.
//
// The finding vocabulary is frozen here, before any check is written, because the
// distinction between the kinds *is* the feature:
//
//   exact-duplicate        two rules with the same normalised wording
//   near-duplicate         two rules whose token overlap is above the threshold
//   contradiction          two rules that oblige opposite things ("always" vs "never")
//   conditional-exception  a rule that narrows another ("… except when Y") — never a
//                          contradiction, because both can be true at once
//   scope-conflict         opposite obligations that apply to overlapping file globs,
//                          or the same obligation recorded under different scopes
//   budget-warn            the rendered set is over the soft budget
//   budget-block           the rendered set is over the blocking budget
//   safety-lint            a Phase 2 safety finding (command / URL / credential / gate)
//   partial-evidence       some evidence came from a truncated transcript or skipped turn
//   quote-missing          evidence whose quote can no longer be re-found
//
// Every finding carries a severity, the engine that decided it, the instruction ids
// involved, the fragments it rests on and a human explanation. **No finding ever
// drops a rule**: a finding annotates the set, it never edits it.
//
// Boundary: no `vscode`, no `fs`, no clock, no model. Model adjudication is an
// injected callback (`adjudication.ts`), so the deterministic half is synchronous,
// testable alone and complete without any model at all. The budget is measured on
// the text the *formatter* produced, which the caller passes in — this module never
// calls the formatter's internals.

import {
    createModelAdjudicator,
    sanitiseAdjudicationAnswer,
    SEMANTIC_ADJUDICATION_UNAVAILABLE,
    type AdjudicationPair,
    type AdjudicationPairKind,
    type AdjudicationVerdictValue,
    type ValidatorAdjudicator,
} from './adjudication';
import { findQualifier } from './discoveryText';
import { DEFAULT_BLOCK_TOKENS, DEFAULT_WARN_TOKENS, TOKEN_ESTIMATE_LABEL } from './effectiveSet';
import { utf8Bytes } from './formatter';
import { matchesEveryPath, normaliseGlobPath } from './globMatch';
import { NEAR_DUPLICATE_THRESHOLD, normaliseRuleText, tokenSimilarity } from './ruleKey';
import type {
    InstructionCategory,
    InstructionConditions,
    InstructionEvidenceRef,
    InstructionRecord,
    InstructionSafetyFinding,
    InstructionScope,
} from './registry';
import { countTokens } from '../utils/tokenizer';

/** Bumped when the finding shape or the report shape changes. */
export const VALIDATOR_CONTRACT_VERSION = 1;

/** The finding vocabulary, in the order a report lists them inside a severity. */
export const FINDING_KINDS = [
    'exact-duplicate',
    'near-duplicate',
    'contradiction',
    'conditional-exception',
    'scope-conflict',
    'budget-warn',
    'budget-block',
    'safety-lint',
    'partial-evidence',
    'quote-missing',
] as const;

export type FindingKind = (typeof FINDING_KINDS)[number];

/** `blocked` means "do not deploy until this is resolved or explicitly overridden". */
export type FindingSeverity = 'warning' | 'blocked';

/** Which layer decided a finding. Never mixed silently: the data says which. */
export type FindingEngine = 'deterministic' | 'llm';

/**
 * The severity each kind carries.
 *
 * `blocked` is reserved for the three things that would make a set wrong rather
 * than untidy: an obligation conflict, a set over the blocking budget, and a rule
 * that needs a distinct "I understand the risk" confirmation (a command, a URL, a
 * credential or a permission change).
 */
export const FINDING_SEVERITY: Readonly<Record<FindingKind, FindingSeverity>> = {
    'exact-duplicate': 'warning',
    'near-duplicate': 'warning',
    contradiction: 'blocked',
    'conditional-exception': 'warning',
    'scope-conflict': 'warning',
    'budget-warn': 'warning',
    'budget-block': 'blocked',
    'safety-lint': 'blocked',
    'partial-evidence': 'warning',
    'quote-missing': 'warning',
};

/** Where a quoted fragment came from, so the review UI can navigate to it. */
export type FindingField = 'wording' | 'qualifier' | 'appliesTo' | 'safety' | 'evidence';

/** A fragment a finding rests on. A finding without one is not reportable. */
export interface FindingQuote {
    instructionId: string;
    field: FindingField;
    text: string;
}

/** One finding. Shape frozen for Phase 4's panel and Phase 5's gate. */
export interface ValidationFinding {
    /** Stable: `<kind>:<ids>` for rule findings, `<kind>:set` for set-level ones. */
    id: string;
    kind: FindingKind;
    severity: FindingSeverity;
    engine: FindingEngine;
    /** The rules involved, sorted. For a set-level finding, the heaviest rules. */
    instructionIds: string[];
    /** For duplicates: the rule whose wording is the one to keep. */
    survivorId?: string;
    /** One sentence a person can act on. */
    explanation: string;
    quotes: FindingQuote[];
    /** Token overlap for a near-duplicate (`0..1`). */
    similarity?: number;
    /** What the model said, when the finding was adjudicated. */
    modelVerdict?: AdjudicationVerdictValue;
}

/** One rule, as the validator needs it. A narrowing of `InstructionRecord`. */
export interface ValidatableRule {
    instructionId: string;
    /** The wording as approved. Only ever compared and quoted, never rewritten. */
    wording: string;
    category?: InstructionCategory;
    scope?: InstructionScope;
    conditions?: InstructionConditions;
    /** Phase 2 safety findings, surfaced here as `safety-lint` (no new lint logic). */
    safety?: readonly InstructionSafetyFinding[];
    /** Phase 2 flag: some evidence came from a truncated transcript or skipped turn. */
    partialEvidence?: boolean;
    /** Phase 2 evidence refs, used only for `quote-missing`. */
    evidence?: readonly InstructionEvidenceRef[];
    /** Registry/caller order, used only to pick a stable duplicate survivor. */
    order?: number;
}

/** Adapts a registry record to the validator's input. */
export function validationRuleFromRecord(record: InstructionRecord): ValidatableRule {
    return {
        instructionId: record.id,
        wording: record.wording,
        category: record.category,
        scope: record.scope,
        conditions: record.conditions,
        safety: record.safety,
        partialEvidence: record.partialEvidence,
        evidence: record.evidence,
    };
}

// ── Word-level analysis (deterministic, table-driven) ─────────────────────────

/**
 * Words that flip an obligation. An *odd* number of them inside the operative part
 * of a rule makes it negative, an even number leaves it affirmative — so
 * "never skip the tests" is affirmative, which is what the user meant.
 */
const NEGATION_PATTERN =
    /\b(?:never|not|no|none|avoid|avoids|avoiding|skip|skips|skipping|without|forbid|forbids|forbidden|disallow|disallows|disallowed|prohibit|prohibits|prohibited|disable|disables|disabled|don'?t|doesn'?t|didn'?t|isn'?t|aren'?t|shouldn'?t|mustn'?t|can'?t|cannot|won'?t|stop|stops|stopped|refrain|refraining|omit|omits|omitting)\b/gi;

/** Grammar words: they carry no topic, so they are dropped before overlap maths. */
const STOPWORDS: ReadonlySet<string> = new Set([
    'the', 'a', 'an', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'and', 'or', 'but',
    'if', 'when', 'whenever', 'unless', 'except', 'your', 'you', 'we', 'it', 'its',
    'this', 'that', 'these', 'those', 'be', 'is', 'are', 'was', 'were', 'been', 'being',
    'am', 'as', 'by', 'from', 'into', 'over', 'under', 'than', 'then', 'there', 'here',
    'their', 'them', 'they', 'our', 'us', 'i', 'me', 'my', 'mine', 'he', 'she', 'his',
    'her', 'who', 'which', 'what', 'why', 'how', 'all', 'any', 'every', 'each', 'some',
    'only', 'also', 'just', 'very', 'more', 'most', 'less', 'least', 'so', 'such', 'up',
    'down', 'out', 'off', 'again', 'both', 'other', 'others', 'same', 'own', 'have',
    'has', 'had', 'having', 'will', 'would', 'could', 'may', 'might', 'please', 's',
    't', 'll', 've', 're', 'm', 'd',
]);

/** Directive words: they set the obligation, so they are not topic either. */
const MODIFIERS: ReadonlySet<string> = new Set([
    'always', 'never', 'must', 'should', 'shall', 'do', 'does', 'did', 'done', 'dont',
    'don', 'doesnt', 'didnt', 'isnt', 'arent', 'shouldnt', 'mustnt', 'cant', 'cannot',
    'wont', 'not', 'no', 'none', 'avoid', 'avoids', 'avoiding', 'skip', 'skips',
    'skipping', 'refrain', 'refraining', 'stop', 'stops', 'stopped', 'prefer',
    'prefers', 'preferred', 'instead', 'rather', 'make', 'makes', 'making', 'sure',
    'ensure', 'ensures', 'remember', 'try', 'need', 'needs', 'want', 'wants', 'like',
    'keep', 'keeps', 'keeping', 'going', 'forward', 'now', 'begin', 'beginning',
    'start', 'starting', 'omit', 'omits', 'omitting', 'forbid', 'forbids', 'forbidden',
    'disallow', 'disallows', 'disallowed', 'prohibit', 'prohibits', 'prohibited',
]);


/** The operative part of a rule: everything before its narrowing clause. */
export function operativePart(wording: string): string {
    const qualifier = findQualifier(wording);
    if (qualifier !== undefined) {
        const index = wording.indexOf(qualifier);
        if (index > 0) { return wording.slice(0, index).trim(); }
    }
    const when = /\b(?:when|whenever|if)\b[^.;]*$/i.exec(wording);
    if (when && when.index > 0) { return wording.slice(0, when.index).trim(); }
    return wording.trim();
}

/** The narrowing clause of a rule, verbatim, or `undefined` when it has none. */
export function narrowingClause(wording: string): string | undefined {
    const qualifier = findQualifier(wording);
    if (qualifier !== undefined) { return qualifier; }
    const when = /\b(?:when|whenever|if)\b[^.;]*$/i.exec(wording);
    return when ? when[0].trim() : undefined;
}

/** True when the operative part forbids rather than requires. */
export function isNegative(wording: string): boolean {
    const operative = operativePart(wording);
    const matches = operative.match(NEGATION_PATTERN);
    return (matches?.length ?? 0) % 2 === 1;
}

/**
 * A light singularisation, so `tests` and `test` are the same topic.
 *
 * Deliberately crude and applied to both sides of every comparison: a word the
 * rule does not stem consistently can only make two rules look *less* alike, never
 * more, so the cost of a false stem is a missed duplicate rather than a false one.
 */
function singular(token: string): string {
    return token.length > 3 && token.endsWith('s') ? token.slice(0, -1) : token;
}

/** The topic tokens of a rule: normalised, minus grammar and minus directives. */
export function contentTokens(wording: string): Set<string> {
    const normalised = normaliseRuleText(operativePart(wording));
    const tokens = new Set<string>();
    for (const raw of normalised.split(' ')) {
        if (raw.length < 2) { continue; }
        if (STOPWORDS.has(raw) || MODIFIERS.has(raw)) { continue; }
        tokens.add(singular(raw));
    }
    return tokens;
}

/**
 * How much of the shorter rule's topic the longer one covers (`0..1`).
 *
 * Containment rather than Jaccard: `Never write tests for UI code` is about the
 * same topic as `Always write tests`, and a symmetric measure would call that 0.4
 * and miss the conflict. Measured after the narrowing clause is removed, so
 * `… except when the change is documentation-only` still matches its parent rule.
 */
export function topicOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
    if (a.size === 0 || b.size === 0) { return 0; }
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    let shared = 0;
    for (const token of small) {
        if (large.has(token)) { shared += 1; }
    }
    return shared / small.size;
}

/** Topic overlap above which two rules are about the same thing at all. */
export const TOPIC_OVERLAP_THRESHOLD = 0.6;

/**
 * True when two `applyTo` glob lists may select the same file.
 *
 * Deliberately conservative: equal globs, a whole-tree glob on either side, or one
 * glob being a `dir/**` prefix of the other. A subtler overlap is *not* claimed,
 * because a false "these files conflict" is worse than a missed one — the missed
 * case still shows up as a rule-level conflict between the two rules.
 */
export function globsMayOverlap(left: readonly string[], right: readonly string[]): boolean {
    if (left.length === 0 || right.length === 0) { return false; }
    if (matchesEveryPath(left) || matchesEveryPath(right)) { return true; }
    /** The literal directory prefix of a glob (`src/**` → `src`). */
    const prefixOf = (glob: string): string => normaliseGlobPath(glob).replace(/\/?\*\*.*$/, '');

    for (const rawLeft of left) {
        const normalisedLeft = normaliseGlobPath(rawLeft);
        for (const rawRight of right) {
            const normalisedRight = normaliseGlobPath(rawRight);
            if (normalisedLeft === normalisedRight) { return true; }
            const leftPrefix = prefixOf(rawLeft);
            const rightPrefix = prefixOf(rawRight);
            if (leftPrefix !== '' && (normalisedRight === leftPrefix || normalisedRight.startsWith(`${leftPrefix}/`))) {
                return true;
            }
            if (rightPrefix !== '' && (normalisedLeft === rightPrefix || normalisedLeft.startsWith(`${rightPrefix}/`))) {
                return true;
            }
        }
    }
    return false;
}


// ── P3-A: the deterministic checks ───────────────────────────────────────────

/** What the deterministic layer found, plus the pairs a model may be asked about. */
export interface DeterministicResult {
    findings: ValidationFinding[];
    /** Pairs the layer could not settle alone; empty means nothing to adjudicate. */
    pairs: AdjudicationPair[];
    notes: string[];
}

export interface DeterministicOptions {
    /** Near-duplicate similarity threshold; defaults to `ruleKey`'s threshold. */
    similarityThreshold?: number;
}

/** A similarity threshold that is a fraction in `0..1`, or the default. */
function similarityThresholdOf(value: number | undefined): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1
        ? value
        : NEAR_DUPLICATE_THRESHOLD;
}

/** Keeps a reported similarity at two decimals, so the text is stable. */
function roundSimilarity(value: number): number {
    return Math.round(value * 100) / 100;
}

/** The finding id: the kind plus the ids involved, sorted. */
function findingId(kind: FindingKind, instructionIds: readonly string[]): string {
    return instructionIds.length === 0 ? `${kind}:set` : `${kind}:${instructionIds.join('+')}`;
}

/** A fragment a finding quotes. */
function quote(rule: ValidatableRule, field: FindingField, text: string): FindingQuote {
    return { instructionId: rule.instructionId, field, text };
}

/**
 * The rule whose wording a duplicate finding says to keep.
 *
 * Registry order first (the rule the user has seen longest), then id — so the
 * choice is a documented rule rather than whichever copy happened to load first.
 */
function pickSurvivor(rules: readonly ValidatableRule[]): ValidatableRule {
    return [...rules].sort((a, b) => {
        const orderA = a.order ?? Number.MAX_SAFE_INTEGER;
        const orderB = b.order ?? Number.MAX_SAFE_INTEGER;
        if (orderA !== orderB) { return orderA - orderB; }
        return a.instructionId.localeCompare(b.instructionId);
    })[0];
}

/** One side of an adjudication pair. */
function adjudicationSide(rule: ValidatableRule): AdjudicationPair['left'] {
    return { instructionId: rule.instructionId, wording: rule.wording, category: rule.category };
}

/** Every qualifier clause of a pair, as quotes. */
function qualifierQuotes(
    left: ValidatableRule,
    leftClause: string | undefined,
    right: ValidatableRule,
    rightClause: string | undefined,
): FindingQuote[] {
    const quotes: FindingQuote[] = [];
    if (leftClause !== undefined) { quotes.push(quote(left, 'qualifier', leftClause)); }
    if (rightClause !== undefined) { quotes.push(quote(right, 'qualifier', rightClause)); }
    return quotes;
}

/** The `applyTo` quote of a rule, when it has globs. */
function globQuotes(rule: ValidatableRule): FindingQuote[] {
    const globs = rule.conditions?.appliesTo ?? [];
    return globs.length === 0
        ? []
        : [quote(rule, 'appliesTo', globs.map(glob => `"${glob}"`).join(', '))];
}


/**
 * Decides what kind of conflict, if any, a pair of same-topic rules is.
 *
 * The order of the questions is the whole point of the check:
 *   1. opposite obligations with a qualifier       → conditional exception
 *   2. opposite obligations for non-overlapping globs → not a conflict at all
 *   3. opposite obligations under overlapping globs → scope conflict
 *   4. opposite obligations with no qualifier      → contradiction
 *   5. same obligation, one side qualified         → conditional exception
 *
 * Conflating 1 and 4 is the fastest way to make this feature annoying, so a
 * qualifier is looked for *before* a contradiction is reported.
 */
function classifyPair(
    left: ValidatableRule,
    right: ValidatableRule,
): { finding?: ValidationFinding; pair?: AdjudicationPair } {
    const leftClause = narrowingClause(left.wording);
    const rightClause = narrowingClause(right.wording);
    const leftGlobs = left.conditions?.appliesTo ?? [];
    const rightGlobs = right.conditions?.appliesTo ?? [];
    const opposite = isNegative(left.wording) !== isNegative(right.wording);
    const ids = [left.instructionId, right.instructionId].sort();
    const bothQuoted = [quote(left, 'wording', left.wording), quote(right, 'wording', right.wording)];

    const exception = (explanation: string, quotes: FindingQuote[]): { finding: ValidationFinding } => ({
        finding: {
            id: findingId('conditional-exception', ids),
            kind: 'conditional-exception',
            severity: FINDING_SEVERITY['conditional-exception'],
            engine: 'deterministic',
            instructionIds: ids,
            explanation,
            quotes: [...bothQuoted, ...quotes],
        },
    });

    if (opposite && (leftClause !== undefined || rightClause !== undefined)) {
        return exception(
            `${ids.join(' and ')} oblige opposite things, but one of them is narrowed by a qualifier, so this is a `
            + 'conditional exception rather than a contradiction — both can hold at once. Confirm the exception covers '
            + 'what you meant.',
            qualifierQuotes(left, leftClause, right, rightClause),
        );
    }

    if (!opposite) {
        if ((leftClause === undefined) === (rightClause === undefined)) { return {}; }
        return exception(
            `${ids.join(' and ')} state the same obligation and exactly one of them is narrowed by a qualifier. That `
            + 'reads as an exception to the general rule; confirm the exception is intended.',
            qualifierQuotes(left, leftClause, right, rightClause),
        );
    }

    const globScoped = leftGlobs.length > 0 && rightGlobs.length > 0;
    if (globScoped && !globsMayOverlap(leftGlobs, rightGlobs)) {
        // Opposite obligations for files that never overlap are not a conflict.
        return {};
    }
    if (globScoped) {
        return {
            finding: {
                id: findingId('scope-conflict', ids),
                kind: 'scope-conflict',
                severity: FINDING_SEVERITY['scope-conflict'],
                engine: 'deterministic',
                instructionIds: ids,
                explanation: `${ids.join(' and ')} oblige opposite things for files that overlap; decide which scope `
                    + 'wins, or narrow one of the globs.',
                quotes: [...bothQuoted, ...globQuotes(left), ...globQuotes(right)],
            },
        };
    }

    return {
        finding: {
            id: findingId('contradiction', ids),
            kind: 'contradiction',
            severity: FINDING_SEVERITY.contradiction,
            engine: 'deterministic',
            instructionIds: ids,
            explanation: `${ids.join(' and ')} oblige opposite things: one requires what the other forbids, and `
                + 'neither is limited by a qualifier. Decide which one you mean.',
            quotes: bothQuoted,
        },
        pair: {
            pairId: `possible-contradiction:${ids.join('+')}`,
            kind: 'possible-contradiction',
            left: adjudicationSide(left),
            right: adjudicationSide(right),
        },
    };
}


/** `blocked` before `warning`, then the vocabulary order, then the ids. Stable. */
const SEVERITY_ORDER: Readonly<Record<FindingSeverity, number>> = { blocked: 0, warning: 1 };

/**
 * The report order of a finding list.
 *
 * The order is a function of the findings alone — never of the input order — so
 * two runs over the same set produce the same list, which is what the determinism
 * test compares.
 */
export function sortFindings(findings: readonly ValidationFinding[]): ValidationFinding[] {
    return [...findings].sort((a, b) =>
        SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
        || FINDING_KINDS.indexOf(a.kind) - FINDING_KINDS.indexOf(b.kind)
        || a.instructionIds.join('|').localeCompare(b.instructionIds.join('|'))
        || a.id.localeCompare(b.id));
}

/** The safety finding as one line of an explanation. */
function describeSafety(findings: readonly InstructionSafetyFinding[]): string {
    const kinds = [...new Set(findings.map(finding => finding.kind))].sort();
    return findings.map(finding => `${finding.kind} (${finding.rule}: ${finding.found})`).join(', ')
        + `; ${kinds.join('/')} wording needs a distinct confirmation before it can be deployed`;
}

/**
 * Every check that needs no model.
 *
 * Synchronous on purpose: the deterministic half must be testable and complete on
 * its own terms, with the model layer (`validateInstructions`) a separate step that
 * can only ever *withdraw a suspicion*, never a conflict.
 *
 * Pairs are compared once per distinct wording, using the duplicate group's
 * survivor: two rules that say the same thing are reported as an `exact-duplicate`,
 * and a conflict is reported against the wording's survivor rather than once per
 * copy. That keeps a duplicate-heavy set from producing a combinatorial wall of
 * findings while still naming what conflicts with what.
 */
export function runDeterministicChecks(
    rules: readonly ValidatableRule[],
    options: DeterministicOptions = {},
): DeterministicResult {
    const threshold = similarityThresholdOf(options.similarityThreshold);
    const notes: string[] = [];
    const findings: ValidationFinding[] = [];
    const pairs: AdjudicationPair[] = [];
    const reported = new Set<string>();

    // One rule per id, in id order: every downstream decision is reproducible.
    const byId = new Map<string, ValidatableRule>();
    for (const rule of rules) {
        if (byId.has(rule.instructionId)) {
            notes.push(`"${rule.instructionId}" was supplied more than once; only the first occurrence was checked`);
            continue;
        }
        byId.set(rule.instructionId, rule);
    }
    const sorted = [...byId.values()].sort((a, b) => a.instructionId.localeCompare(b.instructionId));

    // Group by normalised wording: this is what "the same rule" means as text.
    const byNormalised = new Map<string, ValidatableRule[]>();
    for (const rule of sorted) {
        const key = normaliseRuleText(rule.wording);
        if (key === '') {
            notes.push(`"${rule.instructionId}" has no comparable text (empty or punctuation only), so it was not compared`);
            continue;
        }
        const bucket = byNormalised.get(key) ?? [];
        bucket.push(rule);
        byNormalised.set(key, bucket);
    }
    const keys = [...byNormalised.keys()].sort();

    const push = (finding: ValidationFinding): void => {
        if (reported.has(finding.id)) { return; }
        reported.add(finding.id);
        findings.push(finding);
    };

    for (const key of keys) {
        const bucket = byNormalised.get(key) ?? [];
        if (bucket.length < 2) { continue; }
        const survivor = pickSurvivor(bucket);
        const ids = bucket.map(rule => rule.instructionId).sort();
        push({
            id: findingId('exact-duplicate', ids),
            kind: 'exact-duplicate',
            severity: FINDING_SEVERITY['exact-duplicate'],
            engine: 'deterministic',
            instructionIds: ids,
            survivorId: survivor.instructionId,
            explanation: `${ids.length} rules carry the same wording once whitespace, case and punctuation are ignored; `
                + `keep "${survivor.instructionId}" and remove the others. Nothing is removed automatically.`,
            quotes: bucket.map(rule => quote(rule, 'wording', rule.wording)),
        });
    }

    for (let i = 0; i < keys.length; i += 1) {
        for (let j = i + 1; j < keys.length; j += 1) {
            const left = pickSurvivor(byNormalised.get(keys[i]) ?? []);
            const right = pickSurvivor(byNormalised.get(keys[j]) ?? []);
            if (!left || !right) { continue; }
            const ids = [left.instructionId, right.instructionId].sort();

            // Two rules deliberately aimed at files that never overlap are a scoped
            // pair, not a duplicate: `src/**` tabs and `docs/**` no-tabs can both hold.
            const leftGlobs = left.conditions?.appliesTo ?? [];
            const rightGlobs = right.conditions?.appliesTo ?? [];
            if (leftGlobs.length > 0 && rightGlobs.length > 0 && !globsMayOverlap(leftGlobs, rightGlobs)) {
                continue;
            }

            // Same topic? Only then can two rules be in tension at all. Two measures
            // are combined, as the plan asks: Jaccard over the normalised token
            // stream, and containment of the shorter rule's topic.
            const leftTopic = contentTokens(left.wording);
            const rightTopic = contentTokens(right.wording);
            const overlap = topicOverlap(leftTopic, rightTopic);
            const conflict = overlap >= TOPIC_OVERLAP_THRESHOLD ? classifyPair(left, right) : {};
            if (conflict.finding) { push(conflict.finding); }
            if (conflict.pair) { pairs.push(conflict.pair); }

            // A conflict is the stronger statement; a near-duplicate would only repeat it.
            if (conflict.finding) { continue; }
            const similarity = Math.max(tokenSimilarity(keys[i], keys[j]), overlap);
            if (similarity < threshold) { continue; }
            push({
                id: findingId('near-duplicate', ids),
                kind: 'near-duplicate',
                severity: FINDING_SEVERITY['near-duplicate'],
                engine: 'deterministic',
                instructionIds: ids,
                survivorId: pickSurvivor([left, right]).instructionId,
                explanation: `${ids.join(' and ')} overlap by ${roundSimilarity(similarity) * 100}% once their `
                    + `significant words are compared (threshold ${roundSimilarity(threshold) * 100}%); one may be `
                    + 'reducible to the other.',
                quotes: [quote(left, 'wording', left.wording), quote(right, 'wording', right.wording)],
                similarity: roundSimilarity(similarity),
            });
            pairs.push({
                pairId: `near-duplicate:${ids.join('+')}`,
                kind: 'near-duplicate',
                left: adjudicationSide(left),
                right: adjudicationSide(right),
            });
        }
    }


    // Safety, partial evidence and unre-findable quotes come straight from the
    // Phase 2 record: this phase surfaces them, it does not lint again.
    for (const rule of sorted) {
        const safety = rule.safety ?? [];
        if (safety.length > 0) {
            push({
                id: findingId('safety-lint', [rule.instructionId]),
                kind: 'safety-lint',
                severity: FINDING_SEVERITY['safety-lint'],
                engine: 'deterministic',
                instructionIds: [rule.instructionId],
                explanation: describeSafety(safety),
                quotes: safety.map(finding => quote(rule, 'safety', `${finding.rule}: ${finding.found}`)),
            });
        }

        const evidence = rule.evidence ?? [];
        const partialRefs = evidence.filter(ref => ref.sessionTruncated === true || ref.messageSkipped === true);
        if (rule.partialEvidence === true || partialRefs.length > 0) {
            push({
                id: findingId('partial-evidence', [rule.instructionId]),
                kind: 'partial-evidence',
                severity: FINDING_SEVERITY['partial-evidence'],
                engine: 'deterministic',
                instructionIds: [rule.instructionId],
                explanation: 'some evidence came from a truncated transcript or a skipped turn, so the wording was '
                    + 'recovered from less context than the rest of the set; confidence should be read as lower.',
                quotes: partialRefs.map(ref => quote(
                    rule,
                    'evidence',
                    ref.quote ?? `${ref.sessionId}#${ref.messageIndex}`,
                )),
            });
        }

        const missingRefs = evidence.filter(ref =>
            ref.stale === true || ((ref.quote ?? '') === '' && (ref.quoteHash ?? '') === ''));
        if (missingRefs.length > 0) {
            push({
                id: findingId('quote-missing', [rule.instructionId]),
                kind: 'quote-missing',
                severity: FINDING_SEVERITY['quote-missing'],
                engine: 'deterministic',
                instructionIds: [rule.instructionId],
                explanation: 'the evidence behind this rule can no longer be re-found or was never quotable, so it '
                    + 'cannot be re-verified. The rule is kept and flagged, never dropped.',
                quotes: missingRefs.map(ref => quote(
                    rule,
                    'evidence',
                    ref.staleReason ?? ref.quote ?? `${ref.sessionId}#${ref.messageIndex}`,
                )),
            });
        }
    }

    if (sorted.length === 0) {
        notes.push('there are no rules to check, so no finding could be produced');
    }

    return { findings: sortFindings(findings), pairs, notes };
}


// ── P3-C: the budget evaluator ───────────────────────────────────────────────

/** One rule the budget measures, kept so the remedies can name it. */
export interface BudgetRule {
    instructionId: string;
    wording: string;
}

/** An explicit, recorded decision to use different thresholds for one run. */
export interface BudgetOverride {
    warnTokens: number;
    blockTokens: number;
    /** ISO timestamp of the decision — supplied by the caller, because this module has no clock. */
    at: string;
    /** Why the thresholds were overridden. Stored with the figures, not instead of them. */
    reason: string;
}

/** A concrete action that would reduce the set. Proposed, never applied. */
export interface BudgetRemedy {
    action: 'shorten' | 'group' | 'remove-redundant';
    instructionIds: string[];
    detail: string;
}

export interface BudgetInput {
    /** The document the figures are measured on — the formatter's real output. */
    rendered: string;
    /** The rules that document carries, for the remedies. */
    rules: readonly BudgetRule[];
    /** `chatwizard.instructions.budget.warnTokens`. */
    warnTokens?: number;
    /** `chatwizard.instructions.budget.blockTokens`. */
    blockTokens?: number;
    /** Set when the caller explicitly overrode the settings for this run. */
    override?: BudgetOverride;
}

/**
 * The budget DTO the Explorer header shows (P3-C handoff).
 *
 * Two figures, labelled differently: `estimatedTokens` is the repo's ±10% estimate
 * and `bytes` is exact. They are measured on the *rendered* document, so a formatter
 * that doubles the token count publishes that fact instead of hiding it.
 */
export interface BudgetEvaluation {
    /** Always `rendered`: the figures describe the document, not a model of it. */
    measuredOn: 'rendered';
    bytes: number;
    estimatedTokens: number;
    estimateLabel: string;
    /** Bytes of the rule wordings alone. */
    wordingBytes: number;
    /** `bytes − wordingBytes`: headings, bullets, separators, frontmatter. */
    overheadBytes: number;
    warnTokens: number;
    blockTokens: number;
    /** Advisory only: a threshold never truncates or drops a rule. */
    state: 'ok' | 'warn' | 'block';
    ruleCount: number;
    remedies: BudgetRemedy[];
    /** The recorded override, when one was used. */
    override: BudgetOverride | null;
}

/** A threshold that is a non-negative integer, or `null` when it is unusable. */
function usableThreshold(value: number | undefined): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.round(value)
        : null;
}

/** The rules a set of remedies points at, longest first. */
function heaviestRules(rules: readonly BudgetRule[], limit: number): BudgetRule[] {
    const byId = new Map<string, BudgetRule>();
    for (const rule of rules) {
        if (!byId.has(rule.instructionId)) { byId.set(rule.instructionId, rule); }
    }
    return [...byId.values()]
        .sort((a, b) => utf8Bytes(b.wording) - utf8Bytes(a.wording)
            || a.instructionId.localeCompare(b.instructionId))
        .slice(0, limit);
}

/**
 * Concrete ways to get under the budget, in a stable order.
 *
 * Deliberately *only* suggestions: the plan forbids truncation, and a validator
 * that silently shortened a rule would be changing the user's meaning.
 */
function budgetRemedies(
    rules: readonly BudgetRule[],
    bytes: number,
    overheadBytes: number,
    ruleCount: number,
): BudgetRemedy[] {
    const remedies: BudgetRemedy[] = [];
    const byId = new Map<string, BudgetRule>();
    for (const rule of rules) {
        if (!byId.has(rule.instructionId)) { byId.set(rule.instructionId, rule); }
    }

    // Rules that say the same thing are the cheapest bytes to recover.
    const byNormalised = new Map<string, BudgetRule[]>();
    for (const rule of byId.values()) {
        const key = normaliseRuleText(rule.wording);
        if (key === '') { continue; }
        const bucket = byNormalised.get(key) ?? [];
        bucket.push(rule);
        byNormalised.set(key, bucket);
    }
    for (const key of [...byNormalised.keys()].sort()) {
        const bucket = byNormalised.get(key) ?? [];
        if (bucket.length < 2) { continue; }
        const ids = bucket.map(rule => rule.instructionId).sort();
        const wasted = ids.slice(1).reduce((total, id) => total + utf8Bytes(byId.get(id)?.wording ?? ''), 0);
        remedies.push({
            action: 'remove-redundant',
            instructionIds: ids,
            detail: `${ids.length} rules share the same wording; keeping one removes ${wasted} bytes`,
        });
    }

    for (const rule of heaviestRules(rules, 3)) {
        const size = utf8Bytes(rule.wording);
        if (size <= 80) { continue; }
        const preview = rule.wording.length > 60 ? `${rule.wording.slice(0, 60)}…` : rule.wording;
        remedies.push({
            action: 'shorten',
            instructionIds: [rule.instructionId],
            detail: `"${preview}" is ${size} bytes; shortening it is the largest single saving available`,
        });
    }

    if (ruleCount >= 8 && bytes > 0 && overheadBytes * 100 >= bytes * 15) {
        remedies.push({
            action: 'group',
            instructionIds: [],
            detail: `${overheadBytes} of ${bytes} bytes are formatting (${Math.round((overheadBytes / bytes) * 100)}%); `
                + 'fewer, larger sections reduce that, and the renderer already groups by category',
        });
    }

    return remedies.slice(0, 8);
}


/**
 * Measures the *effective* set against the two thresholds.
 *
 * The text passed in is what the renderer would write, so the overhead of headings,
 * bullets and frontmatter is inside the figure rather than beside it. Thresholds
 * resolve in this order: explicit override → supplied setting → documented default.
 */
export function evaluateBudget(input: BudgetInput): BudgetEvaluation {
    const override = input.override ?? null;
    const warnTokens = usableThreshold(override?.warnTokens)
        ?? usableThreshold(input.warnTokens)
        ?? DEFAULT_WARN_TOKENS;
    const blockTokens = usableThreshold(override?.blockTokens)
        ?? usableThreshold(input.blockTokens)
        ?? DEFAULT_BLOCK_TOKENS;

    const rendered = input.rendered ?? '';
    const bytes = utf8Bytes(rendered);
    const estimatedTokens = countTokens(rendered);

    const seen = new Set<string>();
    let wordingBytes = 0;
    let ruleCount = 0;
    for (const rule of input.rules) {
        if (seen.has(rule.instructionId)) { continue; }
        seen.add(rule.instructionId);
        wordingBytes += utf8Bytes(rule.wording);
        ruleCount += 1;
    }
    const overheadBytes = bytes - wordingBytes;

    const state: BudgetEvaluation['state'] = estimatedTokens >= blockTokens
        ? 'block'
        : (estimatedTokens >= warnTokens ? 'warn' : 'ok');

    return {
        measuredOn: 'rendered',
        bytes,
        estimatedTokens,
        estimateLabel: TOKEN_ESTIMATE_LABEL,
        wordingBytes,
        overheadBytes,
        warnTokens,
        blockTokens,
        state,
        ruleCount,
        remedies: state === 'ok' ? [] : budgetRemedies(input.rules, bytes, overheadBytes, ruleCount),
        override,
    };
}

/**
 * The budget as a finding, so the report has one list rather than two.
 *
 * `budget-warn` is a warning and `budget-block` is blocked; both name the heaviest
 * rules so the UI can jump to what costs the most, and neither drops anything.
 */
export function budgetFindings(
    evaluation: BudgetEvaluation,
    rules: readonly BudgetRule[],
): ValidationFinding[] {
    if (evaluation.state === 'ok') { return []; }
    const kind: FindingKind = evaluation.state === 'block' ? 'budget-block' : 'budget-warn';
    const heaviest = heaviestRules(rules, 5);
    const remedyNote = evaluation.remedies.length === 0
        ? 'no automatic remedy is available; shorten or remove rules by hand'
        : `${evaluation.remedies.length} remedy(ies) are proposed for approval`;
    const explanation = `the rendered set is ${evaluation.estimatedTokens} ${evaluation.estimateLabel} against `
        + `warn ${evaluation.warnTokens} / block ${evaluation.blockTokens}; ${evaluation.bytes} bytes exact, `
        + `of which ${evaluation.overheadBytes} are formatting overhead. Nothing was truncated; ${remedyNote}.`;
    return [{
        id: findingId(kind, []),
        kind,
        severity: FINDING_SEVERITY[kind],
        engine: 'deterministic',
        // Ranked, not sorted: the heaviest rule comes first so the UI can jump
        // straight to what costs the most. The ranking itself is deterministic.
        instructionIds: heaviest.map(rule => rule.instructionId),
        explanation,
        quotes: heaviest.map(rule => ({
            instructionId: rule.instructionId,
            field: 'wording' as const,
            text: rule.wording,
        })),
    }];
}


// ── P3-B: adjudication, applied honestly ─────────────────────────────────────

/** What happened to one pair, whether or not it ended up as a finding. */
export interface AdjudicationDecision {
    pairId: string;
    kind: AdjudicationPairKind;
    verdict: AdjudicationVerdictValue;
    instructionIds: string[];
}

/** The adjudication half of the report: what was asked, what came back. */
export interface AdjudicationReport {
    /** `unavailable` when no model answered; the deterministic findings still stand. */
    status: 'unavailable' | 'applied' | 'partial';
    /** Pairs the deterministic layer could not settle. */
    requested: number;
    /** Pairs a valid verdict came back for. */
    answered: number;
    /** Verdicts dropped by schema validation (unknown pair id, bad word, repeat). */
    rejected: number;
    decisions: AdjudicationDecision[];
    /** One honest sentence, always present. */
    note: string;
}

export interface ValidationInput {
    rules: readonly ValidatableRule[];
    /** Pre-computed on the rendered document (see {@link evaluateBudget}). */
    budget?: BudgetEvaluation;
    /** Near-duplicate threshold override; the configured value is the default. */
    similarityThreshold?: number;
    /**
     * Optional model adjudication. Omit it — or pass
     * `createModelAdjudicator({ complete: async () => null })` — and the report
     * says semantic adjudication was unavailable while staying complete for
     * everything deterministically detectable.
     */
    adjudicator?: ValidatorAdjudicator;
}

export interface ValidationCounts {
    blocked: number;
    warning: number;
    deterministic: number;
    llm: number;
}

/** The report the panel and the deploy gate read. */
export interface ValidationReport {
    contractVersion: number;
    /** `blocked` first, then the vocabulary order. Stable for identical input. */
    findings: ValidationFinding[];
    counts: ValidationCounts;
    /** Distinct rules that were checked. */
    rulesChecked: number;
    /** Rules with no finding at all. */
    cleanInstructionIds: string[];
    /** The budget the findings were computed against, when one was supplied. */
    budget: BudgetEvaluation | null;
    adjudication: AdjudicationReport;
    notes: string[];
}

/** The report when no model took part. */
function unavailableAdjudication(requested: number, note?: string): AdjudicationReport {
    return {
        status: 'unavailable',
        requested,
        answered: 0,
        rejected: 0,
        decisions: [],
        note: note ?? SEMANTIC_ADJUDICATION_UNAVAILABLE,
    };
}

/** The pair id a finding was offered under. */
function pairIdOf(finding: ValidationFinding): string | null {
    if (finding.kind === 'near-duplicate') { return `near-duplicate:${finding.instructionIds.join('+')}`; }
    if (finding.kind === 'contradiction') { return `possible-contradiction:${finding.instructionIds.join('+')}`; }
    return null;
}

/**
 * Applies model verdicts to the deterministic findings.
 *
 * The asymmetry is the point: a model may **withdraw a suspicion** (a
 * near-duplicate it reads as two different rules), and it may **never** withdraw a
 * conflict or add a finding. A contradiction keeps its blocked severity and gains a
 * sentence saying what the model thought, so a reader is never told that a model
 * "cleared" a conflict the wording clearly shows. Nothing here can add or delete a
 * rule — the rule list is never touched.
 */
export function applyAdjudication(
    findings: readonly ValidationFinding[],
    answer: AdjudicationAnswerForApply,
): { findings: ValidationFinding[]; decisions: AdjudicationDecision[] } {
    const verdictByPair = new Map(answer.verdicts.map(verdict => [verdict.pairId, verdict.verdict]));
    const decisions: AdjudicationDecision[] = [];
    const kept: ValidationFinding[] = [];

    for (const finding of findings) {
        const pairId = pairIdOf(finding);
        const verdict = pairId === null ? undefined : verdictByPair.get(pairId);
        if (pairId === null || verdict === undefined) {
            kept.push(finding);
            continue;
        }
        decisions.push({
            pairId,
            kind: finding.kind === 'near-duplicate' ? 'near-duplicate' : 'possible-contradiction',
            verdict,
            instructionIds: [...finding.instructionIds],
        });

        if (finding.kind === 'near-duplicate') {
            if (verdict === 'different') {
                // The suspicion is withdrawn — recorded above, so it is not silent.
                continue;
            }
            kept.push({
                ...finding,
                engine: 'llm',
                modelVerdict: verdict,
                explanation: `${finding.explanation} A model read the two wordings as the same instruction, which `
                    + 'agrees with the overlap.',
            });
            continue;
        }

        kept.push({
            ...finding,
            modelVerdict: verdict,
            explanation: `${finding.explanation} A model read the two wordings as `
                + `${verdict === 'same' ? 'the same instruction' : 'different instructions'}; the conflict is still `
                + 'reported, because a model may not withdraw a wording conflict.',
        });
    }

    return { findings: sortFindings(kept), decisions };
}

/** The verdict list {@link applyAdjudication} consumes. */
export interface AdjudicationAnswerForApply {
    verdicts: readonly { pairId: string; verdict: AdjudicationVerdictValue }[];
    rejected?: number;
}


/**
 * Runs every check and returns the report.
 *
 * The order is the integration order of the phase: deterministic checks → budget →
 * adjudication. Each layer is testable alone (`runDeterministicChecks`,
 * `evaluateBudget`, `applyAdjudication`), and a failure of the model layer can only
 * reduce what is *reported*, never what is checked.
 */
export async function validateInstructions(input: ValidationInput): Promise<ValidationReport> {
    const deterministic = runDeterministicChecks(input.rules, {
        similarityThreshold: input.similarityThreshold,
    });
    const notes: string[] = [...deterministic.notes];

    const budgetRules: BudgetRule[] = input.rules.map(rule => ({
        instructionId: rule.instructionId,
        wording: rule.wording,
    }));
    const budget = input.budget ?? null;
    if (budget === null) {
        notes.push('no budget was supplied, so no size finding is reported; pass the rendered set to measure it');
    }

    const merged = new Map<string, ValidationFinding>();
    for (const finding of [...deterministic.findings, ...(budget ? budgetFindings(budget, budgetRules) : [])]) {
        if (!merged.has(finding.id)) { merged.set(finding.id, finding); }
    }
    let findings = sortFindings([...merged.values()]);

    let adjudication = unavailableAdjudication(deterministic.pairs.length);
    if (input.adjudicator === undefined) {
        notes.push('no adjudicator was supplied, so findings are deterministic only and semantic checks are incomplete');
    } else if (deterministic.pairs.length > 0) {
        // An injected adjudicator is untrusted too: a thrown error means "no model",
        // never a crashed validation run.
        let answer: Awaited<ReturnType<ValidatorAdjudicator>> = null;
        try {
            answer = await input.adjudicator(deterministic.pairs);
        } catch {
            notes.push('the adjudicator threw, so the deterministic verdicts are reported unchanged');
        }
        const sanitised = answer === null
            ? null
            : sanitiseAdjudicationAnswer(answer, deterministic.pairs);
        if (sanitised === null) {
            notes.push('the adjudicator did not return a usable answer, so the deterministic verdicts are reported unchanged');
        } else {
            const applied = applyAdjudication(findings, sanitised);
            findings = applied.findings;
            const answered = sanitised.verdicts.length;
            const status: AdjudicationReport['status'] = answered === deterministic.pairs.length
                ? 'applied'
                : (answered === 0 ? 'unavailable' : 'partial');
            adjudication = {
                status,
                requested: deterministic.pairs.length,
                answered,
                rejected: sanitised.rejected,
                decisions: applied.decisions.sort((a, b) => a.pairId.localeCompare(b.pairId)),
                note: status === 'unavailable'
                    ? SEMANTIC_ADJUDICATION_UNAVAILABLE
                    : `the model was asked about ${deterministic.pairs.length} pair(s) and answered ${answered}; `
                        + 'a model may withdraw a near-duplicate, never a conflict',
            };
            if (sanitised.rejected > 0) {
                notes.push(`${sanitised.rejected} model verdict(s) were dropped by schema validation`);
            }
        }
    }

    const distinctIds = [...new Set(input.rules.map(rule => rule.instructionId))].sort();
    const involved = new Set(findings.flatMap(finding => finding.instructionIds));
    const counts: ValidationCounts = {
        blocked: findings.filter(finding => finding.severity === 'blocked').length,
        warning: findings.filter(finding => finding.severity === 'warning').length,
        deterministic: findings.filter(finding => finding.engine === 'deterministic').length,
        llm: findings.filter(finding => finding.engine === 'llm').length,
    };
    if (counts.blocked === 0) {
        notes.push('no blocking finding: deployment is not gated by this report');
    } else {
        notes.push(`${counts.blocked} blocking finding(s): resolve them, or record an explicit override, before deploying`);
    }

    return {
        contractVersion: VALIDATOR_CONTRACT_VERSION,
        findings,
        counts,
        rulesChecked: distinctIds.length,
        cleanInstructionIds: distinctIds.filter(id => !involved.has(id)),
        budget,
        adjudication,
        notes,
    };
}

/** Re-exported so a caller does not have to import two modules to build an adjudicator. */
export { createModelAdjudicator };
export type { AdjudicatorOptions } from './adjudication';

