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
        for (const folderPath of folderPaths) {
            if (!folderPath) { continue; }
            let exists = false;
            try { exists = fs.statSync(folderPath).isDirectory(); } catch { exists = false; }
            if (!exists) { continue; }

            const existing = known.get(normalizePathKey(folderPath));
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

    /** Candidate links between previously seen folders and the current ones. */
    candidates(currentPaths: readonly string[]): LinkCandidate[] {
        let identities: WorkspaceIdentityRecord[] = [];
        try {
            identities = this._cache.getWorkspaceIdentities();
        } catch {
            return [];
        }
        if (identities.length === 0) { return []; }
        return findLinkCandidates({
            identities,
            currentPaths,
            aliases: this._cache.getWorkspaceAliases(),
            exists: (folderPath) => {
                try { return fs.statSync(folderPath).isDirectory(); } catch { return false; }
            },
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
