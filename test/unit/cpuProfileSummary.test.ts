/**
 * test/unit/cpuProfileSummary.test.ts
 *
 * Locks the arithmetic of the performance harness before it is trusted to fail
 * a build: self time, owner attribution, stall detection and the "skip the first
 * delta" rule are exactly the numbers the e2e budgets assert on, so a bug here
 * would either hide a regression or invent one.
 *
 * The fixture is a miniature of a real ChatWizard profile: a timer callback
 * entering `parseCopilotAgentSession`, which calls into native `JSON.parse`.
 */

import * as assert from 'assert';
import {
    CpuProfile,
    ownerFromModulePath,
    summarizeCpuProfile,
} from '../helpers/cpuProfileSummary';

const OUT = (module: string): string => `c:/src/My Repo/out/src/${module}`;

/** One profile node; `children` are ids. */
function node(id: number, functionName: string, url: string, lineNumber: number, children: number[] = []) {
    return {
        id,
        callFrame: { functionName, scriptId: String(id), url, lineNumber, columnNumber: 0 },
        children,
    };
}

/**
 * root → processTimers → (anon) → parseCopilotAgentSession → JSON.parse
 * with 1 ms of idle, then 1 + 5 + 3 ms of work.
 */
function fixture(): CpuProfile {
    return {
        startTime: 0,
        endTime: 10_000,
        nodes: [
            node(1, '(root)', '', 0, [2]),
            node(2, 'processTimers', 'node:internal/timers', 500, [3]),
            node(3, '(anonymous)', OUT('watcher/fileWatcher.js'), 2230, [4]),
            node(4, 'parseCopilotAgentSession', OUT('parsers/copilotAgent.js'), 488, [5]),
            node(5, 'parse', '', 0, []),
        ],
        samples: [1, 2, 4, 5],
        timeDeltas: [1000, 1000, 5000, 3000],
    };
}

suite('cpuProfileSummary — reading a V8 profile', () => {
    test('the first delta is dropped, so the window is the work, not the start latency', () => {
        const summary = summarizeCpuProfile(fixture());
        // `timeDeltas` are microseconds in a V8 profile: 1000 + 5000 + 3000 µs.
        assert.strictEqual(summary.windowMs, 9, 'only samples from index 1 on count');
        assert.strictEqual(summary.sampleCount, 3);

        const all = summarizeCpuProfile(fixture(), { skipFirstSample: false });
        assert.strictEqual(all.windowMs, 10, 'all four deltas: 1000 + 1000 + 5000 + 3000 µs');
        assert.strictEqual(all.sampleCount, 4);
    });

    test('self time is per function, largest first, with the file it came from', () => {
        const summary = summarizeCpuProfile(fixture());
        assert.deepStrictEqual(
            summary.selfMs.map((cost) => [cost.functionName, cost.selfMs]),
            [
                ['parseCopilotAgentSession', 5],
                ['parse', 3],
                ['processTimers', 1],
            ]
        );
        assert.strictEqual(summary.selfMs[0].url, OUT('parsers/copilotAgent.js'));
        assert.strictEqual(summary.selfMs[0].lineNumber, 488);
    });

    test('self time adds up to the window (shares are meaningful)', () => {
        const summary = summarizeCpuProfile(fixture());
        const total = summary.selfMs.reduce((sum, cost) => sum + cost.selfMs, 0);
        assert.strictEqual(total, summary.windowMs);
    });

    test('owner attribution walks up to the nearest recognised frame', () => {
        const summary = summarizeCpuProfile(fixture(), {
            ownerOf: (url, functionName) =>
                url.includes('/parsers/') || functionName === 'parseCopilotAgentSession'
                    ? 'parsers'
                    : undefined,
        });
        // Native JSON.parse (3 ms) sits *under* the parser, so it belongs to it.
        assert.deepStrictEqual(summary.ownerMs, { parsers: 8 });
    });

    test('unrecognised frames are attributed to nobody rather than to a guess', () => {
        const summary = summarizeCpuProfile(fixture(), { ownerOf: () => undefined });
        assert.deepStrictEqual(summary.ownerMs, {});
    });

    test('a gap at or above the threshold is a stall, with its stack', () => {
        const summary = summarizeCpuProfile(fixture(), { stallMs: 3 });
        assert.strictEqual(summary.stalls.length, 2, '5 ms and 3 ms gaps');
        assert.strictEqual(summary.stalls[0].ms, 5);
        assert.strictEqual(summary.stalls[0].stack[0], 'parseCopilotAgentSession (c:/src/My Repo/out/src/parsers/copilotAgent.js:489)');
        assert.strictEqual(summary.stallTotalMs, 8);
        assert.strictEqual(summary.maxGapMs, 5);
    });

    test('a profile without stalls reports none (no invented findings)', () => {
        const summary = summarizeCpuProfile(fixture(), { stallMs: 50 });
        assert.strictEqual(summary.stalls.length, 0);
        assert.strictEqual(summary.stallTotalMs, 0);
    });

    test('a truncated profile summarizes to zero instead of throwing', () => {
        const broken = { startTime: 0, endTime: 0 } as unknown as CpuProfile;
        const summary = summarizeCpuProfile(broken);
        assert.strictEqual(summary.windowMs, 0);
        assert.deepStrictEqual(summary.selfMs, []);
        assert.deepStrictEqual(summary.stalls, []);
        assert.deepStrictEqual(summarizeCpuProfile(undefined).byUrl, []);
    });
});

suite('cpuProfileSummary — module path attribution', () => {
    test('an out/ module is named relative to src/', () => {
        assert.strictEqual(
            ownerFromModulePath('c:\\src\\ChatWizard\\out\\src\\logs\\logEventStore.js'),
            'src/logs/logEventStore.js'
        );
    });

    test('a path outside the tree has no owner', () => {
        assert.strictEqual(ownerFromModulePath('node:internal/timers'), undefined);
        assert.strictEqual(ownerFromModulePath(''), undefined);
    });
});
