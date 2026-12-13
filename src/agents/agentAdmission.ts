/**
 * src/agents/agentAdmission.ts
 *
 * The agent-ness admission rule (§3.7), stated exactly once.
 *
 * Two questions, always in this order:
 *  1. **Context** — did the provider create a unit ChatWizard can identify and
 *     date? The declared source class answers it (`run` / `task` / `chat`).
 *  2. **Work** — for `chat`-class sources only: did the chat demonstrably do
 *     something (a command, a file operation, a diff, a tool call, a planner
 *     step)? A chat that only exchanged text is a *conversation*.
 *
 * Pure and deterministic: no clock, no time window, no event scan, no re-parse.
 * The only inputs are the summary's persisted `hasActionBlock` flag and the
 * declared capability row — a behaviour-based rule evaluated while rendering
 * would be a defect, not a shortcut (§3.7).
 */

import { MessageBlock } from '../types/index';
import { AdmissionOutcome, SourceCapability } from './types';

/** The part of a `SessionSummary` admission needs. Structural, so tests stay cheap. */
export interface AdmissionInput {
    /**
     * Persisted proof that the chat performed at least one action (§3.7).
     * Computed once at parse time by `toSummary()` and cached with the summary;
     * `undefined` means "not known" and is treated as no evidence.
     */
    hasActionBlock?: boolean;
}

/**
 * Decide whether a chat context becomes an agent execution.
 *
 * `unsupported` is never admitted; `run`/`task` contexts are admitted on the
 * strength of the context alone; `chat` contexts need work evidence.
 */
export function admit(session: AdmissionInput, capability: SourceCapability): AdmissionOutcome {
    if (capability.class === 'unsupported') {
        return { admitted: false, basis: 'unsupported-source' };
    }
    if (capability.class === 'run' || capability.class === 'task') {
        return { admitted: true, basis: 'provider-context', grade: capability.grade };
    }
    if (session.hasActionBlock === true) {
        return { admitted: true, basis: 'work-evidence', grade: capability.grade };
    }
    return { admitted: false, basis: 'conversation' };
}

/** Block kinds that prove the chat did agentic work (§3.7 "Work"). */
const ACTION_BLOCK_KINDS: ReadonlySet<MessageBlock['kind']> = new Set(['tool', 'command', 'fileEdit']);

/**
 * True when a message list contains at least one action.
 *
 * Prose and reasoning are not actions; a notice is one only when it *is* a
 * planner step (Cline's `task_progress`), because that record is the agent
 * planning its own work rather than a UI message about it.
 *
 * Called once per parse by `toSummary()` (the blocks are already in hand) and
 * by the cache writer, so the verdict is stored rather than re-derived from a
 * capped event scan — `getEvents` returns the newest 5 000 rows, which would
 * make old, busy sessions look non-agentic.
 */
export function blocksHaveActionEvidence(blocks: readonly MessageBlock[] | undefined): boolean {
    if (!blocks) { return false; }
    for (const block of blocks) {
        if (!block || typeof block !== 'object') { continue; }
        if (ACTION_BLOCK_KINDS.has(block.kind)) { return true; }
        if (block.kind === 'notice' && block.stepType !== undefined) { return true; }
    }
    return false;
}

/** True when any assistant message of a parsed session carries an action. */
export function messagesHaveActionEvidence(
    messages: ReadonlyArray<{ blocks?: readonly MessageBlock[] }> | undefined
): boolean {
    if (!messages) { return false; }
    for (const message of messages) {
        if (blocksHaveActionEvidence(message.blocks)) { return true; }
    }
    return false;
}

/**
 * Admission is **monotonic**: once a chat has been admitted as an execution it
 * can never be demoted by a later re-parse that happens to lose its blocks (a
 * smaller read budget, a parser regression, a pruned turn).
 *
 * `cached` is the value persisted with the summary; `recomputed` is what the
 * current parse saw. A cached `undefined` means the row predates the flag and
 * the recomputed value becomes the verdict.
 */
export function mergeActionEvidence(cached: boolean | undefined, recomputed: boolean): boolean {
    return cached === true || recomputed;
}
