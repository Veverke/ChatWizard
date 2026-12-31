// src/instructions/formatterStub.ts
//
// The Phase 3 formatter *contract*, stubbed.
//
// Phase 1 has to answer "how big is the effective set" before a formatter exists,
// and the honest answer includes the bytes a formatter adds: headings,
// separators, bullet markers. So this module freezes the shape —
// `renderForBudget(entries) -> { text, bytes, wordingBytes, overheadBytes }` —
// and implements the smallest deterministic renderer that satisfies it. Phase 3
// replaces the body; a Phase 1 test that asserts the *contract* (bytes are the
// UTF-8 length of the rendered text, overhead is the difference) keeps passing.
//
// Deterministic by construction: fixed scope order, fixed separators, no
// timestamps, no environment lookups.

/** Bumped when the rendered shape changes in a way a caller must know about. */
export const FORMATTER_CONTRACT_VERSION = 1;

/** What the budget renderer needs from one rule. */
export interface BudgetRenderEntry {
    wording: string;
    /** Registry scope (`workspace`, `project`, `global`). */
    scope: string;
}

export interface FormattedInstructions {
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

/** Fixed order and wording of the stub's section headings. */
const SECTIONS: ReadonlyArray<{ scope: string; heading: string }> = [
    { scope: 'workspace', heading: '## Workspace instructions' },
    { scope: 'project', heading: '## Nested project instructions' },
    { scope: 'global', heading: '## User instructions' },
];

/** Bytes of a string as UTF-8, the only size figure in this feature that is exact. */
export function utf8Bytes(text: string): number {
    return Buffer.byteLength(text, 'utf8');
}

/**
 * Renders the rules that would be sent, in a fixed order, for size accounting.
 *
 * Wording is never altered: a rule is emitted verbatim after a `- ` marker, so
 * the "bytes minus wording bytes equals overhead" invariant is checkable.
 */
export function renderForBudget(entries: readonly BudgetRenderEntry[]): FormattedInstructions {
    const blocks: string[] = [];
    let wordingBytes = 0;
    let rules = 0;

    for (const section of SECTIONS) {
        const sectionEntries = entries.filter(entry => entry.scope === section.scope);
        if (sectionEntries.length === 0) { continue; }
        const lines = [section.heading, ''];
        for (const entry of sectionEntries) {
            lines.push(`- ${entry.wording}`);
            wordingBytes += utf8Bytes(entry.wording);
            rules++;
        }
        blocks.push(lines.join('\n'));
    }

    // Rules whose scope the stub does not know are still counted, never dropped.
    const other = entries.filter(entry => !SECTIONS.some(section => section.scope === entry.scope));
    if (other.length > 0) {
        const lines = ['## Other instructions', ''];
        for (const entry of other) {
            lines.push(`- ${entry.wording}`);
            wordingBytes += utf8Bytes(entry.wording);
            rules++;
        }
        blocks.push(lines.join('\n'));
    }

    const text = blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
    const bytes = utf8Bytes(text);
    return {
        text,
        bytes,
        wordingBytes,
        overheadBytes: bytes - wordingBytes,
        rules,
    };
}
