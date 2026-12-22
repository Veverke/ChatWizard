// src/update/extensionUpdateNotifier.ts
//
// Feature — keeps an installed Chat Wizard current.
//
// Why Chat Wizard checks the Marketplace itself instead of trusting VS Code's
// extension auto-update:
//
//   * an extension installed from a VSIX (`Extensions: Install from VSIX…`, the
//     README's second install path, and what `code --install-extension <file>`
//     does) is installed with `installGivenVersion`, which VS Code records as a
//     *pinned* extension. `shouldAutoUpdateExtension()` answers `false` for a
//     pinned extension, so the per-extension **Auto Update** switch starts off
//     and no newer build is ever fetched — `extensions.autoUpdate: true` does
//     not override it. That is the report behind issue #147: "CW does not
//     install with Auto-Update enabled by default";
//   * no extension API can flip that switch back, and none can install an
//     update;
//   * the only handle an extension has is the extensions workbench, whose
//     `workbench.extensions.installExtension` command installs the *published*
//     build by id — pinned or not.
//
// So the notifier does what the previous "Open Marketplace" toast could not:
// check once a day (rate-limited through `globalState`), install the newer
// version in place on request, and stay quiet forever about a version the user
// explicitly skipped.
//
// The whole decision table lives here with no `vscode` import, so it is
// unit-tested end to end (`test/unit/extensionUpdateNotifier.test.ts`);
// `marketplaceUpdateHost.ts` supplies the vscode side.

import { isNewerVersion } from '../utils/semver';

/** One day between automatic checks. */
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * `globalState` keys. `lastUpdateCheckMs` is the name earlier releases used, so
 * upgrading keeps the current rate-limit window instead of checking twice.
 */
export const LAST_CHECK_KEY = 'lastUpdateCheckMs';
export const SKIPPED_VERSION_KEY = 'skippedUpdateVersion';

/** Notification buttons, exported so tests and the host cannot drift on wording. */
export const UPDATE_ACTIONS = {
    updateNow: 'Update Now',
    skipThisVersion: 'Skip This Version',
    openMarketplace: 'Open Marketplace',
    reloadWindow: 'Reload Window',
} as const;

/** The slice of `vscode.Memento` this feature needs — `context.globalState`. */
export interface UpdateStateStore {
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): Promise<void>;
}

/**
 * Everything the notifier needs from the editor. Kept as an interface so the
 * tests can drive a fake host and assert on exactly what the user would see.
 */
export interface UpdateNotifierHost {
    /** Latest published version; `undefined` when the Marketplace is unreachable. */
    fetchLatestVersion(): Promise<string | undefined>;
    showInformationMessage(message: string, ...actions: string[]): Promise<string | undefined>;
    showWarningMessage(message: string, ...actions: string[]): Promise<string | undefined>;
    /** Install the published build in place (`workbench.extensions.installExtension`). */
    installLatestVersion(): Promise<void>;
    reloadWindow(): Promise<void>;
    openMarketplace(): Promise<void>;
    /** A line for the **Chat Wizard** output channel. */
    log(message: string): void;
}

export type UpdateCheckOutcome =
    /** `chatwizard.updateCheck.enabled` is false and this was not a manual run. */
    | 'disabled'
    /** Checked within the last 24 hours. */
    | 'rate-limited'
    | 'up-to-date'
    /** A newer version exists and the notification was shown. */
    | 'update-available'
    /** The user asked to skip this exact version on an earlier check. */
    | 'skipped-version'
    /** The Marketplace could not be queried. */
    | 'check-failed';

export interface UpdateCheckOptions {
    /** A manual `Chat Wizard: Check for Updates` run: ignores the interval and the setting. */
    force?: boolean;
}

export interface UpdateNotifierOptions {
    intervalMs?: number;
    /** Current epoch ms — injected by tests. */
    now?: () => number;
    /** Automatic checks respect `chatwizard.updateCheck.enabled`; manual runs do not. */
    isEnabled?: () => boolean;
}

export class ExtensionUpdateNotifier {
    private readonly intervalMs: number;
    private readonly now: () => number;
    private readonly isEnabled: () => boolean;

    constructor(
        private readonly host: UpdateNotifierHost,
        private readonly state: UpdateStateStore,
        private readonly installedVersion: string,
        options: UpdateNotifierOptions = {},
    ) {
        this.intervalMs = options.intervalMs ?? UPDATE_CHECK_INTERVAL_MS;
        this.now = options.now ?? (() => Date.now());
        this.isEnabled = options.isEnabled ?? (() => true);
    }

    /**
     * Query the Marketplace and, when a newer version exists, ask the user what
     * to do about it. Never throws: a network or install failure is logged and,
     * for a manual run, reported with a message.
     */
    async check(options: UpdateCheckOptions = {}): Promise<UpdateCheckOutcome> {
        const manual = options.force === true;

        if (!manual && !this.isEnabled()) {
            this.host.log('[Update] Automatic update check is disabled (chatwizard.updateCheck.enabled = false).');
            return 'disabled';
        }

        const now = this.now();
        const lastCheck = this.state.get<number>(LAST_CHECK_KEY);
        if (!manual && typeof lastCheck === 'number' && now - lastCheck < this.intervalMs) {
            this.host.log(`[Update] Skipped — last check was ${Math.round((now - lastCheck) / 60_000)} min ago.`);
            return 'rate-limited';
        }

        // Record the attempt before the request so an offline machine does not
        // retry on every activation within the same day.
        await this.persist(LAST_CHECK_KEY, now);

        let latest: string | undefined;
        try {
            latest = await this.host.fetchLatestVersion();
        } catch (err) {
            latest = undefined;
            this.host.log(`[Update] Marketplace request failed: ${describeError(err)}`);
        }

        if (!latest) {
            this.host.log('[Update] No published version could be read from the Marketplace.');
            if (manual) {
                await this.host.showWarningMessage(
                    'Chat Wizard: the VS Code Marketplace could not be reached to check for updates. Try again later.',
                );
            }
            return 'check-failed';
        }

        if (!isNewerVersion(latest, this.installedVersion)) {
            this.host.log(`[Update] Up to date (installed v${this.installedVersion}, latest v${latest}).`);
            if (manual) {
                await this.host.showInformationMessage(`Chat Wizard is up to date (v${this.installedVersion}).`);
            }
            return 'up-to-date';
        }

        const skipped = this.state.get<string>(SKIPPED_VERSION_KEY);
        if (!manual && skipped === latest) {
            this.host.log(`[Update] v${latest} is available but was skipped by the user.`);
            return 'skipped-version';
        }

        this.host.log(`[Update] Update available: v${latest} (installed: v${this.installedVersion}).`);
        await this.notify(latest, manual);
        return 'update-available';
    }

    /**
     * Write a `globalState` value, tolerating a storage failure: an update check
     * must never surface as an error toast just because the state could not be
     * written.
     */
    private async persist(key: string, value: unknown): Promise<void> {
        try {
            await this.state.update(key, value);
        } catch (err) {
            this.host.log(`[Update] Could not persist '${key}': ${describeError(err)}`);
        }
    }

    private async notify(latest: string, manual: boolean): Promise<void> {
        const message = `Chat Wizard v${latest} is available (you have v${this.installedVersion}).`;
        // A manual run is an explicit request, so "skip this version" (which
        // silences future *automatic* prompts) makes no sense there.
        const actions = manual
            ? [UPDATE_ACTIONS.updateNow, UPDATE_ACTIONS.openMarketplace]
            : [UPDATE_ACTIONS.updateNow, UPDATE_ACTIONS.skipThisVersion, UPDATE_ACTIONS.openMarketplace];

        const choice = await this.host.showInformationMessage(message, ...actions);
        if (choice === UPDATE_ACTIONS.updateNow) {
            await this.install(latest);
        } else if (choice === UPDATE_ACTIONS.skipThisVersion) {
            await this.persist(SKIPPED_VERSION_KEY, latest);
            this.host.log(`[Update] v${latest} skipped — the next prompt waits for a newer version.`);
        } else if (choice === UPDATE_ACTIONS.openMarketplace) {
            await this.host.openMarketplace();
        } else {
            this.host.log('[Update] Notification dismissed.');
        }
    }

    private async install(version: string): Promise<void> {
        try {
            await this.host.installLatestVersion();
            this.host.log(`[Update] v${version} installed — reload to finish.`);
            const choice = await this.host.showInformationMessage(
                `Chat Wizard v${version} was installed. Reload the window to start using it.`,
                UPDATE_ACTIONS.reloadWindow,
            );
            if (choice === UPDATE_ACTIONS.reloadWindow) {
                await this.host.reloadWindow();
            }
        } catch (err) {
            this.host.log(`[Update] Install failed: ${describeError(err)}`);
            const choice = await this.host.showWarningMessage(
                `Chat Wizard could not install v${version} automatically. Install it from the Marketplace instead.`,
                UPDATE_ACTIONS.openMarketplace,
            );
            if (choice === UPDATE_ACTIONS.openMarketplace) {
                await this.host.openMarketplace();
            }
        }
    }
}

function describeError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
