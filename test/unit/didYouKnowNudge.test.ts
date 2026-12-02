/**
 * test/unit/didYouKnowNudge.test.ts
 *
 * Unit tests for the 🐿️ "Did you know?" nudge behind the status-bar mascot.
 *
 * Two behaviours are pinned here:
 *   1. the shipped cadence (15 minutes / 900 s) and
 *   2. the "never pile up toasts" rule — while a tip is still on screen a tick
 *      is skipped *without* consuming a tip, so a user who steps away for half
 *      an hour comes back to exactly one toast, and the next tip is the one
 *      that would have followed the visible one.
 *
 * Rounding that out: a guide that cannot be read falls back to the built-in
 * tips (and reshuffles once they run out), an H3 before the first H2 is shown
 * without a parent prefix, `didYouKnowInterval: 0` schedules no timer at all, and
 * "Open User Guide" reveals the tip's own heading before opening the preview.
 *
 * `window.showInformationMessage` is stubbed with promises the test resolves by
 * hand, which is what a tip sitting in the notification area looks like to the
 * extension: the promise stays pending until the user dismisses it or clicks a
 * button.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { BrandingStatusBarItem } from '../../src/ui/brandingStatusBar';
import { DidYouKnowNudge, LAST_SHOWN_KEY, msUntilNextTip } from '../../src/ui/didYouKnowNudge';
import { removeTempDir } from '../helpers/fsCleanup';

/**
 * Minimal guide — four tips in a known order:
 *   H2 "Search" → H3 "Keyword Filters" (shown as "Search Keyword Filters")
 *   H2 "Tags"   → H2 "Export"
 * The TOC heading is skipped by the parser, as in the real guide.
 */
const GUIDE_CONTENT = [
    '# Chat Wizard User Guide',
    '',
    '## Table of Contents',
    '',
    '- [Search](#search)',
    '',
    '## Search',
    '',
    'Text about search.',
    '',
    '### Keyword Filters',
    '',
    'Text about filters.',
    '',
    '## Tags',
    '',
    'Text about tags.',
    '',
    '## Export',
    '',
    'Text about export.',
    '',
].join('\n');

interface PendingToast {
    message: string;
    resolve: (selection: string | undefined) => void;
    reject: (reason: unknown) => void;
}

/** In-memory stand-in for `context.globalState`. */
interface FakeState {
    store: Map<string, unknown>;
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): Thenable<void>;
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

function makeTmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-did-you-know-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function writeGuide(dir: string): string {
    const guidePath = path.join(dir, 'docs', 'user-guide.md');
    fs.mkdirSync(path.dirname(guidePath), { recursive: true });
    fs.writeFileSync(guidePath, GUIDE_CONTENT, 'utf-8');
    return guidePath;
}

/** Let queued promise callbacks (`then` handlers) run. */
function flush(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
}

function tipMessage(tip: string): string {
    return `🐿️ Want to learn about ${tip}?`;
}

/** The tip text a nudge message carries (the inverse of {@link tipMessage}). */
function tipOf(message: string): string {
    return message.replace(/^🐿️ Want to learn about /, '').replace(/\?$/, '');
}

/**
 * Built-in tips the nudge falls back to when `docs/user-guide.md` cannot be
 * read — kept in the test so a change to that list is a deliberate one.
 */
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

suite('DidYouKnowNudge — cadence calculation', () => {
    const INTERVAL_MS = 900_000; // 15 minutes

    test('a machine that never showed a tip gets one shortly after start', () => {
        assert.strictEqual(msUntilNextTip(Date.now(), INTERVAL_MS, undefined), 10_000);
    });

    test('a recent tip keeps the remainder of the interval', () => {
        const now = Date.now();
        assert.strictEqual(msUntilNextTip(now, INTERVAL_MS, now - 60_000), INTERVAL_MS - 60_000);
    });

    test('an overdue tip (window closed for a while) is shown shortly after start', () => {
        const now = Date.now();
        assert.strictEqual(msUntilNextTip(now, INTERVAL_MS, now - INTERVAL_MS - 60_000), 10_000);
    });

    test('a timestamp in the future (clock moved back) does not postpone the tip for ever', () => {
        const now = Date.now();
        assert.strictEqual(msUntilNextTip(now, INTERVAL_MS, now + 60_000), 10_000);
    });
});

suite('DidYouKnowNudge — cadence, fallbacks and the guide button', () => {
    let sandbox: sinon.SinonSandbox;
    let tmpDir: string;
    let guidePath: string;
    let toasts: PendingToast[];
    let showInfo: sinon.SinonStub;
    let configGet: sinon.SinonStub;
    let bar: { notify: sinon.SinonSpy };
    let state: FakeState;
    let logs: string[];
    let nudge: DidYouKnowNudge | undefined;

    setup(() => {
        sandbox = sinon.createSandbox();
        tmpDir = makeTmpDir();
        guidePath = writeGuide(tmpDir);
        toasts = [];
        state = makeState();
        logs = [];

        showInfo = sandbox.stub(vscode.window, 'showInformationMessage').callsFake(
            ((message: string) => new Promise<string | undefined>((resolve, reject) => {
                toasts.push({ message, resolve, reject });
            })) as never,
        );

        // Any setting the nudge reads resolves to its declared default.
        configGet = sandbox.stub().callsFake((_key: string, defaultValue?: unknown) => defaultValue);
        sandbox.stub(vscode.workspace, 'getConfiguration').returns(
            { get: configGet } as unknown as vscode.WorkspaceConfiguration,
        );

        bar = { notify: sinon.spy() };
    });

    teardown(() => {
        nudge?.dispose();
        nudge = undefined;
        sandbox.restore();
        removeTempDir(tmpDir);
    });

    function create(): DidYouKnowNudge {
        return new DidYouKnowNudge(
            bar as unknown as BrandingStatusBarItem,
            guidePath,
            tmpDir,
            state,
            message => logs.push(message),
        );
    }

    test('reads the interval with the shipped 900-second (15-minute) default', () => {
        nudge = create();

        assert.strictEqual(configGet.callCount, 1);
        assert.deepStrictEqual(configGet.firstCall.args, ['didYouKnowInterval', 900]);
    });

    test('a window that was reloaded after the interval elapsed catches up within seconds', () => {
        // The cadence is anchored on the last tip actually shown, not on the
        // moment this window happened to start — otherwise a reload-heavy
        // session never reached a tick and the nudge looked dead.
        state = makeState({ [LAST_SHOWN_KEY]: Date.now() - 20 * 60 * 1000 });
        nudge = create();

        assert.ok(
            logs.some(line => line.includes('next one in ~10s')),
            `expected a catch-up schedule, got:\n${logs.join('\n')}`,
        );
    });

    test('a window that was reloaded mid-interval keeps the remaining wait', () => {
        state = makeState({ [LAST_SHOWN_KEY]: Date.now() - 60 * 1000 }); // one minute ago
        nudge = create();

        assert.ok(
            logs.some(line => line.includes('next one in ~840s')),
            `expected the remaining 14 minutes, got:\n${logs.join('\n')}`,
        );
    });

    test('showing a tip records when it happened for the next window', () => {
        nudge = create();
        assert.strictEqual(state.store.has(LAST_SHOWN_KEY), false);

        const before = Date.now();
        nudge.triggerNow();

        const recorded = state.store.get(LAST_SHOWN_KEY);
        assert.strictEqual(typeof recorded, 'number', 'the shown tip must be timestamped');
        assert.ok((recorded as number) >= before && (recorded as number) <= Date.now());
    });

    test('triggerNow() reports whether a tip was shown', () => {
        nudge = create();

        assert.strictEqual(nudge.triggerNow(), true, 'the first call opens a tip');
        assert.strictEqual(nudge.triggerNow(), false, 'the second one is blocked by the open tip');
        assert.strictEqual(showInfo.callCount, 1);
    });

    test('shows one tip and skips further ticks while it is still on screen', () => {
        nudge = create();

        // Simulates an idle machine: the interval keeps firing, the user is away.
        nudge.triggerNow();
        nudge.triggerNow();
        nudge.triggerNow();

        assert.strictEqual(showInfo.callCount, 1, 'only one toast may be on screen');
        assert.strictEqual(bar.notify.callCount, 1, 'the squirrel should not pulse for skipped ticks');
    });

    test('shows the next tip once the visible one is dismissed', async () => {
        nudge = create();

        nudge.triggerNow();
        assert.strictEqual(showInfo.callCount, 1);

        toasts[0].resolve(undefined); // user dismisses the toast
        await flush();

        nudge.triggerNow();
        assert.strictEqual(showInfo.callCount, 2, 'a dismissed tip frees the slot for the next one');
    });

    test('a skipped tick does not consume a tip from the queue', async () => {
        // Math.random() = 0 makes the Fisher-Yates shuffle deterministic:
        // items [Search, Search Keyword Filters, Tags, Export] become
        // [Search Keyword Filters, Tags, Export, Search], and pop() serves
        // Search → Export → Tags → Search Keyword Filters.
        sandbox.stub(Math, 'random').returns(0);
        nudge = create();

        nudge.triggerNow();
        assert.strictEqual(toasts[0].message, tipMessage('Search'));

        // Two ticks while the first toast is open — they must not eat tips.
        nudge.triggerNow();
        nudge.triggerNow();
        assert.strictEqual(showInfo.callCount, 1);

        toasts[0].resolve(undefined);
        await flush();

        nudge.triggerNow();
        assert.strictEqual(
            toasts[1].message,
            tipMessage('Export'),
            'the tip after the visible one must follow it',
        );
    });

    test('a rejected notification does not silence the nudge for the session', async () => {
        nudge = create();

        nudge.triggerNow();
        assert.strictEqual(showInfo.callCount, 1);

        toasts[0].reject(new Error('notification host unavailable'));
        await flush();

        nudge.triggerNow();
        assert.strictEqual(showInfo.callCount, 2);
    });

    test('"Don\'t show again" disposes the nudge', async () => {
        nudge = create();

        nudge.triggerNow();
        toasts[0].resolve("Don't show again");
        await flush();

        nudge.triggerNow();
        assert.strictEqual(showInfo.callCount, 1, 'a disposed nudge must not show more tips');
    });

    test('a missing guide falls back to the built-in tips and reshuffles once they run out', async () => {
        // No `extensionPath` on purpose: it is derived from the guide path.
        nudge = new DidYouKnowNudge(
            bar as unknown as BrandingStatusBarItem,
            path.join(tmpDir, 'nowhere', 'docs', 'user-guide.md'),
        );

        const shown: string[] = [];
        for (let i = 0; i < BUILT_IN_TIPS.length + 1; i++) {
            nudge.triggerNow();
            assert.strictEqual(toasts.length, i + 1, `tick ${i + 1} must open a toast`);
            shown.push(toasts[i].message);
            toasts[i].resolve(undefined);
            await flush();
        }

        assert.deepStrictEqual(
            shown.slice(0, BUILT_IN_TIPS.length).map(tipOf).sort(),
            [...BUILT_IN_TIPS].sort(),
            'the fallback round must serve every built-in tip exactly once',
        );
        assert.ok(
            BUILT_IN_TIPS.includes(tipOf(shown[BUILT_IN_TIPS.length])),
            'once the queue is empty the round starts over',
        );
    });

    test('an H3 before the first H2 is shown without a parent prefix', async () => {
        const orphanGuide = path.join(tmpDir, 'docs', 'orphan-guide.md');
        fs.writeFileSync(
            orphanGuide,
            ['# Guide', '', '### Orphan Tip', '', 'Text.', '', '## Search', '', 'Text.', ''].join('\n'),
            'utf-8',
        );
        nudge = new DidYouKnowNudge(bar as unknown as BrandingStatusBarItem, orphanGuide, tmpDir);

        nudge.triggerNow();
        toasts[0].resolve(undefined);
        await flush();
        nudge.triggerNow();

        assert.deepStrictEqual(
            [tipOf(toasts[0].message), tipOf(toasts[1].message)].sort(),
            ['Orphan Tip', 'Search'],
        );
    });

    test('an interval of 0 ("off") schedules no timer at all', () => {
        const clock = sandbox.useFakeTimers();
        configGet.callsFake(() => 0);

        nudge = create();

        assert.strictEqual(clock.countTimers(), 0, 'a disabled nudge must not wake up');
    });

    test('a positive interval catches up, then keeps ticking by itself', () => {
        const clock = sandbox.useFakeTimers();
        configGet.callsFake(() => 30);

        nudge = create();
        assert.strictEqual(clock.countTimers(), 1, 'one pending catch-up timer');

        clock.tick(10_000); // the short catch-up delay after activation
        assert.strictEqual(showInfo.callCount, 1, 'the first tip arrives shortly after start');

        clock.tick(30_000); // the steady interval
        assert.strictEqual(showInfo.callCount, 1, 'the next tick is skipped while the tip is still open');
        assert.strictEqual(clock.countTimers(), 1, 'the steady interval stays armed');
    });

    test('"Open User Guide" opens the guide source at the tip line and its preview', async () => {
        sandbox.stub(Math, 'random').returns(0); // deterministic queue: "Search" first
        const editor = {
            selection: undefined as unknown as vscode.Selection,
            revealRange: sinon.spy(),
        };
        const doc = { uri: vscode.Uri.file(guidePath) };
        const openDoc = sandbox.stub(vscode.workspace, 'openTextDocument').resolves(doc as never);
        const showDoc = sandbox.stub(vscode.window, 'showTextDocument').resolves(editor as never);
        const executeCommand = sandbox.stub(vscode.commands, 'executeCommand').resolves(undefined as never);

        nudge = create();
        nudge.triggerNow();
        toasts[0].resolve('Open User Guide');
        await flush();
        await flush();

        assert.strictEqual(openDoc.callCount, 1);
        const uri = openDoc.firstCall.args[0] as vscode.Uri;
        // `Uri.file()` normalises the drive letter to lower case on Windows.
        assert.strictEqual(
            uri.fsPath.toLowerCase(),
            path.join(tmpDir, 'docs', 'user-guide.md').toLowerCase(),
        );

        assert.strictEqual(showDoc.callCount, 1, 'the source file is revealed, not just the preview');
        // `## Search` is the 7th line of the fixture (0-based line 6).
        assert.strictEqual(editor.selection.active.line, 6, 'the cursor lands on the tip heading');
        assert.strictEqual(editor.revealRange.callCount, 1);

        assert.deepStrictEqual(executeCommand.firstCall.args, ['markdown.showPreview', uri]);
    });
});
