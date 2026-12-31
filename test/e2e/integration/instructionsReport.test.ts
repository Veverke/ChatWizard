// test/e2e/integration/instructionsReport.test.ts
//
// Phase 1 integration: adapters → ingest → resolver → report, over real
// fixtures and a real filesystem seam.
//
// The unit suites test each link; this one exists because a chain can be green
// link by link and still lose a fact at a seam — a file the adapter found but the
// ingest dropped, a rule the resolver excluded without a reason, a budget computed
// from something other than the rendered set. It also re-asserts the phase's
// hardest promise at the top level: **nothing is written**.
//
// Host-free (no `vscode` import): the whole chain is plain Node code, which is
// exactly what the boundary test requires of it.

import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { nodeInstructionFs } from '../../../src/instructions/adapters/fs';
import { BUILT_IN_ADAPTERS } from '../../../src/instructions/adapters/index';
import { resolveEffectiveSet } from '../../../src/instructions/effectiveSet';
import { ingestExistingInstructions } from '../../../src/instructions/ingest';
import { instructionsPathKey } from '../../../src/instructions/paths';
import { buildInspectReport, displayPath, serialiseInspectReport } from '../../../src/instructions/report';

const FIXTURES = path.join(__dirname, '..', '..', 'fixtures', 'instructions');
const SEAM = nodeInstructionFs;

/** The sentence the fixtures deliberately repeat across four files. */
const SHARED_RULE = 'Always run the full test suite before opening a pull request.';

function fixtureRoots(fixture: string): { workspaceRoot: string; userHome: string } {
    const base = path.join(FIXTURES, fixture);
    return { workspaceRoot: path.join(base, 'workspace'), userHome: path.join(base, 'user') };
}

function makeTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'cw-instructions-chain-'));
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

/** The report the command would print for one harness and tree. */
async function chainReport(harness: string, fixture: string, contextPath?: string) {
    const roots = fixtureRoots(fixture);
    const result = await resolveEffectiveSet({
        harness,
        ...roots,
        context: contextPath ? { relativePath: contextPath } : undefined,
        fs: SEAM,
    });
    return buildInspectReport(result, { adapters: BUILT_IN_ADAPTERS, userHome: roots.userHome });
}


suite('instructionsReport integration — files survive every seam', () => {
    test('every file an adapter found is a file in the report, with its harnesses', async () => {
        for (const fixture of ['copilot', 'claude', 'codex']) {
            const roots = fixtureRoots(fixture);
            const report = await chainReport(fixture, fixture);
            const reported = new Map(report.files.map(file => [file.file, file]));

            for (const adapter of BUILT_IN_ADAPTERS) {
                for (const scope of ['workspace', 'user'] as const) {
                    const detected = await adapter.detect(roots, scope, SEAM);
                    for (const file of detected.files) {
                        // The report renders paths relative to the workspace or the
                        // home directory, so compare against exactly that rendering.
                        const shown = reported.get(displayPath(file.file, roots.workspaceRoot, roots.userHome));
                        assert.ok(
                            shown,
                            `${adapter.harness} found ${file.file}, which the report does not list `
                            + `(reported: ${[...reported.keys()].join(', ')})`,
                        );
                        assert.ok(
                            shown!.harnesses.includes(adapter.harness),
                            `${shown!.file} is claimed by ${adapter.harness} but the report lists `
                            + `${shown!.harnesses.join(', ')}`,
                        );
                    }
                }
            }
        }
    });

    test('the shared rule survives ingest and resolution as one entry with four sources', async () => {
        const roots = fixtureRoots('mixed');
        const ingest = await ingestExistingInstructions({ root: roots, fs: SEAM });
        const report = await chainReport('copilot', 'mixed');

        const ingested = ingest.rules.filter(rule => rule.normalised.includes('always run the full test suite'));
        assert.strictEqual(ingested.length, 1, 'ingest must de-duplicate the shared wording');
        assert.strictEqual(ingested[0].sources.length, 4);

        const entry = report.entries.find(candidate => candidate.wording.includes(SHARED_RULE));
        assert.ok(entry, 'the shared rule disappeared between ingest and report');
        assert.strictEqual(entry!.sources.length, 4, 'the report must keep every source');
        assert.strictEqual(entry!.included, true, 'a Copilot project file applies to the Copilot harness');
        assert.deepStrictEqual(
            entry!.sources.map(source => source.scope).sort(),
            ['global', 'workspace', 'workspace', 'workspace'],
        );
    });
});

suite('instructionsReport integration — read-only end to end', () => {
    test('running the whole chain over every fixture changes no byte on disk', async () => {
        const before = hashTree(FIXTURES);

        for (const fixture of ['copilot', 'claude', 'codex', 'mixed']) {
            const roots = fixtureRoots(fixture);
            await ingestExistingInstructions({ root: roots, fs: SEAM });
            for (const adapter of BUILT_IN_ADAPTERS) {
                await chainReport(adapter.harness, fixture);
                await chainReport(adapter.harness, fixture, 'src/app.ts');
            }
            serialiseInspectReport(await chainReport('unknown', fixture));
        }

        const after = hashTree(FIXTURES);
        assert.deepStrictEqual([...after.keys()].sort(), [...before.keys()].sort(), 'the chain created or removed a file');
        for (const [file, hash] of before) {
            assert.strictEqual(after.get(file), hash, `the chain modified ${file}`);
        }
    });
});

suite('instructionsReport integration — budget on a real workspace', () => {
    test('a set above warnTokens reports `warn`, keeps every rule and names the thresholds', async () => {
        const temp = makeTempDir();
        try {
            const rules = Array.from(
                { length: 320 },
                (_, index) => `- Rule ${index + 1}: keep functions small, name things clearly and prefer clarity.`,
            );
            writeTempFile(temp, '.github/copilot-instructions.md', `# House rules\n\n${rules.join('\n')}\n`);

            const result = await resolveEffectiveSet({
                harness: 'copilot',
                workspaceRoot: temp,
                userHome: path.join(temp, 'no-home'),
                fs: SEAM,
            });
            const report = buildInspectReport(result, { adapters: BUILT_IN_ADAPTERS, userHome: temp });

            assert.strictEqual(report.entries.length, 320, 'every rule must be ingested');
            assert.strictEqual(report.sets.applicable.length, 320, 'the budget must not drop a rule');
            assert.strictEqual(report.budget.state, 'warn', `expected "warn", got ${report.budget.state}`);
            assert.ok(
                report.budget.estimatedTokens >= report.budget.warnTokens,
                `${report.budget.estimatedTokens} must be at or above the warn threshold ${report.budget.warnTokens}`,
            );
            assert.ok(report.budget.estimatedTokens < report.budget.blockTokens);
            assert.strictEqual(report.budget.bytes, Buffer.byteLength(report.budget.renderedSet, 'utf8'));
            assert.ok(report.notes.some(note => note.includes('estimate')));
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });
});
