// src/instructions/adapters/index.ts
//
// The `client → harness → format` registry (Phase 1 / P1-A).
//
// Phase 1 ships three harnesses. A fourth row — the deprecated Local harness — is
// deliberately absent: it is scheduled for removal in February 2027 and computing
// "effective" from its switches would be actively wrong (decision D5).
//
// The core never names a format; this module is the only place that knows which
// adapters exist, and even the resolver takes them as a parameter so a synthetic
// third-party adapter can be exercised in a test.

import { claudeAdapter } from './claude';
import { codexAdapter } from './codex';
import { copilotAdapter } from './copilot';
import type { InstructionAdapter } from './types';

/** Every harness this build can inspect. */
export const BUILT_IN_ADAPTERS: readonly InstructionAdapter[] = [
    copilotAdapter,
    claudeAdapter,
    codexAdapter,
];

/** The harness id used when the caller cannot tell which harness runs. */
export const UNKNOWN_HARNESS = 'unknown';

/** One entry of the harness picker. */
export interface HarnessChoice {
    id: string;
    label: string;
}

/**
 * The harnesses a report can be run for, including the honest "cannot tell".
 *
 * The unknown entry is offered on purpose: a report that refuses to guess beats a
 * report that guesses wrong (work plan §5.3).
 */
export function listHarnesses(
    adapters: readonly InstructionAdapter[] = BUILT_IN_ADAPTERS,
): HarnessChoice[] {
    const choices: HarnessChoice[] = [];
    for (const adapter of adapters) {
        if (!choices.some(choice => choice.id === adapter.harness)) {
            choices.push({ id: adapter.harness, label: adapter.label });
        }
    }
    if (!choices.some(choice => choice.id === UNKNOWN_HARNESS)) {
        choices.push({ id: UNKNOWN_HARNESS, label: 'Unknown / cannot tell' });
    }
    return choices;
}

/** Every adapter that encodes `harnessId`'s loading rules. */
export function adaptersForHarness(
    harnessId: string,
    adapters: readonly InstructionAdapter[] = BUILT_IN_ADAPTERS,
): InstructionAdapter[] {
    return adapters.filter(adapter => adapter.harness === harnessId);
}

/** True when this build knows the harness at all. */
export function isKnownHarness(
    harnessId: string,
    adapters: readonly InstructionAdapter[] = BUILT_IN_ADAPTERS,
): boolean {
    return adapters.some(adapter => adapter.harness === harnessId);
}
