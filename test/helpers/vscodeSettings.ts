/**
 * test/helpers/vscodeSettings.ts
 *
 * Writes and restores `chatwizard.*` settings inside the VS Code test host —
 * tolerantly, and at the right scope.
 *
 * Two real failures are behind this helper:
 *
 *   1. **A restore that never returns poisons the host.** `getConfiguration().
 *      update()` waits for the main process, and a test host that is busy
 *      indexing can take longer to confirm a write than the test's own timeout.
 *      When the restore in an "after each" hook hung, the host kept
 *      `chatwizard.copilotStoragePath` pointing at a temp directory the same
 *      teardown then deleted — and every later suite resolved its storage to a
 *      path that no longer exists. Eight assertions in
 *      `copilotWorkspaceRoots.test.ts` and `configPaths.test.ts` failed that way
 *      with nothing in the product broken.
 *   2. **A restore must put back the *Global* value.** Restoring to `undefined`
 *      would silently delete a setting a developer legitimately keeps in their
 *      own `settings.json`; the suites that assert default paths would then
 *      measure the developer's machine instead of the code.
 *
 * Nothing here throws. A write is judged by the configuration the product sees,
 * not by the promise alone: `update()` resolves only after the main process
 * acknowledges the write, and a busy host can acknowledge a write it applied
 * long ago. A slow write is therefore read back with `inspect()` before it is
 * called lost, and only a write that never lands at all is reported as `false`
 * so the caller can retry in its `suiteTeardown` (see
 * `newChatsSessionsView.test.ts`) instead of failing an unrelated hook.
 */

import * as vscode from 'vscode';

/** How long a settings write may take before it is treated as lost. */
export const SETTING_UPDATE_TIMEOUT_MS = 5_000;

/** The configuration section every Chat Wizard setting lives under. */
const SECTION = 'chatwizard';

/** A setting's Global-scope value, captured before a test changed it. */
export interface ChatwizardSettingSnapshot {
    key: string;
    /** The Global-scope value, or `undefined` when the setting was not set there. */
    globalValue: string | undefined;
}

function configuration(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(SECTION);
}

/**
 * Reads the Global-scope value of `key` — the value a restore has to put back.
 *
 * `inspect().globalValue` rather than `get()`: `get()` also folds in the
 * default and any workspace value, and writing those back to Global would
 * create a setting that never existed.
 */
export function snapshotChatwizardSetting(key: string): ChatwizardSettingSnapshot {
    return { key, globalValue: configuration().inspect<string>(key)?.globalValue };
}

/**
 * Writes `key` at Global scope.
 *
 * @returns `true` when the host confirmed the write, `false` when it timed out
 *          or rejected it.
 */
export async function setChatwizardSetting(
    key: string,
    value: string | undefined,
    timeoutMs: number = SETTING_UPDATE_TIMEOUT_MS,
): Promise<boolean> {
    return updateSetting(key, value, timeoutMs);
}

/**
 * Puts a snapshot's Global-scope value back.
 *
 * @returns `true` when the host confirmed the write, `false` when it did not —
 *          the caller decides whether to retry.
 */
export async function restoreChatwizardSetting(
    snapshot: ChatwizardSettingSnapshot,
    timeoutMs: number = SETTING_UPDATE_TIMEOUT_MS,
): Promise<boolean> {
    return updateSetting(snapshot.key, snapshot.globalValue, timeoutMs);
}

/**
 * Clears `key` for the duration of a suite and returns the snapshot to restore.
 *
 * Used by the suites that assert *default* storage paths: without it they
 * measure whatever the host happens to have configured — a value leaked by an
 * earlier suite, or the developer's own `settings.json`.
 */
export async function clearChatwizardSetting(
    key: string,
    timeoutMs: number = SETTING_UPDATE_TIMEOUT_MS,
): Promise<ChatwizardSettingSnapshot> {
    const snapshot = snapshotChatwizardSetting(key);
    await setChatwizardSetting(key, undefined, timeoutMs);
    return snapshot;
}

async function updateSetting(key: string, value: string | undefined, timeoutMs: number): Promise<boolean> {
    const written = configuration()
        .update(key, value, vscode.ConfigurationTarget.Global)
        .then(
            () => true,
            (error: unknown) => {
                console.warn(`[vscodeSettings] "chatwizard.${key}" was rejected: ${String(error)}`);
                return false;
            },
        );

    if (await raceWithTimeout(written, timeoutMs)) { return true; }

    // `update()` only resolves once the write has been *acknowledged*, and a
    // busy host can acknowledge it long after it has been applied — the run
    // that prompted this helper timed out on writes that had landed. `inspect()`
    // reads the configuration the product itself would see, so poll it before
    // calling the write lost.
    if (await isApplied(key, value, timeoutMs)) {
        console.warn(
            `[vscodeSettings] "chatwizard.${key}" was applied but not acknowledged within ${timeoutMs} ms`,
        );
        return true;
    }

    console.warn(
        `[vscodeSettings] "chatwizard.${key}" was not applied within ${timeoutMs} ms — ` +
        'the extension host is unresponsive; the caller decides whether to retry',
    );
    return false;
}

/** The Global value currently in effect — what a write is judged against. */
function appliedValue(key: string): string | undefined {
    return configuration().inspect<string>(key)?.globalValue;
}

/** Polls the in-memory configuration until the write is visible. */
async function isApplied(key: string, value: string | undefined, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (appliedValue(key) === value) { return true; }
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    return appliedValue(key) === value;
}

function raceWithTimeout(work: PromiseLike<boolean>, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
    });

    return Promise.race([work, timedOut]).finally(() => {
        if (timer !== undefined) { clearTimeout(timer); }
    });
}
