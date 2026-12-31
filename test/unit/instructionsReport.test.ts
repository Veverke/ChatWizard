// test/unit/instructionsReport.test.ts
//
// Phase 1 / P1-E: the inspection report itself.
//
// The report is what a user reads instead of trusting us, so the properties
// asserted here are the ones that make it trustworthy:
//
//   - **determinism** — two runs over the same tree serialise to the same bytes,
//   - **provider/model independence** — no vendor, price or vendor limit appears,
//   - **nothing silently dropped** — every available rule is an entry, and every
//     excluded entry carries a reason,
//   - **honest sizes** — the token figure is labelled an estimate, `bytes` is exact,
//     and the measured text is included so a reader can check it,
//   - **no absolute machine paths** — workspace and home files render relatively.
//
// Host-free: the report, the resolver and the adapters all run under plain Node.

import * as assert from 'assert';
import * as path from 'path';

import { nodeInstructionFs } from '../../src/instructions/adapters/fs';
import { BUILT_IN_ADAPTERS } from '../../src/instructions/adapters/index';
import { resolveEffectiveSet } from '../../src/instructions/effectiveSet';
import {
    buildInspectReport,
    displayPath,
    INSPECT_REPORT_VERSION,
    renderInspectReportText,
    serialiseInspectReport,
    type InspectReport,
} from '../../src/instructions/report';
import { countTokens } from '../../src/utils/tokenizer';

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'instructions');
const SEAM = nodeInstructionFs;

/** The `mixed` fixture: four files carrying the same rule, plus a per-harness file. */
function mixedRoots(): { workspaceRoot: string; userHome: string } {
    const base = path.join(FIXTURES, 'mixed');
    return { workspaceRoot: path.join(base, 'workspace'), userHome: path.join(base, 'user') };
}

/** The fixture workspace / home pair of one harness. */
function fixtureRoots(fixture: string): { workspaceRoot: string; userHome: string } {
    const base = path.join(FIXTURES, fixture);
    return { workspaceRoot: path.join(base, 'workspace'), userHome: path.join(base, 'user') };
}

/**
 * The report for one harness, optionally over another fixture and with a file
 * context. Defaults to the `mixed` fixture, which is the only one that carries
 * the same rule in four files.
 */
async function reportFor(
    harness: string,
    options: { fixture?: string; context?: { relativePath: string } } = {},
): Promise<InspectReport> {
    const roots = options.fixture ? fixtureRoots(options.fixture) : mixedRoots();
    const result = await resolveEffectiveSet({ harness, ...roots, context: options.context, fs: SEAM });
    return buildInspectReport(result, { adapters: BUILT_IN_ADAPTERS, userHome: roots.userHome });
}

suite('instructionsReport — determinism', () => {
    test('two runs over the same tree serialise to byte-identical JSON', async () => {
        const first = serialiseInspectReport(await reportFor('copilot'));
        const second = serialiseInspectReport(await reportFor('copilot'));
        assert.strictEqual(second, first, 'the same tree must produce the same report bytes');
    });

    test('the report carries no timestamp, so two runs cannot differ by time', async () => {
        const report = await reportFor('copilot');
        const keys = new Set<string>();
        const collect = (value: unknown): void => {
            if (Array.isArray(value)) { value.forEach(collect); return; }
            if (value !== null && typeof value === 'object') {
                for (const [key, child] of Object.entries(value)) {
                    keys.add(key);
                    collect(child);
                }
            }
        };
        collect(report);

        for (const forbidden of ['generatedAt', 'timestamp', 'createdAt', 'runAt', 'now', 'hostname']) {
            assert.ok(!keys.has(forbidden), `the report must not carry "${forbidden}"`);
        }
        assert.strictEqual(report.reportVersion, INSPECT_REPORT_VERSION);
    });
});

suite('instructionsReport — facts only, and honestly sized', () => {
    test('no vendor, model, price or vendor limit appears anywhere in the report', async () => {
        const json = serialiseInspectReport(await reportFor('copilot')).toLowerCase();
        for (const forbidden of ['usd', 'price', 'per million', 'modellimit', 'contextwindow', 'modelid']) {
            assert.ok(!json.includes(forbidden), `a provider/model-independent report must not mention "${forbidden}"`);
        }
    });

    test('bytes are exact, tokens are labelled an estimate, and the measured text is included', async () => {
        const report = await reportFor('copilot');
        assert.strictEqual(
            report.budget.bytes,
            Buffer.byteLength(report.budget.renderedSet, 'utf8'),
            'the byte count must be the exact UTF-8 length of the rendered set',
        );
        assert.strictEqual(report.budget.estimatedTokens, countTokens(report.budget.renderedSet));
        assert.strictEqual(report.budget.bytes, report.budget.wordingBytes + report.budget.overheadBytes);
        assert.match(report.budget.estimateLabel, /estimate/, 'the token figure must be labelled an estimate');
        assert.ok(
            ['ok', 'warn', 'block'].includes(report.budget.state),
            `unexpected budget state "${report.budget.state}"`,
        );
        assert.ok(report.budget.warnTokens >= 0 && report.budget.blockTokens >= 0);
    });

    test('every format is listed with its documented location and a citation, and none claims `loaded`', async () => {
        const report = await reportFor('copilot');
        const expected = BUILT_IN_ADAPTERS.reduce((total, adapter) => total + adapter.formats.length, 0);
        assert.strictEqual(report.formats.length, expected, 'every adapter format must appear in the report');

        for (const format of report.formats) {
            assert.ok(format.location.length > 0, `${format.formatId}: no documented location`);
            assert.ok(format.documented.length > 40, `${format.formatId}: documented semantics are too thin`);
            assert.ok(format.sourcesChecked.length > 0, `${format.formatId}: a claim without a citation is a rumour`);
            assert.ok(
                ['none', 'recursive', 'unknown'].includes(format.recursion),
                `${format.formatId}: unexpected recursion "${format.recursion}"`,
            );
            assert.notStrictEqual(format.verification, 'loaded', `${format.formatId} claims too much`);
        }
        assert.deepStrictEqual(report.sets.loaded, [], 'Phase 1 never claims a rule as loaded');
    });
});

suite('instructionsReport — nothing silently dropped', () => {
    test('every available rule is an entry, and the sets agree with the entries', async () => {
        const report = await reportFor('copilot');
        assert.ok(report.sets.available.length > 0, 'the fixture yields rules');
        assert.strictEqual(report.entries.length, report.sets.available.length);

        const applicable = report.entries.filter(entry => entry.included).map(entry => entry.instructionId);
        assert.deepStrictEqual(report.sets.applicable, applicable);

        for (const entry of report.entries) {
            assert.ok(entry.reason.length > 0, `${entry.instructionId} has no reason`);
            assert.ok(entry.verification.length > 0);
            assert.ok(entry.sources.length > 0, `${entry.instructionId} has no provenance`);
        }
    });

    test('an excluded rule is listed with `applyTo mismatch`, not hidden', async () => {
        // The Copilot fixture is the one that carries a conditional rule.
        const report = await reportFor('copilot', {
            fixture: 'copilot',
            context: { relativePath: 'docs/readme.md' },
        });
        const excluded = report.entries.filter(entry => !entry.included);
        assert.ok(excluded.length > 0, 'the mismatching context must exclude at least one rule');

        const mismatched = excluded.find(entry => entry.reason.startsWith('applyTo mismatch: '));
        assert.ok(mismatched, `no entry reported an applyTo mismatch; reasons: ${excluded.map(e => e.reason).join(' | ')}`);
        assert.ok(
            (mismatched!.appliesTo ?? []).includes('src/**/*.ts'),
            'the exclusion must name the glob(s) it evaluated',
        );

        // The multi-glob file is reported with both of its patterns.
        const multiGlob = report.entries.find(entry => entry.wording.includes('Keep test helpers'));
        assert.ok(multiGlob, 'the multi-glob rule must be available');
        assert.deepStrictEqual(multiGlob!.appliesTo, ['src/**/*.ts', 'test/**/*.ts']);
        assert.strictEqual(multiGlob!.included, false);

        // The same tree with a matching context includes it, so the exclusion is
        // about the context rather than about the rule.
        const matching = await reportFor('copilot', {
            fixture: 'copilot',
            context: { relativePath: 'src/app.ts' },
        });
        const sameRule = matching.entries.find(entry => entry.instructionId === mismatched!.instructionId);
        assert.ok(sameRule, 'the rule must still be available');
        assert.strictEqual(sameRule!.included, true);
        assert.match(sameRule!.reason, /^conditional: applyTo /);
    });

    test('the same rule in four files is one entry with four sources', async () => {
        const report = await reportFor('copilot');
        const shared = report.entries.filter(entry =>
            entry.wording.includes('Always run the full test suite before opening a pull request.'));
        assert.strictEqual(shared.length, 1, 'identical wordings must not be listed once per file');
        assert.strictEqual(shared[0].sources.length, 4, 'every carrying file must be provenance');
        assert.ok(
            shared[0].sources.some(source => source.file.startsWith('~/')),
            'the user-scope source must be reported relative to the home directory',
        );
    });
});

suite('instructionsReport — path rendering', () => {
    test('displayPath prefers the workspace, then the home directory, then an absolute path', () => {
        const workspace = path.join('C:', 'ws');
        const home = path.join('C:', 'home', 'me');
        assert.strictEqual(displayPath(path.join(workspace, 'a', 'b.md'), workspace, home), 'a/b.md');
        assert.strictEqual(displayPath(path.join(home, '.copilot', 'x.md'), workspace, home), '~/.copilot/x.md');
        assert.strictEqual(displayPath(path.join('D:', 'other', 'y.md'), workspace, home), 'D:/other/y.md');
    });

    test('no rule, file or provenance path is absolute', async () => {
        const report = await reportFor('copilot');
        const paths = [
            ...report.entries.map(entry => entry.sourceFile),
            ...report.entries.flatMap(entry => entry.sources.map(source => source.file)),
            ...report.files.map(file => file.file),
            ...report.rejected.map(rejection => rejection.file),
            ...report.unreadable.map(entry => entry.file),
        ];
        assert.ok(paths.length > 0, 'the fixture yields paths to check');
        for (const file of paths) {
            assert.ok(
                !path.isAbsolute(file) && !/^[A-Za-z]:[\\/]/.test(file),
                `"${file}" is an absolute path; the report is meant to be shareable`,
            );
        }
        assert.ok(
            paths.some(file => file.startsWith('~/')),
            'the user-scope file should be shown as `~/…`',
        );
    });
});

suite('instructionsReport — serialisation and text', () => {
    test('the JSON round-trips to the same document', async () => {
        const report = await reportFor('claude');
        const parsed = JSON.parse(serialiseInspectReport(report)) as InspectReport;
        assert.deepStrictEqual(parsed, report, 'the serialised report must lose nothing on the way back');
        assert.ok(serialiseInspectReport(report).endsWith('\n'), 'the file must end with a newline');
    });

    test('the output-channel text is derived from the report and names every section', async () => {
        const report = await reportFor('copilot');
        const text = renderInspectReportText(report);
        assert.strictEqual(text, renderInspectReportText(report), 'the text rendering must be deterministic');
        assert.match(text, /^Chat Wizard - effective instructions \(report v\d+\)/m);
        assert.match(text, /^harness: copilot$/m);
        assert.match(text, /^APPLICABLE \(\d+\)$/m);
        assert.match(text, /^EXCLUDED, WITH REASON \(\d+\)$/m);
        assert.match(text, /^FILES \(\d+\)$/m);
        assert.match(text, /^REJECTED LOCATIONS \(\d+\)$/m);
        assert.match(text, /^SOURCES CHECKED$/m);
        assert.ok(
            text.includes('Always run the full test suite before opening a pull request.'),
            'the channel text must show the rule wording a user can check',
        );
        // Rule rows (`- existing_<key> [scope/state] <file>:<start>-<end>`) show the
        // file relatively. The `workspace:` header deliberately names the absolute
        // root, and the "not inspected" notes quote documented example paths, so the
        // check is scoped to the rows that describe this workspace.
        const ruleRows = text.split('\n').filter(line => line.startsWith('- existing_'));
        assert.ok(ruleRows.length > 0, 'the channel text must list the rules');
        for (const row of ruleRows) {
            assert.ok(
                !/^- existing_\w+ \[[^\]]+\] [A-Za-z]:[\\/]/.test(row),
                `a rule row shows an absolute path: ${row}`,
            );
        }
        assert.ok(
            text.includes('.github/copilot-instructions.md'),
            'the workspace file must be shown relative to the workspace',
        );
    });
});
