// test/unit/instructionsValidator.test.ts
//
// Phase 3 / P3-A: the deterministic checks.
//
// The distinction this suite exists for is contradiction vs *conditional
// exception*, because conflating them is the fastest way to make the feature
// annoying: "always X" plus "never X" is a conflict the user has to settle, while
// "always X" plus "X except when Y" is two rules that can both be true.
//
// Also asserted: every finding names the rules and quotes the fragments it rests
// on; the same input produces the same finding *order*; an empty or single-rule set
// produces no rule-level finding at all; and no check ever removes a rule.

import * as assert from 'assert';

import { NEAR_DUPLICATE_THRESHOLD } from '../../src/instructions/ruleKey';
import {
    contentTokens,
    FINDING_KINDS,
    FINDING_SEVERITY,
    globsMayOverlap,
    isNegative,
    narrowingClause,
    operativePart,
    runDeterministicChecks,
    sortFindings,
    TOPIC_OVERLAP_THRESHOLD,
    topicOverlap,
    validateInstructions,
    type ValidatableRule,
    type ValidationFinding,
} from '../../src/instructions/validator';

/** A rule with only what the check needs. */
function rule(
    instructionId: string,
    wording: string,
    extra: Partial<ValidatableRule> = {},
): ValidatableRule {
    return { instructionId, wording, ...extra };
}

/** The findings of one run, as `kind:ids` strings, for readable assertions. */
function kinds(result: { findings: readonly ValidationFinding[] }): string[] {
    return result.findings.map(finding => `${finding.kind}:${finding.instructionIds.join('+')}`);
}

suite('instructionsValidator — exact and near duplicates', () => {
    test('the same wording with different case, spacing and punctuation is one exact duplicate', () => {
        const result = runDeterministicChecks([
            rule('a', 'Always run the full test suite.'),
            rule('b', '- always   run the FULL test suite'),
            rule('c', 'Always run the linter.'),
        ]);
        assert.deepStrictEqual(kinds(result), ['exact-duplicate:a+b']);

        const finding = result.findings[0];
        assert.strictEqual(finding.severity, 'warning');
        assert.strictEqual(finding.engine, 'deterministic');
        // The survivor keeps its own wording; nothing is rewritten.
        assert.strictEqual(finding.survivorId, 'a');
        assert.deepStrictEqual(
            finding.quotes.map(quote => quote.text),
            ['Always run the full test suite.', '- always   run the FULL test suite'],
        );
        assert.ok(finding.explanation.includes('Nothing is removed automatically'));
    });

    test('the survivor is the rule the registry saw first, not the first to load', () => {
        const result = runDeterministicChecks([
            rule('z', 'Prefer pnpm over npm.', { order: 9 }),
            rule('y', 'Prefer pnpm over npm.', { order: 2 }),
        ]);
        assert.strictEqual(result.findings[0].survivorId, 'y');
    });

    test('a near-duplicate is reported at its threshold and not above it', () => {
        const pair: readonly ValidatableRule[] = [
            rule('a', 'Always run the tests.'),
            rule('b', 'Always write tests before a release.'),
        ];

        // Measure the overlap first, so both sides of the boundary are exact.
        const probe = runDeterministicChecks(pair, { similarityThreshold: 0.01 });
        const measured = probe.findings.find(entry => entry.kind === 'near-duplicate');
        assert.ok(measured, 'expected a near-duplicate at a permissive threshold');
        const similarity = measured.similarity ?? 0;
        assert.ok(similarity > 0 && similarity < 1, `expected a fractional similarity, got ${similarity}`);

        const atThreshold = runDeterministicChecks(pair, { similarityThreshold: similarity });
        assert.ok(
            atThreshold.findings.some(entry => entry.kind === 'near-duplicate'),
            'a pair exactly at the threshold is reported (the comparison is inclusive)',
        );
        assert.ok(
            atThreshold.pairs.some(entry => entry.kind === 'near-duplicate'),
            'a near-duplicate is a candidate for adjudication',
        );

        const above = runDeterministicChecks(pair, { similarityThreshold: similarity + 0.05 });
        assert.deepStrictEqual(above.findings, [], 'nothing qualifies once the threshold is above the overlap');
    });

    test('two unrelated rules are neither duplicates nor near-duplicates', () => {
        const result = runDeterministicChecks([
            rule('a', 'Always run the tests.'),
            rule('b', 'Prefer small functions.'),
        ]);
        assert.deepStrictEqual(kinds(result), []);
    });

    test('the default threshold is the one the rest of the feature uses', () => {
        const result = runDeterministicChecks([
            rule('a', 'Always run the tests before opening a pull request.'),
            rule('b', 'Always run the linter before opening a pull request.'),
        ]);
        for (const finding of result.findings.filter(entry => entry.kind === 'near-duplicate')) {
            assert.ok((finding.similarity ?? 0) >= NEAR_DUPLICATE_THRESHOLD);
        }
    });
});

suite('instructionsValidator — contradictions vs conditional exceptions', () => {
    /**
     * The walkthrough's own pair (work plan, step 2). If this ever reports an
     * exception instead of a contradiction, the feature has started missing real
     * conflicts; if the qualified version reports a contradiction, it has started
     * inventing them.
     */
    test('"Always write tests" vs "Never write tests for UI code" is a contradiction', () => {
        const result = runDeterministicChecks([
            rule('r1', 'Always write tests'),
            rule('r2', 'Never write tests for UI code'),
        ]);
        assert.deepStrictEqual(kinds(result), ['contradiction:r1+r2']);

        const finding = result.findings[0];
        assert.strictEqual(finding.severity, 'blocked');
        assert.strictEqual(finding.severity, FINDING_SEVERITY.contradiction);
        assert.deepStrictEqual(
            finding.quotes.map(quote => quote.text),
            ['Always write tests', 'Never write tests for UI code'],
        );
        assert.deepStrictEqual(result.pairs.map(pair => pair.pairId), ['possible-contradiction:r1+r2']);
    });

    test('the qualified wording is a conditional exception, never a contradiction', () => {
        const result = runDeterministicChecks([
            rule('r1', 'Always write tests'),
            rule('r3', 'Write tests for UI code except when the change is documentation-only'),
        ]);
        assert.deepStrictEqual(kinds(result), ['conditional-exception:r1+r3']);
        assert.strictEqual(result.findings[0].severity, 'warning');
        assert.ok(
            result.findings[0].quotes.some(quote => quote.field === 'qualifier'),
            'the exception has to quote the qualifier it rests on',
        );
        assert.deepStrictEqual(result.pairs, [], 'an exception is not a contradiction to adjudicate');
    });

    test('"unless", "only when" and a trailing "when" clause all count as qualifiers', () => {
        for (const qualified of [
            'Write tests for UI code unless the change is documentation-only',
            'Write tests for UI code only when the change is behavioural',
            'Write tests for UI code when the change is behavioural',
        ]) {
            const result = runDeterministicChecks([rule('r1', 'Always write tests'), rule('r2', qualified)]);
            assert.deepStrictEqual(
                kinds(result),
                ['conditional-exception:r1+r2'],
                `expected a conditional exception for: ${qualified}`,
            );
        }
    });

    test('"never skip the tests" is affirmative, so it does not contradict "always run the tests"', () => {
        assert.strictEqual(isNegative('Never skip the tests'), false);
        assert.strictEqual(isNegative('Never run the tests'), true);
        assert.strictEqual(isNegative('Run the tests'), false);

        const result = runDeterministicChecks([
            rule('a', 'Always run the tests.'),
            rule('b', 'Never skip the tests.'),
        ]);
        assert.ok(
            !result.findings.some(finding => finding.kind === 'contradiction'),
            'double negation must not be read as a conflict',
        );
    });

    test('a qualifier is preserved verbatim when the operative part is cut out', () => {
        const wording = 'Always write tests except when the change is documentation-only';
        assert.strictEqual(narrowingClause(wording), 'except when the change is documentation-only');
        assert.strictEqual(operativePart(wording), 'Always write tests');
        assert.strictEqual(narrowingClause('Prefer small functions.'), undefined);
    });
});

suite('instructionsValidator — scope and applicability', () => {
    test('opposite obligations for overlapping globs are a scope conflict, not a contradiction', () => {
        const result = runDeterministicChecks([
            rule('s1', 'Always use tabs for indentation.', { conditions: { appliesTo: ['src/**'] } }),
            rule('s2', 'Never use tabs for indentation.', { conditions: { appliesTo: ['src/**/*.ts'] } }),
        ]);
        assert.deepStrictEqual(kinds(result), ['scope-conflict:s1+s2']);
        const finding = result.findings[0];
        assert.strictEqual(finding.severity, 'warning');
        assert.ok(finding.quotes.some(quote => quote.field === 'appliesTo'));
    });

    test('opposite obligations for files that never overlap are not a conflict at all', () => {
        const result = runDeterministicChecks([
            rule('s1', 'Always use tabs for indentation.', { conditions: { appliesTo: ['src/**'] } }),
            rule('s2', 'Never use tabs for indentation.', { conditions: { appliesTo: ['docs/**'] } }),
        ]);
        assert.deepStrictEqual(kinds(result), [], 'a deliberately scoped pair is not a duplicate either');
    });

    test('glob overlap is conservative: equal, whole-tree and prefix globs overlap; siblings do not', () => {
        assert.strictEqual(globsMayOverlap(['src/**'], ['src/**']), true);
        assert.strictEqual(globsMayOverlap(['**'], ['docs/**']), true);
        assert.strictEqual(globsMayOverlap(['src/**'], ['src/api/**/*.ts']), true);
        assert.strictEqual(globsMayOverlap(['src/**'], ['docs/**']), false);
        assert.strictEqual(globsMayOverlap([], ['src/**']), false);
    });

    test('topic overlap is containment of the shorter rule, not a symmetric measure', () => {
        assert.strictEqual(
            topicOverlap(contentTokens('Always write tests'), contentTokens('Never write tests for UI code')),
            1,
        );
        assert.ok(
            topicOverlap(contentTokens('Always run the tests'), contentTokens('Always write tests'))
            < TOPIC_OVERLAP_THRESHOLD,
        );
        assert.strictEqual(topicOverlap(new Set(), contentTokens('Anything')), 0);
    });
});


suite('instructionsValidator — findings carried from Phase 2', () => {
    const ruleWithEvidence: ValidatableRule = rule('e1', 'Prefer pnpm over npm.', {
        partialEvidence: true,
        evidence: [
            { sessionId: 's1', messageIndex: 2, role: 'user', quote: 'prefer pnpm', sessionTruncated: true },
            { sessionId: 's2', messageIndex: 4, role: 'user', stale: true, staleReason: 'the session was re-parsed' },
        ],
        safety: [{ kind: 'command', rule: 'curl', found: 'curl' }],
    });

    test('safety findings surface as blocked, quoting the Phase 2 match', () => {
        const result = runDeterministicChecks([ruleWithEvidence]);
        const finding = result.findings.find(entry => entry.kind === 'safety-lint');
        assert.ok(finding, 'expected a safety finding');
        assert.strictEqual(finding.severity, 'blocked');
        assert.deepStrictEqual(finding.quotes.map(quote => quote.text), ['curl: curl']);
        assert.ok(finding.explanation.includes('distinct confirmation'));
    });

    test('truncated evidence is partial evidence, and stale evidence loses its quote', () => {
        const result = runDeterministicChecks([ruleWithEvidence]);
        assert.deepStrictEqual(
            result.findings.map(finding => finding.kind).sort(),
            ['partial-evidence', 'quote-missing', 'safety-lint'],
        );

        const missing = result.findings.find(finding => finding.kind === 'quote-missing');
        assert.ok(missing, 'expected the stale ref to be reported');
        assert.ok(missing.quotes.some(quote => quote.text.includes('re-parsed')));
        assert.ok(missing.explanation.includes('never dropped'));
    });

    test('a rule with nothing wrong produces no finding at all', () => {
        const result = runDeterministicChecks([rule('c1', 'Prefer small functions.')]);
        assert.deepStrictEqual(result.findings, []);
    });
});

suite('instructionsValidator — determinism, shape and the no-model report', () => {
    test('an empty set and a single rule produce no rule-level finding', () => {
        assert.deepStrictEqual(runDeterministicChecks([]).findings, []);
        assert.deepStrictEqual(runDeterministicChecks([rule('only', 'Always write tests.')]).findings, []);
        assert.ok(runDeterministicChecks([]).notes.some(note => note.includes('no rules to check')));
    });

    test('a duplicate-heavy set reports one finding per group, not one per pair', () => {
        const result = runDeterministicChecks([
            rule('a', 'Always write tests.'),
            rule('b', 'always write tests'),
            rule('c', 'Always write tests'),
        ]);
        const duplicates = result.findings.filter(finding => finding.kind === 'exact-duplicate');
        assert.strictEqual(duplicates.length, 1);
        assert.deepStrictEqual(duplicates[0].instructionIds, ['a', 'b', 'c']);
    });

    test('the same set in a different input order produces the same findings in the same order', () => {
        const rules: ValidatableRule[] = [
            rule('r1', 'Always write tests'),
            rule('r2', 'Never write tests for UI code'),
            rule('r3', 'Always run the full test suite.'),
            rule('r4', 'Always run the tests.'),
            rule('r5', 'Prefer pnpm over npm.'),
        ];
        const forward = runDeterministicChecks(rules);
        const backward = runDeterministicChecks([...rules].reverse());
        assert.deepStrictEqual(kinds(backward), kinds(forward));
        assert.deepStrictEqual(backward, forward);
    });
});


suite('instructionsValidator — report counts and the deployment gate', () => {
    test('every finding carries the frozen shape and names its rules', () => {
        const result = runDeterministicChecks([
            rule('r1', 'Always write tests'),
            rule('r2', 'Never write tests'),
        ]);
        assert.ok(result.findings.length > 0);
        for (const finding of result.findings) {
            assert.ok(FINDING_KINDS.includes(finding.kind));
            assert.ok(finding.instructionIds.length > 0, 'a rule finding must name the rules involved');
            assert.ok(finding.explanation.length > 20, 'a finding must explain itself');
            assert.ok(finding.quotes.length > 0, 'a finding must quote what it rests on');
            assert.strictEqual(finding.severity, FINDING_SEVERITY[finding.kind]);
            for (const quote of finding.quotes) {
                assert.ok(finding.instructionIds.includes(quote.instructionId));
                assert.ok(quote.text.length > 0);
            }
        }
    });

    test('a duplicate instruction id is noted, not silently double-checked', () => {
        const result = runDeterministicChecks([
            rule('same', 'Always write tests.'),
            rule('same', 'Never write tests.'),
        ]);
        assert.ok(result.notes.some(note => note.includes('supplied more than once')));
        assert.deepStrictEqual(result.findings, []);
    });

    test('sortFindings puts blocked findings first and is order-independent', () => {
        const findings: ValidationFinding[] = [
            { id: 'near-duplicate:a+b', kind: 'near-duplicate', severity: 'warning', engine: 'deterministic', instructionIds: ['a', 'b'], explanation: 'x', quotes: [] },
            { id: 'contradiction:c+d', kind: 'contradiction', severity: 'blocked', engine: 'deterministic', instructionIds: ['c', 'd'], explanation: 'x', quotes: [] },
            { id: 'exact-duplicate:a+c', kind: 'exact-duplicate', severity: 'warning', engine: 'deterministic', instructionIds: ['a', 'c'], explanation: 'x', quotes: [] },
        ];
        assert.deepStrictEqual(
            sortFindings(findings).map(finding => finding.kind),
            ['contradiction', 'exact-duplicate', 'near-duplicate'],
        );
        assert.deepStrictEqual(
            sortFindings([...findings].reverse()).map(finding => finding.id),
            sortFindings(findings).map(finding => finding.id),
        );
    });

    test('no adjudicator means deterministic-only findings, said out loud', async () => {
        const report = await validateInstructions({
            rules: [
                rule('r1', 'Always write tests'),
                rule('r2', 'Never write tests for UI code'),
                rule('r3', 'Prefer pnpm over npm.'),
            ],
        });
        assert.strictEqual(report.adjudication.status, 'unavailable');
        assert.ok(report.adjudication.note.includes('semantic adjudication unavailable'));
        assert.deepStrictEqual(report.findings.map(finding => finding.kind), ['contradiction']);
        assert.strictEqual(report.counts.blocked, 1);
        assert.strictEqual(report.counts.deterministic, 1);
        assert.strictEqual(report.counts.llm, 0);
        assert.strictEqual(report.rulesChecked, 3);
        assert.deepStrictEqual(report.cleanInstructionIds, ['r3']);
        assert.strictEqual(report.budget, null);
        assert.ok(report.notes.some(note => note.includes('no budget was supplied')));
    });

    test('a blocked finding is reported as a deployment gate', async () => {
        const report = await validateInstructions({
            rules: [rule('r1', 'Always write tests'), rule('r2', 'Never write tests')],
        });
        assert.ok(report.notes.some(note => note.includes('blocking finding(s)')));
        assert.strictEqual(report.findings[0].severity, 'blocked');
    });

    test('an empty set reports nothing blocked and no rules checked', async () => {
        const report = await validateInstructions({ rules: [] });
        assert.deepStrictEqual(report.findings, []);
        assert.strictEqual(report.rulesChecked, 0);
        assert.deepStrictEqual(report.cleanInstructionIds, []);
        assert.ok(report.notes.some(note => note.includes('no blocking finding')));
    });
});

