/**
 * scripts/instructions-validate.ts
 *
 * Phase 3 deliverable: the manual walkthrough of the validator and the formatter,
 * automated and reproducible on any machine.
 *
 *   npx tsx scripts/instructions-validate.ts
 *
 * Five steps, each one a claim the phase has to prove rather than describe:
 *
 *   1. render a fixture set in three input orders → identical bytes and an
 *      identical finding order;
 *   2. `Always write tests` + `Never write tests for UI code` → a **contradiction**;
 *      swap the second for a qualified wording → a **conditional exception**;
 *   3. inflate the set past `warnTokens`, then past `blockTokens` → the severity
 *      changes, remedies are proposed, and no rule is truncated;
 *   4. a rule with a leading qualifier (`When working on the MCP server, …`)
 *      survives rendering verbatim and is not hoisted into a heading;
 *   5. remove the model (`complete: async () => null`) → the report says semantic
 *      adjudication is unavailable and the deterministic findings remain.
 *
 * Nothing here calls a model, writes a file, or imports `vscode`: it is the plain
 * Node proof the phase's exit criteria ask for. Exit code 1 on any failed step.
 */

import * as fs from 'fs';
import * as path from 'path';

import { createModelAdjudicator, SEMANTIC_ADJUDICATION_UNAVAILABLE } from '../src/instructions/adjudication';
import {
    parseRendered,
    renderInstructions,
    utf8Bytes,
    type FormatRule,
    type FormatterTarget,
} from '../src/instructions/formatter';
import {
    evaluateBudget,
    runDeterministicChecks,
    validateInstructions,
    type BudgetEvaluation,
    type ValidatableRule,
} from '../src/instructions/validator';
import { countTokens } from '../src/utils/tokenizer';

// ── Small reporting harness ────────────────────────────────────────────────────

const failures: string[] = [];
let checks = 0;

/** Records one assertion, printing PASS/FAIL and the evidence behind it. */
function check(step: string, claim: string, condition: boolean, evidence = ''): void {
    checks += 1;
    if (!condition) { failures.push(`${step}: ${claim}`); }
    const mark = condition ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${claim}${evidence === '' ? '' : ` — ${evidence}`}`);
}

/** A rule the validator can check. */
function rule(instructionId: string, wording: string, extra: Partial<ValidatableRule> = {}): ValidatableRule {
    return { instructionId, wording, ...extra };
}

/** A string whose estimated token count is exactly `tokens`. */
function textWithTokens(tokens: number): string {
    return 'a'.repeat(tokens * 4 - 3);
}

/** The committed golden fixture and its renders. */
const FIXTURE_DIR = path.join(__dirname, '..', 'test', 'fixtures', 'instructions', 'render');

interface GoldenFixture {
    title: string;
    appliesTo: string[];
    rules: FormatRule[];
}

function loadFixture(): GoldenFixture {
    return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'set.json'), 'utf8')) as GoldenFixture;
}

function loadGolden(name: string): string {
    return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8').replace(/\r\n/g, '\n');
}

/** The three input orders step 1 renders: as written, reversed, and rotated by two. */
function inputOrders(rules: readonly FormatRule[]): FormatRule[][] {
    return [
        [...rules],
        [...rules].reverse(),
        [...rules.slice(2), ...rules.slice(0, 2)],
    ];
}

/** The findings of a run as `kind:ids`, the unit step 1 compares. */
function findingOrder(report: { findings: readonly { kind: string; instructionIds: readonly string[] }[] }): string {
    return report.findings.map(finding => `${finding.kind}:${finding.instructionIds.join('+')}`).join(' | ');
}

/** The budget as one line of evidence. */
function budgetLine(budget: BudgetEvaluation): string {
    return `${budget.estimatedTokens} ${budget.estimateLabel} / ${budget.bytes} bytes / `
        + `warn ${budget.warnTokens} block ${budget.blockTokens} → ${budget.state}`;
}

/** The validation set used by steps 1, 3 and 5. */
const VALIDATION_SET: readonly ValidatableRule[] = [
    rule('instr_1', 'Always run the full test suite before opening a pull request.'),
    rule('instr_2', 'Prefer small, single-purpose modules.'),
    rule('instr_3', 'Always write tests'),
    rule('instr_4', 'Always write tests', { order: 1 }),
    rule('instr_5', 'Never write tests for UI code'),
    rule('instr_6', 'Prefer pnpm over npm.'),
];

/** Step 1: three input orders render identically and report findings in one order. */
async function stepDeterministicRender(): Promise<void> {
    console.log('\n1. render three times in three input orders');
    const fixture = loadFixture();
    const renders = inputOrders(fixture.rules).map(rules => renderInstructions({
        rules,
        target: 'copilot',
        title: fixture.title,
        appliesTo: fixture.appliesTo,
    }));

    check('1', 'three input orders produce byte-identical output',
        renders[0].markdown === renders[1].markdown && renders[1].markdown === renders[2].markdown,
        `${renders[0].bytes} bytes each`);
    check('1', 'the Copilot-style render equals its committed golden',
        renders[0].markdown === loadGolden('copilot.expected.md'));
    check('1', 'the Claude-style render equals its committed golden',
        renderInstructions({
            rules: fixture.rules,
            target: 'claude',
            title: fixture.title,
            appliesTo: fixture.appliesTo,
        }).markdown === loadGolden('claude.expected.md'));
    check('1', 'the round trip returns every wording unchanged',
        parseRendered(renders[0].markdown).rules.length === fixture.rules.length
        && parseRendered(renders[0].markdown).rules.every(parsed =>
            fixture.rules.some(source => source.wording === parsed.wording)),
        `${fixture.rules.length} rule(s)`);

    const budgets = renders.map(rendered => evaluateBudget({
        rendered: rendered.markdown,
        rules: fixture.rules.map(source => ({ instructionId: source.instructionId, wording: source.wording })),
    }));
    check('1', 'every input order measures the same budget',
        new Set(budgets.map(budget => `${budget.estimatedTokens}/${budget.bytes}`)).size === 1,
        budgetLine(budgets[0]));

    const orders = [VALIDATION_SET, [...VALIDATION_SET].reverse(), [...VALIDATION_SET.slice(1), VALIDATION_SET[0]]];
    const reports = await Promise.all(orders.map(rules => validateInstructions({ rules })));
    const order = new Set(reports.map(findingOrder));
    check('1', 'three input orders produce one finding order', order.size === 1,
        findingOrder(reports[0]) === '' ? '(no finding)' : findingOrder(reports[0]));
}


/** Step 2: contradiction first, conditional exception after the wording changes. */
function stepContradictionVersusException(): void {
    console.log('\n2. contradiction vs conditional exception');
    const contradiction = runDeterministicChecks([
        rule('c1', 'Always write tests'),
        rule('c2', 'Never write tests for UI code'),
    ]);
    check('2', 'the mandatory pair is reported as a contradiction',
        contradiction.findings.length === 1 && contradiction.findings[0].kind === 'contradiction'
        && contradiction.findings[0].severity === 'blocked',
        contradiction.findings.map(finding => `${finding.kind}/${finding.severity}`).join(', '));

    const exception = runDeterministicChecks([
        rule('c1', 'Always write tests'),
        rule('c3', 'Write tests for UI code except when the change is documentation-only'),
    ]);
    check('2', 'the qualified wording is a conditional exception, not a contradiction',
        exception.findings.length === 1 && exception.findings[0].kind === 'conditional-exception',
        exception.findings.map(finding => `${finding.kind}/${finding.severity}`).join(', '));
    check('2', 'the exception quotes the qualifier it rests on',
        (exception.findings[0]?.quotes ?? []).some(quote => quote.field === 'qualifier'),
        exception.findings[0]?.quotes.find(quote => quote.field === 'qualifier')?.text ?? '(none)');
}

/** Step 3: the two thresholds, the remedies, and the promise that nothing is cut. */
async function stepBudget(): Promise<void> {
    console.log('\n3. inflate past warnTokens, then past blockTokens');
    const budgetRules = VALIDATION_SET.map(entry => ({
        instructionId: entry.instructionId,
        wording: entry.wording,
    }));

    const warn = evaluateBudget({ rendered: textWithTokens(2001), rules: budgetRules });
    check('3', '2,001 estimated tokens warn', warn.state === 'warn', budgetLine(warn));

    const block = evaluateBudget({ rendered: textWithTokens(8001), rules: budgetRules });
    check('3', '8,001 estimated tokens block', block.state === 'block', budgetLine(block));

    const remedies = evaluateBudget({
        rendered: textWithTokens(8001),
        rules: [
            { instructionId: 'long', wording: `Always ${'x'.repeat(300)}` },
            { instructionId: 'dup1', wording: 'Prefer pnpm over npm.' },
            { instructionId: 'dup2', wording: 'prefer pnpm over npm' },
        ],
    });
    check('3', 'a blocked set proposes concrete remedies',
        remedies.remedies.length > 0 && remedies.remedies.every(remedy => remedy.detail.length > 10),
        remedies.remedies.map(remedy => remedy.action).join(', ') || '(none)');
    check('3', 'nothing is truncated: every rule is still counted',
        remedies.ruleCount === 3, `${remedies.ruleCount}/3 rules`);

    const report = await validateInstructions({
        rules: VALIDATION_SET,
        budget: evaluateBudget({ rendered: textWithTokens(8001), rules: budgetRules }),
    });
    check('3', 'the block reaches the report as a blocked finding',
        report.findings.some(finding => finding.kind === 'budget-block' && finding.severity === 'blocked'),
        `blocked: ${report.counts.blocked}`);
    check('3', 'the report still checks every rule', report.rulesChecked === VALIDATION_SET.length,
        `${report.rulesChecked} rules`);
}


/** Step 4: a leading qualifier is copied, never reorganised. */
function stepQualifierSurvives(): void {
    console.log('\n4. a leading qualifier survives rendering');
    const qualified = 'When working on the MCP server, keep tool descriptions short.';
    const rendered = renderInstructions({
        rules: [{ instructionId: 'q1', wording: qualified, category: 'process' }],
        target: 'copilot',
    });
    check('4', 'the qualifier is copied verbatim', rendered.markdown.includes(`- ${qualified}`),
        `${utf8Bytes(qualified)} bytes of wording`);
    check('4', 'the qualifier is not hoisted into a heading', !rendered.markdown.includes('## When working'),
        rendered.sections.map(section => `## ${section.heading}`).join(' '));
    check('4', 'the rendered rule parses back to the same words',
        parseRendered(rendered.markdown).rules[0]?.wording === qualified);
}

/** Step 5: no model. */
async function stepNoModel(): Promise<void> {
    console.log('\n5. remove the model and rerun');
    const rendered = textWithTokens(2001);
    const report = await validateInstructions({
        rules: VALIDATION_SET,
        budget: evaluateBudget({
            rendered,
            rules: VALIDATION_SET.map(entry => ({
                instructionId: entry.instructionId,
                wording: entry.wording,
            })),
        }),
        adjudicator: createModelAdjudicator({ complete: async () => null }),
    });
    check('5', 'the report says semantic adjudication is unavailable',
        report.adjudication.status === 'unavailable'
        && report.adjudication.note === SEMANTIC_ADJUDICATION_UNAVAILABLE,
        report.adjudication.note);
    check('5', 'deterministic findings remain',
        report.findings.length > 0 && report.counts.deterministic > 0,
        `${report.counts.deterministic} deterministic finding(s)`);
    check('5', 'no finding claims a model decided it', report.counts.llm === 0);
    check('5', 'the token figure is the shared estimator',
        report.budget?.estimatedTokens === countTokens(rendered),
        String(report.budget?.estimatedTokens));
}

/** Runs every step and reports the result. */
async function main(): Promise<void> {
    console.log('Chat Wizard — AI instructions: validator and formatter walkthrough (Phase 3)');
    await stepDeterministicRender();
    stepContradictionVersusException();
    await stepBudget();
    stepQualifierSurvives();
    await stepNoModel();

    console.log(`\n${checks - failures.length}/${checks} checks passed`);
    if (failures.length > 0) {
        console.log('failures:');
        for (const failure of failures) { console.log(`- ${failure}`); }
        process.exitCode = 1;
        return;
    }
    console.log('result: clean');
}

void main();

