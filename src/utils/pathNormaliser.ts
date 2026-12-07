// src/utils/pathNormaliser.ts
// Normalises file paths for consistent comparison across OS and case differences.
//
// Feature 10: File-Centric History

import * as path from 'path';
import * as fs from 'fs';

/**
 * Cheap normalisation — resolves `.`/`..` via `path.resolve`, converts
 * backslashes to forward slashes, and lowercases the drive letter.
 * Does NOT perform synchronous disk I/O (no `fs.realpathSync`).
 * Suitable for bulk comparisons inside loops over many sessions/paths.
 */
export function cheapNormalisePath(p: string): string {
    if (!p || typeof p !== 'string') { return ''; }
    let normalised = path.resolve(p).replace(/\\/g, '/');
    normalised = normalised.replace(/^([A-Z]):\//, (_, drive: string) => `${drive.toLowerCase()}:/`);
    return normalised;
}

/**
 * Normalises a file path for consistent comparison:
 *   - Resolves `.` and `..` segments
 *   - Converts backslashes to forward slashes
 *   - On Windows: lowercases the drive letter (e.g. `C:/` → `c:/`)
 *   - Attempts `fs.realpathSync` for symlink resolution (best-effort, no throw)
 *
 * Prefer `cheapNormalisePath` for bulk comparisons inside loops;
 * use this only when symlink resolution is explicitly required.
 */
export function normalisePath(p: string): string {
    if (!p || typeof p !== 'string') { return ''; }

    // Best-effort realpath (resolves symlinks and makes path absolute)
    try {
        p = fs.realpathSync(p);
    } catch {
        // File may not exist yet — fall through to heuristic normalisation
        p = path.resolve(p);
    }

    // Forward slashes
    let normalised = p.replace(/\\/g, '/');

    // Lowercase drive letter on Windows (e.g. "C:/" → "c:/")
    normalised = normalised.replace(/^([A-Z]):\//, (_, drive: string) => `${drive.toLowerCase()}:/`);

    return normalised;
}

/**
 * Returns true when two paths refer to the same file after normalisation.
 */
export function isSamePath(a: string, b: string): boolean {
    return normalisePath(a) === normalisePath(b);
}

/**
 * The key shapes the file-history matching tiers accept (see `sessionMentionsFile`).
 *
 * - `exact` — `cheapNormalisePath` of the path: tier 1 of `sessionMentionsFile`
 *   and the only tier `sessionTouchesFile` honours.
 * - `fuzzy` — the lowercased, forward-slash form of a relative multi-segment
 *   path (tier 2) plus its basename (tier 3).
 *
 * Exposed so `SessionIndex` can precompute an inverted index whose lookups are
 * byte-for-byte equivalent to calling the matchers in a loop (HP-1 / MOD-2):
 * the index and the matchers must never drift apart.
 */
export interface FileHistoryKeys {
    exact: string;
    fuzzy: string[];
}

/**
 * Builds the index keys contributed by one **session-side** path candidate —
 * an `importantFiles` entry or a sidecar entity file path.
 *
 * `importantFiles` should only be indexed under `exact` (that is all
 * `sessionTouchesFile` accepts); sidecar entity paths should be indexed under
 * both `exact` and `fuzzy` (all three of `sessionMentionsFile`'s tiers).
 */
export function candidateFileKeys(p: string): FileHistoryKeys {
    if (!p) { return { exact: '', fuzzy: [] }; }
    const fuzzy: string[] = [];
    const candidate = p.replace(/\\/g, '/').toLowerCase();
    if (candidate) { fuzzy.push(candidate); }
    const basename = candidate.split('/').pop() ?? '';
    if (basename && basename !== candidate) { fuzzy.push(basename); }
    return { exact: cheapNormalisePath(p), fuzzy };
}

/**
 * Builds the keys to look up for one **query** path (already normalised by
 * `normalisePath`).
 *
 * Mirrors `sessionMentionsFile` exactly: tier 2 compares the *lowercased*
 * candidate against the query as written, so every raw (case-preserved) path
 * suffix is a key; tier 3 compares basenames case-insensitively.
 */
export function queryFileKeys(normalisedPath: string): FileHistoryKeys {
    if (!normalisedPath) { return { exact: '', fuzzy: [] }; }
    const parts = normalisedPath.split('/');
    const fuzzy: string[] = [];
    for (let i = 1; i < parts.length; i++) {
        const suffix = parts.slice(i).join('/');
        if (suffix) { fuzzy.push(suffix); }
    }
    const basename = (parts[parts.length - 1] ?? '').toLowerCase();
    if (basename) { fuzzy.push(basename); }
    return { exact: normalisedPath, fuzzy };
}

/**
 * Checks whether a session's importantFiles (already normalised) contains the
 * given normalised query path.
 * Uses cheapNormalisePath for per-entry normalisation to avoid repeated disk I/O.
 */
export function sessionTouchesFile(
    importantFiles: string[] | undefined,
    normalisedQueryPath: string,
): boolean {
    if (!importantFiles || importantFiles.length === 0) { return false; }
    return importantFiles.some(f => cheapNormalisePath(f) === normalisedQueryPath);
}

/**
 * Checks whether any entry in `filePaths` (typically entity-extracted, possibly
 * relative) refers to the same file as `normalisedQueryPath`.
 *
 * Three tiers of matching (in order):
 *  1. Exact match after cheap (no-I/O) normalisation — handles absolute paths
 *     without touching the disk. (Tier 1 deliberately avoids `fs.realpathSync`
 *     so this stays a pure string comparison inside hot loops.)
 *  2. Suffix match for multi-segment relative paths (e.g. `docs/intent.md`
 *     matches the end of `c:/_/chatwizard/docs/intent.md`).
 *  3. Basename match for bare filenames (e.g. `intent.md` matches the filename
 *     of `c:/_/chatwizard/docs/intent.md`). This tier is intentionally fuzzy
 *     and may produce false positives for generic names like `index.ts`.
 */
export function sessionMentionsFile(
    filePaths: string[] | undefined,
    normalisedQueryPath: string,
): boolean {
    if (!filePaths || filePaths.length === 0) { return false; }
    const queryBasename = normalisedQueryPath.split('/').pop() ?? '';
    return filePaths.some(f => {
        if (!f) { return false; }
        // Normalise separators without calling full realpathSync on relative paths
        const candidate = f.replace(/\\/g, '/').toLowerCase();
        // 1. Exact match (cheap — no synchronous disk I/O; see issue #110)
        if (cheapNormalisePath(f) === normalisedQueryPath) { return true; }
        // 2. Suffix match for multi-segment paths like 'docs/intent.md'
        if (candidate.includes('/') && normalisedQueryPath.endsWith('/' + candidate)) { return true; }
        // 3. Basename match for bare filenames like 'intent.md'
        const candidateBasename = candidate.split('/').pop() ?? '';
        return candidateBasename === queryBasename.toLowerCase();
    });
}
