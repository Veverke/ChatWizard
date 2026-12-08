// src/ui/fileHistoryStatusBar.ts
// Status bar item showing how many ChatWizard sessions touched the active file.
// Clicking the item runs the 'chatwizard.showFileHistory' command.
//
// Feature 10: File-Centric History

import * as vscode from 'vscode';
import { SessionIndex } from '../index/sessionIndex';
import { normalisePath } from '../utils/pathNormaliser';

const ICON = '$(references)';

export class FileHistoryStatusBarItem implements vscode.Disposable {
    private readonly item: vscode.StatusBarItem;
    private readonly disposables: vscode.Disposable[] = [];
    private _count        = 0;
    private _lastNormPath = '';

    constructor(
        private readonly sessionIndex: SessionIndex,
        private readonly onFileHistory?: (count: number, normPath: string) => void,
    ) {
        this.item = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Right,
            90, // priority (after language mode)
        );
        this.item.command = 'chatwizard.showFileHistory';
        this.item.tooltip = 'ChatWizard: Show sessions for this file';
        this.disposables.push(this.item);

        this.disposables.push(
            vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
        );

        // Also refresh when sessions or Chronicle/sidecar data arrives after activation
        this.disposables.push(
            sessionIndex.addChangeListener(() => this.refresh()),
        );

        this.refresh();
    }

    refresh(): void {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.isUntitled) {
            this._count = 0;
            this._lastNormPath = '';
            this.item.hide();
            return;
        }

        const normPath  = normalisePath(editor.document.uri.fsPath);
        const isNewFile = normPath !== this._lastNormPath;
        // O(1) file-history lookup (HP-1) — every tab switch used to re-walk the
        // whole index through the fuzzy path matcher (HP-3).
        const count     = this.sessionIndex.getSummariesForFile(normPath).length;

        // Same file, same count → nothing to redraw.
        if (!isNewFile && count === this._count) { return; }

        this._lastNormPath = normPath;
        this._count = count;

        if (this._count === 0) {
            this.item.hide();
            return;
        }

        this.item.text = `${ICON} ${this._count} session${this._count === 1 ? '' : 's'}`;
        this.item.show();

        if (isNewFile) {
            this.onFileHistory?.(this._count, normPath);
        }
    }

    dispose(): void {
        for (const d of this.disposables) { d.dispose(); }
    }
}
