// test/unit/instructionsFormatter.golden.test.ts
//
// Phase 3 / P3-D: the deterministic renderer, proven rather than described.
//
// The suite is built around four properties, because "the wording is preserved" is
// a claim until something checks it on every fixture:
//
//   1. **Golden** — the committed `copilot.expected.md` / `claude.expected.md` are
//      byte-identical to what the renderer produces for `set.json`.
//   2. **Round trip** — render → parse → the wordings come back unchanged, in
//      output order, with their categories.
//   3. **No drop** — every input rule is either written (`rules[]`) or reported in
//      `omitted[]` with a reason; nothing disappears.
//   4. **Determinism and accounting** — two runs and reordered inputs produce the
//      same bytes, and `overhead` equals `bytes − bytes(wordings)`.

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

import {
    CATEGORY_HEADINGS,
    CATEGORY_ORDER,
    MAX_DIFF_LINES,
    parseRendered,
    previewDiff,
    renderInstructions,
    renderPreview,
    RENDER_CONTRACT_VERSION,
    utf8Bytes,
    type FormatRule,
} from '../../src/instructions/formatter';
import { renderForBudget, FORMATTER_CONTRACT_VERSION } from '../../src/instructions/formatterStub';

const GOLDEN_DIR = path.join(__dirname, '..', 'fixtures', 'instructions', 'render');

interface GoldenFixture {
    title: string;
    appliesTo: string[];
    rules: FormatRule[];
}

function loadFixture(): GoldenFixture {
    return JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'set.json'), 'utf8')) as GoldenFixture;
}

/**
 * A committed golden, with line endings normalised for comparison.
 *
 * Git may check the file out with CRLF on Windows; the renderer's own contract is
 * LF-only, so the comparison is between line endings the renderer controls.
 */
function loadGolden(name: string): string {
    return fs.readFileSync(path.join(GOLDEN_DIR, name), 'utf8').replace(/\r\n/g, '\n');
}

/** The wordings a render wrote, in output order. */
function writtenWordings(formatted: { rules: readonly string[] }, rules: readonly FormatRule[]): string[] {
    const byId = new Map(rules.map(rule => [rule.instructionId, rule.wording]));
    return formatted.rules.map(id => byId.get(id) ?? `(missing ${id})`);
}

suite('instructionsFormatter — golden renders', () => {
    test('the Copilot-style render matches its committed golden byte for byte', () => {
        const fixture = loadFixture();
        const formatted = renderInstructions({
            rules: fixture.rules,
            target: 'copilot',
            title: fixture.title,
            appliesTo: fixture.appliesTo,
        });
        assert.strictEqual(formatted.markdown, loadGolden('copilot.expected.md'));
        assert.strictEqual(formatted.bytes, utf8Bytes(loadGolden('copilot.expected.md')));
        assert.strictEqual(formatted.contractVersion, RENDER_CONTRACT_VERSION);
    });

    test('the Claude-style render differs only in its frontmatter field', () => {
        const fixture = loadFixture();
        const copilot = renderInstructions({
            rules: fixture.rules, target: 'copilot', title: fixture.title, appliesTo: fixture.appliesTo,
        });
        const claude = renderInstructions({
            rules: fixture.rules, target: 'claude', title: fixture.title, appliesTo: fixture.appliesTo,
        });
        assert.strictEqual(claude.markdown, loadGolden('claude.expected.md'));
        assert.ok(copilot.markdown.includes('applyTo: "**/*.ts"'));
        assert.ok(claude.markdown.includes('paths: "**/*.ts"'));
        // Same body, same order, same wording: only the frontmatter key differs.
        const strip = (text: string): string => text.slice(text.indexOf('\n\n'));
        assert.strictEqual(strip(copilot.markdown), strip(claude.markdown));
    });

    test('the sections follow the documented taxonomy, not the input order', () => {
        const fixture = loadFixture();
        const formatted = renderInstructions({ rules: fixture.rules, target: 'copilot' });
        const expected = CATEGORY_ORDER
            .filter(category => fixture.rules.some(rule => rule.category === category))
            .map(category => CATEGORY_HEADINGS[category]);
        assert.deepStrictEqual(formatted.sections.map(section => section.heading), expected);
    });

    test('headings never add an obligation word the rules did not contain', () => {
        const forbidden = ['must', 'always', 'never', 'prefer', 'instead', 'require', 'should'];
        for (const target of ['copilot', 'claude', 'agents-md', 'plain'] as const) {
            const formatted = renderInstructions({ rules: loadFixture().rules, target });
            const headings = formatted.sections.map(section => section.heading.toLowerCase());
            for (const heading of headings) {
                for (const word of forbidden) {
                    assert.ok(
                        !heading.includes(word),
                        `the "${heading}" heading adds the obligation word "${word}"`,
                    );
                }
            }
        }
    });

    test('a leading qualifier survives verbatim and is never hoisted into a heading', () => {
        const qualified = 'When working on the MCP server, keep tool descriptions short.';
        const formatted = renderInstructions({
            rules: [{ instructionId: 'q1', wording: qualified, category: 'process' }],
            target: 'copilot',
        });
        assert.ok(formatted.markdown.includes(`- ${qualified}`), 'the qualifier is copied, not reformatted');
        assert.ok(!formatted.markdown.includes('## When working'), 'the qualifier did not become a heading');
        assert.deepStrictEqual(parseRendered(formatted.markdown).rules.map(rule => rule.wording), [qualified]);
    });
});

suite('instructionsFormatter — round trip, no drop and determinism', () => {
    test('render → parse returns every wording unchanged, in output order, with its category', () => {
        const fixture = loadFixture();
        const formatted = renderInstructions({ rules: fixture.rules, target: 'copilot', title: fixture.title });
        const parsed = parseRendered(formatted.markdown);

        assert.deepStrictEqual(parsed.rules.map(rule => rule.wording), writtenWordings(formatted, fixture.rules));
        assert.strictEqual(parsed.title, fixture.title);
        for (const parsedRule of parsed.rules) {
            const source = fixture.rules.find(rule => rule.wording === parsedRule.wording);
            assert.ok(source, `parsed a wording that was not an input: ${parsedRule.wording}`);
            assert.strictEqual(parsedRule.category, source.category ?? 'other');
        }
    });

    test('a wrapped wording still round-trips exactly', () => {
        const wording = 'Prefer small modules.\nKeep each file focused on one job.';
        const formatted = renderInstructions({ rules: [{ instructionId: 'w1', wording, category: 'modularity' }] });
        assert.deepStrictEqual(parseRendered(formatted.markdown).rules.map(rule => rule.wording), [wording]);
    });

    test('every input rule is written or omitted with a reason — never silently dropped', () => {
        const rules: FormatRule[] = [
            { instructionId: 'ok1', wording: 'Always write tests.', category: 'testing' },
            { instructionId: 'empty', wording: '   ', category: 'testing' },
            { instructionId: 'crlf', wording: 'Windows\r\nline endings', category: 'other' },
            { instructionId: 'markers', wording: 'Uses a list\n- inside the wording', category: 'other' },
            { instructionId: 'ok1', wording: 'Always write tests.', category: 'testing' },
        ];
        const formatted = renderInstructions({ rules });
        const written = new Set(formatted.rules);
        const omitted = new Map(formatted.omitted.map(entry => [entry.instructionId, entry.reason]));

        for (const id of ['ok1', 'empty', 'crlf', 'markers']) {
            assert.ok(written.has(id) || omitted.has(id), `${id} was neither written nor explained`);
        }
        assert.strictEqual(written.size, 1);
        assert.ok(omitted.get('empty')?.includes('empty'));
        assert.ok(omitted.get('crlf')?.includes('carriage return'));
        assert.ok(omitted.get('markers')?.includes('list or heading line'));
        assert.ok(omitted.get('ok1')?.includes('more than once'));
    });

    test('two runs and a reordered input produce identical bytes', () => {
        const fixture = loadFixture();
        const first = renderInstructions({ rules: fixture.rules, target: 'copilot', title: fixture.title });
        const second = renderInstructions({ rules: fixture.rules, target: 'copilot', title: fixture.title });
        const reversed = renderInstructions({
            rules: [...fixture.rules].reverse(),
            target: 'copilot',
            title: fixture.title,
        });
        assert.strictEqual(first.markdown, second.markdown);
        assert.strictEqual(first.markdown, reversed.markdown);
        assert.strictEqual(first.bytes, reversed.bytes);
    });

    test('the caller order inside a category wins over the input order', () => {
        const rules: FormatRule[] = [
            { instructionId: 'b', wording: 'Prefer interfaces over classes.', category: 'architecture', order: 2 },
            { instructionId: 'a', wording: 'Keep layers acyclic.', category: 'architecture', order: 1 },
        ];
        assert.deepStrictEqual(
            renderInstructions({ rules, target: 'plain' }).rules,
            ['a', 'b'],
        );
        assert.deepStrictEqual(
            renderInstructions({ rules: [...rules].reverse(), target: 'plain' }).rules,
            ['a', 'b'],
        );
    });

    test('overhead is exactly bytes minus the wording bytes', () => {
        const fixture = loadFixture();
        for (const target of ['copilot', 'claude', 'agents-md', 'plain'] as const) {
            const formatted = renderInstructions({ rules: fixture.rules, target, title: fixture.title, appliesTo: ['**/*.ts'] });
            const wording = writtenWordings(formatted, fixture.rules)
                .reduce((total, entry) => total + utf8Bytes(entry), 0);
            assert.strictEqual(formatted.wordingBytes, wording);
            assert.strictEqual(formatted.bytes, utf8Bytes(formatted.markdown));
            assert.strictEqual(formatted.overhead, formatted.bytes - formatted.wordingBytes);
        }
    });

    test('frontmatter appears only where the target documents it, and counts as overhead', () => {
        const rules: FormatRule[] = [{ instructionId: 'a', wording: 'Always write tests.', category: 'testing' }];
        const copilot = renderInstructions({ rules, target: 'copilot', appliesTo: ['src/**'] });
        const agents = renderInstructions({ rules, target: 'agents-md', appliesTo: ['src/**'] });
        const plain = renderInstructions({ rules, target: 'plain' });

        assert.ok(copilot.markdown.startsWith('---\napplyTo: "src/**"\n---\n'));
        assert.ok(!agents.markdown.includes('---'), 'AGENTS.md documents no applicability field');
        assert.ok(!plain.markdown.includes('#'), 'the plain target emits no headings');
        assert.ok(copilot.overhead > agents.overhead, 'the frontmatter is inside the overhead figure');
    });

    test('an empty set renders nothing at all', () => {
        const formatted = renderInstructions({ rules: [] });
        assert.strictEqual(formatted.markdown, '');
        assert.strictEqual(formatted.bytes, 0);
        assert.strictEqual(formatted.overhead, 0);
        assert.deepStrictEqual(formatted.rules, []);
        assert.deepStrictEqual(formatted.omitted, []);
    });
});


suite('instructionsFormatter — the budget contract and the diff preview', () => {
    test('the Phase 1 budget renderer still groups by scope, in its published order', () => {
        const rendered = renderForBudget([
            { wording: 'User rule.', scope: 'global' },
            { wording: 'Workspace rule.', scope: 'workspace' },
            { wording: 'Nested rule.', scope: 'project' },
            { wording: 'File rule.', scope: 'file' },
        ]);
        assert.ok(rendered.text.indexOf('## Workspace instructions') < rendered.text.indexOf('## Nested project instructions'));
        assert.ok(rendered.text.indexOf('## Nested project instructions') < rendered.text.indexOf('## User instructions'));
        assert.ok(rendered.text.includes('## Other instructions'), 'an unknown scope is still rendered');
        assert.ok(rendered.text.includes('- User rule.'));
        assert.strictEqual(rendered.bytes, utf8Bytes(rendered.text));
        assert.strictEqual(rendered.bytes, rendered.wordingBytes + rendered.overheadBytes);
        assert.strictEqual(rendered.rules, 4);
        assert.strictEqual(FORMATTER_CONTRACT_VERSION, 1, 'the Phase 1 contract version is unchanged');
    });

    test('the budget renderer keeps the caller order and does not rewrite a wording', () => {
        const rendered = renderForBudget([
            { wording: 'Second.', scope: 'workspace' },
            { wording: 'First.', scope: 'workspace' },
        ]);
        assert.ok(rendered.text.indexOf('- Second.') < rendered.text.indexOf('- First.'));
        assert.strictEqual(rendered.wordingBytes, utf8Bytes('Second.') + utf8Bytes('First.'));
    });

    test('a diff against the current file reports what would change', () => {
        const current = ['# Instructions', '', '- Old rule.', ''].join('\n');
        const next = ['# Instructions', '', '- Old rule.', '- New rule.', ''].join('\n');
        const diff = previewDiff(current, next);
        assert.strictEqual(diff.unchanged, false);
        assert.strictEqual(diff.added, 1);
        assert.strictEqual(diff.removed, 0);
        assert.ok(diff.lines.some(line => line.kind === 'added' && line.text === '- New rule.'));
        assert.ok(diff.lines.some(line => line.kind === 'context' && line.text === '- Old rule.'));

        const removed = previewDiff(next, current);
        assert.strictEqual(removed.removed, 1);
        assert.strictEqual(removed.added, 0);
    });

    test('identical documents produce an unchanged diff, and a huge file is labelled coarse', () => {
        const same = previewDiff('a\nb\n', 'a\nb\n');
        assert.strictEqual(same.unchanged, true);
        assert.strictEqual(same.added, 0);
        assert.strictEqual(same.removed, 0);

        const huge = Array.from({ length: MAX_DIFF_LINES + 1 }, (_, index) => `line ${index}`).join('\n');
        const coarse = previewDiff(huge, 'one line');
        assert.strictEqual(coarse.coarse, true);
        assert.strictEqual(coarse.removed, MAX_DIFF_LINES + 1);
        assert.strictEqual(coarse.added, 1);
    });

    test('renderPreview diffs the set against the file that exists today', () => {
        const fixture = loadFixture();
        const existing = loadGolden('copilot.expected.md');
        const preview = renderPreview({
            rules: fixture.rules, target: 'copilot', title: fixture.title, appliesTo: fixture.appliesTo,
        }, existing);
        assert.strictEqual(preview.diff.unchanged, true, 'nothing changes when the file already matches');
        assert.strictEqual(preview.formatted.markdown, existing);

        const changed = renderPreview({
            rules: fixture.rules.slice(0, 2), target: 'copilot', title: fixture.title, appliesTo: fixture.appliesTo,
        }, existing);
        assert.strictEqual(changed.diff.unchanged, false);
        assert.ok(changed.diff.removed > 0, 'dropping rules shows up as removed lines');
    });
});

