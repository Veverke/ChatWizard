// src/instructions/adapters/helpers.ts
//
// The three things every adapter does the same way: record an accepted file,
// record a rejection with a reason, and scan a rule directory. Keeping them here
// means the "always explain an exclusion" rule is implemented once.

import { listFiles } from './fs';
import type {
    DetectResult,
    DiscoveredFile,
    InstructionFileFormat,
    InstructionFs,
    RejectedLocation,
} from './types';

/** How an adapter identifies itself on every record it emits. */
export interface AdapterIdentity {
    id: string;
    harness: string;
}

/** An accepted discovery, stamped with the adapter's identity. */
export function discovered(
    identity: AdapterIdentity,
    file: string,
    format: InstructionFileFormat,
    scope: DiscoveredFile['scope'],
    verification: DiscoveredFile['verification'],
    note?: string,
    order?: number,
): DiscoveredFile {
    return {
        file,
        adapterId: identity.id,
        harness: identity.harness,
        formatId: format.id,
        scope,
        verification,
        note,
        order,
        loading: format.loading,
        sourcesChecked: format.sourcesChecked,
    };
}

/** A rejection, stamped with the adapter's identity. */
export function rejection(
    identity: AdapterIdentity,
    file: string,
    reason: string,
    guessedFormat?: string,
): RejectedLocation {
    return {
        file,
        adapterId: identity.id,
        harness: identity.harness,
        guessedFormat,
        reason,
    };
}

/** An empty result for one adapter. */
export function emptyDetectResult(adapterId: string): DetectResult {
    return { adapterId, files: [], rejected: [], unreadable: [] };
}

export interface RuleDirectoryScanOptions {
    /** Descend into subdirectories. */
    recursive: boolean;
    /** True when the file name is a documented rule file of this format. */
    accepts(name: string): boolean;
    /** Why a file in this directory is not read; the name is passed for the message. */
    rejectReason(name: string): string;
    /** Minimum depth to descend (defaults to 0). */
    maxDepth?: number;
    /**
     * Overrides the verification state and note for a file.
     *
     * A nested rule folder may load on demand rather than at launch; the adapter
     * is the only place that knows, so it decides per file.
     */
    classify?(file: string): { verification: DiscoveredFile['verification']; note?: string };
}

/**
 * Scans one rule directory.
 *
 * Accepted files become discoveries; every other *visible* file becomes a
 * rejection with a reason, because a file the user put in a rules folder is a
 * file the user believes is loaded. Dotfiles (`.gitkeep`, editor leftovers) are
 * ignored: nobody mistakes them for instructions.
 */
export async function scanRuleDirectory(
    identity: AdapterIdentity,
    fs: InstructionFs,
    dir: string,
    format: InstructionFileFormat,
    scope: DiscoveredFile['scope'],
    options: RuleDirectoryScanOptions,
    result: DetectResult,
): Promise<void> {
    const listing = await listFiles(fs, dir, {
        recursive: options.recursive,
        maxDepth: options.maxDepth,
        matches: name => !name.startsWith('.'),
    });
    if (listing.truncated) {
        result.rejected.push(rejection(identity, dir, 'the folder holds more files than this report reads; results are truncated'));
    }
    for (const unreadable of listing.unreadable) {
        result.unreadable.push(rejection(identity, unreadable, 'the folder could not be read'));
    }
    for (const file of listing.files) {
        const name = file.replace(/\\/g, '/').split('/').pop() ?? file;
        if (options.accepts(name)) {
            const verdict = options.classify?.(file) ?? { verification: 'enabled-unverified' as const, note: undefined };
            result.files.push(discovered(
                identity,
                file,
                format,
                scope,
                verdict.verification,
                verdict.note,
            ));
            continue;
        }
        result.rejected.push(rejection(
            identity,
            file,
            options.rejectReason(name),
            format.id,
        ));
    }
}
