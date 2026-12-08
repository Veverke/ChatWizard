// src/discussionBot/registry.ts
//
// The registry is the pipeline's only durable memory: it is what stops the bot
// from publishing the same topic twice, and what analytics writes back into.
//
// Two invariants shape this module:
//
// 1. **A missing file is an empty registry, never an error** — the first run of
//    a new repository has no history.
// 2. **A corrupt or future-versioned file is an error, never a silent reset** —
//    discarding the registry is how a duplicate Discussion gets published.
//
// Saves are atomic (`<file>.tmp` + rename) so an interrupted run can never
// leave a half-written registry behind.

import * as fs from 'fs';
import * as path from 'path';
import type { PublishedEntry, Registry } from './types';

/** Registry schema version understood by this build. */
export const REGISTRY_VERSION = 1;

/**
 * Default registry file name, relative to the repository root. `tracking.file`
 * overrides it, but the default lives here because this module owns the format.
 */
export const DEFAULT_REGISTRY_FILE = 'discussion-registry.json';

/** Raised when a registry file exists but cannot be trusted. */
export class RegistryError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RegistryError';
    }
}

/** A registry with no history — what a missing file means. */
export function emptyRegistry(): Registry {
    return { version: 1, topics: [], published: [], performance: {} };
}

function isMapping(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray<T>(value: unknown, key: string, filePath: string): T[] {
    if (value === undefined) { return []; }
    if (!Array.isArray(value)) {
        throw new RegistryError(`${filePath}: "${key}" must be a list`);
    }
    return value as T[];
}

function asRecord<T>(value: unknown, key: string, filePath: string): Record<string, T> {
    if (value === undefined) { return {}; }
    if (!isMapping(value)) {
        throw new RegistryError(`${filePath}: "${key}" must be an object`);
    }
    return value as Record<string, T>;
}

/**
 * Validates the payload and applies the (single) version migration.
 *
 * Only version 1 exists today. A future version adds a case here and rewrites
 * the payload in place; an unknown version is an error, because guessing at a
 * newer format risks losing the published history that prevents duplicates.
 */
function migrate(raw: unknown, filePath: string): Registry {
    if (!isMapping(raw)) {
        throw new RegistryError(`${filePath}: expected a JSON object at the top level`);
    }

    const version = raw.version === undefined ? REGISTRY_VERSION : raw.version;
    if (version !== REGISTRY_VERSION) {
        throw new RegistryError(
            `${filePath}: unsupported registry version ${String(version)}`
                + ` (this build understands version ${REGISTRY_VERSION})`,
        );
    }

    return {
        version: 1,
        topics: asArray(raw.topics, 'topics', filePath),
        published: asArray(raw.published, 'published', filePath),
        performance: asRecord(raw.performance, 'performance', filePath),
    };
}

/**
 * Reads a registry, returning an empty one when the file does not exist.
 *
 * @throws {RegistryError} for unreadable files, invalid JSON, or an unexpected
 *         schema version.
 */
export function loadRegistry(filePath: string): Registry {
    let text: string;
    try {
        text = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return emptyRegistry();
        }
        throw new RegistryError(`${filePath}: cannot be read: ${(error as Error).message}`);
    }

    let parsed: unknown;
    try {
        // A UTF-8 BOM makes `JSON.parse` throw, and some editors add one.
        parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
        throw new RegistryError(`${filePath}: not valid JSON: ${(error as Error).message}`);
    }

    return migrate(parsed, filePath);
}

/** Injection seam for {@link saveRegistry}; defaults to `fs.renameSync`. */
export interface SaveRegistryOptions {
    /**
     * Used instead of `fs.renameSync`. Exists so a unit test can simulate a
     * locked target file on any OS without relying on Windows-only semantics.
     */
    rename?: (from: string, to: string) => void;
}

/**
 * Writes a registry atomically: the payload goes to `<file>.tmp` and is then
 * renamed over the target, so a crash mid-write cannot truncate the history.
 *
 * When the rename fails, the temporary file is removed and the original is left
 * exactly as it was — the caller sees a `RegistryError` and retries from a
 * consistent state.
 */
export function saveRegistry(
    filePath: string,
    registry: Registry,
    options: SaveRegistryOptions = {},
): void {
    const rename = options.rename ?? fs.renameSync;
    const temporaryPath = `${filePath}.tmp`;

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(temporaryPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');

    try {
        rename(temporaryPath, filePath);
    } catch (error) {
        try {
            fs.rmSync(temporaryPath, { force: true });
        } catch { /* best effort: the original file is what matters */ }
        throw new RegistryError(`${filePath}: cannot be replaced: ${(error as Error).message}`);
    }
}

/**
 * Looks a topic up in the published history.
 *
 * Keyed on `topicId` only, which is why the id is stable and human-chosen: the
 * title may be reworded during review, the id may not.
 */
export function isPublished(topicId: string, registry: Registry): PublishedEntry | undefined {
    return registry.published.find((entry) => entry.topicId === topicId);
}
