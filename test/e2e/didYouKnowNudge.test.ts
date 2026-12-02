// test/e2e/didYouKnowNudge.test.ts
//
// End-to-end guard for the 🐿️ "Did you know?" nudge.
//
// The regression these tests pin was reported by a user, not by CI: the nudge
// armed a `setInterval` on `activate()` and nothing recorded when a tip had last
// been shown. A window that reloads more often than the interval — every
// extension update, every development loop — therefore never reached a tick and
// the feature looked dead. The unit tests could not see it: they drive
// `triggerNow()` by hand, so "does the timer ever fire by itself?" was never
// exercised.
//
// These tests run the real class in the extension host with **real timers** and
// the **real notification API** (wrapped, because VS Code offers no way to read
// the notification area back). Only two things are stand-ins: the status-bar
// item (its constructor registers the `chatwizard._brandingClick` command, which
// the running extension already owns) and the memento — a plain object, so a
// "reload" is simply a new instance reading the same state.

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { BrandingStatusBarItem } from '../../src/ui/brandingStatusBar';
import { DidYouKnowNudge, DidYouKnowState, LAST_SHOWN_KEY } from '../../src/ui/didYouKnowNudge';
import { removeTempDir } from '../helpers/fsCleanup';

const TIP_PREFIX = '🐿️ Want to learn about ';

/** Tips the nudge falls back to when `docs/user-guide.md` cannot be read. */
const BUILT_IN_TIPS = [
    'Search past sessions by keyword',
    'Tag sessions for quick filtering',
    'Export sessions to Markdown or Obsidian',
    'Use @chatwizard in Copilot Chat',
    'Connect Claude Desktop via MCP server',
    'View per-model usage stats',
    'Browse AI-generated code blocks',
    'See which files a session touched',
];

interface TipCall {
    message: string;
    items: string[];
}

/**
 * Record every information message the nudge shows and resolve it immediately —
 * from the extension's point of view that is a toast the user dismissed, so the
 * one-at-a-time guard is free again and no real toast lingers in the test window.
 */
function captureNotifications(): { calls: TipCall[]; restore: () => void } {
    const calls: TipCall[] = [];
    const api = vscode.window as unknown as { showInformationMessage: unknown };
    const original = api.showInformationMessage;
    api.showInformationMessage = (message: string, ...items: string[]): Promise<undefined> => {
        calls.push({ message, items: items.filter((item): item is string => typeof item === 'string') });
        return Promise.resolve(undefined);
    };
    return { calls, restore: () => { api.showInformationMessage = original; } };
}

/** In-memory `Memento` — one object stands in for `context.globalState`. */
interface FakeState extends DidYouKnowState {
    store: Map<string, unknown>;
}

function makeState(initial: Record<string, unknown> = {}): FakeState {
    const store = new Map<string, unknown>(Object.entries(initial));
    return {
        store,
        get<T>(key: string): T | undefined {
            return store.get(key) as T | undefined;
        },
        update(key: string, value: unknown): Thenable<void> {
            store.set(key, value);
            return Promise.resolve();
        },
    };
}

/**
 * A throw-away guide whose headings are unique to this test file, so a tip from
 * the extension's own instance (which parses the shipped guide) is never
 * mistaken for ours.
 */
function makeTmpGuide(): { dir: string; guidePath: string } {
    const dir = path.join(os.tmpdir(), `cw-dyk-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    const guidePath = path.join(dir, 'docs', 'user-guide.md');
    fs.writeFileSync(
        guidePath,
        ['# E2E Guide', '', '## E2E Cadence Alpha', '', 'Text.', '', '## E2E Cadence Beta', '', 'Text.', ''].join('\n'),
        'utf-8',
    );
    return { dir, guidePath };
}

/** Poll until `predicate` holds or `timeoutMs` elapses. */
async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) { return true; }
        await new Promise<void>(resolve => setTimeout(resolve, 100));
    }
    return predicate();
}

const sleep = (ms: number): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, ms));


suite('DidYouKnowNudge (e2e) — a real window delivers the tips by itself', () => {
    let tmpDir: string | undefined;
    let guidePath: string;
    let capture: { calls: TipCall[]; restore: () => void };
    let nudge: DidYouKnowNudge | undefined;

    // The status bar is not what these tests are about (and the running
    // extension already owns its `chatwizard._brandingClick` command).
    const brandingBar = { notify: (): void => { /* no-op */ } } as unknown as BrandingStatusBarItem;

    setup(() => {
        const tmp = makeTmpGuide();
        tmpDir = tmp.dir;
        guidePath = tmp.guidePath;
        capture = captureNotifications();
    });

    teardown(() => {
        nudge?.dispose();
        nudge = undefined;
        capture.restore();
        removeTempDir(tmpDir);
        tmpDir = undefined;
    });

    /** Tip messages this file's guide produced (the extension's own tips are ignored). */
    function ourTips(): string[] {
        return capture.calls.map(c => c.message).filter(m => m.startsWith(TIP_PREFIX) && m.includes('E2E Cadence'));
    }

    function create(state: DidYouKnowState): DidYouKnowNudge {
        return new DidYouKnowNudge(brandingBar, guidePath, tmpDir, state, () => { /* silent */ });
    }

    test('a machine that has never shown a tip gets one seconds after the window starts', async function () {
        this.timeout(75_000);
        const state = makeState();
        nudge = create(state);

        // The catch-up delay is 10 s; the extension host also indexes on
        // startup, so the tick can land noticeably later than that.
        const delivered = await waitUntil(() => ourTips().length >= 1, 35_000);
        assert.ok(
            delivered,
            `no tip arrived within 35 s — the nudge only ticks after a full 900 s interval. Seen: ${JSON.stringify(capture.calls)}`,
        );

        const call = capture.calls.find(c => c.message.includes('E2E Cadence'))!;
        assert.match(call.message, /^🐿️ Want to learn about E2E Cadence (Alpha|Beta)\?$/);
        assert.deepStrictEqual(call.items, ['Open User Guide', "Don't show again"]);
        assert.strictEqual(
            typeof state.store.get(LAST_SHOWN_KEY),
            'number',
            'the tip must be timestamped so the next window can resume the cadence',
        );
    });

    test('an overdue cadence (previous tip 20 minutes ago) is caught up within seconds', async function () {
        // The exact user report: the last tip was long ago, the window was
        // reloaded since, and nothing ever showed up again.
        this.timeout(75_000);
        nudge = create(makeState({ [LAST_SHOWN_KEY]: Date.now() - 20 * 60_000 }));

        const delivered = await waitUntil(() => ourTips().length >= 1, 35_000);
        assert.ok(
            delivered,
            `an overdue cadence waited out another full interval instead of catching up. Seen: ${JSON.stringify(capture.calls)}`,
        );
    });


    test('a tip shown moments ago is honoured — the interval is not skipped', async function () {
        this.timeout(45_000);
        await vscode.workspace
            .getConfiguration('chatwizard')
            .update('didYouKnowInterval', 30, vscode.ConfigurationTarget.Global);
        try {
            nudge = create(makeState({ [LAST_SHOWN_KEY]: Date.now() - 5_000 }));

            await sleep(8_000); // 25 s of the 30 s cadence still to run
            assert.deepStrictEqual(
                ourTips(),
                [],
                'a tip from 5 s ago must not be followed within 8 s of a 30 s cadence',
            );
        } finally {
            await vscode.workspace
                .getConfiguration('chatwizard')
                .update('didYouKnowInterval', undefined, vscode.ConfigurationTarget.Global);
        }
    });

    test('the shipped user guide is what the tips come from', () => {
        const extensionPath = path.resolve(__dirname, '..', '..', '..'); // out/test/e2e -> repo root
        const shippedGuide = path.join(extensionPath, 'docs', 'user-guide.md');
        assert.ok(fs.existsSync(shippedGuide), `the packaged guide is missing: ${shippedGuide}`);

        nudge = new DidYouKnowNudge(brandingBar, shippedGuide, extensionPath, makeState(), () => { /* silent */ });
        assert.strictEqual(nudge.triggerNow(), true);

        const tip = capture.calls[capture.calls.length - 1]?.message ?? '';
        assert.ok(tip.startsWith(TIP_PREFIX), `unexpected message: ${tip}`);
        assert.ok(
            !BUILT_IN_TIPS.some(builtIn => tip.includes(builtIn)),
            `the nudge fell back to its built-in list, so the guide was not parsed: ${tip}`,
        );
    });
});
