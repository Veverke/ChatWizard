// test/unit/repoIdentity.test.ts
//
// Repository identity — the fingerprint that survives a folder rename.
//
// VS Code hashes the workspace folder URI into `workspaceStorage/<hash>`, so a
// rename produces a brand-new identity and orphans the old chats. Git keeps the
// root commit and the remote, which is all `repoKey` needs. These tests pin down
// the normalisation (so a `git@github.com:` URL and an `https://…` URL agree) and
// the best-effort behaviour (no git / no commits / not a repository → undefined,
// never an exception).

import * as assert from 'assert';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    computeRepoKey,
    findRepoRoot,
    normalizePathKey,
    normalizeRemote,
    readRepoIdentity,
} from '../../src/workspace/repoIdentity';
import { removeTempDir } from '../helpers/fsCleanup';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const GIT_AVAILABLE = (() => {
    try {
        childProcess.execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
        return true;
    } catch {
        return false;
    }
})();

function git(repo: string, args: string[]): string {
    const out = childProcess.execFileSync('git', ['-C', repo, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
    });
    return typeof out === 'string' ? out.trim() : '';
}

// ---------------------------------------------------------------------------
// normalizeRemote
// ---------------------------------------------------------------------------

suite('normalizeRemote', () => {
    test('https, ssh and scp-like URLs for the same repository agree', () => {
        const expected = 'github.com/veverke/changem';
        assert.strictEqual(normalizeRemote('https://github.com/Veverke/ChanGem.git'), expected);
        assert.strictEqual(normalizeRemote('http://github.com/veverke/changem'), expected);
        assert.strictEqual(normalizeRemote('git@github.com:Veverke/ChanGem.git'), expected);
        assert.strictEqual(normalizeRemote('ssh://git@github.com/Veverke/ChanGem.git'), expected);
    });

    test('absent or blank remotes stay undefined', () => {
        assert.strictEqual(normalizeRemote(undefined), undefined);
        assert.strictEqual(normalizeRemote('   '), undefined);
    });
});

// ---------------------------------------------------------------------------
// computeRepoKey
// ---------------------------------------------------------------------------

suite('computeRepoKey', () => {
    test('is stable for the same remote and root commit', () => {
        const a = computeRepoKey('github.com/veverke/changem', 'abc123');
        const b = computeRepoKey('https://github.com/Veverke/ChanGem.git', 'abc123');
        assert.strictEqual(a, b);
        assert.ok(a.startsWith('r1:'));
    });

    test('differs when the root commit differs (different repositories)', () => {
        assert.notStrictEqual(
            computeRepoKey('github.com/veverke/changem', 'abc123'),
            computeRepoKey('github.com/veverke/changem', 'def456')
        );
    });

    test('a repository without a remote still gets a fingerprint', () => {
        const key = computeRepoKey(undefined, 'abc123');
        assert.ok(key.startsWith('r1:'));
        assert.notStrictEqual(key, computeRepoKey('github.com/veverke/changem', 'abc123'));
    });
});

// ---------------------------------------------------------------------------
// normalizePathKey
// ---------------------------------------------------------------------------

suite('normalizePathKey', () => {
    test('is case-insensitive and ignores a trailing separator', () => {
        const base = path.normalize(path.join(path.sep, 'src', '_', 'ChanGem'));
        assert.strictEqual(normalizePathKey(base.toUpperCase()), normalizePathKey(base));
        assert.strictEqual(normalizePathKey(base + path.sep), normalizePathKey(base));
    });
});

// ---------------------------------------------------------------------------
// findRepoRoot / readRepoIdentity — filesystem behaviour
// ---------------------------------------------------------------------------

suite('repository discovery', () => {
    let tmpDir: string;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-repo-identity-'));
    });

    teardown(() => {
        removeTempDir(tmpDir);
    });

    test('findRepoRoot walks up from a nested folder to the .git directory', () => {
        const repo = path.join(tmpDir, 'repo');
        const nested = path.join(repo, 'src', 'deep');
        fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
        fs.mkdirSync(nested, { recursive: true });

        assert.strictEqual(findRepoRoot(nested), path.resolve(repo));
        assert.strictEqual(findRepoRoot(repo), path.resolve(repo));
    });

    test('findRepoRoot returns undefined outside a repository', () => {
        const plain = path.join(tmpDir, 'plain');
        fs.mkdirSync(plain, { recursive: true });
        assert.strictEqual(findRepoRoot(plain), undefined);
    });

    test('readRepoIdentity returns undefined for a folder without .git', () => {
        assert.strictEqual(readRepoIdentity(tmpDir), undefined);
    });

    test('readRepoIdentity fingerprints a real repository (root commit + remote)', function () {
        if (!GIT_AVAILABLE) { this.skip(); }
        const repo = path.join(tmpDir, 'ChanGem');
        fs.mkdirSync(repo, { recursive: true });

        git(repo, ['init', '-q']);
        git(repo, ['config', 'user.email', 'test@example.com']);
        git(repo, ['config', 'user.name', 'Chat Wizard Test']);
        git(repo, ['commit', '--allow-empty', '-q', '-m', 'init']);
        git(repo, ['remote', 'add', 'origin', 'https://github.com/Veverke/ChanGem.git']);

        const identity = readRepoIdentity(repo);
        if (!identity) {
            assert.fail('expected a fingerprint for a committed repository');
        }
        const rootCommit = git(repo, ['rev-list', '--max-parents=0', 'HEAD']);
        assert.strictEqual(identity.rootCommit, rootCommit);
        assert.strictEqual(identity.remote, 'github.com/veverke/changem');
        assert.strictEqual(identity.repoKey, computeRepoKey(identity.remote, rootCommit));
        assert.strictEqual(identity.repoRoot, path.resolve(repo));
    });

    test('a renamed copy of the repository keeps the same fingerprint', function () {
        if (!GIT_AVAILABLE) { this.skip(); }
        // Simulates the real scenario: `ChangeGem` becomes `ChanGem`. The folder
        // name changes, the repository identity does not — that is the whole point.
        const before = path.join(tmpDir, 'ChangeGem');
        fs.mkdirSync(before, { recursive: true });
        git(before, ['init', '-q']);
        git(before, ['config', 'user.email', 'test@example.com']);
        git(before, ['config', 'user.name', 'Chat Wizard Test']);
        git(before, ['commit', '--allow-empty', '-q', '-m', 'init']);
        git(before, ['remote', 'add', 'origin', 'https://github.com/Veverke/ChanGem.git']);

        const renamed = path.join(tmpDir, 'ChanGem');
        fs.renameSync(before, renamed);

        const identity = readRepoIdentity(renamed);
        if (!identity) {
            assert.fail('expected a fingerprint after the rename');
        }
        assert.strictEqual(identity.repoKey, computeRepoKey('github.com/veverke/changem', identity.rootCommit));
    });

    test('a repository without commits has no stable identity yet', function () {
        if (!GIT_AVAILABLE) { this.skip(); }
        const repo = path.join(tmpDir, 'empty-repo');
        fs.mkdirSync(repo, { recursive: true });
        git(repo, ['init', '-q']);

        assert.strictEqual(readRepoIdentity(repo), undefined);
    });
});
