// src/instructions/formatter.ts
//
// The deterministic renderer (Phase 3 / P3-D): `render(set) -> markdown`.
//
// Everything about this module is chosen so that the output can be *proven*
// rather than described:
//
//   1. **Wording is copied, never composed.** A rule is emitted as `- ` followed by
//      its approved text, byte for byte. Headings may organise, never add meaning;
//      the only words this module invents are section labels from a fixed table.
//   2. **A documented taxonomy decides the order** (category → user order → id),
//      not a model and not insertion order, so the same set renders to the same
//      bytes whatever order the caller supplies it in.
//   3. **Nothing is dropped quietly.** Every input rule is either written
//      ({@link FormattedInstructions.rules}) or returned in
//      {@link FormattedInstructions.omitted} with a reason the caller must show.
//   4. **Overhead is a measured figure, not an estimate.** `overhead` is
//      `bytes(markdown) − bytes(wording)`, so the budget can be checked against
//      the real document instead of a model of it.
//
// Host-free and pure: no `vscode`, no `fs`, no clock, no model. The deployer
// (Phase 5) and the diff preview both consume {@link FormattedInstructions}, so
// this file's output shape is the frozen render contract.

import { parseFrontmatter } from './frontmatter';
import type { InstructionCategory, InstructionConditions, InstructionScope } from './registry';

/** Bumped when the rendered shape changes in a way a caller must know about. */
export const RENDER_CONTRACT_VERSION = 1;

/** Which document this render is for. Only the frontmatter field differs. */
export type FormatterTarget = 'copilot' | 'claude' | 'agents-md' | 'plain';

/**
 * How rules are grouped into sections.
 *
 * `category` is the deployable grouping (the documented taxonomy). `scope` exists
 * for the Phase 1 budget accounting, whose contract groups by scope and must not
 * change shape; both go through the same renderer so there is one implementation.
 */
export type FormatterGrouping = 'category' | 'scope';

/**
 * The taxonomy, in the only order this renderer emits.
 *
 * A fixed array rather than "whatever order the set arrived in": reordering the
 * input inside one category must not change a byte of the output.
 */
export const CATEGORY_ORDER: readonly InstructionCategory[] = [
    'reasoning',
    'quality',
    'modularity',
    'testing',
    'reliability',
    'architecture',
    'process',
    'other',
];

/**
 * Section labels. Short nouns only: a heading that said "always" or "must" would
 * be adding an obligation the rule did not carry.
 */
export const CATEGORY_HEADINGS: Readonly<Record<InstructionCategory, string>> = {
    reasoning: 'Reasoning',
    quality: 'Code quality',
    modularity: 'Modularity',
    testing: 'Testing',
    reliability: 'Reliability',
    architecture: 'Architecture',
    process: 'Process',
    other: 'Other',
};

/** Scope sections used by {@link FormatterGrouping} `scope` (the budget contract). */
const SCOPE_GROUPS: ReadonlyArray<{ scope: string; heading: string }> = [
    { scope: 'workspace', heading: 'Workspace instructions' },
    { scope: 'project', heading: 'Nested project instructions' },
    { scope: 'global', heading: 'User instructions' },
];

/** The bucket for a scope the table does not name — still rendered, never dropped. */
const OTHER_SCOPE_GROUP = { scope: 'other', heading: 'Other instructions' };

/**
 * The frontmatter field each target needs for conditional rules, or `null`.
 *
 * Only the two formats that document an applicability field get a frontmatter
 * block; every other target gets none, because inventing one would add text the
 * harness does not read. The field names mirror the Phase 1 adapters
 * (`applyTo` for Copilot, `paths` for Claude).
 */
const TARGET_FRONTMATTER_FIELD: Readonly<Record<FormatterTarget, string | null>> = {
    copilot: 'applyTo',
    claude: 'paths',
    'agents-md': null,
    plain: null,
};

/** Heading prefix per target; `null` means "bullets only", with no headings at all. */
const TARGET_HEADING_PREFIX: Readonly<Record<FormatterTarget, string | null>> = {
    copilot: '##',
    claude: '##',
    'agents-md': '##',
    plain: null,
};

/** One rule offered to the renderer. */
export interface FormatRule {
    /** Registry id. Also the omission key, so a caller can explain a gap. */
    instructionId: string;
    /** The approved wording. Copied byte for byte. */
    wording: string;
    /** Grouping category; a missing or unknown value lands in `other`. */
    category?: InstructionCategory;
    scope?: InstructionScope;
    conditions?: InstructionConditions;
    /** The caller's own ordering inside a category (registry order). Ties break by id. */
    order?: number;
}

export interface FormatterInput {
    rules: readonly FormatRule[];
    /** Defaults to `copilot`, the format the effective-set report describes. */
    target?: FormatterTarget;
    /** Defaults to `category`. */
    grouping?: FormatterGrouping;
    /**
     * Globs for the whole document. Written as frontmatter only when the target
     * documents such a field, and always counted as overhead.
     */
    appliesTo?: readonly string[];
    /** Optional document title (`# …`). Organising text, never a rule. */
    title?: string;
}

/** A rule the renderer deliberately did not write, with the reason to present. */
export interface OmittedRule {
    instructionId: string;
    /** Shown to the user: an omission is never silent. */
    reason: string;
}

export interface FormattedSection {
    /** Category id, or scope id when grouping by scope. */
    key: string;
    /** The heading as written, without the `##` prefix. */
    heading: string;
    ruleIds: string[];
}

export interface FormattedInstructions {
    target: FormatterTarget;
    grouping: FormatterGrouping;
    /** The document. LF only, trailing newline, `''` when there is nothing to say. */
    markdown: string;
    /** Exact UTF-8 length of {@link markdown}. */
    bytes: number;
    /** Exact UTF-8 length of the rule wordings alone. */
    wordingBytes: number;
    /** `bytes − wordingBytes`: headings, bullets, separators, frontmatter. */
    overhead: number;
    sections: FormattedSection[];
    /** Ids of the rules that were written, in output order. */
    rules: string[];
    /** Input rules that were not written, each with a reason. Never silently. */
    omitted: OmittedRule[];
    contractVersion: number;
}

/** Bytes of a string as UTF-8, the only size figure this feature states exactly. */
export function utf8Bytes(text: string): number {
    return Buffer.byteLength(text, 'utf8');
}

/** One rule that survived validation, with its group key resolved. */
interface PreparedRule {
    rule: FormatRule;
    groupKey: string;
    index: number;
}

/** True when a category value is one this build knows. */
export function isInstructionCategory(value: unknown): value is InstructionCategory {
    return typeof value === 'string' && (CATEGORY_ORDER as readonly string[]).includes(value);
}

/**
 * Why a wording cannot be rendered without changing it, or `null` when it can.
 *
 * The check is deliberately narrow: a wrapped rule (a sentence continued on the
 * next line) renders fine and parses back identically, while a rule whose own text
 * contains a list marker or a heading would be re-read as two rules — that is a
 * change to the wording, so the rule is reported instead.
 */
function unrenderableReason(wording: string): string | null {
    if (wording.trim() === '') { return 'the wording is empty, so there is nothing to write'; }
    if (wording.includes('\r')) {
        return 'the wording contains a carriage return and the output is LF-only, so it cannot be copied byte for byte';
    }
    if (/\n\s*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s)/.test(wording)) {
        return 'the wording contains a Markdown list or heading line of its own, so rendering it would re-read it as two rules';
    }
    return null;
}

/** Groups of `{ key, heading }` for the chosen grouping, in emission order. */
function groupTable(grouping: FormatterGrouping): ReadonlyArray<{ key: string; heading: string }> {
    if (grouping === 'scope') {
        return [
            ...SCOPE_GROUPS.map(group => ({ key: group.scope, heading: group.heading })),
            { key: OTHER_SCOPE_GROUP.scope, heading: OTHER_SCOPE_GROUP.heading },
        ];
    }
    return CATEGORY_ORDER.map(category => ({ key: category, heading: CATEGORY_HEADINGS[category] }));
}

/** The frontmatter block for a target, or `''` when the target needs none. */
function frontmatterBlock(target: FormatterTarget, appliesTo: readonly string[]): string {
    const field = TARGET_FRONTMATTER_FIELD[target];
    if (field === null || appliesTo.length === 0) { return ''; }
    // Quoted, comma-separated: the shape both harnesses document for a glob list.
    const value = appliesTo.map(glob => `"${glob.replace(/"/g, '')}"`).join(', ');
    return ['---', `${field}: ${value}`, '---'].join('\n');
}

/**
 * Renders a set of approved rules to Markdown.
 *
 * Deterministic by construction: fixed taxonomy, fixed separators, no timestamp,
 * no environment lookup. Two calls with the same rules in a different order
 * produce identical bytes when grouping by category.
 */
export function renderInstructions(input: FormatterInput): FormattedInstructions {
    const target = input.target ?? 'copilot';
    const grouping = input.grouping ?? 'category';
    const groups = groupTable(grouping);
    const knownKeys = new Set(groups.map(group => group.key));
    const fallbackKey = grouping === 'scope' ? OTHER_SCOPE_GROUP.scope : 'other';

    const omitted: OmittedRule[] = [];
    const prepared: PreparedRule[] = [];
    const seen = new Map<string, number>();

    input.rules.forEach((rule, index) => {
        const reason = unrenderableReason(rule.wording);
        if (reason !== null) {
            omitted.push({ instructionId: rule.instructionId, reason });
            return;
        }
        const occurrences = (seen.get(rule.instructionId) ?? 0) + 1;
        seen.set(rule.instructionId, occurrences);
        if (occurrences > 1) {
            omitted.push({
                instructionId: rule.instructionId,
                reason: 'the same instruction id was supplied more than once, so only the first occurrence was written',
            });
            return;
        }
        const rawKey = grouping === 'scope' ? String(rule.scope ?? '') : String(rule.category ?? '');
        prepared.push({ rule, groupKey: knownKeys.has(rawKey) ? rawKey : fallbackKey, index });
    });

    // Category grouping: the documented order (user order, then id). Scope
    // grouping: the caller's order, so the Phase 1 budget contract keeps the exact
    // bytes it published.
    const ordered = grouping === 'category'
        ? [...prepared].sort((a, b) => {
            const orderA = a.rule.order ?? Number.MAX_SAFE_INTEGER;
            const orderB = b.rule.order ?? Number.MAX_SAFE_INTEGER;
            if (orderA !== orderB) { return orderA - orderB; }
            const byId = a.rule.instructionId.localeCompare(b.rule.instructionId);
            return byId !== 0 ? byId : a.index - b.index;
        })
        : prepared;

    const headingPrefix = TARGET_HEADING_PREFIX[target];
    const blocks: string[] = [];
    const sections: FormattedSection[] = [];
    const written: string[] = [];
    let wordingBytes = 0;

    const frontmatter = frontmatterBlock(target, input.appliesTo ?? []);
    if (frontmatter !== '') { blocks.push(frontmatter); }
    if (input.title !== undefined && input.title.trim() !== '' && headingPrefix !== null) {
        blocks.push(`# ${input.title.trim()}`);
    }

    for (const group of groups) {
        const inGroup = ordered.filter(entry => entry.groupKey === group.key);
        if (inGroup.length === 0) { continue; }
        const lines: string[] = headingPrefix === null ? [] : [`${headingPrefix} ${group.heading}`, ''];
        for (const entry of inGroup) {
            lines.push(`- ${entry.rule.wording}`);
            wordingBytes += utf8Bytes(entry.rule.wording);
            written.push(entry.rule.instructionId);
        }
        blocks.push(lines.join('\n'));
        sections.push({
            key: group.key,
            heading: group.heading,
            ruleIds: inGroup.map(entry => entry.rule.instructionId),
        });
    }

    const markdown = blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
    const bytes = utf8Bytes(markdown);
    return {
        target,
        grouping,
        markdown,
        bytes,
        wordingBytes,
        overhead: bytes - wordingBytes,
        sections,
        rules: written,
        omitted,
        contractVersion: RENDER_CONTRACT_VERSION,
    };
}



/** One rule read back out of a rendered document. */
export interface ParsedRenderRule {
    /** The wording as written, continuation lines re-joined with `\n`. */
    wording: string;
    /** The `## …` heading this rule sits under, when the document has headings. */
    heading?: string;
    /** The category that heading maps to, when the taxonomy knows it. */
    category?: InstructionCategory;
}

/** A rendered document, read back. Used by the round-trip property test. */
export interface ParsedRender {
    /** `applyTo` / `paths` when a frontmatter block carried a glob field. */
    frontmatterField: string | null;
    frontmatter: Record<string, string | string[]>;
    /** The `# …` title, when the document has one. */
    title?: string;
    headings: string[];
    rules: ParsedRenderRule[];
}

/** The reverse of {@link CATEGORY_HEADINGS}, so a heading maps back to its category. */
const CATEGORY_BY_HEADING: ReadonlyMap<string, InstructionCategory> = new Map(
    CATEGORY_ORDER.map(category => [CATEGORY_HEADINGS[category], category]),
);

/**
 * Reads a rendered document back into rules.
 *
 * This is the other half of the round-trip property (`render → parse → wording
 * unchanged`): it understands exactly the shapes {@link renderInstructions}
 * writes and nothing else — a bullet starts a rule, a plain line continues it, a
 * blank line ends it, and a heading only sets the section.
 */
export function parseRendered(markdown: string): ParsedRender {
    const parsed = parseFrontmatter(markdown);
    const frontmatterField = ['applyTo', 'paths'].find(field => parsed.fields[field] !== undefined) ?? null;
    const lines = parsed.body.split('\n');

    const result: ParsedRender = {
        frontmatterField,
        frontmatter: parsed.fields,
        headings: [],
        rules: [],
    };
    let heading: string | undefined;
    let category: InstructionCategory | undefined;
    let openRule = -1;

    for (const line of lines) {
        const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
        if (headingMatch) {
            openRule = -1;
            const level = headingMatch[1].length;
            const text = headingMatch[2].trim();
            if (level === 1 && result.title === undefined && result.headings.length === 0) {
                result.title = text;
                continue;
            }
            heading = text;
            category = CATEGORY_BY_HEADING.get(text);
            result.headings.push(text);
            continue;
        }
        const bullet = /^[-*+]\s+(.*)$/.exec(line);
        if (bullet) {
            result.rules.push({ wording: bullet[1], heading, category });
            openRule = result.rules.length - 1;
            continue;
        }
        if (line.trim() === '') {
            openRule = -1;
            continue;
        }
        if (openRule >= 0) {
            // A wrapped rule: the continuation belongs to the rule above it.
            result.rules[openRule] = {
                ...result.rules[openRule],
                wording: `${result.rules[openRule].wording}\n${line}`,
            };
        }
    }

    return result;
}



/** One line of a preview diff. */
export interface PreviewLine {
    kind: 'context' | 'added' | 'removed';
    text: string;
}

export interface PreviewDiff {
    lines: PreviewLine[];
    added: number;
    removed: number;
    /** True when the documents are byte-identical. */
    unchanged: boolean;
    /**
     * True when the documents were too large for an exact line diff and the whole
     * file is reported as replaced — a coarse diff is labelled, never implied.
     */
    coarse: boolean;
}

/** Above this many lines per side the preview falls back to a coarse diff. */
export const MAX_DIFF_LINES = 1000;

/** The lines of a document, with line endings normalised for comparison only. */
function documentLines(text: string): string[] {
    if (text === '') { return []; }
    const normalised = text.replace(/\r\n/g, '\n');
    const lines = normalised.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') { lines.pop(); }
    return lines;
}

/** Longest-common-subsequence table for two line lists, bounded by the caller. */
function commonSubsequence(a: readonly string[], b: readonly string[]): number[][] {
    const table: number[][] = Array.from(
        { length: a.length + 1 },
        () => new Array<number>(b.length + 1).fill(0),
    );
    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            table[i][j] = a[i] === b[j]
                ? table[i + 1][j + 1] + 1
                : Math.max(table[i + 1][j], table[i][j + 1]);
        }
    }
    return table;
}

/**
 * A deterministic line diff between the file on disk and the rendered set.
 *
 * Pure and dependency-free: the deployer's preview (Phase 5) needs the same
 * answer the panel shows (Phase 4), so it is computed here rather than in a host
 * module. Nothing is truncated: an oversized pair is reported as coarse instead.
 */
export function previewDiff(previous: string, next: string): PreviewDiff {
    if (previous === next) {
        return {
            lines: documentLines(next).map(text => ({ kind: 'context' as const, text })),
            added: 0,
            removed: 0,
            unchanged: true,
            coarse: false,
        };
    }

    const before = documentLines(previous);
    const after = documentLines(next);
    if (before.length > MAX_DIFF_LINES || after.length > MAX_DIFF_LINES) {
        return {
            lines: [
                ...before.map(text => ({ kind: 'removed' as const, text })),
                ...after.map(text => ({ kind: 'added' as const, text })),
            ],
            added: after.length,
            removed: before.length,
            unchanged: false,
            coarse: true,
        };
    }

    const table = commonSubsequence(before, after);
    const lines: PreviewLine[] = [];
    let added = 0;
    let removed = 0;
    let i = 0;
    let j = 0;
    while (i < before.length && j < after.length) {
        if (before[i] === after[j]) {
            lines.push({ kind: 'context', text: before[i] });
            i++;
            j++;
            continue;
        }
        if (table[i + 1][j] >= table[i][j + 1]) {
            lines.push({ kind: 'removed', text: before[i] });
            removed++;
            i++;
            continue;
        }
        lines.push({ kind: 'added', text: after[j] });
        added++;
        j++;
    }
    while (i < before.length) {
        lines.push({ kind: 'removed', text: before[i] });
        removed++;
        i++;
    }
    while (j < after.length) {
        lines.push({ kind: 'added', text: after[j] });
        added++;
        j++;
    }

    return { lines, added, removed, unchanged: false, coarse: false };
}

/** A render plus the change it would make to a file that already exists. */
export interface RenderPreview {
    formatted: FormattedInstructions;
    /** The diff from `currentFile` to the rendered set. */
    diff: PreviewDiff;
}

/**
 * Renders a set and diffs it against the current contents of the target file.
 *
 * `currentFile` is the text as read (empty string for a file that does not exist
 * yet), so a caller can show "what would change" without writing anything.
 */
export function renderPreview(input: FormatterInput, currentFile: string): RenderPreview {
    const formatted = renderInstructions(input);
    return { formatted, diff: previewDiff(currentFile, formatted.markdown) };
}

