// src/instructions/registry.ts
//
// The canonical registry: the one authoritative store of proposed and approved
// instructions. Everything a harness loads is a *rendering* of this document
// (work-plan decision D4), never a second source of truth.
//
// Phase 0 freezes the schema; discovery, validation and the review panel fill it
// in later phases. Nothing here reads chat history or renders Markdown.

import { sha256Hex } from './hash';
import {
    JsonStore,
    JsonStoreFs,
    JsonStoreMigration,
    JsonStoreSchemaHistoryEntry,
    JsonStoreReadResult,
    JSON_STORE_SCHEMA_VERSION,
} from './jsonStore';
import { registryPath } from './paths';

/** Schema version of `registry.json`. */
export const REGISTRY_SCHEMA_VERSION = JSON_STORE_SCHEMA_VERSION;

/**
 * Written migration history. Append one entry per version bump; never rewrite an
 * old line, so a reader can see what changed and when.
 */
export const REGISTRY_SCHEMA_HISTORY: readonly JsonStoreSchemaHistoryEntry[] = [
    { version: 1, description: 'Initial shape: instructions, evidence, consent, revisions.' },
];

/** Additive migrations, ascending by `from`. Version 1 is the baseline. */
export const REGISTRY_MIGRATIONS: readonly JsonStoreMigration[] = [];

/** Grouping taxonomy of the review UI and the formatter. */
export type InstructionCategory =
    | 'reasoning'
    | 'quality'
    | 'modularity'
    | 'testing'
    | 'reliability'
    | 'architecture'
    | 'process'
    | 'other';

/** Where an instruction is expected to apply. */
export type InstructionScope = 'global' | 'workspace' | 'project' | 'file' | 'task';

/** How an instruction entered the registry. */
export type InstructionOrigin = 'discovered' | 'cw-default' | 'existing' | 'user-adopted';

/** Review state. Only `approved` may be deployed. */
export type InstructionStatus = 'proposed' | 'approved' | 'rejected' | 'already-present' | 'superseded';

/** Why the evidence counts (`correction` and `repetition` outrank a bare directive). */
export type EvidenceType = 'directive' | 'correction' | 'repetition' | 'endorsed-principle';

/** What produced a candidate or a finding. Never present heuristics as semantic validation. */
export type ExtractionEngine = 'heuristic' | 'llm' | 'file-ingest';

/**
 * A pointer into the transcript that justifies one instruction.
 *
 * `role` is fixed to `'user'`: an assistant's suggestion is not a user
 * preference (decision D6). `sessionTruncated` / `messageSkipped` mark evidence
 * that is only partially available, which lowers confidence instead of hiding
 * the gap.
 */
export interface InstructionEvidenceRef {
    sessionId: string;
    messageIndex: number;
    messageId?: string;
    role: 'user';
    timestamp?: string;
    /** `sha256` of `quote`, re-verified whenever a candidate is opened. */
    quoteHash?: string;
    quote?: string;
    sessionTruncated?: boolean;
    messageSkipped?: boolean;
    /**
     * Phase 2: the quote could not be re-found in the session on a later pass
     * (a re-parsed or deleted chat, or an edited message).
     *
     * A stale ref is *flagged*, never silently dropped — the same discipline the
     * deployment manifest applies to file hashes: a rule whose justification no
     * longer exists is something the user has to look at, not something to lose.
     */
    stale?: boolean;
    /** Why the ref is stale, in one sentence. */
    staleReason?: string;
    /** Phase 2: which endorsement/directive signal this particular quote matched. */
    matchedRule?: string;
}

/** One thing the safety lint found in a proposed rule (Phase 2 / P2-D). */
export interface InstructionSafetyFinding {
    /** `command` (executable), `url`, `credential`, `permission` (changes a gate). */
    kind: 'command' | 'url' | 'credential' | 'permission';
    /** The lint rule that matched (`pipe-to-shell`, `http-url`, `auto-approve`, …). */
    rule: string;
    /** The text that matched, so the reason is inspectable. */
    found: string;
}

/** The existing instruction that already says the same thing (P2-D suppression). */
export interface InstructionSuppression {
    /** `existing_…` ids of the rules that already carry this wording. */
    ruleIds: string[];
    /** The instruction files that carry them. */
    files: string[];
    /** `exact` when the normalised wording is identical, `near` for a near-duplicate. */
    match: 'exact' | 'near';
    /** Overlap figure for a `near` match (`0..1`), omitted for `exact`. */
    similarity?: number;
}

/** Free-text qualifiers kept verbatim plus structured globs. */
export interface InstructionConditions {
    /** e.g. "except when the file is generated" — never reformulated. */
    qualifiers?: string;
    /** From `applyTo` frontmatter; empty means "everywhere in scope". */
    appliesTo?: string[];
}

export interface InstructionConfidence {
    /** `0..1`. */
    value: number;
    evidenceType: EvidenceType;
}

/** One instruction, as approved. `wording` is immutable per revision. */
export interface InstructionRecord {
    /** Stable and opaque (`instr_<ulid>`); never derived from the wording. */
    id: string;
    wording: string;
    category: InstructionCategory;
    conditions: InstructionConditions;
    scope: InstructionScope;
    evidence: InstructionEvidenceRef[];
    confidence: InstructionConfidence;
    extractedBy: ExtractionEngine;
    origin: InstructionOrigin;
    status: InstructionStatus;
    /** Increments only on an approved wording change. */
    revision: number;
    /** Managed files that carry it — added on deploy, never a source of truth. */
    deployment?: string[];
    // ── Phase 2 (discovery) fields, published for the Phase 4 review UI ──────
    /**
     * The endorsement rule that decided `confidence.evidenceType`, e.g.
     * `directive:from-now-on`, `correction:rejects-previous-assistant-turn`,
     * `repetition:independent-sessions`. Stored so the UI can explain a score
     * instead of showing a bare number.
     */
    endorsementRule?: string;
    /**
     * Directive-lexicon ids that matched the wording (`always`, `instead-of`, …).
     *
     * Persisted so a resumed scan can re-derive the same score from the record
     * alone — otherwise an interrupted run would converge on different
     * confidences than an uninterrupted one.
     */
    signals?: string[];
    /** How many independent sessions carry the wording (`repetition` needs ≥ 2). */
    evidenceSessions?: number;
    /** True when some evidence came from a truncated transcript or a skipped turn. */
    partialEvidence?: boolean;
    /**
     * True when the rule needs a distinct "I understand the risk" confirmation
     * rather than the ordinary approve path (executable commands, URLs,
     * credential-like strings, permission-changing phrases).
     */
    requiresExplicitConfirmation?: boolean;
    /** What the safety lint matched; empty when nothing did. */
    safety?: InstructionSafetyFinding[];
    /** Set when a rule that already exists in an instruction file says the same thing. */
    suppressedBy?: InstructionSuppression;
    /** Workspace roots the evidence came from, sorted; empty for a global rule. */
    workspacePaths?: string[];
}


/** An approved wording change, kept so a deployment can be explained later. */
export interface RegistryRevision {
    instructionId: string;
    revision: number;
    wording: string;
    date: string;
    reason?: string;
}

/** Recorded answer to the "may we send turns to a model?" question. */
export interface DiscoveryConsent {
    granted: boolean;
    date: string;
    provider?: string;
    model?: string;
}

export interface InstructionsRegistry {
    schemaVersion: number;
    instructions: InstructionRecord[];
    /** The flat evidence store the records point into. */
    evidence: InstructionEvidenceRef[];
    consent: { llmDiscovery?: DiscoveryConsent };
    revisions: RegistryRevision[];
}

/** A brand-new, empty registry at the current schema version. */
export function createEmptyRegistry(): InstructionsRegistry {
    return {
        schemaVersion: REGISTRY_SCHEMA_VERSION,
        instructions: [],
        evidence: [],
        consent: {},
        revisions: [],
    };
}

/** Stable sort key for one evidence ref. */
function evidenceKey(ref: InstructionEvidenceRef): string {
    return `${ref.sessionId}|${ref.messageIndex}|${ref.messageId ?? ''}|${ref.quoteHash ?? ''}`;
}

/**
 * Deterministic text for a registry.
 *
 * Every array is sorted by a stable key first, so two registries that differ only
 * in insertion order export byte-identically — the precondition for "Export
 * registry" being diffable and backupable.
 */
export function serialiseRegistry(registry: InstructionsRegistry): string {
    const document: InstructionsRegistry = {
        schemaVersion: REGISTRY_SCHEMA_VERSION,
        instructions: [...registry.instructions]
            .sort((a, b) => a.id.localeCompare(b.id))
            .map(instruction => ({
                ...instruction,
                evidence: [...instruction.evidence].sort((a, b) => evidenceKey(a).localeCompare(evidenceKey(b))),
                deployment: instruction.deployment ? [...instruction.deployment].sort() : undefined,
            })),
        evidence: [...registry.evidence].sort((a, b) => evidenceKey(a).localeCompare(evidenceKey(b))),
        consent: registry.consent ?? {},
        revisions: [...registry.revisions].sort((a, b) =>
            a.instructionId === b.instructionId
                ? a.revision - b.revision
                : a.instructionId.localeCompare(b.instructionId),
        ),
    };
    return `${JSON.stringify(document, null, 2)}\n`;
}

/** `sha256` of a piece of evidence text, for `InstructionEvidenceRef.quoteHash`. */
export function evidenceQuoteHash(quote: string): string {
    return sha256Hex(quote);
}

export interface RegistryStoreOptions {
    /** `context.globalStorageUri.fsPath`. */
    storageDir: string;
    /** Receives recovery/migration notices (the output channel). */
    report?: (message: string) => void;
    /** Filesystem seam, for tests. */
    fs?: JsonStoreFs;
}

/**
 * Reads and writes `<globalStorage>/instructions/registry.json`.
 *
 * Registry and manifest are separate documents on purpose: a failed deployment
 * can then never corrupt approved wording.
 */
export class RegistryStore {
    private readonly store: JsonStore<InstructionsRegistry>;

    constructor(options: RegistryStoreOptions) {
        this.store = new JsonStore<InstructionsRegistry>({
            filePath: registryPath(options.storageDir),
            createEmpty: createEmptyRegistry,
            migrations: REGISTRY_MIGRATIONS,
            report: options.report,
            fs: options.fs,
        });
    }

    /** Absolute path of `registry.json`. */
    get path(): string {
        return this.store.path;
    }

    /** Reads the registry, recovering from a missing/corrupt/newer file. */
    async load(): Promise<JsonStoreReadResult<InstructionsRegistry>> {
        return this.store.read();
    }

    /** Atomically persists the whole registry. */
    async save(registry: InstructionsRegistry): Promise<void> {
        await this.store.write(registry);
    }

    /** Reset registry: replaces the document with an empty one. */
    async reset(): Promise<InstructionsRegistry> {
        return this.store.reset();
    }

    /** Export registry: the deterministic text a user can diff or back up. */
    async exportJson(): Promise<string> {
        const { data } = await this.store.read();
        return serialiseRegistry(data);
    }
}
