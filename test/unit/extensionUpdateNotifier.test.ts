/**
 * test/unit/extensionUpdateNotifier.test.ts
 *
 * Unit tests for the update notifier that keeps an installed Chat Wizard current.
 *
 * Why this suite exists: VS Code's per-extension **Auto Update** switch starts
 * *off* for an extension installed from a VSIX — the install is recorded with
 * `installGivenVersion`, which VS Code treats as *pinned*, and
 * `shouldAutoUpdateExtension()` refuses to update a pinned extension whatever
 * `extensions.autoUpdate` says. No extension API can flip that switch, so Chat
 * Wizard carries its own check. These tests pin the whole decision table:
 *
 *   1. the daily rate limit (and that a finished check — even a failed one — is
 *      recorded *before* the request, so an offline machine is not retried on
 *      every activation);
 *   2. `Update Now` actually installs the published build and offers a reload,
 *      while a failed install degrades to the Marketplace instead of throwing;
 *   3. `Skip This Version` stays quiet about that version forever, but a newer
 *      one is still announced;
 *   4. a manual `force` run ignores both the interval and the setting, and is
 *      the only run that speaks up when there is nothing to report.
 *
 * The host is a fake here, so every assertion is about what the user would see.
 */

import * as assert from 'assert';
import {
    ExtensionUpdateNotifier,
    LAST_CHECK_KEY,
    SKIPPED_VERSION_KEY,
    UPDATE_ACTIONS,
    UPDATE_CHECK_INTERVAL_MS,
    UpdateNotifierHost,
    UpdateStateStore,
} from '../../src/update/extensionUpdateNotifier';

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const INSTALLED = '1.8.3';

interface ShownMessage {
    kind: 'info' | 'warning';
    message: string;
    actions: string[];
}

interface FakeCalls {
    fetches: number;
    installs: number;
    reloads: number;
    marketplace: number;
    logs: string[];
}

interface FakeHostOptions {
    /** Version the Marketplace reports; `undefined` = nothing published. */
    latest?: string;
    /** Make the request throw, as a dropped connection would. */
    failFetch?: boolean;
    /** Make `installExtension` throw, as an offline editor would. */
    failInstall?: boolean;
    /** What the user clicks, in order; a missing entry = the toast was dismissed. */
    answers?: Array<string | undefined>;
}

function makeState(initial: Record<string, unknown> = {}): { state: UpdateStateStore; store: Map<string, unknown> } {
    const store = new Map<string, unknown>(Object.entries(initial));
    const state: UpdateStateStore = {
        get: <T>(key: string): T | undefined => store.get(key) as T | undefined,
        update: async (key: string, value: unknown): Promise<void> => {
            store.set(key, value);
        },
    };
    return { state, store };
}

function makeHost(options: FakeHostOptions = {}): { host: UpdateNotifierHost; shown: ShownMessage[]; calls: FakeCalls } {
    const shown: ShownMessage[] = [];
    const answers = [...(options.answers ?? [])];
    const calls: FakeCalls = { fetches: 0, installs: 0, reloads: 0, marketplace: 0, logs: [] };
    const answer = (): string | undefined => (answers.length > 0 ? answers.shift() : undefined);

    const host: UpdateNotifierHost = {
        async fetchLatestVersion(): Promise<string | undefined> {
            calls.fetches++;
            if (options.failFetch) {
                throw new Error('getaddrinfo ENOTFOUND marketplace.visualstudio.com');
            }
            return options.latest;
        },
        async showInformationMessage(message: string, ...actions: string[]): Promise<string | undefined> {
            shown.push({ kind: 'info', message, actions });
            return answer();
        },
        async showWarningMessage(message: string, ...actions: string[]): Promise<string | undefined> {
            shown.push({ kind: 'warning', message, actions });
            return answer();
        },
        async installLatestVersion(): Promise<void> {
            calls.installs++;
            if (options.failInstall) {
                throw new Error('Extension could not be installed');
            }
        },
        async reloadWindow(): Promise<void> {
            calls.reloads++;
        },
        async openMarketplace(): Promise<void> {
            calls.marketplace++;
        },
        log(message: string): void {
            calls.logs.push(message);
        },
    };

    return { host, shown, calls };
}

function makeNotifier(
    host: UpdateNotifierHost,
    state: UpdateStateStore,
    overrides: { now?: number; intervalMs?: number; enabled?: boolean } = {},
): ExtensionUpdateNotifier {
    return new ExtensionUpdateNotifier(host, state, INSTALLED, {
        now: () => overrides.now ?? NOW,
        intervalMs: overrides.intervalMs,
        isEnabled: () => overrides.enabled ?? true,
    });
}


// ── The daily check ──────────────────────────────────────────────────────────

suite('ExtensionUpdateNotifier — the daily check', () => {
    test('skips the request inside the 24-hour window and leaves the stamp alone', async () => {
        const { state, store } = makeState({ [LAST_CHECK_KEY]: NOW - 60 * 60 * 1000 });
        const { host, calls, shown } = makeHost({ latest: '1.9.0' });

        const outcome = await makeNotifier(host, state).check();

        assert.strictEqual(outcome, 'rate-limited');
        assert.strictEqual(calls.fetches, 0, 'no Marketplace request inside the window');
        assert.deepStrictEqual(shown, [], 'no toast inside the window');
        assert.strictEqual(store.get(LAST_CHECK_KEY), NOW - 60 * 60 * 1000, 'the old stamp survives');
    });

    test('checks once the window has passed', async () => {
        const { state } = makeState({ [LAST_CHECK_KEY]: NOW - UPDATE_CHECK_INTERVAL_MS - 1 });
        const { host, calls } = makeHost({ latest: '1.9.0' });

        await makeNotifier(host, state).check();

        assert.strictEqual(calls.fetches, 1);
    });

    test('records the attempt before the request, so an offline editor is not retried all day', async () => {
        const { state, store } = makeState({ [LAST_CHECK_KEY]: NOW - 2 * UPDATE_CHECK_INTERVAL_MS });
        const { host, calls, shown } = makeHost({ failFetch: true });

        const outcome = await makeNotifier(host, state).check();

        assert.strictEqual(outcome, 'check-failed');
        assert.strictEqual(calls.fetches, 1);
        assert.strictEqual(store.get(LAST_CHECK_KEY), NOW, 'the failed attempt still counts as the check');
        assert.deepStrictEqual(shown, [], 'an automatic check never nags about the network');
        assert.ok(
            calls.logs.some(line => line.includes('Marketplace request failed')),
            'the failure is explained in the output channel',
        );
    });

    test('a published version that is not newer is not announced', async () => {
        const { state } = makeState();
        const { host, shown } = makeHost({ latest: INSTALLED });

        const outcome = await makeNotifier(host, state).check();

        assert.strictEqual(outcome, 'up-to-date');
        assert.deepStrictEqual(shown, []);
    });

    test('does not call the Marketplace at all when chatwizard.updateCheck.enabled is false', async () => {
        const { state } = makeState();
        const { host, calls } = makeHost({ latest: '1.9.0' });

        const outcome = await makeNotifier(host, state, { enabled: false }).check();

        assert.strictEqual(outcome, 'disabled');
        assert.strictEqual(calls.fetches, 0);
        assert.ok(calls.logs.some(line => line.includes('updateCheck.enabled')));
    });

    test('a state store that refuses to write does not abort the check', async () => {
        const failing: UpdateStateStore = {
            get: <T>(): T | undefined => undefined,
            update: async (): Promise<void> => { throw new Error('storage offline'); },
        };
        const { host, calls } = makeHost({ latest: '1.9.0', answers: [undefined] });

        const outcome = await makeNotifier(host, failing).check();

        assert.strictEqual(outcome, 'update-available', 'the user is still told about the new version');
        assert.ok(calls.logs.some(line => line.includes("Could not persist 'lastUpdateCheckMs'")));
    });
});


// ── The notification ─────────────────────────────────────────────────────────

suite('ExtensionUpdateNotifier — the notification', () => {
    test('offers Update Now / Skip This Version / Open Marketplace for a newer version', async () => {
        const { state } = makeState();
        const { host, shown } = makeHost({ latest: '1.9.0', answers: [undefined] });

        const outcome = await makeNotifier(host, state).check();

        assert.strictEqual(outcome, 'update-available');
        assert.strictEqual(shown.length, 1);
        assert.deepStrictEqual(shown[0].actions, [
            UPDATE_ACTIONS.updateNow,
            UPDATE_ACTIONS.skipThisVersion,
            UPDATE_ACTIONS.openMarketplace,
        ]);
        assert.ok(shown[0].message.includes('v1.9.0'), 'the new version is named');
        assert.ok(shown[0].message.includes('v1.8.3'), 'the installed version is named');
    });

    test('Update Now installs the published build and offers a reload', async () => {
        const { state } = makeState();
        const { host, calls, shown } = makeHost({
            latest: '1.9.0',
            answers: [UPDATE_ACTIONS.updateNow, UPDATE_ACTIONS.reloadWindow],
        });

        await makeNotifier(host, state).check();

        assert.strictEqual(calls.installs, 1, 'the install command ran');
        assert.strictEqual(calls.reloads, 1, 'the reload ran after the user asked for it');
        assert.strictEqual(shown.length, 2);
        assert.deepStrictEqual(shown[1].actions, [UPDATE_ACTIONS.reloadWindow]);
        assert.ok(shown[1].message.includes('v1.9.0 was installed'));
    });

    test('a reload the user declines leaves the window running', async () => {
        const { state } = makeState();
        const { host, calls } = makeHost({ latest: '1.9.0', answers: [UPDATE_ACTIONS.updateNow, undefined] });

        await makeNotifier(host, state).check();

        assert.strictEqual(calls.installs, 1);
        assert.strictEqual(calls.reloads, 0);
    });

    test('a failed install degrades to the Marketplace instead of throwing', async () => {
        const { state } = makeState();
        const { host, calls, shown } = makeHost({
            latest: '1.9.0',
            failInstall: true,
            answers: [UPDATE_ACTIONS.updateNow, UPDATE_ACTIONS.openMarketplace],
        });

        const outcome = await makeNotifier(host, state).check();

        assert.strictEqual(outcome, 'update-available', 'the check itself succeeded');
        assert.strictEqual(calls.installs, 1);
        assert.strictEqual(calls.marketplace, 1, 'the fallback opened the listing');
        assert.strictEqual(calls.reloads, 0, 'nothing was installed, so nothing is reloaded');
        assert.strictEqual(shown[1].kind, 'warning');
        assert.deepStrictEqual(shown[1].actions, [UPDATE_ACTIONS.openMarketplace]);
    });

    test('Open Marketplace opens the listing without installing', async () => {
        const { state } = makeState();
        const { host, calls } = makeHost({ latest: '1.9.0', answers: [UPDATE_ACTIONS.openMarketplace] });

        await makeNotifier(host, state).check();

        assert.strictEqual(calls.marketplace, 1);
        assert.strictEqual(calls.installs, 0);
    });

    test('dismissing the toast installs nothing and remembers nothing', async () => {
        const { state, store } = makeState();
        const { host, calls } = makeHost({ latest: '1.9.0', answers: [undefined] });

        await makeNotifier(host, state).check();

        assert.strictEqual(calls.installs, 0);
        assert.strictEqual(calls.marketplace, 0);
        assert.strictEqual(store.has(SKIPPED_VERSION_KEY), false, 'a dismissal is not a skip');
    });
});


// ── Skipped versions and manual runs ─────────────────────────────────────────

suite('ExtensionUpdateNotifier — skipped versions and manual runs', () => {
    test('Skip This Version silences that version on later automatic checks', async () => {
        const { state, store } = makeState();
        const first = makeHost({ latest: '1.9.0', answers: [UPDATE_ACTIONS.skipThisVersion] });

        await makeNotifier(first.host, state).check();
        assert.strictEqual(store.get(SKIPPED_VERSION_KEY), '1.9.0', 'the skipped version is remembered');

        const second = makeHost({ latest: '1.9.0' });
        const outcome = await makeNotifier(second.host, state, {
            now: NOW + UPDATE_CHECK_INTERVAL_MS + 1,
        }).check();

        assert.strictEqual(outcome, 'skipped-version');
        assert.deepStrictEqual(second.shown, [], 'the user is not asked again about the same version');
        assert.strictEqual(second.calls.fetches, 1, 'the Marketplace is still checked');
    });

    test('a skipped version does not silence a newer one', async () => {
        const { state } = makeState({ [SKIPPED_VERSION_KEY]: '1.9.0' });
        const { host, shown } = makeHost({ latest: '1.9.1', answers: [undefined] });

        const outcome = await makeNotifier(host, state).check();

        assert.strictEqual(outcome, 'update-available');
        assert.strictEqual(shown.length, 1);
    });

    test('a manual run answers even for a version the user skipped', async () => {
        const { state } = makeState({ [SKIPPED_VERSION_KEY]: '1.9.0' });
        const { host, shown } = makeHost({ latest: '1.9.0', answers: [undefined] });

        const outcome = await makeNotifier(host, state).check({ force: true });

        assert.strictEqual(outcome, 'update-available', 'asking explicitly is not asking again');
        assert.deepStrictEqual(shown[0].actions, [UPDATE_ACTIONS.updateNow, UPDATE_ACTIONS.openMarketplace],
            'a manual run offers no Skip This Version');
    });

    test('a manual run ignores both the 24-hour window and the setting', async () => {
        const { state } = makeState({ [LAST_CHECK_KEY]: NOW - 1000 });
        const { host, calls } = makeHost({ latest: '1.9.0', answers: [undefined] });

        const outcome = await makeNotifier(host, state, { enabled: false }).check({ force: true });

        assert.strictEqual(outcome, 'update-available');
        assert.strictEqual(calls.fetches, 1, 'the explicit request reaches the Marketplace');
    });

    test('a manual run says so when the build is already current', async () => {
        const { state } = makeState();
        const { host, shown } = makeHost({ latest: INSTALLED });

        const outcome = await makeNotifier(host, state).check({ force: true });

        assert.strictEqual(outcome, 'up-to-date');
        assert.strictEqual(shown.length, 1);
        assert.strictEqual(shown[0].kind, 'info');
        assert.strictEqual(shown[0].message, 'Chat Wizard is up to date (v1.8.3).');
    });

    test('a manual run reports a Marketplace it cannot reach', async () => {
        const { state } = makeState();
        const { host, shown } = makeHost({ failFetch: true });

        const outcome = await makeNotifier(host, state).check({ force: true });

        assert.strictEqual(outcome, 'check-failed');
        assert.strictEqual(shown.length, 1, 'the explicit request deserves an answer');
        assert.strictEqual(shown[0].kind, 'warning');
        assert.ok(shown[0].message.includes('could not be reached'));
    });

    test('a manual run records the check, so the daily timer restarts from it', async () => {
        const { state, store } = makeState({ [LAST_CHECK_KEY]: NOW - 1000 });
        const { host } = makeHost({ latest: INSTALLED });

        await makeNotifier(host, state).check({ force: true });

        assert.strictEqual(store.get(LAST_CHECK_KEY), NOW);
    });
});
