// src/discussionBot/articleValidator.ts
//
// Phase 4 — the structural contract, enforced.
//
// `articleGenerator` guarantees that every section exists; this module refuses to
// let the draft through unless the article is also *provable*: the seven headings
// in the right order, a problem-shaped title, no placeholder text, at least one
// real screenshot, a sane length, no pasted source, no hype.
//
// Two deliberate design points:
//
// 1. **Every issue names one rule.** `E_*` blocks the PR, `W_*` is advice that a
//    reviewer reads in the PR body. Nothing here throws: `validate` always returns
//    a list, so a caller can print all of it at once instead of fixing one problem
//    per run.
// 2. **The one file-system rule is injected.** `E_BROKEN_IMAGE` has to look at the
//    checkout, so the root comes in as an argument (`assetRoot`) and the check
//    itself can be replaced (`assetExists`) — which is what keeps this module a
//    pure function of its arguments in tests and in the future extracted package.
//
// Pure apart from that check: no clock, no network, no platform, no repository
// path of its own.

import * as fs from 'fs';
import * as path from 'path';
import { RAW_BASE_TOKEN, extractImageTargets, sectionHeadings } from './articleGenerator';
import { scanCodeBlocks, scanHeadings, toPosixPath } from './docAnalyzer';
import type { FeatureInventory, GeneratedArticle } from './types';

// ── Rule identifiers ─────────────────────────────────────────────────────────

/**
 * Rule ids. They end up in PR bodies and job summaries, so they are stable and
 * greppable — `E_UNSUBSTITUTED` in a log means exactly one thing.
 */
export const VALIDATION_RULES = {
    headingSet: 'E_HEADING_SET',
    featureFirst: 'E_FEATURE_FIRST',
    placeholder: 'E_PLACEHOLDER',
    noScreenshot: 'E_NO_SCREENSHOT',
    brokenImage: 'E_BROKEN_IMAGE',
    length: 'E_LENGTH',
    sourcePaste: 'E_SOURCE_PASTE',
    unsubstituted: 'E_UNSUBSTITUTED',
    marketing: 'W_MARKETING',
    readability: 'W_READABILITY',
} as const;

/** `error` blocks the PR; `warning` is printed and reviewed. */
export type ValidationSeverity = 'error' | 'warning';

/** One finding. */
export interface ValidationIssue {
    rule: string;
    severity: ValidationSeverity;
    message: string;
}

// ── Thresholds ───────────────────────────────────────────────────────────────

/** Below this the article is a stub, not a discussion post. */
export const MIN_ARTICLE_WORDS = 400;

/** Above this nobody reads it, and it belongs in the docs instead. */
export const MAX_ARTICLE_WORDS = 1200;

/** A fenced block longer than this is pasted source, not an illustration. */
export const MAX_CODE_BLOCK_LINES = 12;

/** One paragraph longer than this is a wall of text. */
export const MAX_PARAGRAPH_WORDS = 120;

/** Words that claim a benefit without describing one. */
export const HYPE_WORDS: readonly string[] = ['revolutionary', 'game-changer', '10x', 'effortless'];

/** Free-text markers that must not survive into a draft. */
const PLACEHOLDER_MARKERS: readonly { pattern: RegExp; label: string }[] = [
    { pattern: /\bTODO\b/i, label: 'TODO' },
    { pattern: /\bTBD\b/i, label: 'TBD' },
    { pattern: /\bLorem\b/i, label: 'Lorem' },
    // Any template token except the one the publisher substitutes on purpose.
    { pattern: /\{\{(?!RAW_BASE\}\})/, label: '{{…}}' },
];

// ── Options ──────────────────────────────────────────────────────────────────

/** What {@link validate} needs to know beyond the article itself. */
export interface ValidationOptions {
    /** Feature names and ids for `E_FEATURE_FIRST`, and nothing else. */
    inventory: FeatureInventory;
    /** Mirrors `screenshots.enabled`; defaults to `{ enabled: true }`. */
    screenshots?: { enabled: boolean };
    /** Repository root the image paths resolve against; defaults to `.`. */
    assetRoot?: string;
    /**
     * Replaces the on-disk image check. Tests inject this so a rule about missing
     * files does not need a fixture directory.
     */
    assetExists?: (repoRelativePath: string) => boolean;
    /**
     * Publish-time mode: `{{RAW_BASE}}` must already have been substituted by the
     * publisher (Phase 6). Drafts keep the token, so the default is `false`.
     */
    atPublish?: boolean;
    /** Expected `##` headings; defaults to the article contract. */
    sections?: readonly string[];
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Words in a block of prose: whitespace-separated tokens, empties ignored. */
export function countWords(text: string): number {
    return text.split(/\s+/).filter((token) => token !== '').length;
}

/** Lowercase, punctuation to single spaces: how two names are compared. */
function normalizeName(text: string): string {
    return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** The `##` heading texts of an article body, in order. */
export function sectionHeadingTexts(body: string): string[] {
    return scanHeadings(body)
        .filter((heading) => heading.level === 2)
        .map((heading) => heading.text);
}

/** The `#` title of an article body, or `undefined` when there is none. */
export function articleTitle(body: string): string | undefined {
    return scanHeadings(body).find((heading) => heading.level === 1)?.text;
}

/**
 * A referenced image as a repository-relative path.
 *
 * Three forms reach this function: a draft's `{{RAW_BASE}}/content/...` token, an
 * already-published `https://raw.githubusercontent.com/...` URL, and a bare
 * relative path. Only the last two can be checked on disk, and an absolute URL to
 * somewhere else is not this repository's problem.
 */
export function toRepoRelativeImage(target: string): string | undefined {
    const cleaned = toPosixPath(target.trim());
    if (cleaned.startsWith(RAW_BASE_TOKEN)) {
        return cleaned.slice(RAW_BASE_TOKEN.length).replace(/^\/+/, '');
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) { return undefined; }
    return cleaned.replace(/^\.?\/+/, '');
}

/** Line number of the first line matching a pattern, for a useful message. */
function lineOf(body: string, pattern: RegExp): number {
    const lines = body.split('\n');
    for (let index = 0; index < lines.length; index++) {
        if (pattern.test(lines[index])) { return index + 1; }
    }
    return 0;
}

/** Markdown blocks that are not prose: headings, lists, images, quotes, tables. */
function isProseParagraph(block: string): boolean {
    const first = block.trimStart();
    if (first.startsWith('#') || first.startsWith('-') || first.startsWith('*')) { return false; }
    if (first.startsWith('>') || first.startsWith('|') || first.startsWith('!')) { return false; }
    if (first.startsWith('```') || first.startsWith('~~~')) { return false; }
    return !/^\d+[.)]\s/.test(first);
}

/** Body split into blank-line separated blocks, with the line each starts on. */
function paragraphs(body: string): { text: string; line: number }[] {
    const result: { text: string; line: number }[] = [];
    let current: string[] = [];
    let start = 1;

    body.split('\n').forEach((line, index) => {
        if (line.trim() === '') {
            if (current.length > 0) { result.push({ text: current.join('\n'), line: start }); }
            current = [];
            return;
        }
        if (current.length === 0) { start = index + 1; }
        current.push(line);
    });
    if (current.length > 0) { result.push({ text: current.join('\n'), line: start }); }
    return result;
}

/** A message that lists a few offenders instead of all of them. */
function summarise(items: readonly string[], limit = 3): string {
    const shown = items.slice(0, limit).join(', ');
    const rest = items.length - limit;
    return rest > 0 ? `${shown} and ${rest} more` : shown;
}

// ── Rules ────────────────────────────────────────────────────────────────────

/** `E_HEADING_SET` — exactly the seven `##` headings, in order. */
function checkHeadingSet(
    body: string,
    expected: readonly string[],
    issues: ValidationIssue[],
): void {
    const actual = sectionHeadingTexts(body);
    if (actual.join('|') === expected.join('|')) { return; }

    const limit = Math.max(actual.length, expected.length);
    let detail = `the body has ${actual.length} "##" heading(s), the contract requires ${expected.length}`;
    for (let index = 0; index < limit; index++) {
        if (actual[index] !== expected[index]) {
            const found = actual[index] === undefined ? '(missing)' : `"${actual[index]}"`;
            detail = `section ${index + 1} must be "${expected[index] ?? '(none)'}" but is ${found}`;
            break;
        }
    }

    issues.push({
        rule: VALIDATION_RULES.headingSet,
        severity: 'error',
        message: `${detail}; the contract is: ${expected.join(' → ')}`,
    });
}

/** `E_FEATURE_FIRST` — the title is the problem, never the feature. */
function checkFeatureFirst(
    body: string,
    inventory: FeatureInventory,
    issues: ValidationIssue[],
): void {
    const title = articleTitle(body);
    if (title === undefined) {
        issues.push({
            rule: VALIDATION_RULES.featureFirst,
            severity: 'error',
            message: 'the body has no "# " title; the article must open with the question it answers',
        });
        return;
    }

    const normalizedTitle = normalizeName(title);
    const offender = inventory.features.find((feature) => [feature.name, feature.id].some((candidate) => {
        const normalized = normalizeName(candidate);
        if (normalized === '') { return false; }
        return normalizedTitle === normalized || normalizedTitle.startsWith(`${normalized} `);
    }));

    if (offender !== undefined) {
        issues.push({
            rule: VALIDATION_RULES.featureFirst,
            severity: 'error',
            message: `the title "${title}" starts with the feature name "${offender.name}":`
                + ' the title must state the problem, not the feature',
        });
    }
}

/** `E_PLACEHOLDER` — no `TODO`, `TBD`, `Lorem` or unsubstituted `{{…}}` token. */
function checkPlaceholders(body: string, issues: ValidationIssue[]): void {
    const found: string[] = [];
    for (const marker of PLACEHOLDER_MARKERS) {
        const line = lineOf(body, marker.pattern);
        if (line > 0) { found.push(`${marker.label} (line ${line})`); }
    }
    if (found.length === 0) { return; }

    issues.push({
        rule: VALIDATION_RULES.placeholder,
        severity: 'error',
        message: `the body still contains placeholder text: ${found.join(', ')}`,
    });
}

/** `E_NO_SCREENSHOT` — a publishable article shows the feature working. */
function checkScreenshotPresence(
    article: GeneratedArticle,
    enabled: boolean,
    issues: ValidationIssue[],
): void {
    if (!enabled) { return; }

    const images = extractImageTargets(article.body);
    if (images.length === 0 && article.frontmatter.screenshots.length === 0) {
        issues.push({
            rule: VALIDATION_RULES.noScreenshot,
            severity: 'error',
            message: 'the article has no screenshot: a published article has to show the feature'
                + ' working, and the frames must come from the scenario gate',
        });
    }
}

/** `E_BROKEN_IMAGE` — every referenced image exists, or the Discussion shows a hole. */
function checkImagesExist(
    article: GeneratedArticle,
    options: { assetRoot: string; assetExists: (p: string) => boolean },
    issues: ValidationIssue[],
): void {
    // The body and the frontmatter name the same files, so the list is de-duped
    // before anything is checked: one file, one `fs` call, one message.
    const relativePaths = new Set<string>();
    for (const target of [...extractImageTargets(article.body), ...article.frontmatter.screenshots]) {
        const relative = toRepoRelativeImage(target);
        // An absolute URL points at another host; only this checkout can be checked.
        if (relative === undefined || relative === '') { continue; }
        relativePaths.add(relative);
    }

    const missing = [...relativePaths].filter((relative) => !options.assetExists(relative));
    if (missing.length === 0) { return; }

    issues.push({
        rule: VALIDATION_RULES.brokenImage,
        severity: 'error',
        message: `image(s) referenced but not found under ${options.assetRoot}: ${summarise(missing)}`,
    });
}

/** `E_LENGTH` — long enough to be useful, short enough to be read. */
function checkLength(body: string, issues: ValidationIssue[]): void {
    const words = countWords(body);
    if (words < MIN_ARTICLE_WORDS) {
        issues.push({
            rule: VALIDATION_RULES.length,
            severity: 'error',
            message: `the body is ${words} words; the contract needs at least ${MIN_ARTICLE_WORDS}`
                + ' (a shorter body is a stub, not a discussion post)',
        });
        return;
    }
    if (words > MAX_ARTICLE_WORDS) {
        issues.push({
            rule: VALIDATION_RULES.length,
            severity: 'error',
            message: `the body is ${words} words; the contract allows at most ${MAX_ARTICLE_WORDS}`,
        });
    }
}

/** `E_SOURCE_PASTE` — this is prose, not code. */
function checkCodeBlocks(body: string, issues: ValidationIssue[]): void {
    const long = scanCodeBlocks(body).filter((span) => span.lineCount > MAX_CODE_BLOCK_LINES);
    if (long.length === 0) { return; }

    issues.push({
        rule: VALIDATION_RULES.sourcePaste,
        severity: 'error',
        message: `a fenced code block has ${long[0].lineCount} lines (max ${MAX_CODE_BLOCK_LINES},`
            + ` starting at line ${long[0].lineStart}): link to the documentation instead of`
            + ' pasting source',
    });
}

/** `E_UNSUBSTITUTED` — publish time only: the token must be gone. */
function checkUnsubstituted(article: GeneratedArticle, issues: ValidationIssue[]): void {
    const haystack = `${JSON.stringify(article.frontmatter)}\n${article.body}`;
    if (!haystack.includes(RAW_BASE_TOKEN)) { return; }

    issues.push({
        rule: VALIDATION_RULES.unsubstituted,
        severity: 'error',
        message: `the ${RAW_BASE_TOKEN} token is still present: the publisher has to substitute the`
            + ' real repository URL before the Discussion is created',
    });
}

/** `W_MARKETING` — a claim without a fact behind it. */
function checkHype(body: string, issues: ValidationIssue[]): void {
    const lower = body.toLowerCase();
    const found = HYPE_WORDS.filter((word) => lower.includes(word.toLowerCase()));
    if (found.length === 0) { return; }

    issues.push({
        rule: VALIDATION_RULES.marketing,
        severity: 'warning',
        message: `hype wording: ${found.map((word) => `"${word}"`).join(', ')}; describe what`
            + ' happens instead of how impressive it is',
    });
}

/** `W_READABILITY` — one paragraph per idea, not per page. */
function checkReadability(body: string, issues: ValidationIssue[]): void {
    for (const paragraph of paragraphs(body)) {
        if (!isProseParagraph(paragraph.text)) { continue; }
        const words = countWords(paragraph.text);
        if (words <= MAX_PARAGRAPH_WORDS) { continue; }
        issues.push({
            rule: VALIDATION_RULES.readability,
            severity: 'warning',
            message: `the paragraph at line ${paragraph.line} is ${words} words (max`
                + ` ${MAX_PARAGRAPH_WORDS}): split it`,
        });
    }
}

// ── Public surface ───────────────────────────────────────────────────────────

/** True when at least one issue is an `error`, i.e. the draft may not be published. */
export function hasErrors(issues: readonly ValidationIssue[]): boolean {
    return issues.some((issue) => issue.severity === 'error');
}

/** Only the issues that block publication. */
export function errorsOf(issues: readonly ValidationIssue[]): ValidationIssue[] {
    return issues.filter((issue) => issue.severity === 'error');
}

/**
 * Checks one article against the whole contract.
 *
 * Returns every finding instead of the first, in a fixed rule order, so one run
 * shows a reviewer everything that is wrong. `assetRoot` defaults to `.` (the
 * current directory), which is the repository root for every CLI in
 * `scripts/discussions/`; tests inject `assetExists` instead.
 */
export function validate(
    article: GeneratedArticle,
    options: ValidationOptions,
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const assetRoot = options.assetRoot ?? '.';
    const assetExists = options.assetExists
        ?? ((relative: string): boolean => fs.existsSync(path.resolve(assetRoot, relative)));

    checkHeadingSet(article.body, options.sections ?? sectionHeadings(), issues);
    checkFeatureFirst(article.body, options.inventory, issues);
    checkPlaceholders(article.body, issues);
    checkScreenshotPresence(article, options.screenshots?.enabled ?? true, issues);
    checkImagesExist(article, { assetRoot, assetExists }, issues);
    checkLength(article.body, issues);
    checkCodeBlocks(article.body, issues);
    if (options.atPublish === true) {
        checkUnsubstituted(article, issues);
    }
    checkHype(article.body, issues);
    checkReadability(article.body, issues);

    return issues;
}

/** Table cells cannot contain a pipe or a newline. */
function cell(text: string): string {
    return text.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
}

/**
 * The Markdown block the PR body (Phase 5) embeds.
 *
 * Deterministic and readable in a diff: a fixed header, a count, then one row per
 * issue in the order `validate` reported them. The empty case says so explicitly
 * rather than rendering an empty table, because "no issues" is information a
 * reviewer wants to see.
 */
export function formatIssues(issues: readonly ValidationIssue[]): string {
    if (issues.length === 0) {
        return '### Article validation\n\nNo issues: the article satisfies the structural contract.';
    }

    const errors = issues.filter((issue) => issue.severity === 'error').length;
    const warnings = issues.length - errors;
    const summary = [
        errors === 0 ? undefined : `${errors} error${errors === 1 ? '' : 's'}`,
        warnings === 0 ? undefined : `${warnings} warning${warnings === 1 ? '' : 's'}`,
    ].filter((part): part is string => part !== undefined).join(', ');

    return [
        '### Article validation',
        '',
        `**${summary}**${errors > 0 ? ' — errors block this PR.' : '.'}`,
        '',
        '| Severity | Rule | Message |',
        '| --- | --- | --- |',
        ...issues.map((issue) => `| ${issue.severity} | \`${issue.rule}\` | ${cell(issue.message)} |`),
    ].join('\n');
}
