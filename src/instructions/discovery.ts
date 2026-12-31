// src/instructions/discovery.ts
//
// The discovery engine (Phase 2 / P2-A + P2-D): stream the index, keep only
// user-authored directive text, attach quote-level evidence, and decide how well
// each rule is endorsed — without ever holding a session body and without ever
// letting assistant text become a rule.
//
// The pipeline is the one the work plan draws in §5.5:
//
//   stream  →  stage 1 prefilter (deterministic, user messages only)
//           →  stage 2 optional model extraction (bounded, JSON-validated)
//           →  endorsement classification (directive / correction / repetition)
//           →  suppression against what the user already wrote
//           →  scope classification + safety lint
//           →  commit candidates, then advance the checkpoint
//
// Everything here is host-free and deterministic: same sessions in, same
// candidates out, with no timestamps of its own. The clock is only used for the
// duration figure in the report, which is not part of the candidate set.

import type { Message, Session } from '../types/index';
import { evidenceQuoteHash, serialiseRegistry, REGISTRY_SCHEMA_VERSION } from './registry';
import type {
    DiscoveryConsent,
    EvidenceType,
    InstructionCategory,
    InstructionEvidenceRef,
    InstructionRecord,
    InstructionSafetyFinding,
    InstructionScope,
    InstructionSuppression,
} from './registry';
import { normaliseRuleText, type SuppressionIndex } from './ruleKey';
import {
    classifyScope,
    DIRECTIVE_RULES,
    extractSentences,
    findQualifier,
    isBareAcknowledgement,
    lintSafety,
    looksLikeDirective,
    matchDirectives,
    startsWithRejection,
} from './discoveryText';
import type { DiscoveryCancellation, DiscoverySessionSource, ScanSessionSummary } from './discoverySource';
import {
    createEmptyScanState,
    findSessionState,
    needsProcessing,
    sessionFingerprints,
    summaryFingerprint,
    upsertSessionState,
    type DiscoveryScanState,
    type DiscoverySessionState,
    type DiscoverySink,
} from './discoveryState';
import {
    INSTRUCTIONS_LLM_MAX_TURNS,
    resolveLlmProvenance,
    type InstructionLlmTurn,
} from './llmPrompt';
// Type-only: the transport itself is imported lazily, inside `loadLlmTransport`.
import type { InstructionsLlmDeps } from './llm';

/** Bumped when the candidate shape changes in a way consumers must notice. */
export const DISCOVERY_VERSION = 1;

/** Prefix of every discovered candidate id, so the origin is visible in a log. */
export const CANDIDATE_ID_PREFIX = 'cand_';

/** How many model requests one scan may make, as a runaway guard. */
export const MAX_LLM_REQUESTS_PER_SCAN = 200;

// ── Options and result ──────────────────────────────────────────────────────

/** What the user answered when asked whether turns may be sent to a model. */
export interface DiscoveryConsentRequest {
    /** User turns that would be sent, across all requests. */
    turns: number;
    /** How many model requests that is. */
    requests: number;
    /** The provider the answer would go to (`chatwizard.llmProvider`). */
    provider: string;
    /** Never invented — see `resolveLlmProvenance`. */
    model?: string;
}

/** The model half of the scan, all of it optional. */
export interface DiscoveryLlmOptions {
    /** `chatwizard.instructions.discovery.useLlm`; `false` means zero model calls. */
    enabled: boolean;
    /**
     * What `registry.json` already recorded. `unknown` asks
     * {@link DiscoveryLlmOptions.requestConsent} before the first request.
     */
    consent?: 'granted' | 'denied' | 'unknown';
    /** Asks the user (host UI). Omitted means "no consent can be obtained". */
    requestConsent?: (request: DiscoveryConsentRequest) => Promise<DiscoveryConsent | undefined>;
    /** The configured provider, recorded in the report. */
    provider?: string;
    /** Transport injection for tests. */
    deps?: InstructionsLlmDeps;
    /** Turns per request; capped by {@link INSTRUCTIONS_LLM_MAX_TURNS}. */
    batchSize?: number;
}

/** One progress tick, so the command can drive `window.withProgress`. */
export interface DiscoveryProgress {
    /** `session` while scanning, `llm` while a request is in flight. */
    phase: 'session' | 'llm';
    /** 1-based position of the session being processed. */
    index: number;
    total: number;
    sessionId: string;
    /** Candidates accumulated so far. */
    candidates: number;
}

/** What the model stage actually did — reported, never guessed. */
export interface DiscoveryLlmReport {
    /** False when `chatwizard.instructions.discovery.useLlm` is off. */
    enabled: boolean;
    /** True when at least one model answer was usable. */
    used: boolean;
    /**
     * `off` (switch), `heuristics-only` (no model answered) or `llm`.
     * The report prints this verbatim, because "coverage reduced" is the honest
     * statement when no model is available.
     */
    mode: 'off' | 'heuristics-only' | 'llm';
    requests: number;
    accepted: number;
    rejected: number;
    provider?: string;
    model?: string;
    note?: string;
}

/** Everything one scan produced. Deterministic apart from `durationMs`. */
export interface DiscoveryRunResult {
    /** True when the cancellation token stopped the scan before the last session. */
    cancelled: boolean;
    /** Every discovered candidate, sorted by id. */
    candidates: InstructionRecord[];
    /** Ids that did not exist before this scan. */
    newCandidateIds: string[];
    /** Ids whose evidence grew or whose endorsement changed. */
    updatedCandidateIds: string[];
    /** Ids suppressed because an instruction file already says this. */
    alreadyPresentIds: string[];
    /** Ids that need the explicit "I understand the risk" confirmation. */
    requiresConfirmationIds: string[];
    sessionsScanned: number;
    sessionsSkipped: number;
    /** Sessions that disappeared from the source; their evidence is now stale. */
    sessionsStale: string[];
    /** Sessions the scan could not process, with the reason in `notes`. */
    sessionsFailed: string[];
    messagesScanned: number;
    /** Highest number of session bodies the scan held at one time (must be ≤ 1). */
    peakRetainedBodies: number;
    llm: DiscoveryLlmReport;
    /** The answer to record in `registry.json.consent`, when one was obtained. */
    consent?: DiscoveryConsent;
    durationMs: number;
    notes: string[];
}

/** Everything the scan needs, injected so it never reaches for a global. */
export interface DiscoveryOptions {
    /** Where session bodies come from, one at a time. */
    source: DiscoverySessionSource;
    /** Where committed sessions go. Omitted means "compute, do not persist". */
    sink?: DiscoverySink;
    /**
     * Candidates the registry already holds (`origin: 'discovered'`).
     *
     * Seeding from them is what makes a resumed scan converge on the same set as
     * an uninterrupted one: prior evidence is merged, never replaced.
     */
    priorCandidates?: readonly InstructionRecord[];
    /** The state loaded from `scan-state.json`. */
    state?: DiscoveryScanState;
    /** What the user already wrote in instruction files (Phase 1 handoff). */
    existing?: SuppressionIndex;
    /** `chatwizard.instructions.discovery.sinceDays`; `0` scans the whole index. */
    sinceDays?: number;
    /** The model half of the scan. */
    llm?: DiscoveryLlmOptions;
    /** Cancellation, checked between sessions and between batches. */
    signal?: DiscoveryCancellation;
    /** Progress callback (the command wires it to `window.withProgress`). */
    onProgress?: (progress: DiscoveryProgress) => void;
    /** Clock, injectable so the duration figure is testable. */
    now?: () => number;
    /** Today's ISO date for the consent record; injectable for tests. */
    today?: () => string;
}


// ── Candidate construction ──────────────────────────────────────────────────

/**
 * One candidate while the scan is still gathering evidence.
 *
 * A record is only materialised at the end ({@link materialise}), so every field
 * that depends on the *whole* evidence set — wording, endorsement, confidence,
 * safety, suppression — is computed once, from one shape, in one place. That is
 * what makes a re-run byte-identical instead of merely "equal in spirit".
 */
interface CandidateAccumulator {
    /** Normalised wording — the identity of a candidate across sessions. */
    normalised: string;
    /** Evidence by key, so the same quote is never counted twice. */
    evidence: Map<string, InstructionEvidenceRef>;
    /** Directive rule ids that matched (`always`, `instead-of`, …). */
    signals: Set<string>;
    /** Strongest directive strength seen, for the score. */
    strength: number;
    /** Which engines produced this candidate. */
    engines: Set<'heuristic' | 'llm'>;
    /** The best category a model offered. */
    category: InstructionCategory | null;
    /** Any evidence from a truncated transcript or a clipped sentence. */
    partial: boolean;
    /** Every workspace root the evidence came from. */
    workspacePaths: Set<string>;
}

/** Deterministic evidence key: one quote in one turn. */
function evidenceKey(ref: InstructionEvidenceRef): string {
    return `${ref.sessionId}|${ref.messageIndex}|${ref.messageId ?? ''}|${ref.quoteHash ?? ''}`;
}

/** Evidence order: by session, then message, then quote — stale refs last. */
function compareEvidence(a: InstructionEvidenceRef, b: InstructionEvidenceRef): number {
    const staleRank = (ref: InstructionEvidenceRef): number => (ref.stale ? 1 : 0);
    return staleRank(a) - staleRank(b)
        || a.sessionId.localeCompare(b.sessionId)
        || a.messageIndex - b.messageIndex
        || (a.quoteHash ?? '').localeCompare(b.quoteHash ?? '');
}

/**
 * The id of a candidate.
 *
 * A digest of the *normalised wording*, not a random id, because a discovery
 * re-run has to produce the same candidates byte for byte (Phase 2 exit
 * criterion) and a random id cannot. The consequence is deliberate and is the
 * reason the plan keeps wording changes out of discovery: an edited wording is a
 * *different* candidate, which Phase 3's near-duplicate validator turns into a
 * revision proposal — discovery never edits an existing rule in place.
 */
export function candidateId(wording: string): string {
    return `${CANDIDATE_ID_PREFIX}${evidenceQuoteHash(normaliseRuleText(wording)).slice(0, 16)}`;
}

/** Base score per endorsement type. */
const BASE_CONFIDENCE: Record<EvidenceType, number> = {
    directive: 0.6,
    correction: 0.75,
    repetition: 0.85,
    'endorsed-principle': 0.7,
};

/** Rounds to two decimals, so two runs cannot differ by float noise. */
function round2(value: number): number {
    return Math.round(value * 100) / 100;
}

/** Strength of every directive rule id, so a signal set can be scored. */
const DIRECTIVE_STRENGTHS: ReadonlyMap<string, number> = new Map(
    DIRECTIVE_RULES.map(rule => [rule.id, rule.strength]),
);

/**
 * The endorsement a candidate earned, and why.
 *
 * Order of precedence is the plan's: `repetition` (≥ 2 independent sessions)
 * outranks `correction` (the user rejected an assistant turn), which outranks a
 * plain `directive`. The rule that decided it is stored, so the review UI can
 * explain a score instead of showing a number.
 */
function classifyEndorsement(
    evidence: readonly InstructionEvidenceRef[],
    signals: ReadonlySet<string>,
): { evidenceType: EvidenceType; rule: string; sessions: number; partial: boolean } {
    const sessions = new Set(evidence.map(ref => ref.sessionId)).size;
    const partial = evidence.some(ref => ref.sessionTruncated === true);
    if (sessions >= 2) {
        return { evidenceType: 'repetition', rule: 'repetition:independent-sessions', sessions, partial };
    }
    const correction = evidence
        .map(ref => ref.matchedRule ?? '')
        .filter(rule => rule.startsWith('correction:'))
        .sort()[0];
    if (correction) {
        return { evidenceType: 'correction', rule: correction, sessions, partial };
    }
    return {
        evidenceType: 'directive',
        rule: `directive:${strongestDirective(signals) || 'unspecified'}`,
        sessions,
        partial,
    };
}

/** The directive id with the highest strength; ties broken by id. */
function strongestDirective(signals: ReadonlySet<string>): string {
    let best = '';
    let bestStrength = -1;
    for (const id of [...signals].sort()) {
        const strength = DIRECTIVE_STRENGTHS.get(id) ?? 0;
        if (strength > bestStrength) {
            best = id;
            bestStrength = strength;
        }
    }
    return best;
}


/** One candidate as it arrives from the stage-1 prefilter or the model stage. */
interface CandidateDraft {
    /** The verbatim quote (a substring of the user's message). */
    wording: string;
    /** The evidence ref built from the message that carried the quote. */
    evidence: InstructionEvidenceRef;
    /** Directive rule ids that matched. */
    signals: string[];
    /** `0..1` strength of the best signal. */
    strength: number;
    /** Which stage produced it. */
    engine: 'heuristic' | 'llm';
    /** The model's category, when it gave one. */
    category: InstructionCategory;
    /** True when the transcript or the quote itself is incomplete. */
    partial: boolean;
}

/** The accumulator for a normalised wording, created on first sight. */
function accumulatorFor(
    accumulators: Map<string, CandidateAccumulator>,
    normalised: string,
): CandidateAccumulator {
    const existing = accumulators.get(normalised);
    if (existing) { return existing; }
    const created: CandidateAccumulator = {
        normalised,
        evidence: new Map(),
        signals: new Set(),
        strength: 0,
        engines: new Set(),
        category: null,
        partial: false,
        workspacePaths: new Set(),
    };
    accumulators.set(normalised, created);
    return created;
}

/** Merges one draft into the accumulator for its wording. Deterministic. */
function applyDraft(
    accumulators: Map<string, CandidateAccumulator>,
    draft: CandidateDraft,
    workspacePath: string | undefined,
): void {
    const normalised = normaliseRuleText(draft.wording);
    if (normalised === '') { return; }
    const accumulator = accumulatorFor(accumulators, normalised);
    // A re-found quote clears any `stale` flag it used to carry.
    accumulator.evidence.set(evidenceKey(draft.evidence), draft.evidence);
    for (const signal of draft.signals) { accumulator.signals.add(signal); }
    accumulator.strength = Math.max(accumulator.strength, draft.strength);
    accumulator.engines.add(draft.engine);
    if (draft.category !== 'other') { accumulator.category = draft.category; }
    accumulator.partial = accumulator.partial || draft.partial;
    if (workspacePath) { accumulator.workspacePaths.add(workspacePath); }
}

/** Seeds an accumulator from a candidate a previous scan persisted. */
function seedFromRecord(
    accumulators: Map<string, CandidateAccumulator>,
    record: InstructionRecord,
): void {
    const normalised = normaliseRuleText(record.wording);
    if (normalised === '') { return; }
    const accumulator = accumulatorFor(accumulators, normalised);
    for (const ref of record.evidence ?? []) {
        accumulator.evidence.set(evidenceKey(ref), ref);
    }
    for (const signal of record.signals ?? []) { accumulator.signals.add(signal); }
    for (const signal of accumulator.signals) {
        accumulator.strength = Math.max(accumulator.strength, DIRECTIVE_STRENGTHS.get(signal) ?? 0);
    }
    accumulator.engines.add(record.extractedBy === 'llm' ? 'llm' : 'heuristic');
    if (record.category && record.category !== 'other') { accumulator.category = record.category; }
    accumulator.partial = accumulator.partial || record.partialEvidence === true;
    for (const path of record.workspacePaths ?? []) { accumulator.workspacePaths.add(path); }
}

/** Clamps and rounds a confidence figure. */
function confidenceFor(accumulator: CandidateAccumulator, endorsement: {
    evidenceType: EvidenceType;
    sessions: number;
    partial: boolean;
}): number {
    const base = BASE_CONFIDENCE[endorsement.evidenceType];
    const boost = Math.min(0.1, 0.05 * Math.max(0, endorsement.sessions - 1));
    const partialPenalty = (endorsement.partial || accumulator.partial) ? 0.15 : 0;
    const weakPenalty = accumulator.strength < 0.8 ? 0.05 : 0;
    const raw = base + boost - partialPenalty - weakPenalty;
    return round2(Math.min(0.95, Math.max(0.05, raw)));
}


/**
 * Turns one accumulator into the registry record the review UI will show.
 *
 * Every derived field is computed here and only here, in a fixed key order, from
 * the complete evidence set — which is what makes two runs byte-identical.
 */
function materialise(
    accumulator: CandidateAccumulator,
    existing: SuppressionIndex | undefined,
): InstructionRecord {
    const evidence = [...accumulator.evidence.values()].sort(compareEvidence);
    const endorsement = classifyEndorsement(evidence, accumulator.signals);
    // Prefer a live quote; fall back to a stale one so the wording never vanishes.
    const chosen = evidence.find(ref => ref.stale !== true && (ref.quote ?? '') !== '')
        ?? evidence.find(ref => (ref.quote ?? '') !== '');
    const wording = (chosen?.quote ?? accumulator.normalised).trim();
    const signals = [...accumulator.signals].sort();
    const safety: InstructionSafetyFinding[] = lintSafety(wording);
    const scope: InstructionScope = classifyScope(wording);
    const suppression = lookupSuppression(existing, wording);

    return {
        id: candidateId(wording),
        wording,
        category: accumulator.category ?? 'other',
        conditions: { appliesTo: [], qualifiers: findQualifier(wording) ?? '' },
        scope,
        evidence,
        confidence: {
            value: confidenceFor(accumulator, endorsement),
            evidenceType: endorsement.evidenceType,
        },
        extractedBy: accumulator.engines.has('llm') ? 'llm' : 'heuristic',
        origin: 'discovered',
        status: suppression ? 'already-present' : 'proposed',
        revision: 1,
        endorsementRule: endorsement.rule,
        signals,
        evidenceSessions: endorsement.sessions,
        partialEvidence: (endorsement.partial || accumulator.partial) || undefined,
        requiresExplicitConfirmation: safety.length > 0,
        safety,
        suppressedBy: suppression ?? undefined,
        workspacePaths: [...accumulator.workspacePaths].sort(),
    };
}

/** What an existing instruction file already says, if anything. */
function lookupSuppression(
    existing: SuppressionIndex | undefined,
    wording: string,
): InstructionSuppression | null {
    if (!existing) { return null; }
    const match = existing.lookup(wording);
    if (!match) { return null; }
    return {
        ruleIds: [...match.entry.ruleIds],
        files: [...match.entry.files],
        match: match.match,
        similarity: match.match === 'near' ? match.similarity : undefined,
    };
}

/** Every accumulator as a record, sorted by id. */
function materialiseAll(
    accumulators: Map<string, CandidateAccumulator>,
    existing: SuppressionIndex | undefined,
): InstructionRecord[] {
    return [...accumulators.values()]
        .map(accumulator => materialise(accumulator, existing))
        .sort((a, b) => a.id.localeCompare(b.id));
}

/** Deterministic text of a candidate set — the idempotency test's comparison. */
export function serialiseCandidates(candidates: readonly InstructionRecord[]): string {
    return serialiseRegistry({
        schemaVersion: REGISTRY_SCHEMA_VERSION,
        instructions: [...candidates],
        evidence: [],
        consent: {},
        revisions: [],
    });
}

/** Ids of the candidates this session contributed evidence to, sorted. */
function candidateIdsForSession(
    accumulators: Map<string, CandidateAccumulator>,
    sessionId: string,
): string[] {
    const ids: string[] = [];
    for (const accumulator of accumulators.values()) {
        const ref = [...accumulator.evidence.values()].find(entry => entry.sessionId === sessionId);
        if (!ref) { continue; }
        ids.push(candidateId(ref.quote ?? accumulator.normalised));
    }
    return [...new Set(ids)].sort();
}

/**
 * Flags evidence whose quote is no longer in a session that was just re-read.
 *
 * This is the "a rule whose quote no longer exists is flagged, never silently
 * kept or deleted" rule (§5.2). A reprocessed session reports the quotes it still
 * contains; anything else it used to justify is marked stale with a reason the
 * review UI can show.
 */
function markVanishedQuotes(
    accumulators: Map<string, CandidateAccumulator>,
    sessionId: string,
    foundQuoteHashes: ReadonlySet<string>,
    reason: string,
): number {
    let marked = 0;
    for (const accumulator of accumulators.values()) {
        for (const [key, ref] of accumulator.evidence) {
            if (ref.sessionId !== sessionId || ref.stale) { continue; }
            if (foundQuoteHashes.has(ref.quoteHash ?? '')) { continue; }
            accumulator.evidence.set(key, { ...ref, stale: true, staleReason: reason });
            marked += 1;
        }
    }
    return marked;
}


// ── Stage 1: the deterministic prefilter ────────────────────────────────────

/** A user message that survived the prefilter, and why. */
interface StageOneSurvivor {
    index: number;
    message: Message;
    /** True when this turn rejects or narrows the assistant turn before it. */
    correction: boolean;
}

/** What the prefilter produced for one session. */
interface StageOneResult {
    drafts: CandidateDraft[];
    /** Messages that produced at least one draft; the model stage's input. */
    survivors: StageOneSurvivor[];
    /** True when the transcript is incomplete (truncated, or a skipped turn). */
    partial: boolean;
    messagesScanned: number;
    /** Quote hashes this pass kept, used to detect quotes that vanished. */
    quoteHashes: Set<string>;
}

/** Nearest earlier message that survives removal — what a user turn reacts to. */
function previousTurn(messages: readonly Message[], index: number): Message | undefined {
    for (let position = index - 1; position >= 0; position--) {
        const candidate = messages[position];
        if (candidate.removed) { continue; }
        return candidate;
    }
    return undefined;
}

/**
 * Stage 1: user-role, not removed, not skipped, directive-looking sentences only.
 *
 * The three filters that make the "assistant text is never a rule" promise
 * structural rather than best-effort live here: `role === 'user'`, `!removed`
 * and `!skipped`. Whatever the second stage does, it can only add candidates that
 * name a user message.
 */
export function prefilterSession(session: Session): StageOneResult {
    const drafts: CandidateDraft[] = [];
    const survivors: StageOneSurvivor[] = [];
    const quoteHashes = new Set<string>();
    const partial = session.truncated !== undefined
        || session.messages.some(message => message.skipped === true);
    let messagesScanned = 0;

    session.messages.forEach((message, index) => {
        // The user-role gate (principle P2 / decision D6).
        if (message.role !== 'user') { return; }
        if (message.removed) { return; }
        if (message.skipped) { return; }
        const content = message.content ?? '';
        if (content.trim().length === 0) { return; }
        // A bare acknowledgement is neither a directive nor a correction, whatever
        // it follows: the user is agreeing with the assistant, not instructing it.
        if (isBareAcknowledgement(content)) { return; }
        messagesScanned += 1;

        const before = previousTurn(session.messages, index);
        const correction = before?.role === 'assistant' && startsWithRejection(content);
        let survived = false;

        for (const sentence of extractSentences(content)) {
            if (!looksLikeDirective(sentence)) { continue; }
            const matches = matchDirectives(sentence.text);
            if (matches.length === 0) { continue; }
            const matchedRule = correction
                ? 'correction:rejects-previous-assistant-turn'
                : `directive:${matches[0].rule.id}`;
            const quoteHash = evidenceQuoteHash(sentence.text);
            quoteHashes.add(quoteHash);
            survived = true;
            drafts.push({
                wording: sentence.text,
                evidence: {
                    sessionId: session.id,
                    messageIndex: index,
                    messageId: message.id,
                    role: 'user',
                    timestamp: message.timestamp,
                    quoteHash,
                    quote: sentence.text,
                    sessionTruncated: session.truncated !== undefined ? true : undefined,
                    matchedRule,
                },
                signals: matches.map(match => match.rule.id),
                strength: matches[0].rule.strength,
                engine: 'heuristic',
                category: 'other',
                partial: partial || sentence.clipped,
            });
        }

        if (survived) { survivors.push({ index, message, correction }); }
    });

    return { drafts, survivors, partial, messagesScanned, quoteHashes };
}


// ── Stage 2: optional model extraction ──────────────────────────────────────

/** Longest turn text sent to a model, so one huge message cannot dominate a batch. */
export const MAX_LLM_TURN_CHARS = 4_000;

/** What the model stage produced for one session. */
interface StageTwoResult {
    drafts: CandidateDraft[];
    requests: number;
    accepted: number;
    rejected: number;
    /** True when at least one answer was usable (i.e. the mode is `llm`). */
    answered: boolean;
}

/** Truncates a turn for the request, marking the cut so the model does not guess. */
function turnText(content: string): string {
    const text = content ?? '';
    return text.length <= MAX_LLM_TURN_CHARS
        ? text
        : `${text.slice(0, MAX_LLM_TURN_CHARS)}\n[truncated]`;
}

/**
 * The model transport, loaded on first use.
 *
 * `llm.ts` reaches `analytics/freeModel`, which needs the extension host (its
 * logger imports `vscode`). A static import would make the whole scanner
 * host-bound, so a heuristics-only run — and the Phase 2 precision study, which
 * runs under plain Node — must never load it. When the import fails the scan
 * degrades to heuristics and says so, instead of failing the run.
 */
let llmTransport: Promise<typeof import('./llm.js')> | undefined;
function loadLlmTransport(): Promise<typeof import('./llm.js')> {
    // The `.js` specifier is what `node16` resolution requires for a dynamic
    // import; TypeScript, tsx and esbuild all map it to `llm.ts`.
    llmTransport ??= import('./llm.js');
    return llmTransport;
}

/**
 * Stage 2 over the stage-1 survivors only.
 *
 * Bounded, optional and additive: a `null` answer leaves the heuristic drafts
 * exactly as they were, which is what makes "core discovery works with no model"
 * true rather than aspirational. A rule the model returns is accepted only when
 * it still names a surviving **user** message and still carries a directive
 * signal — the extraction prompt asks for a verbatim quote, and this is where
 * that promise is checked instead of trusted.
 */
async function extractLlmDrafts(
    session: Session,
    survivors: readonly StageOneSurvivor[],
    options: {
        deps?: InstructionsLlmDeps;
        batchSize: number;
        partial: boolean;
        signal?: DiscoveryCancellation;
        /** Asked before every request; a `false` answer stops the model stage. */
        authorise?: (turns: number) => Promise<boolean>;
        onRequest?: () => void;
        /** Called when the transport itself cannot be loaded (no host). */
        onUnavailable?: (reason: string) => void;
    },
): Promise<StageTwoResult> {
    const result: StageTwoResult = { drafts: [], requests: 0, accepted: 0, rejected: 0, answered: false };
    if (survivors.length === 0) { return result; }

    let transport: Awaited<ReturnType<typeof loadLlmTransport>>;
    try {
        transport = await loadLlmTransport();
    } catch (error) {
        // No host, no transport: the scan keeps its heuristic result and says so.
        options.onUnavailable?.(error instanceof Error ? error.message : String(error));
        return result;
    }

    const batchSize = Math.max(1, Math.min(INSTRUCTIONS_LLM_MAX_TURNS, options.batchSize));
    for (let start = 0; start < survivors.length; start += batchSize) {
        if (options.signal?.isCancellationRequested) { break; }
        const slice = survivors.slice(start, start + batchSize);
        const turns: InstructionLlmTurn[] = slice.map((survivor, position) => ({
            id: `t${position + 1}`,
            text: turnText(survivor.message.content),
        }));

        if (options.authorise && !(await options.authorise(turns.length))) { break; }
        options.onRequest?.();
        result.requests += 1;
        const answer = await transport.extractRulesWithLlm(turns, options.deps);
        if (!answer) { continue; }
        result.answered = true;
        result.rejected += answer.rejected;

        for (const rule of answer.rules) {
            const position = Number.parseInt(rule.turnId.replace(/^t/, ''), 10);
            const survivor = Number.isInteger(position) ? slice[position - 1] : undefined;
            if (!survivor) { result.rejected += 1; continue; }
            const matches = matchDirectives(rule.wording);
            if (matches.length === 0 && !survivor.correction) {
                // Verbatim user text with no standing preference in it is not a rule.
                result.rejected += 1;
                continue;
            }
            const matchedRule = survivor.correction
                ? 'correction:rejects-previous-assistant-turn'
                : `directive:${matches[0].rule.id}`;
            result.accepted += 1;
            result.drafts.push({
                wording: rule.wording,
                evidence: {
                    sessionId: session.id,
                    messageIndex: survivor.index,
                    messageId: survivor.message.id,
                    role: 'user',
                    timestamp: survivor.message.timestamp,
                    quoteHash: evidenceQuoteHash(rule.wording),
                    quote: rule.wording,
                    sessionTruncated: session.truncated !== undefined ? true : undefined,
                    matchedRule,
                },
                signals: matches.map(match => match.rule.id),
                strength: matches[0]?.rule.strength ?? 0.6,
                engine: 'llm',
                category: rule.category,
                partial: options.partial,
            });
        }
    }

    return result;
}


// ── The scan ────────────────────────────────────────────────────────────────

/** The listing the scan will visit: filtered by `sinceDays`, newest first. */
async function listSessions(options: DiscoveryOptions, now: number): Promise<ScanSessionSummary[]> {
    const listed = await options.source.list();
    const days = options.sinceDays ?? 0;
    const cutoff = days > 0 ? now - days * 86_400_000 : Number.NEGATIVE_INFINITY;
    const within = days > 0
        ? listed.filter(summary => {
            const updated = Date.parse(summary.updatedAt);
            return Number.isNaN(updated) ? true : updated >= cutoff;
        })
        : listed;
    return [...within].sort((a, b) => {
        const byDate = (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
        return byDate !== 0 ? byDate : a.id.localeCompare(b.id);
    });
}

/** The state entry written for a session the scan finished with. */
function processedEntry(
    summary: ScanSessionSummary,
    session: Session,
    candidateIds: string[],
): DiscoverySessionState {
    const fingerprints = sessionFingerprints(session);
    return {
        sessionId: summary.id,
        summaryFingerprint: summaryFingerprint(summary),
        fingerprint: fingerprints.fingerprint,
        messageFingerprints: fingerprints.messageFingerprints,
        lastProcessedRevision: fingerprints.lastProcessedRevision,
        status: 'processed',
        candidateIds,
    };
}


/**
 * Runs one discovery pass.
 *
 * Streaming by construction: the source is asked for one body at a time and the
 * engine releases it before asking for the next, so `peakRetainedBodies` is 1 even
 * over a corpus far larger than the index's own body budget.
 */
export async function runDiscovery(options: DiscoveryOptions): Promise<DiscoveryRunResult> {
    const clock = options.now ?? ((): number => Date.now());
    const today = options.today ?? ((): string => new Date().toISOString().slice(0, 10));
    const started = clock();

    const notes: string[] = [];
    let state = options.state ?? createEmptyScanState();
    const accumulators = new Map<string, CandidateAccumulator>();
    const before = new Map<string, string>();
    for (const record of options.priorCandidates ?? []) {
        seedFromRecord(accumulators, record);
        before.set(record.id, JSON.stringify(record));
    }

    const provenance = resolveLlmProvenance(options.llm?.provider);
    const llmReport: DiscoveryLlmReport = {
        enabled: options.llm?.enabled === true,
        used: false,
        mode: options.llm?.enabled === true ? 'heuristics-only' : 'off',
        requests: 0,
        accepted: 0,
        rejected: 0,
        provider: options.llm?.enabled === true ? provenance.provider : undefined,
        note: options.llm?.enabled === true ? provenance.note : undefined,
    };

    let consentMode: 'granted' | 'denied' | 'unknown' = options.llm?.consent ?? 'unknown';
    let recordedConsent: DiscoveryConsent | undefined;
    let llmAllowed = options.llm?.enabled === true && consentMode !== 'denied';

    /**
     * Fail closed: with no recorded consent and no way to ask, the model stage is
     * skipped rather than assumed. The dialog describes the request that is about
     * to be made, which is the smallest honest unit ("these turns, this provider").
     */
    const authoriseRequest = async (turns: number): Promise<boolean> => {
        if (!llmAllowed) { return false; }
        if (consentMode === 'granted') { return true; }
        if (!options.llm?.requestConsent) { return false; }
        const answer = await options.llm.requestConsent({
            turns,
            requests: 1,
            provider: options.llm.provider ?? 'auto',
            model: provenance.model,
        });
        if (!answer || !answer.granted) {
            consentMode = 'denied';
            llmAllowed = false;
            notes.push('the model stage was skipped: no consent to send chat turns to a model');
            return false;
        }
        consentMode = 'granted';
        recordedConsent = { ...answer, granted: true, date: answer.date || today() };
        return true;
    };

    const listing = await listSessions(options, clock());
    const listingIds = new Set(listing.map(summary => summary.id));
    state = { ...state, checkpoint: { ...state.checkpoint, totalSessions: listing.length } };

    let peakRetainedBodies = 0;
    let retained = 0;
    let sessionsScanned = 0;
    let sessionsSkipped = 0;
    let messagesScanned = 0;
    let cancelled = false;
    const sessionsFailed: string[] = [];
    const sessionsStale: string[] = [];
    let candidatesDirty = false;
    let stateDirty = false;

    /**
     * Commits one session: **candidates first, checkpoint second**.
     *
     * The order is the resumability guarantee — a crash between the two writes
     * re-processes one session (idempotently) instead of losing its rules.
     */
    const commit = async (entry: DiscoverySessionState): Promise<void> => {
        state = upsertSessionState(state, entry);
        state = {
            ...state,
            checkpoint: {
                ...state.checkpoint,
                sessionId: entry.sessionId,
                totalSessions: listing.length,
                commits: state.checkpoint.commits + 1,
            },
        };
        stateDirty = true;
        if (options.sink && candidatesDirty) {
            await options.sink.saveCandidates(materialiseAll(accumulators, options.existing));
            candidatesDirty = false;
        }
        if (options.sink) { await options.sink.saveCheckpoint(state); }
    };


    for (const [position, summary] of listing.entries()) {
        if (options.signal?.isCancellationRequested) { cancelled = true; break; }

        const recorded = findSessionState(state, summary.id);
        if (!needsProcessing(recorded, summary)) { sessionsSkipped += 1; continue; }

        options.onProgress?.({
            phase: 'session',
            index: position + 1,
            total: listing.length,
            sessionId: summary.id,
            candidates: accumulators.size,
        });

        const failedEntry = (reason: string): DiscoverySessionState => ({
            sessionId: summary.id,
            summaryFingerprint: summaryFingerprint(summary),
            fingerprint: recorded?.fingerprint ?? '',
            messageFingerprints: recorded?.messageFingerprints ?? [],
            lastProcessedRevision: recorded?.lastProcessedRevision ?? 0,
            status: 'failed',
            candidateIds: recorded?.candidateIds ?? [],
            error: reason,
        });

        let session: Session | undefined;
        retained += 1;
        peakRetainedBodies = Math.max(peakRetainedBodies, retained);
        try {
            session = await options.source.load(summary.id);
        } catch (error) {
            retained = Math.max(0, retained - 1);
            const reason = error instanceof Error ? error.message : String(error);
            sessionsFailed.push(summary.id);
            notes.push(`session ${summary.id} could not be read: ${reason}`);
            await commit(failedEntry(reason));
            continue;
        }

        if (!session) {
            retained = Math.max(0, retained - 1);
            // The listing promised a body and there is none: flag, never drop.
            sessionsStale.push(summary.id);
            if (markVanishedQuotes(accumulators, summary.id, new Set(), 'the session could not be read') > 0) {
                candidatesDirty = true;
            }
            await commit({
                sessionId: summary.id,
                summaryFingerprint: summaryFingerprint(summary),
                fingerprint: recorded?.fingerprint ?? '',
                messageFingerprints: recorded?.messageFingerprints ?? [],
                lastProcessedRevision: recorded?.lastProcessedRevision ?? 0,
                status: 'stale',
                candidateIds: recorded?.candidateIds ?? [],
            });
            continue;
        }

        try {
            const fingerprints = sessionFingerprints(session);
            if (recorded && recorded.status === 'processed' && recorded.fingerprint === fingerprints.fingerprint) {
                // The listing changed but the content did not: refresh the cheap
                // fingerprint so the next run skips without hydrating at all.
                sessionsSkipped += 1;
                await commit({ ...recorded, summaryFingerprint: summaryFingerprint(summary) });
                continue;
            }

            const stageOne = prefilterSession(session);
            messagesScanned += stageOne.messagesScanned;
            const workspacePath = summary.workspacePath ?? session.workspacePath;
            for (const draft of stageOne.drafts) {
                applyDraft(accumulators, draft, workspacePath);
                candidatesDirty = true;
            }

            if (llmAllowed && stageOne.survivors.length > 0) {
                const stageTwo = await extractLlmDrafts(session, stageOne.survivors, {
                    deps: options.llm?.deps,
                    batchSize: options.llm?.batchSize ?? INSTRUCTIONS_LLM_MAX_TURNS,
                    partial: stageOne.partial,
                    signal: options.signal,
                    authorise: authoriseRequest,
                    onUnavailable: reason => {
                        // Stop asking: the transport cannot load in this host, and a
                        // retry per session would only repeat the same failure.
                        llmAllowed = false;
                        llmReport.note = `the model stage could not start (${reason}); heuristics only`;
                        notes.push('the model stage could not start, so the scan ran on heuristics only');
                    },
                    onRequest: () => {
                        options.onProgress?.({
                            phase: 'llm',
                            index: position + 1,
                            total: listing.length,
                            sessionId: summary.id,
                            candidates: accumulators.size,
                        });
                    },
                });
                llmReport.requests += stageTwo.requests;
                llmReport.accepted += stageTwo.accepted;
                llmReport.rejected += stageTwo.rejected;
                llmReport.used = llmReport.used || stageTwo.answered;
                for (const draft of stageTwo.drafts) {
                    applyDraft(accumulators, draft, workspacePath);
                    candidatesDirty = true;
                }
            }

            if (markVanishedQuotes(
                accumulators,
                session.id,
                stageOne.quoteHashes,
                'the quote is no longer in this session',
            ) > 0) {
                candidatesDirty = true;
            }

            sessionsScanned += 1;
            await commit(processedEntry(summary, session, candidateIdsForSession(accumulators, session.id)));
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            sessionsFailed.push(summary.id);
            notes.push(`session ${summary.id} could not be processed: ${reason}`);
            await commit(failedEntry(reason));
        } finally {
            options.source.release?.(summary.id);
            retained = Math.max(0, retained - 1);
        }
    }


    // Sessions the state remembers and the listing no longer has: the user deleted
    // or pruned the source chat. Their evidence is flagged, their rules stay.
    for (const entry of [...state.sessions]) {
        if (listingIds.has(entry.sessionId) || entry.status === 'stale') { continue; }
        sessionsStale.push(entry.sessionId);
        if (markVanishedQuotes(
            accumulators,
            entry.sessionId,
            new Set(),
            'the source session no longer exists',
        ) > 0) {
            candidatesDirty = true;
        }
        state = upsertSessionState(state, { ...entry, status: 'stale' });
        stateDirty = true;
    }

    if (cancelled) {
        notes.push('the scan was cancelled; the next run resumes at the first incomplete session');
    }

    const candidates = materialiseAll(accumulators, options.existing);
    if (options.sink) {
        // Candidates first, then the checkpoint — the same order every commit uses.
        // The checkpoint is written even when nothing changed, so "a scan ran and
        // there was nothing to do" is a recorded fact rather than an empty folder.
        if (candidatesDirty) { await options.sink.saveCandidates(candidates); }
        await options.sink.saveCheckpoint(state);
    }

    const mode: DiscoveryLlmReport['mode'] = !llmReport.enabled
        ? 'off'
        : (llmReport.used ? 'llm' : 'heuristics-only');
    llmReport.mode = mode;
    if (mode === 'heuristics-only') {
        notes.push('extracted with heuristics only (no model available) — coverage reduced');
    }
    if (mode === 'llm') {
        notes.push(`model extraction ran in ${llmReport.requests} request(s); `
            + `${llmReport.accepted} rule(s) accepted, ${llmReport.rejected} rejected by schema/quote validation`);
    }

    const newCandidateIds = candidates
        .filter(candidate => !before.has(candidate.id))
        .map(candidate => candidate.id);
    const updatedCandidateIds = candidates
        .filter(candidate => before.has(candidate.id) && before.get(candidate.id) !== JSON.stringify(candidate))
        .map(candidate => candidate.id);

    return {
        cancelled,
        candidates,
        newCandidateIds,
        updatedCandidateIds,
        alreadyPresentIds: candidates
            .filter(candidate => candidate.status === 'already-present')
            .map(candidate => candidate.id),
        requiresConfirmationIds: candidates
            .filter(candidate => candidate.requiresExplicitConfirmation === true)
            .map(candidate => candidate.id),
        sessionsScanned,
        sessionsSkipped,
        sessionsStale: [...new Set(sessionsStale)].sort(),
        sessionsFailed: [...new Set(sessionsFailed)].sort(),
        messagesScanned,
        peakRetainedBodies,
        llm: llmReport,
        consent: recordedConsent,
        durationMs: Math.max(0, clock() - started),
        notes,
    };
}

