// test/unit/instructionsValidator.budget.test.ts
//
// Phase 3 / P3-C: the budget evaluator.
//
// The two figures are deliberately different things and are tested as such: the
// token count is the repo's ±10% *estimate* (`src/utils/tokenizer.ts`), and `bytes`
// is exact. Both are measured on the document the formatter would actually write,
// so formatting overhead is inside the number rather than beside it.
//
// Thresholds are inclusive (>= warn / >= block), which is the same rule the Phase 1
// resolver uses; both sides of each boundary are asserted. Nothing here may ever
// truncate a rule — a blocked set is *reported*, with remedies, not cut.

import * as assert from 'assert';

import {
    renderInstructions,
    type FormatRule,
} from '../../src/instructions/formatter';
import {
    budgetFindings,
    evaluateBudget,
    validateInstructions,
    type BudgetOverride,
} from '../../src/instructions/validator';
import { countTokens } from '../../src/utils/tokenizer';

/** A string whose estimated token count is exactly `tokens`. */
function textWithTokens(tokens: number): string {
    return 'a'.repeat(tokens * 4 - 3);
}

/** The rules of a small but realistic set. */
const rules: readonly FormatRule[] = [
    { instructionId: 'r1', wording: 'Always write tests for new behaviour.', category: 'testing' },
    { instructionId: 'r2', wording: 'Prefer small, single-purpose modules.', category: 'modularity' },
    { instructionId: 'r3', wording: 'Never commit a failing build.', category: 'reliability' },
];

suite('instructionsValidator budget — thresholds and boundaries', () => {
    test('the estimate is the shared tokenizer, and bytes is exact on a known string', () => {
        assert.strictEqual(evaluateBudget({ rendered: 'abc', rules: [] }).estimatedTokens, countTokens('abc'));
        assert.strictEqual(evaluateBudget({ rendered: 'abc', rules: [] }).bytes, 3);
        // Multi-byte text: bytes counts UTF-8, the estimate counts characters.
        assert.strictEqual(evaluateBudget({ rendered: 'é', rules: [] }).bytes, 2);
        assert.strictEqual(evaluateBudget({ rendered: 'é', rules: [] }).estimatedTokens, countTokens('é'));
    });

    test('the documented defaults are the configured ones, and both figures are labelled', () => {
        const evaluation = evaluateBudget({ rendered: 'abc', rules: [] });
        assert.strictEqual(evaluation.warnTokens, 2000);
        assert.strictEqual(evaluation.blockTokens, 8000);
        assert.ok(evaluation.estimateLabel.startsWith('≈ tokens'));
        assert.strictEqual(evaluation.measuredOn, 'rendered');
    });

    test('2,001 estimated tokens warn and 8,001 block', () => {
        const warned = evaluateBudget({ rendered: textWithTokens(2001), rules: [] });
        assert.strictEqual(warned.estimatedTokens, 2001);
        assert.strictEqual(warned.state, 'warn');

        const blocked = evaluateBudget({ rendered: textWithTokens(8001), rules: [] });
        assert.strictEqual(blocked.estimatedTokens, 8001);
        assert.strictEqual(blocked.state, 'block');
    });

    test('both sides of each boundary behave (inclusive thresholds)', () => {
        const states = [
            { tokens: 1999, state: 'ok' },
            { tokens: 2000, state: 'warn' },
            { tokens: 7999, state: 'warn' },
            { tokens: 8000, state: 'block' },
        ] as const;
        for (const expected of states) {
            const evaluation = evaluateBudget({ rendered: textWithTokens(expected.tokens), rules: [] });
            assert.strictEqual(evaluation.estimatedTokens, expected.tokens);
            assert.strictEqual(evaluation.state, expected.state, `expected ${expected.state} at ${expected.tokens}`);
        }
    });

    test('changing warnTokens changes the finding immediately', () => {
        const rendered = textWithTokens(2500);
        assert.strictEqual(evaluateBudget({ rendered, rules: [] }).state, 'warn');
        assert.strictEqual(evaluateBudget({ rendered, rules: [], warnTokens: 3000 }).state, 'ok');
        assert.strictEqual(evaluateBudget({ rendered, rules: [], warnTokens: 1000, blockTokens: 2000 }).state, 'block');
    });

    test('an unusable threshold falls back to the default instead of disabling the check', () => {
        const evaluation = evaluateBudget({
            rendered: textWithTokens(2500),
            rules: [],
            warnTokens: -5,
            blockTokens: Number.NaN,
        });
        assert.strictEqual(evaluation.warnTokens, 2000);
        assert.strictEqual(evaluation.blockTokens, 8000);
        assert.strictEqual(evaluation.state, 'warn');
    });

    test('an empty set and a zero-token set are honestly zero', () => {
        const empty = evaluateBudget({ rendered: '', rules: [] });
        assert.strictEqual(empty.bytes, 0);
        assert.strictEqual(empty.estimatedTokens, 0);
        assert.strictEqual(empty.overheadBytes, 0);
        assert.strictEqual(empty.state, 'ok');
        assert.deepStrictEqual(empty.remedies, []);

        const noRulesButText = evaluateBudget({ rendered: '## Nothing here\n', rules: [] });
        assert.strictEqual(noRulesButText.ruleCount, 0);
        assert.strictEqual(noRulesButText.overheadBytes, noRulesButText.bytes);
    });
});

suite('instructionsValidator budget — measured on real rendered output', () => {
    test('formatting overhead is included, and equals what the renderer reports', () => {
        const formatted = renderInstructions({ rules, title: 'Team instructions', appliesTo: ['**/*.ts'] });
        const evaluation = evaluateBudget({
            rendered: formatted.markdown,
            rules: rules.map(rule => ({ instructionId: rule.instructionId, wording: rule.wording })),
        });

        assert.strictEqual(evaluation.bytes, formatted.bytes, 'bytes must describe the document');
        assert.strictEqual(evaluation.estimatedTokens, countTokens(formatted.markdown));
        assert.strictEqual(evaluation.overheadBytes, formatted.overhead, 'the two overhead figures are the same number');
        assert.ok(evaluation.overheadBytes > 0, 'headings, bullets and frontmatter are counted, not ignored');
        assert.strictEqual(evaluation.wordingBytes, formatted.wordingBytes);
        assert.strictEqual(evaluation.ruleCount, 3);
    });

    test('a renderer that adds overhead shows up in the token figure', () => {
        const plain = renderInstructions({ rules, target: 'plain' });
        const withHeadings = renderInstructions({ rules, target: 'copilot' });
        const plainBudget = evaluateBudget({ rendered: plain.markdown, rules: [] });
        const headingBudget = evaluateBudget({ rendered: withHeadings.markdown, rules: [] });
        assert.ok(headingBudget.bytes > plainBudget.bytes);
        assert.ok(headingBudget.estimatedTokens >= plainBudget.estimatedTokens);
    });

    test('an explicit override is used and recorded with its timestamp', () => {
        const override: BudgetOverride = {
            warnTokens: 100,
            blockTokens: 200,
            at: '2026-12-31T10:00:00.000Z',
            reason: 'the team accepted a larger set for this release',
        };
        const evaluation = evaluateBudget({
            rendered: textWithTokens(150),
            rules: [],
            warnTokens: 2000,
            blockTokens: 8000,
            override,
        });
        assert.strictEqual(evaluation.warnTokens, 100);
        assert.strictEqual(evaluation.blockTokens, 200);
        assert.strictEqual(evaluation.state, 'warn');
        assert.deepStrictEqual(evaluation.override, override);
        assert.strictEqual(evaluation.override?.at, '2026-12-31T10:00:00.000Z');
    });

    test('without an override the record is null, so nothing claims a decision was made', () => {
        assert.strictEqual(evaluateBudget({ rendered: 'abc', rules: [] }).override, null);
    });
});


suite('instructionsValidator budget — remedies, never truncation', () => {
    test('a blocked set proposes remedies and keeps every rule', () => {
        const longRules = [
            { instructionId: 'a', wording: 'Always write tests for new behaviour.'.repeat(4), category: 'testing' as const },
            { instructionId: 'b', wording: 'Prefer small, single-purpose modules.', category: 'modularity' as const },
            { instructionId: 'c', wording: 'prefer small single-purpose modules', category: 'modularity' as const },
        ];
        const formatted = renderInstructions({ rules: longRules });
        const evaluation = evaluateBudget({
            rendered: formatted.markdown,
            rules: longRules.map(rule => ({ instructionId: rule.instructionId, wording: rule.wording })),
            warnTokens: 1,
            blockTokens: 2,
        });

        assert.strictEqual(evaluation.state, 'block');
        assert.strictEqual(evaluation.ruleCount, 3, 'nothing was removed from the set');
        assert.ok(evaluation.remedies.length > 0, 'a blocked set must propose something concrete');
        const actions = evaluation.remedies.map(remedy => remedy.action);
        assert.ok(actions.includes('shorten'), 'the longest rule is worth shortening');
        assert.ok(actions.includes('remove-redundant'), 'the two near-identical rules are the cheapest saving');
        for (const remedy of evaluation.remedies) {
            assert.ok(remedy.detail.length > 10);
        }
    });

    test('an oversized set reports a warning or block finding, and says nothing was truncated', () => {
        const evaluation = evaluateBudget({ rendered: textWithTokens(2001), rules: [] });
        const [finding] = budgetFindings(evaluation, []);
        assert.ok(finding);
        assert.strictEqual(finding.kind, 'budget-warn');
        assert.strictEqual(finding.severity, 'warning');
        assert.ok(finding.explanation.includes('Nothing was truncated'));

        const blocked = evaluateBudget({ rendered: textWithTokens(8001), rules: [] });
        const [blockFinding] = budgetFindings(blocked, []);
        assert.strictEqual(blockFinding.kind, 'budget-block');
        assert.strictEqual(blockFinding.severity, 'blocked');
    });

    test('a set inside the budget produces no budget finding', () => {
        const evaluation = evaluateBudget({ rendered: 'abc', rules: [] });
        assert.deepStrictEqual(budgetFindings(evaluation, []), []);
    });

    test('the budget finding ranks the heaviest rules first so the UI can jump to them', () => {
        const heavy = [
            { instructionId: 'light', wording: 'Be kind.' },
            { instructionId: 'heavy', wording: `Always ${'x'.repeat(400)}` },
        ];
        const evaluation = evaluateBudget({ rendered: textWithTokens(2001), rules: heavy });
        const [finding] = budgetFindings(evaluation, heavy);
        assert.strictEqual(finding.instructionIds[0], 'heavy', 'the heaviest rule is named first');
        assert.strictEqual(finding.quotes[0].instructionId, 'heavy');
    });

    test('a budget is reported through the full report, next to the rule findings', async () => {
        const formatted = renderInstructions({ rules });
        const budget = evaluateBudget({
            rendered: formatted.markdown,
            rules: rules.map(rule => ({ instructionId: rule.instructionId, wording: rule.wording })),
            warnTokens: 1,
            blockTokens: 2,
        });
        const report = await validateInstructions({
            rules: rules.map(rule => ({
                instructionId: rule.instructionId,
                wording: rule.wording,
                category: rule.category,
            })),
            budget,
        });
        assert.ok(report.budget, 'the report carries the budget DTO');
        assert.strictEqual(report.budget?.state, 'block');
        assert.ok(report.findings.some(finding => finding.kind === 'budget-block'));
        assert.strictEqual(report.counts.blocked, 1);
        assert.strictEqual(report.rulesChecked, 3, 'a budget never changes the set');
    });
});

