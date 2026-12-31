// src/instructions/textLines.ts
//
// Two-line helpers shared by the frontmatter reader and the rule-span
// extractor. Both inputs are files written by other tools, so both must survive
// a byte-order mark and CRLF line endings without shifting a line number.

/** UTF-8 BOM, as it appears after a `utf8` read. */
export const BOM = '\uFEFF';

/** True when the text starts with a byte-order mark. */
export function hasBom(text: string): boolean {
    return text.startsWith(BOM);
}

/** The text without a leading byte-order mark. */
export function stripBom(text: string): string {
    return hasBom(text) ? text.slice(1) : text;
}

/**
 * Lines of `text`, with `\r\n`, `\n` and a lone `\r` all treated as one break.
 *
 * Line *numbers* matter more than line *endings* here: `RuleSpan.startLine` is
 * checked against the file the user sees, so a CRLF file must not report
 * different ranges than an LF one. `\r` is stripped from the line content, which
 * is the only normalisation applied.
 */
export function splitTextLines(text: string): string[] {
    return stripBom(text).split(/\r\n|\n|\r/);
}
