/**
 * test/unit/sponsorshipVisibility.test.ts
 *
 * Sponsorship is a *content* invariant, and every one of its four entry points
 * fails silently. A deleted `.github/FUNDING.yml` removes the repository's Sponsor
 * button without breaking a build. A reworded README heading leaves the
 * table-of-contents entry pointing at an anchor that no longer exists. A release
 * body published without its footer reaches GitHub exactly as bare as if the work
 * had never been done. Nothing else in the suite would notice any of that.
 *
 * So this suite reads the repository's **real** files — the same choice
 * `discussionBot.catalog.test.ts` makes — and asserts what a first-time visitor is
 * supposed to find:
 *
 *   1. `.github/FUNDING.yml` registers the sponsors profile and nothing else (a
 *      placeholder would silently disable GitHub's Sponsor button);
 *   2. the README badge sits in the header block, above the first section, so it is
 *      visible without scrolling, and it links to the sponsors profile;
 *   3. the *Support Chat Wizard* section exists, links there, and sits between
 *      *Contributing* and *License*;
 *   4. every table-of-contents entry — including the new one — resolves to a
 *      heading anchor computed the way GitHub computes it;
 *   5. `docs/releasing.md` defines the release-body footer exactly once;
 *   6. the CHANGELOG stays a product log: naming no sponsor at all, because the
 *      footer belongs in the GitHub Release body, not in the version's notes.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { repositoryRoot } from '../helpers/repoRoot';

/** The repository whose own files are under test. */
const ROOT = repositoryRoot();

/** The one URL every sponsorship surface has to reach. */
const SPONSORS_URL = 'https://github.com/sponsors/veverke';

/** Heading text shared by the README section and its table-of-contents entry. */
const SUPPORT_HEADING = '❤️ Support Chat Wizard';

/** Text a `FUNDING.yml` keeps when nobody filled it in. */
const PLACEHOLDERS = /your[-_ ]?(?:username|handle|name)|user[-_]?name|CHANGEME|TODO/i;

function readFile(...segments: readonly string[]): string {
    return fs.readFileSync(path.join(ROOT, ...segments), 'utf8');
}

function lines(markdown: string): string[] {
    return markdown.split(/\r?\n/);
}

/**
 * The file with every fenced code block blanked out, so a `# comment` inside a
 * sample is not read as a heading and a table-of-contents entry shown as an example
 * is not counted as a real one.
 */
function withoutFences(markdown: string): string {
    let fenced = false;
    return lines(markdown).map((line) => {
        if (/^\s*```/.test(line)) {
            fenced = !fenced;
            return '';
        }
        return fenced ? '' : line;
    }).join('\n');
}

interface Heading {
    readonly text: string;
    readonly level: number;
}

/** Every ATX heading of a markdown document, in document order. */
function headings(markdown: string): Heading[] {
    const found: Heading[] = [];
    for (const line of lines(withoutFences(markdown))) {
        const match = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
        if (match !== null) {
            found.push({ text: match[2] ?? '', level: (match[1] ?? '').length });
        }
    }
    return found;
}

/**
 * GitHub's anchor for a heading, computed the way `github-slugger` does it:
 * lowercase, everything that is not a letter, digit, space, `_` or `-` dropped
 * (which is what turns a leading emoji into nothing and leaves the space that
 * follows it as a leading dash), then spaces to dashes.
 */
function slug(heading: string): string {
    return heading.toLowerCase().replace(/[^a-z0-9 _-]/g, '').replace(/ /g, '-');
}

/** Every anchor the document defines; duplicates get `-1`, `-2`, … exactly like GitHub. */
function anchors(markdown: string): Set<string> {
    const seen = new Map<string, number>();
    const defined = new Set<string>();
    for (const heading of headings(markdown)) {
        const base = slug(heading.text);
        const count = seen.get(base) ?? 0;
        seen.set(base, count + 1);
        defined.add(count === 0 ? base : `${base}-${count}`);
    }
    return defined;
}

/** The table-of-contents targets (the anchor without its `#`) a document links to. */
function tocTargets(markdown: string): string[] {
    const targets: string[] = [];
    for (const line of lines(withoutFences(markdown))) {
        const match = /^\s*[-*]\s+\[[^\]]*\]\(#([^)]+)\)\s*$/.exec(line);
        if (match !== null && match[1] !== undefined) {
            targets.push(match[1]);
        }
    }
    return targets;
}

/** The body of the section introduced by the heading whose text is exactly `text`. */
function sectionBody(markdown: string, text: string): string {
    const content = lines(withoutFences(markdown));
    const start = content.findIndex(
        (line) => /^#{1,6}\s/.test(line) && line.replace(/^#{1,6}\s+/, '').trim() === text,
    );
    assert.notStrictEqual(start, -1, `the README has no "${text}" heading`);
    const end = content.findIndex((line, index) => index > start && /^#{1,6}\s/.test(line));
    return content.slice(start + 1, end === -1 ? undefined : end).join('\n');
}

/** Every fenced code block of a document, without its fences. */
function fencedBlocks(markdown: string): string[] {
    const blocks: string[] = [];
    let current: string[] | undefined;
    for (const line of lines(markdown)) {
        if (/^\s*```/.test(line)) {
            if (current === undefined) {
                current = [];
            } else {
                blocks.push(current.join('\n'));
                current = undefined;
            }
            continue;
        }
        if (current !== undefined) {
            current.push(line);
        }
    }
    return blocks;
}

/** Text with trailing blank lines dropped, for comparisons that must not fail on whitespace. */
function normalise(text: string): string {
    const result = lines(text).map((line) => line.trimEnd());
    while (result.length > 0 && (result[result.length - 1] ?? '').trim() === '') {
        result.pop();
    }
    return result.join('\n');
}

/** The one sponsorship footer `docs/releasing.md` defines. */
function documentedFooter(): string {
    const blocks = fencedBlocks(readFile('docs', 'releasing.md')).filter((block) => block.includes(SPONSORS_URL));
    assert.strictEqual(
        blocks.length,
        1,
        'docs/releasing.md must define the sponsorship footer exactly once, in its own fenced block',
    );
    return normalise(blocks[0] ?? '');
}

suite('sponsorship visibility', () => {
    test('.github/FUNDING.yml registers the GitHub Sponsors profile and nothing else', () => {
        const funding = readFile('.github', 'FUNDING.yml');
        assert.ok(!PLACEHOLDERS.test(funding), 'FUNDING.yml still carries a placeholder where the account name goes');

        const declared = lines(funding)
            .map((line) => line.trim())
            .filter((line) => line !== '' && !line.startsWith('#'));
        assert.strictEqual(
            declared.length,
            1,
            `FUNDING.yml must declare exactly one platform, found: ${declared.join(' | ')}`,
        );
        assert.match(
            declared[0] ?? '',
            /^github:\s*\[\s*veverke\s*\]$/,
            'FUNDING.yml must name the GitHub Sponsors account, e.g. `github: [veverke]`',
        );
    });

    test('the README shows a sponsor badge in the header block, above the first section', () => {
        const content = lines(withoutFences(readFile('README.md')));
        const headerEnd = content.findIndex((line) => /^##\s/.test(line));
        assert.ok(headerEnd > 0, 'the README has no `## ` section to end its header block');

        const header = content.slice(0, headerEnd).join('\n');
        const badge = /\[!\[[^\]]*\]\([^)]+\)\]\(https:\/\/github\.com\/sponsors\/veverke\)/.exec(header);
        assert.notStrictEqual(
            badge,
            null,
            `the badge row under the title must carry a sponsor badge linking to ${SPONSORS_URL} (it has to be visible without scrolling)`,
        );
    });

    test('the README has a Support Chat Wizard section between Contributing and License', () => {
        const readme = readFile('README.md');
        const body = sectionBody(readme, SUPPORT_HEADING);
        assert.ok(body.includes(SPONSORS_URL), `the "${SUPPORT_HEADING}" section must link to ${SPONSORS_URL}`);

        const sections = headings(readme).filter((heading) => heading.level === 2).map((heading) => heading.text);
        const support = sections.indexOf(SUPPORT_HEADING);
        assert.ok(support !== -1, `the README has no "${SUPPORT_HEADING}" section`);
        assert.ok(sections.indexOf('Contributing') < support, 'the support section belongs after *Contributing*');
        assert.ok(sections.indexOf('License') > support, 'the support section belongs before *License*');
    });

    test('every README table-of-contents entry resolves to a heading anchor', () => {
        const readme = readFile('README.md');
        const defined = anchors(readme);
        const targets = tocTargets(readme);
        assert.ok(targets.length >= 10, `expected the README table of contents, found only ${targets.length} entries`);

        for (const target of targets) {
            assert.ok(defined.has(target), `the table of contents links to #${target}, which no heading defines`);
        }
        assert.ok(
            targets.includes(slug(SUPPORT_HEADING)),
            `the table of contents must link to the "${SUPPORT_HEADING}" section (#${slug(SUPPORT_HEADING)})`,
        );
    });

    test('docs/releasing.md defines the sponsorship footer exactly once', () => {
        const footer = documentedFooter();
        assert.ok(footer.includes(SPONSORS_URL), `the release-notes footer must link to ${SPONSORS_URL}`);
        assert.ok(footer.includes('Support Chat Wizard'), 'the release-notes footer must name the product');
        assert.ok(footer.startsWith('---'), 'the release-notes footer must start with its own horizontal rule');
    });

    test('the CHANGELOG stays user-facing and names no sponsor', () => {
        const offending = lines(readFile('CHANGELOG.md')).filter((line) => /sponsor/i.test(line));
        assert.deepStrictEqual(
            offending,
            [],
            'CHANGELOG.md is a product log, not a place for the sponsorship ask — the footer belongs in the GitHub Release body (see docs/releasing.md); offending lines:\n'
                + offending.join('\n'),
        );
    });
});
