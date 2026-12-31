// src/instructions/manifest.ts
//
// Ownership records for every file Chat Wizard writes.
//
// Phase 0's exit criterion is "no code path writes to a user directory without
// an approved manifest entry". That entry is what turns "a Chat Wizard file" from
// a guess into a fact: it records the hash of the bytes Chat Wizard wrote, the
// revision, the origin, whether the file is meant to be active, and which
// registry instructions it carries.
//
// The key of an entry is `instructionsPathKey()` (normalised, case-folded on
// Windows) — never a raw path string — so `C:\…\X.MD` and `c:/…/x.md` cannot
// become two entries that disagree.

import {
    JsonStore,
    JsonStoreFs,
    JsonStoreMigration,
    JsonStoreSchemaHistoryEntry,
    JsonStoreReadResult,
    JSON_STORE_SCHEMA_VERSION,
} from './jsonStore';
import { instructionsPathKey, manifestPath } from './paths';

/** Schema version of `manifest.json`. */
export const MANIFEST_SCHEMA_VERSION = JSON_STORE_SCHEMA_VERSION;

/** Written migration history; append per version bump, never rewrite. */
export const MANIFEST_SCHEMA_HISTORY: readonly JsonStoreSchemaHistoryEntry[] = [
    { version: 1, description: 'Initial shape: deployments[] with ownership, hash, revision, active state.' },
];

/** Additive migrations, ascending by `from`. Version 1 is the baseline. */
export const MANIFEST_MIGRATIONS: readonly JsonStoreMigration[] = [];

/** Which bytes of a file Chat Wizard owns. */
export type ManifestOwnership =
    /** The whole file is generated. */
    | 'file'
    /** Only one delimited region of a shared, team-owned file. */
    | 'section';

/**
 * How ownership began — set once and never rewritten, so the provenance of a
 * file survives every later revision.
 */
export type ManifestOrigin =
    /** Chat Wizard created the file. */
    | 'cw-created'
    /** The file already held a known Chat Wizard revision; only ownership was recorded. */
    | 'cw-adopted';

/** One owned file. */
export interface ManifestEntry {
    /** Identity key (`instructionsPathKey`); never shown to the user. */
    key: string;
    /** The path as the writer saw it, for the output channel and the UI. */
    path: string;
    ownership: ManifestOwnership;
    /** Region identifier when `ownership === 'section'`. */
    sectionId?: string;
    /** `sha256` of the bytes Chat Wizard last wrote (or adopted). */
    hash: string;
    /** Number of Chat Wizard writes recorded for this file; starts at 1. */
    revision: number;
    origin: ManifestOrigin;
    /** Whether the file is meant to be present right now (disable = remove). */
    active: boolean;
    /** Registry instructions carried by this file (empty for the priming file). */
    instructionIds: string[];
    /** ISO timestamp of the last ownership update. */
    updatedAt: string;
}

/** What callers hand to {@link ManifestStore.record}; the derived fields are added. */
export interface ManifestEntryInput {
    path: string;
    ownership?: ManifestOwnership;
    sectionId?: string;
    hash: string;
    revision: number;
    origin: ManifestOrigin;
    active?: boolean;
    instructionIds?: string[];
}

export interface InstructionsManifest {
    schemaVersion: number;
    deployments: ManifestEntry[];
}

/** A brand-new, empty manifest at the current schema version. */
export function createEmptyManifest(): InstructionsManifest {
    return { schemaVersion: MANIFEST_SCHEMA_VERSION, deployments: [] };
}

/** Deterministic text for a manifest: entries sorted by identity key. */
export function serialiseManifest(manifest: InstructionsManifest): string {
    const document: InstructionsManifest = {
        schemaVersion: MANIFEST_SCHEMA_VERSION,
        deployments: [...manifest.deployments].sort((a, b) => a.key.localeCompare(b.key)),
    };
    return `${JSON.stringify(document, null, 2)}\n`;
}

export interface ManifestStoreOptions {
    /** `context.globalStorageUri.fsPath`. */
    storageDir: string;
    /** Receives recovery/migration notices (the output channel). */
    report?: (message: string) => void;
    /** Filesystem seam, for tests. */
    fs?: JsonStoreFs;
    /** Injectable clock, so recorded timestamps are deterministic in tests. */
    now?: () => Date;
}

/**
 * Reads and writes `<globalStorage>/instructions/manifest.json`.
 *
 * Reading never writes: an activation that decides not to touch the priming file
 * must leave both the file and the store exactly as it found them.
 */
export class ManifestStore {
    private readonly store: JsonStore<InstructionsManifest>;
    private readonly now: () => Date;

    constructor(options: ManifestStoreOptions) {
        this.now = options.now ?? (() => new Date());
        this.store = new JsonStore<InstructionsManifest>({
            filePath: manifestPath(options.storageDir),
            createEmpty: createEmptyManifest,
            migrations: MANIFEST_MIGRATIONS,
            report: options.report,
            fs: options.fs,
        });
    }

    /** Absolute path of `manifest.json`. */
    get path(): string {
        return this.store.path;
    }

    /** Reads the whole manifest (recovering from a corrupt/newer file). */
    async load(): Promise<JsonStoreReadResult<InstructionsManifest>> {
        return this.store.read();
    }

    /** The ownership entry for `filePath`, matched by identity key. */
    async getEntry(filePath: string): Promise<ManifestEntry | undefined> {
        const { data } = await this.store.read();
        const key = instructionsPathKey(filePath);
        return data.deployments.find(entry => entry.key === key);
    }

    /**
     * Inserts or replaces the entry for `input.path` and returns the stored entry.
     *
     * Upserts by identity key, so recording the same file twice (with different
     * separators or case) cannot create a duplicate.
     */
    async record(input: ManifestEntryInput): Promise<ManifestEntry> {
        const { data } = await this.store.read();
        const key = instructionsPathKey(input.path);
        const entry: ManifestEntry = {
            key,
            path: input.path,
            ownership: input.ownership ?? 'file',
            sectionId: input.sectionId,
            hash: input.hash,
            revision: input.revision,
            origin: input.origin,
            active: input.active ?? true,
            instructionIds: input.instructionIds ?? [],
            updatedAt: this.now().toISOString(),
        };
        const deployments = data.deployments.filter(existing => existing.key !== key);
        deployments.push(entry);
        await this.store.write({ ...data, deployments });
        return entry;
    }

    /** Forgets one file. Returns true when an entry was removed. */
    async remove(filePath: string): Promise<boolean> {
        const { data } = await this.store.read();
        const key = instructionsPathKey(filePath);
        const deployments = data.deployments.filter(entry => entry.key !== key);
        if (deployments.length === data.deployments.length) { return false; }
        await this.store.write({ ...data, deployments });
        return true;
    }

    /** Records the intended active state of a managed file. */
    async setActive(filePath: string, active: boolean): Promise<ManifestEntry | undefined> {
        const existing = await this.getEntry(filePath);
        if (!existing) { return undefined; }
        return this.record({ ...existing, active });
    }

    /** Reset manifest: replaces the document with an empty one. */
    async reset(): Promise<InstructionsManifest> {
        return this.store.reset();
    }

    /** Export manifest: deterministic text a user can diff or back up. */
    async exportJson(): Promise<string> {
        const { data } = await this.store.read();
        return serialiseManifest(data);
    }
}
