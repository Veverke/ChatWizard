// src/instructions/frontmatter.ts
//
// A deliberately small YAML-frontmatter reader.
//
// Instruction files carry two kinds of frontmatter field: the glob conditions
// the harness honours (`applyTo` for Copilot, `paths` for Claude) and fields we
// only report (`excludeAgent`, `description`, …). A full YAML parser would be a
// dependency this feature does not need (and `js-yaml` is a devDependency, not
// something we may ship), so this reader understands exactly the shapes the
// documentation shows — `key: value`, `key: [a, b]`, and `key:` followed by
// `- item` lines — and reports anything else as a problem instead of guessing.
//
// Nothing here throws: a malformed block means "no conditions", never "no
// rules", and the problem is surfaced to the report.

import { splitTextLines, stripBom } from './textLines';

/** What one file's frontmatter turned out to be. */
export interface ParsedFrontmatter {
    /** True when the file starts with a `---` block. */
    present: boolean;
    /** The file without its frontmatter block (`\n` line endings). */
    body: string;
    /** 1-based line number, in the original file, of the first body line. */
    bodyStartLine: number;
    /** Interpreted fields: a scalar or a list, verbatim. */
    fields: Record<string, string | string[]>;
    /** Keys that could not be interpreted, with a reason. Never fatal. */
    problems: string[];
    /** The block's lines exactly as written (empty when absent). */
    rawLines: string[];
}

const KEY_VALUE = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/;
const LIST_ITEM = /^\s*-\s+(.*)$/;

/** Removes one pair of matching single or double quotes. */
function unquote(value: string): string {
    const trimmed = value.trim();
    if (trimmed.length >= 2) {
        const first = trimmed[0];
        const last = trimmed[trimmed.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
            return trimmed.slice(1, -1);
        }
    }
    return trimmed;
}

/** Splits `[a, b]` (or a bare `a, b` list) on top-level commas. */
function splitInlineList(value: string): string[] {
    const inner = value.startsWith('[') && value.endsWith(']')
        ? value.slice(1, -1)
        : value;
    const parts: string[] = [];
    let current = '';
    let quoted: string | null = null;
    for (const char of inner) {
        if (quoted) {
            if (char === quoted) { quoted = null; } else { current += char; }
            continue;
        }
        if (char === '"' || char === "'") {
            quoted = char;
            continue;
        }
        if (char === ',') {
            parts.push(current);
            current = '';
            continue;
        }
        current += char;
    }
    parts.push(current);
    return parts.map(part => part.trim()).filter(part => part.length > 0);
}

/**
 * Reads the frontmatter block of `raw`.
 *
 * A block is only recognised at the very top of the file (after an optional
 * BOM), which is what the harnesses document; a `---` further down is a
 * horizontal rule, not frontmatter.
 */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
    const text = stripBom(raw);
    const lines = splitTextLines(text);

    if (lines.length === 0 || lines[0].trim() !== '---') {
        return {
            present: false,
            body: text,
            bodyStartLine: 1,
            fields: {},
            problems: [],
            rawLines: [],
        };
    }

    let closingIndex = -1;
    for (let i = 1; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed === '---' || trimmed === '...') { closingIndex = i; break; }
    }
    if (closingIndex === -1) {
        return {
            present: true,
            body: text,
            bodyStartLine: 1,
            fields: {},
            problems: ['the frontmatter block is not closed, so no conditions were read'],
            rawLines: lines.slice(0, 1),
        };
    }

    const blockLines = lines.slice(1, closingIndex);
    const fields: Record<string, string | string[]> = {};
    const problems: string[] = [];

    for (let i = 0; i < blockLines.length; i++) {
        const line = blockLines[i];
        if (line.trim() === '' || line.trim().startsWith('#')) { continue; }
        const match = KEY_VALUE.exec(line);
        if (!match) {
            problems.push(`frontmatter line ${i + 2} is not \`key: value\`: ${line.trim()}`);
            continue;
        }
        const key = match[1];
        const rawValue = match[2].trim();

        if (rawValue === '') {
            // A block list: `key:` followed by `- item` lines.
            const items: string[] = [];
            let consumed = 0;
            for (let j = i + 1; j < blockLines.length; j++) {
                const itemMatch = LIST_ITEM.exec(blockLines[j]);
                if (!itemMatch) { break; }
                items.push(unquote(itemMatch[1]));
                consumed++;
            }
            if (items.length > 0) {
                fields[key] = items;
                i += consumed;
                continue;
            }
            fields[key] = '';
            continue;
        }

        const inlineList = splitInlineList(rawValue);
        fields[key] = rawValue.startsWith('[') || inlineList.length > 1
            ? inlineList
            : unquote(rawValue);
    }

    return {
        present: true,
        body: lines.slice(closingIndex + 1).join('\n'),
        bodyStartLine: closingIndex + 2,
        fields,
        problems,
        rawLines: lines.slice(0, closingIndex + 1),
    };
}

/**
 * A frontmatter value as a list of strings.
 *
 * Both harnesses accept "a YAML list or a comma-separated string" for their glob
 * field, so both shapes land here.
 */
export function frontmatterStringList(value: string | string[] | undefined): string[] {
    if (value === undefined) { return []; }
    if (Array.isArray(value)) {
        return value.map(entry => entry.trim()).filter(entry => entry.length > 0);
    }
    return splitInlineList(value);
}

