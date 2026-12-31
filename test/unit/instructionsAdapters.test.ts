// test/unit/instructionsAdapters.test.ts
//
// Phase 1 / P1-A and P1-B: the adapter contract, format by format.
//
// Every adapter is exercised the same five ways, because those are the five ways
// an instruction adapter can lie to a user:
//
//   found        — the documented location is claimed,
//   wrong place  — a plausible-but-undocumented location is rejected *with a reason*,
//   frontmatter  — `applyTo` / `paths` absent, single glob, and list,
//   encoding     — CRLF and a BOM do not shift a line range,
//   unknown      — what the documentation does not settle is reported `unknown`.
//
// The adapters never touch a real disk: `nodeInstructionFs` is injected, and every
// mutation test runs in a temp directory.

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { claudeAdapter } from '../../src/instructions/adapters/claude';
import { codexAdapter, resolveCodexHome } from '../../src/instructions/adapters/codex';
import { copilotAdapter } from '../../src/instructions/adapters/copilot';
import { BUILT_IN_ADAPTERS } from '../../src/instructions/adapters/index';
import { nodeInstructionFs } from '../../src/instructions/adapters/fs';
import type { AdapterRoot, InstructionAdapter, RejectedLocation } from '../../src/instructions/adapters/types';
import { extractRulesFromFile } from '../../src/instructions/ruleSpans';
import { instructionsPathKey } from '../../src/instructions/paths';

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'instructions');
const SEAM = nodeInstructionFs;

/** The fixture workspace / home pair of one harness. */
function fixtureRoots(harness: string): { workspaceRoot: string; userHome: string } {
    const base = path.join(FIXTURES, harness);
    return {
        workspaceRoot: path.join(base, 'workspace'),
        userHome: path.join(base, 'user'),
    };
}

/** A throw-away directory tree. */
function makeTempDir(prefix = 'cw-instructions-'): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Writes `content` at `root/relative`, creating folders. */
function writeTempFile(root: string, relative: string, content: string): string {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    return target;
}

/** Rejections for a path key, so assertions read as facts rather than indexes. */
function rejectionFor(rejections: readonly RejectedLocation[], file: string): RejectedLocation | undefined {
    const key = instructionsPathKey(file);
    return rejections.find(rejection => instructionsPathKey(rejection.file) === key);
}

/** True when `files` contains the path (case-insensitively on Windows, via the key). */
function hasFile(files: readonly { file: string }[], file: string): boolean {
    const key = instructionsPathKey(file);
    return files.some(candidate => instructionsPathKey(candidate.file) === key);
}

async function detect(
    adapter: InstructionAdapter,
    root: AdapterRoot,
    scope: 'workspace' | 'user',
): Promise<Awaited<ReturnType<InstructionAdapter['detect']>>> {
    return adapter.detect(root, scope, SEAM);
}

suite('instructionsAdapters — the frozen contract', () => {
    test('every built-in adapter declares an id, a client, a harness, a label and its gaps', () => {
        assert.ok(BUILT_IN_ADAPTERS.length >= 3, 'the Copilot, Claude and Codex adapters must be registered');
        const harnesses = BUILT_IN_ADAPTERS.map(adapter => adapter.harness);
        assert.deepStrictEqual([...new Set(harnesses)].sort(), ['claude', 'codex', 'copilot']);
        for (const adapter of BUILT_IN_ADAPTERS) {
            assert.ok(adapter.id.length > 0, `${adapter.harness}: empty adapter id`);
            assert.strictEqual(adapter.client, 'vscode', `${adapter.harness}: the client is the editor`);
            assert.ok(adapter.label.length > 0, `${adapter.harness}: missing label`);
            assert.ok(adapter.formats.length > 0, `${adapter.harness}: no formats`);
            assert.ok(
                adapter.notInspected.length > 0,
                `${adapter.harness}: an adapter must state what it does not inspect`,
            );
        }
    });

    test('every format carries a sourcesChecked citation with a date and an https URL', () => {
        for (const adapter of BUILT_IN_ADAPTERS) {
            for (const format of adapter.formats) {
                assert.ok(
                    format.sourcesChecked.length > 0,
                    `${format.id}: no sourcesChecked — a claim without a citation is a rumour`,
                );
                for (const citation of format.sourcesChecked) {
                    assert.match(citation.date, /^\d{4}-\d{2}-\d{2}$/, `${format.id}: bad citation date`);
                    assert.ok(
                        citation.url.startsWith('https://'),
                        `${format.id}: the citation must be a citable URL, got "${citation.url}"`,
                    );
                }
            }
        }
    });

    test('every format states its loading semantics in the documentation\'s own terms', () => {
        const ids = new Set<string>();
        for (const adapter of BUILT_IN_ADAPTERS) {
            for (const format of adapter.formats) {
                assert.ok(!ids.has(format.id), `duplicate format id ${format.id}`);
                ids.add(format.id);
                assert.strictEqual(format.loading.formatId, format.id);
                assert.ok(format.loading.documented.length > 40, `${format.id}: documented semantics are too thin`);
                assert.ok(format.loading.location.length > 0, `${format.id}: no location`);
                // `loaded` is never claimed from a file's presence alone (Phase 1 §5.3).
                assert.notStrictEqual(format.loading.verification, 'loaded', `${format.id} claims too much`);
            }
        }
    });

    test('a format that reports `unknown` also records what the documentation does not settle', () => {
        for (const adapter of BUILT_IN_ADAPTERS) {
            for (const format of adapter.formats) {
                if (format.loading.verification !== 'unknown') { continue; }
                assert.ok(
                    (format.loading.unverified ?? '').length > 0,
                    `${format.id}: an unknown state must name the open question`,
                );
            }
        }
    });

    test('detect() claims absolute paths only, so a caller can open them', async () => {
        const root = fixtureRoots('copilot');
        for (const adapter of BUILT_IN_ADAPTERS) {
            for (const scope of ['workspace', 'user'] as const) {
                const detected = await detect(adapter, root, scope);
                for (const file of detected.files) {
                    assert.ok(path.isAbsolute(file.file), `${adapter.harness}: relative path ${file.file}`);
                }
            }
        }
    });
});

suite('instructionsAdapters — Copilot', () => {
    test('finds the documented project file, the instruction folder (recursively) and AGENTS.md', async () => {
        const root = fixtureRoots('copilot');
        const detected = await detect(copilotAdapter, root, 'workspace');

        const project = path.join(root.workspaceRoot, '.github', 'copilot-instructions.md');
        assert.ok(hasFile(detected.files, project), 'the project instructions file was not claimed');
        for (const relative of [
            path.join('.github', 'instructions', 'testing.instructions.md'),
            path.join('.github', 'instructions', 'multi.instructions.md'),
            path.join('.github', 'instructions', 'nested', 'style.instructions.md'),
        ]) {
            assert.ok(
                hasFile(detected.files, path.join(root.workspaceRoot, relative)),
                `the documented recursive scan missed ${relative}`,
            );
        }

        const projectFile = detected.files.find(
            file => instructionsPathKey(file.file) === instructionsPathKey(project),
        );
        assert.strictEqual(projectFile!.scope, 'workspace');
        assert.strictEqual(projectFile!.verification, 'enabled-unverified');
    });

    test('AGENTS.md next to copilot-instructions.md is reported unknown, with the open question', async () => {
        const root = fixtureRoots('copilot');
        const detected = await detect(copilotAdapter, root, 'workspace');
        const agents = detected.files.find(file =>
            instructionsPathKey(file.file) === instructionsPathKey(path.join(root.workspaceRoot, 'AGENTS.md')));

        assert.ok(agents, 'AGENTS.md was not discovered at all');
        assert.strictEqual(agents!.formatId, 'copilot-agents-md');
        assert.strictEqual(agents!.verification, 'unknown');
        assert.ok(
            agents!.note!.includes('alternative'),
            'the note must say why the state is unknown, not just that it is',
        );

        // Without the project file, AGENTS.md is the documented project file.
        const temp = makeTempDir();
        try {
            writeTempFile(temp, 'AGENTS.md', '# Team\n\nPrefer small modules.\n');
            const alone = await detect(copilotAdapter, { workspaceRoot: temp }, 'workspace');
            const agentsAlone = alone.files.find(file => file.formatId === 'copilot-agents-md');
            assert.ok(agentsAlone, 'AGENTS.md alone must be claimed');
            assert.strictEqual(agentsAlone!.verification, 'enabled-unverified');
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('a plausible-but-wrong location is rejected with a reason', async () => {
        const temp = makeTempDir();
        try {
            const wrong = writeTempFile(temp, '.github/copilot/instructions.md', '# Wrong place\n\nBe nice.\n');
            writeTempFile(temp, 'copilot-instructions.md', '# Root, not .github\n\nBe nice.\n');
            const detected = await detect(copilotAdapter, { workspaceRoot: temp }, 'workspace');

            assert.ok(!hasFile(detected.files, wrong), 'the wrong location must not be claimed');
            const rejection = rejectionFor(detected.rejected, wrong);
            assert.ok(rejection, 'a rejected location must be reported, never silently ignored');
            assert.ok(
                rejection!.reason.includes('.github/copilot-instructions.md'),
                'the reason must name the documented location',
            );
            assert.ok(
                rejectionFor(detected.rejected, path.join(temp, 'copilot-instructions.md')),
                'a root-level copilot-instructions.md must be rejected with a reason',
            );
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('a non-".instructions.md" name inside .github/instructions is rejected, not read', async () => {
        const temp = makeTempDir();
        try {
            const wrongName = writeTempFile(temp, '.github/instructions/notes.md', '# Notes\n\nBe nice.\n');
            const detected = await detect(copilotAdapter, { workspaceRoot: temp }, 'workspace');

            assert.ok(!hasFile(detected.files, wrongName));
            const rejection = rejectionFor(detected.rejected, wrongName);
            assert.ok(rejection!.reason.includes('.instructions.md'));
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('user scope reads ~/.copilot/copilot-instructions.md and ~/.copilot/instructions/**', async () => {
        const root = fixtureRoots('copilot');
        const detected = await detect(copilotAdapter, root, 'user');

        const general = path.join(root.userHome!, '.copilot', 'copilot-instructions.md');
        const modular = path.join(root.userHome!, '.copilot', 'instructions', 'preferences.instructions.md');
        assert.ok(hasFile(detected.files, general), 'the user-scope instructions file was not claimed');
        assert.ok(hasFile(detected.files, modular), 'the user-scope instructions folder was not scanned');
        const modularFile = detected.files.find(
            file => instructionsPathKey(file.file) === instructionsPathKey(modular),
        );
        assert.strictEqual(modularFile!.scope, 'global');
    });
});

suite('instructionsAdapters — Claude', () => {
    test('finds the project memory file, .claude/rules recursively, and AGENTS.md as unknown', async () => {
        const root = fixtureRoots('claude');
        const detected = await detect(claudeAdapter, root, 'workspace');

        const memory = path.join(root.workspaceRoot, 'CLAUDE.md');
        const directRule = path.join(root.workspaceRoot, '.claude', 'rules', 'testing.md');
        const nestedRule = path.join(root.workspaceRoot, '.claude', 'rules', 'nested', 'api.md');
        for (const file of [memory, directRule, nestedRule]) {
            assert.ok(hasFile(detected.files, file), `${file} was not claimed`);
        }

        const direct = detected.files.find(file => instructionsPathKey(file.file) === instructionsPathKey(directRule));
        const nested = detected.files.find(file => instructionsPathKey(file.file) === instructionsPathKey(nestedRule));
        assert.strictEqual(direct!.verification, 'enabled-unverified', 'a top-level rule loads at launch');
        assert.strictEqual(nested!.verification, 'unknown', 'a nested rule loads on demand');
        assert.ok(nested!.note!.includes('on demand'));

        const agents = detected.files.find(file => file.formatId === 'claude-agents-md');
        assert.ok(agents, 'AGENTS.md must be discovered');
        assert.strictEqual(agents!.verification, 'unknown', 'AGENTS.md is only read in place of CLAUDE.md');
        assert.ok(agents!.note!.includes('CLAUDE.md'), 'the note must name the shadowing file');
    });

    test('user scope reads ~/.claude/CLAUDE.md and ~/.claude/rules', async () => {
        const root = fixtureRoots('claude');
        const detected = await detect(claudeAdapter, root, 'user');
        const memory = path.join(root.userHome!, '.claude', 'CLAUDE.md');
        const rule = path.join(root.userHome!, '.claude', 'rules', 'global.md');

        assert.ok(hasFile(detected.files, memory));
        assert.ok(hasFile(detected.files, rule));
        for (const file of detected.files) { assert.strictEqual(file.scope, 'global'); }
    });

    test('undocumented paths are rejected with a reason', async () => {
        const temp = makeTempDir();
        try {
            const wrong = writeTempFile(temp, '.claude/instructions.md', '# Wrong\n\nBe nice.\n');
            const wrongExtension = writeTempFile(temp, '.claude/rules/notes.txt', 'be nice\n');
            const detected = await detect(claudeAdapter, { workspaceRoot: temp }, 'workspace');

            assert.ok(!hasFile(detected.files, wrong));
            assert.ok(!hasFile(detected.files, wrongExtension));
            assert.ok(rejectionFor(detected.rejected, wrong), '.claude/instructions.md must be rejected with a reason');
            assert.ok(rejectionFor(detected.rejected, wrongExtension), 'a .txt file in .claude/rules must be rejected');
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });
});

suite('instructionsAdapters — Codex', () => {
    test('user scope defaults to ~/.codex/AGENTS.md, and CODEX_HOME is injectable', async () => {
        const root = fixtureRoots('codex');
        assert.strictEqual(
            resolveCodexHome({ userHome: root.userHome }),
            path.join(root.userHome!, '.codex'),
            'the documented default is ~/.codex',
        );

        const detected = await detect(codexAdapter, root, 'user');
        const agents = path.join(root.userHome!, '.codex', 'AGENTS.md');
        assert.ok(hasFile(detected.files, agents), 'the Codex home AGENTS.md was not claimed');
        assert.strictEqual(
            detected.files.find(file => instructionsPathKey(file.file) === instructionsPathKey(agents))!.scope,
            'global',
        );

        const temp = makeTempDir();
        try {
            writeTempFile(temp, 'AGENTS.override.md', '# Profile\n\nUse the work profile.\n');
            const custom = await detect(codexAdapter, { userHome: root.userHome, env: { CODEX_HOME: temp } }, 'user');
            assert.ok(
                hasFile(custom.files, path.join(temp, 'AGENTS.override.md')),
                'CODEX_HOME must be resolved from the injected environment',
            );
            assert.strictEqual(custom.files.length, 1, 'only the custom home should be read');
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('AGENTS.override.md wins over AGENTS.md in the same directory, and the loser says why', async () => {
        const temp = makeTempDir();
        try {
            const override = writeTempFile(temp, 'AGENTS.override.md', '# Override\n\nUse `make`.\n');
            const plain = writeTempFile(temp, 'AGENTS.md', '# Plain\n\nUse `npm`.\n');
            const detected = await detect(codexAdapter, { workspaceRoot: temp }, 'workspace');

            assert.ok(hasFile(detected.files, override), 'the override must win its directory');
            assert.ok(!hasFile(detected.files, plain), 'Codex includes at most one file per directory');
            const rejection = rejectionFor(detected.rejected, plain);
            assert.ok(rejection, 'the shadowed file must be reported');
            assert.ok(rejection!.reason.includes('at most one file per directory'));
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('an empty override is skipped, because Codex skips empty files', async () => {
        const temp = makeTempDir();
        try {
            const override = writeTempFile(temp, 'AGENTS.override.md', '   \n\n');
            const plain = writeTempFile(temp, 'AGENTS.md', '# Plain\n\nUse `npm`.\n');
            const detected = await detect(codexAdapter, { workspaceRoot: temp }, 'workspace');

            assert.ok(hasFile(detected.files, plain), 'the non-empty file must be used');
            assert.ok(!hasFile(detected.files, override), 'an empty file is not an instruction file');
            assert.ok(rejectionFor(detected.rejected, override)!.reason.includes('empty'));
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('the project chain is deterministic and nearest-first', async () => {
        const temp = makeTempDir();
        try {
            fs.mkdirSync(path.join(temp, '.git'), { recursive: true });
            const workspace = path.join(temp, 'packages', 'api');
            const rootAgents = writeTempFile(temp, 'AGENTS.md', '# Root\n\nRun the whole suite.\n');
            const nestedAgents = writeTempFile(workspace, 'AGENTS.md', '# API\n\nUse `make test-api`.\n');

            const detected = await detect(codexAdapter, { workspaceRoot: workspace }, 'workspace');
            const claimed = detected.files.filter(file => file.formatId.startsWith('codex-project'));
            assert.strictEqual(claimed.length, 2, 'both files on the path must be claimed');

            const nearest = claimed.find(
                file => instructionsPathKey(file.file) === instructionsPathKey(nestedAgents),
            );
            const furthest = claimed.find(
                file => instructionsPathKey(file.file) === instructionsPathKey(rootAgents),
            );
            assert.strictEqual(nearest!.order, 0, 'order 0 is the file closest to the working directory');
            // The chain is repo root -> packages -> packages/api, so the root file
            // sits two directories away from the working directory.
            assert.strictEqual(furthest!.order, 2, 'order must count the directories between the files');
            assert.strictEqual(nearest!.scope, 'workspace');
            assert.strictEqual(furthest!.scope, 'project');
            assert.ok(furthest!.note!.includes('outside the workspace'));
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('without a repository the working directory is the whole chain, and the note says so', async () => {
        const temp = makeTempDir();
        try {
            const agents = writeTempFile(temp, 'AGENTS.md', '# Only\n\nBe brief.\n');
            const detected = await detect(codexAdapter, { workspaceRoot: temp }, 'workspace');
            const claimed = detected.files.find(
                file => instructionsPathKey(file.file) === instructionsPathKey(agents),
            );
            assert.ok(claimed, 'the working-directory file is always on the chain');
            assert.ok(claimed!.note!.includes('no .git'));
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('a nested AGENTS.md below the working directory is reported unknown', async () => {
        const root = fixtureRoots('codex');
        const detected = await detect(codexAdapter, root, 'workspace');
        const nested = detected.files.find(file =>
            instructionsPathKey(file.file) === instructionsPathKey(
                path.join(root.workspaceRoot, 'packages', 'api', 'AGENTS.md'),
            ));

        assert.ok(nested, 'the nested file must be discovered, not hidden');
        assert.strictEqual(nested!.verification, 'unknown');
        assert.ok(nested!.note!.includes('working directory'));
    });
});

suite('instructionsAdapters — frontmatter variants', () => {
    const body = '# Rules\n\n- Be brief.\n';

    test('an absent applyTo leaves the rule unconditional', () => {
        const extract = extractRulesFromFile({
            file: 'x.instructions.md',
            text: body,
            conditionFields: ['applyTo'],
        });
        assert.strictEqual(extract.spans.length, 1);
        assert.deepStrictEqual(extract.conditions, {}, 'no frontmatter means no conditions, not "matches nothing"');
    });

    test('a single glob, a comma-separated list and a YAML list all become appliesTo', () => {
        const single = extractRulesFromFile({
            file: 'x.instructions.md',
            text: `---\napplyTo: "src/**/*.ts"\n---\n${body}`,
            conditionFields: ['applyTo'],
        });
        assert.deepStrictEqual(single.conditions.appliesTo, ['src/**/*.ts']);

        const comma = extractRulesFromFile({
            file: 'y.instructions.md',
            text: `---\napplyTo: "src/**/*.ts, test/**/*.ts"\n---\n${body}`,
            conditionFields: ['applyTo'],
        });
        assert.deepStrictEqual(comma.conditions.appliesTo, ['src/**/*.ts', 'test/**/*.ts']);

        const yamlList = extractRulesFromFile({
            file: 'z.instructions.md',
            text: '---\napplyTo:\n  - "src/**/*.ts"\n  - "test/**/*.ts"\n---\n' + body,
            conditionFields: ['applyTo'],
        });
        assert.deepStrictEqual(yamlList.conditions.appliesTo, ['src/**/*.ts', 'test/**/*.ts']);
    });

    test('fields the harness does not use as globs are kept verbatim as qualifiers', () => {
        const extract = extractRulesFromFile({
            file: 'q.instructions.md',
            text: '---\napplyTo: "**"\nexcludeAgent: "code-review"\n---\n' + body,
            conditionFields: ['applyTo'],
        });
        assert.deepStrictEqual(extract.conditions.appliesTo, ['**']);
        assert.strictEqual(extract.conditions.qualifiers, 'excludeAgent: code-review');
    });

    test('the Claude rule field is `paths`, and it is read the same way', () => {
        const extract = extractRulesFromFile({
            file: 'r.md',
            text: '---\npaths:\n  - "src/api/**/*.ts"\n---\n' + body,
            conditionFields: ['paths'],
        });
        assert.deepStrictEqual(extract.conditions.appliesTo, ['src/api/**/*.ts']);
    });

    test('the fixture frontmatter surfaces as conditions on the spans it governs', async () => {
        const root = fixtureRoots('copilot');
        const single = path.join(root.workspaceRoot, '.github', 'instructions', 'testing.instructions.md');
        const multi = path.join(root.workspaceRoot, '.github', 'instructions', 'multi.instructions.md');

        const singleExtract = extractRulesFromFile({
            file: single,
            text: fs.readFileSync(single, 'utf8'),
            conditionFields: ['applyTo'],
        });
        assert.deepStrictEqual(singleExtract.conditions.appliesTo, ['src/**/*.ts']);
        assert.deepStrictEqual(singleExtract.spans[0].headingPath, ['Testing rules']);

        const multiExtract = extractRulesFromFile({
            file: multi,
            text: fs.readFileSync(multi, 'utf8'),
            conditionFields: ['applyTo'],
        });
        assert.deepStrictEqual(multiExtract.conditions.appliesTo, ['src/**/*.ts', 'test/**/*.ts']);
        assert.strictEqual(multiExtract.conditions.qualifiers, 'excludeAgent: code-review');
    });
});

suite('instructionsAdapters — encoding', () => {
    test('a BOM and CRLF line endings do not shift a line range or the rule text', () => {
        const text = '# Rules\n\n- First rule.\n- Second rule.\n\n```ts\n# not a heading\nconst x = 1;\n```\n';
        const lf = extractRulesFromFile({ file: 'lf.md', text });
        const bom = `\uFEFF${text.replace(/\n/g, '\r\n')}`;
        const crlf = extractRulesFromFile({ file: 'crlf.md', text: bom });

        assert.strictEqual(crlf.spans.length, lf.spans.length, 'CRLF/BOM changed the number of rules');
        for (let i = 0; i < lf.spans.length; i++) {
            assert.strictEqual(crlf.spans[i].startLine, lf.spans[i].startLine, `span ${i} start line shifted`);
            assert.strictEqual(crlf.spans[i].endLine, lf.spans[i].endLine, `span ${i} end line shifted`);
            assert.strictEqual(crlf.spans[i].text, lf.spans[i].text, `span ${i} text changed`);
            assert.deepStrictEqual(crlf.spans[i].headingPath, lf.spans[i].headingPath);
        }

        // A `#` inside a fence is code, not a heading.
        assert.deepStrictEqual(lf.spans[lf.spans.length - 1].headingPath, ['Rules']);
    });

    test('a CRLF frontmatter block is still frontmatter, with the right body start', () => {
        const text = '---\r\napplyTo: "src/**/*.ts"\r\n---\r\n\r\n# Rules\r\n\r\nBe brief.\r\n';
        const extract = extractRulesFromFile({ file: 'x.instructions.md', text, conditionFields: ['applyTo'] });
        assert.deepStrictEqual(extract.conditions.appliesTo, ['src/**/*.ts']);
        assert.strictEqual(extract.spans.length, 1);
        assert.strictEqual(extract.spans[0].startLine, 7, 'the span must point at line 7 of the file the user opens');
        assert.strictEqual(extract.spans[0].text, 'Be brief.');
    });

    test('every fixture file yields spans whose text is a real slice of the file', async () => {
        for (const fixture of ['copilot', 'claude', 'codex']) {
            const root = fixtureRoots(fixture);
            const adapter = BUILT_IN_ADAPTERS.find(candidate => candidate.harness === fixture)!;
            for (const scope of ['workspace', 'user'] as const) {
                const detected = await adapter.detect(root, scope, SEAM);
                for (const file of detected.files) {
                    const conditionFields = adapter.formats
                        .filter(format => format.id === file.formatId)
                        .flatMap(format => format.conditionFields.map(field => field.field));
                    const raw = fs.readFileSync(file.file, 'utf8');
                    const lines = raw.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
                    const extract = extractRulesFromFile({
                        file: file.file,
                        text: raw,
                        conditionFields,
                    });
                    for (const span of extract.spans) {
                        const expected = lines.slice(span.startLine - 1, span.endLine).join('\n');
                        assert.strictEqual(
                            span.text,
                            expected,
                            `${path.basename(file.file)} ${span.startLine}-${span.endLine}: the adapter altered the rule text`,
                        );
                    }
                }
            }
        }
    });
});







