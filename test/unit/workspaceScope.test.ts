/**
 * test/unit/workspaceScope.test.ts
 *
 * `workspacePathsForIds` — maps the persisted ChatWizard workspace selection
 * (IDs) back to the folders it covers. The Commands view uses it to follow the
 * same scope as the Sessions view when no VS Code folder is open.
 */

import * as assert from 'assert';
import * as path from 'path';
import { ScopedWorkspace } from '../../src/types/index';
import { ExtensionContextLike, WorkspaceScopeManager, workspacePathsForIds } from '../../src/watcher/workspaceScope';

function ws(id: string, workspacePath: string, source: ScopedWorkspace['source'] = 'copilot'): ScopedWorkspace {
    return { id, source, workspacePath, storageDir: path.join('/tmp', id) };
}

suite('workspacePathsForIds', () => {
    const chatWizard = path.join('C:', 'Repos', 'Mine', 'ChatWizard');
    const analytics = path.join('C:', 'Repos', 'Mine', 'vscode-extension-analytics');

    // Copilot and Cursor report the same folder under the same hash id; Claude
    // reports a different id per folder.
    const available = [
        ws('hash-cw', chatWizard, 'copilot'),
        ws('hash-cw', chatWizard, 'cursor'),
        ws('hash-analytics', analytics, 'copilot'),
    ];

    test('maps the selected ids to their folder paths', () => {
        assert.deepStrictEqual(workspacePathsForIds(available, ['hash-analytics']), [analytics]);
    });

    test('one row per folder — sources sharing a folder collapse', () => {
        assert.deepStrictEqual(workspacePathsForIds(available, ['hash-cw', 'hash-cw']), [chatWizard]);
        assert.deepStrictEqual(
            workspacePathsForIds(available, ['hash-cw', 'hash-analytics']),
            [chatWizard, analytics]
        );
    });

    test('an empty or unknown selection contributes no paths', () => {
        assert.deepStrictEqual(workspacePathsForIds(available, []), []);
        assert.deepStrictEqual(workspacePathsForIds(available, ['not-a-workspace']), []);
        assert.deepStrictEqual(
            workspacePathsForIds([ws('hash-blank', '   ')], ['hash-blank']),
            [],
            'blank paths are skipped instead of scoping the view to nowhere'
        );
    });
});

// ---------------------------------------------------------------------------
// Per-window scope
//
// `chatwizard.selectedWorkspaceIds` used to be one global value, so opening a
// second VS Code window overwrote the first one's selection (last writer wins)
// and the first window silently changed scope on its next reload. The selection
// is now stored per window (`<key>::<hash of the folder URIs>`), while the legacy
// global value is still read once so existing users keep their scope.
// ---------------------------------------------------------------------------

/** Minimal `ExtensionContextLike` with an in-memory `globalState`. */
function makeContext(): { context: ExtensionContextLike; store: Map<string, unknown> } {
    const store = new Map<string, unknown>();
    return {
        store,
        context: {
            globalState: {
                get<T>(key: string): T | undefined {
                    return store.get(key) as T | undefined;
                },
                update(key: string, value: unknown): Thenable<void> {
                    store.set(key, value);
                    return Promise.resolve();
                },
            },
        },
    };
}

suite('WorkspaceScopeManager — per-window selection', () => {
    test('two windows keep independent selections', () => {
        const { context } = makeContext();
        const chatWizardWindow = new WorkspaceScopeManager(context, 'window-chatwizard');
        const chanGemWindow = new WorkspaceScopeManager(context, 'window-changem');

        chatWizardWindow.setSelectedIds(['hash-chatwizard']);
        chanGemWindow.setSelectedIds(['hash-changem']);

        assert.deepStrictEqual(chatWizardWindow.getSelectedIds(), ['hash-chatwizard']);
        assert.deepStrictEqual(chanGemWindow.getSelectedIds(), ['hash-changem']);
    });

    test('writing one window does not use the legacy global key', () => {
        const { context, store } = makeContext();
        store.set('chatwizard.selectedWorkspaceIds', ['legacy']);

        const mgr = new WorkspaceScopeManager(context, 'window-a');
        mgr.setSelectedIds(['hash-a']);

        assert.deepStrictEqual(store.get('chatwizard.selectedWorkspaceIds'), ['legacy']);
        assert.deepStrictEqual(store.get('chatwizard.selectedWorkspaceIds::window-a'), ['hash-a']);
        assert.deepStrictEqual(mgr.getSelectedIds(), ['hash-a']);
    });

    test('a window without its own key still reads the legacy global value', () => {
        const { context, store } = makeContext();
        store.set('chatwizard.selectedWorkspaceIds', ['legacy']);

        const mgr = new WorkspaceScopeManager(context, 'window-brand-new');
        assert.deepStrictEqual(mgr.getSelectedIds(), ['legacy']);
    });

    test('resetToDefault clears both the window key and the legacy key', () => {
        const { context, store } = makeContext();
        const mgr = new WorkspaceScopeManager(context, 'window-a');
        mgr.setSelectedIds(['hash-a']);

        mgr.resetToDefault();

        assert.strictEqual(store.get('chatwizard.selectedWorkspaceIds::window-a'), undefined);
        assert.strictEqual(store.get('chatwizard.selectedWorkspaceIds'), undefined);
        assert.deepStrictEqual(mgr.getSelectedIds(), []);
    });

    test('getEffectiveIds() equals the selection until aliases widen it', () => {
        const { context } = makeContext();
        const mgr = new WorkspaceScopeManager(context, 'window-a');
        mgr.setSelectedIds(['hash-a']);

        // No open folder in the test host → no aliased paths → selection only.
        mgr.recomputeEffective([ws('hash-a', path.join('C:', 'Repos', 'ChanGem'))]);
        assert.deepStrictEqual(mgr.getEffectiveIds(), ['hash-a']);
        assert.deepStrictEqual(mgr.getEffectivePaths(), []);
    });
});
