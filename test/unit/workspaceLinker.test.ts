// test/unit/workspaceLinker.test.ts
//
// Rename tracking — orchestration on top of the pure rules.
//
// `workspaceLinks` decides *which* previous folder belongs to the current one;
// this file pins down the parts that need the file system and the cache:
//
//   - the injected "is this folder still in use?" probes, because a rename in
//     Explorer leaves the OLD folder behind as an empty directory and reading
//     that leftover as "still there" is what kept renamed repositories' chats
//     invisible;
//   - the folders chat sources still report but Chat Wizard never fingerprinted
//     (a rename that happened before the extension ran there leaves no identity
//     row at all);
//   - one fingerprint row per folder, even when the same folder is reported in
//     two spellings (the open folder is lower-cased, discovery keeps its case).

import * as assert from 'assert';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as vscode from 'vscode';
import { WorkspaceLinker } from '../../src/workspace/workspaceLinker';
import type { ICacheManager } from '../../src/cache/cacheManager';
import type { WorkspaceAlias, WorkspaceIdentityRecord } from '../../src/workspace/workspaceLinks';
import { removeTempDir } from '../helpers/fsCleanup';

const GIT_AVAILABLE = (() => {
    try {
        childProcess.execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
        return true;
    } catch {
        return false;
    }
})();

interface FakeCache {
    cache: ICacheManager;
    storedIdentities: WorkspaceIdentityRecord[];
    storedAliases: WorkspaceAlias[];
}

/** Cache double: only the rename-tracking accessors are implemented. */
function makeCache(initial: {
    identities?: WorkspaceIdentityRecord[];
    aliases?: WorkspaceAlias[];
} = {}): FakeCache {
    const identities = initial.identities ?? [];
    const aliases = initial.aliases ?? [];
    const storedIdentities: WorkspaceIdentityRecord[] = [];
    const storedAliases: WorkspaceAlias[] = [];

    const cache = {
        getWorkspaceIdentities: () => [...identities, ...storedIdentities],
        getWorkspaceAliases: () => [...aliases, ...storedAliases],
        upsertWorkspaceIdentity: (record: WorkspaceIdentityRecord) => { storedIdentities.push(record); },
        upsertWorkspaceAlias: (alias: WorkspaceAlias) => { storedAliases.push(alias); },
        deleteWorkspaceAlias: () => { /* unused here */ },
    } as unknown as ICacheManager;

    return { cache, storedIdentities, storedAliases };
}

const silentChannel = { appendLine: () => undefined } as unknown as vscode.OutputChannel;

function identity(folderPath: string, repoKey?: string, rootCommit?: string): WorkspaceIdentityRecord {
    return { path: folderPath, repoKey, rootCommit, lastSeen: '2026-11-30T00:00:00.000Z' };
}

function linker(fake: FakeCache): WorkspaceLinker {
    return new WorkspaceLinker(fake.cache, silentChannel);
}

suite('WorkspaceLinker — rename detection', () => {
    let tmpDir: string;
    let changeGem: string;
    let chanGem: string;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-workspace-linker-'));
        // The real shape: the folder was renamed and the old name is left behind
        // as an empty directory.
        changeGem = path.join(tmpDir, 'ChangeGem');
        chanGem = path.join(tmpDir, 'ChanGem');
        fs.mkdirSync(changeGem, { recursive: true });
        fs.mkdirSync(chanGem, { recursive: true });
        fs.writeFileSync(path.join(chanGem, 'package.json'), '{}');
    });

    teardown(() => {
        removeTempDir(tmpDir);
    });

    test('an empty leftover old folder + the same repository is linked automatically', () => {
        const fake = makeCache({
            identities: [
                identity(changeGem, 'r1:same', 'root-commit'),
                identity(chanGem, 'r1:same', 'root-commit'),
            ],
        });

        const candidates = linker(fake).candidates([chanGem]);

        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].oldPath, changeGem);
        assert.strictEqual(candidates[0].newPath, chanGem);
        assert.strictEqual(candidates[0].kind, 'auto');
    });

    test('applyCandidates persists the automatic link', () => {
        const fake = makeCache({
            identities: [
                identity(changeGem, 'r1:same', 'root-commit'),
                identity(chanGem, 'r1:same', 'root-commit'),
            ],
        });
        const subject = linker(fake);

        const applied = subject.applyCandidates(subject.candidates([chanGem]), 'auto');

        assert.strictEqual(applied, 1);
        assert.strictEqual(fake.storedAliases.length, 1);
        assert.strictEqual(fake.storedAliases[0].oldPath, changeGem);
        assert.strictEqual(fake.storedAliases[0].newPath, chanGem);
        assert.strictEqual(fake.storedAliases[0].status, 'auto');
    });

    test('a folder Chat Wizard never fingerprinted is still proposed (name similarity)', () => {
        // Reproduces a real install: the cache knows nothing about ChangeGem, but
        // the Copilot workspace storage of the old folder still reports it.
        const fake = makeCache({ identities: [] });

        const candidates = linker(fake).candidates([chanGem], [changeGem]);

        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].oldPath, changeGem);
        assert.strictEqual(candidates[0].reason, 'name-similarity');
        assert.strictEqual(candidates[0].kind, 'ask');
    });

    test('an observed folder that is already fingerprinted is not duplicated', () => {
        const fake = makeCache({
            identities: [
                identity(changeGem, 'r1:same', 'root-commit'),
                identity(chanGem, 'r1:same', 'root-commit'),
            ],
        });

        const candidates = linker(fake).candidates([chanGem], [changeGem, chanGem]);

        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].kind, 'auto');
    });

    test('the same current folder fingerprinted in two spellings keeps the link automatic', () => {
        const fake = makeCache({
            identities: [
                identity(changeGem, 'r1:same', 'root-commit'),
                identity(chanGem, 'r1:same', 'root-commit'),
                // The lower-cased open folder was fingerprinted as a second row.
                identity(chanGem.toUpperCase(), 'r1:same', 'root-commit'),
            ],
        });

        const candidates = linker(fake).candidates([chanGem]);

        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].kind, 'auto');
    });

    test('an old folder that still holds files is only proposed as a question', () => {
        fs.writeFileSync(path.join(changeGem, 'package.json'), '{}');
        const fake = makeCache({
            identities: [
                identity(changeGem, 'r1:same', 'root-commit'),
                identity(chanGem, 'r1:same', 'root-commit'),
            ],
        });
        const subject = linker(fake);

        const candidates = subject.candidates([chanGem]);

        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].kind, 'ask');
        // `auto` mode must not act on a question, and must not write anything.
        assert.strictEqual(subject.applyCandidates(candidates, 'auto'), 0);
        assert.deepStrictEqual(fake.storedAliases, []);
    });

    test('refreshIdentities stores one fingerprint per folder, not one per spelling', function () {
        if (!GIT_AVAILABLE) { this.skip(); }
        const git = (args: string[]) => childProcess.execFileSync('git', ['-C', chanGem, ...args], {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
        });
        git(['init', '-q']);
        git(['config', 'user.email', 'test@example.com']);
        git(['config', 'user.name', 'Chat Wizard Test']);
        git(['commit', '--allow-empty', '-q', '-m', 'init']);

        const fake = makeCache();
        linker(fake).refreshIdentities([chanGem.toLowerCase(), chanGem]);

        assert.strictEqual(fake.storedIdentities.length, 1);
        assert.strictEqual(fake.storedIdentities[0].path, chanGem.toLowerCase());
    });
});
