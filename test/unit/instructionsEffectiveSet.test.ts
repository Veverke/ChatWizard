// test/unit/instructionsEffectiveSet.test.ts
//
// Phase 1 / P1-C and P1-D: read-only ingest and the three-set resolver.
//
// The two halves belong together because the resolver is only as honest as the
// ingest beneath it. What is asserted here:
//
//   - a rule present in several files is one rule with several sources,
//   - every rule is `origin: 'existing'` / `status: 'already-present'`,
//   - ingest and resolve write nothing at all (the fixtures are hashed before and after),
//   - the three sets are distinct: available, applicable (harness + glob context),
//     loaded (always empty, with the reason),
//   - every exclusion carries a reason; nothing is silently dropped,
//   - the budget is an estimate plus an exact byte count, including formatter overhead,
//   - the resolver is harness-agnostic: a synthetic third-party adapter works unchanged.

import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { nodeInstructionFs, listFiles } from '../../src/instructions/adapters/fs';
import { BUILT_IN_ADAPTERS } from '../../src/instructions/adapters/index';
import type {
    AdapterRoot,
    DetectResult,
    DiscoveredScope,
    InstructionAdapter,
    InstructionFs,
} from '../../src/instructions/adapters/types';
import {
    LOADED_EMPTY_REASON,
    resolveEffectiveSet,
    TOKEN_ESTIMATE_LABEL,
} from '../../src/instructions/effectiveSet';
import { ingestExistingInstructions } from '../../src/instructions/ingest';
import { buildInspectReport } from '../../src/instructions/report';
import { instructionsPathKey } from '../../src/instructions/paths';
import { buildSuppressionIndex, normaliseRuleText, ruleTokenKey } from '../../src/instructions/ruleKey';
import {
    GLOBAL_INSTRUCTIONS_CONTENT,
    GLOBAL_INSTRUCTIONS_FILENAME,
} from '../../src/mcp/globalInstructions';
import { countTokens } from '../../src/utils/tokenizer';

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'instructions');
const SEAM = nodeInstructionFs;

/** The sentence the fixtures deliberately repeat across three formats. */
const SHARED_RULE = 'Always run the full test suite before opening a pull request.';

function fixtureRoots(harness: string): { workspaceRoot: string; userHome: string } {
    const base = path.join(FIXTURES, harness);
    return { workspaceRoot: path.join(base, 'workspace'), userHome: path.join(base, 'user') };
}

function makeTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'cw-instructions-es-'));
}

function writeTempFile(root: string, relative: string, content: string): string {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    return target;
}

/** Content hash of every file under `root`, keyed by normalised path. */
function hashTree(root: string): Map<string, string> {
    const hashes = new Map<string, string>();
    const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { walk(full); continue; }
            hashes.set(
                instructionsPathKey(full),
                crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
            );
        }
    };
    walk(root);
    return hashes;
}

/**
 * A synthetic third-party adapter (`client → harness → format` for a client this
 * build does not ship).
 *
 * It exists to prove the resolver contains no Copilot/Claude/Codex knowledge: the
 * only thing this adapter shares with the built-ins is the contract.
 */
const syntheticRulesAdapter: InstructionAdapter = {
    id: 'synthetic-rules',
    client: 'vscode',
    harness: 'synthetic',
    label: 'Synthetic client',
    formats: [
        {
            id: 'synthetic-rules-md',
            pattern: '.clinerules/**/*.md',
            loading: {
                formatId: 'synthetic-rules-md',
                location: '.clinerules/**/*.md',
                scope: 'workspace',
                recursion: 'recursive',
                frontmatter: [],
                gatedBy: [],
                documented: 'Test-only adapter: every markdown file under .clinerules is a rule file.',
                verification: 'enabled-unverified',
            },
            conditionFields: [],
            sourcesChecked: [{ date: '2026-12-31', url: 'https://example.invalid/synthetic-rules' }],
        },
    ],
    sourcesChecked: [{ date: '2026-12-31', url: 'https://example.invalid/synthetic-rules' }],
    notInspected: ['Test-only adapter: nothing outside .clinerules is inspected.'],
    detect: async (
        root: AdapterRoot,
        scope: DiscoveredScope,
        fsSeam: InstructionFs,
    ): Promise<DetectResult> => {
        const result: DetectResult = { adapterId: 'synthetic-rules', files: [], rejected: [], unreadable: [] };
        if (scope !== 'workspace' || !root.workspaceRoot) { return result; }
        const listing = await listFiles(fsSeam, path.join(root.workspaceRoot, '.clinerules'), {
            recursive: true,
            matches: name => name.endsWith('.md'),
        });
        for (const file of listing.files) {
            result.files.push({
                file,
                adapterId: 'synthetic-rules',
                harness: 'synthetic',
                formatId: 'synthetic-rules-md',
                scope: 'workspace',
                verification: 'enabled-unverified',
                loading: syntheticRulesAdapter.formats[0].loading,
                sourcesChecked: syntheticRulesAdapter.formats[0].sourcesChecked,
            });
        }
        return result;
    },
};

suite('instructionsEffectiveSet — ingest (P1-C)', () => {
    test('every ingested rule is registered as existing / already-present, with a registry record', async () => {
        const root = fixtureRoots('copilot');
        const ingest = await ingestExistingInstructions({ root, fs: SEAM });

        assert.ok(ingest.rules.length > 0, 'no rules were ingested from the Copilot fixture');
        for (const rule of ingest.rules) {
            assert.strictEqual(rule.origin, 'existing');
            assert.strictEqual(rule.status, 'already-present');
            assert.strictEqual(rule.extractedBy, 'file-ingest');
            assert.strictEqual(rule.record.id, rule.id);
            assert.strictEqual(rule.record.origin, 'existing');
            assert.strictEqual(rule.record.status, 'already-present');
            assert.deepStrictEqual(rule.record.evidence, [], 'an existing rule has no chat evidence');
            assert.ok(rule.sources.length > 0, 'a rule with no source is impossible to explain');
            assert.ok(rule.wording.trim().length > 0);
            assert.strictEqual(rule.id, `existing_${rule.tokenKey}`);
        }
    });

    test('one rule in three formats across four files becomes one rule with four sources', async () => {
        const root = fixtureRoots('mixed');
        const ingest = await ingestExistingInstructions({ root, fs: SEAM });

        const shared = ingest.rules.filter(rule => rule.normalised === normaliseRuleText(SHARED_RULE));
        assert.strictEqual(shared.length, 1, 'identical wordings must not be reported once per file');

        const rule = shared[0];
        assert.strictEqual(
            rule.sources.length,
            4,
            `expected 4 sources, got: ${rule.sources.map(source => source.file).join(', ')}`,
        );
        assert.deepStrictEqual(rule.scopes, ['global', 'workspace']);
        // AGENTS.md is claimed by three harnesses, so the rule's harness list is their union.
        assert.deepStrictEqual(rule.harnesses, ['claude', 'codex', 'copilot']);

        const files = rule.sources.map(source => instructionsPathKey(source.file));
        for (const expected of [
            '.github/copilot-instructions.md',
            'claude.md',
            'agents.md',
            '.copilot/instructions/preferences.instructions.md',
        ]) {
            assert.ok(
                files.some(file => file.endsWith(expected)),
                `the source ${expected} is missing from the rule's provenance`,
            );
        }
    });

    test('a rule in .clinerules and ~/.copilot/instructions appears once, with both scopes', async () => {
        const temp = makeTempDir();
        try {
            const shared = writeTempFile(temp, '.clinerules/style.md', `# Style\n\n${SHARED_RULE}\n`);
            const ingest = await ingestExistingInstructions({
                root: { workspaceRoot: temp, userHome: fixtureRoots('copilot').userHome },
                adapters: [syntheticRulesAdapter, ...BUILT_IN_ADAPTERS],
                fs: SEAM,
            });

            const rule = ingest.rules.find(candidate => candidate.normalised === normaliseRuleText(SHARED_RULE));
            assert.ok(rule, 'the shared rule was not ingested');
            assert.strictEqual(rule!.sources.length, 2, 'both files must be kept as sources');
            assert.deepStrictEqual(rule!.scopes, ['global', 'workspace']);

            // Scope is reported per source, so "workspace vs global" stays visible.
            const byPath = new Map(rule!.sources.map(source => [instructionsPathKey(source.file), source.scope]));
            assert.strictEqual(byPath.get(instructionsPathKey(shared)), 'workspace');
            assert.strictEqual(byPath.get(instructionsPathKey(path.join(
                fixtureRoots('copilot').userHome,
                '.copilot',
                'instructions',
                'preferences.instructions.md',
            ))), 'global');
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('the suppression index matches punctuation and spacing variants, and nothing else', async () => {
        const root = fixtureRoots('copilot');
        const ingest = await ingestExistingInstructions({ root, fs: SEAM });
        const index = ingest.suppression;

        assert.ok(index.ids.length > 0, 'the suppression index is empty');
        assert.ok(index.isPresent(SHARED_RULE), 'the exact wording must be suppressed');
        assert.ok(
            index.isPresent('always run the full test suite, before opening a pull request'),
            'punctuation must not defeat suppression',
        );
        assert.ok(
            !index.isPresent('Always run the tests before opening a pull request.'),
            'different words are not the same rule',
        );
        assert.deepStrictEqual(index.normalised, [...index.normalised].sort(), 'the index must be deterministic');

        const rebuilt = buildSuppressionIndex(ingest.rules);
        assert.deepStrictEqual(rebuilt.ids, index.ids);
        assert.strictEqual(ruleTokenKey(' a  b '), ruleTokenKey('A B'), 'the token key must ignore spacing and case');
    });

    test('ingest writes nothing: the fixture tree is byte-identical afterwards', async () => {
        const root = fixtureRoots('mixed');
        const before = hashTree(path.join(FIXTURES, 'mixed'));
        await ingestExistingInstructions({ root, fs: SEAM });
        const after = hashTree(path.join(FIXTURES, 'mixed'));

        assert.deepStrictEqual([...after.keys()].sort(), [...before.keys()].sort(), 'ingest created or removed a file');
        for (const [file, hash] of before) {
            assert.strictEqual(after.get(file), hash, `ingest modified ${file}`);
        }
    });

    test('a file that cannot be read is reported, not skipped in silence', async () => {
        const root = fixtureRoots('copilot');
        const failing: InstructionFs = {
            ...SEAM,
            readFile: async (filePath) => {
                if (filePath.endsWith('testing.instructions.md')) { throw new Error('EACCES: denied'); }
                return SEAM.readFile(filePath);
            },
        };
        const ingest = await ingestExistingInstructions({ root, fs: failing });
        const unreadable = ingest.unreadable.find(entry => entry.file.endsWith('testing.instructions.md'));
        assert.ok(unreadable, 'an unreadable instruction file must surface in the report');
        assert.ok(unreadable!.reason.length > 0);
    });
});

suite('instructionsEffectiveSet — resolver (P1-D)', () => {
    test('an empty workspace yields empty sets, a zero budget and an explicit reason', async () => {
        const temp = makeTempDir();
        try {
            const result = await resolveEffectiveSet({
                harness: 'copilot',
                workspaceRoot: temp,
                userHome: path.join(temp, 'home'),
                fs: SEAM,
            });
            assert.deepStrictEqual(result.sets, { available: [], applicable: [], loaded: [] });
            assert.strictEqual(result.budget.bytes, 0);
            assert.strictEqual(result.budget.estimatedTokens, 0);
            assert.strictEqual(result.budget.state, 'ok');
            assert.ok(result.notes.includes(LOADED_EMPTY_REASON));
            assert.ok(result.sourcesChecked.length >= 3, 'the report must cite what it was verified against');
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('the three sets are distinct, and every entry carries a reason', async () => {
        const root = fixtureRoots('copilot');
        const result = await resolveEffectiveSet({ harness: 'copilot', ...root, fs: SEAM });

        assert.ok(result.sets.available.length > 0, 'nothing was ingested');
        assert.ok(result.sets.applicable.length > 0, 'nothing applies to the harness that owns these files');
        assert.deepStrictEqual(result.sets.loaded, [], 'Phase 1 never claims a rule as loaded');
        assert.strictEqual(result.entries.length, result.sets.available.length);

        for (const entry of result.entries) {
            assert.ok(entry.reason.length > 0, `${entry.instructionId} has no reason`);
            assert.ok(['enabled-unverified', 'unknown', 'loaded'].includes(entry.verification));
            assert.ok(entry.sources.length > 0);
            assert.strictEqual(entry.harness, 'copilot');
        }

        const applicable = new Set(result.sets.applicable);
        for (const entry of result.entries) {
            assert.strictEqual(entry.included, applicable.has(entry.instructionId));
        }
    });

    test('a rule claimed only by another harness is excluded with a harness-mismatch reason', async () => {
        const root = fixtureRoots('copilot');
        const result = await resolveEffectiveSet({ harness: 'claude', ...root, fs: SEAM });

        // The Copilot fixture has no CLAUDE.md, so nothing applies to Claude…
        assert.deepStrictEqual(result.sets.applicable, []);
        assert.ok(result.sets.available.length > 0, 'the rules are still available, just not applicable');

        // …and each exclusion says which of the two things went wrong: this harness
        // does not read the file, or it does but the load state is unknown.
        const reasons = result.entries.map(entry => entry.reason);
        assert.ok(reasons.some(reason => /harness mismatch/.test(reason)), 'no entry reported a harness mismatch');
        assert.ok(reasons.every(reason => reason.length > 0), 'an exclusion without a reason is a silent drop');
        assert.strictEqual(result.harnessKnown, true);
    });

    test('the file context decides a glob rule, and the reason changes with it', async () => {
        const root = fixtureRoots('copilot');
        const withoutContext = await resolveEffectiveSet({ harness: 'copilot', ...root, fs: SEAM });
        const matching = await resolveEffectiveSet({
            harness: 'copilot',
            ...root,
            context: { relativePath: 'src/app.ts' },
            fs: SEAM,
        });
        const mismatching = await resolveEffectiveSet({
            harness: 'copilot',
            ...root,
            context: { relativePath: 'docs/readme.md' },
            fs: SEAM,
        });

        const findRule = (result: typeof withoutContext, wording: string) =>
            result.entries.find(entry => entry.wording.includes(wording));

        const conditionalRule = 'Every new pure function gets a unit test.';
        assert.strictEqual(findRule(withoutContext, conditionalRule)!.included, false);
        assert.match(findRule(withoutContext, conditionalRule)!.reason, /no file context/);
        assert.strictEqual(findRule(matching, conditionalRule)!.included, true);
        assert.match(findRule(matching, conditionalRule)!.reason, /^conditional: applyTo/);
        assert.strictEqual(findRule(mismatching, conditionalRule)!.included, false);
        assert.match(findRule(mismatching, conditionalRule)!.reason, /^applyTo mismatch: /);

        // The context is a documented input, so the sets differ in a stated way.
        assert.strictEqual(matching.contextPath, 'src/app.ts');
        assert.ok(matching.sets.applicable.length > withoutContext.sets.applicable.length);
        assert.ok(mismatching.sets.applicable.length < matching.sets.applicable.length);

        // A list of globs is honoured per entry: `src/**/*.ts` matches `src/app.ts`.
        assert.strictEqual(findRule(matching, 'Keep test helpers in `test/helpers`.')!.included, true);
        assert.strictEqual(findRule(mismatching, 'Keep test helpers in `test/helpers`.')!.included, false);
        assert.match(
            findRule(mismatching, 'Keep test helpers in `test/helpers`.')!.reason,
            /^applyTo mismatch: "src\/\*\*\/\*\.ts", "test\/\*\*\/\*\.ts" does not match/,
        );
    });

    test('a glob list matches with the second pattern too', async () => {
        const root = fixtureRoots('copilot');
        const result = await resolveEffectiveSet({
            harness: 'copilot',
            ...root,
            context: { relativePath: 'test/helpers/fs.ts' },
            fs: SEAM,
        });
        const entry = result.entries.find(candidate => candidate.wording.includes('Keep test helpers'));
        assert.ok(entry);
        assert.strictEqual(entry!.included, true);
        assert.deepStrictEqual(entry!.conditions.appliesTo, ['src/**/*.ts', 'test/**/*.ts']);
    });

    test('switching the harness changes the applicable set, and the user-scope rule stays one entry', async () => {
        const root = fixtureRoots('mixed');
        const copilot = await resolveEffectiveSet({ harness: 'copilot', ...root, fs: SEAM });
        const claude = await resolveEffectiveSet({ harness: 'claude', ...root, fs: SEAM });

        const sharedCopilot = copilot.entries.filter(entry => entry.wording.includes(SHARED_RULE));
        assert.strictEqual(sharedCopilot.length, 1, 'one wording must stay one entry across scopes');
        assert.strictEqual(sharedCopilot[0].sources.length, 4, 'all four files must be provenance');

        // AGENTS.md loads for both; CLAUDE.md only for Claude; the Copilot project
        // file only for Copilot — so the two applicable sets must differ.
        assert.ok(copilot.sets.applicable.length > 0);
        assert.ok(claude.sets.applicable.length > 0);
        assert.notDeepStrictEqual(copilot.sets.applicable, claude.sets.applicable);
        assert.strictEqual(claude.harness, 'claude');
    });

    test('an unknown harness reports everything as not applicable, and says why', async () => {
        const root = fixtureRoots('mixed');
        const result = await resolveEffectiveSet({ harness: 'unknown', ...root, fs: SEAM });

        assert.strictEqual(result.harnessKnown, false);
        assert.deepStrictEqual(result.sets.applicable, []);
        assert.deepStrictEqual(result.sets.loaded, []);
        assert.ok(result.sets.available.length > 0, 'the files are still reported as available');
        for (const entry of result.entries) {
            assert.strictEqual(entry.included, false);
            assert.match(entry.reason, /no harness was selected/);
            assert.strictEqual(entry.verification, 'unknown', 'an unknown harness cannot vouch for a file');
        }
        assert.ok(result.notes.some(note => note.includes('known harnesses: claude, codex, copilot')));
    });
});

suite('instructionsEffectiveSet — budget', () => {
    test('bytes are exact, tokens are labelled estimates, and overhead is counted', async () => {
        const root = fixtureRoots('mixed');
        const result = await resolveEffectiveSet({ harness: 'copilot', ...root, fs: SEAM });
        const { budget } = result;

        assert.strictEqual(budget.bytes, Buffer.byteLength(budget.text, 'utf8'), 'bytes must be the exact UTF-8 length');
        assert.strictEqual(budget.bytes, budget.wordingBytes + budget.overheadBytes);
        assert.ok(budget.overheadBytes > 0, 'formatting overhead (headings, separators) must be counted, not ignored');
        assert.strictEqual(budget.estimatedTokens, countTokens(budget.text));
        assert.ok(budget.text.includes(SHARED_RULE), 'the rendered set must contain the applicable wording');
        assert.strictEqual(budget.warnTokens, 2000);
        assert.strictEqual(budget.blockTokens, 8000);
        assert.strictEqual(budget.state, 'ok');
        assert.ok(result.notes.some(note => note.includes(TOKEN_ESTIMATE_LABEL)));
    });

    test('the warn and block thresholds come from the caller, and never truncate a rule', async () => {
        const root = fixtureRoots('mixed');
        const blocked = await resolveEffectiveSet({
            harness: 'copilot',
            ...root,
            budget: { warnTokens: 1, blockTokens: 2 },
            fs: SEAM,
        });
        const warned = await resolveEffectiveSet({
            harness: 'copilot',
            ...root,
            budget: { warnTokens: 1, blockTokens: 100_000 },
            fs: SEAM,
        });

        assert.strictEqual(blocked.budget.state, 'block');
        assert.strictEqual(warned.budget.state, 'warn');
        assert.deepStrictEqual(blocked.sets.applicable, warned.sets.applicable, 'a budget never drops a rule');
        assert.strictEqual(blocked.budget.bytes, warned.budget.bytes);
    });

    test('a warning threshold above the blocking one is reported, not silently obeyed', async () => {
        const root = fixtureRoots('mixed');
        const result = await resolveEffectiveSet({
            harness: 'copilot',
            ...root,
            budget: { warnTokens: 9000, blockTokens: 100 },
            fs: SEAM,
        });
        assert.ok(result.notes.some(note => note.includes('above the blocking threshold')));
    });
});

suite('instructionsEffectiveSet — harness-agnostic core', () => {
    test('a synthetic third-party adapter resolves without any change to the core', async () => {
        const temp = makeTempDir();
        try {
            const ruleFile = writeTempFile(temp, '.clinerules/style.md', '# Style\n\nPrefer composition over inheritance.\n');
            const result = await resolveEffectiveSet({
                harness: 'synthetic',
                workspaceRoot: temp,
                userHome: path.join(temp, 'no-home'),
                adapters: [syntheticRulesAdapter],
                fs: SEAM,
            });

            assert.strictEqual(result.harnessKnown, true);
            assert.strictEqual(result.sets.applicable.length, 1, 'the synthetic harness must resolve like any other');
            const [entry] = result.entries;
            assert.strictEqual(instructionsPathKey(entry.sourceFile), instructionsPathKey(ruleFile));
            assert.strictEqual(entry.verification, 'enabled-unverified');
            assert.strictEqual(entry.wording, 'Prefer composition over inheritance.');
            assert.strictEqual(entry.span.startLine, 3);
            assert.strictEqual(result.sourcesChecked.length, 1, 'only the injected adapter is cited');
            assert.ok(result.notInspected.some(note => note.startsWith('Synthetic client:')));
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('the resolver sources contain no harness or format name', () => {
        const source = fs.readFileSync(
            path.join(__dirname, '..', '..', '..', 'src', 'instructions', 'effectiveSet.ts'),
            'utf8',
        );
        const forbidden = [/copilot/i, /claude/i, /codex/i, /AGENTS\.md/i, /CLAUDE\.md/i, /\.instructions\.md/i];
        for (const pattern of forbidden) {
            assert.ok(
                !pattern.test(source),
                `effectiveSet.ts must stay harness-agnostic, but matches ${pattern}`,
            );
        }
    });

    test('two runs over the same tree produce byte-identical results', async () => {
        const root = fixtureRoots('mixed');
        const first = await resolveEffectiveSet({ harness: 'copilot', ...root, fs: SEAM });
        const second = await resolveEffectiveSet({ harness: 'copilot', ...root, fs: SEAM });
        assert.strictEqual(JSON.stringify(first), JSON.stringify(second), 'the resolver must be deterministic');

        const reversed = await resolveEffectiveSet({
            harness: 'copilot',
            workspaceRoot: root.workspaceRoot,
            userHome: root.userHome,
            fs: SEAM,
        });
        assert.strictEqual(JSON.stringify(reversed), JSON.stringify(first));
    });
suite('instructionsEffectiveSet — real-workspace regressions', () => {
    test('a missing rule folder is "nothing there", not "could not be read"', async () => {
        // Regression: the first run against a real repository listed
        // `.github/instructions`, `.claude/rules` and `~/.claude/rules` as
        // "the folder could not be read" merely because they do not exist, which
        // tells the user something untrue about their filesystem.
        const temp = makeTempDir();
        try {
            const result = await resolveEffectiveSet({
                harness: 'copilot',
                workspaceRoot: path.join(temp, 'ws'),
                userHome: path.join(temp, 'home'),
                fs: SEAM,
            });
            assert.deepStrictEqual(result.unreadable, [], 'an absent folder must not be reported as unreadable');
            assert.deepStrictEqual(result.sets.available, []);
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('a whole-tree `applyTo: "**"` applies without a file context', async () => {
        // Regression: without a selected file, every conditional rule was excluded —
        // including ChatWizard's own priming file, which is scoped `applyTo: "**"`.
        const temp = makeTempDir();
        try {
            const workspace = path.join(temp, 'ws');
            writeTempFile(
                workspace,
                '.github/instructions/everywhere.instructions.md',
                '---\napplyTo: "**"\n---\n\n# Everywhere\n\nPrefer small, single-purpose modules.\n',
            );
            const result = await resolveEffectiveSet({
                harness: 'copilot',
                workspaceRoot: workspace,
                userHome: path.join(temp, 'no-home'),
                fs: SEAM,
            });

            assert.strictEqual(result.sets.available.length, 1);
            assert.deepStrictEqual(result.sets.applicable, result.sets.available);
            assert.match(result.entries[0].reason, /matches every file/);

            // A narrower glob is still honestly reported as unevaluable.
            const narrow = path.join(temp, 'narrow');
            writeTempFile(
                narrow,
                '.github/instructions/narrow.instructions.md',
                '---\napplyTo: "src/**/*.ts"\n---\n\n# Narrow\n\nOnly touch TypeScript sources.\n',
            );
            const narrowed = await resolveEffectiveSet({
                harness: 'copilot',
                workspaceRoot: narrow,
                userHome: path.join(temp, 'no-home'),
                fs: SEAM,
            });
            assert.deepStrictEqual(narrowed.sets.applicable, []);
            assert.match(narrowed.entries[0].reason, /no file context/);
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    test('the priming file ChatWizard installs is reported as applicable', async () => {
        const temp = makeTempDir();
        try {
            const home = path.join(temp, 'home');
            writeTempFile(
                home,
                path.join('.copilot', 'instructions', GLOBAL_INSTRUCTIONS_FILENAME),
                GLOBAL_INSTRUCTIONS_CONTENT,
            );

            const result = await resolveEffectiveSet({
                harness: 'copilot',
                workspaceRoot: path.join(temp, 'ws'),
                userHome: home,
                fs: SEAM,
            });

            assert.ok(result.sets.available.length > 0, 'the installed priming file holds rules');
            assert.deepStrictEqual(
                result.sets.applicable,
                result.sets.available,
                'the extension cannot report its own installed instructions as inapplicable',
            );
            // The resolver keeps absolute paths; the report renders them relatively.
            const report = buildInspectReport(result, { adapters: BUILT_IN_ADAPTERS, userHome: home });
            assert.ok(report.files[0].file.startsWith('~/'), 'the home path must render relatively');
            assert.deepStrictEqual(result.sets.loaded, []);
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });
});

});


