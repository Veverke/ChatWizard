// test/e2e/discussion/support/screenshot.ts
//
// Phase 3 — the *scenario* side of the screenshot pipeline.
//
// A discussion scenario is an ordinary `@vscode/test-electron` test that drives
// the real UI. To photograph what it drove, it calls `capture(name)` while the UI
// is in the wanted state; the pixels come from an OS-level grab of the VS Code
// window (`src/discussionBot/screenCapture.ts`), because this repository has no
// Playwright and no page-screenshot API.
//
// Two deliberate behaviours:
//
// 1. **No `CW_SCREENSHOT_DIR` ⇒ no capture, no error.** The spec stays runnable
//    by hand (`vscode-test --grep discussion:…`), which is how a scenario is
//    developed in the first place.
// 2. **A failed grab throws.** An article with no proof is worse than a failed
//    gate: the gate reports the failure, the topic waits, nothing publishes.
//
// File names are zero-padded by the caller (`01-…`, `02-…`) so article order is
// filename order — see `screenshotCollector.collect`.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { createScreenCapture } from '../../../../src/discussionBot/screenCapture';

/** Where the scenario writes its PNGs. Set by the E2E gate, never by hand. */
export const SCREENSHOT_DIR_ENV = 'CW_SCREENSHOT_DIR';

/**
 * How long the workbench is given to settle before the shutter.
 *
 * Loading a picker, typing a query and opening a session all animate; a frame
 * taken too early shows a half-painted window, which reads as a broken feature in
 * the published article.
 */
export const SETTLE_MS = 800;

/** Waits for the UI to settle, then parks the focus where nothing can blink. */
export async function settle(milliseconds: number = SETTLE_MS): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
    try {
        // A caret or a tooltip in the frame looks like a bug in a screenshot.
        await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
    } catch {
        // No editor open: nothing to focus, and nothing to blur either.
    }
}

/**
 * Captures the screen into `<CW_SCREENSHOT_DIR>/<name>.png`.
 *
 * @returns the absolute path written, or `null` when capturing is switched off.
 */
export async function capture(name: string): Promise<string | null> {
    const dir = process.env[SCREENSHOT_DIR_ENV];
    if (dir === undefined || dir === '') { return null; }

    const baseName = name.toLowerCase().endsWith('.png') ? name.slice(0, -4) : name;
    fs.mkdirSync(dir, { recursive: true });

    await settle();

    const target = path.join(dir, `${baseName}.png`);
    await createScreenCapture().capture(target);
    return target;
}

/**
 * Runs one UI action and photographs the result.
 *
 * Exists so a scenario reads as `await step('02-result-list', () => …)` instead of
 * repeating "settle, act, capture" three times — and so the *name* is always next
 * to the action it documents.
 */
export async function step(name: string, action: () => Promise<unknown>): Promise<string | null> {
    await action();
    await settle();
    return capture(name);
}
