/**
 * test/helpers/perfProbe.ts
 *
 * Measures a workload running **inside the extension host**, the same thread —
 * and the same V8 CPU profiler — that VS Code's "Developer: Start Extension Host
 * Profile" records. That command cannot be driven from an extension-host test
 * (it lives in the renderer and needs the host relaunched with `--inspect`), but
 * the thing it records is exactly a `Profiler.start()`/`Profiler.stop()` pair
 * over the extension host isolate, which is what this probe does through
 * `node:inspector`. The resulting `.cpuprofile` is the same format the IDE
 * saves, so a failing run can be opened in Chrome DevTools or VS Code.
 *
 * Two independent measurements, deliberately:
 *
 *   - the **CPU profile** answers "which of our functions burned the time"
 *     (`summarizeCpuProfile`);
 *   - a **monitorEventLoopDelay** histogram answers "did we block the host",
 *     which a profile alone cannot: a sample-based profile happily reports 100 %
 *     CPU for work spread over frames that never blocked anything, and it cannot
 *     tell a 200 ms synchronous parse from 200 one-millisecond callbacks.
 *
 * The probe is self-calibrating: `measureProbeOverhead()` records the cost of the
 * mechanism itself, so a suite can show that the numbers it asserts on are not an
 * artefact of the profiler.
 */

import { Session } from 'inspector';
import { monitorEventLoopDelay } from 'perf_hooks';
import * as fs from 'fs';
import * as path from 'path';
import {
    CpuProfile,
    CpuProfileSummary,
    CpuProfileSummaryOptions,
    summarizeCpuProfile,
} from './cpuProfileSummary';

/** Result of one measured phase. */
export interface PerfProbeSample {
    label: string;
    /** Wall-clock length of the workload. */
    wallMs: number;
    /** CPU time this process burned during it (user + system). */
    cpuMs: number;
    eventLoop: { p50Ms: number; p99Ms: number; maxMs: number };
    profile: CpuProfileSummary;
    /** Where the raw `.cpuprofile` landed, when requested. */
    profilePath?: string;
}

/** How to run the probe. */
export interface PerfProbeOptions {
    /** Directory that receives `<label>.cpuprofile`; omit to skip writing. */
    profileDir?: string;
    /** Owner attribution forwarded to `summarizeCpuProfile`. */
    ownerOf?: CpuProfileSummaryOptions['ownerOf'];
    /** Stall threshold in ms (default 20). */
    stallMs?: number;
}

/** Run one `Profiler` method and await its result. */
function post<T>(session: Session, method: string, params?: Record<string, unknown>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const onResult = (err: Error | null, result?: unknown): void => {
            if (err) { reject(err); } else { resolve(result as T); }
        };
        if (params) {
            session.post(method, params, onResult);
        } else {
            session.post(method, onResult);
        }
    });
}

/** Sanitize a label into a file name. */
function fileNameOf(label: string): string {
    return `${label.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'profile'}.cpuprofile`;
}

/** Cost of the mechanism itself — a suite prints this so its budgets are honest. */
export async function measureProbeOverhead(): Promise<number> {
    const sample = await measurePhase('probe-overhead', () => { /* empty */ });
    return sample.wallMs;
}

/** One line per phase, for the console report a perf suite always prints. */
export function formatSample(sample: PerfProbeSample): string {
    const owners = Object.entries(sample.profile.ownerMs)
        .sort((a, b) => b[1] - a[1])
        .map(([name, ms]) => `${name} ${ms.toFixed(1)}ms`)
        .join(', ');
    const lines = [
        `[perf] ${sample.label}: wall ${sample.wallMs.toFixed(0)}ms, cpu ${sample.cpuMs.toFixed(0)}ms, ` +
        `loop p50 ${sample.eventLoop.p50Ms.toFixed(1)}ms / p99 ${sample.eventLoop.p99Ms.toFixed(1)}ms / max ${sample.eventLoop.maxMs.toFixed(1)}ms`,
    ];
    if (owners.length > 0) { lines.push(`[perf]    owners: ${owners}`); }
    const hottest = sample.profile.selfMs.slice(0, 5)
        .map((cost) => `${cost.functionName} ${cost.selfMs.toFixed(1)}ms`)
        .join(', ');
    if (hottest.length > 0) { lines.push(`[perf]    hottest: ${hottest}`); }
    if (sample.profile.stalls.length > 0) {
        const worst = sample.profile.stalls[0];
        lines.push(
            `[perf]    stalls: ${sample.profile.stalls.length} totaling ${sample.profile.stallTotalMs.toFixed(1)}ms, ` +
            `worst ${worst.ms.toFixed(1)}ms in ${worst.stack.slice(0, 3).join(' < ')}`
        );
    }
    if (sample.profilePath) { lines.push(`[perf]    profile: ${sample.profilePath}`); }
    return lines.join('\n');
}

/**
 * Run `work` under the CPU profiler + event-loop monitor and summarize it.
 *
 * Sync and async workloads both work. The workload should be self-contained:
 * the probe measures everything the host does meanwhile (other extensions'
 * timers included), which is why the result carries owner attribution and not
 * only a bare total.
 */
export async function measurePhase(
    label: string,
    work: () => void | Promise<void>,
    options: PerfProbeOptions = {}
): Promise<PerfProbeSample> {
    const session = new Session();
    const eventLoop: ReturnType<typeof monitorEventLoopDelay> = monitorEventLoopDelay({ resolution: 10 });

    session.connect();
    try {
        eventLoop.enable();
        await post(session, 'Profiler.enable');
        await post(session, 'Profiler.setSamplingInterval', { interval: 1000 });
        await post(session, 'Profiler.start');

        const cpuBefore = process.cpuUsage();
        const startedAt = Date.now();
        try {
            await work();
        } finally {
            const wallMs = Date.now() - startedAt;
            const cpu = process.cpuUsage(cpuBefore);
            eventLoop.disable();
            const { profile } = await post<{ profile: CpuProfile }>(session, 'Profiler.stop');

            let profilePath: string | undefined;
            if (options.profileDir) {
                fs.mkdirSync(options.profileDir, { recursive: true });
                profilePath = path.join(options.profileDir, fileNameOf(label));
                fs.writeFileSync(profilePath, JSON.stringify(profile));
            }

            const summary = summarizeCpuProfile(profile, {
                ownerOf: options.ownerOf,
                stallMs: options.stallMs,
            });

            return {
                label,
                wallMs,
                cpuMs: (cpu.user + cpu.system) / 1000,
                eventLoop: {
                    p50Ms: eventLoop.percentile(50) / 1e6,
                    p99Ms: eventLoop.percentile(99) / 1e6,
                    maxMs: eventLoop.max / 1e6,
                },
                profile: summary,
                profilePath,
            };
        }
    } finally {
        eventLoop.disable();
        try { await post(session, 'Profiler.disable'); } catch { /* already stopped */ }
        session.disconnect();
    }
}
