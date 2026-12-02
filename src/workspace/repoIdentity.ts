// src/workspace/repoIdentity.ts
//
// Repository identity — the only thing that lets Chat Wizard recognise a folder
// after it has been renamed or moved.
//
// A VS Code workspace is identified by the hash of its folder URI, so renaming
// `ChangeGem` → `ChanGem` produces a brand-new identity and orphans every chat
// that was stored under the old one. GitHub Copilot has the same limitation.
// Git does not: a renamed checkout keeps its root commit and its remote, which
// is what `repoKey` is derived from. Chat Wizard records that key while the old
// folder still exists (see `CacheManager.upsertWorkspaceIdentity`) and can then
// match it against the new location.
//
// Everything here is best-effort: a missing git binary, a worktree, a
// sub-directory of a monorepo or a non-repository folder all degrade to
// `undefined`, never to an exception.

import * as fs from 'fs';
import * as path from 'path';
import * as childProcess from 'child_process';
import * as crypto from 'crypto';

/** What we know about the repository behind a workspace folder. */
export interface RepoIdentity {
    /** Stable fingerprint — `sha1(remote + rootCommit)`, prefixed with `r1:`. */
    repoKey: string;
    /** Normalised `origin` URL, when the repository has one. */
    remote?: string;
    /** Root commit(s), joined with `|` when the history has more than one root. */
    rootCommit: string;
    /** Absolute path of the directory that contains `.git`. */
    repoRoot: string;
}

/** Maximum number of parent directories inspected when looking for `.git`. */
const MAX_ROOT_DEPTH = 6;
/** Timeout for a single git invocation (ms) — a hung git must not block activation. */
const GIT_TIMEOUT_MS = 3_000;

/**
 * Normalise a folder path for identity comparisons.
 *
 * Lower-cased unconditionally so that Code, Code - Insiders and Chat Wizard's
 * own callers agree on the key even when they report different casing (the
 * existing scope helpers do the same — see `isPathInScope`).
 */
export function normalizePathKey(p: string): string {
    const normalised = path.normalize(p);
    const trimmed = normalised.length > 1 && /[\\/]$/.test(normalised)
        ? normalised.slice(0, -1)
        : normalised;
    return trimmed.toLowerCase();
}

/**
 * Nearest ancestor of `dir` that contains a `.git` entry, or `undefined`.
 *
 * Walking up means a workspace opened on a sub-directory of a repository still
 * resolves to the same identity as the repository root. Callers decide whether
 * that is acceptable (Chat Wizard only auto-links when the *old* folder is
 * gone, so a shared key inside one repository never merges live folders).
 */
export function findRepoRoot(dir: string): string | undefined {
    let current = path.resolve(dir);
    for (let depth = 0; depth <= MAX_ROOT_DEPTH; depth++) {
        try {
            if (fs.existsSync(path.join(current, '.git'))) { return current; }
        } catch {
            return undefined;
        }
        const parent = path.dirname(current);
        if (parent === current) { return undefined; }
        current = parent;
    }
    return undefined;
}

function git(repoRoot: string, args: string[]): string | undefined {
    try {
        const out = childProcess.execFileSync(
            'git',
            ['-C', repoRoot, ...args],
            { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
        );
        const text = typeof out === 'string' ? out.trim() : '';
        return text.length > 0 ? text : undefined;
    } catch {
        return undefined;
    }
}

/** `origin` URL with protocol- and `.git`-noise removed, for comparing remotes. */
export function normalizeRemote(remote: string | undefined): string | undefined {
    if (!remote) { return undefined; }
    let value = remote.trim().toLowerCase();
    value = value.replace(/^[a-z+]+:\/\//, '');      // https://, ssh://, git://
    value = value.replace(/^[^@/]+@/, '');           // git@github.com:
    value = value.replace(/:/g, '/');                // host:owner/repo
    value = value.replace(/\.git$/, '');
    value = value.replace(/\/+$/, '');
    return value.length > 0 ? value : undefined;
}

/** `r1:<sha1>` fingerprint. Exported so tests can build expectations. */
export function computeRepoKey(remote: string | undefined, rootCommit: string): string {
    const material = `${normalizeRemote(remote) ?? ''}\n${rootCommit}`;
    return 'r1:' + crypto.createHash('sha1').update(material).digest('hex');
}

/**
 * Read the repository identity of a workspace folder.
 *
 * Returns `undefined` when the folder is not inside a git repository, when git
 * is unavailable, or when the repository has no commit yet (a freshly
 * `git init`-ed folder has no root commit and therefore no stable identity).
 */
export function readRepoIdentity(dir: string): RepoIdentity | undefined {
    const repoRoot = findRepoRoot(dir);
    if (!repoRoot) { return undefined; }

    const roots = git(repoRoot, ['rev-list', '--max-parents=0', 'HEAD']);
    if (!roots) { return undefined; }
    const rootCommit = roots.split(/\s+/).filter(Boolean).sort().join('|');
    if (!rootCommit) { return undefined; }

    const remote = normalizeRemote(git(repoRoot, ['config', '--get', 'remote.origin.url']));
    return {
        repoKey: computeRepoKey(remote, rootCommit),
        remote,
        rootCommit,
        repoRoot,
    };
}
