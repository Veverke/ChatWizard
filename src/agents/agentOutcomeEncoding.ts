/**
 * src/agents/agentOutcomeEncoding.ts
 *
 * The **single** encoding table for the four outcomes (work plan Phase 6,
 * Appendix F "Palette — one definition only").
 *
 * The rules the UI depends on:
 *
 *  1. **`unknown` is neutral and dashed**, never green and never hidden — a
 *     finished execution whose artifact carries no verdict must not read as a
 *     success (Addition §3.A).
 *  2. **Shape + icon + colour**, so the encoding survives greyscale, high
 *     contrast and colour blindness: ✓ / ◐ / ✕ / ?.
 *  3. One `var(...)` colour expression per outcome, emitted by
 *     `agentOutcomeEncodingCss()` and nowhere else.
 *
 * Pure: no `vscode`, no DOM, no clock.
 */

import { AgentOutcomeKind } from './types';

/** Geometry of an outcome mark — the cue that survives without colour. */
export type AgentOutcomeShape = 'check' | 'half' | 'cross' | 'unknown';

export interface AgentOutcomeEncoding {
    kind: AgentOutcomeKind;
    /** Display label ("Partial"). */
    label: string;
    /** Lower-case label used inside a count chip ("1 partial"). */
    chipLabel: string;
    /** One-line explanation for the legend — what it means, not how it is drawn. */
    explanation: string;
    /** Glyph rendered next to the label and in the legend. */
    icon: string;
    /** Geometry, so the meaning never depends on colour. */
    shape: AgentOutcomeShape;
    /** CSS class carrying the colour (`agentOutcomeEncodingCss()` emits the rule). */
    className: string;
    /** Theme-aware colour expression (a `var(...)`, never a bare hex in the markup). */
    colourVar: string;
    /** `true` for the dashed, neutral treatment (`unknown`). */
    dashed: boolean;
}

/**
 * Presentation order: the good news first, then the problems worst-first.
 * Matches the plan's Completed header mock (`9 succeeded · 2 failed · 1 partial`).
 */
export const AGENT_OUTCOME_ORDER: readonly AgentOutcomeKind[] = ['succeeded', 'failed', 'partial', 'unknown'];

export const AGENT_OUTCOME_ENCODINGS: Readonly<Record<AgentOutcomeKind, AgentOutcomeEncoding>> = {
    succeeded: {
        kind: 'succeeded',
        label: 'Succeeded',
        chipLabel: 'succeeded',
        explanation: 'finished, and the artifact records a terminal success',
        icon: '✓',
        shape: 'check',
        className: 'cw-outcome-succeeded',
        colourVar: 'var(--vscode-testing-iconPassed, #3fb950)',
        dashed: false,
    },
    failed: {
        kind: 'failed',
        label: 'Failed',
        chipLabel: 'failed',
        explanation: 'the artifact records an error — the run did not do what was asked',
        icon: '✕',
        shape: 'cross',
        className: 'cw-outcome-failed',
        colourVar: 'var(--vscode-errorForeground, #f14c4c)',
        dashed: false,
    },
    partial: {
        kind: 'partial',
        label: 'Partial',
        chipLabel: 'partial',
        explanation: 'finished, but a planned step or a verification never completed',
        icon: '◐',
        shape: 'half',
        className: 'cw-outcome-partial',
        colourVar: 'var(--vscode-editorWarning-foreground, #cca700)',
        dashed: false,
    },
    unknown: {
        kind: 'unknown',
        label: 'Unknown',
        chipLabel: 'unknown',
        explanation: 'no evidence either way — never counted as a success, never as a failure',
        icon: '?',
        shape: 'unknown',
        className: 'cw-outcome-unknown',
        colourVar: 'var(--cw-text-muted, #7a879f)',
        dashed: true,
    },
};

/** The encoding for an outcome; an unknown value degrades to `unknown`, never throws. */
export function outcomeEncoding(kind: AgentOutcomeKind | string | undefined): AgentOutcomeEncoding {
    if (typeof kind === 'string' && kind in AGENT_OUTCOME_ENCODINGS) {
        return AGENT_OUTCOME_ENCODINGS[kind as AgentOutcomeKind];
    }
    return AGENT_OUTCOME_ENCODINGS.unknown;
}

/** The colour rules for every outcome — generated, so the table stays the only source. */
export function agentOutcomeEncodingCss(): string {
    return AGENT_OUTCOME_ORDER.map((kind) => {
        const encoding = AGENT_OUTCOME_ENCODINGS[kind];
        const border = encoding.dashed ? ' border-style: dashed;' : '';
        return `.${encoding.className} { color: ${encoding.colourVar};${border} }`;
    }).join('\n');
}
