// test/e2e/gitContextReader.test.ts
// Feature 25 — Git/Branch Linkage

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as childProcess from 'child_process';
import { execFileSync } from 'child_process';
import { readGitContextAsync, GitContextCache } from '../../src/utils/gitContextReader';
import { removeTempDir } from '../helpers/fsCleanup';

/**
 * Remove a temp repo directory.
 *
 * On Windows `fs.rmSync` fails with EPERM on the `.git` tree (files Windows
 * refuses to unlink), and its built-in retries only multiply the wait: the old
 * 10 attempts x 3 retries x 200 ms plus 300 ms busy-waits took ~23 s, blowing
 * past mocha's 10 s hook timeout.  `cmd /c rmdir /s /q` removes the same tree
 * in ~150 ms, so try it right after a single fast `rmSync` attempt.
 *
 * Never throws — this is cleanup only.
 */
function removeTempRepo(dir: string): void {
    if (!dir || !fs.existsSync(dir)) { return; }
    try {
        removeTempDir(dir);
        return;
    } catch { /* EPERM on Windows — fall through to rmdir */ }
    try {
        execFileSync('cmd.exe', ['/c', 'rmdir', '/s', '/q', dir], { timeout: 5000, stdio: 'ignore' });
        if (!fs.existsSync(dir)) { return; }
    } catch { /* fall through to rename */ }
    // Last resort: rename so the next run isn't polluted; the OS reclaims TEMP.
    try { fs.renameSync(dir, dir + '.orphaned'); } catch { /* noop */ }
}

/** Create a temp git repo with one commit and return its path */
function createTempRepo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-git-test-'));
    childProcess.execFileSync('git', ['init'], { cwd: dir });
    childProcess.execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: dir });
    childProcess.execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'README.md'), '# test', 'utf8');
    childProcess.execFileSync('git', ['add', '.'], { cwd: dir });
    childProcess.execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
    return dir;
}

suite('Feature 25 — Git Context Reader', () => {
    let repoDir: string;

    suiteSetup(() => {
        repoDir = createTempRepo();
    });

    suiteTeardown(() => {
        removeTempRepo(repoDir);
    });

    test('returns correct branch for a valid git repo', async () => {
        const ctx = await readGitContextAsync(repoDir);
        assert.ok(ctx !== undefined, 'should return a GitContext for a valid repo');
        assert.ok(typeof ctx.branch === 'string' && ctx.branch.length > 0, 'branch should be non-empty');
    });

    test('returns a commit hash for a valid git repo', async () => {
        const ctx = await readGitContextAsync(repoDir);
        assert.ok(ctx?.headCommit, 'headCommit should be populated');
        // Short SHA is typically 7+ chars
        assert.ok(ctx!.headCommit!.length >= 7, 'headCommit should be a reasonable short SHA');
    });

    test('returns undefined for a non-git directory', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-non-git-'));
        try {
            const ctx = await readGitContextAsync(tmpDir);
            assert.strictEqual(ctx, undefined, 'should return undefined for non-git directory');
        } finally {
            removeTempRepo(tmpDir);
        }
    });

    test('returns undefined for an empty path', async () => {
        const ctx = await readGitContextAsync('');
        assert.strictEqual(ctx, undefined, 'should return undefined for empty path');
    });

    test('does not throw for a non-existent path', async () => {
        const ctx = await readGitContextAsync('/nonexistent/path/that/does/not/exist');
        assert.strictEqual(ctx, undefined, 'should return undefined without throwing');
    });
});

suite('Feature 25 — Git Context Cache', () => {
    let repoDir: string;

    suiteSetup(() => {
        repoDir = createTempRepo();
    });

    suiteTeardown(() => {
        removeTempRepo(repoDir);
    });

    test('caches results and returns same object on second call', async () => {
        const cache = new GitContextCache(60_000);
        const first = await cache.getOrFetch(repoDir);
        const second = await cache.getOrFetch(repoDir);
        // Same reference since it's cached
        assert.strictEqual(first, second, 'cached result should be the same object');
    });

    test('invalidate() causes a fresh fetch on next call', async () => {
        const cache = new GitContextCache(60_000);
        const first = await cache.getOrFetch(repoDir);
        cache.invalidate(repoDir);
        const second = await cache.getOrFetch(repoDir);
        // Both should have the same branch (same repo), but may be different objects
        assert.strictEqual(first?.branch, second?.branch, 'branch should remain the same after re-fetch');
    });

    test('clear() removes all cached entries', async () => {
        const cache = new GitContextCache(60_000);
        await cache.getOrFetch(repoDir);
        cache.clear();
        // After clear, next call should re-fetch — just verify it doesn't throw
        const ctx = await cache.getOrFetch(repoDir);
        assert.ok(ctx !== undefined, 'should still return valid context after clear+refetch');
    });

});

// ---------------------------------------------------------------------------
// Branch at a point in time (HEAD reflog)
//
// The branch a chat ran on is reconstructed from the reflog, because chat files
// of Cline / Roo / Claude carry no branch and the SQLite cache cannot carry
// `gitContext` across restarts.
// ---------------------------------------------------------------------------

/** `git` with a fixed identity, so commits work in a bare temp repo. */
function git(cwd: string, args: string[]): void {
    childProcess.execFileSync('git', args, {
        cwd,
        env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' },
    });
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

suite('Feature 25 — branch at a point in time', () => {
    let repoDir: string;
    let initialBranch: string;
    /** A moment before the reflog records any checkout (only the initial commit). */
    let beforeAnyCheckoutIso: string;
    /** A moment while `feature-x` was checked out. */
    let onFeatureIso: string;
    /** A moment when the work was back on the initial branch (the current state). */
    let backOnInitialIso: string;

    suiteSetup(async function () {
        // Several git subprocesses plus the deliberate one-second gaps below; the
        // default 10 s hook budget is tight on a slow/loaded Windows machine.
        this.timeout(30_000);

        repoDir = createTempRepo();
        // `git init` picks the machine's default branch name (master or main).
        initialBranch = childProcess.execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir })
            .toString().trim();
        beforeAnyCheckoutIso = new Date().toISOString();

        // Reflog times have one-second resolution, so the checkouts are separated
        // by just over a second to keep the timeline unambiguous.
        await sleep(1100);
        git(repoDir, ['checkout', '-b', 'feature-x']);
        onFeatureIso = new Date().toISOString();
        await sleep(1100);
        git(repoDir, ['checkout', initialBranch]);
        backOnInitialIso = new Date().toISOString();
    });

    suiteTeardown(() => {
        removeTempRepo(repoDir);
    });

    test('the branch of the moment is used, not today\'s HEAD', async () => {
        const cache = new GitContextCache(60_000);

        assert.strictEqual(await cache.getBranchAtAsync(repoDir, onFeatureIso), 'feature-x');
        assert.strictEqual(
            await cache.getBranchAtAsync(repoDir, backOnInitialIso),
            initialBranch,
            'a chat from before the last checkout keeps its own branch',
        );
        assert.strictEqual(
            await cache.getBranchAtAsync(repoDir, new Date().toISOString()),
            initialBranch,
            'and today\'s chats get the branch checked out now',
        );
    });

    test('a chat from before the first checkout in the reflog falls back to "unknown"', async () => {
        const cache = new GitContextCache(60_000);

        assert.strictEqual(
            await cache.getBranchAtAsync(repoDir, beforeAnyCheckoutIso),
            undefined,
            'the reflog only names a branch once a checkout is recorded — the caller falls back to HEAD',
        );
    });

    test('a moment older than the reflog resolves to no branch', async () => {
        const cache = new GitContextCache(60_000);

        assert.strictEqual(await cache.getBranchAtAsync(repoDir, '2001-01-01T00:00:00Z'), undefined);
        assert.strictEqual(await cache.getBranchAtAsync(repoDir, undefined), undefined);
    });

    test('a directory that is not a repository resolves to no branch', async () => {
        const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-plain-'));
        try {
            const cache = new GitContextCache(60_000);
            assert.strictEqual(await cache.getBranchAtAsync(plain, new Date().toISOString()), undefined);
        } finally {
            removeTempRepo(plain);
        }
    });
});
