/**
 * test/helpers/cpuProfileSummary.ts
 *
 * The analysis half of the performance harness: turn a V8 `.cpuprofile` (the
 * exact format VS Code's "Start Host Profile" / "Save Extension Host Profile"
 * writes) into the numbers a test can assert on.
 *
 * Why this exists
 * ---------------
 * A `.cpuprofile` is `nodes[] + samples[] + timeDeltas[]`; the cost of a frame
 * is the time of the samples that land *in* it. Reading that by hand in
 * DevTools answers "what is hot right now", but a test needs three things a
 * flame chart does not give directly:
 *
 *   1. **self time per function**, with the file it came from — so a budget can
 *      name `parseCopilotAgentSession` instead of "the extension";
 *   2. **owner attribution** — walking each sample up to the nearest frame that
 *      belongs to the code under test, which is how VS Code's own Running
 *      Extensions view splits a shared extension host between extensions;
 *   3. **event-loop stalls** — a single `timeDelta` far above the sampling
 *      interval is a synchronous block, which is the symptom users feel.
 *
 * The module is pure (no `vscode` import, no I/O) so both the e2e suite and the
 * unit tests can use it, and so it can be pointed at a profile captured by hand
 * from the IDE.
 */

/** One V8 call-frame node (only the fields we read). */
export interface CpuProfileNode {
    id: number;
    callFrame: {
        functionName: string;
        scriptId: string;
        url: string;
        /** Zero-based line number. */
        lineNumber: number;
        columnNumber: number;
    };
    children?: number[];
}

/** A saved V8 CPU profile. */
export interface CpuProfile {
    startTime: number;
    endTime: number;
    nodes: CpuProfileNode[];
    samples: number[];
    timeDeltas: number[];
}

/** Self time of one function. */
export interface CpuFunctionCost {
    functionName: string;
    url: string;
    lineNumber: number;
    selfMs: number;
    samples: number;
}

/** A synchronous block: one sampling gap far above the profiler interval. */
export interface CpuStall {
    ms: number;
    atSample: number;
    /** Leaf-first frame names, root last. */
    stack: string[];
}

/** Everything a budget assertion needs. */
export interface CpuProfileSummary {
    /** Summed sample deltas (the CPU-time window the profiler actually saw). */
    windowMs: number;
    sampleCount: number;
    /** Sorted by self time, descending. */
    selfMs: CpuFunctionCost[];
    /** Self time per script URL (same order). */
    byUrl: Array<{ url: string; selfMs: number }>;
    /** Owner name → attributed ms (only owners the caller asked for). */
    ownerMs: Record<string, number>;
    /** Gaps >= `stallMs`, largest first. */
    stalls: CpuStall[];
    stallTotalMs: number;
    maxGapMs: number;
}

/** How to read the profile. */
export interface CpuProfileSummaryOptions {
    /**
     * Name the owner of a script URL, or `undefined` when the frame belongs to
     * neither the code under test nor a named dependency. Frames without an
     * owner are attributed to no one, so `ownerMs` is a *floor* of the time.
     */
    ownerOf?: (url: string, functionName: string) => string | undefined;
    /**
     * A gap >= this many ms counts as a stall. V8 samples every ~1 ms, so a
     * 50 ms gap is 50 samples' worth of synchronous work (or an idle tick, which
     * is why stalls are reported, not asserted, without a stack in them).
     */
    stallMs?: number;
    /** Cap on retained stall entries (largest kept). */
    maxStalls?: number;
    /** Cap on retained `selfMs` entries. */
    topFunctions?: number;
    /**
     * Drop the first delta by default: it measures the time between
     * `Profiler.start` and the first sample, i.e. before the workload began.
     */
    skipFirstSample?: boolean;
}

const DEFAULT_STALL_MS = 20;
const DEFAULT_MAX_STALLS = 20;
const DEFAULT_TOP_FUNCTIONS = 25;

/** `functionName` of an anonymous frame. */
const ANON = '(anonymous)';

/** Human-readable frame, e.g. `getEvents (src/logs/logEventStore.ts:320)`. */
export function frameLabel(node: CpuProfileNode | undefined): string {
    if (!node) { return ANON; }
    const { functionName, url, lineNumber } = node.callFrame;
    const name = functionName.length > 0 ? functionName : ANON;
    if (!url) { return `${name} (native)`; }
    return `${name} (${url}:${lineNumber + 1})`;
}

/** Owner attribution for a Node module path (`…/out/src/logs/x.js` → `src/logs/x.js`). */
export function ownerFromModulePath(url: string, root = 'src'): string | undefined {
    if (!url) { return undefined; }
    const normalized = url.replace(/\\/g, '/');
    const marker = `/${root}/`;
    const at = normalized.lastIndexOf(marker);
    if (at < 0) { return undefined; }
    return normalized.slice(at + 1);
}


/**
 * Read a profile into self time, owner attribution and stalls.
 *
 * Safe on malformed input (a truncated/partial profile yields a zeroed
 * summary) because the e2e suite must fail on the *budget*, never on the parse.
 */
export function summarizeCpuProfile(
    profile: CpuProfile | undefined,
    options: CpuProfileSummaryOptions = {}
): CpuProfileSummary {
    const empty: CpuProfileSummary = {
        windowMs: 0,
        sampleCount: 0,
        selfMs: [],
        byUrl: [],
        ownerMs: {},
        stalls: [],
        stallTotalMs: 0,
        maxGapMs: 0,
    };
    if (!profile || !Array.isArray(profile.nodes) || !Array.isArray(profile.samples)) {
        return empty;
    }

    const stallThresholdUs = (options.stallMs ?? DEFAULT_STALL_MS) * 1000;
    const maxStalls = options.maxStalls ?? DEFAULT_MAX_STALLS;
    const topFunctions = options.topFunctions ?? DEFAULT_TOP_FUNCTIONS;

    const byId = new Map<number, CpuProfileNode>();
    const parentOf = new Map<number, number>();
    for (const node of profile.nodes) {
        byId.set(node.id, node);
        for (const child of node.children ?? []) { parentOf.set(child, node.id); }
    }

    const deltas = profile.timeDeltas ?? [];
    const samples = profile.samples;
    const firstIndex = options.skipFirstSample === false ? 0 : 1;

    const selfByNode = new Map<number, number>();
    const ownerTotals: Record<string, number> = {};
    const stalls: CpuStall[] = [];
    let windowUs = 0;
    let maxGapUs = 0;
    let sampleCount = 0;

    const stackOf = (id: number): string[] => {
        const frames: string[] = [];
        let current: number | undefined = id;
        let guard = 0;
        while (current !== undefined && guard++ < 200) {
            frames.push(frameLabel(byId.get(current)));
            current = parentOf.get(current);
        }
        return frames;
    };

    for (let i = 0; i < samples.length; i++) {
        if (i < firstIndex) { continue; }
        const deltaUs = deltas[i] ?? 0;
        windowUs += deltaUs;
        if (deltaUs > maxGapUs) { maxGapUs = deltaUs; }
        sampleCount++;

        const leafId = samples[i];
        selfByNode.set(leafId, (selfByNode.get(leafId) ?? 0) + deltaUs);

        // Owner attribution: nearest ancestor that the caller recognizes.
        if (options.ownerOf) {
            let current: number | undefined = leafId;
            let guard = 0;
            while (current !== undefined && guard++ < 200) {
                const node = byId.get(current);
                if (!node) { break; }
                const owner = options.ownerOf(node.callFrame.url, node.callFrame.functionName);
                if (owner) {
                    ownerTotals[owner] = (ownerTotals[owner] ?? 0) + deltaUs;
                    break;
                }
                current = parentOf.get(current);
            }
        }

        if (deltaUs >= stallThresholdUs) {
            stalls.push({ ms: deltaUs / 1000, atSample: i, stack: stackOf(leafId) });
        }
    }

    const selfTotals = new Map<string, CpuFunctionCost>();
    const urlTotals = new Map<string, number>();
    for (const [nodeId, us] of selfByNode) {
        const node = byId.get(nodeId);
        if (!node) { continue; }
        const { functionName, url, lineNumber } = node.callFrame;
        const key = `${functionName}\u0000${url}\u0000${lineNumber}`;
        const existing = selfTotals.get(key);
        if (existing) {
            existing.selfMs += us / 1000;
            existing.samples++;
        } else {
            selfTotals.set(key, {
                functionName: functionName.length > 0 ? functionName : ANON,
                url,
                lineNumber,
                selfMs: us / 1000,
                samples: 1,
            });
        }
        urlTotals.set(url, (urlTotals.get(url) ?? 0) + us / 1000);
    }

    stalls.sort((a, b) => b.ms - a.ms);

    return {
        windowMs: windowUs / 1000,
        sampleCount,
        selfMs: [...selfTotals.values()].sort((a, b) => b.selfMs - a.selfMs).slice(0, topFunctions),
        byUrl: [...urlTotals.entries()]
            .map(([url, selfMs]) => ({ url, selfMs }))
            .sort((a, b) => b.selfMs - a.selfMs),
        ownerMs: Object.fromEntries(
            Object.entries(ownerTotals).map(([owner, us]) => [owner, us / 1000])
        ),
        stalls: stalls.slice(0, maxStalls),
        stallTotalMs: stalls.reduce((total, stall) => total + stall.ms, 0),
        maxGapMs: maxGapUs / 1000,
    };
}

/** One block per measured phase, printed by the harness (and copied into CI logs). */
export function formatSummary(summary: CpuProfileSummary, label: string, limit = 10): string {
    const lines = [`── ${label}: window ${summary.windowMs.toFixed(1)}ms, ${summary.sampleCount} samples`];
    for (const cost of summary.selfMs.slice(0, limit)) {
        lines.push(
            `   ${cost.selfMs.toFixed(1).padStart(8)}ms  ${cost.functionName} (${cost.url || 'native'}:${cost.lineNumber + 1})`
        );
    }
    const owners = Object.entries(summary.ownerMs).sort((a, b) => b[1] - a[1]);
    if (owners.length > 0) {
        lines.push(`   owners: ${owners.map(([name, ms]) => `${name} ${ms.toFixed(1)}ms`).join(', ')}`);
    }
    lines.push(
        `   stalls: ${summary.stalls.length} totaling ${summary.stallTotalMs.toFixed(1)}ms, max gap ${summary.maxGapMs.toFixed(1)}ms`
    );
    return lines.join('\n');
}
