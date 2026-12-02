// src/workspace/workspaceLinks.ts
//
// Pure "renamed workspace" logic: alias-resolution, scope expansion and
// candidate detection. No fs / vscode imports — `exists` is injected — so the
// rules can be unit-tested without an extension host.

import { normalizePathKey } from './repoIdentity';

/** How an alias came into existence. `rejected` records a user "no" so we never ask twice. */
export type AliasStatus = 'auto' | 'user' | 'rejected';

/** `oldPath` (previous folder) is treated as `newPath` (current folder). */
export interface WorkspaceAlias {
    /** Absolute folder that no longer is the current location (normalised on write). */
    oldPath: string;
    /** Absolute folder that is the current location. */
    newPath: string;
    status: AliasStatus;
    /** ISO timestamp of the decision. */
    createdAt: string;
}

/** Persisted fingerprint of a workspace folder. */
export interface WorkspaceIdentityRecord {
    path: string;
    /** `r1:<sha1>` — absent when the folder is not a git repository. */
    repoKey?: string;
    remote?: string;
    rootCommit?: string;
    /** ISO timestamp of the last successful scan. */
    lastSeen: string;
}

/** Why two folders were considered the same workspace. */
export type LinkReason = 'same-repo' | 'name-similarity';

/** A proposed (or already decided) link. */
export interface LinkCandidate {
    oldPath: string;
    newPath: string;
    reason: LinkReason;
    /** `auto` may be applied silently, `ask` must be confirmed by the user. */
    kind: 'auto' | 'ask';
    /** True when the old folder is gone (or empty) — the signal that a rename happened. */
    oldPathMissing: boolean;
    repoKey?: string;
}

/** Guard against pathological alias chains. */
export const MAX_ALIAS_DEPTH = 8;

/**
 * `oldPath → newPath` map (normalised keys), ignoring rejected links.
 */
export function activeAliasMap(aliases: readonly WorkspaceAlias[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const alias of aliases) {
        if (alias.status === 'rejected') { continue; }
        const oldKey = normalizePathKey(alias.oldPath);
        const newKey = normalizePathKey(alias.newPath);
        if (!oldKey || !newKey || oldKey === newKey) { continue; }
        map.set(oldKey, newKey);
    }
    return map;
}

/**
 * Follows a chain of aliases (`A → B → C`) to the current folder.
 *
 * Cycles (only possible through hand-edited state) stop after
 * {@link MAX_ALIAS_DEPTH} hops and return the last known path instead of looping.
 */
export function resolveCanonicalPath(
    workspacePath: string,
    aliasMap: ReadonlyMap<string, string>
): string {
    let current = normalizePathKey(workspacePath);
    const seen = new Set<string>([current]);
    for (let hop = 0; hop < MAX_ALIAS_DEPTH; hop++) {
        const next = aliasMap.get(current);
        if (!next || seen.has(next)) { return current; }
        seen.add(next);
        current = next;
    }
    return current;
}

/**
 * Widens a list of in-scope folder paths with every aliased predecessor.
 *
 * This is the hook that makes renamed folders work: the scope filters keep
 * comparing *paths*, so adding `C:\...\ChangeGem` to the open-folder list makes
 * every path-scoped source (Copilot agent chats, Cline, Roo, Claude, Aider …)
 * match sessions recorded before the rename.
 *
 * Case is preserved for the returned strings (callers show them and compare them
 * against log paths); the matching itself is case-insensitive.
 */
export function expandPathsWithAliases(
    paths: readonly string[],
    aliases: readonly WorkspaceAlias[]
): string[] {
    const aliasMap = activeAliasMap(aliases);
    const result: string[] = [];
    const seen = new Set<string>();
    const add = (value: string) => {
        const key = normalizePathKey(value);
        if (seen.has(key)) { return; }
        seen.add(key);
        result.push(value);
    };

    for (const p of paths) { add(p); }
    if (aliasMap.size === 0) { return result; }

    const wanted = new Set(paths.map(normalizePathKey));
    for (const alias of aliases) {
        if (alias.status === 'rejected') { continue; }
        if (wanted.has(resolveCanonicalPath(alias.oldPath, aliasMap))) {
            add(alias.oldPath);
        }
    }
    return result;
}

/** Workspace ids (storage hashes / project dir names) whose folder is in `paths`. */
export function workspaceIdsForPaths(
    workspaces: readonly { id: string; workspacePath: string }[],
    paths: readonly string[]
): string[] {
    const wanted = new Set(paths.map(normalizePathKey));
    const ids: string[] = [];
    for (const ws of workspaces) {
        if (!ws.workspacePath) { continue; }
        if (!wanted.has(normalizePathKey(ws.workspacePath))) { continue; }
        if (!ids.includes(ws.id)) { ids.push(ws.id); }
    }
    return ids;
}

/** Levenshtein distance — small inputs only (folder names). */
export function nameDistance(a: string, b: string): number {
    const s = a.toLowerCase();
    const t = b.toLowerCase();
    if (s === t) { return 0; }
    if (!s.length) { return t.length; }
    if (!t.length) { return s.length; }
    let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
    for (let i = 1; i <= s.length; i++) {
        const row = [i];
        for (let j = 1; j <= t.length; j++) {
            row[j] = Math.min(
                prev[j] + 1,
                row[j - 1] + 1,
                prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1)
            );
        }
        prev = row;
    }
    return prev[t.length];
}

export interface FindLinkCandidatesArgs {
    /** Fingerprints of folders Chat Wizard has seen before (including gone ones). */
    identities: readonly WorkspaceIdentityRecord[];
    /** Folders that currently exist on disk (open folder, plus discovered workspaces). */
    currentPaths: readonly string[];
    /** Links the user already accepted/refused. */
    aliases: readonly WorkspaceAlias[];
    /** Injected so the rules stay pure; must return false for a vanished folder. */
    exists: (folderPath: string) => boolean;
    /**
     * Injected emptiness probe (optional), consulted only for folders that still
     * exist.
     *
     * A folder rename done in Explorer — or a move that failed half-way — leaves
     * the *old* folder name behind as an empty directory. That leftover holds no
     * checkout (no `.git`, no files at all), so it cannot be a deliberate second
     * clone or fork: the repository was moved, not copied. Treating it as "the
     * old folder is still there" is what kept a renamed repository from being
     * linked — the same-repository match was downgraded to a question and the
     * name-similarity fallback was skipped altogether, so the chats recorded
     * under the old name stayed invisible in the new one.
     *
     * When omitted, only `exists` decides (no emptiness detection).
     */
    isEmptyFolder?: (folderPath: string) => boolean;
    /** Levenshtein distance accepted by the name-similarity fallback (default 3). */
    similarityThreshold?: number;
}

/**
 * Matches previous folders against the current one.
 *
 * Three signals, in order of trust:
 *  1. **same-repo** (`repoKey`) — both folders carry the same fingerprint
 *     (`sha1(remote + root commit)`). Automatic only when the old folder is gone
 *     (a still-existing, *non-empty* second folder may be a deliberate
 *     clone/fork, so that asks first).
 *  2. **same-repo** (root commit) — the fingerprint also mixes in the remote URL,
 *     so renaming the repository on GitHub (`ChangeGem` → `ChanGem`) changes the
 *     key of every checkout that gets re-fingerprinted after the rename. The
 *     root commit survives both a folder rename and a remote rename, so it is
 *     consulted when the keys disagree. Same automatic/ask rule as 1.
 *  3. **name-similarity** — no git, but the old folder is gone, sits in the same
 *     parent directory and its name is a near-miss (`ChangeGem` → `ChanGem`).
 *     Never automatic: it only ever produces an `ask` candidate.
 *
 * "Gone" means the folder no longer exists **or** it exists but is empty
 * (`isEmptyFolder`): an empty leftover is the footprint of a rename, not a
 * checkout kept alongside the new one.
 */
export function findLinkCandidates(args: FindLinkCandidatesArgs): LinkCandidate[] {
    const { identities, currentPaths, aliases, exists, isEmptyFolder } = args;
    const threshold = args.similarityThreshold ?? 3;

    /** Pairs already decided — including "no" for the whole old folder. */
    const decided = new Set<string>();
    for (const alias of aliases) {
        const oldKey = normalizePathKey(alias.oldPath);
        if (alias.status === 'rejected') {
            decided.add(`${oldKey}>*`);
        } else {
            decided.add(`${oldKey}>${normalizePathKey(alias.newPath)}`);
        }
    }

    const visiblePaths = currentPaths.filter(Boolean);
    const currentKeys = visiblePaths.map(normalizePathKey);
    const currentSet = new Set(currentKeys);

    /** Folders we can see now, grouped by a fingerprint one of their identities carries. */
    const indexBy = (
        pick: (identity: WorkspaceIdentityRecord) => string | undefined
    ): Map<string, string[]> => {
        const index = new Map<string, string[]>();
        const counted = new Set<string>();
        for (const identity of identities) {
            const pathKey = normalizePathKey(identity.path);
            if (!currentSet.has(pathKey)) { continue; }
            const value = pick(identity);
            if (!value) { continue; }
            // The same folder is fingerprinted more than once when it is reported
            // with different casing/separators (the open folder is lower-cased,
            // the discovery path keeps its original spelling). Counting it twice
            // would make every hit look ambiguous and downgrade an automatic link
            // to a question.
            const seenKey = `${value}>${pathKey}`;
            if (counted.has(seenKey)) { continue; }
            counted.add(seenKey);
            const list = index.get(value) ?? [];
            list.push(identity.path);
            index.set(value, list);
        }
        return index;
    };

    /** `sha1(remote + root commit)` of the folders we can still see. */
    const byRepoKey = indexBy(identity => identity.repoKey);
    /**
     * Root commits of the folders we can still see — the remote-independent half
     * of `repoKey`, so a renamed GitHub repository does not break the match.
     */
    const byRootCommit = indexBy(identity => identity.rootCommit);

    /**
     * The folder behind a fingerprint hit: the single match, or — when several
     * checkouts share it (monorepo / two clones) — only an exact folder-name
     * match, which keeps an ambiguous fingerprint from merging live folders.
     */
    const pickTarget = (matches: readonly string[], oldBase: string): string | undefined => {
        if (matches.length === 0) { return undefined; }
        if (matches.length === 1) { return matches[0]; }
        return matches.find(m => normalizePathKey(m).split(/[\\/]/).pop() === oldBase);
    };

    const candidates: LinkCandidate[] = [];
    const seenOld = new Set<string>();

    for (const identity of identities) {
        const oldKey = normalizePathKey(identity.path);
        if (!oldKey || currentSet.has(oldKey) || seenOld.has(oldKey)) { continue; }
        if (decided.has(`${oldKey}>*`)) { continue; }

        // An empty leftover directory is a rename footprint, not a live checkout.
        const oldPathMissing = !exists(identity.path)
            || (isEmptyFolder?.(identity.path) ?? false);
        const oldBase = oldKey.split(/[\\/]/).pop() ?? oldKey;
        let target: string | undefined;
        let reason: LinkReason = 'same-repo';

        if (identity.repoKey) {
            target = pickTarget(byRepoKey.get(identity.repoKey) ?? [], oldBase);
        }
        if (!target && identity.rootCommit) {
            // Same history, different (or newly added) remote: the repository was
            // renamed, not copied.
            target = pickTarget(byRootCommit.get(identity.rootCommit) ?? [], oldBase);
        }

        if (!target && oldPathMissing) {
            // No fingerprint (or an ambiguous one) — fall back to the rename shape:
            // same parent directory + a near-identical folder name.
            const oldParent = oldKey.replace(/[\\/][^\\/]+$/, '');
            const nearIndex = currentKeys.findIndex(candidate => {
                const parent = candidate.replace(/[\\/][^\\/]+$/, '');
                if (parent !== oldParent) { return false; }
                const base = candidate.slice(parent.length).replace(/^[\\/]/, '');
                return nameDistance(oldBase, base) <= threshold;
            });
            if (nearIndex >= 0) {
                // Indexed against `visiblePaths`, not `currentPaths`: the two lists
                // are only aligned when no entry was empty.
                target = visiblePaths[nearIndex];
                reason = 'name-similarity';
            }
        }

        if (!target) { continue; }
        if (decided.has(`${oldKey}>${normalizePathKey(target)}`)) { continue; }

        // An `auto` link must be provably the same repository AND the old folder
        // must be gone. Anything else is a question for the user.
        const kind: LinkCandidate['kind'] = reason === 'same-repo' && oldPathMissing ? 'auto' : 'ask';

        seenOld.add(oldKey);
        candidates.push({
            oldPath: identity.path,
            newPath: target,
            reason,
            kind,
            oldPathMissing,
            repoKey: identity.repoKey,
        });
    }

    // Stable output: strongest signals first.
    return candidates.sort((a, b) => {
        if (a.kind !== b.kind) { return a.kind === 'auto' ? -1 : 1; }
        return a.oldPath.localeCompare(b.oldPath);
    });
}
