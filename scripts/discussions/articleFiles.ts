/**
 * scripts/discussions/articleFiles.ts
 *
 * Where a generated article and its assets live on disk — one definition, used by
 * both `generate.ts` (Phase 4) and `pr.ts` (Phase 5).
 *
 * The layout is a contract between three things: the article's own frontmatter
 * (which records repository-relative image paths), the publish workflow (which
 * watches `content/discussions/*.md` and nothing else) and the reviewer (who
 * expects an article's frames to sit in the folder named after it). A second copy
 * of the convention is how those three drift apart — `discover.ts` lost its
 * private copy of the scenario path to `scenarioGate.ts` for the same reason.
 *
 * Filesystem and path logic belongs here rather than in `src/discussionBot/**`,
 * where nothing may know a repository path.
 */

import * as fs from 'fs';
import * as path from 'path';
import { ARTICLE_CONTENT_DIR, renderArticle } from '../../src/discussionBot/articleGenerator';
import { toPosixPath } from '../../src/discussionBot/docAnalyzer';
import type { GeneratedArticle } from '../../src/discussionBot/types';

/** `content/discussions` split into path segments, for `path.join`. */
const CONTENT_SEGMENTS = ARTICLE_CONTENT_DIR.split('/');

/** Absolute directory an article's PNGs are written into: `<root>/content/discussions/<stem>/`. */
export function articleDirFor(rootDir: string, stem: string): string {
    return path.join(rootDir, ...CONTENT_SEGMENTS, stem);
}

/** Absolute path of the article file: `<root>/content/discussions/<stem>.md`. */
export function articleFileFor(rootDir: string, stem: string): string {
    return path.join(rootDir, ...CONTENT_SEGMENTS, `${stem}.md`);
}

/** Repository-relative POSIX path of an article: `content/discussions/<stem>.md`. */
export function articleFileRelative(stem: string): string {
    return `${ARTICLE_CONTENT_DIR}/${stem}.md`;
}

/**
 * Writes the article file, creating `content/discussions/` on the first run, and
 * returns its repository-relative POSIX path.
 *
 * The `.md` sits next to — not inside — its asset folder, so
 * `content/discussions/*.md` stays the only glob the publish workflow watches and
 * the two share a stem that makes the pairing obvious.
 */
export function writeArticle(rootDir: string, stem: string, article: GeneratedArticle): string {
    const file = articleFileFor(rootDir, stem);
    // `renderArticle` is the single place the frontmatter key order is fixed.
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, renderArticle(article), 'utf8');
    return toPosixPath(path.relative(rootDir, file));
}
