/**
 * scripts/lib/testTiers.mjs
 *
 * Splits the compiled test suite into the two tiers the runners in this repo use:
 *
 *   • **node** — no module in the test's `require()` closure needs the VS Code
 *     extension host, so the file can run in a plain Node process (see
 *     `scripts/fast-tests.mjs`). This is the fast tier: no window, no extension
 *     activation, and Mocha can shard it across `--parallel` workers.
 *
 *   • **host** — something in the closure requires `vscode`, so the file must run
 *     inside the extension host (`vscode-test`, see `scripts/host-tests.mjs`).
 *
 * Why classify from the compiled output instead of a hand-kept list: the moment a
 * "pure" module starts importing `vscode`, every test that reaches it silently
 * becomes host-bound. A list would drift; the require graph cannot.
 *
 * The graph is also what makes `--changed` cheap: a test is in scope when its own
 * source changed, or when any module it requires did.
 */

import * as fs from 'fs';
import * as path from 'path';

/** Modules that only exist inside the extension host. */
export const HOST_ONLY_MODULES = new Set(['vscode']);

/** Where the compiled tests live, relative to the repository root. */
export const OUT_TEST_DIR = path.join('out', 'test');

/**
 * Suites that must not share a run with the rest of the host tier.
 *
 * `perfHotPaths` records a CPU profile through `node:inspector`; V8 block
 * coverage (which `test:coverage` turns on for the whole run) corrupts that
 * profile, and the profile's timing budgets are meaningless on a runner that is
 * also executing other tests. It has its own command — `npm run test:perf` — and
 * skips itself when `NODE_V8_COVERAGE` is set.
 */
export const SEPARATE_SUITES = new Set(['perfHotPaths.e2e.test.js']);

/**
 * Test groups, mirroring the labels in `.vscode-test.mjs`. `integration` is a
 * host-only folder by construction (it drives real tree views and webview panels).
 */
export const TEST_GROUPS = {
    unit: ['out/test/unit/*.test.js'],
    e2e: ['out/test/e2e/*.test.js', 'out/test/e2e/mcp/**/*.test.js'],
    integration: ['out/test/e2e/integration/**/*.test.js'],
};

// ── Glob expansion ───────────────────────────────────────────────────────────

/**
 * Expands the small glob dialect this repository uses (`*`, `**`, literal
 * segments) against `root`, returning absolute paths.
 *
 * `fs.globSync` would be shorter but only exists from Node 22; CI runs Node 20.
 *
 * @param {string} root Absolute directory the pattern is relative to.
 * @param {string} pattern POSIX-style pattern, e.g. `out/test/e2e/mcp/**\/*.test.js`.
 * @returns {string[]} Absolute file paths, sorted for determinism.
 */
export function expandGlob(root, pattern) {
    const segments = pattern.split('/').filter(Boolean);
    const found = [];

    const walk = (dir, index) => {
        if (index === segments.length) {
            try { if (fs.statSync(dir).isFile()) { found.push(dir); } } catch { /* vanished */ }
            return;
        }

        const segment = segments[index];
        if (segment === '**') {
            // Zero directories…
            walk(dir, index + 1);
            // …or any number of them.
            for (const entry of readDir(dir)) {
                if (entry.isDirectory()) { walk(path.join(dir, entry.name), index); }
            }
            return;
        }

        if (!segment.includes('*')) {
            walk(path.join(dir, segment), index + 1);
            return;
        }

        const matcher = new RegExp(`^${segment.split('*').map(escapeRegExp).join('[^/]*')}$`);
        for (const entry of readDir(dir)) {
            if (matcher.test(entry.name)) { walk(path.join(dir, entry.name), index + 1); }
        }
    };

    walk(root, 0);
    return found.sort();
}

function readDir(dir) {
    try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}


// ── Require graph ────────────────────────────────────────────────────────────

const REQUIRE_PATTERN = /\brequire\(\s*(['"])([^'"\n]+)\1\s*\)/g;

/**
 * Module specifiers a compiled file pulls in.
 *
 * The sources are TypeScript; `tsc` emits CommonJS (`require(...)`), so a regex
 * over the emitted JS is enough — no parser, no runtime.
 *
 * @param {string} source Compiled JavaScript.
 * @returns {string[]}
 */
export function parseRequires(source) {
    const specifiers = [];
    let match;
    while ((match = REQUIRE_PATTERN.exec(source)) !== null) {
        specifiers.push(match[2]);
    }
    return specifiers;
}

/**
 * Resolves a relative `require()` specifier to the file Node would load, or
 * `undefined` when the module lives in `node_modules` (or does not exist).
 */
function resolveLocal(fromFile, specifier) {
    if (!specifier.startsWith('.')) { return undefined; }
    const base = path.resolve(path.dirname(fromFile), specifier);
    for (const candidate of [base, `${base}.js`, `${base}.json`, `${base}.node`,
                             path.join(base, 'index.js')]) {
        try { if (fs.statSync(candidate).isFile()) { return candidate; } } catch { /* next */ }
    }
    return undefined;
}

/**
 * Builds a memoized "does this module reach `vscode`?" predicate.
 *
 * Depth-first with a memo, so the whole graph is walked once per process even
 * though every test file is asked the same question.
 */
function createReachability() {
    /** @type {Map<string, boolean>} */
    const memo = new Map();

    return function reachesHost(file) {
        const known = memo.get(file);
        if (known !== undefined) { return known; }

        // Mark as in-progress (`false`) so a require cycle terminates.
        memo.set(file, false);

        let source;
        try { source = fs.readFileSync(file, 'utf8'); } catch { return false; }

        let host = false;
        for (const specifier of parseRequires(source)) {
            if (HOST_ONLY_MODULES.has(specifier)) { host = true; break; }
            const dependency = resolveLocal(file, specifier);
            if (dependency && reachesHost(dependency)) { host = true; break; }
        }

        memo.set(file, host);
        return host;
    };
}


// ── Classification ───────────────────────────────────────────────────────────

/**
 * The first module on the shortest path from `entry` to a host-only module.
 *
 * Diagnostic only (`--list` prints it): it answers "what drags this test into the
 * extension host?" with the module a refactor has to decouple, rather than with
 * the test file that merely inherits the problem.
 *
 * @param {string} entry Absolute path to a compiled test file.
 * @returns {{ module: string, chain: string[] } | undefined}
 */
export function explainHostDependency(entry) {
    const seen = new Set();
    /** @type {string[][]} */
    const queue = [[entry]];

    while (queue.length > 0) {
        const chain = queue.shift();
        const file = chain[chain.length - 1];
        if (seen.has(file)) { continue; }
        seen.add(file);

        let source;
        try { source = fs.readFileSync(file, 'utf8'); } catch { continue; }

        for (const specifier of parseRequires(source)) {
            if (HOST_ONLY_MODULES.has(specifier)) { return { module: file, chain }; }
            const dependency = resolveLocal(file, specifier);
            if (dependency && !seen.has(dependency)) { queue.push([...chain, dependency]); }
        }
    }
    return undefined;
}

/**
 * One classified test file.
 * @typedef {object} ClassifiedTest
 * @property {string} file Absolute path to the compiled test.
 * @property {string} source Absolute path to the TypeScript source.
 * @property {'node'|'host'} tier
 * @property {string[]} modules Absolute paths of every compiled module the test
 *   requires, itself included — the `--changed` filter uses this.
 */

/**
 * Classifies every test matched by {@link TEST_GROUPS}.
 *
 * @param {object} options
 * @param {string} options.root Repository root (absolute).
 * @param {(keyof typeof TEST_GROUPS)[]} [options.groups] Defaults to all groups.
 * @returns {ClassifiedTest[]} Sorted by `file`.
 */
export function classifyTests({ root, groups = Object.keys(TEST_GROUPS) }) {
    const reachesHost = createReachability();
    /** @type {ClassifiedTest[]} */
    const classified = [];

    for (const group of groups) {
        for (const pattern of TEST_GROUPS[group]) {
            for (const file of expandGlob(root, pattern)) {
                classified.push({
                    file,
                    source: compiledToSource(root, file),
                    tier: reachesHost(file) ? 'host' : 'node',
                    modules: collectClosure(file),
                });
            }
        }
    }

    return classified.sort((a, b) => a.file.localeCompare(b.file));
}

/** `…/out/test/unit/foo.test.js` → `…/test/unit/foo.test.ts`. */
export function compiledToSource(root, compiledFile) {
    const relative = path.relative(root, compiledFile).replace(/\\/g, '/');
    return path.join(root, relative.replace(/^out\//, '').replace(/\.js$/, '.ts'));
}

/**
 * Every compiled module reachable from `entry`, `entry` included.
 * @returns {string[]}
 */
function collectClosure(entry) {
    const seen = new Set();
    const stack = [entry];
    while (stack.length > 0) {
        const file = stack.pop();
        if (seen.has(file)) { continue; }
        seen.add(file);

        let source;
        try { source = fs.readFileSync(file, 'utf8'); } catch { continue; }
        for (const specifier of parseRequires(source)) {
            const dependency = resolveLocal(file, specifier);
            if (dependency && !seen.has(dependency)) { stack.push(dependency); }
        }
    }
    return [...seen];
}

// ── Changed-file filter ──────────────────────────────────────────────────────

/**
 * Narrows the suite to the tests a change can affect.
 *
 * @param {ClassifiedTest[]} tests
 * @param {string[]} changedFiles Paths reported by git (repo-relative, `/` or `\`).
 * @param {string} root Repository root (absolute).
 * @returns {ClassifiedTest[]}
 */
export function filterToChanged(tests, changedFiles, root) {
    const changed = new Set(
        changedFiles
            .map((file) => path.resolve(root, file.trim()))
            .filter((file) => file.endsWith('.ts')),
    );
    if (changed.size === 0) { return []; }

    return tests.filter((test) => {
        if (changed.has(test.source)) { return true; }
        // A module the test loads changed: re-run it, even though the test file itself did not.
        return test.modules.some((module) => changed.has(compiledToSource(root, module)));
    });
}
