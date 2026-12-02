// test/unit/workspaceLinks.test.ts
//
// Rename tracking — pure unit tests.
//
// A VS Code workspace is identified by the hash of its folder URI, so renaming
// `ChangeGem` → `ChanGem` orphans every chat stored under the old hash. The fix
// resolves identity at query time instead of moving data: an accepted folder
// link (`oldPath → newPath`) widens the effective scope. Everything that decides
// which folder is a previous location of which lives here, with no fs/vscode
// imports, so it can be pinned down without an extension host.

import * as assert from 'assert';
import * as path from 'path';
import {
    MAX_ALIAS_DEPTH,
    WorkspaceAlias,
    WorkspaceIdentityRecord,
    activeAliasMap,
    expandPathsWithAliases,
    findLinkCandidates,
    nameDistance,
    resolveCanonicalPath,
    workspaceIdsForPaths,
} from '../../src/workspace/workspaceLinks';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Absolute-looking, platform-correct paths so `path.normalize` is a no-op. */
function folder(name: string): string {
    return path.normalize(path.join(path.sep, 'src', '_', name));
}

function alias(oldPath: string, newPath: string, status: WorkspaceAlias['status'] = 'user'): WorkspaceAlias {
    return { oldPath, newPath, status, createdAt: '2026-11-30T00:00:00.000Z' };
}

function identity(folderPath: string, repoKey?: string, rootCommit?: string): WorkspaceIdentityRecord {
    return { path: folderPath, repoKey, rootCommit, lastSeen: '2026-11-30T00:00:00.000Z' };
}

const CHANGE_GEM = folder('ChangeGem');
const CHAN_GEM = folder('ChanGem');
const OTHER = folder('Other');

// ---------------------------------------------------------------------------
// nameDistance
// ---------------------------------------------------------------------------

suite('nameDistance', () => {
    test('identical names (case-insensitive) have distance 0', () => {
        assert.strictEqual(nameDistance('ChanGem', 'changem'), 0);
    });

    test('the real rename ChangeGem -> ChanGem is a near match', () => {
        // Dropping the repeated "ge" is two deletions.
        assert.strictEqual(nameDistance('ChangeGem', 'ChanGem'), 2);
    });

    test('unrelated names exceed the default threshold', () => {
        assert.ok(nameDistance('ChangeGem', 'Other') > 3);
    });
});

// ---------------------------------------------------------------------------
// Alias resolution
// ---------------------------------------------------------------------------

suite('alias resolution', () => {
    test('activeAliasMap ignores rejected links', () => {
        const map = activeAliasMap([
            alias(CHANGE_GEM, CHAN_GEM, 'auto'),
            alias(OTHER, CHAN_GEM, 'rejected'),
        ]);
        assert.strictEqual(map.size, 1);
        assert.strictEqual(map.get(CHANGE_GEM.toLowerCase()), CHAN_GEM.toLowerCase());
    });

    test('resolveCanonicalPath follows a chain to the current folder', () => {
        const map = activeAliasMap([
            alias(folder('A'), folder('B')),
            alias(folder('B'), folder('C')),
        ]);
        assert.strictEqual(resolveCanonicalPath(folder('A'), map), folder('C').toLowerCase());
    });

    test('resolveCanonicalPath stops on a cycle instead of looping', () => {
        const map = activeAliasMap([
            alias(folder('A'), folder('B')),
            alias(folder('B'), folder('A')),
        ]);
        // Must terminate and return a path (any path in the cycle is acceptable).
        const resolved = resolveCanonicalPath(folder('A'), map);
        assert.ok([folder('A').toLowerCase(), folder('B').toLowerCase()].includes(resolved));
    });

    test('resolveCanonicalPath is bounded by MAX_ALIAS_DEPTH', () => {
        const aliases: WorkspaceAlias[] = [];
        for (let i = 0; i <= MAX_ALIAS_DEPTH + 2; i++) {
            aliases.push(alias(folder(`step${i}`), folder(`step${i + 1}`)));
        }
        const map = activeAliasMap(aliases);

        const resolved = resolveCanonicalPath(folder('step0'), map);
        // Did not reach the end of the chain, but did not hang either.
        assert.notStrictEqual(resolved, folder(`step${MAX_ALIAS_DEPTH + 3}`).toLowerCase());
    });
});

// ---------------------------------------------------------------------------
// Scope expansion — this is what makes old chats visible again
// ---------------------------------------------------------------------------

suite('expandPathsWithAliases', () => {
    test('a linked previous location is added to the current one', () => {
        const expanded = expandPathsWithAliases([CHAN_GEM], [alias(CHANGE_GEM, CHAN_GEM, 'auto')]);
        assert.deepStrictEqual(expanded, [CHAN_GEM, CHANGE_GEM]);
    });

    test('unrelated aliases leave the scope untouched', () => {
        const expanded = expandPathsWithAliases([CHAN_GEM], [alias(OTHER, folder('Elsewhere'))]);
        assert.deepStrictEqual(expanded, [CHAN_GEM]);
    });

    test('rejected links never widen the scope', () => {
        const expanded = expandPathsWithAliases([CHAN_GEM], [alias(CHANGE_GEM, CHAN_GEM, 'rejected')]);
        assert.deepStrictEqual(expanded, [CHAN_GEM]);
    });

    test('a chain A -> B -> C expands the open folder C with A and B', () => {
        const a = folder('A');
        const b = folder('B');
        const c = folder('C');
        const expanded = expandPathsWithAliases([c], [alias(a, b), alias(b, c)]);
        const keys = expanded.map(p => p.toLowerCase()).sort();
        assert.deepStrictEqual(keys, [a.toLowerCase(), b.toLowerCase(), c.toLowerCase()].sort());
    });

    test('duplicates are removed case-insensitively', () => {
        const expanded = expandPathsWithAliases(
            [CHAN_GEM, CHAN_GEM.toUpperCase()],
            [alias(CHANGE_GEM, CHAN_GEM)]
        );
        assert.strictEqual(expanded.length, 2); // current folder + one previous location
    });
});

// ---------------------------------------------------------------------------
// workspaceIdsForPaths — ids joined with the effective scope
// ---------------------------------------------------------------------------

suite('workspaceIdsForPaths', () => {
    const available = [
        { id: 'hash-old', workspacePath: CHANGE_GEM },
        { id: 'hash-new', workspacePath: CHAN_GEM },
        { id: 'hash-other', workspacePath: OTHER },
    ];

    test('returns the ids of every workspace in scope', () => {
        assert.deepStrictEqual(
            workspaceIdsForPaths(available, [CHAN_GEM, CHANGE_GEM]),
            ['hash-old', 'hash-new']
        );
    });

    test('matches case-insensitively', () => {
        assert.deepStrictEqual(workspaceIdsForPaths(available, [CHAN_GEM.toUpperCase()]), ['hash-new']);
    });

    test('ids are de-duplicated across sources reporting the same folder', () => {
        const dupes = [
            { id: 'same', workspacePath: CHAN_GEM },
            { id: 'same', workspacePath: CHAN_GEM },
        ];
        assert.deepStrictEqual(workspaceIdsForPaths(dupes, [CHAN_GEM]), ['same']);
    });
});

// ---------------------------------------------------------------------------
// findLinkCandidates — the decision table from the rename workflows
// ---------------------------------------------------------------------------

suite('findLinkCandidates', () => {
    const gone = () => false;
    const present = () => true;

    test('same repository + old folder gone → automatic link', () => {
        // Old folder fingerprinted before the rename, new folder fingerprinted now.
        const candidates = findLinkCandidates({
            identities: [identity(CHANGE_GEM, 'r1:same'), identity(CHAN_GEM, 'r1:same')],
            currentPaths: [CHAN_GEM],
            aliases: [],
            exists: gone,
        });
        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].kind, 'auto');
        assert.strictEqual(candidates[0].reason, 'same-repo');
        assert.strictEqual(candidates[0].oldPath, CHANGE_GEM);
        assert.strictEqual(candidates[0].newPath, CHAN_GEM);
        assert.strictEqual(candidates[0].oldPathMissing, true);
    });

    test('same repository but both folders still exist → asks (possible clone/fork)', () => {
        const candidates = findLinkCandidates({
            identities: [identity(CHANGE_GEM, 'r1:same'), identity(CHAN_GEM, 'r1:same')],
            currentPaths: [CHAN_GEM],
            aliases: [],
            exists: present,
        });
        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].kind, 'ask');
        assert.strictEqual(candidates[0].oldPathMissing, false);
    });

    // Regression: renaming a folder in Explorer (or a move that fails half-way)
    // leaves the OLD name behind as an empty directory. Reading that leftover as
    // "the old folder is still in use" downgraded the same-repository match to a
    // question and skipped the name fallback, so a renamed repository kept its
    // chats invisible (`ChangeGem` → `ChanGem`, session 5e90e553).
    test('an empty leftover old folder counts as gone → automatic link', () => {
        const candidates = findLinkCandidates({
            identities: [identity(CHANGE_GEM, 'r1:same'), identity(CHAN_GEM, 'r1:same')],
            currentPaths: [CHAN_GEM],
            aliases: [],
            exists: present,
            isEmptyFolder: (p) => p === CHANGE_GEM,
        });
        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].oldPath, CHANGE_GEM);
        assert.strictEqual(candidates[0].newPath, CHAN_GEM);
        assert.strictEqual(candidates[0].kind, 'auto');
        assert.strictEqual(candidates[0].oldPathMissing, true);
    });

    test('an empty leftover folder also revives the name-similarity fallback', () => {
        // No fingerprint at all (never fingerprinted while it was a checkout), but
        // the empty leftover proves the folder is not in use any more.
        const candidates = findLinkCandidates({
            identities: [identity(CHANGE_GEM)],
            currentPaths: [CHAN_GEM],
            aliases: [],
            exists: present,
            isEmptyFolder: () => true,
        });
        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].reason, 'name-similarity');
        assert.strictEqual(candidates[0].kind, 'ask');
    });

    test('a non-empty old folder that still exists keeps asking', () => {
        const candidates = findLinkCandidates({
            identities: [identity(CHANGE_GEM, 'r1:same'), identity(CHAN_GEM, 'r1:same')],
            currentPaths: [CHAN_GEM],
            aliases: [],
            exists: present,
            isEmptyFolder: () => false,
        });
        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].kind, 'ask');
        assert.strictEqual(candidates[0].oldPathMissing, false);
    });

    test('the current folder fingerprinted twice still links automatically', () => {
        // The open folder is fingerprinted lower-cased and again with its original
        // spelling; counting the same folder twice must not look like "two clones".
        const candidates = findLinkCandidates({
            identities: [
                identity(CHANGE_GEM, 'r1:same'),
                identity(CHAN_GEM, 'r1:same'),
                identity(CHAN_GEM.toUpperCase(), 'r1:same'),
            ],
            currentPaths: [CHAN_GEM],
            aliases: [],
            exists: gone,
        });
        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].kind, 'auto');
    });

    test('a renamed repository (remote changed) still matches through the root commit', () => {
        // `repoKey` = sha1(remote + root commit), so renaming the repository on
        // GitHub changes the key of every folder fingerprinted after the rename.
        const candidates = findLinkCandidates({
            identities: [
                identity(CHANGE_GEM, 'r1:old-remote', 'root-commit'),
                identity(CHAN_GEM, 'r1:new-remote', 'root-commit'),
            ],
            currentPaths: [CHAN_GEM],
            aliases: [],
            exists: gone,
        });
        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].kind, 'auto');
        assert.strictEqual(candidates[0].reason, 'same-repo');
        assert.strictEqual(candidates[0].newPath, CHAN_GEM);
    });

    test('an unknown remote key plus a live old folder only asks', () => {
        const candidates = findLinkCandidates({
            identities: [
                identity(CHANGE_GEM, 'r1:old-remote', 'root-commit'),
                identity(CHAN_GEM, 'r1:new-remote', 'root-commit'),
            ],
            currentPaths: [CHAN_GEM],
            aliases: [],
            exists: present,
        });
        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].kind, 'ask');
    });

    test('no repository fingerprint + old folder gone + similar name → asks', () => {
        const candidates = findLinkCandidates({
            identities: [identity(CHANGE_GEM)],
            currentPaths: [CHAN_GEM],
            aliases: [],
            exists: gone,
        });
        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].kind, 'ask');
        assert.strictEqual(candidates[0].reason, 'name-similarity');
    });

    test('no fingerprint + old folder gone + dissimilar name → no suggestion', () => {
        const candidates = findLinkCandidates({
            identities: [identity(OTHER)],
            currentPaths: [CHAN_GEM],
            aliases: [],
            exists: gone,
        });
        assert.deepStrictEqual(candidates, []);
    });

    test('an accepted link is not proposed again', () => {
        const candidates = findLinkCandidates({
            identities: [identity(CHANGE_GEM, 'r1:same'), identity(CHAN_GEM, 'r1:same')],
            currentPaths: [CHAN_GEM],
            aliases: [alias(CHANGE_GEM, CHAN_GEM, 'auto')],
            exists: gone,
        });
        assert.deepStrictEqual(candidates, []);
    });

    test('a rejected link is never proposed again', () => {
        const candidates = findLinkCandidates({
            identities: [identity(CHANGE_GEM, 'r1:same'), identity(CHAN_GEM, 'r1:same')],
            currentPaths: [CHAN_GEM],
            aliases: [alias(CHANGE_GEM, CHAN_GEM, 'rejected')],
            exists: gone,
        });
        assert.deepStrictEqual(candidates, []);
    });

    test('the current folder itself is never proposed as a previous location', () => {
        const candidates = findLinkCandidates({
            identities: [identity(CHAN_GEM, 'r1:same')],
            currentPaths: [CHAN_GEM],
            aliases: [],
            exists: present,
        });
        assert.deepStrictEqual(candidates, []);
    });

    test('an ambiguous repository key falls back to the name question, never auto', () => {
        // Two live checkouts share the root commit (monorepo / two clones). An
        // automatic link here would merge two live folders, so at most a question
        // may be produced.
        const candidates = findLinkCandidates({
            identities: [
                identity(folder('ChangeGem'), 'r1:same'),
                identity(folder('ChanGem'), 'r1:same'),
                identity(folder('ChanGemCopy'), 'r1:same'),
            ],
            currentPaths: [folder('ChanGem'), folder('ChanGemCopy')],
            aliases: [],
            exists: (p) => p !== folder('ChangeGem'),
        });
        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].kind, 'ask');
        assert.strictEqual(candidates[0].reason, 'name-similarity');
    });
});
