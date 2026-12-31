// src/instructions/adapters/fs.ts
//
// The production filesystem seam, plus the small read helpers every adapter
// needs. Nothing here imports `vscode`: the extension host injects
// `vscode.workspace.fs` through the same interface
// (`src/instructions/inspectCommand.ts`), while the unit tests inject this
// implementation over a temp tree.
//
// Every helper is deliberately defensive. A missing directory is an answer
// ("nothing there"), not an error; an unreadable file is reported by the caller
// so a file the user believes is loaded never disappears silently.

import * as fs from 'fs';
import * as path from 'path';

import type { FsEntry, InstructionFs } from './types';

/** `fs.promises` behind the read-only seam. */
export const nodeInstructionFs: InstructionFs = {
    readFile: (filePath) => fs.promises.readFile(filePath, 'utf8'),
    readDirectory: async (dirPath) => {
        const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
        return entries.map((entry): FsEntry => ({
            name: entry.name,
            // A symlink to a directory is rare here, and treating it as a file is
            // the safe answer: we never follow it.
            isDirectory: entry.isDirectory(),
        }));
    },
    isFile: async (filePath) => {
        try {
            return (await fs.promises.stat(filePath)).isFile();
        } catch {
            return false;
        }
    },
    isDirectory: async (dirPath) => {
        try {
            return (await fs.promises.stat(dirPath)).isDirectory();
        } catch {
            return false;
        }
    },
};

/**
 * Directory entries in a deterministic order.
 *
 * Discovery order must not depend on the filesystem's directory order, otherwise
 * two runs of the same report could differ (Phase 1 requires a byte-identical
 * report across runs).
 */
export function sortEntries(entries: readonly FsEntry[]): FsEntry[] {
    return [...entries].sort((a, b) => {
        const left = a.name.toLowerCase();
        const right = b.name.toLowerCase();
        return left === right ? a.name.localeCompare(b.name) : left.localeCompare(right);
    });
}

/** Entries of a directory, or `null` when it cannot be listed. */
export async function tryReadDirectory(
    fsSeam: InstructionFs,
    dirPath: string,
): Promise<FsEntry[] | null> {
    try {
        return sortEntries(await fsSeam.readDirectory(dirPath));
    } catch {
        return null;
    }
}

/** The text of a file, or `null` when it does not exist / cannot be read. */
export async function readTextIfPresent(
    fsSeam: InstructionFs,
    filePath: string,
): Promise<string | null> {
    try {
        return await fsSeam.readFile(filePath);
    } catch {
        return null;
    }
}

export interface ListFilesOptions {
    /** `false` reads only the directory itself. */
    recursive: boolean;
    /** Deepest subdirectory level to descend into (0 = the directory itself). */
    maxDepth?: number;
    /** Hard cap on the number of files returned, so a huge tree cannot stall a report. */
    maxFiles?: number;
    /** Only files whose name passes this predicate are returned. */
    matches?: (name: string) => boolean;
}

export interface ListedFiles {
    files: string[];
    /** True when a cap was reached, so the caller can report it instead of guessing. */
    truncated: boolean;
    /** Directories that could not be listed. */
    unreadable: string[];
}

/**
 * Every matching file under `dirPath`, in deterministic order.
 *
 * Bounded on purpose: the depth and file caps mean a pathological tree (or a
 * symlink loop, which `isDirectory()` never follows) degrades into a reported
 * truncation instead of a hang.
 */
export async function listFiles(
    fsSeam: InstructionFs,
    dirPath: string,
    options: ListFilesOptions,
): Promise<ListedFiles> {
    const maxDepth = options.maxDepth ?? 16;
    const maxFiles = options.maxFiles ?? 2000;
    const result: ListedFiles = { files: [], truncated: false, unreadable: [] };

    // A folder that does not exist is an answer ("nothing there"), not a failure.
    // Most workspaces have no `.claude/rules` or `.github/instructions`, and
    // reporting those as unreadable would tell the user something untrue about
    // their filesystem. A folder that exists but cannot be *listed* still reports.
    if (!(await fsSeam.isDirectory(dirPath))) { return result; }

    const walk = async (current: string, depth: number): Promise<void> => {
        if (result.files.length >= maxFiles) {
            result.truncated = true;
            return;
        }
        const entries = await tryReadDirectory(fsSeam, current);
        if (entries === null) {
            if (depth === 0) { result.unreadable.push(current); }
            return;
        }
        for (const entry of entries) {
            if (result.files.length >= maxFiles) {
                result.truncated = true;
                return;
            }
            const full = path.join(current, entry.name);
            if (entry.isDirectory) {
                if (options.recursive && depth < maxDepth) {
                    await walk(full, depth + 1);
                }
                continue;
            }
            if (!options.matches || options.matches(entry.name)) {
                result.files.push(full);
            }
        }
    };

    await walk(dirPath, 0);
    result.files.sort((a, b) => a.localeCompare(b));
    return result;
}

/**
 * The nearest ancestor of `startDir` (inclusive) that contains `.git`.
 *
 * Codex walks "from the project root (typically the Git root) down to your
 * current working directory"; without a repository there is no chain, so the
 * caller falls back to the working directory alone. Bounded to `maxDepth`
 * levels so a deep drive layout cannot turn this into a full-disk walk.
 */
export async function findRepositoryRoot(
    fsSeam: InstructionFs,
    startDir: string,
    maxDepth = 12,
): Promise<string | null> {
    let current = path.resolve(startDir);
    for (let depth = 0; depth <= maxDepth; depth++) {
        if (await fsSeam.isDirectory(path.join(current, '.git'))) { return current; }
        if (await fsSeam.isFile(path.join(current, '.git'))) { return current; }
        const parent = path.dirname(current);
        if (parent === current) { return null; }
        current = parent;
    }
    return null;
}

/** True when `child` is `parent` or lives inside it (case-insensitive on Windows). */
export function isInsidePath(child: string, parent: string): boolean {
    const normaliseArg = (value: string): string => {
        const resolved = path.resolve(value).replace(/\\/g, '/');
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const target = normaliseArg(child);
    const base = normaliseArg(parent);
    return target === base || target.startsWith(`${base}/`);
}

/** Path of `filePath` relative to `root`, with `/` separators. */
export function relativeDisplayPath(root: string, filePath: string): string {
    return path.relative(root, filePath).replace(/\\/g, '/');
}

