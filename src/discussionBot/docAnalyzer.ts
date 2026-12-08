// src/discussionBot/docAnalyzer.ts
//
// Phase 1 — the Documentation Analyzer.
//
// Turns the configured Markdown sources into a `FeatureInventory`: what the
// product does, in the product's own words, with `path#Lx-Ly` anchors so a
// generated article can cite its evidence. **No LLM, no network**: given the
// same file contents this module always returns the same inventory, which is
// what makes the generated articles reviewable.
//
// Pure functions only (plus `readSources`, which reads exactly the files it is
// given): nothing here references `process.platform`, spawns a process or knows
// a repository-specific path — see the folder rule in `types.ts`.
//
// Where each signal comes from (work plan, Phase 1):
//
// | Source                              | Signal                   | Rule                                              |
// |-------------------------------------|--------------------------|---------------------------------------------------|
// | `docs/user-guide.md`                | the `##` sections        | one `Feature` per `##`; `id` = slug of the heading |
// | `docs/architecture.md`, `intent.md` | `##` / `###` headings    | `sectionRefs` on an existing feature only          |
// | `README.md`                         | `- **Label** — sentence` | merges by label, otherwise creates a feature       |
// | `CHANGELOG.md`                      | `### <headline>` blocks  | `sectionRefs`, matched on the block's area only     |
// | all                                 | fenced code blocks       | counted, never copied (the validator rejects pastes) |
//
// Determinism note: `analyzeSources` walks sources in a fixed *kind* order
// (primary → reference → readme → changelog) rather than the order they happen
// to be listed in `sources`, and merges by feature id, so reordering the config
// can never reorder the inventory.

import * as fs from 'fs';
import * as path from 'path';
import { slugify } from './markdown';
import type { AnalyzerWarning, Feature, FeatureInventory } from './types';

// ── Defaults ─────────────────────────────────────────────────────────────────

/**
 * Headings that can never become article material.
 *
 * Configurable, because every repository has its own "do not market this"
 * sections; these four are the ones that are never interesting anywhere.
 */
export const DEFAULT_HEADING_DENY_LIST: readonly string[] = [
    'Known Limitations',
    'Feedback',
    'Table of Contents',
    'Troubleshooting',
];

/**
 * Verbs a bullet must start with to count as a use case.
 *
 * A use case is "something a reader wants to do" — `Search by meaning`,
 * `Export the session` — not a noun phrase. The heuristic is deliberately
 * shallow and configurable: it only has to be *reviewable*, because Phase 2
 * puts the result in front of a human as a proposal, never publishes it.
 */
export const DEFAULT_USE_CASE_VERBS: readonly string[] = [
    'find',
    'search',
    'export',
    'browse',
    'recover',
    'compare',
    'track',
    'link',
    'share',
    'generate',
    'tag',
];

/** Basename of the source that owns the `##` sections (the primary source). */
export const PRIMARY_SOURCE_BASENAME = 'user-guide.md';

/** Basename of the source whose `- **Bold** —` bullets describe capabilities. */
export const README_BASENAME = 'README.md';

/** Basename of the source whose `###` blocks become "since vN" evidence. */
export const CHANGELOG_BASENAME = 'CHANGELOG.md';

/** README sections (and their subsections) that hold capability bullets. */
export const README_FEATURE_SECTIONS: readonly string[] = ['What you get', 'Feature tour'];

/** Heading levels a reference document may contribute `sectionRefs` at. */
const REFERENCE_LEVELS: readonly number[] = [2, 3];

// ── Shapes ───────────────────────────────────────────────────────────────────

/** One Markdown source, already read. `path` is repository-relative, POSIX. */
export interface SourceFile {
    path: string;
    content: string;
}

/** Result of reading the configured sources: what was found, what was not. */
export interface SourceReadResult {
    files: SourceFile[];
    warnings: AnalyzerWarning[];
}

/** An ATX heading, with its 1-based line number. */
export interface Heading {
    level: number;
    text: string;
    /** 1-based line of the heading itself. */
    line: number;
}

/**
 * A heading plus the lines that belong to it: everything up to the next heading
 * of the same or a higher level, which is why a `##` section contains its `###`
 * subsections.
 */
export interface Section {
    heading: string;
    level: number;
    body: string;
    /** 1-based line of the heading — the start of `path#Lx-Ly`. */
    lineStart: number;
    /** 1-based line of the last non-blank body line, or `lineStart`. */
    lineEnd: number;
}

/** A fenced code block. Counted, never copied. */
export interface CodeBlockSpan {
    /** Language tag on the opening fence, or `''`. */
    language: string;
    lineStart: number;
    lineEnd: number;
    /** Lines between the fences. */
    lineCount: number;
}

/** One `###` block of the changelog, as citable evidence. */
export interface ChangelogBlock {
    headline: string;
    line: number;
    lineEnd: number;
    sectionRef: string;
}

/** One `- **Label** — sentence` bullet of the README. */
export interface ReadmeBullet {
    label: string;
    text: string;
    /** 1-based line the bullet sits on. */
    line: number;
}

/** Knobs every extractor accepts; all of them default to the constants above. */
export interface AnalyzerOptions {
    denyList?: readonly string[];
    useCaseVerbs?: readonly string[];
}

/** Which role a source plays in the inventory. */
export type SourceKind = 'primary' | 'reference' | 'readme' | 'changelog';

// ── Text helpers ─────────────────────────────────────────────────────────────

/** Strips a UTF-8 BOM and normalises line endings, so `\r\n` can never split a heading. */
function normalizeText(text: string): string {
    return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function splitLines(markdown: string): string[] {
    return normalizeText(markdown).split('\n');
}

/**
 * Lowercased ASCII word tokens of a heading or label — the basis of every
 * comparison in this module.
 *
 * Deliberately *not* `normalizeTitle` from `markdown.ts`: that one drops a
 * leading interrogative, which is right for dedup against GitHub titles and
 * wrong for matching a heading like `Why it matters`.
 */
export function matchTokens(text: string): string[] {
    return text
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(' ')
        .filter((token) => token !== '');
}

function matchKey(text: string): string {
    return matchTokens(text).join(' ');
}

/** `docs/user-guide.md#L691-L748` — the anchor an article cites. */
export function sectionRef(sourcePath: string, section: Pick<Section, 'lineStart' | 'lineEnd'>): string {
    return `${sourcePath}#L${section.lineStart}-L${section.lineEnd}`;
}

/** Repository-relative paths are reported POSIX-style on every OS. */
export function toPosixPath(filePath: string): string {
    return filePath.replace(/\\/g, '/');
}

/** The first sentence of a block of prose, whitespace-collapsed. */
export function firstSentence(text: string): string {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    if (collapsed === '') { return ''; }
    const match = /^(.*?[.!?])(?:\s|$)/.exec(collapsed);
    return (match ? match[1] : collapsed).trim();
}

/** A list item: `- `, `* `, `+ ` or `1. ` / `1) `, at any indentation. */
const BULLET_PATTERN = /^\s*[-*+]\s+(.*)$/;
const LIST_ITEM_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s+/;

/** A line that structures a section instead of describing it. */
function isStructuralLine(line: string): boolean {
    const trimmed = line.trim();
    return trimmed === ''
        || trimmed.startsWith('#')
        || trimmed.startsWith('>')
        || trimmed.startsWith('|')
        || trimmed.startsWith('<!--')
        || /^([-*_])\1{2,}$/.test(trimmed)
        || LIST_ITEM_PATTERN.test(trimmed);
}

/**
 * The first paragraph of *prose* in a section body.
 *
 * A section often opens with a numbered install list, a table or a sub-heading
 * (`## Getting Started`, `## Sidebar Overview`, `## Workspace & File History`).
 * Taking the raw first line would then describe the feature as "1." or paste a
 * Markdown table into the article, so structural lines are skipped until real
 * prose starts — and an empty result stays empty rather than inventing prose.
 */
export function firstParagraph(body: string): string {
    const prose: string[] = [];
    for (const line of splitLines(body)) {
        if (isStructuralLine(line)) {
            if (prose.length > 0) { break; }
            continue;
        }
        prose.push(line.trim());
    }
    return prose.join(' ');
}


/**
 * Removes emphasis, code ticks and links from a line so an extracted use case
 * reads as prose (`- **Search** by [meaning](…)` → `Search by meaning`).
 */
function cleanInlineMarkdown(text: string): string {
    return text
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[*_`]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Removes the *formatting* from prose while keeping the words intact.
 *
 * Narrower than {@link cleanInlineMarkdown} on purpose: a description keeps
 * `snake_case` identifiers and `**emphasis**` becomes plain text, because the
 * description is quoted into an article rather than re-tokenised.
 */
function stripInlineFormatting(text: string): string {
    return text
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
}

function stripLeadingPunctuation(text: string): string {
    return text.replace(/^[\s:;,.–—-]+/, '').trim();
}

/** `1. Tech Stack` → `Tech Stack`, so a numbered document still yields readable names. */
function stripHeadingEnumeration(text: string): string {
    return text.replace(/^\d+[.)]\s+/, '').trim();
}

// ── Fenced code blocks ───────────────────────────────────────────────────────

/** A fence: three or more backticks or tildes, indented at most three spaces. */
const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;

interface FenceSpec {
    char: string;
    length: number;
}

interface FenceSpan extends FenceSpec {
    startLine: number;
    /** 1-based line of the closing fence, or the last line if it never closes. */
    endLine: number;
    language: string;
    /** False when the document ends inside the fence. */
    closed: boolean;
}

function closesFence(line: string, match: RegExpExecArray, fence: FenceSpec): boolean {
    return match[1][0] === fence.char
        && match[1].length >= fence.length
        && line.slice(match[0].length).trim() === '';
}

/**
 * Walks the document once, pairing fences.
 *
 * A state machine rather than a regex pass: a `##` line inside a fence must not
 * become a heading, and only a fence of the same character and at least the same
 * length closes the block (``` inside a ~~~ block is text).
 */
function scanFences(lines: readonly string[]): FenceSpan[] {
    const spans: FenceSpan[] = [];
    let open: (FenceSpec & { startLine: number; language: string }) | undefined;

    lines.forEach((line, index) => {
        const match = FENCE_PATTERN.exec(line);
        if (open) {
            if (match && closesFence(line, match, open)) {
                spans.push({ ...open, endLine: index + 1, closed: true });
                open = undefined;
            }
            return;
        }
        if (!match) { return; }
        open = {
            char: match[1][0],
            length: match[1].length,
            startLine: index + 1,
            language: line.slice(match[0].length).trim(),
        };
    });

    // An unterminated fence still hides its contents from the heading scanner —
    // silently treating the rest of the document as prose would be worse.
    if (open) { spans.push({ ...open, endLine: lines.length, closed: false }); }
    return spans;
}

/**
 * Every fenced code block in a document.
 *
 * "Counted, not copied": the inventory never carries source code, but Phase 4's
 * `E_SOURCE_PASTE` rule needs to know how much code a document (or an article)
 * contains — and this is the same scanner that keeps fenced `##` lines out of
 * the heading list.
 */
export function scanCodeBlocks(markdown: string): CodeBlockSpan[] {
    return scanFences(splitLines(markdown)).map((span) => {
        // A terminated block is bounded by two fence lines; an unterminated one
        // runs to the end of the document, so its last line is still content.
        const fences = span.closed ? 2 : 1;
        return {
            language: span.language,
            lineStart: span.startLine,
            lineEnd: span.endLine,
            lineCount: Math.max(0, span.endLine - span.startLine - fences + 1),
        };
    });
}

/** How many fenced code blocks a document contains. */
export function countFencedCodeBlocks(markdown: string): number {
    return scanFences(splitLines(markdown)).length;
}

// ── Headings and sections ────────────────────────────────────────────────────

/**
 * ATX heading: 1–6 `#`, at least one space, optional closing hashes.
 *
 * Setext headings (`Title` + `====`) are not scanned: every document this
 * pipeline reads uses ATX, and guessing at underlines inside prose would create
 * headings out of table rules.
 */
const HEADING_PATTERN = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;

/**
 * Every heading in a document, in document order.
 *
 * Headings inside fenced code blocks are ignored (a `## comment` inside a shell
 * snippet is not a section), which is the single most common way a naive
 * Markdown parser corrupts an inventory.
 */
export function scanHeadings(markdown: string): Heading[] {
    const lines = splitLines(markdown);
    const fenced = new Set<number>();
    for (const span of scanFences(lines)) {
        for (let line = span.startLine; line <= span.endLine; line++) { fenced.add(line); }
    }

    const headings: Heading[] = [];
    lines.forEach((line, index) => {
        const lineNumber = index + 1;
        if (fenced.has(lineNumber)) { return; }
        const match = HEADING_PATTERN.exec(line);
        if (!match) { return; }
        const text = match[2].replace(/\s+/g, ' ').trim();
        if (text === '') { return; }
        headings.push({ level: match[1].length, text, line: lineNumber });
    });
    return headings;
}

/**
 * Slices a document into one {@link Section} per heading.
 *
 * A section runs from its heading to the line before the next heading of the
 * same or a higher level, so a `##` keeps its `###` subsections — that is the
 * range an article cites (`docs/user-guide.md#L980-L1196`). `lineEnd` stops at
 * the last non-blank line so the anchor never points at a run of empty lines.
 *
 * @param headings Headings of the same document, in document order (as
 *                 `scanHeadings` returns them).
 */
export function sliceSections(headings: readonly Heading[], markdown: string): Section[] {
    const lines = splitLines(markdown);

    return headings.map((heading, index) => {
        const next = headings.slice(index + 1).find((candidate) => candidate.level <= heading.level);
        const rangeEnd = next ? next.line - 1 : lines.length;
        const bodyLines = lines.slice(heading.line, rangeEnd);

        let lastNonBlank = bodyLines.length;
        while (lastNonBlank > 0 && bodyLines[lastNonBlank - 1].trim() === '') { lastNonBlank--; }
        let firstNonBlank = 0;
        while (firstNonBlank < lastNonBlank && bodyLines[firstNonBlank].trim() === '') { firstNonBlank++; }

        return {
            heading: heading.text,
            level: heading.level,
            body: bodyLines.slice(firstNonBlank, lastNonBlank).join('\n'),
            lineStart: heading.line,
            lineEnd: Math.max(heading.line, heading.line + lastNonBlank),
        };
    });
}

// ── Feature extraction ───────────────────────────────────────────────────────

/** True when a heading is on the deny-list (case- and punctuation-insensitive). */
export function isDeniedHeading(text: string, denyList: readonly string[] = DEFAULT_HEADING_DENY_LIST): boolean {
    const key = matchKey(text);
    return key !== '' && denyList.some((entry) => matchKey(entry) === key);
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Bullet items in a section body that start with one of `verbs`.
 *
 * This is the "use case" signal — the thing a reader wants to do — and it is
 * what Phase 2 turns into proposals. Only bullets are considered: prose in a
 * section is a description, not a use case.
 */
export function extractUseCases(
    body: string,
    verbs: readonly string[] = DEFAULT_USE_CASE_VERBS,
): string[] {
    if (verbs.length === 0) { return []; }
    const pattern = new RegExp(`^(?:${verbs.map(escapeRegExp).join('|')})\\b`, 'i');
    const seen = new Set<string>();
    const useCases: string[] = [];

    for (const line of splitLines(body)) {
        const match = BULLET_PATTERN.exec(line);
        if (!match) { continue; }
        const text = cleanInlineMarkdown(match[1]);
        if (text === '' || !pattern.test(text) || seen.has(text)) { continue; }
        seen.add(text);
        useCases.push(text);
    }
    return useCases;
}

function cloneFeature(feature: Feature): Feature {
    return {
        ...feature,
        sectionRefs: [...feature.sectionRefs],
        useCases: [...feature.useCases],
    };
}

function addSectionRef(feature: Feature, ref: string): void {
    if (!feature.sectionRefs.includes(ref)) { feature.sectionRefs.push(ref); }
}

function addUseCases(feature: Feature, useCases: readonly string[]): void {
    for (const useCase of useCases) {
        if (!feature.useCases.includes(useCase)) { feature.useCases.push(useCase); }
    }
}

/**
 * Merges two feature lists by `id`, in first-seen order.
 *
 * Two sources can describe the same capability (a `##` section and a README
 * bullet that slug the same way); merging keeps `id` unique, which is what
 * `TopicCatalogEntry.feature` refers to.
 */
export function mergeFeatureLists(
    base: readonly Feature[],
    addition: readonly Feature[],
): Feature[] {
    const merged = base.map(cloneFeature);
    const byId = new Map<string, Feature>(merged.map((feature) => [feature.id, feature]));

    for (const feature of addition) {
        const existing = byId.get(feature.id);
        if (!existing) {
            const copy = cloneFeature(feature);
            merged.push(copy);
            byId.set(copy.id, copy);
            continue;
        }
        for (const ref of feature.sectionRefs) { addSectionRef(existing, ref); }
        addUseCases(existing, feature.useCases);
        if (existing.description === '') { existing.description = feature.description; }
    }
    return merged;
}

/**
 * One `Feature` per `##` heading of the primary documentation source.
 *
 * Denied headings (see {@link DEFAULT_HEADING_DENY_LIST}) are dropped here — not
 * filtered later — so a "Known Limitations" section can never reach an article
 * through any code path. Two headings that slug to the same id are merged rather
 * than emitting a duplicate id.
 */
export function mapUserGuideSections(
    sourcePath: string,
    sections: readonly Section[],
    options: AnalyzerOptions & { level?: number } = {},
): Feature[] {
    const level = options.level ?? 2;
    const denyList = options.denyList ?? DEFAULT_HEADING_DENY_LIST;
    const verbs = options.useCaseVerbs ?? DEFAULT_USE_CASE_VERBS;
    const features: Feature[] = [];
    const byId = new Map<string, Feature>();

    for (const section of sections) {
        if (section.level !== level) { continue; }
        if (isDeniedHeading(section.heading, denyList)) { continue; }
        const name = stripHeadingEnumeration(section.heading);

        const ref = sectionRef(sourcePath, section);
        const id = slugify(name);
        const existing = byId.get(id);
        if (existing) {
            addSectionRef(existing, ref);
            addUseCases(existing, extractUseCases(section.body, verbs));
            continue;
        }

        const feature: Feature = {
            id,
            name,
            description: firstSentence(stripInlineFormatting(firstParagraph(section.body))),
            sectionRefs: [ref],
            useCases: extractUseCases(section.body, verbs),
        };
        byId.set(id, feature);
        features.push(feature);
    }
    return features;
}

// ── README capability bullets ────────────────────────────────────────────────

/** `- **Label** — sentence`, the shape the README uses to introduce features. */
const README_BULLET_PATTERN = /^\s*[-*+]\s+\*\*(.+?)\*\*(.*)$/;

/** The separator between a bold label and its sentence: ` — `, ` – ` or ` - `. */
const LABEL_SEPARATOR_PATTERN = /^\s*(?:[—–]|\s-\s)\s*/;

/**
 * The capability bullets of the README's "What you get" / "Feature tour"
 * sections (and of their `###` subsections).
 *
 * Scoped on purpose: the same page also carries install steps, a comparison
 * table and a license note, none of which describe a capability.
 */
export function extractReadmeBullets(
    markdown: string,
    sectionNames: readonly string[] = README_FEATURE_SECTIONS,
): ReadmeBullet[] {
    const lines = splitLines(markdown);
    const sections = sliceSections(scanHeadings(markdown), markdown);
    const wanted = sectionNames.map(matchKey);
    const seen = new Set<number>();
    const bullets: ReadmeBullet[] = [];

    for (const section of sections) {
        if (section.level > 3 || !wanted.includes(matchKey(section.heading))) { continue; }
        for (let lineNumber = section.lineStart + 1; lineNumber <= section.lineEnd; lineNumber++) {
            if (seen.has(lineNumber)) { continue; }
            const match = README_BULLET_PATTERN.exec(lines[lineNumber - 1] ?? '');
            if (!match) { continue; }
            const label = cleanInlineMarkdown(match[1]);
            if (label === '') { continue; }
            seen.add(lineNumber);
            bullets.push({
                label,
                text: stripLeadingPunctuation(
                    cleanInlineMarkdown(match[2].replace(LABEL_SEPARATOR_PATTERN, '')),
                ),
                line: lineNumber,
            });
        }
    }
    return bullets;
}

/**
 * Merges README bullets into the inventory.
 *
 * A bullet whose label matches an existing feature **by normalised label or by
 * slug** only adds a `sectionRef` — it is evidence for that feature. An
 * unmatched bullet becomes a new feature, which is how a capability the user
 * guide buries inside a larger section still becomes addressable by
 * `TopicCatalogEntry.feature`.
 *
 * A created feature carries no `useCases`: a README bullet is a capability
 * sentence ("Search — full-text search with ranked snippets"), not a bullet list
 * item that starts with a verb, and inventing one here would put words in the
 * documentation's mouth. Use cases come from the numbered user-guide bullets.
 */
export function mergeReadmeFeatures(
    features: readonly Feature[],
    sourcePath: string,
    bullets: readonly ReadmeBullet[],
): Feature[] {
    const merged = features.map(cloneFeature);
    const byKey = new Map<string, Feature>();
    for (const feature of merged) {
        byKey.set(matchKey(feature.name), feature);
        byKey.set(feature.id, feature);
    }

    for (const bullet of bullets) {
        const ref = `${sourcePath}#L${bullet.line}`;
        const existing = byKey.get(matchKey(bullet.label)) ?? byKey.get(slugify(bullet.label));
        if (existing) {
            addSectionRef(existing, ref);
            continue;
        }

        const created: Feature = {
            id: slugify(bullet.label),
            name: bullet.label,
            description: firstSentence(stripInlineFormatting(`${bullet.label} ${bullet.text}`.trim())),
            sectionRefs: [ref],
            useCases: [],
        };
        merged.push(created);
        byKey.set(matchKey(created.name), created);
        byKey.set(created.id, created);
    }
    return merged;
}

// ── Reference documents and the changelog ────────────────────────────────────

function containsAll(haystack: readonly string[], needle: readonly string[]): boolean {
    return needle.length > 0 && needle.every((token) => haystack.includes(token));
}

/**
 * The feature a piece of text is about: whole-word containment in either
 * direction (so "Search" matches "Full-text search" and vice versa), with an
 * exact name match winning outright and a longer overlap beating a shorter one.
 * Ties break on `id` so the answer never depends on list order.
 */
export function findFeatureForText(features: readonly Feature[], text: string): Feature | undefined {
    const tokens = matchTokens(text);
    if (tokens.length === 0) { return undefined; }

    let best: Feature | undefined;
    let bestScore = 0;

    for (const feature of features) {
        const nameTokens = matchTokens(feature.name);
        if (nameTokens.length === 0) { continue; }
        if (!containsAll(tokens, nameTokens) && !containsAll(nameTokens, tokens)) { continue; }

        const exact = nameTokens.length === tokens.length && containsAll(tokens, nameTokens);
        const overlap = Math.min(tokens.length, nameTokens.length);
        const distance = Math.min(Math.abs(tokens.length - nameTokens.length), 99);
        const score = exact ? 1000 : overlap * 100 - distance;

        if (score > bestScore || (score === bestScore && best !== undefined && feature.id < best.id)) {
            best = feature;
            bestScore = score;
        }
    }
    return best;
}

/**
 * Attaches `sectionRefs` from a reference document (architecture, intent) to the
 * features it talks about.
 *
 * Reference documents never *create* features: their headings are internal
 * component names (`extension.ts`, `SessionIndex`) and treating those as product
 * features would pollute the catalog.
 */
export function linkSectionRefs(
    features: readonly Feature[],
    sourcePath: string,
    sections: readonly Section[],
    levels: readonly number[] = REFERENCE_LEVELS,
): Feature[] {
    const linked = features.map(cloneFeature);
    for (const section of sections) {
        if (!levels.includes(section.level)) { continue; }
        const feature = findFeatureForText(linked, section.heading);
        if (feature) { addSectionRef(feature, sectionRef(sourcePath, section)); }
    }
    return linked;
}

/** Every `###` block of a changelog, with its anchor. */
export function scanChangelog(markdown: string, sourcePath: string = CHANGELOG_BASENAME): ChangelogBlock[] {
    return sliceSections(scanHeadings(markdown), markdown)
        .filter((section) => section.level === 3)
        .map((section) => ({
            headline: section.heading,
            line: section.lineStart,
            lineEnd: section.lineEnd,
            sectionRef: sectionRef(sourcePath, section),
        }));
}

/** `Area — what changed` → `Area`; the headline's own separator. */
const HEADLINE_AREA_PATTERN = /\s+[—–]\s+|\s+-\s+/;

/**
 * Links changelog blocks to features by the block's **area** — the text before
 * its separator ("Analytics — one shared aggregate…" → "Analytics").
 *
 * No attempt is made to read features out of the prose: the block titles are
 * free-form, and a guess here would put marketing claims in front of a human.
 * A block whose area matches nothing simply stays unlinked.
 */
export function linkChangelogFeatures(
    features: readonly Feature[],
    blocks: readonly ChangelogBlock[],
): Feature[] {
    const linked = features.map(cloneFeature);
    for (const block of blocks) {
        const area = block.headline.split(HEADLINE_AREA_PATTERN)[0].trim();
        // No separator means a free-form title ("Guards (rename tracking)"): it
        // names no area, so there is nothing to link it to.
        if (area === block.headline) { continue; }
        const feature = findFeatureForText(linked, area);
        if (feature) { addSectionRef(feature, block.sectionRef); }
    }
    return linked;
}

// ── Source classification and reading ────────────────────────────────────────

/**
 * Which role a source plays, decided from its **basename**.
 *
 * Path-based rather than content-based on purpose: a repository that renames
 * `docs/user-guide.md` keeps working by listing the new path, and nothing is
 * inferred from prose.
 */
export function classifySource(sourcePath: string): SourceKind {
    const base = path.posix.basename(toPosixPath(sourcePath)).toLowerCase();
    if (base === README_BASENAME.toLowerCase()) { return 'readme'; }
    if (base === CHANGELOG_BASENAME.toLowerCase()) { return 'changelog'; }
    if (base === PRIMARY_SOURCE_BASENAME) { return 'primary'; }
    return 'reference';
}

/**
 * Reads every configured source from `rootDir`.
 *
 * A file that is listed but does not exist produces a **warning**, never a
 * throw: a repository may legitimately list `RELEASE_NOTES.md` before it is
 * written, and refusing to analyse the rest of the documentation would be a
 * worse outcome than a smaller inventory. Duplicate paths are read once, and
 * reported paths are always POSIX-style so anchors are identical on Windows.
 */
export function readSources(rootDir: string, sources: readonly string[]): SourceReadResult {
    const files: SourceFile[] = [];
    const warnings: AnalyzerWarning[] = [];
    const seen = new Set<string>();

    for (const source of sources) {
        const relative = toPosixPath(source);
        if (seen.has(relative)) { continue; }
        seen.add(relative);

        let content: string;
        try {
            content = fs.readFileSync(path.join(rootDir, source), 'utf8');
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            warnings.push({
                source: relative,
                message: code === 'ENOENT'
                    ? 'listed in "sources" but not found; skipped'
                    : `cannot be read (${code ?? 'unknown error'}); skipped`,
            });
            continue;
        }
        files.push({ path: relative, content });
    }

    return { files, warnings };
}

// ── Composition ──────────────────────────────────────────────────────────────

/** The order sources are folded in; independent of how `sources` is written. */
const SOURCE_KIND_ORDER: readonly SourceKind[] = ['primary', 'reference', 'readme', 'changelog'];

/**
 * Builds the feature inventory from already-read sources.
 *
 * Pure: a function of the file contents alone. Sources are folded in
 * {@link SOURCE_KIND_ORDER} so reordering `sources` in the config cannot change
 * the inventory, and every merge keeps first-seen order so the diff between two
 * runs is empty unless the documentation changed.
 */
export function analyzeSources(
    files: readonly SourceFile[],
    options: AnalyzerOptions = {},
): FeatureInventory {
    const denyList = options.denyList ?? DEFAULT_HEADING_DENY_LIST;
    const useCaseVerbs = options.useCaseVerbs ?? DEFAULT_USE_CASE_VERBS;
    const warnings: AnalyzerWarning[] = [];
    let features: Feature[] = [];

    // A repository whose primary document is called something else (`DOCS.md`,
    // `manual.md`) used to produce an *empty* inventory in total silence: every
    // other source only annotates features that already exist, so there was nothing
    // to annotate and nothing to report. Discovered in Phase 8 by running the
    // pipeline against a second repository; a warning is the cheap half of the fix
    // (making the role configurable is a schema change, i.e. a migration).
    if (files.length > 0 && !files.some((file) => classifySource(file.path) === 'primary')) {
        warnings.push({
            source: PRIMARY_SOURCE_BASENAME,
            message: `no source is named "${PRIMARY_SOURCE_BASENAME}", so no file defines the`
                + ' features and the inventory is empty: the other sources can only annotate'
                + ` existing features. Rename the document whose "##" sections describe the`
                + ` product to "${PRIMARY_SOURCE_BASENAME}", or list it as that path.`,
        });
    }

    for (const kind of SOURCE_KIND_ORDER) {
        for (const file of files) {
            if (classifySource(file.path) !== kind) { continue; }

            const headings = scanHeadings(file.content);
            const sections = sliceSections(headings, file.content);

            switch (kind) {
                case 'primary':
                    if (!headings.some((heading) => heading.level === 2)) {
                        warnings.push({
                            source: file.path,
                            message: 'no "##" headings found; no features extracted',
                        });
                    }
                    features = mergeFeatureLists(
                        features,
                        mapUserGuideSections(file.path, sections, { denyList, useCaseVerbs }),
                    );
                    break;
                case 'reference':
                    features = linkSectionRefs(features, file.path, sections);
                    break;
                case 'readme':
                    features = mergeReadmeFeatures(
                        features,
                        file.path,
                        extractReadmeBullets(file.content),
                    );
                    break;
                default:
                    features = linkChangelogFeatures(
                        features,
                        scanChangelog(file.content, file.path),
                    );
                    break;
            }
        }
    }

    return { features, warnings };
}






