/**
 * src/agents/agentStatusEncoding.ts
 *
 * The **single** encoding table for the seven statuses (work plan Phase 6,
 * Appendix F "Palette — one definition only").
 *
 * Cards, the summary strip and the legend all read this table, so a status can
 * never be drawn one way on a card and another way in the header. Two facts are
 * contractual:
 *
 *  1. **Shape + icon + colour**, never colour alone: `stuck` (▲) stays
 *     distinguishable from `running` (●) in greyscale, in high contrast and for
 *     a colour-blind reader.
 *  2. **Theme-aware colour**: `colourVar` is a CSS expression built from
 *     `--vscode-*` / `--cw-*` tokens, and `agentStatusEncodingCss()` is the only
 *     place a status colour is declared.
 *
 * Pure: no `vscode`, no DOM, no clock.
 */

import { AgentStatus } from './types';

/** Geometry of a status mark — the cue that survives without colour. */
export type AgentStatusShape = 'diamond' | 'circle' | 'diamond-filled' | 'triangle' | 'cross' | 'check' | 'ring';

export interface AgentStatusEncoding {
    status: AgentStatus;
    /** Display label ("Waiting input"). */
    label: string;
    /** Lower-case label used inside a count chip ("4 waiting"). */
    chipLabel: string;
    /** One-line explanation for the legend — what it means, not how it is drawn. */
    explanation: string;
    /** Glyph rendered next to the label and in the legend. */
    icon: string;
    /** Geometry, so the meaning never depends on colour. */
    shape: AgentStatusShape;
    /** CSS class carrying the colour (`agentStatusEncodingCss()` emits the rule). */
    className: string;
    /** Theme-aware colour expression (a `var(...)`, never a bare hex in the markup). */
    colourVar: string;
}

/**
 * Presentation order, shared by the strip chips and the legend.
 *
 * It matches the question the Live view answers, most immediate first: what is
 * working, what waits on a human, what is stuck, what broke, what finished —
 * then the two low-information states. This is also the order the roadmap's
 * header mock uses (`Running 18 | Waiting 4 | Stuck 2 | Failed 1 | Complete 2`).
 */
export const AGENT_STATUS_ORDER: readonly AgentStatus[] = [
    'running',
    'waiting-input',
    'stuck',
    'failed',
    'completed',
    'queued',
    'idle',
];

export const AGENT_STATUS_ENCODINGS: Readonly<Record<AgentStatus, AgentStatusEncoding>> = {
    running: {
        status: 'running',
        label: 'Running',
        chipLabel: 'running',
        explanation: 'working — an action is in flight, or the tool wrote activity moments ago',
        icon: '●',
        shape: 'circle',
        className: 'cw-status-running',
        colourVar: 'var(--vscode-testing-iconPassed, #3fb950)',
    },
    'waiting-input': {
        status: 'waiting-input',
        label: 'Waiting input',
        chipLabel: 'waiting',
        explanation: 'the agent asked a question, or hit a limit it cannot pass on its own',
        icon: '◆',
        shape: 'diamond-filled',
        className: 'cw-status-waiting',
        colourVar: 'var(--vscode-editorWarning-foreground, #cca700)',
    },
    stuck: {
        status: 'stuck',
        label: 'Stuck',
        chipLabel: 'stuck',
        explanation: 'an action is in flight and has gone silent past the stuck threshold',
        icon: '▲',
        shape: 'triangle',
        className: 'cw-status-stuck',
        colourVar: 'var(--cw-text-muted, #7a879f)',
    },
    failed: {
        status: 'failed',
        label: 'Failed',
        chipLabel: 'failed',
        explanation: 'the newest record is an error and nobody has acknowledged it yet',
        icon: '✕',
        shape: 'cross',
        className: 'cw-status-failed',
        colourVar: 'var(--vscode-errorForeground, #f14c4c)',
    },
    completed: {
        status: 'completed',
        label: 'Completed',
        chipLabel: 'completed',
        explanation: 'the turn finished — completion is not the same as success',
        icon: '✓',
        shape: 'check',
        className: 'cw-status-completed',
        colourVar: 'var(--cw-accent, #5B8AF5)',
    },
    queued: {
        status: 'queued',
        label: 'Queued',
        chipLabel: 'queued',
        explanation: 'spawned, but nothing has been recorded for it yet',
        icon: '◇',
        shape: 'diamond',
        className: 'cw-status-queued',
        colourVar: 'var(--cw-text-muted, #7a879f)',
    },
    idle: {
        status: 'idle',
        label: 'Idle',
        chipLabel: 'idle',
        explanation: 'no activity inside the window and nothing in flight',
        icon: '○',
        shape: 'ring',
        className: 'cw-status-idle',
        colourVar: 'var(--cw-text-muted, #7a879f)',
    },
};

/** The encoding for a status; an unknown value degrades to `idle`, never throws. */
export function statusEncoding(status: AgentStatus | string | undefined): AgentStatusEncoding {
    if (typeof status === 'string' && status in AGENT_STATUS_ENCODINGS) {
        return AGENT_STATUS_ENCODINGS[status as AgentStatus];
    }
    return AGENT_STATUS_ENCODINGS.idle;
}

/** The colour rules for every status — generated, so the table stays the only source. */
export function agentStatusEncodingCss(): string {
    const rules = AGENT_STATUS_ORDER.map((status) => {
        const encoding = AGENT_STATUS_ENCODINGS[status];
        return `.${encoding.className} { color: ${encoding.colourVar}; }`;
    });
    // `stuck` shares the muted slate with `queued`/`idle`; the shape tells them
    // apart, and the extra tone keeps a stalled run from looking like a fresh one.
    rules.push('.cw-status-stuck { opacity: 0.9; }');
    return rules.join('\n');
}
