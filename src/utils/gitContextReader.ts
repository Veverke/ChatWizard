// src/utils/gitContextReader.ts
// Feature 25 — Git/Branch Linkage

import { execFile } from 'child_process';
import type { GitContext } from '../types/index';

const GIT_TIMEOUT_MS = 2000;

/**
 * Execute a git command in the given working directory.
 * Resolves with stdout (trimmed), or rejects on error / timeout.
 */
function runGit(args: string[], cwd: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const proc = execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS }, (err, stdout) => {
            if (err) { reject(err); return; }
            resolve(stdout.trim());
        });
        // Additional safety: reject if the process hangs
        proc.on('error', reject);
    });
}

/**
 * Read the current git branch and HEAD commit for the given workspace path.
 *
 * - Executes `git rev-parse --abbrev-ref HEAD` for the branch name.
 * - Executes `git rev-parse --short HEAD` for the short commit SHA.
 * - Returns `undefined` gracefully when:
 *     - The path is not a git repository.
 *     - The git binary is not installed.
 *     - The subprocess times out (> 2 seconds).
 *
 * Never throws — all errors are caught and result in `undefined`.
 */
export async function readGitContextAsync(workspacePath: string): Promise<GitContext | undefined> {
    if (!workspacePath) { return undefined; }

    try {
        const [branch, headCommit] = await Promise.all([
            runGit(['-C', workspacePath, 'rev-parse', '--abbrev-ref', 'HEAD'], workspacePath),
            runGit(['-C', workspacePath, 'rev-parse', '--short', 'HEAD'], workspacePath).catch(() => undefined),
        ]);

        if (!branch || branch === 'HEAD') {
            // Detached HEAD — no branch name available
            return headCommit ? { branch: '(detached HEAD)', headCommit, repoRoot: workspacePath } : undefined;
        }

        return {
            branch,
            headCommit: headCommit ?? undefined,
            repoRoot: workspacePath,
        };
    } catch {
        // Not a git repo, git not installed, or timed out — return undefined gracefully
        return undefined;
    }
}

// ─── Branch history (HEAD reflog) ────────────────────────────────────────────

/** Field separator used in the reflog format string (`%x1f` = unit separator). */
const REFLOG_FIELD_SEP = '\u001f';

/** Newest reflog entries read per repository — enough to cover months of work. */
const REFLOG_MAX_ENTRIES = 2000;

/** `checkout: moving from <old> to <new>` — the only entry that changes the branch. */
const CHECKOUT_SUBJECT = /^checkout: moving from .+ to (.+)$/;

/** One point of a repository's HEAD timeline. */
export interface ReflogCheckout {
    /** When the reflog entry was written (epoch milliseconds). */
    timestampMs: number;
    /** Branch the checkout moved to. `undefined` for entries that are not checkouts. */
    branch?: string;
}

/**
 * Parse the output of
 *   `git reflog --date=unix --format=%gd%x1f%gs`
 * into a **chronological** list of HEAD movements (oldest first).
 *
 * Git prints the reflog newest first; the sort makes the walk in
 * {@link resolveBranchAtTime} a simple forward scan. Unparseable lines are
 * skipped rather than failing the whole read — a `%gs` subject may legitimately
 * be anything the user wrote.
 */
export function parseReflogCheckouts(reflogOutput: string): ReflogCheckout[] {
    const entries: ReflogCheckout[] = [];
    for (const line of reflogOutput.split(/\r?\n/)) {
        const sep = line.indexOf(REFLOG_FIELD_SEP);
        if (sep <= 0) { continue; }
        // HEAD@{1764506197} — with --date=unix the selector carries the entry time.
        const selector = line.slice(0, sep);
        const timeMatch = /@\{(\d+)\}/.exec(selector);
        if (!timeMatch) { continue; }
        const timestampMs = Number(timeMatch[1]) * 1000;
        if (!Number.isFinite(timestampMs)) { continue; }

        const subject = line.slice(sep + 1).trim();
        const checkout = CHECKOUT_SUBJECT.exec(subject);
        entries.push({ timestampMs, branch: checkout ? checkout[1].trim() : undefined });
    }
    return entries.sort((a, b) => a.timestampMs - b.timestampMs);
}

/**
 * Which branch was checked out in a repository at `isoDate`, reconstructed from
 * its HEAD reflog.
 *
 * Chat files do not record a branch (Cline, Roo, Claude, …), so the branch can
 * only be inferred from the repository timeline: walk the reflog up to the
 * session's last activity and remember the last `checkout:` target. A chat from
 * three branches ago is attributed to the branch that was checked out *then*
 * instead of today's HEAD.
 *
 * Returns `undefined` when the moment predates the reflog (fresh clone,
 * truncated history) — callers fall back to the current branch.
 */
export function resolveBranchAtTime(reflogOutput: string, isoDate: string | undefined): string | undefined {
    if (!isoDate) { return undefined; }
    const targetMs = Date.parse(isoDate);
    if (isNaN(targetMs)) { return undefined; }

    let branch: string | undefined;
    for (const entry of parseReflogCheckouts(reflogOutput)) {
        if (entry.timestampMs > targetMs) { break; }
        if (entry.branch) { branch = entry.branch; }
    }
    return branch;
}

/**
 * Simple in-memory cache for git context results.
 * Caches results per workspace path for a configurable TTL (default: 5 minutes).
 * Avoids repeated subprocess calls when multiple sessions share the same workspace.
 */
export class GitContextCache {
    private readonly _cache = new Map<string, { context: GitContext | undefined; expiresAt: number }>();
    /** Raw HEAD reflogs, one `git` call per repository regardless of session count. */
    private readonly _reflogCache = new Map<string, { output: string | undefined; expiresAt: number }>();
    private readonly _ttlMs: number;

    constructor(ttlMs = 5 * 60_000) {
        this._ttlMs = ttlMs;
    }

    /**
     * Branch that was checked out in `workspacePath` at `isoDate` (see
     * {@link resolveBranchAtTime}). The reflog is read once per workspace and
     * reused for every session of that repository.
     */
    async getBranchAtAsync(workspacePath: string, isoDate: string | undefined): Promise<string | undefined> {
        if (!workspacePath || !isoDate) { return undefined; }
        const output = await this._getReflogAsync(workspacePath);
        if (!output) { return undefined; }
        return resolveBranchAtTime(output, isoDate);
    }

    private async _getReflogAsync(workspacePath: string): Promise<string | undefined> {
        const now = Date.now();
        const cached = this._reflogCache.get(workspacePath);
        if (cached && now < cached.expiresAt) { return cached.output; }

        const output = await runGit(
            ['-C', workspacePath, 'reflog', '--date=unix', '--format=%gd%x1f%gs', `--max-count=${REFLOG_MAX_ENTRIES}`],
            workspacePath,
        ).catch(() => undefined);

        this._reflogCache.set(workspacePath, { output, expiresAt: now + this._ttlMs });
        return output;
    }

    async getOrFetch(workspacePath: string): Promise<GitContext | undefined> {
        const now = Date.now();
        const cached = this._cache.get(workspacePath);
        if (cached && now < cached.expiresAt) {
            return cached.context;
        }
        const context = await readGitContextAsync(workspacePath);
        this._cache.set(workspacePath, { context, expiresAt: now + this._ttlMs });
        return context;
    }

    /** Remove a specific entry (e.g. after a git operation). */
    invalidate(workspacePath: string): void {
        this._cache.delete(workspacePath);
        this._reflogCache.delete(workspacePath);
    }

    /** Clear all cached entries. */
    clear(): void {
        this._cache.clear();
        this._reflogCache.clear();
    }
}