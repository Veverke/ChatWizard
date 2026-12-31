// src/instructions/formatterStub.ts
//
// The Phase 1 *budget* contract, now backed by the real renderer.
//
// Phase 1 had to answer "how big is the effective set" before a formatter existed,
// so this module froze the shape — `renderForBudget(entries) -> { text, bytes,
// wordingBytes, overheadBytes }` — and implemented the smallest deterministic
// renderer that satisfied it. Phase 3 built the deployable renderer
// (`formatter.ts`), and this file is now a thin adapter over it: the budget is
// measured with the same code that writes the document, so the two figures cannot
// drift apart.
//
// The published shape is unchanged on purpose (`FORMATTER_CONTRACT_VERSION` 1,
// scope-grouped sections, byte-identical output for the same entries), because the
// Phase 1 tests and the inspect report both rest on it. The renderer's own,
// category-grouped contract is `RENDER_CONTRACT_VERSION` in `formatter.ts`.

import { renderInstructions, utf8Bytes } from './formatter';
import type { InstructionScope } from './registry';

/** Bumped when the rendered shape changes in a way a caller must know about. */
export const FORMATTER_CONTRACT_VERSION = 1;

/** What the budget renderer needs from one rule. */
export interface BudgetRenderEntry {
    wording: string;
    /** Registry scope (`workspace`, `project`, `global`). */
    scope: string;
}

/** The budget renderer's result: the document plus its size accounting. */
export interface BudgetRender {
    /** The rendered document. */
    text: string;
    /** Exact UTF-8 byte length of {@link text}. */
    bytes: number;
    /** Bytes contributed by the rule wordings alone. */
    wordingBytes: number;
    /** Bytes the formatter adds (headings, separators, bullet markers). */
    overheadBytes: number;
    /** How many rules were rendered. */
    rules: number;
}

/** @deprecated The Phase 1 name of {@link BudgetRender}; kept so old imports compile. */
export type FormattedInstructions = BudgetRender;

// One byte counter for the whole feature: re-exported so nobody grows a second.
export { utf8Bytes };

/**
 * Renders the rules that would be sent, in a fixed order, for size accounting.
 *
 * Wording is never altered: a rule is emitted verbatim after a `- ` marker, so
 * the "bytes minus wording bytes equals overhead" invariant is checkable. A rule
 * whose wording cannot be copied verbatim (empty, or carrying its own list marker)
 * contributes no line, and the caller still counts it in its own set — the budget
 * never silently shrinks a rule set.
 */
export function renderForBudget(entries: readonly BudgetRenderEntry[]): BudgetRender {
    const rendered = renderInstructions({
        rules: entries.map((entry, index) => ({
            // The budget has no instruction ids; the id is only the renderer's
            // de-duplication key, so an index keeps every entry written.
            instructionId: `budget_${index}`,
            wording: entry.wording,
            scope: entry.scope as InstructionScope,
        })),
        // Scope grouping preserves the Phase 1 bytes exactly.
        grouping: 'scope',
        target: 'copilot',
    });
    return {
        text: rendered.markdown,
        bytes: rendered.bytes,
        wordingBytes: rendered.wordingBytes,
        overheadBytes: rendered.overhead,
        rules: rendered.rules.length,
    };
}
