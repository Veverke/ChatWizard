// src/instructions/ruleSpans.ts
//
// Turns one instruction file into rule spans: `{ file, startLine, endLine,
// headingPath, text, conditions }`.
//
// Two properties matter more than elegance here:
//
//   1. **No invented text.** `text` is the file's own lines, sliced by line
//      number. The only normalisation is the line ending (`\n`), so a CRLF file
//      and an LF file with the same content yield identical rule text — which is
//      what the de-duplicator needs — while a line range still points at the
//      file the user opens.
//   2. **Headings organise, they do not instruct.** A heading updates the
//      `headingPath` of the spans beneath it and is never itself a rule
//      (work plan §5.6: "headings may organise, never add meaning").
//
// Format-agnostic: no format name, no `vscode`, no disk access.

import type { InstructionConditions } from './registry';
import { frontmatterStringList, parseFrontmatter, type ParsedFrontmatter } from './frontmatter';
import { splitTextLines } from './textLines';

/** One contiguous piece of instruction text, located exactly in its file. */
export interface RuleSpan {
    /** Absolute path of the file the span lives in. */
    file: string;
    /** 1-based, inclusive. */
    startLine: number;
    /** 1-based, inclusive. */
    endLine: number;
    /** Enclosing headings, outermost first; empty above the first heading. */
    headingPath: string[];
    /** The span's lines, verbatim apart from `\n` line endings. */
    text: string;
    /** The file-level conditions that govern this span. */
    conditions: InstructionConditions;
}

/** Everything one file contributed. */
export interface RuleFileExtract {
    file: string;
    spans: RuleSpan[];
    frontmatter: ParsedFrontmatter;
    /** File-level conditions, applied to every span. */
    conditions: InstructionConditions;
    /** Non-fatal observations (unparseable frontmatter, empty file, …). */
    notes: string[];
}

export interface ExtractRulesInput {
    file: string;
    /** The file's text as read (BOM and CRLF allowed). */
    text: string;
    /**
     * Frontmatter fields that carry globs for this format (`applyTo`, `paths`,
     * …). Declared by the owning format so this module needs no format names.
     */
    conditionFields?: readonly string[];
}

/** A list item marker: `-`, `*`, `+`, `1.` or `1)`. */
const LIST_MARKER = /^(\s*)([-*+]|\d+[.)])\s+/;
/** An ATX heading (`#` … `######`). */
const HEADING = /^(#{1,6})\s+(.*)$/;
/** A fenced code block delimiter. */
const FENCE = /^(`{3,}|~{3,})/;

interface LineInfo {
    index: number;
    text: string;
    /** Inside a fenced code block (delimiters included): `#` is not a heading there. */
    inFence: boolean;
    /** Enclosing headings at this line, outermost first. */
    headingPath: string[];
    /** Set when this line *is* a heading. */
    headingLevel?: number;
}

/** A run of consecutive non-blank, non-heading lines. */
interface Block {
    start: number;
    end: number;
}

/** Walks the body once, recording fences and the heading path at every line. */
function describeLines(lines: readonly string[], bodyStartIndex: number): LineInfo[] {
    const infos: LineInfo[] = [];
    const headings: Array<{ level: number; text: string }> = [];
    let fence: string | null = null;

    for (let i = 0; i < lines.length; i++) {
        const text = lines[i];
        const info: LineInfo = { index: i, text, inFence: false, headingPath: [] };
        if (i < bodyStartIndex) {
            infos.push(info);
            continue;
        }

        const fenceMatch = FENCE.exec(text.trim());
        if (fence !== null) {
            info.inFence = true;
            if (fenceMatch && fenceMatch[1][0] === fence) { fence = null; }
            info.headingPath = headings.map(heading => heading.text);
            infos.push(info);
            continue;
        }
        if (fenceMatch) {
            fence = fenceMatch[1][0];
            info.inFence = true;
            info.headingPath = headings.map(heading => heading.text);
            infos.push(info);
            continue;
        }

        const headingMatch = HEADING.exec(text.trim());
        if (headingMatch) {
            const level = headingMatch[1].length;
            while (headings.length > 0 && headings[headings.length - 1].level >= level) {
                headings.pop();
            }
            headings.push({ level, text: headingMatch[2].trim() });
            info.headingLevel = level;
            info.headingPath = headings.map(heading => heading.text);
            infos.push(info);
            continue;
        }

        info.headingPath = headings.map(heading => heading.text);
        infos.push(info);
    }

    return infos;
}

/** Groups the body into blocks, which are then split into units. */
function collectBlocks(infos: readonly LineInfo[], bodyStartIndex: number): Block[] {
    const blocks: Block[] = [];
    let i = bodyStartIndex;
    while (i < infos.length) {
        const info = infos[i];
        if (info.text.trim() === '' || info.headingLevel !== undefined) {
            i++;
            continue;
        }
        const start = i;
        let end = i;
        while (end + 1 < infos.length) {
            const next = infos[end + 1];
            // A fence delimiter is content (the code belongs to the rule), but a
            // blank line or a heading ends the block.
            if (next.text.trim() === '' || next.headingLevel !== undefined) { break; }
            end++;
        }
        blocks.push({ start, end });
        i = end + 1;
    }
    return blocks;
}

/** Splits one block into list items (or leaves prose as a single unit). */
function splitBlock(infos: readonly LineInfo[], block: Block): Block[] {
    const firstLine = infos[block.start].text;
    const firstMarker = LIST_MARKER.exec(firstLine);
    if (!firstMarker) { return [block]; }

    const baseIndent = firstMarker[1].replace(/\t/g, '    ').length;
    const units: Block[] = [];
    let start = block.start;

    for (let i = block.start + 1; i <= block.end; i++) {
        const marker = LIST_MARKER.exec(infos[i].text);
        if (marker === null) { continue; }
        const indent = marker[1].replace(/\t/g, '    ').length;
        if (indent > baseIndent) { continue; }
        units.push({ start, end: i - 1 });
        start = i;
    }
    units.push({ start, end: block.end });
    return units;
}

/**
 * Extracts every rule span from one instruction file.
 *
 * The frontmatter block is not a rule (it is the conditions, not the wording),
 * headings are not rules, and blank lines only separate rules.
 */
export function extractRulesFromFile(input: ExtractRulesInput): RuleFileExtract {
    const lines = splitTextLines(input.text);
    const frontmatter = parseFrontmatter(input.text);
    const notes: string[] = [...frontmatter.problems];

    const globFields = input.conditionFields ?? [];
    const appliesTo: string[] = [];
    for (const field of globFields) {
        for (const glob of frontmatterStringList(frontmatter.fields[field])) {
            if (!appliesTo.includes(glob)) { appliesTo.push(glob); }
        }
    }

    // Every other field is kept verbatim as a qualifier, sorted so the text is
    // deterministic; nothing here is reinterpreted.
    const qualifiers = Object.keys(frontmatter.fields)
        .filter(key => !globFields.includes(key))
        .sort()
        .map(key => {
            const value = frontmatter.fields[key];
            return `${key}: ${Array.isArray(value) ? value.join(', ') : value}`;
        })
        .filter(entry => entry.trim().length > 0);

    const conditions: InstructionConditions = {};
    if (appliesTo.length > 0) { conditions.appliesTo = appliesTo; }
    if (qualifiers.length > 0) { conditions.qualifiers = qualifiers.join('; '); }

    const infos = describeLines(lines, Math.max(0, frontmatter.bodyStartLine - 1));
    const spans: RuleSpan[] = [];
    for (const block of collectBlocks(infos, Math.max(0, frontmatter.bodyStartLine - 1))) {
        for (const unit of splitBlock(infos, block)) {
            const text = lines.slice(unit.start, unit.end + 1).join('\n');
            if (text.trim() === '') { continue; }
            spans.push({
                file: input.file,
                startLine: unit.start + 1,
                endLine: unit.end + 1,
                headingPath: infos[unit.start].headingPath,
                text,
                conditions,
            });
        }
    }

    if (spans.length === 0) {
        notes.push('no rule spans: the file holds only frontmatter, headings or blank lines');
    }

    return { file: input.file, spans, frontmatter, conditions, notes };
}


