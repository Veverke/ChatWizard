/**
 * src/agents/agentTickScheduler.ts
 *
 * The **one** timer of the Agents section (work plan Phase 9): a 1 Hz recompute
 * that runs *only* while the section is visible.
 *
 * The scheduler owns the lifecycle, not the work: the panel tells it when to be
 * active (route is `agents`, the tab is visible) and supplies a `tick` callback
 * that is cheap by construction (`AgentDashboardView.tick()` — no queries). A
 * hidden section, a disposed panel or a Chats route stops the timer outright, so
 * a background tab performs **zero** work (§3.6), and `dispose()` leaves no
 * interval behind (the leak guard in `agents.refresh.test.ts` asserts it).
 *
 * The timer is injected, so the tests drive it deterministically instead of
 * sleeping for seconds.
 */

import { AGENT_TICK_INTERVAL_MS } from './agentLiveTick';

/** The two timer calls the scheduler uses (injected so a test owns time). */
export interface AgentTickTimer {
    set(handler: () => void, intervalMs: number): unknown;
    clear(handle: unknown): void;
}

/** Production timers. A 1 Hz callback that never overlaps itself. */
export const realAgentTickTimer: AgentTickTimer = {
    set: (handler, intervalMs) => setInterval(handler, intervalMs),
    clear: (handle) => { clearInterval(handle as ReturnType<typeof setInterval>); },
};

export interface AgentTickSchedulerDeps {
    /** One tick: recompute from in-memory state and post the difference. */
    tick: () => void;
    /** `chatwizard` tick cadence; `<= 0` disables the timer entirely. */
    intervalMs?: number;
    timer?: AgentTickTimer;
    log?: (line: string) => void;
}

export class AgentTickScheduler {
    private readonly _deps: AgentTickSchedulerDeps;
    private readonly _timer: AgentTickTimer;
    private readonly _intervalMs: number;
    private _handle: unknown;
    private _active = false;
    private _disposed = false;
    private _failures = 0;

    constructor(deps: AgentTickSchedulerDeps) {
        this._deps = deps;
        this._timer = deps.timer ?? realAgentTickTimer;
        const configured = deps.intervalMs;
        // `0` and negatives are a documented opt-out, not "use the default":
        // only a missing/unusable value falls back to the 1 Hz cadence.
        this._intervalMs = typeof configured === 'number' && Number.isFinite(configured)
            ? Math.max(0, Math.floor(configured))
            : AGENT_TICK_INTERVAL_MS;
    }

    /** True while an interval is scheduled (the leak guard reads this). */
    get isRunning(): boolean {
        return this._active;
    }

    /** The cadence actually used (`<= 0` disables it). */
    get intervalMs(): number {
        return this._intervalMs;
    }

    /**
     * Start or stop the timer. Idempotent — the panel calls it on every route
     * change and every view-state change, and starting twice must not create a
     * second interval.
     */
    setActive(active: boolean): void {
        if (this._disposed) { return; }
        if (active === this._active) { return; }
        this._active = active;
        if (!active) {
            this._stop();
            return;
        }
        if (this._intervalMs <= 0) {
            // Explicitly disabled (tests, or an operator opt-out): no timer.
            this._active = false;
            return;
        }
        this._handle = this._timer.set(() => this._run(), this._intervalMs);
    }

    /** One tick now, as the timer would run it. */
    runNow(): void {
        if (this._disposed || !this._active) { return; }
        this._run();
    }

    dispose(): void {
        if (this._disposed) { return; }
        this._disposed = true;
        this._active = false;
        this._stop();
    }

    /* ── Internals ────────────────────────────────────────────────────────── */

    private _run(): void {
        if (this._disposed || !this._active) { return; }
        try {
            this._deps.tick();
        } catch (error) {
            // A throwing tick must not kill the interval — but it must not spam
            // either: one line, then silence for this scheduler.
            if (this._failures === 0) {
                this._deps.log?.(`[agents] tick failed (non-fatal): ${String(error)}`);
            }
            this._failures++;
        }
    }

    private _stop(): void {
        if (this._handle === undefined) { return; }
        const handle = this._handle;
        this._handle = undefined;
        try {
            this._timer.clear(handle);
        } catch {
            // A timer that cannot be cleared is already gone.
        }
    }
}
