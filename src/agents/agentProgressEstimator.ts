/**
 * src/agents/agentProgressEstimator.ts
 *
 * Progress derivation — §10.3. Strategies are tried in priority order and the
 * first that produces a number wins; the basis is always reported so the UI can
 * render estimates with `~` and a hatched bar instead of a fact.
 *
 * Rules enforced here:
 *  - `100` is never reported without a terminal signal (a `complete` planner
 *    step, or a concluding assistant message after verification).
 *  - **Monotonic while live:** a re-parse that produces a lower estimate keeps
 *    the previously published value.
 *  - **Frozen once the execution ends:** the function never reads a clock, so a
 *    completed execution's value cannot drift; the builder simply stops
 *    re-deriving it from newer events.
 *  - A malformed planner/todo payload degrades to the next strategy and
 *    eventually to `unknown` — it never throws.
 */

import { LogEvent, PlannerStepEvent, ToolCallEvent } from '../logs/types';
import { AgentProgress, AgentProgressBasis, AgentProgressConfidence } from './types';

/** Tools that persist a todo list (Copilot's `manage_todo_list` is the observed one). */
const TODO_TOOL_NAMES: ReadonlySet<string> = new Set([
    'manage_todo_list',
    'todo_write',
    'update_todo_list',
    'todowrite',
]);

/** Checkbox syntax sources write into todo lists and planner payloads. */
const TODO_ITEM_PATTERN = /\[(x|X|✔|✓|\s)\]/g;

export interface AgentProgressSignals {
    /** The execution's events, any order (the function sorts them chronologically). */
    events: readonly LogEvent[];
    /** A clean final assistant message follows the last tool call. */
    concluded?: boolean;
    /** The last published progress for this execution — the monotonic guard. */
    previous?: AgentProgress;
}

/** Unknown progress — `null` renders as `…` with no arc fill. */
function unknownProgress(): AgentProgress {
    return { percent: null, basis: 'unknown', confidence: 'low' };
}

function makeProgress(
    percent: number,
    basis: AgentProgressBasis,
    confidence: AgentProgressConfidence,
    completedSteps?: number,
    totalSteps?: number
): AgentProgress {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    const progress: AgentProgress = { percent: clamped, basis, confidence };
    if (completedSteps !== undefined) { progress.completedSteps = completedSteps; }
    if (totalSteps !== undefined) { progress.totalSteps = totalSteps; }
    return progress;
}

/** Epoch ms of an event's timestamp, sorting unusable values last. */
function eventTime(event: LogEvent): number {
    const parsed = Date.parse(event.timestamp);
    return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

/** Chronological copy — the estimator never mutates its input. */
export function chronological(events: readonly LogEvent[]): LogEvent[] {
    return [...events].sort((a, b) => eventTime(a) - eventTime(b));
}

/** Checkbox tally from free text, or `undefined` when the text holds no list. */
export function parseTodoProgress(text: string | undefined): { checked: number; total: number } | undefined {
    if (!text) { return undefined; }
    let checked = 0;
    let total = 0;
    TODO_ITEM_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TODO_ITEM_PATTERN.exec(text)) !== null) {
        total++;
        if (match[1] !== ' ') { checked++; }
    }
    return total > 0 ? { checked, total } : undefined;
}

/** Strategy 1 — planner steps (`PlannerStepEvent`). */
function plannerProgress(events: readonly LogEvent[]): AgentProgress | undefined {
    const steps = events.filter((event): event is PlannerStepEvent => event.type === 'plannerStep');
    if (steps.length === 0) { return undefined; }

    const completedSteps = steps.filter((step) => step.stepType === 'complete').length;
    if (completedSteps > 0) {
        return makeProgress(100, 'native-planner', 'high', completedSteps, steps.length);
    }

    // A `task_progress` notice carries the todo list itself: count its items.
    for (let index = steps.length - 1; index >= 0; index--) {
        const parsed = parseTodoProgress(steps[index].description) ?? parseTodoProgress(steps[index].raw);
        if (parsed) {
            return makeProgress(
                (parsed.checked / parsed.total) * 100,
                'native-planner',
                'high',
                parsed.checked,
                parsed.total
            );
        }
    }
    // Steps exist but carry no countable payload — fall through, never guess.
    return undefined;
}

/** `arguments` → text, tolerating a value that cannot be serialised. */
function stringifyArguments(args: Record<string, unknown> | undefined): string | undefined {
    if (!args) { return undefined; }
    try {
        return JSON.stringify(args);
    } catch {
        return undefined;
    }
}

/** Strategy 2 — a todo-list tool call (`manage_todo_list`). */
function todoProgress(events: readonly LogEvent[]): AgentProgress | undefined {
    const toolCalls = events.filter((event): event is ToolCallEvent => event.type === 'toolCall');
    for (let index = toolCalls.length - 1; index >= 0; index--) {
        const call = toolCalls[index];
        if (!TODO_TOOL_NAMES.has(call.toolName?.toLowerCase?.() ?? '')) { continue; }
        const haystack = [call.resultSummary, stringifyArguments(call.arguments)].filter(Boolean).join('\n');
        const parsed = parseTodoProgress(haystack);
        if (parsed) {
            return makeProgress(
                (parsed.checked / parsed.total) * 100,
                'native-todo',
                'medium',
                parsed.checked,
                parsed.total
            );
        }
    }
    return undefined;
}

/** Strategy 3 — reachable phase: analysis → mutation → verification → answer. */
function heuristicProgress(events: readonly LogEvent[], concluded: boolean): AgentProgress | undefined {
    if (events.length === 0) { return undefined; }

    let lastMutation = -1;
    let verificationAfterMutation = false;
    for (let index = 0; index < events.length; index++) {
        const event = events[index];
        if (event.type === 'fileOperation' || event.type === 'diff') {
            lastMutation = index;
        } else if (event.type === 'command' && lastMutation >= 0) {
            verificationAfterMutation = true;
        }
    }

    if (lastMutation < 0) { return makeProgress(20, 'phase-heuristic', 'low'); }
    if (!verificationAfterMutation) {
        return makeProgress(concluded ? 95 : 55, 'phase-heuristic', 'low');
    }
    // 100 requires the terminal signal; 80 is "verified, not answered yet".
    return makeProgress(concluded ? 100 : 80, 'phase-heuristic', 'low');
}

/**
 * Progress never decreases while live: a re-parse that loses evidence keeps the
 * previously published value (and its basis, which is what the UI labelled).
 */
function mergeMonotonic(next: AgentProgress, previous: AgentProgress | undefined): AgentProgress {
    if (!previous || previous.percent === null) { return next; }
    if (next.percent === null || next.percent < previous.percent) { return previous; }
    return next;
}

/** Estimate one execution's progress. Never throws. */
export function estimateProgress(signals: AgentProgressSignals): AgentProgress {
    const events = chronological(signals.events);
    const concluded = signals.concluded === true;

    const next = plannerProgress(events)
        ?? todoProgress(events)
        ?? heuristicProgress(events, concluded)
        ?? unknownProgress();

    return mergeMonotonic(next, signals.previous);
}

