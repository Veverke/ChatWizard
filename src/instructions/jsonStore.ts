// src/instructions/jsonStore.ts
//
// The single filesystem seam of the instructions feature.
//
// Every store in `src/instructions/` reads and writes through this class, so a
// test can assert *all* of a feature's writes instead of trusting that it found
// the last `writeFile` call. It provides the four properties Phase 0 promises:
//
//   1. an explicit integer `schemaVersion` from day one (additive migrations
//      only, with a written history per store),
//   2. atomic writes — a per-call temp file plus rename, so a half-written
//      document is never observable,
//   3. corrupt-file recovery that keeps the previous bytes in `<file>.bak` and
//      reports them instead of silently discarding them, and
//   4. a document that is read but not understood (a newer `schemaVersion`) is
//      left untouched rather than downgraded.

import * as fs from 'fs';
import * as path from 'path';

/** Highest schema version this build understands. */
export const JSON_STORE_SCHEMA_VERSION = 1;

/**
 * Filesystem operations the stores need.
 *
 * Injected so tests can make a write fail *between* the temp file and the
 * rename — the only way to prove that no partially written document is ever
 * observable.
 */
export interface JsonStoreFs {
    /** Reads UTF-8 text; rejects with an `ENOENT`-coded error when absent. */
    readFile(filePath: string): Promise<string>;
    writeFile(filePath: string, data: string): Promise<void>;
    rename(fromPath: string, toPath: string): Promise<void>;
    copyFile(fromPath: string, toPath: string): Promise<void>;
    mkdir(dirPath: string): Promise<void>;
    /** Removes a file; resolves when it does not exist. */
    rm(filePath: string): Promise<void>;
}

/** The production seam: `fs.promises`. */
export const nodeJsonStoreFs: JsonStoreFs = {
    readFile: (filePath) => fs.promises.readFile(filePath, 'utf8'),
    writeFile: (filePath, data) => fs.promises.writeFile(filePath, data, 'utf8'),
    rename: (fromPath, toPath) => fs.promises.rename(fromPath, toPath),
    copyFile: (fromPath, toPath) => fs.promises.copyFile(fromPath, toPath),
    mkdir: async (dirPath) => { await fs.promises.mkdir(dirPath, { recursive: true }); },
    rm: async (filePath) => { await fs.promises.rm(filePath, { force: true }); },
};

/**
 * One additive migration: upgrades a document from `from` to `from + 1`.
 *
 * Migrations never delete or rename existing fields — a later phase's field is
 * preserved even when this build does not read it yet.
 */
export interface JsonStoreMigration {
    /** Version this migration upgrades FROM; it produces `from + 1`. */
    from: number;
    /** One line, shown when the migration runs. */
    description: string;
    migrate(document: Record<string, unknown>): Record<string, unknown>;
}

/** One entry of a store's written migration history. */
export interface JsonStoreSchemaHistoryEntry {
    version: number;
    description: string;
}

/** A JSON document that carries its own schema version. */
export interface VersionedJsonDocument {
    schemaVersion: number;
}

/** How {@link JsonStore.read} found the file. */
export type JsonStoreReadStatus =
    /** No file yet — an empty document was created in memory. */
    | 'missing'
    /** Read as-is. */
    | 'loaded'
    /** Older `schemaVersion`, upgraded in memory (the next write persists it). */
    | 'migrated'
    /** Unreadable/unparseable; the previous bytes were kept as `<file>.bak`. */
    | 'recovered'
    /** `schemaVersion` is newer than this build; the file was left untouched. */
    | 'newer';

export interface JsonStoreReadResult<T> {
    data: T;
    status: JsonStoreReadStatus;
}

export interface JsonStoreOptions<T extends VersionedJsonDocument> {
    /** Absolute path of the JSON file. */
    filePath: string;
    /** The document written when no file exists (and after recovery/reset). */
    createEmpty(): T;
    /** Additive migrations, ascending by `from`. */
    migrations?: readonly JsonStoreMigration[];
    /** Receives recovery/migration notices; never throws. */
    report?: (message: string) => void;
    /** Filesystem seam (defaults to `fs.promises`). */
    fs?: JsonStoreFs;
}

/** True when the error is a "file does not exist" error. */
function isNotFound(error: unknown): boolean {
    return typeof error === 'object'
        && error !== null
        && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function asMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Atomic, versioned, self-recovering JSON document.
 *
 * Not thread-safe by design: one store instance owns one file, and serialises
 * its own writes ({@link writeQueue}) so two saves can never interleave their
 * bytes or share a temp file.
 */
export class JsonStore<T extends VersionedJsonDocument> {
    private readonly filePath: string;
    private readonly createEmpty: () => T;
    private readonly migrations: readonly JsonStoreMigration[];
    private readonly report: (message: string) => void;
    private readonly fs: JsonStoreFs;

    /** Serialises writes: one writer, one complete document, no shared temp file. */
    private writeQueue: Promise<void> = Promise.resolve();
    /** Distinguishes one write's temp file from the next one's. */
    private tempSeq = 0;

    constructor(options: JsonStoreOptions<T>) {
        this.filePath = options.filePath;
        this.createEmpty = options.createEmpty;
        this.migrations = options.migrations ?? [];
        this.report = options.report ?? (() => undefined);
        this.fs = options.fs ?? nodeJsonStoreFs;
    }

    /** Absolute path of the document. */
    get path(): string {
        return this.filePath;
    }

    /** The file name, used in every reported message. */
    private get name(): string {
        return path.basename(this.filePath);
    }

    /**
     * Reads the document.
     *
     * Never throws: a missing file yields an empty document, and an unreadable
     * one is backed up (never discarded) and yields an empty document too.
     */
    async read(): Promise<JsonStoreReadResult<T>> {
        let raw: string;
        try {
            raw = await this.fs.readFile(this.filePath);
        } catch (error) {
            if (isNotFound(error)) {
                return { data: this.createEmpty(), status: 'missing' };
            }
            this.report(`${this.name} could not be read (${asMessage(error)}); continuing with an empty document.`);
            return { data: this.createEmpty(), status: 'recovered' };
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            return this.backupAndReset('is not valid JSON');
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return this.backupAndReset('does not contain a JSON object');
        }

        const document = parsed as Record<string, unknown>;
        const declared = document.schemaVersion;
        if (declared !== undefined
            && (typeof declared !== 'number' || !Number.isInteger(declared) || declared < 0)) {
            // An unknown shape is recoverable data, not a reason to overwrite it.
            return this.backupAndReset(`has an invalid schemaVersion (${JSON.stringify(declared)})`);
        }
        // A document written before the version field existed is version 0: the
        // migration chain (or its absence) decides what happens to it.
        const version = declared === undefined ? 0 : declared as number;
        if (version > JSON_STORE_SCHEMA_VERSION) {
            this.report(
                `${this.name} was written by a newer Chat Wizard (schemaVersion ${version} > ` +
                `${JSON_STORE_SCHEMA_VERSION}); it was left untouched.`,
            );
            return { data: this.createEmpty(), status: 'newer' };
        }
        if (version < JSON_STORE_SCHEMA_VERSION) {
            const migrated = this.migrateFrom(document, version);
            if (!migrated) {
                return this.backupAndReset(`cannot be migrated from schemaVersion ${version}`);
            }
            // Deliberately not persisted here: reading must not write, so an
            // activation that only inspects state leaves the disk alone. The
            // next write() stores the current version.
            return { data: migrated, status: 'migrated' };
        }
        return { data: parsed as T, status: 'loaded' };
    }

    /**
     * Writes the document atomically (temp file + rename) and stamps the current
     * `schemaVersion`. Rejects when the write fails; the previous document stays
     * intact and the temp file is cleaned up.
     */
    async write(data: T): Promise<void> {
        const queued = this.writeQueue.then(() => this.writeAtomic(data));
        // Keep the chain alive after a failed write, but let the caller see it.
        this.writeQueue = queued.catch(() => undefined);
        return queued;
    }

    /** Writes a fresh empty document (Reset). */
    async reset(): Promise<T> {
        const empty = this.createEmpty();
        await this.write(empty);
        return empty;
    }

    /** Applies the registered migrations in order; `null` when one is missing. */
    private migrateFrom(document: Record<string, unknown>, from: number): T | null {
        const ordered = [...this.migrations].sort((a, b) => a.from - b.from);
        let current = document;
        let version = from;
        while (version < JSON_STORE_SCHEMA_VERSION) {
            const migration = ordered.find(candidate => candidate.from === version);
            if (!migration) { return null; }
            current = migration.migrate(current);
            version += 1;
            this.report(
                `${this.name} migrated from schemaVersion ${migration.from} to ${version}: ${migration.description}`,
            );
        }
        return { ...current, schemaVersion: JSON_STORE_SCHEMA_VERSION } as T;
    }

    /** Copies the unreadable document to `<file>.bak` and reports it. */
    private async backupAndReset(reason: string): Promise<JsonStoreReadResult<T>> {
        const backupPath = `${this.filePath}.bak`;
        try {
            await this.fs.copyFile(this.filePath, backupPath);
            this.report(
                `${this.name} ${reason}; the previous content was kept at ${path.basename(backupPath)} ` +
                'and will not be overwritten silently.',
            );
        } catch (error) {
            this.report(`${this.name} ${reason}; a backup could not be written (${asMessage(error)}).`);
        }
        return { data: this.createEmpty(), status: 'recovered' };
    }

    /** One atomic write: a private temp file, then a rename. */
    private async writeAtomic(data: T): Promise<void> {
        const document = { ...data, schemaVersion: JSON_STORE_SCHEMA_VERSION };
        const json = `${JSON.stringify(document, null, 2)}\n`;
        const tempPath = `${this.filePath}.${process.pid}-${++this.tempSeq}.tmp`;
        try {
            await this.fs.mkdir(path.dirname(this.filePath));
            await this.fs.writeFile(tempPath, json);
            await this.fs.rename(tempPath, this.filePath);
        } catch (error) {
            await this.fs.rm(tempPath).catch(() => undefined);
            throw error;
        }
    }
}

