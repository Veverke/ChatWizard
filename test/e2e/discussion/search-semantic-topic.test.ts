// test/e2e/discussion/search-semantic-topic.test.ts
//
// Phase 3 — the first *demonstration* scenario.
//
// Catalogue topic: `recover-design-decisions`
//   "How do you recover a design decision you made six months ago?"
//
// What this proves: the semantic search surface can be opened from the command
// palette, accepts a natural-language question and shows ranked sessions — the
// three frames the article embeds. The frames are captured through
// `support/screenshot.ts`, so they are photographs of the *real* extension in a
// *real* VS Code window, not mock-ups.
//
// This spec is deliberately **not** part of `.vscode-test.mjs`: it needs a
// display, takes tens of seconds and depends on whatever history the machine has.
// It runs only through the E2E gate, which supplies `CW_SCREENSHOT_DIR` and a
// generated `vscode-test` config.
//
// Two honest limitations, recorded rather than hidden:
//
// 1. VS Code exposes no API for typing into a QuickPick's input box, so the query
//    is typed with the best-effort `type` command. When the workbench ignores it
//    the frame still shows the picker, its source/scope buttons and the session
//    count — enough to review, and `02`/`03` are reviewed by eye before an
//    article is published.
// 2. With an empty history (a cold CI runner) the list is empty and the frames
//    show the empty state. The gate cannot tell "no results" from "no data", which
//    is exactly why a human merges the PR.

import * as assert from 'assert';
import * as vscode from 'vscode';
import { capture, settle } from './support/screenshot';

/** `publisher.name` from `package.json`. */
const EXTENSION_ID = 'Veverke.chatwizard';

/** The command the article tells the reader to run. */
const SEMANTIC_SEARCH_COMMAND = 'chatwizard.semanticSearch';

/** The question the article itself asks. */
const QUERY = 'why did we choose this auth middleware';

/** Set by the gate; when unset the scenario captures nothing. */
const SCREENSHOT_DIR_ENV = 'CW_SCREENSHOT_DIR';

/** Runs a command, reporting whether the workbench accepted it. */
async function tryCommand(command: string, ...args: unknown[]): Promise<boolean> {
    try {
        await vscode.commands.executeCommand(command, ...args);
        return true;
    } catch {
        return false;
    }
}

suite('discussion:search-semantic-topic', () => {
    test('opens semantic search, asks the question and shows ranked sessions', async () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(
            extension !== undefined,
            `the Chat Wizard extension (${EXTENSION_ID}) must be loaded for this scenario`,
        );
        await extension.activate();

        const commands = await vscode.commands.getCommands(true);
        assert.ok(
            commands.includes(SEMANTIC_SEARCH_COMMAND),
            `"${SEMANTIC_SEARCH_COMMAND}" must be a registered command`,
        );

        // 1 — the picker itself, with the question typed into it.
        await vscode.commands.executeCommand(SEMANTIC_SEARCH_COMMAND);
        await settle();
        // Best effort: `type` is a workbench command, and it only lands in the
        // picker's input box on VS Code builds that route it there.
        await tryCommand('type', { text: QUERY });
        const queryFrame = await capture('01-semantic-query');

        // 2 — the ranked result list, after the debounced search has run.
        await settle(1500);
        const resultFrame = await capture('02-result-list');

        // 3 — the session behind the top result.
        await tryCommand('workbench.action.acceptSelectedQuickOpenItem');
        await settle(1500);
        const sessionFrame = await capture('03-opened-session');

        // A capture that silently wrote nothing would let an article publish with
        // no proof, so the helper is asserted rather than trusted.
        if ((process.env[SCREENSHOT_DIR_ENV] ?? '') !== '') {
            for (const [name, file] of [
                ['01-semantic-query', queryFrame],
                ['02-result-list', resultFrame],
                ['03-opened-session', sessionFrame],
            ] as const) {
                assert.ok(file !== null, `capture "${name}" must write a file when ${SCREENSHOT_DIR_ENV} is set`);
            }
        }

        // Leave the workbench as it was found, so a following scenario in the same
        // window starts from a clean state.
        await tryCommand('workbench.action.closeQuickOpen');
    });
});
