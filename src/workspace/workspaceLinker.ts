// src/workspace/workspaceLinker.ts
//
// Orchestration for rename tracking: fingerprint the folders Chat Wizard can see,
// decide which previous folders belong to the current one, and persist the
// decision. All matching rules live in the pure `workspaceLinks` module; this
// file only touches the database, the file system and the UI.

import * as fs from 'fs';
import * as vscode from 'vscode';
import type { ICacheManager } from '../cache/cacheManager';
import { normalizePathKey, readRepoIdentity } from './repoIdentity';
import {
    LinkCandidate,
    WorkspaceAlias,
    WorkspaceIdentityRecord,
    findLinkCandidates,
} from './workspaceLinks';

/** `chatwizard.followRenames` — how aggressively previous folders are adopted. */
export type FollowRenamesMode = 'auto' | 'ask' | 'off';

/** Reads the setting, defaulting to `auto` (the safe subset is automatic). */
export function readFollowRenamesMode(): FollowRenamesMode {
    try {
        const value = vscode.workspace.getConfiguration('chatwizard').get<string>('followRenames');
        return value === 'ask' || value === 'off' ? value : 'auto';
    } catch {
        return 'auto';
    }
}

/** Days after which a folder is fingerprinted again (`.git` may have changed). */
const IDENTITY_REFRESH_DAYS = 7;

/** True when `folderPath` is an existing directory. */
function isDirectory(folderPath: string): boolean {
    try { return fs.statSync(folderPath).isDirectory(); } catch { return false; }
}

/**
 * True when `folderPath` is a directory with no entries at all.
 *
 * Renaming a folder in Explorer — or a move that fails half-way — leaves the old
 * name behind as an *empty* directory. That leftover cannot hold the repository,
 * so it must not be read as "the old location is still in use": doing so kept a
 * renamed repository's chats invisible (the same-repository match was downgraded
 * to a question nobody answered, and the name-similarity fallback never ran).
 */
function isEmptyDirectory(folderPath: string): boolean {
    try { return fs.readdirSync(folderPath).length === 0; } catch { return false; }
}

/**
 * Refreshes fingerprints, proposes/accepts links, and answers scope questions.
 *
 * Everything is best-effort: a missing git binary, a folder on a disconnected
 * drive or a locked cache must never break activation.
 */
export class WorkspaceLinker {
    private readonly _cache: ICacheManager;
    private readonly _channel: vscode.OutputChannel;

    constructor(cache: ICacheManager, channel: vscode.OutputChannel) {
        this._cache = cache;
        this._channel = channel;
    }

    /**
     * Records the repository fingerprint of every folder that still exists.
     *
     * Folders that are gone keep their previous row — that row is the only way to
     * recognise the folder that replaced them.
     */
    refreshIdentities(folderPaths: readonly string[]): void {
        const known = new Map<string, WorkspaceIdentityRecord>();
        for (const record of this._cache.getWorkspaceIdentities()) {
            known.set(normalizePathKey(record.path), record);
        }
        const now = Date.now();
        /** Folder keys already handled in this pass (the same folder may be reported twice, in two spellings). */
        const processed = new Set<string>();
        for (const folderPath of folderPaths) {
            if (!folderPath) { continue; }
            if (!isDirectory(folderPath)) { continue; }
            // The open folder arrives lower-cased and the discovery path keeps its
            // original spelling; storing both would fingerprint one folder twice,
            // and duplicate rows make a later match look ambiguous.
            const pathKey = normalizePathKey(folderPath);
            if (processed.has(pathKey)) { continue; }
            processed.add(pathKey);

            const existing = known.get(pathKey);
            if (existing) {
                const age = now - Date.parse(existing.lastSeen);
                // Re-fingerprint weekly, or when the folder had no repository before.
                if (existing.repoKey && Number.isFinite(age) && age < IDENTITY_REFRESH_DAYS * 86_400_000) {
                    continue;
                }
            }

            const identity = readRepoIdentity(folderPath);
            if (!identity) { continue; }
            try {
                this._cache.upsertWorkspaceIdentity({
                    path: folderPath,
                    repoKey: identity.repoKey,
                    remote: identity.remote,
                    rootCommit: identity.rootCommit,
                    lastSeen: new Date().toISOString(),
                });
            } catch (err) {
                this._channel.appendLine(`[identity] failed to store ${folderPath}: ${err}`);
            }
        }
    }

    /**
     * Candidate links between previously seen folders and the current ones.
     *
     * @param currentPaths  Folders that are open now (the "current location").
     * @param observedPaths Folders that a chat source still reports as a
     *   workspace even though Chat Wizard has no repository fingerprint for them
     *   — e.g. the Copilot `workspaceStorage` hash directory of a repository that
     *   was renamed before the extension was ever activated in it, or a folder
     *   Chat Wizard has not seen since the rename. Their chats are on disk and
     *   their path is known, so they can be proposed through the name-similarity
     *   rule (never automatically: without a fingerprint they are a guess).
     */
    candidates(currentPaths: readonly string[], observedPaths: readonly string[] = []): LinkCandidate[] {
        let identities: WorkspaceIdentityRecord[] = [];
        try {
            identities = this._cache.getWorkspaceIdentities();
        } catch {
            return [];
        }

        // Merge the observed folders in, one record per folder (the fingerprinted
        // row wins — it carries the repo key). Without this, a rename is invisible
        // whenever the old folder was never fingerprinted: nothing in the cache
        // mentions it, so no candidate is ever produced.
        const known = new Set(identities.map(record => normalizePathKey(record.path)));
        const now = new Date().toISOString();
        for (const observedPath of observedPaths) {
            if (!observedPath) { continue; }
            const key = normalizePathKey(observedPath);
            if (!key || known.has(key)) { continue; }
            known.add(key);
            identities.push({ path: observedPath, lastSeen: now });
        }

        if (identities.length === 0) { return []; }
        return findLinkCandidates({
            identities,
            currentPaths,
            aliases: this._cache.getWorkspaceAliases(),
            exists: isDirectory,
            // An empty leftover directory (the footprint of a rename) is gone, not
            // a second checkout — see `findLinkCandidates`.
            isEmptyFolder: isEmptyDirectory,
        });
    }

    /** Active (non-rejected) links, used to widen the scope. */
    activeAliases(): WorkspaceAlias[] {
        try {
            return this._cache.getWorkspaceAliases().filter(a => a.status !== 'rejected');
        } catch {
            return [];
        }
    }

    /** Manual link (the `Link Previous Location…` command). */
    link(oldPath: string, newPath: string): void {
        this._cache.upsertWorkspaceAlias({
            oldPath,
            newPath,
            status: 'user',
            createdAt: new Date().toISOString(),
        });
        this._channel.appendLine(`[identity] user linked ${oldPath} → ${newPath}`);
    }

    /** Removes a link (`Unlink Previous Location`). */
    unlink(oldPath: string): void {
        this._cache.deleteWorkspaceAlias(oldPath);
        this._channel.appendLine(`[identity] unlinked ${oldPath}`);
    }

    private _write(candidate: LinkCandidate, status: WorkspaceAlias['status']): void {
        try {
            this._cache.upsertWorkspaceAlias({
                oldPath: candidate.oldPath,
                newPath: candidate.newPath,
                status,
                createdAt: new Date().toISOString(),
            });
        } catch (err) {
            this._channel.appendLine(`[identity] failed to store link ${candidate.oldPath}: ${err}`);
        }
    }

    /**
     * Applies the candidates according to `mode`.
     *
     * - `auto` → same-repository links are applied **synchronously** (activation
     *   can use them immediately); anything ambiguous is offered as a question.
     * - `ask`  → every candidate is offered once.
     * - `off`  → nothing is linked and nothing is asked.
     *
     * Questions are never awaited: `showInformationMessage` stays pending until the
     * user dismisses it, which must not block activation. `onLinked` is invoked once
     * per accepted question so the caller can widen the scope and re-parse.
     *
     * @returns the number of links applied synchronously.
     */
    applyCandidates(
        candidates: readonly LinkCandidate[],
        mode: FollowRenamesMode,
        onLinked?: () => void,
    ): number {
        if (mode === 'off' || candidates.length === 0) { return 0; }

        const automatic = mode === 'auto' ? candidates.filter(c => c.kind === 'auto') : [];
        for (const candidate of automatic) {
            this._write(candidate, 'auto');
        }
        if (automatic.length > 0) {
            this._channel.appendLine(
                `[identity] linked ${automatic.length} previous location(s) automatically: ` +
                automatic.map(c => `${c.oldPath} → ${c.newPath} [${c.reason}]`).join(', ')
            );
            this._announce(automatic.length);
        }

        const questions = candidates.filter(c => !automatic.includes(c));
        if (questions.length > 0) {
            // Logged *before* asking: a toast the user scrolls past must still leave
            // a trace, otherwise "the old chats are missing" looks like a bug with
            // no explanation anywhere.
            this._channel.appendLine(
                `[identity] ${questions.length} possible previous location(s) need confirmation: ` +
                questions.map(c => `${c.oldPath} → ${c.newPath} [${c.reason}]`).join(', ')
            );
            void this._ask(questions, mode, onLinked);
        }
        return automatic.length;
    }

    /** One question per candidate; answers are persisted so we never ask twice. */
    private async _ask(
        questions: readonly LinkCandidate[],
        mode: FollowRenamesMode,
        onLinked?: () => void,
    ): Promise<void> {
        let linked = 0;
        for (const candidate of questions) {
            let choice: string | undefined;
            try {
                choice = await vscode.window.showInformationMessage(
                    `Chat Wizard: ${this._describe(candidate)} Link it so its chats appear here?`,
                    'Link',
                    'Not now',
                    "Don't ask again",
                );
            } catch {
                return;
            }
            if (choice === 'Link') {
                this._write(candidate, 'user');
                linked++;
                try { onLinked?.(); } catch (err) { this._channel.appendLine(`[identity] onLinked failed: ${err}`); }
            } else if (choice === "Don't ask again") {
                this._write(candidate, 'rejected');
            }
        }
        if (linked > 0) {
            this._channel.appendLine(`[identity] user linked ${linked} previous location(s) (${mode} mode).`);
            this._announce(linked);
        }
    }

    private _announce(count: number): void {
        void vscode.window.showInformationMessage(
            `Chat Wizard: linked ${count} previous location${count === 1 ? '' : 's'} ` +
            'of this repository, so older chats are visible again.',
            'Details',
        ).then(action => {
            if (action === 'Details') { this._channel.show(true); }
        });
    }

    private _describe(candidate: LinkCandidate): string {
        const why = candidate.reason === 'same-repo'
            ? 'same repository'
            : 'same parent folder and a very similar name';
        return `"${candidate.oldPath}" looks like a previous location of "${candidate.newPath}" (${why}).`;
    }
}
