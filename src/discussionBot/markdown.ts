// src/discussionBot/markdown.ts
//
// Frontmatter codec + title helpers for generated discussions.
//
// Pure functions only: no filesystem, no platform checks, no repository paths —
// see the folder rule in `types.ts`.
//
// Both `serializeFrontmatter` and `parseFrontmatter` are *shape-agnostic*: they
// round-trip whatever mapping they are handed. The concrete article shape lives
// in `types.ts` (`ArticleFrontmatter`), which keeps the codec usable for future
// repositories that add their own keys.

import { dump as dumpYaml, load as parseYaml } from 'js-yaml';
import type { Frontmatter } from './types';

/** Raised when a Markdown document cannot be read as an article. */
export class MarkdownError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'MarkdownError';
    }
}

/** Fence marker shared by every generated article. */
const FENCE = '---';

/**
 * Canonical frontmatter key order.
 *
 * The order is fixed so that two runs with identical inputs produce a
 * byte-identical file — a reviewable diff, and a deterministic PR body. Keys
 * that are not listed here are appended alphabetically rather than in insertion
 * order, so the output never depends on how the caller built the object.
 */
export const FRONTMATTER_KEY_ORDER: readonly string[] = [
    'title',
    'topicId',
    'feature',
    'useCase',
    'category',
    'scenario',
    'generatedAt',
    'generator',
    'scores',
    'breakdown',
    'screenshots',
    'llm',
];

/** Longest slug we generate; long enough to stay readable, short enough for URLs. */
const MAX_SLUG_LENGTH = 60;

/** Used when a title has no ASCII alphanumerics left after folding. */
const SLUG_FALLBACK = 'untitled';

/**
 * Question phrases that carry no meaning for dedup.
 *
 * Sorted longest-first so "how do you" wins over "how", and matched only at the
 * very start of the normalised title.
 */
const QUESTION_PREFIXES: readonly string[] = [
    'how do you',
    'how do i',
    'how does one',
    'how can you',
    'how can i',
    'how should you',
    'how to',
    'how',
    'what is',
    'what are',
    'what does',
    'what',
    'why do',
    'why does',
    'why is',
    'why',
    'when should you',
    'when should',
    'when do you',
    'when do',
    'when',
    'where can you',
    'where can i',
    'where can',
    'where do you',
    'where do i',
    'where do',
    'where',
    'which',
    'who',
    'whom',
    'whose',
    'is there',
    'is',
    'are',
    'do',
    'does',
    'did',
    'can',
    'could',
    'should',
    'would',
    'will',
];

/** Built once: alternation of the phrases above, longest first. */
const QUESTION_PREFIX_PATTERN = new RegExp(
    `^(?:${[...QUESTION_PREFIXES]
        .sort((a, b) => b.length - a.length)
        .map((phrase) => phrase.replace(/ /g, '\\s+'))
        .join('|')})(?![a-z0-9])`,
);

/**
 * Folds accents and compatibility forms to plain ASCII (`Café` → `Cafe`), so a
 * title typed with typographic quotes or diacritics dedups against the same
 * title typed without them.
 */
function asciiFold(text: string): string {
    return text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Orders frontmatter keys: the canonical order first, then anything unknown
 * alphabetically.
 */
export function orderFrontmatterKeys(frontmatter: Frontmatter): string[] {
    const present = Object.keys(frontmatter);
    const known = FRONTMATTER_KEY_ORDER.filter((key) =>
        Object.prototype.hasOwnProperty.call(frontmatter, key),
    );
    const unknown = present
        .filter((key) => !FRONTMATTER_KEY_ORDER.includes(key))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return [...known, ...unknown];
}

/**
 * Serialises a frontmatter mapping into a fenced YAML block, ready to prepend
 * to an article body.
 *
 * The result always ends with a newline, so `<frontmatter><body>` concatenates
 * directly.
 */
export function serializeFrontmatter(frontmatter: Frontmatter): string {
    const ordered: Frontmatter = {};
    for (const key of orderFrontmatterKeys(frontmatter)) {
        ordered[key] = frontmatter[key];
    }

    const yaml = dumpYaml(ordered, {
        lineWidth: 100,
        noRefs: true,
        sortKeys: false,
        quotingType: '"',
        forceQuotes: false,
    });

    return `${FENCE}\n${yaml}${FENCE}\n`;
}

/**
 * Splits a Markdown document into frontmatter and body.
 *
 * Only the *first* `---` line after the opening fence closes the block, so a
 * body that itself contains a `---` rule survives untouched. A document with no
 * (or an unterminated) frontmatter block is returned whole as the body — losing
 * content is never acceptable, and a missing block is a legitimate input.
 *
 * Line endings are normalised to `\n` and a UTF-8 BOM is stripped.
 */
export function parseFrontmatter(markdown: string): { frontmatter: Frontmatter; body: string } {
    const normalised = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const lines = normalised.split('\n');

    if (lines[0].trim() !== FENCE) {
        return { frontmatter: {}, body: normalised };
    }

    const closing = lines.findIndex((line, index) => index > 0 && line.trim() === FENCE);
    if (closing === -1) {
        return { frontmatter: {}, body: normalised };
    }

    const yamlText = lines.slice(1, closing).join('\n');
    const body = lines.slice(closing + 1).join('\n');
    if (yamlText.trim() === '') {
        return { frontmatter: {}, body };
    }

    let parsed: unknown;
    try {
        parsed = parseYaml(yamlText);
    } catch (error) {
        throw new MarkdownError(`frontmatter is not valid YAML: ${(error as Error).message}`);
    }

    if (parsed === null || parsed === undefined) {
        return { frontmatter: {}, body };
    }
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        const found = Array.isArray(parsed) ? 'a list' : `a ${typeof parsed}`;
        throw new MarkdownError(`frontmatter must be a YAML mapping, but found ${found}`);
    }

    return { frontmatter: parsed as Frontmatter, body };
}

/**
 * Normalises a title for duplicate detection against titles that are already
 * published on GitHub.
 *
 * Lowercased, accent-folded, punctuation removed, whitespace collapsed, and the
 * leading interrogative dropped — so "How do you recover a design decision?"
 * and "Recover a design decision" agree.
 */
export function normalizeTitle(title: string): string {
    const collapsed = asciiFold(title)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();

    const stripped = collapsed.replace(QUESTION_PREFIX_PATTERN, '').trim();
    // A title that *is* the question phrase ("Why?") keeps its words rather
    // than normalising to the empty string.
    return stripped || collapsed;
}

/**
 * Turns a title into an ASCII kebab-case slug of at most 60 characters.
 *
 * Used for article asset folders and branch names, so it never returns an empty
 * string: a title with no ASCII alphanumerics becomes `untitled`.
 */
export function slugify(title: string): string {
    const slug = asciiFold(title)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');

    if (!slug) {
        return SLUG_FALLBACK;
    }
    if (slug.length <= MAX_SLUG_LENGTH) {
        return slug;
    }

    // Truncate on a word boundary when there is one, so slugs never end mid-word
    // (or with a dangling dash).
    const truncated = slug.slice(0, MAX_SLUG_LENGTH);
    const boundary = truncated.lastIndexOf('-');
    const cut = boundary > 0 ? truncated.slice(0, boundary) : truncated;
    return cut.replace(/-+$/, '');
}
