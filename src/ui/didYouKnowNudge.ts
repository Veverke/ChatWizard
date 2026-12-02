// src/ui/didYouKnowNudge.ts
// Feature — "Did You Know" nudge that cycles through parsed user-guide
// section headings at 15-minute intervals via the squirrel mascot.
// At most one tip toast is on screen at a time: a tick that finds the previous
// tip still open is skipped instead of stacking another notification.
// The cadence is anchored on the last tip that was actually shown (persisted in
// globalState), so a reloaded window resumes the countdown instead of
// restarting it — a reload-heavy session used to starve the nudge entirely.

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { BrandingStatusBarItem } from './brandingStatusBar';

const DEFAULT_INTERVAL_SEC = 15 * 60; // 15 minutes
/** Delay before the first tip after activation when the cadence is already due. */
const FIRST_TIP_DELAY_MS = 10_000;
/** globalState key: epoch ms of the tip that was actually shown last. */
export const LAST_SHOWN_KEY = 'chatwizard.didYouKnow.lastShownAt';

/**
 * The slice of `vscode.Memento` the nudge needs — `context.globalState`.
 * Narrowed so tests can pass a plain in-memory object.
 */
export interface DidYouKnowState {
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): Thenable<void>;
}

interface SectionHeading {
    text: string;
    /** 0-based line number in the source markdown file. */
    lineNumber: number;
    /** Anchor fragment for navigating in markdown preview, e.g. "19-did-you-know-tips". */
    anchor: string;
}

function toAnchor(heading: string): string {
    // GitHub-style anchor: lowercase, remove non-alnum/non-space/non-hyphen,
    // replace spaces with hyphens, collapse consecutive hyphens.
    return heading
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-');
}

/**
 * Parse section headings ("## ..." and "### ...") from the user-guide markdown
 * file. Returns a deduplicated list of {text, lineNumber} pairs,
 * excluding the top-level H1 and any empty or TOC-only headings.
 * For H3 headings, the parent H2 section name is prepended so the
 * nudge message includes context (e.g. "MCP Server & AI Integrations Quick Start").
 */
function parseUserGuideSections(filePath: string): SectionHeading[] {
    try {
        const content = fs.readFileSync(filePath, 'utf-8');
        const lines = content.split('\n');
        const seen = new Set<string>();
        const headings: SectionHeading[] = [];
        let currentH2 = '';

        for (let i = 0; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            if (/^##\s+(?!\n)(.+)/.test(trimmed)) {
                const text = trimmed.replace(/^##\s+/, '').trim();
                if (text && !text.startsWith('Table of Contents') && text.length > 2) {
                    currentH2 = text;
                    const displayText = text.replace(/^\d+\.\s+/, '');
                    if (!seen.has(displayText)) {
                        seen.add(displayText);
                        headings.push({ text: displayText, lineNumber: i, anchor: toAnchor(text) });
                    }
                }
            } else if (/^###\s+(?!\n)(.+)/.test(trimmed)) {
                const text = trimmed.replace(/^###\s+/, '').trim();
                if (text && text.length > 2 && !seen.has(text)) {
                    seen.add(text);
                    // Prepend parent H2 for context — strip numbering prefix from both
                    const parentLabel = currentH2.replace(/^\d+\.\s+/, '');
                    const displayText = parentLabel ? `${parentLabel} ${text}` : text;
                    headings.push({ text: displayText, lineNumber: i, anchor: toAnchor(text) });
                }
            }
        }

        return headings;
    } catch {
        return [];
    }
}

/**
 * Fisher-Yates shuffle — returns a new shuffled array.
 */
function shuffle<T>(arr: T[]): T[] {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

/**
 * Milliseconds to wait before the next tip.
 *
 * The cadence is anchored on the last tip that was actually shown, and that
 * timestamp is persisted in `globalState` — reloading the window does not
 * restart the wait from zero. Without this, a session that reloads every few
 * minutes (extension development, an update, a crash loop) never reached a tick
 * and the nudge looked dead.
 *
 * @param now          Current epoch ms.
 * @param intervalMs   Configured interval.
 * @param lastShownAt  Epoch ms of the last tip actually shown, if any.
 */
export function msUntilNextTip(now: number, intervalMs: number, lastShownAt: number | undefined): number {
    if (typeof lastShownAt !== 'number' || !Number.isFinite(lastShownAt)) {
        return FIRST_TIP_DELAY_MS; // nothing shown on this machine yet — a first tip shortly after start
    }
    const elapsed = now - lastShownAt;
    if (elapsed >= intervalMs || elapsed < 0) {
        return FIRST_TIP_DELAY_MS; // due (or the clock moved) — show shortly after start
    }
    return intervalMs - elapsed;
}

export class DidYouKnowNudge implements vscode.Disposable {
    private _items: SectionHeading[] = [];
    private _queue: SectionHeading[] = [];
    private _firstTimer: ReturnType<typeof setTimeout> | undefined;
    private _intervalTimer: ReturnType<typeof setInterval> | undefined;
    private readonly _extensionPath: string;
    private _intervalMs = 0;
    /**
     * True while a tip toast is still on screen. Used to enforce the
     * "never pile up nudges" rule: a user who leaves the computer for a while
     * comes back to at most one tip, not to a stack of them.
     */
    private _toastOpen = false;
    /** Set by dispose() so an already-disposed nudge can never show a tip. */
    private _disposed = false;

    constructor(
        private readonly _brandingBar: BrandingStatusBarItem,
        userGuidePath: string,
        extensionPath?: string,
        private readonly _state?: DidYouKnowState,
        private readonly _log: (message: string) => void = () => { /* no logging */ },
    ) {
        this._extensionPath = extensionPath ?? path.dirname(path.dirname(userGuidePath));
        this._items = parseUserGuideSections(userGuidePath);
        if (this._items.length === 0) {
            // Fallback: a few built-in items if parsing fails
            this._items = [
                { text: 'Search past sessions by keyword', lineNumber: 0, anchor: 'search' },
                { text: 'Tag sessions for quick filtering', lineNumber: 0, anchor: 'tag' },
                { text: 'Export sessions to Markdown or Obsidian', lineNumber: 0, anchor: 'export' },
                { text: 'Use @chatwizard in Copilot Chat', lineNumber: 0, anchor: 'chatwizard' },
                { text: 'Connect Claude Desktop via MCP server', lineNumber: 0, anchor: 'mcp' },
                { text: 'View per-model usage stats', lineNumber: 0, anchor: 'usage' },
                { text: 'Browse AI-generated code blocks', lineNumber: 0, anchor: 'codeblocks' },
                { text: 'See which files a session touched', lineNumber: 0, anchor: 'files' },
            ];
        }
        this._queue = shuffle(this._items);
        this._start();
    }

    private _start(): void {
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        const intervalSec = cfg.get<number>('didYouKnowInterval', DEFAULT_INTERVAL_SEC);
        if (intervalSec <= 0) {
            this._log('DidYouKnow nudge: off (chatwizard.didYouKnowInterval = 0).');
            return; // disabled via setting
        }
        this._intervalMs = intervalSec * 1000;
        const delayMs = this._delayUntilNextTip();
        this._log(
            `DidYouKnow nudge: ${this._items.length} tips, interval ${intervalSec}s, next one in ~${Math.round(delayMs / 1000)}s.`,
        );

        // One-shot first tick, then a steady interval — so a window that was
        // reopened can catch up instead of restarting the whole countdown.
        this._firstTimer = setTimeout(() => {
            this._firstTimer = undefined;
            this._showNext();
            if (this._disposed) { return; }
            this._intervalTimer = setInterval(() => this._showNext(), this._intervalMs);
        }, delayMs);
    }

    /**
     * Milliseconds to wait before the next tip — see {@link msUntilNextTip}.
     */
    private _delayUntilNextTip(): number {
        return msUntilNextTip(Date.now(), this._intervalMs, this._state?.get<number>(LAST_SHOWN_KEY));
    }

    private _recordShown(): void {
        if (!this._state) { return; }
        try {
            // Best effort: a rejected memento update must never break the nudge.
            void Promise.resolve(this._state.update(LAST_SHOWN_KEY, Date.now()))
                .then(undefined, () => { /* ignore */ });
        } catch { /* ignore */ }
    }

    private _showNext(): boolean {
        // Never pile up toasts. If the previous tip is still on screen — the
        // typical case is the user stepped away for half an hour — skip this
        // tick entirely and leave the queue untouched, so the next tip is shown
        // once the visible one is dismissed.
        if (this._disposed || this._toastOpen) {
            this._log(
                this._disposed
                    ? 'DidYouKnow nudge: skipped (nudge is disposed).'
                    : 'DidYouKnow nudge: skipped (previous tip still open).',
            );
            return false;
        }

        if (this._queue.length === 0) {
            // All items shown — reshuffle and start over
            this._queue = shuffle(this._items);
        }

        const item = this._queue.pop()!;
        const msg = `🐿️ Want to learn about ${item.text}?`;
        this._log(`DidYouKnow nudge: "${item.text}".`);
        this._recordShown();
        this._brandingBar.notify(msg, 'workbench.view.extension.chatwizard');

        // Show notification with "Open User Guide" button (opens user-guide.md)
        // and "Don't show again" dismiss option.
        // The notification also appears in VS Code's notification history (bell icon).
        this._toastOpen = true;
        void vscode.window.showInformationMessage(msg, 'Open User Guide', "Don't show again").then(selection => {
            this._toastOpen = false;
            if (selection === 'Open User Guide') {
                const userGuidePath = path.join(this._extensionPath, 'docs', 'user-guide.md');
                const uri = vscode.Uri.file(userGuidePath);
                // Open source file, reveal the heading line, then open preview —
                // VS Code syncs the preview to the cursor position in the source.
                void vscode.workspace.openTextDocument(uri).then(doc => {
                    void vscode.window.showTextDocument(doc).then(editor => {
                        const pos = new vscode.Position(item.lineNumber, 0);
                        editor.selection = new vscode.Selection(pos, pos);
                        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.AtTop);
                        void vscode.commands.executeCommand('markdown.showPreview', uri);
                    });
                });
            } else if (selection === "Don't show again") {
                this.dispose();
            }
        }, () => {
            // The API is not expected to reject, but never leave the guard stuck
            // (that would silence the nudge for the rest of the session).
            this._toastOpen = false;
        });
        return true;
    }

    /**
     * Show the next tip right away (used by the `chatwizard.showDidYouKnowTip`
     * command and by tests). Returns false when nothing was shown — the nudge is
     * disposed, or the previous tip is still on screen.
     */
    triggerNow(): boolean {
        return this._showNext();
    }

    dispose(): void {
        this._disposed = true;
        this._toastOpen = false;
        if (this._firstTimer) {
            clearTimeout(this._firstTimer);
            this._firstTimer = undefined;
        }
        if (this._intervalTimer) {
            clearInterval(this._intervalTimer);
            this._intervalTimer = undefined;
        }
    }
}
