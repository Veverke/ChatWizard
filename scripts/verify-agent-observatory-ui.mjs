#!/usr/bin/env node
/**
 * scripts/verify-agent-observatory-ui.mjs
 *
 * Executes the **Phase 4, Phase 5, Phase 6, Phase 7 and Phase 8 manual steps** of
 * `docs/chat-wizard/planned/priority/work-plan-agent-observatory-mvp.md` as
 * repeatable, observable checks — without a hand-driven VS Code window.
 *
 * How it works (and what it deliberately does not fake):
 *   • the page is the **production** `renderWorkspaceShell()` document — real
 *     nav markup, real `WORKSPACE_SCRIPT`, real `agentDashboardCss()`;
 *   • the Agents section is the **production** `AgentDashboardView` rendering a
 *     **production** `DemoAgentSource` snapshot through the real engine
 *     (`mergeAgentScopes` → `buildAgentSnapshot` → `applyFilter` → `renderGrid`);
 *   • the panel is emulated only in its *transport*: the same pure reducers
 *     (`navigateTo` / `toggleGroup` / `serializeWorkspaceState`) and the same
 *     rendered payload the real `ChatWizardWorkspacePanel` posts — the real
 *     panel itself is already exercised by `test/e2e/workspaceShell.e2e.test.ts`
 *     and `test/e2e/agentDashboard.e2e.test.ts` in the extension host;
 *   • the webview document is loaded in Chromium (Chrome or Edge, headless)
 *     through the DevTools protocol, so layout, CSS variables, `ResizeObserver`,
 *     native `title` tooltips, `:focus-visible`, arrow-key handling and real
 *     hit-testing all run in a browser engine — not in a DOM stub.
 *
 * It writes a JSON + Markdown report and PNG screenshots, so the evidence can
 * be attached to the work plan instead of being asserted in prose. With
 * `--keep-html` it also dumps the *live* DOM beside each screenshot, so the
 * artefact pairs are named after the check that produced them
 * (`phase5-step2-completed-12.png` / `.html`) instead of random temp copies.
 *
 * Usage:
 *   npm run compile                       # `out/` must be current
 *   node scripts/verify-agent-observatory-ui.mjs [--out <dir>] [--keep-html]
 *   npm run verify:agent-ui:evidence      # both of the above, into `.verify-out`
 *
 * Exit code 0 = every check passed. A browser is required; when none is found
 * the script exits 0 with an explicit "not run" line (never a silent pass).
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** One compiled module from `out/`. */
function fromOut(relative) {
    return require(path.join(REPO_ROOT, 'out', relative));
}

const { AgentDashboardView } = fromOut('src/agents/agentDashboardView.js');
const { sessionAgentDetailsProvider } = fromOut('src/agents/agentDetailsProvider.js');
const { DRAWER_VIEW_CHANGED_NOTICE } = fromOut('src/agents/agentDrawerState.js');
const { buildAgentSnapshot, applyAcknowledgement } = fromOut('src/agents/agentRegistry.js');
const { mergeAgentScopes } = fromOut('src/agents/sources/agentSource.js');
const { DemoAgentSource } = fromOut('src/agents/sources/demoAgentSource.js');
const { densityForWidth } = fromOut('src/agents/agentCardRenderer.js');
const { applyFilter } = fromOut('src/agents/agentFilterEngine.js');
const { summarise } = fromOut('src/agents/agentSummaryModel.js');
const { summaryText } = fromOut('src/agents/agentSummaryStrip.js');
const {
    createWorkspaceState,
    navigateTo,
    serializeWorkspaceState,
    toggleGroup,
} = fromOut('src/workspace/workspaceNavigation.js');
const { buildWorkspaceViewModel, renderWorkspaceShell } = fromOut('src/workspace/workspaceShellRenderer.js');
const { chatsProxyFor, CHATS_ROUTE_PROXIES } = fromOut('src/workspace/chatsWorkspace.js');
const { routeKey } = fromOut('src/workspace/workspaceRouter.js');

const NOW = new Date('2026-12-13T12:00:00.000Z');
const NOW_ISO = NOW.toISOString();

/* ── Tiny framework ───────────────────────────────────────────────────────── */

const results = [];

function record(id, phase, title, ok, detail) {
    results.push({ id, phase, title, ok, detail });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${phase}/${id} — ${title}${detail && !ok ? `\n        ${detail}` : ''}`);
}

function assert(condition, message) {
    if (!condition) { throw new Error(message); }
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(`${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
    }
}

function assertIncludes(haystack, needle, message) {
    if (typeof haystack !== 'string' || !haystack.includes(needle)) {
        throw new Error(`${message} (looked for ${JSON.stringify(needle)} in ${JSON.stringify(String(haystack).slice(0, 240))})`);
    }
}

/* ── Scene: the production snapshot, controller and panel transport ───────── */

function createScene({ completedCount = 12, liveCount = 27, viewState } = {}) {
    const source = new DemoAgentSource({
        getConfig: () => ({ enabled: true, liveCount, completedCount }),
        now: () => NOW,
        anchor: () => NOW,
    });
    let snapshot = buildAgentSnapshot(mergeAgentScopes([source.collect({ now: NOW })]), NOW_ISO, 1, []);

    const refreshes = [];
    const commands = [];
    const viewStateSaves = [];
    const logs = [];
    const listeners = new Set();
    const acknowledged = new Set();
    let failNextRefresh = null;
    /** Phase 8: the drawer's clock (a tick moves it without a data read). */
    const clock = { now: NOW };
    /** Phase 8: sessions whose source record is "pruned" (the log store throws). */
    const pruned = new Set();
    const detailReads = [];

    /** A deterministic DEMO event slice, at the times a drawer wants to show. */
    function demoEvents(fromIso) {
        const from = Date.parse(fromIso) || NOW.getTime();
        const at = (minutes) => new Date(from + minutes * 60_000).toISOString();
        return [
            {
                id: 'demo-tool-1', timestamp: at(2), tool: 'copilot', type: 'toolCall',
                toolName: 'readFile', arguments: { file_path: 'src/agents/agentRegistry.ts' },
                success: true, durationMs: 1_200,
            },
            {
                id: 'demo-cmd-1', timestamp: at(4), tool: 'copilot', type: 'command',
                commandText: 'npm run test:fast', exitCode: 0, shell: 'pwsh',
            },
            {
                id: 'demo-tool-2', timestamp: at(6), tool: 'copilot', type: 'toolCall',
                toolName: 'readFile', arguments: { file_path: 'src/agents/agentRegistry.ts' },
                success: true, durationMs: 800,
            },
            {
                id: 'demo-err-1', timestamp: at(7), tool: 'copilot', type: 'error',
                message: 'Command failed: npm run test:perf (exit 1)', severity: 'error',
            },
            {
                id: 'demo-step-1', timestamp: at(8), tool: 'copilot', type: 'plannerStep',
                description: 'Read the registry', stepType: 'execute', status: 'completed',
            },
            {
                id: 'demo-step-2', timestamp: at(9), tool: 'copilot', type: 'plannerStep',
                description: 'Add the drawer state machine', stepType: 'execute', status: 'in-progress',
            },
        ];
    }

    const detailLog = {
        getEvents(filter) {
            detailReads.push(filter);
            if (pruned.has(filter.sessionId)) { throw new Error('source record pruned'); }
            return demoEvents(filter.from);
        },
    };

    const readModel = {
        getSnapshot: () => snapshot,
        onDidChange: (listener) => {
            listeners.add(listener);
            return { dispose: () => listeners.delete(listener) };
        },
        refresh: (reason) => {
            refreshes.push(reason);
            if (failNextRefresh) {
                const message = failNextRefresh;
                failNextRefresh = null;
                return Promise.reject(new Error(message));
            }
            // Phase 7: the next collect reports what the acknowledgement store
            // holds, exactly like `SessionAgentSource`'s read-time join.
            for (const id of acknowledged) { snapshot = applyAcknowledgement(snapshot, id, true); }
            return Promise.resolve(snapshot);
        },
    };

    /** Phase 8: the drawer's provider — real class, DEMO event slice. */
    const details = sessionAgentDetailsProvider({
        readModel,
        logSource: detailLog,
        eventLimit: () => 50,
        now: () => clock.now,
        log: (line) => { logs.push(line); },
    });

    const agents = new AgentDashboardView({
        readModel,
        maxCards: () => 500,
        loadViewState: () => viewState,
        saveViewState: (state) => { viewStateSaves.push(state); },
        acknowledgements: {
            acknowledge: (id) => { acknowledged.add(id); },
            unacknowledge: (id) => { acknowledged.delete(id); },
        },
        // Phase 8: the drawer's real provider, reading a deterministic DEMO slice
        // (the demo source is synthetic, so its events are too — `DEMO` is shown).
        details,
        eventLimit: () => 50,
        executeCommand: (command, ...args) => { commands.push([command, ...args]); return Promise.resolve(); },
        now: () => clock.now,
        log: (line) => { logs.push(line); },
    });

    let state = createWorkspaceState({ defaultSection: 'agents' });
    const posts = [];
    const intents = [];

    function shellContext() {
        const onAgents = state.route.section === 'agents';
        return {
            agentsEnabled: true,
            agentsSectionHtml: onAgents ? agents.renderSection() : undefined,
        };
    }

    function postNavigation() {
        const view = buildWorkspaceViewModel(state, shellContext());
        posts.push({
            type: 'navigation',
            route: { section: state.route.section, sub: state.route.sub },
            navHtml: view.navHtml,
            mainHtml: view.mainHtml,
            announcement: view.announcement,
            agents: { enabled: true },
            snapshot: state.route.section === 'agents' ? agents.snapshotPost() : null,
        });
    }

    const unsubscribe = agents.onDidChange(() => postNavigation());

    /**
     * Phase 9: one tick, posted exactly the way `ChatWizardWorkspacePanel` posts
     * it — a `patch` becomes an `agentsTick` message, a `rebuild` re-posts the
     * navigation payload, and an `idle` post nothing at all.
     */
    function tick() {
        const outcome = agents.tick();
        if (!outcome || outcome.kind === 'idle') { return 'idle'; }
        if (outcome.kind === 'rebuild') {
            postNavigation();
            return 'rebuild';
        }
        posts.push({
            type: 'agentsTick',
            mode: outcome.frame.mode,
            density: outcome.frame.density,
            generation: outcome.frame.generation,
            cards: outcome.frame.cards,
            drawer: outcome.frame.drawer,
        });
        return 'patch';
    }

    function syncAgentsSection() {
        const onAgents = state.route.section === 'agents';
        if (onAgents) { agents.setRoute(String(state.route.sub)); }
        agents.setVisible(onAgents);
    }

    /** The message facade of `ChatWizardWorkspacePanel`, using the same reducers. */
    function handle(message) {
        if (message === null || typeof message !== 'object' || Array.isArray(message)) { return 'ignored'; }
        intents.push(message);
        if (state.route.section === 'agents' && agents.handleMessage(message)) {
            // `AgentDashboardView` notifies on mode/density change, and the panel
            // subscription above re-posts — exactly like production.
            return String(message.type);
        }
        switch (message.type) {
            case 'ready':
                postNavigation();
                return 'ready';
            case 'navigate':
                state = navigateTo(state, { section: message.section, sub: message.sub }, { defaultSection: 'agents' });
                syncAgentsSection();
                postNavigation();
                return 'navigate';
            case 'toggleGroup': {
                const next = toggleGroup(state, message.id);
                if (next !== state) { state = next; }
                postNavigation();
                return 'toggleGroup';
            }
            case 'openChatsFeature': {
                const proxy = chatsProxyFor(String(message.sub));
                if (proxy && proxy.command) { commands.push([proxy.command]); }
                return 'openChatsFeature';
            }
            default:
                return 'ignored';
        }
    }

    return {
        get state() { return state; },
        setState(next) { state = next; },
        get snapshot() { return snapshot; },
        setSnapshot(next) { snapshot = next; },
        failNextRefresh(message) { failNextRefresh = message; },
        clock,
        detailReads,
        pruneSession(sessionId) { pruned.add(sessionId); },
        details,
        agents,
        readModel,
        listeners,
        posts,
        intents,
        commands,
        refreshes,
        viewStateSaves,
        logs,
        handle,
        postNavigation,
        tick,
        syncAgentsSection,
        dispose() { unsubscribe.dispose(); agents.dispose(); details.dispose(); },
        lastPost() { return posts[posts.length - 1]; },
        shellHtml() { return renderWorkspaceShell({ state, context: shellContext() }); },
    };
}

/* ── Browser / DevTools plumbing (no dependency) ──────────────────────────── */

const BROWSER_CANDIDATES = [
    process.env.CW_BROWSER_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

function findBrowser() {
    for (const candidate of BROWSER_CANDIDATES) {
        try {
            if (fs.existsSync(candidate)) { return candidate; }
        } catch { /* keep looking */ }
    }
    return undefined;
}

function httpJson(port, pathname) {
    return new Promise((resolve, reject) => {
        const request = http.get({ host: '127.0.0.1', port, path: pathname }, (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => { body += chunk; });
            response.on('end', () => {
                try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
            });
        });
        request.on('error', reject);
        request.setTimeout(5000, () => request.destroy(new Error('devtools HTTP timeout')));
    });
}

async function waitForDevToolsPort(profileDir, timeoutMs = 20000) {
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            const [port] = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
            if (port && Number(port) > 0) { return Number(port); }
        } catch { /* not written yet */ }
        if (Date.now() > deadline) { throw new Error(`Chromium did not publish ${portFile}`); }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
}

class CdpConnection {
    static async open(url) {
        const connection = new CdpConnection(url);
        await connection._opened;
        return connection;
    }

    constructor(url) {
        this._nextId = 1;
        this._pending = new Map();
        this._handlers = new Map();
        this._socket = new WebSocket(url);
        this._opened = new Promise((resolve, reject) => {
            this._socket.addEventListener('open', () => resolve(), { once: true });
            this._socket.addEventListener('error', () => reject(new Error(`could not connect to ${url}`)), { once: true });
        });
        this._socket.addEventListener('message', (event) => {
            const message = JSON.parse(String(event.data));
            if (message.id !== undefined) {
                const pending = this._pending.get(message.id);
                if (!pending) { return; }
                this._pending.delete(message.id);
                if (message.error) { pending.reject(new Error(`${pending.method}: ${message.error.message}`)); }
                else { pending.resolve(message.result); }
                return;
            }
            for (const handler of this._handlers.get(message.method) ?? []) { handler(message.params); }
        });
    }

    send(method, params = {}) {
        const id = this._nextId++;
        return new Promise((resolve, reject) => {
            this._pending.set(id, { resolve, reject, method });
            this._socket.send(JSON.stringify({ id, method, params }));
        });
    }

    on(method, handler) {
        const handlers = this._handlers.get(method) ?? [];
        handlers.push(handler);
        this._handlers.set(method, handlers);
    }

    once(method, timeoutMs = 20000) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`timed out waiting for ${method}`)), timeoutMs);
            const handler = (params) => {
                clearTimeout(timer);
                const handlers = this._handlers.get(method) ?? [];
                this._handlers.set(method, handlers.filter((entry) => entry !== handler));
                resolve(params);
            };
            this.on(method, handler);
        });
    }

    close() {
        try { this._socket.close(); } catch { /* already gone */ }
    }
}

/** The page under test: evaluate, screenshot, resize, and real key/mouse input. */
class Page {
    constructor(connection) {
        this._cdp = connection;
    }

    async evaluate(expression, { awaitPromise = false } = {}) {
        const result = await this._cdp.send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise,
            userGesture: true,
        });
        if (result.exceptionDetails) {
            const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
            throw new Error(`page evaluation failed: ${detail}`);
        }
        return result.result?.value;
    }

    async settle() {
        await this.evaluate('new Promise(function (resolve) { requestAnimationFrame(function () { setTimeout(resolve, 0); }); })', { awaitPromise: true });
    }

    async load(htmlPath) {
        const loaded = this._cdp.once('Page.loadEventFired');
        await this._cdp.send('Page.navigate', { url: pathToFileURL(htmlPath).href });
        await loaded;
        await this.settle();
    }

    async setViewport(width, height = 900) {
        await this._cdp.send('Emulation.setDeviceMetricsOverride', {
            width, height, deviceScaleFactor: 1, mobile: false,
        });
        await this.settle();
    }

    async screenshot(file) {
        const shot = await this._cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
        fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    }

    async pressKey(key, code, keyCode) {
        await this._cdp.send('Input.dispatchKeyEvent', {
            type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
        });
        await this._cdp.send('Input.dispatchKeyEvent', {
            type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
        });
        await this.evaluate('new Promise(function (resolve) { setTimeout(resolve, 10); })', { awaitPromise: true });
    }

    /** A real mouse click on the centre of the first element matching `selector`. */
    async clickSelector(selector) {
        const box = await this.evaluate(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) { return null; }
            el.scrollIntoView({ block: 'center' });
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        assert(box, `no element matches ${selector}`);
        for (const type of ['mousePressed', 'mouseReleased']) {
            await this._cdp.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
        }
        await this.evaluate('new Promise(function (resolve) { setTimeout(resolve, 10); })', { awaitPromise: true });
    }

    close() { this._cdp.close(); }
}

async function launchBrowser(browserPath) {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-ui-verify-'));
    const child = spawn(browserPath, [
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--force-device-scale-factor=1',
        '--window-size=1280,900',
        'about:blank',
    ], { stdio: 'ignore' });

    const port = await waitForDevToolsPort(profileDir);
    const targets = await httpJson(port, '/json/list');
    const target = targets.find((entry) => entry.type === 'page');
    if (!target?.webSocketDebuggerUrl) {
        child.kill();
        throw new Error('Chromium exposed no page target');
    }
    const connection = await CdpConnection.open(target.webSocketDebuggerUrl);
    await connection.send('Page.enable');
    await connection.send('Runtime.enable');
    return {
        page: new Page(connection),
        async close() {
            connection.close();
            child.kill();
            await new Promise((resolve) => setTimeout(resolve, 200));
            try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* handles */ }
        },
    };
}

/* ── Page fixtures: the VS Code seams (API shim + theme variables) ────────── */

/** Only `acquireVsCodeApi` is replaced — everything else is the shipped document. */
const VSCODE_API_SHIM = `<script>
window.__cwOutbox = [];
window.__cwState = undefined;
window.acquireVsCodeApi = function () {
    return {
        postMessage: function (message) { window.__cwOutbox.push(JSON.parse(JSON.stringify(message))); },
        getState: function () { return window.__cwState; },
        setState: function (state) { window.__cwState = state; }
    };
};
</script>`;

function withVsCodeShim(html) {
    return html.replace('</head>', `${VSCODE_API_SHIM}</head>`);
}

const THEME_VARIABLES = {
    dark: {
        '--vscode-editor-background': '#1e1e1e',
        '--vscode-editor-foreground': '#cccccc',
        '--vscode-focusBorder': '#007fd4',
        '--vscode-errorForeground': '#f14c4c',
        '--vscode-editorWarning-foreground': '#cca700',
        '--vscode-testing-iconPassed': '#73c991',
        '--vscode-font-family': 'Segoe UI, sans-serif',
        '--vscode-font-size': '13px',
        '--vscode-editor-font-family': 'Consolas, monospace',
    },
    light: {
        '--vscode-editor-background': '#ffffff',
        '--vscode-editor-foreground': '#333333',
        '--vscode-focusBorder': '#0090f1',
        '--vscode-errorForeground': '#a1260d',
        '--vscode-editorWarning-foreground': '#bf8803',
        '--vscode-testing-iconPassed': '#388a34',
        '--vscode-font-family': 'Segoe UI, sans-serif',
        '--vscode-font-size': '13px',
        '--vscode-editor-font-family': 'Consolas, monospace',
    },
    /**
     * The colour-blind / greyscale / high-contrast simulation of manual step 4:
     * **every semantic colour resolves to the same grey**, so the only remaining
     * cue is the mark's shape. If two statuses or outcomes collapse into one
     * shape, this theme makes them indistinguishable — which is exactly the
     * regression the step exists to catch.
     */
    greyscale: {
        '--vscode-editor-background': '#1f1f1f',
        '--vscode-editor-foreground': '#e0e0e0',
        '--vscode-focusBorder': '#808080',
        '--vscode-errorForeground': '#808080',
        '--vscode-editorWarning-foreground': '#808080',
        '--vscode-testing-iconPassed': '#808080',
        '--vscode-font-family': 'Segoe UI, sans-serif',
        '--vscode-font-size': '13px',
        '--vscode-editor-font-family': 'Consolas, monospace',
        '--cw-accent': '#808080',
        '--cw-text-muted': '#808080',
        '--cw-border': 'rgba(128,128,128,0.2)',
        '--cw-border-strong': 'rgba(128,128,128,0.4)',
    },
};

const THEME_BODY_CLASS = {
    dark: 'vscode-dark',
    light: 'vscode-light',
    greyscale: 'vscode-high-contrast',
};

/** What the workbench does: a theme class on `body` plus the `--vscode-*` vars. */
async function applyTheme(page, kind) {
    const vars = THEME_VARIABLES[kind];
    const css = `:root{${Object.entries(vars).map(([name, value]) => `${name}:${value};`).join('')}}`;
    await page.evaluate(`(() => {
        document.body.className = ${JSON.stringify(THEME_BODY_CLASS[kind] ?? 'vscode-dark')};
        // The --cw-* tokens are declared on body.vscode-*, so they must be set on
        // the body itself; a :root rule would only be inherited and lose the cascade.
        for (const [name, value] of Object.entries(${JSON.stringify(vars)})) {
            document.documentElement.style.setProperty(name, value);
            document.body.style.setProperty(name, value);
        }
        let style = document.getElementById('cw-vscode-vars');
        if (!style) {
            style = document.createElement('style');
            style.id = 'cw-vscode-vars';
            document.head.appendChild(style);
        }
        style.textContent = ${JSON.stringify(css)};
    })()`);
    await page.settle();
}

/**
 * Drain the webview's posted intents into the panel emulator and post back the
 * payloads it renders — the same two-way round trip the real panel performs.
 */
async function pump(page, scene, pumpState) {
    for (let round = 0; round < 25; round++) {
        const messages = (await page.evaluate('window.__cwOutbox.splice(0)')) ?? [];
        for (const message of messages) { scene.handle(message); }

        let posted = 0;
        while (pumpState.posted < scene.posts.length) {
            const payload = scene.posts[pumpState.posted++];
            await page.evaluate(`window.postMessage(JSON.parse(${JSON.stringify(JSON.stringify(payload))}), '*')`);
            posted++;
        }
        await page.evaluate('new Promise(function (resolve) { setTimeout(resolve, 0); })', { awaitPromise: true });

        const pending = await page.evaluate('window.__cwOutbox.length');
        if (messages.length === 0 && posted === 0 && !pending) { return; }
    }
    throw new Error('the webview kept posting messages after 25 rounds');
}

/** Write the scene's document, load it, and settle the first payload. */
async function openScene(browser, scene, options = {}) {
    const { width = 1280, height = 900, theme = 'dark', name = 'scene', tempDir } = options;
    const file = path.join(tempDir, `${name}.html`);
    fs.writeFileSync(file, withVsCodeShim(scene.shellHtml()), 'utf8');
    const page = browser.page;
    await page.setViewport(width, height);
    await page.load(file);
    const pumpState = { posted: 0 };
    await pump(page, scene, pumpState);
    await applyTheme(page, theme);
    return { page, pumpState, file };
}

/** One DOM snapshot, as JSON, so assertions stay in Node. */
async function dom(page) {
    return page.evaluate(`(() => {
        const main = document.getElementById('cw-main');
        const nav = document.getElementById('cw-nav');
        const grid = main && main.querySelector('.cw-agent-grid');
        const cards = Array.from(main ? main.querySelectorAll('.cw-agent-card') : []);
        const style = (el) => (el ? getComputedStyle(el) : null);
        const text = (el) => (el ? (el.textContent || '').trim() : '');
        const meta = (el, name) => (el ? (el.getAttribute(name) || '') : '');
        const active = document.activeElement;
        const activeEntry = document.querySelector('.cw-nav-entry[aria-current="page"]');
        const state = main && main.querySelector('.cw-agent-grid');
        return {
            innerWidth: window.innerWidth,
            bodyScrollWidth: document.body.scrollWidth,
            documentScrollWidth: document.documentElement.scrollWidth,
            navWidth: nav ? nav.getBoundingClientRect().width : 0,
            mainClientWidth: main ? main.clientWidth : 0,
            mainScrollWidth: main ? main.scrollWidth : 0,
            mainScrollHeight: main ? main.scrollHeight : 0,
            mainClientHeight: main ? main.clientHeight : 0,
            route: main && main.querySelector('.cw-page') ? main.querySelector('.cw-page').getAttribute('data-route') : null,
            heading: text(document.getElementById('cw-page-heading')),
            subtitle: text(main && main.querySelector('.cw-page-subtitle')),
            announcement: text(document.getElementById('cw-status')),
            groups: Array.from(document.querySelectorAll('.cw-nav .cw-group')).map((group) => {
                const header = group.querySelector('[data-toggle-group]');
                const entries = group.querySelector('.cw-group-entries');
                return {
                    id: group.getAttribute('data-group'),
                    expanded: header ? header.getAttribute('aria-expanded') : null,
                    entriesHidden: entries ? entries.hasAttribute('hidden') : null,
                    entryCount: group.querySelectorAll('.cw-nav-entry').length,
                };
            }),
            activeEntry: activeEntry ? { section: activeEntry.getAttribute('data-section'), sub: activeEntry.getAttribute('data-sub') } : null,
            modeTabs: Array.from(main ? main.querySelectorAll('[role="tab"]') : []).map((tab) => ({
                mode: tab.getAttribute('data-agent-mode'),
                selected: tab.getAttribute('aria-selected'),
                tabIndex: tab.getAttribute('tabindex'),
                label: text(tab),
            })),
            density: state ? state.getAttribute('data-density') : null,
            mode: state ? state.getAttribute('data-mode') : null,
            cardCount: cards.length,
            cardWidth: cards.length > 0 ? cards[0].getBoundingClientRect().width : 0,
            liveCards: main ? main.querySelectorAll('.cw-agent-card-live').length : 0,
            completedCards: main ? main.querySelectorAll('.cw-agent-card-completed').length : 0,
            demoBadges: main ? main.querySelectorAll('.cw-badge-demo').length : 0,
            stateTitle: text(main && main.querySelector('.cw-agents-state-title')),
            stateText: text(main && main.querySelector('.cw-agents-state-text')),
            retryButtons: main ? main.querySelectorAll('[data-agents-retry]').length : 0,
            frameNote: text(main && main.querySelector('.cw-grid-note')),
            filter: (() => {
                const bar = main && main.querySelector('.cw-filter-bar');
                if (!bar) { return null; }
                const result = bar.querySelector('.cw-filter-result');
                const active = bar.querySelector('.cw-filter-active-text');
                const problematic = bar.querySelector('[data-filter-problematic]');
                const conversations = bar.querySelector('[data-filter-conversations]');
                return {
                    mode: bar.getAttribute('data-filter-mode'),
                    count: result ? (result.getAttribute('data-filter-count') || '') : '',
                    matching: result ? Number(result.getAttribute('data-filter-matching') || 0) : 0,
                    total: result ? Number(result.getAttribute('data-filter-total') || 0) : 0,
                    summary: active ? (active.getAttribute('data-filter-summary') || '') : '',
                    clearVisible: !!bar.querySelector('[data-filter-clear]'),
                    stale: text(bar.querySelector('.cw-filter-stale')),
                    groups: Array.from(bar.querySelectorAll('.cw-filter-group')).map((group) => text(group)),
                    sessions: Array.from(bar.querySelectorAll('[data-filter-session]')).map((entry) => entry.getAttribute('data-filter-session')),
                    pressedStatuses: Array.from(bar.querySelectorAll('[data-filter-status][aria-pressed="true"]'))
                        .map((chip) => chip.getAttribute('data-filter-status')),
                    problematic: problematic ? problematic.getAttribute('aria-pressed') : null,
                    problematicTitle: problematic ? (problematic.getAttribute('title') || '') : '',
                    conversations: conversations ? conversations.getAttribute('aria-pressed') : null,
                    goalValue: (() => {
                        const goal = bar.querySelector('[data-filter-input="goal"]');
                        return goal ? goal.value : null;
                    })(),
                };
            })(),
            acknowledgeButtons: main
                ? Array.from(main.querySelectorAll('[data-ack-id]')).map((button) => ({
                    id: button.getAttribute('data-ack-id'),
                    acknowledged: button.getAttribute('data-ack-acknowledged'),
                    label: text(button),
                }))
                : [],
            onDensity: cards.length > 0 ? cards[0].getAttribute('data-density') : null,
            regions: cards.length > 0
                ? [cards[0], ...Array.from(cards[0].querySelectorAll('[data-region]'))]
                    .filter((el) => el.getAttribute('data-region'))
                    .map((el) => ({
                        region: el.getAttribute('data-region'),
                        title: el.getAttribute('title') || '',
                        ariaLabel: el.getAttribute('aria-label') || '',
                    }))
                    .filter((entry, index, all) => all.findIndex((other) => other.region === entry.region) === index)
                : [],
            drawer: (() => {
                const drawer = main && main.querySelector('#cw-agent-drawer');
                if (!drawer) { return null; }
                const tabs = Array.from(drawer.querySelectorAll('[role="tab"]'));
                return {
                    id: drawer.getAttribute('data-drawer-id'),
                    layout: drawer.getAttribute('data-drawer-layout'),
                    returnFocus: drawer.getAttribute('data-drawer-return'),
                    width: drawer.getBoundingClientRect().width,
                    back: !!drawer.querySelector('[data-drawer-back]'),
                    close: !!drawer.querySelector('[data-drawer-close]'),
                    title: text(drawer.querySelector('[data-drawer-title]')),
                    selected: tabs.filter((tab) => tab.getAttribute('aria-selected') === 'true')
                        .map((tab) => tab.getAttribute('data-drawer-section')),
                    tabCount: tabs.length,
                    elapsed: text(drawer.querySelector('[data-drawer-elapsed]')),
                    status: meta(drawer.querySelector('[data-drawer-status]'), 'data-drawer-status'),
                    outcome: meta(drawer.querySelector('[data-drawer-outcome]'), 'data-drawer-outcome'),
                    session: text(drawer.querySelector('[data-drawer-session] code')),
                    evidence: text(drawer.querySelector('[data-drawer-evidence]')),
                    openSession: !!drawer.querySelector('[data-open-session]'),
                    acknowledge: Array.from(drawer.querySelectorAll('[data-ack-id]')).map((button) => ({
                        id: button.getAttribute('data-ack-id'),
                        acknowledged: button.getAttribute('data-ack-acknowledged'),
                        label: text(button),
                    })),
                    pruned: !!drawer.querySelector('[data-drawer-unavailable]'),
                    toolStatuses: Array.from(drawer.querySelectorAll('[data-tool-status]'))
                        .map((row) => row.getAttribute('data-tool-status')),
                    stepStates: Array.from(drawer.querySelectorAll('[data-step-state]'))
                        .map((row) => row.getAttribute('data-step-state')),
                    demo: !!drawer.querySelector('.cw-badge-demo'),
                    operation: text(drawer.querySelector('[data-drawer-operation]')),
                    stall: meta(drawer.querySelector('[data-drawer-stall]'), 'data-drawer-stall'),
                    tabTitles: Array.from(drawer.querySelectorAll('[data-region]')).map((el) => el.getAttribute('title') || ''),
                    activeElement: document.activeElement && drawer.contains(document.activeElement)
                        ? {
                            drawerSection: document.activeElement.getAttribute('data-drawer-section'),
                            drawerHeading: document.activeElement.getAttribute('data-drawer-heading'),
                            back: document.activeElement.hasAttribute('data-drawer-back'),
                            close: document.activeElement.hasAttribute('data-drawer-close'),
                        }
                        : null,
                };
            })(),
            activeCard: active && active.getAttribute ? active.getAttribute('data-card-id') : null,
            proxyButton: meta(main && main.querySelector('[data-open-chats]'), 'data-open-chats'),
            proxyNote: text(main && main.querySelector('.cw-note')),
            panelTitle: text(main && main.querySelector('.cw-panel-title')),
            summary: (() => {
                const strip = main && main.querySelector('.cw-summary-strip');
                if (!strip) { return null; }
                const ring = strip.querySelector('.cw-summary-ring');
                const rate = strip.querySelector('.cw-summary-rate');
                return {
                    mode: strip.getAttribute('data-summary-mode'),
                    text: strip.getAttribute('data-summary-text'),
                    blocks: Array.from(strip.querySelectorAll('[data-summary-block]')).map((block) => ({
                        name: block.getAttribute('data-summary-block'),
                        total: Number((block.querySelector('.cw-summary-number') || {}).textContent || 0),
                        chips: Array.from(block.querySelectorAll('.cw-summary-chip')).map((chip) => ({
                            count: Number(chip.getAttribute('data-chip-count') || 0),
                            text: text(chip.querySelector('.cw-summary-chip-text')),
                            hidden: chip.getAttribute('aria-hidden') === 'true',
                            className: chip.className,
                            shape: chip.getAttribute('data-shape'),
                            colour: style(chip).color,
                        })),
                    })),
                    markers: text(strip.querySelector('.cw-summary-markers')),
                    ring: ring ? {
                        text: text(ring.querySelector('.cw-summary-ring-text')),
                        progress: ring.getAttribute('data-progress'),
                        heuristic: ring.getAttribute('data-heuristic'),
                        shape: ring.getAttribute('data-shape'),
                    } : null,
                    rate: rate ? {
                        text: text(rate),
                        percent: rate.getAttribute('data-success-rate'),
                        known: rate.getAttribute('data-known-outcomes'),
                        title: rate.getAttribute('title'),
                    } : null,
                    cost: text(strip.querySelector('.cw-summary-cost')),
                    duration: text(strip.querySelector('.cw-summary-duration')),
                    acknowledged: text(strip.querySelector('.cw-summary-note')),
                };
            })(),
            legend: (() => {
                const legend = main && main.querySelector('.cw-legend');
                if (!legend) { return null; }
                return {
                    open: legend.hasAttribute('open'),
                    groups: Array.from(legend.querySelectorAll('[data-legend-group]'))
                        .map((group) => group.getAttribute('data-legend-group')),
                    entries: Array.from(legend.querySelectorAll('.cw-legend-entry')).map((entry) => {
                        const icon = entry.querySelector('.cw-legend-icon');
                        return {
                            label: text(entry.querySelector('.cw-legend-label')),
                            icon: text(icon),
                            shape: icon ? icon.getAttribute('data-shape') : null,
                            colour: icon ? style(icon).color : null,
                        };
                    }),
                    note: text(legend.querySelector('.cw-legend-note')),
                };
            })(),
            heuristicProgressCards: main ? main.querySelectorAll('.cw-progress-heuristic').length : 0,
            headerPosition: style(main && main.querySelector('.cw-agents-header'))?.position ?? null,
            activeTag: active ? active.tagName.toLowerCase() : null,
            activeOutlineWidth: active ? style(active).outlineWidth : null,
            activeFocusVisible: !!(active && active.matches && active.matches(':focus-visible')),
            bodyBackground: style(document.body).backgroundColor,
            bodyColor: style(document.body).color,
            cardBackground: cards.length > 0 ? style(cards[0]).backgroundColor : null,
            cards: cards.slice(0, 3).map((card) => ({
                title: meta(card, 'title'),
                ariaLabel: meta(card, 'aria-label'),
                sessionId: meta(card, 'data-session-id'),
                cardId: meta(card, 'data-card-id'),
                outcome: meta(card, 'data-outcome'),
                evidence: meta(card, 'data-evidence'),
                hasStatus: !!card.querySelector('.cw-status'),
                statusText: text(card.querySelector('.cw-status-text')),
                hasProgress: !!card.querySelector('.cw-progress'),
                progressText: text(card.querySelector('.cw-progress-text') || card.querySelector('.cw-progress')),
                elapsed: text(card.querySelector('.cw-elapsed') || card.querySelector('.cw-duration')),
                ended: text(card.querySelector('.cw-ended')),
                hasMeter: !!card.querySelector('.cw-meter'),
                goal: text(card.querySelector('.cw-goal')),
                hasResult: !!card.querySelector('.cw-result'),
                hasFilesChip: !!card.querySelector('.cw-chip-files'),
                outcomeBorder: card.querySelector('.cw-outcome') ? style(card.querySelector('.cw-outcome')).borderStyle : null,
                hasSparkline: !!card.querySelector('.cw-spark'),
                tabIndex: card.getAttribute('tabindex'),
                role: card.getAttribute('role'),
            })),
        };
    })()`);
}


/** Navigate the emulated panel to a route and let the page repaint. */
async function goTo(page, scene, pumpState, section, sub) {
    scene.handle({ type: 'navigate', section, sub });
    await pump(page, scene, pumpState);
    return dom(page);
}

/** Click a mode tab the way a user does (real hit-testing through CDP). */
async function clickMode(page, scene, pumpState, mode) {
    await page.clickSelector(`[role="tab"][data-agent-mode="${mode}"]`);
    await pump(page, scene, pumpState);
    return dom(page);
}

/** Resize, let the `ResizeObserver` post `setDensity`, and read the settled grid. */
async function resize(page, scene, pumpState, width, height = 900) {
    await page.setViewport(width, height);
    await pump(page, scene, pumpState);
    return dom(page);
}

/* ── Phase 7 helpers: filters, typing and acknowledgement ─────────────────── */

/** Click a filter control the way a user does, then settle the re-render. */
async function clickFilter(page, scene, pumpState, selector) {
    await page.clickSelector(selector);
    await pump(page, scene, pumpState);
    return dom(page);
}

/**
 * Type into the goal box: set the value and dispatch the same `input` event a
 * keyboard produces, wait out the 120 ms commit window, then settle.
 */
async function typeGoal(page, scene, pumpState, value) {
    await page.evaluate(`(() => {
        const input = document.querySelector('[data-filter-input="goal"]');
        if (!input) { return false; }
        input.focus();
        input.value = ${JSON.stringify(value)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
    })()`);
    await page.evaluate('new Promise(function (resolve) { setTimeout(resolve, 200); })', { awaitPromise: true });
    await pump(page, scene, pumpState);
    return dom(page);
}

/* ── Phase 4 checks (manual steps 1–5 and 7) ──────────────────────────────── */

const phase4Checks = [
    {
        id: 'step-1',
        title: 'Open Workspace → Agents/Live, both groups render, independent collapse, page never changes',
        async run({ page, scene, pumpState, shot }) {
            let view = await dom(page);
            assertEqual(view.groups.length, 2, 'two top-level groups');
            assertEqual(view.groups[0].id, 'agents', 'the Agents group is first');
            assertEqual(view.groups[1].id, 'chats', 'the Chats group is second');
            assert(view.groups.every((group) => group.expanded === 'true'), 'both groups start expanded');
            assertEqual(view.route, 'agents/live', 'the default route is agents/live');
            assertEqual(view.heading, 'Live Dashboard', 'the Live Dashboard heading');
            assertEqual(view.activeEntry?.section, 'agents', 'the active entry is in the Agents group');
            assertEqual(view.activeEntry?.sub, 'live', 'the active entry is Live');
            assertEqual(view.cardCount, 27, 'the demo source renders 27 live cards');
            await shot('phase4-step1-agents-live-dark');

            await page.clickSelector('[data-toggle-group="chats"]');
            await pump(page, scene, pumpState);
            view = await dom(page);
            assertEqual(view.groups[1].expanded, 'false', 'Chats is collapsed');
            assertEqual(view.groups[1].entriesHidden, true, 'the Chats entries are hidden');
            assertEqual(view.groups[0].expanded, 'true', 'Agents stays expanded');
            assertEqual(view.route, 'agents/live', 'collapsing Chats does not change the page');
            assertEqual(view.cardCount, 27, 'the main region keeps rendering');

            await page.clickSelector('[data-toggle-group="agents"]');
            await pump(page, scene, pumpState);
            view = await dom(page);
            assertEqual(view.groups[0].expanded, 'false', 'Agents is collapsed');
            assertEqual(view.route, 'agents/live', 'collapsing the active group keeps the page');
            assertEqual(view.cardCount, 27, 'the active page is still rendered');
            assertEqual(view.activeEntry?.sub, 'live', 'the active entry is still current');
            await shot('phase4-step1-both-groups-collapsed');

            await page.clickSelector('[data-toggle-group="agents"]');
            await pump(page, scene, pumpState);
            await page.clickSelector('[data-toggle-group="chats"]');
            await pump(page, scene, pumpState);
            view = await dom(page);
            assert(view.groups.every((group) => group.expanded === 'true'), 'both groups expand again');
            assertEqual(view.route, 'agents/live', 'expanding is not navigation');
        },
    },
    {
        id: 'step-2a',
        title: 'Every Chats entry routes to its declared page and renders the honest proxy',
        async run({ page, scene, pumpState, shot }) {
            for (const proxy of CHATS_ROUTE_PROXIES) {
                await page.clickSelector(`[data-section="chats"][data-sub="${proxy.route}"]`);
                await pump(page, scene, pumpState);
                const view = await dom(page);
                assertEqual(view.route, `chats/${proxy.route}`, `${proxy.route} is the active route`);
                assertEqual(view.heading, proxy.label, `${proxy.route} shows its label`);
                assertIncludes(view.proxyNote, proxy.command ? 'Proxy' : 'Today the Entities row',
                    `${proxy.route} states how it is served`);
                assertEqual(view.proxyButton, proxy.command ? proxy.route : '',
                    `${proxy.route} exposes an entry point iff one exists`);
                assertEqual(view.activeEntry?.section, 'chats', `${proxy.route} is highlighted in the Chats group`);
                assertEqual(view.activeEntry?.sub, proxy.route, `${proxy.route} is the current entry`);
            }
            const agentsView = await goTo(page, scene, pumpState, 'agents', 'live');
            assertEqual(agentsView.cardCount, 27, 'returning to Live still renders the grid');
            await shot('phase4-step2-chats-proxy');
        },
    },
    {
        id: 'step-2b',
        title: '“Open existing view” runs exactly the mapped command (and Entities runs none)',
        async run({ page, scene, pumpState }) {
            const ran = [];
            for (const proxy of CHATS_ROUTE_PROXIES) {
                await page.clickSelector(`[data-section="chats"][data-sub="${proxy.route}"]`);
                await pump(page, scene, pumpState);
                if (!proxy.command) {
                    const view = await dom(page);
                    assertEqual(view.proxyButton, '', `${proxy.route} offers no button`);
                    continue;
                }
                const before = scene.commands.length;
                await page.clickSelector(`[data-open-chats="${proxy.route}"]`);
                await pump(page, scene, pumpState);
                assertEqual(scene.commands.length, before + 1, `${proxy.route} dispatches one command`);
                assertEqual(scene.commands[before][0], proxy.command, `${proxy.route} maps to ${proxy.command}`);
                ran.push(proxy.command);
            }
            assertEqual(ran.length, CHATS_ROUTE_PROXIES.filter((proxy) => proxy.command).length,
                'every declared command ran exactly once');
        },
    },
    {
        id: 'step-5',
        title: '400 px: navigation stays usable, labels truncate, no horizontal scrollbar',
        async run({ page, scene, pumpState, shot }) {
            await goTo(page, scene, pumpState, 'agents', 'live');
            const view = await resize(page, scene, pumpState, 400, 800);
            assertEqual(view.innerWidth, 400, 'the viewport is 400 px');
            assert(view.navWidth >= 100 && view.navWidth <= 140, `the nav keeps a usable width (${view.navWidth}px)`);
            assert(view.documentScrollWidth <= view.innerWidth + 1,
                `the document does not scroll horizontally (${view.documentScrollWidth} > ${view.innerWidth})`);
            assert(view.mainScrollWidth <= view.mainClientWidth + 1,
                `the main region does not overflow (${view.mainScrollWidth} > ${view.mainClientWidth})`);
            const overflow = await page.evaluate('getComputedStyle(document.querySelector(".cw-entry-label")).textOverflow');
            assertEqual(overflow, 'ellipsis', 'entry labels truncate instead of pushing the layout');
            assert(view.cardCount > 0, 'the grid still renders at 400 px');
            await shot('phase4-step5-400px');
        },
    },
    {
        id: 'step-7a',
        title: 'Both themes: colours follow the theme class and the --vscode-* variables',
        async run({ page, scene, pumpState, shot }) {
            await goTo(page, scene, pumpState, 'agents', 'live');
            await applyTheme(page, 'dark');
            const dark = await dom(page);
            await shot('phase5-theme-dark');
            await applyTheme(page, 'light');
            const light = await dom(page);
            await shot('phase5-theme-light');

            assertEqual(dark.bodyBackground, 'rgb(30, 30, 30)', 'dark: the editor background token applies');
            assertEqual(light.bodyBackground, 'rgb(255, 255, 255)', 'light: the editor background token applies');
            assertEqual(dark.bodyColor, 'rgb(204, 204, 204)', 'dark: the foreground token applies');
            assertEqual(light.bodyColor, 'rgb(51, 51, 51)', 'light: the foreground token applies');
            assert(dark.cardBackground !== light.cardBackground,
                'the card surface follows the theme, not a hardcoded colour');
            assertEqual(dark.cardCount, light.cardCount, 'the grid is identical in both themes');
            await applyTheme(page, 'dark');
        },
    },
    {
        id: 'step-7b',
        title: 'Focus ring is visible; arrow keys move through a group and the mode tabs',
        async run({ page, scene, pumpState }) {
            await goTo(page, scene, pumpState, 'agents', 'live');
            await page.evaluate('document.activeElement && document.activeElement.blur()');
            await page.pressKey('Tab', 'Tab', 9);
            let view = await dom(page);
            assertEqual(view.activeTag, 'button', 'Tab focuses the first control');
            assertEqual(view.activeOutlineWidth, '2px', 'the focused control shows the 2 px focus ring');
            assert(view.activeFocusVisible, 'the ring is a :focus-visible ring (keyboard, not mouse)');

            const focusedGroup = await page.evaluate('document.activeElement && document.activeElement.closest(".cw-group") ? document.activeElement.closest(".cw-group").getAttribute("data-group") : null');
            assertEqual(focusedGroup, 'agents', 'focus starts in the first group');
            const before = await page.evaluate('document.activeElement.getAttribute("data-sub") || document.activeElement.getAttribute("data-toggle-group")');
            await page.pressKey('ArrowDown', 'ArrowDown', 40);
            const after = await page.evaluate('document.activeElement.getAttribute("data-sub") || document.activeElement.getAttribute("data-toggle-group")');
            assert(before !== after, `ArrowDown moves within the group (${before} → ${after})`);
            const movedGroup = await page.evaluate('document.activeElement.closest(".cw-group") ? document.activeElement.closest(".cw-group").getAttribute("data-group") : null');
            assertEqual(movedGroup, 'agents', 'ArrowDown stays inside the group');

            await page.evaluate('document.querySelector(\'[role="tab"][data-agent-mode="live"]\').focus()');
            await page.pressKey('ArrowRight', 'ArrowRight', 39);
            await pump(page, scene, pumpState);
            view = await dom(page);
            assertEqual(view.mode, 'completed', 'ArrowRight switches Live → Completed');
            assertEqual(view.modeTabs.find((tab) => tab.mode === 'completed').selected, 'true', 'the new tab is selected');
            const focusedMode = await page.evaluate(`(() => {
                const el = document.activeElement;
                return el && el.getAttribute('role') === 'tab' ? el.getAttribute('data-agent-mode') : null;
            })()`);
            assertEqual(focusedMode, 'completed', 'focus follows the mode switch (roving tabindex survives the re-render)');
            assertEqual(scene.refreshes.length, 0, 'a mode change never re-queries');

            // Focus stayed on the Completed tab, so ArrowLeft walks back to Live.
            await page.pressKey('ArrowLeft', 'ArrowLeft', 37);
            await pump(page, scene, pumpState);
            view = await dom(page);
            assertEqual(view.mode, 'live', 'ArrowLeft returns to Live');
        },
    },
];


/* ── Phase 5 checks (manual steps 1–8) ────────────────────────────────────── */

const phase5Checks = [
    {
        id: 'step-1',
        title: 'Agents → Live renders 27 cards with the Live field set, a pinned header and a scrolling grid',
        async run({ page, scene, pumpState, shot }) {
            // 27 cards fit a tall window; the manual step is about the header staying put
            // while the grid scrolls, so measure in a window where it really overflows.
            const view = await resize(page, scene, pumpState, 1280, 620);
            assertEqual(view.mode, 'live', 'the Agents section opens on Live');
            assertEqual(view.cardCount, 27, '27 live cards');
            assertEqual(view.demoBadges, 27, 'every demo card says DEMO');
            assertEqual(view.headerPosition, 'sticky', 'the mode header is pinned');
            const scrolling = await page.evaluate(`(() => {
                const main = document.getElementById('cw-main');
                const header = main.querySelector('.cw-agents-header');
                const mainBox = main.getBoundingClientRect();
                const scrollable = main.scrollHeight > main.clientHeight + 1;
                main.scrollTop = 100;
                const pinnedAt100 = header.getBoundingClientRect().top;
                main.scrollTop = 300;
                const pinnedAt300 = header.getBoundingClientRect().top;
                const reached = main.scrollTop;
                main.scrollTop = 0;
                const doc = document.documentElement;
                return {
                    scrollable,
                    reached,
                    pinnedAt100,
                    pinnedAt300,
                    mainTop: mainBox.top,
                    mainBottom: mainBox.bottom,
                    documentScrolls: doc.scrollHeight > doc.clientHeight + 1
                        || document.body.scrollHeight > document.body.clientHeight + 1,
                    windowScrollY: window.scrollY,
                };
            })()`);
            assert(scrolling.scrollable, 'the card list scrolls inside the main region');
            assertEqual(scrolling.documentScrolls, false, 'the document itself never scrolls (one scroll container)');
            assertEqual(scrolling.windowScrollY, 0, 'scrolling the grid does not move the page');
            assert(scrolling.reached > 0, 'the grid actually scrolled');
            assert(Math.abs(scrolling.pinnedAt300 - scrolling.pinnedAt100) <= 1,
                `the mode header stays pinned while the grid scrolls (${scrolling.pinnedAt100} → ${scrolling.pinnedAt300})`);
            assert(scrolling.pinnedAt300 >= scrolling.mainTop - 1 && scrolling.pinnedAt300 <= scrolling.mainBottom,
                'the pinned header stays inside the visible main region');
            assertEqual(view.modeTabs.map((tab) => tab.label).join(' | '), 'Live 27 | Completed 12 | All 39',
                'the tab labels carry the per-mode totals');
            assertEqual(view.modeTabs.find((tab) => tab.mode === 'live').selected, 'true', 'Live is selected');

            for (const card of view.cards) {
                assert(card.hasStatus, 'a live card renders the status indicator');
                assert(card.hasProgress, 'a live card renders progress (or the honest …)');
                assert(/^(\d+[smhd]|—)/.test(card.elapsed), `elapsed is a duration or an explicit dash (${card.elapsed})`);
                assert(card.hasMeter, 'a live card renders the token meter');
                assert(card.goal.length > 0, 'a live card renders the goal at this density');
                assert(card.hasSparkline, 'a live card renders the activity sparkline above the smallest tier');
                assertIncludes(card.title, 'Goal: ', 'the native tooltip carries the goal');
                assertIncludes(card.title, 'Status: ', 'the native tooltip carries the status basis');
                assertIncludes(card.title, 'Session: ', 'the native tooltip carries the parent session');
                assertIncludes(card.ariaLabel, 'tokens', 'the accessible name carries the token total');
                assertEqual(card.role, 'button', 'the card is a button for assistive tech');
                assertEqual(card.tabIndex, '0', 'the card is keyboard reachable');
            }
            await shot('phase5-step1-live-27');
            return `27 cards, tabs “Live 27 | Completed 12 | All 39”, card width ${Math.round(view.cardWidth)}px at ${view.density}`;
        },
    },
    {
        id: 'step-2',
        title: 'Completed shows 12 outcome cards; All shows 39 with both emphases — no re-query',
        async run({ page, scene, pumpState, shot }) {
            await resize(page, scene, pumpState, 1600, 900);
            let view = await clickMode(page, scene, pumpState, 'completed');
            assertEqual(view.mode, 'completed', 'the mode switch applies');
            assertEqual(view.cardCount, 12, '12 completed cards');
            assertEqual(view.modeTabs.find((tab) => tab.mode === 'completed').selected, 'true', 'Completed is selected');
            for (const card of view.cards) {
                assert(['succeeded', 'partial', 'failed', 'unknown'].includes(card.outcome),
                    `a completed card states its outcome (${card.outcome})`);
                assert(/^(\d+[smhd]|—)/.test(card.elapsed), `a completed card states its duration (${card.elapsed})`);
                assertIncludes(card.title, 'Outcome: ', 'the tooltip carries the outcome basis');
                assertIncludes(card.title, 'Model: ', 'the tooltip carries the model');
                assertIncludes(card.ariaLabel, 'duration', 'the accessible name carries the duration');
            }
            const unknown = await page.evaluate(`(() => {
                const card = document.querySelector('.cw-agent-card[data-outcome="unknown"]');
                if (!card) { return null; }
                const badge = card.querySelector('.cw-outcome');
                return { text: badge.textContent.trim(), border: getComputedStyle(badge).borderStyle };
            })()`);
            assert(unknown, 'the demo set contains an unknown outcome');
            assertEqual(unknown.text, '?Unknown', 'unknown renders as an explicit state, never hidden');
            assertEqual(unknown.border, 'dashed', 'unknown uses the dashed (never-green) treatment');
            await shot('phase5-step2-completed-12');

            view = await clickMode(page, scene, pumpState, 'all');
            assertEqual(view.mode, 'all', 'All is a real mode');
            assertEqual(view.cardCount, 39, 'All shows the complete record');
            assertEqual(view.liveCards, 27, '27 live-emphasis cards');
            assertEqual(view.completedCards, 12, '12 completed-emphasis cards');
            await shot('phase5-step2-all-39');

            view = await clickMode(page, scene, pumpState, 'live');
            assertEqual(view.cardCount, 27, 'Live again after All');
            assertEqual(scene.refreshes.length, 0, 'no mode switch asked a source, the log store or history');
            assertEqual(scene.state.route.section, 'agents', 'the mode switch never navigated');
            assertEqual(scene.state.route.sub, 'live', 'the route is unchanged by the mode switch');
            const modeIntents = scene.intents.filter((intent) => intent.type === 'setMode');
            assertEqual(modeIntents.length, 3, 'exactly one setMode intent per switch');
            return 'Live 27 → Completed 12 → All 39 → Live 27, refreshes=0, route untouched';
        },
    },
    {
        id: 'step-3',
        title: 'Reopen restores the selected mode (and density) from persisted state; Completed works from it',
        setup: { scene: { viewState: { mode: 'completed', density: 'l' } }, page: { width: 1600 } },
        async run({ page, scene, pumpState }) {
            const first = scene.posts[0];
            assertEqual(first.snapshot.mode, 'completed', 'the stored mode is restored on open');
            assertEqual(first.snapshot.density, 'l', 'the stored density is restored before measurement');

            const view = await dom(page);
            assertEqual(view.mode, 'completed', 'the restored mode is the one rendered');
            assertEqual(view.cardCount, 12, 'Completed is populated from the restored scope');
            assertEqual(view.modeTabs.find((tab) => tab.mode === 'completed').selected, 'true', 'Completed is the active tab');

            const history = await goTo(page, scene, pumpState, 'agents', 'history');
            assertEqual(history.mode, 'all', 'the Execution History route selects All');
            assertEqual(history.cardCount, 39, 'Execution History is the complete record');
            const live = await goTo(page, scene, pumpState, 'agents', 'live');
            assertEqual(live.mode, 'live', 'returning to Live restores the Live scope');
            return 'mode/density restored from agentsViewState; history route = all(39)';
        },
    },
    {
        id: 'step-4',
        title: 'Density tiers follow the measured card width at every width, and Completed keeps outcome+duration',
        async run({ page, scene, pumpState, shot }) {
            const widths = [1600, 1200, 1000, 900, 800, 700, 600, 520, 460, 420, 400, 340, 300, 250, 220, 200, 160];
            const samples = [];
            for (const width of widths) {
                const view = await resize(page, scene, pumpState, width, 900);
                samples.push({
                    width,
                    density: view.density,
                    cardWidth: Math.round(view.cardWidth * 10) / 10,
                    overflow: view.mainScrollWidth > view.mainClientWidth + 1,
                });
                if (width === 200) { await shot('phase5-step4-live-200px'); }
            }

            for (const sample of samples) {
                const expected = densityForWidth(sample.cardWidth);
                if (expected === sample.density) { continue; }
                // The webview keeps an 8 px hysteresis band around each boundary.
                const nearBoundary = [220, 180, 140].some((edge) => Math.abs(sample.cardWidth - edge) <= 8);
                assert(nearBoundary,
                    `at ${sample.width}px the tier ${sample.density} must match the ${sample.cardWidth}px card (expected ${expected})`);
            }

            const tiers = [...new Set(samples.map((sample) => sample.density))].join(',');
            const overflowing = samples.filter((sample) => sample.overflow).map((sample) => `${sample.width}px`);
            assert(!overflowing.includes('400px'), 'the 400 px layout does not overflow');

            // Completed keeps its two mandatory fields at the smallest tier.
            await resize(page, scene, pumpState, 1600, 900);
            await clickMode(page, scene, pumpState, 'completed');
            const smallest = samples[samples.length - 1].width;
            const narrow = await resize(page, scene, pumpState, smallest, 900);
            assert(narrow.completedCards > 0 || narrow.cardCount > 0, 'the Completed grid still renders when narrow');
            for (const card of narrow.cards) {
                assert(!!card.outcome, 'the outcome badge survives the smallest tier');
                assert(/^(\d+[smhd]|—)/.test(card.elapsed), 'the duration survives the smallest tier');
            }
            await shot('phase5-step4-completed-narrow');
            return `tiers seen: ${tiers}; card widths ${samples.map((s) => `${s.width}:${s.cardWidth}(${s.density})`).join(' ')}; horizontal overflow at: ${overflowing.join(', ') || 'none'}`;
        },
    },
    {
        id: 'step-5',
        title: 'Hover facts are on every card, and clicking a card opens the details drawer (Phase 8 supersedes the interim)',
        async run({ page, scene, pumpState }) {
            const before = await dom(page);
            const target = before.cards[0];
            assertIncludes(target.title, 'Goal: ', 'the tooltip starts with the goal');
            assertIncludes(target.title, 'Model: ', 'the tooltip carries the model');
            assertIncludes(target.title, 'Session: ', 'the tooltip carries the parent session');
            assertIncludes(target.title, 'Synthetic demo data', 'the tooltip admits synthetic data');

            await page.clickSelector('.cw-agent-card');
            await pump(page, scene, pumpState);
            // Phase 8 rewrote this assertion: a card click inspects, it does not navigate.
            assertEqual(scene.commands.length, 0, 'clicking a card runs no command');
            const opened = await dom(page);
            assert(opened.drawer, 'the drawer opens instead');
            assertEqual(opened.drawer.id, target.cardId, 'and describes the card that was clicked');
            assertEqual(scene.refreshes.length, 0, 'activation is not a refresh');
            await page.pressKey('Escape', 'Escape', 27);
            await pump(page, scene, pumpState);

            await clickMode(page, scene, pumpState, 'completed');
            const completedTooltip = await page.evaluate(`(() => {
                const card = document.querySelector('.cw-agent-card-completed');
                const badge = card && card.querySelector('.cw-outcome');
                return {
                    title: card ? (card.getAttribute('title') || '') : '',
                    aria: card ? (card.getAttribute('aria-label') || '') : '',
                    badge: badge ? badge.textContent.trim() : ''
                };
            })()`);
            assertIncludes(completedTooltip.title, 'Outcome: ', 'a completed tooltip carries the outcome basis');
            assertIncludes(completedTooltip.aria, 'ended ', 'a completed accessible name carries the end time');
            assert(completedTooltip.badge.length > 0, 'the completed card shows an outcome badge');
            await clickMode(page, scene, pumpState, 'live');
            await pump(page, scene, pumpState);
            return `click a card → drawer ${opened.drawer.id} · no command run`;
        },
    },
    {
        id: 'step-6',
        title: 'Keyboard: Tab reaches the mode switch then the cards, with a visible ring; Enter/Space activate',
        async run({ page, scene, pumpState }) {
            await page.clickSelector('[data-agent-mode="live"]');
            await page.pressKey('Tab', 'Tab', 9);
            let view = await dom(page);
            assertEqual(view.activeTag, 'article', 'Tab from the mode switch lands on the first card');
            assertEqual(view.activeOutlineWidth, '2px', 'the card shows the focus ring');
            assert(view.activeFocusVisible, 'the ring is the keyboard (:focus-visible) ring');
            const firstCard = view.cards[0];
            const focused = await page.evaluate(`(() => {
                const el = document.activeElement;
                return {
                    id: el ? el.getAttribute('data-card-id') : null,
                    session: el ? el.getAttribute('data-session-id') : null,
                    className: el ? el.className : null,
                    isCard: !!(el && el.classList && el.classList.contains('cw-agent-card')),
                };
            })()`);
            assert(focused.id, 'the focused element is a card with a stable id (Phase 8 focus return)');
            assert(focused.isCard, `the focused element is a card (focused ${focused.className})`);
            assertEqual(focused.session, firstCard.sessionId, 'focus lands on the first card in visual order');

            await page.pressKey('Tab', 'Tab', 9);
            const secondCard = await page.evaluate(`(() => {
                const el = document.activeElement;
                return {
                    id: el ? el.getAttribute('data-card-id') : null,
                    session: el ? el.getAttribute('data-session-id') : null,
                };
            })()`);
            assert(secondCard.id && secondCard.id !== focused.id, 'Tab moves to the next card in visual order');
            assert(secondCard.session && secondCard.session !== focused.session, 'the next card is a different execution');

            await page.pressKey('Enter', 'Enter', 13);
            await pump(page, scene, pumpState);
            // Phase 8: Enter opens the drawer for the focused card (no navigation).
            const activated = await dom(page);
            assert(activated.drawer, 'Enter opens the drawer for the focused card');
            assertEqual(activated.drawer.id, secondCard.id, 'and describes that card');
            assertEqual(scene.commands.length, 0, 'Enter runs no command');
            await page.pressKey('Escape', 'Escape', 27);
            await pump(page, scene, pumpState);
            await page.evaluate(`(() => {
                const el = document.querySelector('[data-card-id="${secondCard.id}"]');
                if (el) { el.focus(); }
            })()`);

            await page.pressKey('Tab', 'Tab', 9);
            const thirdCard = await page.evaluate(`(() => {
                const el = document.activeElement;
                return {
                    id: el ? el.getAttribute('data-card-id') : null,
                    session: el ? el.getAttribute('data-session-id') : null,
                };
            })()`);
            assert(thirdCard.session && thirdCard.session !== secondCard.session, 'the third card is focused');
            await page.pressKey(' ', 'Space', 32);
            await pump(page, scene, pumpState);
            const spaced = await dom(page);
            assert(spaced.drawer, 'Space opens the drawer too');
            assertEqual(spaced.drawer.id, thirdCard.id, 'and describes the focused card');
            assertEqual(scene.commands.length, 0, 'Space runs no command either');
            await page.pressKey('Escape', 'Escape', 27);
            await pump(page, scene, pumpState);
            return 'Tab → mode switch → cards, Enter and Space both open the drawer, focus ring 2 px';
        },
    },
    {
        id: 'step-7',
        title: 'Empty scopes explain themselves: completed range, and Live with its excluded-conversation count',
        async run({ openAnother, shot }) {
            const done = await openAnother({ scene: { completedCount: 0 }, page: { width: 1280 } });
            await goTo(done.page, done.scene, done.pumpState, 'agents', 'completed');
            let view = await dom(done.page);
            assertEqual(view.cardCount, 0, 'no completed cards');
            assertIncludes(view.stateTitle, 'No completed executions in this range', 'the completed empty state is specific');
            assertIncludes(view.stateText, 'Last 7 days', 'the completed empty state suggests the wider range');
            await shot('phase5-step7-empty-completed');

            const live = await openAnother({ scene: { liveCount: 0 }, page: { width: 1280 } });
            view = await dom(live.page);
            assertEqual(view.cardCount, 0, 'no live cards');
            assertIncludes(view.stateTitle, 'No agent runs in the last 2 hours', 'the live empty state is specific');
            assertIncludes(view.stateText, '3 chats used no tools', 'the live empty state explains the admission rule');
            await shot('phase5-step7-empty-live');
            return 'both empty states carry their own copy; Live names the 3 rejected conversations';
        },
    },
    {
        id: 'step-8',
        title: 'A source failure shows an error state with Retry, and Retry restores the grid',
        async run({ page, scene, pumpState, shot }) {
            scene.failNextRefresh('the log store is unavailable');
            scene.handle({ type: 'refresh' });
            await pump(page, scene, pumpState);
            let view = await dom(page);
            assertIncludes(view.stateTitle, 'Agent data could not be loaded', 'the failure is reported, not swallowed');
            assertIncludes(view.stateText, 'log store is unavailable', 'the reason is shown');
            assertEqual(view.retryButtons, 1, 'the error state offers a Retry action');
            assertEqual(view.cardCount, 0, 'no stale grid is shown as if it were fresh');
            await shot('phase5-step8-error');

            await page.clickSelector('[data-agents-retry]');
            await pump(page, scene, pumpState);
            view = await dom(page);
            assertEqual(view.cardCount, 27, 'Retry restores the grid');
            assertEqual(view.retryButtons, 0, 'the error state is gone');
            assertEqual(scene.refreshes.length, 2, 'one refresh for the failure, one for the retry');
            return 'failure → error+Retry → 27 cards; refreshes=2';
        },
    },
];




/* ── Phase 6 checks (manual steps 1–5) ────────────────────────────────────── */

/** The engine's own reading for a mode — the "hand count" step 1 compares against. */
function engineAggregate(scene, mode) {
    return summarise(applyFilter(scene.snapshot.all, { mode }), mode);
}

/**
 * Replace one matching row, rebuild the published snapshot through the **real**
 * engine (`buildAgentSnapshot`), then let the section re-render exactly as a
 * refresh would. Used by steps 2 and 3 to move one row and watch the strip.
 */
async function replaceFirstRow(page, scene, pumpState, predicate, create) {
    let replaced = false;
    const rows = scene.snapshot.all.map((row) => {
        if (!replaced && predicate(row)) {
            replaced = true;
            return create(row);
        }
        return row;
    });
    assert(replaced, 'the fixture row the step needs is present');
    scene.setSnapshot(buildAgentSnapshot(
        { live: [], completed: [], all: rows },
        NOW_ISO,
        scene.snapshot.generation + 1,
        [],
    ));
    scene.handle({ type: 'refresh' });
    await pump(page, scene, pumpState);
    return dom(page);
}

const phase6Checks = [
    {
        id: 'step-1',
        title: 'With 27 live + 12 completed demo rows, each mode’s numbers match the visible cards',
        async run({ page, scene, pumpState, shot }) {
            const observations = [];
            for (const mode of ['live', 'completed', 'all']) {
                // Live is already selected when the Agents section opens.
                const view = mode === 'live' ? await dom(page) : await clickMode(page, scene, pumpState, mode);
                const aggregate = engineAggregate(scene, mode);

                assert(view.summary, `the ${mode} strip is rendered`);
                assertEqual(view.summary.mode, mode, `the strip declares ${mode}`);
                assertEqual(view.cardCount, aggregate.total, `the ${mode} cards equal the engine total`);
                assertEqual(view.summary.text, summaryText(aggregate),
                    `the ${mode} reading is the engine’s own reading`);

                const blocks = view.summary.blocks.map((block) => block.name).join(',');
                assertEqual(blocks, mode === 'all' ? 'live,completed' : mode,
                    `the ${mode} strip carries exactly the ${blocks} block(s)`);

                for (const block of view.summary.blocks) {
                    assertEqual(block.chips.reduce((sum, chip) => sum + chip.count, 0), block.total,
                        `the ${block.name} chips add up to the block total`);
                    assertEqual(
                        block.chips.filter((chip) => !chip.hidden).reduce((sum, chip) => sum + chip.count, 0),
                        block.total,
                        `the ${block.name} visible chips add up to the block total (zero buckets stay dimmed)`,
                    );
                }

                await shot(`phase6-step1-${mode}`);
                observations.push(`${mode}: “${view.summary.text}” · ${view.cardCount} cards`);
            }
            return observations.join(' | ');
        },
    },
    {
        id: 'step-2',
        title: 'Completed: an unknown outcome is its own bucket and leaves the success-rate denominator',
        async run({ page, scene, pumpState, shot }) {
            await clickMode(page, scene, pumpState, 'completed');
            const before = await dom(page);
            assertEqual(before.summary.rate.percent, '40', 'the demo cohort starts at 4 of 10 known → 40 %');
            assertEqual(before.summary.rate.known, '10', 'the 2 unknown outcomes are already outside the denominator');

            // Turn exactly one succeeded row into an unknown one.
            const view = await replaceFirstRow(page, scene, pumpState,
                (row) => row.status === 'completed' && row.outcome.kind === 'succeeded',
                (row) => ({ ...row, outcome: { kind: 'unknown', basis: 'none', confidence: 'low' } }));

            assertEqual(view.summary.rate.known, '9', 'the denominator lost only the row that became unknown');
            assertEqual(view.summary.rate.percent, '33', '3 of 9 known — the recategorised row is not a failure');
            assertEqual(view.summary.text,
                '12 completed · 3 succeeded · 3 failed · 3 partial · 3 unknown',
                'unknown is its own bucket, never merged into failed');
            const unknownChip = view.summary.blocks[0].chips
                .find((chip) => chip.className.includes('cw-outcome-unknown'));
            assert(unknownChip, 'the unknown bucket is rendered');
            assertEqual(unknownChip.hidden, false, 'a non-zero unknown bucket is visible');
            assertEqual(unknownChip.shape, 'unknown', 'it carries the neutral/dashed shape');
            await shot('phase6-step2-completed-unknown');
            return `${before.summary.rate.text} → ${view.summary.rate.text}`;
        },
    },
    {
        id: 'step-3',
        title: 'Heuristic progress carries ~ and derived tokens/cost carry est.',
        async run({ page, scene, pumpState, shot }) {
            // Move one running row to heuristic progress with derived tokens and a
            // priced cost; drop every other price so the strip’s cost is exact.
            let chosen = false;
            const rows = scene.snapshot.all.map((row) => {
                const withoutPrice = { ...row, estimatedCostUsd: undefined };
                if (!chosen && row.status === 'running') {
                    chosen = true;
                    return {
                        ...withoutPrice,
                        progress: { percent: 42, basis: 'phase-heuristic', confidence: 'low' },
                        tokens: { ...row.tokens, estimated: true },
                        estimatedCostUsd: 0.42,
                    };
                }
                return withoutPrice;
            });
            assert(chosen, 'the fixture has a running row');
            scene.setSnapshot(buildAgentSnapshot(
                { live: [], completed: [], all: rows },
                NOW_ISO,
                scene.snapshot.generation + 1,
                [],
            ));
            scene.handle({ type: 'refresh' });
            await pump(page, scene, pumpState);
            const view = await dom(page);

            assertEqual(view.summary.ring.heuristic, 'true',
                'the mean is marked heuristic because a contributor is heuristic');
            assert(view.summary.ring.text.startsWith('~'),
                `the ring text carries ~ (${view.summary.ring.text})`);
            assert(view.heuristicProgressCards >= 1,
                'at least one visible Live card draws the hatched bar');
            assert(view.summary.cost.startsWith('est. '),
                `derived tokens carry est. (${view.summary.cost})`);
            assert(view.summary.cost.includes('est. $0.42'),
                `the estimated cost carries est. (${view.summary.cost})`);
            await shot('phase6-step3-live-heuristic');
            return `${view.summary.ring.text}; ${view.summary.cost}; ${view.heuristicProgressCards} hatched card(s)`;
        },
    },
    {
        id: 'step-4',
        title: 'Greyscale/high-contrast: statuses and outcomes stay distinguishable by shape alone',
        async run({ page, scene, pumpState, shot }) {
            await clickMode(page, scene, pumpState, 'all');
            await applyTheme(page, 'greyscale');
            await page.clickSelector('.cw-legend-summary');
            await pump(page, scene, pumpState);
            const view = await dom(page);
            assert(view.legend && view.legend.open, 'the legend is open');
            assertEqual(view.legend.entries.length, 11, '7 statuses + 4 outcomes');

            const entries = view.legend.entries;
            assert(entries.every((entry) => entry.shape && entry.shape.length > 0),
                'every mark carries a shape, not only a colour');
            const statusShapes = entries.slice(0, 7).map((entry) => entry.shape);
            const outcomeShapes = entries.slice(7).map((entry) => entry.shape);
            assertEqual(new Set(statusShapes).size, 7, 'all seven status shapes are distinct');
            assertEqual(new Set(outcomeShapes).size, 4, 'all four outcome shapes are distinct');

            const colours = [...new Set(entries.map((entry) => entry.colour))];
            assertEqual(colours.length, 1,
                `in this theme every mark resolves to one grey, so shape is the only cue (${colours.join(', ')})`);

            const iconOf = (label) => entries.find((entry) => entry.label === label)?.icon ?? '';
            assertEqual(iconOf('Running'), '●', 'running ●');
            assertEqual(iconOf('Stuck'), '▲', 'stuck ▲');
            assertEqual(iconOf('Failed'), '✕', 'failed ✕');
            assertEqual(iconOf('Unknown'), '?', 'unknown ?');
            await shot('phase6-step4-greyscale-all');
            return `11 distinct shapes; every mark renders ${colours[0]}`;
        },
    },
    {
        id: 'step-5',
        title: 'The legend explains only the symbols each mode draws, and opens/closes',
        async run({ page, scene, pumpState, shot }) {
            // Live: statuses only.
            let view = await dom(page);
            assert(view.legend, 'Live has a legend');
            assertEqual(view.legend.groups.join(','), 'status', 'Live explains statuses only');
            assertEqual(view.legend.entries.length, 7, 'seven status entries');
            assert(view.legend.note.includes('partial record'), 'the low-confidence marker is explained');
            await page.clickSelector('.cw-legend-summary');
            await pump(page, scene, pumpState);
            view = await dom(page);
            assert(view.legend.open, 'clicking the summary opens the legend');
            await shot('phase6-step5-legend-live');
            await page.clickSelector('.cw-legend-summary');
            await pump(page, scene, pumpState);
            assertEqual((await dom(page)).legend.open, false, 'clicking again closes it');

            // Completed: outcomes only.
            view = await clickMode(page, scene, pumpState, 'completed');
            assertEqual(view.legend.groups.join(','), 'outcome', 'Completed explains outcomes only');
            assertEqual(view.legend.entries.length, 4, 'four outcome entries');
            assert(view.legend.entries.some((entry) => entry.label === 'Partial' && entry.shape === 'half'),
                'Partial carries the half shape');
            await page.clickSelector('.cw-legend-summary');
            await pump(page, scene, pumpState);
            await shot('phase6-step5-legend-completed');

            // All: both groups.
            view = await clickMode(page, scene, pumpState, 'all');
            assertEqual(view.legend.groups.join(','), 'status,outcome', 'All explains both');
            assertEqual(view.legend.entries.length, 11, 'seven statuses + four outcomes');
            await page.clickSelector('.cw-legend-summary');
            await pump(page, scene, pumpState);
            await shot('phase6-step5-legend-all');
            return 'Live 7 · Completed 4 · All 11 — each mode explains exactly what it draws';
        },
    },
];

/* ── Phase 7 checks: filters, mode scope and acknowledgement ──────────────── */

const phase7Checks = [
    {
        id: 'step-1',
        title: 'Goal + status filters narrow the Live grid in memory and state n of m',
        async run({ page, scene, pumpState, shot }) {
            const before = await dom(page);
            assert(before.filter, 'the filter bar is rendered');
            assertEqual(before.filter.count, '27 of 27', 'nothing filtered on open');
            assertEqual(before.filter.clearVisible, false, 'Clear all is hidden with nothing to clear');

            const typed = await typeGoal(page, scene, pumpState, 'Demo stuck');
            assertEqual(typed.filter.goalValue, 'Demo stuck', 'the input keeps what was typed');
            assertEqual(typed.cardCount, 4, 'the four stuck demo rows match');
            assertEqual(typed.filter.count, '4 of 27', 'n of m follows the filter');
            assertEqual(typed.filter.matching, 4, 'the posted snapshot agrees');
            assert(typed.filter.clearVisible, 'Clear all appears');
            assertEqual(typed.filter.summary, '1 filter: goal: Demo stuck', 'the active filter is named');
            assertEqual(scene.refreshes.length, 0, 'filtering is a re-render, never a collect');

            const status = await clickFilter(page, scene, pumpState, '[data-filter-status="stuck"]');
            assertEqual(status.filter.pressedStatuses.join(','), 'stuck', 'the chip is pressed');
            assertEqual(status.cardCount, 4, 'goal + status still leaves the four stuck rows');
            await shot('phase7-step1-goal-and-status');

            const cleared = await clickFilter(page, scene, pumpState, '[data-filter-clear]');
            assertEqual(cleared.filter.goalValue, '', 'Clear all emptied the goal box');
            assertEqual(cleared.cardCount, 27, 'the whole Live scope is back');
            return `27 → ${typed.filter.count} → ${cleared.cardCount}`;
        },
    },
    {
        id: 'step-2',
        title: 'Filters apply in every mode and survive a mode switch',
        async run({ page, scene, pumpState, shot }) {
            await typeGoal(page, scene, pumpState, 'Demo');
            const live = await dom(page);
            const completed = await clickMode(page, scene, pumpState, 'completed');
            assertEqual(completed.filter.summary, live.filter.summary, 'the same filter is active in Completed');
            assertEqual(completed.filter.mode, 'completed');
            assertEqual(completed.cardCount, 12, 'Completed counts its own scope');

            const all = await clickMode(page, scene, pumpState, 'all');
            assertEqual(all.cardCount, 39, 'All counts the union');
            assertEqual(all.filter.count, '39 of 39', 'the count reflects the new scope');
            assertEqual(scene.refreshes.length, 0, 'no mode switch re-queried a source');
            await shot('phase7-step2-all-with-filter');

            await clickMode(page, scene, pumpState, 'live');
            await clickFilter(page, scene, pumpState, '[data-filter-clear]');
            return `live ${live.filter.count} · completed ${completed.filter.count} · all ${all.filter.count}`;
        },
    },
    {
        id: 'step-3',
        title: 'Only problematic answers each mode’s question, and says so in its tooltip',
        async run({ page, scene, pumpState, shot }) {
            const live = await clickFilter(page, scene, pumpState, '[data-filter-problematic]');
            assertEqual(live.filter.problematic, 'true');
            assert(live.filter.problematicTitle.includes('Live: waiting input, stuck'),
                'the Live tooltip explains the attention set');
            assertEqual(live.cardCount, 8, 'the demo cohort has 4 waiting + 4 stuck');
            assertEqual(live.filter.count, '8 of 27');
            await shot('phase7-step3-live-problematic');

            const completed = await clickMode(page, scene, pumpState, 'completed');
            assert(completed.filter.problematicTitle.includes('Completed: runs whose outcome is failed or partial'),
                'the Completed tooltip explains the outcome set');
            assertEqual(completed.cardCount, 6, '3 failed + 3 partial outcomes');
            await shot('phase7-step3-completed-problematic');

            await clickMode(page, scene, pumpState, 'live');
            await clickFilter(page, scene, pumpState, '[data-filter-problematic]');
            return `live ${live.cardCount} · completed ${completed.cardCount}`;
        },
    },
    {
        id: 'step-4',
        title: 'Acknowledge a live failure: it leaves Live, keeps its chip in All, and the store is written',
        async run({ page, scene, pumpState, shot }) {
            // Turn one running row into an unacknowledged failure (the demo live
            // cohort has none, and the action only exists for a failed run).
            await replaceFirstRow(page, scene, pumpState,
                (row) => row.status === 'running',
                (row) => ({ ...row, status: 'failed', statusBasis: 'notice' }));
            const before = await dom(page);
            const failed = before.acknowledgeButtons.find((button) => button.label === 'Acknowledge');
            assert(failed, 'the failed card offers Acknowledge');
            await shot('phase7-step4-before-acknowledge');

            const after = await clickFilter(page, scene, pumpState, `[data-ack-id="${failed.id}"]`);
            assert(!after.cards.some((card) => card.cardId === failed.id), 'it left the Live grid');
            assertEqual(after.filter.count, '26 of 26', 'the Live scope shrank by one');

            const all = await clickMode(page, scene, pumpState, 'all');
            const keptButton = all.acknowledgeButtons.find((button) => button.id === failed.id);
            assert(keptButton, 'the acknowledged failure is still a card in All');
            assertEqual(keptButton.acknowledged, 'true', 'with its undo control');
            assertEqual(keptButton.label, 'Unacknowledge');
            await shot('phase7-step4-after-acknowledge');

            await clickMode(page, scene, pumpState, 'live');
            return `${failed.id}: Acknowledge → left Live, kept in All`;
        },
    },
    {
        id: 'step-5',
        title: 'A zero-match filter names itself and offers Clear all from the state',
        async run({ page, scene, pumpState, shot }) {
            const zero = await typeGoal(page, scene, pumpState, 'no execution has this goal');
            assertEqual(zero.cardCount, 0, 'nothing matches');
            assertEqual(zero.stateTitle, 'No agent runs match these filters');
            assert(zero.stateText.includes('1 filter: goal:'), 'the state names the filter that produced it');
            assertEqual(zero.filter.clearVisible, true, 'the bar still offers Clear all');
            await shot('phase7-step5-zero-match');

            const cleared = await clickFilter(page, scene, pumpState, '.cw-agents-state [data-filter-clear]');
            assertEqual(cleared.cardCount, 27, 'Clear all from the state restores the view');
            return 'zero-match state named the filter and recovered';
        },
    },
    {
        id: 'step-6',
        title: 'A click on a header-strip status chip narrows the grid (one control, two places)',
        async run({ page, scene, pumpState, shot }) {
            const stripChip = await page.evaluate(`(() => {
                const chip = document.querySelector('.cw-summary-strip [data-filter-status="waiting-input"]');
                return chip ? chip.getAttribute('data-chip-count') : null;
            })()`);
            assert(stripChip, 'the strip draws a waiting-input chip as a control');

            await page.clickSelector('.cw-summary-strip [data-filter-status="waiting-input"]');
            await pump(page, scene, pumpState);
            const after = await dom(page);

            assertEqual(after.filter.pressedStatuses.join(','), 'waiting-input', 'the filter bar shows the same chip pressed');
            assertEqual(after.cardCount, Number(stripChip), 'the grid matches the chip the user clicked');
            await shot('phase7-step6-strip-chip');

            await clickFilter(page, scene, pumpState, '[data-filter-clear]');
            return `strip chip ${stripChip} → ${after.cardCount} cards`;
        },
    },
    {
        id: 'step-7',
        title: 'The conversations toggle is off by default and never adds a Live card',
        async run({ page, scene, pumpState, shot }) {
            const off = await dom(page);
            assertEqual(off.filter.conversations, 'false', 'a text-only chat is not an agent run by default');
            assert(!off.cards.some((card) => (card.cardId || '').includes('conversation')),
                'no conversation is in the Live grid');

            const on = await clickFilter(page, scene, pumpState, '[data-filter-conversations]');
            assertEqual(on.filter.conversations, 'true');
            assertEqual(on.filter.count, '27 of 27', 'the Live scope never gains a conversation');
            await shot('phase7-step7-conversations-toggle');

            await clickMode(page, scene, pumpState, 'all');
            const all = await dom(page);
            assert(all.filter.total >= 39, `All keeps every run and lists the conversations too (${all.filter.count})`);
            await clickMode(page, scene, pumpState, 'live');
            await clickFilter(page, scene, pumpState, '[data-filter-conversations]');
            return `off → on, Live untouched (${on.filter.count}), All ${all.filter.count}`;
        },
    },
];

/* ── Phase 8 checks: the details drawer (Addition II, Appendix G) ─────────── */

/** Focus the first card and activate it with the keyboard (G.1 default region). */
async function activateFirstCard(page, scene, pumpState) {
    await page.evaluate(`(() => {
        const card = document.querySelector('.cw-agent-card');
        if (card) { card.focus(); }
        return !!card;
    })()`);
    await page.pressKey('Enter', 'Enter', 13);
    await pump(page, scene, pumpState);
    return dom(page);
}

const phase8Checks = [
    {
        id: 'step-1',
        title: 'Click a card: the drawer opens on Overview beside the grid, scroll and cards untouched',
        async run({ page, scene, pumpState, shot }) {
            const before = await dom(page);
            assertEqual(before.cardCount, 27, '27 live cards before the click');
            assertEqual(before.drawer, null, 'no drawer before the click');

            const opened = await activateFirstCard(page, scene, pumpState);
            assert(opened.drawer, 'Enter on a focused card opens the drawer');
            assertEqual(opened.drawer.layout, 'wide', 'wide beside the grid');
            assertEqual(opened.drawer.selected.join(','), 'overview', 'Overview is the default region');
            assertEqual(opened.drawer.tabCount, 4, 'four sections');
            assertEqual(opened.cardCount, 27, 'the grid keeps every card');
            assert(opened.drawer.width >= 300 && opened.drawer.width <= 430,
                `the drawer sits at 320–420 px (was ${opened.drawer.width})`);
            assertEqual(opened.drawer.id, before.cards[0].cardId, 'it describes the card that was activated');
            assertEqual(opened.drawer.returnFocus, before.cards[0].cardId, 'focus returns to that card');
            assert(opened.drawer.elapsed.length > 0, 'the elapsed value is present');
            assertEqual(scene.detailReads.length, 1, 'one scoped log read for the open');
            await shot('phase8-step1-wide-overview');

            const detail = `drawer ${Math.round(opened.drawer.width)} px beside ${opened.cardCount} cards · ${opened.drawer.elapsed}`;
            await page.pressKey('Escape', 'Escape', 27);
            await pump(page, scene, pumpState);
            const closed = await dom(page);
            assertEqual(closed.drawer, null, 'Esc closes it');
            assertEqual(closed.activeCard, before.cards[0].cardId, 'focus is back on the originating card');
            return detail;
        },
    },
    {
        id: 'step-2',
        title: 'Each region opens its own section: tokens → Resources, status → Health, elapsed → Execution',
        async run({ page, scene, pumpState, shot }) {
            await activateFirstCard(page, scene, pumpState);
            const cases = [
                ['tokens', 'resources'],
                ['status', 'health'],
                ['elapsed', 'execution'],
                ['progress', 'execution'],
                ['goal', 'overview'],
            ];
            const observed = [];
            for (const [region, section] of cases) {
                await page.clickSelector(`[data-card-id] [data-region="${region}"]`);
                await pump(page, scene, pumpState);
                const view = await dom(page);
                assertEqual(view.drawer?.selected.join(','), section, `${region} → ${section}`);
                observed.push(`${region}→${section}`);
            }
            assertEqual(scene.detailReads.length, 1, 'switching sections reads nothing new');
            await shot('phase8-step2-region-focus');
            return observed.join(' · ');
        },
    },
    {
        id: 'step-3',
        title: 'Every region carries a native tooltip and the same facts in its accessible name',
        async run({ page, scene, pumpState, shot }) {
            const view = await dom(page);
            const byRegion = Object.fromEntries(view.regions.map((entry) => [entry.region, entry]));
            for (const region of ['card', 'status', 'elapsed', 'progress', 'tokens', 'goal']) {
                assert(byRegion[region], `the card exposes the ${region} region`);
                assert(byRegion[region].title.length > 0, `${region} has a title`);
            }
            assert(byRegion.tokens.title.includes('total'), 'the token tooltip states the exact count');
            assert(byRegion.status.title.includes('confidence'), 'the status tooltip states its confidence');
            assert(byRegion.goal.title.length > 0, 'the goal tooltip is the goal');
            assert(byRegion.status.ariaLabel.includes('confidence'), 'the same facts are in the accessible name');
            await shot('phase8-step3-region-tooltips');
            return `${view.regions.length} regions · status: “${byRegion.status.title}”`;
        },
    },
];


phase8Checks.push(
    {
        id: 'step-4',
        title: 'Completed mode: outcome, duration, end time, and Open session runs the tree-view command',
        async run({ page, scene, pumpState, shot }) {
            await page.clickSelector('[data-agent-mode="completed"]');
            await pump(page, scene, pumpState);
            const completed = await activateFirstCard(page, scene, pumpState);
            assert(completed.drawer, 'the drawer opens over Completed');
            assert(completed.drawer.outcome && completed.drawer.outcome.length > 0, 'the outcome is stated');
            assert(completed.drawer.elapsed.length > 0, 'duration is shown for a terminal run');
            assertEqual(completed.drawer.acknowledge.length, 0, 'a completed run is not acknowledged');
            await shot('phase8-step4-completed-drawer');

            await page.clickSelector('[data-open-session]');
            await pump(page, scene, pumpState);
            const command = scene.commands[scene.commands.length - 1];
            assert(command && command[0] === 'chatwizard.openSession', 'Open session runs the tree-view command');
            assert(command[1] && typeof command[1] === 'object' && command[1].id === completed.drawer.session,
                'and passes a summary the command can resolve');
            return `${completed.drawer.outcome} · ${completed.drawer.elapsed} · ${command[0]}(${command[1].id})`;
        },
    },
    {
        id: 'step-5',
        title: 'A pruned source record states its unavailability and shows no fabricated tool calls',
        async run({ page, scene, pumpState, shot }) {
            await page.clickSelector('[data-agent-mode="live"]');
            await pump(page, scene, pumpState);
            const before = await dom(page);
            const card = before.cards[0];
            scene.pruneSession(card.sessionId);
            await page.clickSelector(`[data-card-id="${card.cardId}"]`);
            await pump(page, scene, pumpState);
            const view = await dom(page);
            assert(view.drawer, 'the drawer still opens — Overview and Health are populated');
            assertEqual(view.drawer.pruned, true, 'Execution/Resources state the honest unavailability');
            assertEqual(view.drawer.toolStatuses.length, 0, 'no fabricated tool call');
            assert(view.drawer.elapsed.length > 0, 'the row still proves its own elapsed value');
            await shot('phase8-step5-pruned-record');
            return `${card.cardId}: pruned → Overview + Health only`;
        },
    },
);


phase8Checks.push(
    {
        id: 'step-6',
        title: 'A 600 px panel: the drawer replaces the grid, Back restores it, re-widening keeps the selection',
        async run({ page, scene, pumpState, shot }) {
            const wide = await activateFirstCard(page, scene, pumpState);
            assertEqual(wide.drawer.layout, 'wide');

            await page.setViewport(600, 900);
            await pump(page, scene, pumpState);
            const narrow = await dom(page);
            assertEqual(narrow.drawer?.layout, 'narrow', 'below 700 px the drawer takes the main region');
            assertEqual(narrow.drawer.back, true, 'Back is offered');
            assertEqual(narrow.cardCount, 0, 'the grid is not rendered behind it');
            assert(narrow.mainScrollWidth <= narrow.mainClientWidth + 1, 'no horizontal scrollbar');
            await shot('phase8-step6-narrow-600px');

            await page.clickSelector('[data-drawer-back]');
            await pump(page, scene, pumpState);
            const back = await dom(page);
            assertEqual(back.drawer, null, 'Back closes the drawer');
            assertEqual(back.cardCount, 27, 'the grid is back');
            assertEqual(back.activeCard, wide.drawer.id, 'and focus is on the card that opened it');

            await page.setViewport(1200, 900);
            await pump(page, scene, pumpState);
            await activateFirstCard(page, scene, pumpState);
            const rewide = await dom(page);
            assertEqual(rewide.drawer?.layout, 'wide', 're-widening puts it beside the grid again');
            assertEqual(rewide.drawer.selected.join(','), 'overview', 'the same selection');
            await shot('phase8-step6-wide-1200px');
            return 'wide → narrow(600) → back → wide(1200)';
        },
    },
    {
        id: 'step-7',
        title: 'Keyboard only: Enter opens, arrow keys move between sections, Esc closes and restores focus',
        async run({ page, scene, pumpState, shot }) {
            const opened = await activateFirstCard(page, scene, pumpState);
            assertEqual(opened.drawer.activeElement?.drawerHeading, 'overview', 'focus lands on the section heading');

            await page.clickSelector('[data-drawer-section="overview"]');
            await pump(page, scene, pumpState);
            await page.pressKey('ArrowRight', 'ArrowRight', 39);
            await pump(page, scene, pumpState);
            const moved = await dom(page);
            assertEqual(moved.drawer.selected.join(','), 'execution', 'ArrowRight moves to the next section');
            assertEqual(moved.drawer.activeElement?.drawerSection, 'execution', 'and focus follows it');
            await shot('phase8-step7-keyboard');

            await page.pressKey('Escape', 'Escape', 27);
            await pump(page, scene, pumpState);
            const closed = await dom(page);
            assertEqual(closed.drawer, null);
            assertEqual(closed.activeCard, opened.drawer.id, 'focus returns to the originating card');
            return 'Enter → heading · → Execution · Esc → card';
        },
    },
);


phase8Checks.push(
    {
        id: 'step-8',
        title: 'A mode switch or a filter change closes the drawer and says why',
        async run({ page, scene, pumpState, shot }) {
            await activateFirstCard(page, scene, pumpState);
            await page.clickSelector('[data-agent-mode="completed"]');
            await pump(page, scene, pumpState);
            const afterMode = await dom(page);
            assertEqual(afterMode.drawer, null, 'a mode switch closes the drawer');
            assertEqual(scene.lastPost().snapshot.drawer.notice, DRAWER_VIEW_CHANGED_NOTICE,
                'the posted payload carries the one-line notice');

            await page.clickSelector('[data-agent-mode="live"]');
            await pump(page, scene, pumpState);
            await activateFirstCard(page, scene, pumpState);
            await page.clickSelector('[data-filter-problematic]');
            await pump(page, scene, pumpState);
            const afterFilter = await dom(page);
            assertEqual(afterFilter.drawer, null, 'a filter change closes it too');
            assertEqual(scene.lastPost().snapshot.drawer.notice, DRAWER_VIEW_CHANGED_NOTICE);
            await shot('phase8-step8-view-change-notice');

            await page.clickSelector('[data-filter-problematic]');
            await pump(page, scene, pumpState);
            return 'mode + filter both closed it with “Drawer closed — the view changed”';
        },
    },
    {
        id: 'step-9',
        title: 'A tick: the elapsed value moves and nothing is read again',
        async run({ page, scene, pumpState, shot }) {
            const opened = await activateFirstCard(page, scene, pumpState);
            const reads = scene.detailReads.length;
            const before = opened.drawer.elapsed;
            scene.clock.now = new Date(scene.clock.now.getTime() + 2 * 60_000);
            scene.handle({ type: 'setDetailsFocus', section: 'health' });
            await pump(page, scene, pumpState);
            const after = await dom(page);
            assert(after.drawer, 'the drawer stays open');
            assert(after.drawer.elapsed !== before, `the elapsed value moved (${before} → ${after.drawer.elapsed})`);
            assertEqual(scene.detailReads.length, reads, '0 additional log reads during the tick');
            await shot('phase8-step9-tick');
            return `${before} → ${after.drawer.elapsed} · 0 reads`;
        },
    },
    {
        id: 'step-10',
        title: 'Both themes at both layouts: no clipped numbers, no horizontal scrollbar',
        async run({ page, scene, pumpState, shot }) {
            await activateFirstCard(page, scene, pumpState);
            for (const theme of ['dark', 'light']) {
                await applyTheme(page, theme);
                await pump(page, scene, pumpState);
                const wide = await dom(page);
                assert(wide.mainScrollWidth <= wide.mainClientWidth + 1, `${theme}/wide: no horizontal scrollbar`);
                await shot(`phase8-step10-${theme}-wide`);

                await page.setViewport(600, 900);
                await pump(page, scene, pumpState);
                const narrow = await dom(page);
                assert(narrow.mainScrollWidth <= narrow.mainClientWidth + 1, `${theme}/narrow: no horizontal scrollbar`);
                await shot(`phase8-step10-${theme}-narrow`);
                await page.setViewport(1280, 900);
                await pump(page, scene, pumpState);
            }
            return 'dark + light × wide + narrow';
        },
    },
);


/* ── Phase 9: live refresh, patching & hardening ──────────────────────────── */

const phase9Checks = [
    {
        id: 'step-1',
        title: 'A tick posts nothing when nothing moved; only changed cards are replaced; scroll is kept',
        async run({ page, scene, pumpState, shot }) {
            await goTo(page, scene, pumpState, 'agents', 'live');
            await clickMode(page, scene, pumpState, 'all');
            const before = await dom(page);
            assertEqual(before.cardCount, 39, 'All renders the live and completed cards');

            // 1) An unchanged tick is not posted at all.
            const postsBefore = scene.posts.length;
            const idle = scene.tick();
            assertEqual(idle, 'idle', 'a tick with no clock movement does nothing');
            assertEqual(scene.posts.length, postsBefore, 'an idle tick posts nothing');

            // 2) Mark every cell, move the clock, tick, and check node identity.
            await page.evaluate(`(() => {
                const main = document.getElementById('cw-main');
                const cells = Array.from(main.querySelectorAll('[data-card-cell]'));
                window.__cwCellsBefore = new Map();
                for (const cell of cells) { window.__cwCellsBefore.set(cell.getAttribute('data-card-cell'), cell); }
                const live = main.querySelector('.cw-agent-card-live');
                const done = main.querySelector('.cw-agent-card-completed');
                window.__cwLiveCell = live ? live.closest('[data-card-cell]').getAttribute('data-card-cell') : '';
                window.__cwDoneCell = done ? done.closest('[data-card-cell]').getAttribute('data-card-cell') : '';
                main.scrollTop = 120;
            })()`);
            const scrollBefore = await page.evaluate('document.getElementById("cw-main").scrollTop');

            scene.clock.now = new Date(scene.clock.now.getTime() + 3 * 60_000);
            const outcome = scene.tick();
            assertEqual(outcome, 'patch', 'a clock jump patches the elapsed values');
            await pump(page, scene, pumpState);

            const identity = await page.evaluate(`(() => {
                const main = document.getElementById('cw-main');
                const before = window.__cwCellsBefore;
                const current = (id) => main.querySelector('[data-card-cell="' + id + '"]');
                return {
                    doneKept: before.get(window.__cwDoneCell) === current(window.__cwDoneCell),
                    liveReplaced: before.get(window.__cwLiveCell) !== current(window.__cwLiveCell),
                    scrollTop: main.scrollTop,
                };
            })()`);
            assertEqual(identity.doneKept, true, 'a completed card (constant duration) keeps its DOM node');
            assertEqual(identity.liveReplaced, true, 'a running card whose elapsed moved is replaced in place');
            assertEqual(identity.scrollTop, scrollBefore, 'the tick preserves the scroll position');
            await shot('phase9-step1-tick-patch');
            return 'unchanged tick → 0 posts · completed node kept · live node patched · scroll kept';
        },
    },
    {
        id: 'step-2',
        title: 'With a drawer open, a tick updates the elapsed value only — 0 reads, sections keep identity',
        async run({ page, scene, pumpState, shot }) {
            await goTo(page, scene, pumpState, 'agents', 'live');
            const opened = await activateFirstCard(page, scene, pumpState);
            const reads = scene.detailReads.length;
            await page.evaluate(`(() => {
                const drawer = document.getElementById('cw-agent-drawer');
                window.__cwDrawerBefore = drawer;
                window.__cwPanelBefore = drawer.querySelector('[data-drawer-panel="execution"]');
            })()`);

            scene.clock.now = new Date(scene.clock.now.getTime() + 4 * 60_000);
            const outcome = scene.tick();
            assertEqual(outcome, 'patch', 'the open drawer makes a tick worth posting');
            await pump(page, scene, pumpState);

            const after = await dom(page);
            const identity = await page.evaluate(`(() => {
                const drawer = document.getElementById('cw-agent-drawer');
                return {
                    drawerKept: window.__cwDrawerBefore === drawer,
                    panelKept: drawer && window.__cwPanelBefore === drawer.querySelector('[data-drawer-panel="execution"]'),
                    drawers: document.querySelectorAll('#cw-agent-drawer').length,
                };
            })()`);
            assert(after.drawer, 'the drawer stays open');
            assert(after.drawer.elapsed !== opened.drawer.elapsed,
                `the elapsed value moved (${opened.drawer.elapsed} → ${after.drawer.elapsed})`);
            assertEqual(identity.drawerKept, true, 'the drawer node is patched, not replaced');
            assertEqual(identity.panelKept, true, 'the event-derived sections are untouched');
            assertEqual(identity.drawers, 1, 'exactly one drawer exists');
            assertEqual(scene.detailReads.length, reads, '0 log reads during the tick');
            await shot('phase9-step2-drawer-tick');
            return `${opened.drawer.elapsed} → ${after.drawer.elapsed} · 0 reads · sections kept`;
        },
    },
    {
        id: 'step-3',
        title: '30 s of mode switches, ticks and resizes: no collect, one grid, no duplicate nodes',
        async run({ page, scene, pumpState, shot }) {
            await goTo(page, scene, pumpState, 'agents', 'live');
            const refreshes = scene.refreshes.length;
            for (let iteration = 0; iteration < 30; iteration++) {
                await clickMode(page, scene, pumpState, iteration % 2 === 0 ? 'completed' : 'all');
                scene.clock.now = new Date(scene.clock.now.getTime() + 1_000);
                assert(scene.tick() !== 'rebuild', 'demo statuses cannot transition on a tick');
                if (iteration % 6 === 0) {
                    await page.setViewport(iteration % 12 === 0 ? 600 : 1280, 900);
                }
                await pump(page, scene, pumpState);
            }
            const shape = await page.evaluate(`(() => ({
                sections: document.querySelectorAll('.cw-agents-section').length,
                grids: document.querySelectorAll('.cw-agent-grid').length,
                drawers: document.querySelectorAll('#cw-agent-drawer').length,
                cards: document.querySelectorAll('.cw-agent-card').length,
            }))()`);
            assertEqual(shape.sections, 1, 'one section');
            assertEqual(shape.grids, 1, 'one grid — a re-render replaces, never appends');
            assert(shape.drawers <= 1, 'at most one drawer');
            assertEqual(shape.cards, 39, 'All still shows every card exactly once');
            assertEqual(scene.refreshes.length, refreshes, 'mode switches, ticks and resizes never collect');
            await page.setViewport(1280, 900);
            await pump(page, scene, pumpState);
            await shot('phase9-step3-modes-ticks');
            return `30 mode switches + ticks: 0 collects · 1 grid · ${shape.cards} cards`;
        },
    },
    {
        id: 'step-4',
        title: 'A tick aimed at another generation is ignored; the matching one is applied',
        async run({ page, scene, pumpState }) {
            await goTo(page, scene, pumpState, 'agents', 'live');
            const payload = scene.lastPost();
            const shape = await page.evaluate(`(() => {
                const main = document.getElementById('cw-main');
                const section = main.querySelector('.cw-agents-section');
                return {
                    generation: Number(main.getAttribute('data-agent-generation')),
                    mode: section.getAttribute('data-agent-mode'),
                    density: section.getAttribute('data-density'),
                    firstCard: main.querySelector('.cw-agent-card').getAttribute('data-card-id'),
                };
            })()`);
            assert(shape.firstCard, 'a card is on screen');
            assertEqual(shape.generation, payload.snapshot.generation, 'the document is stamped with the payload generation');
            assertEqual(shape.mode, payload.snapshot.mode, 'the section records the rendered mode');
            assertEqual(shape.density, payload.snapshot.density, 'the section records the rendered density');
            const first = shape.firstCard;
            const injected = `<div class="cw-card-cell" data-card-cell="${first}">`
                + `<article class="cw-agent-card" data-card-id="${first}">INJECTED</article></div>`;
            const post = (generation) => page.evaluate(`window.postMessage(JSON.parse(${JSON.stringify(JSON.stringify({
                type: 'agentsTick',
                mode: shape.mode,
                density: shape.density,
                generation,
                cards: [{ cellId: first, html: injected }],
            }))}), '*')`);

            await post(shape.generation + 1);
            await page.settle();
            const ignored = await page.evaluate(
                `document.getElementById('cw-main').textContent.indexOf('INJECTED')`,
            );
            assertEqual(ignored, -1, 'a tick from another generation is refused');

            await post(shape.generation);
            await page.settle();
            const applied = await page.evaluate(
                `document.getElementById('cw-main').textContent.indexOf('INJECTED')`,
            );
            assert(applied >= 0, 'the matching generation is applied');
            return `generation ${shape.generation}: stale refused, current applied`;
        },
    },
    {
        id: 'step-5',
        title: 'Completed mode: a clock jump is idle — durations are recorded, not ticking',
        async run({ page, scene, pumpState, shot }) {
            await goTo(page, scene, pumpState, 'agents', 'completed');
            const postsBefore = scene.posts.length;
            scene.clock.now = new Date(scene.clock.now.getTime() + 5 * 60_000);
            const outcome = scene.tick();
            assertEqual(outcome, 'idle', 'a completed-only grid has nothing to tick');
            assertEqual(scene.posts.length, postsBefore, 'an idle tick posts nothing');
            const view = await dom(page);
            assertEqual(view.cardCount, 12, 'the Completed grid is intact');
            await shot('phase9-step5-completed-idle');
            return 'Completed: 12 cards · +5 min → 0 posts';
        },
    },
];




async function runChecks(browser, checks, createSession, outDir, keepHtml) {
    for (const check of checks) {
        let session;
        let sceneIndex = 0;
        try {
            const nextSceneName = () => {
                const suffix = sceneIndex === 0 ? '' : `-${sceneIndex}`;
                return `${check.phase}-${check.id}${suffix}`;
            };
            session = await createSession(check.setup ?? {}, { name: nextSceneName(), keepHtml });
            // The dump is the DOM *at screenshot time*, not the document as it was
            // loaded, so an evidence pair really shows the state it claims.
            const shot = async (name) => {
                await storeShot(session.page, outDir, name, keepHtml);
            };
            const openAnother = async (options = {}) => {
                sceneIndex += 1;
                const scene = createScene(options.scene ?? {});
                const opened = await openScene(browser, scene, {
                    ...(options.page ?? {}),
                    name: nextSceneName(),
                    tempDir: session.tempDir,
                });
                return { ...opened, scene };
            };
            const detail = await check.run({
                page: session.page,
                scene: session.scene,
                pumpState: session.pumpState,
                shot,
                openAnother,
            });
            record(check.id, check.phase, check.title, true, detail);
            session.scene.dispose();
        } catch (error) {
            record(check.id, check.phase, check.title, false, error.message);
            try { session?.scene.dispose(); } catch { /* already gone */ }
        }
    }
}

/** One screenshot (+ optional live-DOM dump) named after the check observation. */
async function storeShot(page, outDir, name, keepHtml) {
    await page.screenshot(path.join(outDir, `${name}.png`));
    if (!keepHtml) { return; }
    const html = await page.evaluate('"<!DOCTYPE html>\\n" + document.documentElement.outerHTML');
    fs.writeFileSync(path.join(outDir, `${name}.html`), html, 'utf8');
}

function writeReport(outDir, extra) {
    const passed = results.filter((result) => result.ok).length;
    const failed = results.length - passed;
    const lines = [
        '# Agent Observatory — Phases 4–9 manual-step verification (browser-rendered)',
        '',
        `Generated: ${new Date().toISOString()}`,
        '',
        `- Checks: **${results.length}** — ${passed} passed, ${failed} failed`,
        `- Browser: ${extra.browser}`,
        `- Node: ${process.version}`,
        '',
        '| Phase | Step | Result | Observation |',
        '|---|---|---|---|',
        ...results.map((result) => `| ${result.phase} | ${result.id} — ${result.title} | ${result.ok ? '✅ pass' : '❌ fail'} | ${String(result.detail ?? '').replace(/\|/g, '\\|')} |`),
        '',
        'Each `shot` writes a PNG beside this report; with `--keep-html` the live DOM at',
        'the same moment is written next to it under the same name. The page under test is the',
        'real webview script and the real rendered markup (see the script header), loaded in a',
        'Chromium engine — a browser render, not a DOM stub.',
        '',
    ];
    fs.writeFileSync(path.join(outDir, 'report.md'), lines.join('\n'), 'utf8');
    fs.writeFileSync(
        path.join(outDir, 'report.json'),
        JSON.stringify({ generatedAt: new Date().toISOString(), browser: extra.browser, results }, null, 2),
        'utf8',
    );
    return { passed, failed };
}

/* ── main ─────────────────────────────────────────────────────────────────── */

function parseArgs(argv) {
    const options = { out: path.join(os.tmpdir(), 'cw-agent-observatory-ui'), keepHtml: false, only: null };
    for (let index = 0; index < argv.length; index++) {
        if (argv[index] === '--out') { options.out = path.resolve(argv[++index]); }
        else if (argv[index] === '--only') { options.only = argv[++index]; }
        else if (argv[index] === '--keep-html') { options.keepHtml = true; }
    }
    return options;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const browserPath = findBrowser();
    if (!browserPath) {
        console.log('[verify] no Chrome/Edge found — set CW_BROWSER_PATH to run the browser verification. NOT RUN (not a pass).');
        return 0;
    }

    fs.mkdirSync(options.out, { recursive: true });
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-ui-pages-'));
    const browser = await launchBrowser(browserPath);

    const createSession = async (setup = {}, scene = {}) => {
        const sceneUnderTest = createScene(setup.scene ?? {});
        const opened = await openScene(browser, sceneUnderTest, {
            ...(setup.page ?? {}),
            name: scene.name ?? 'scene',
            tempDir,
        });
        return { ...opened, scene: sceneUnderTest, tempDir };
    };

    const checks = [
        ...phase4Checks.map((check) => ({ ...check, phase: 'phase4' })),
        ...phase5Checks.map((check) => ({ ...check, phase: 'phase5' })),
        ...phase6Checks.map((check) => ({ ...check, phase: 'phase6' })),
        ...phase7Checks.map((check) => ({ ...check, phase: 'phase7' })),
        ...phase8Checks.map((check) => ({ ...check, phase: 'phase8' })),
        ...phase9Checks.map((check) => ({ ...check, phase: 'phase9' })),
    ].filter((check) => !options.only || `${check.phase}/${check.id}`.includes(options.only));

    try {
        await runChecks(browser, checks, createSession, options.out, options.keepHtml);
    } finally {
        await browser.close();
        if (!options.keepHtml) {
            try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* handles */ }
        }
    }

    const { passed, failed } = writeReport(options.out, { browser: browserPath });
    console.log(`\n[verify] ${passed}/${passed + failed} checks passed — report: ${path.join(options.out, 'report.md')}`);
    return failed === 0 ? 0 : 1;
}

main()
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
        console.error('[verify] crashed:', error);
        process.exitCode = 1;
    });

