// test/e2e/discussion/support/scenario.ts
//
// Phase 8 — the scaffolding every discussion scenario shares.
//
// A discussion scenario is not a unit test: it exists to *photograph* a feature in
// a real VS Code window, and its only hard assertion is that the surface the
// article is about is really there. Everything else is best effort, because the
// workbench is the thing under test and it is allowed to be slow, empty or busy
// with someone else's state.
//
// Three rules encoded here, each learned the hard way:
//
// 1. **A command that awaits user input must not be awaited.** `executeCommand`
//    returns the handler's own promise, so awaiting a command that opens a
//    QuickPick blocks until the picker is dismissed — forever, from a scenario
//    that never touches the keyboard. `fire()` is the non-blocking form.
// 2. **Existence is asserted, execution is not.** A command listed in
//    `package.json` but not registered is a real regression and fails the
//    scenario; a panel that renders an empty state on a cold runner is not.
// 3. **Nothing is left open.** Each scenario hands the workbench back the way it
//    found it, so the next one in the same window starts clean.
//
// `search-semantic-topic.test.ts` predates this module and keeps its own copy of
// the two helpers it needs; every Phase 8 scenario imports from here.

import * as assert from 'assert';
import * as vscode from 'vscode';
import { SCREENSHOT_DIR_ENV } from './screenshot';

/** `publisher.name` from `package.json`. */
export const EXTENSION_ID = 'Veverke.chatwizard';

/** The activity-bar container every Chat Wizard view lives in. */
export const CONTAINER_COMMAND = 'workbench.view.extension.chatwizard';

/** Runs a command, reporting whether the workbench accepted it. */
export async function run(command: string, ...args: unknown[]): Promise<boolean> {
    try {
        await vscode.commands.executeCommand(command, ...args);
        return true;
    } catch {
        return false;
    }
}

/**
 * Fires a command **without** waiting for it.
 *
 * For every command that asks a question (`showQuickPick`, `showInputBox`): the
 * handler does not resolve until the question is answered, and a scenario that
 * awaits it never reaches its own `capture()`.
 */
export function fire(command: string, ...args: unknown[]): void {
    const pending = vscode.commands.executeCommand(command, ...args);
    // The rejection is swallowed on purpose: a command that refuses to run (no
    // workspace, no session selected) is a notification, not a scenario failure —
    // the frame that follows is what a human reviews.
    void pending.then(undefined, () => undefined);
}

/**
 * Activates the extension and asserts the commands a scenario needs exist.
 *
 * This is the scenario's one real assertion: a feature whose documented entry
 * point is gone cannot be demonstrated, and the article would be lying.
 */
export async function openStage(required: readonly string[]): Promise<void> {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(
        extension !== undefined,
        `the Chat Wizard extension (${EXTENSION_ID}) must be loaded for this scenario`,
    );
    await extension.activate();

    const registered = await vscode.commands.getCommands(true);
    for (const command of required) {
        assert.ok(
            registered.includes(command),
            `"${command}" must be a registered command`,
        );
    }
}

/**
 * Focuses a contributed view (or the whole container), tolerating a view that
 * this build does not contribute.
 *
 * Every view VS Code contributes also gets a generated `<viewId>.focus` command,
 * which is the only way to reveal a sidebar view from the extension host.
 */
export async function focusView(viewId: string): Promise<void> {
    await run(`${viewId}.focus`);
}

/** Dismisses a QuickPick or InputBox the scenario opened, if one is open. */
export async function dismissPicker(): Promise<void> {
    await run('workbench.action.closeQuickOpen');
}

/**
 * Asserts that every frame the scenario asked for was actually written.
 *
 * A capture that silently wrote nothing would let an article publish with no
 * proof, so the frames are asserted rather than trusted — and only when
 * capturing is switched on, so the spec stays runnable by hand.
 */
export function assertFrames(frames: readonly (readonly [string, string | null])[]): void {
    if ((process.env[SCREENSHOT_DIR_ENV] ?? '') === '') { return; }
    for (const [name, file] of frames) {
        assert.ok(
            file !== null,
            `capture "${name}" must write a file when ${SCREENSHOT_DIR_ENV} is set`,
        );
    }
}

/** Hands the workbench back as it was found. */
export async function closeAll(): Promise<void> {
    await dismissPicker();
    await run('workbench.action.closeAllEditors');
}

/**
 * Opens the Quick Open box with the command palette's own prefix typed in.
 *
 * The cheapest honest third frame: it shows the reader's documented route
 * ("Ctrl+Shift+P → Chat Wizard: …") next to the two frames of the surface itself.
 */
export async function showInPalette(query: string): Promise<void> {
    await run('workbench.action.quickOpen', `>${query}`);
}

/**
 * Opens the Settings UI filtered to this extension.
 *
 * The honest way to photograph a feature that is configured rather than driven — a
 * native file dialog cannot be operated from the extension host, but the settings
 * page renders.
 */
export async function openSettings(query: string): Promise<void> {
    await run('workbench.action.openSettings', `@ext:${EXTENSION_ID} ${query}`);
}
