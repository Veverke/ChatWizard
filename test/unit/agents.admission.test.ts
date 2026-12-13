/**
 * test/unit/agents.admission.test.ts
 *
 * The admission rule (§3.7) and the declared capability table.
 *
 * "A chat that only exchanged text is a conversation: it is not an execution,
 * never becomes a card" — so these tests are the feature, not paperwork. The
 * table test also makes an undecided source fail the suite, which is the only
 * way a new parser cannot silently inherit another source's agent-ness.
 */

import * as assert from 'assert';
import { admit, blocksHaveActionEvidence, mergeActionEvidence, messagesHaveActionEvidence } from '../../src/agents/agentAdmission';
import {
    AGENT_SOURCE_CAPABILITIES,
    AGENT_SOURCE_CAPABILITY_VERSION,
    SESSION_SOURCES,
    capabilityFor,
} from '../../src/agents/agentSourceCapabilities';
import { SourceCapability } from '../../src/agents/types';
import { SessionSource } from '../../src/types/index';
import { commandBlock, fileEditBlock, noticeBlock, textBlock, thinkingBlock, toolBlock } from '../fixtures/agents/agents';

function capability(overrides: Partial<SourceCapability>): SourceCapability {
    return { source: 'copilot', class: 'chat', grade: 'observed', namesDelegations: false, ...overrides };
}

function admitWith(overrides: Partial<SourceCapability>, hasActionBlock: boolean | undefined) {
    return admit({ hasActionBlock }, capability(overrides));
}

/**
 * Sources whose *parser* surfaces a delegated execution identity today. Empty:
 * Copilot's artifact names `agentId`/`parentId` but the parser drops them
 * (§3.7 / §9 item 13). A row may only declare `namesDelegations: true` once the
 * source is listed here, together with the parser test that proves the identity
 * survives into a `Session`.
 */
const PARSED_DELEGATION_IDENTITY: readonly SessionSource[] = [];

suite('agentAdmission — what counts as an agent run', () => {
    test('an unsupported source is never admitted, even when it acted', () => {
        assert.deepStrictEqual(admitWith({ class: 'unsupported' }, true), {
            admitted: false,
            basis: 'unsupported-source',
        });
    });

    test('run and task contexts are admitted on the context alone', () => {
        for (const sourceClass of ['run', 'task'] as const) {
            const result = admitWith({ class: sourceClass }, false);
            assert.strictEqual(result.admitted, true, `${sourceClass} is an execution context`);
            assert.strictEqual(result.basis, 'provider-context');
            assert.strictEqual(result.grade, 'observed');
        }
    });

    test('a chat that never acted is a conversation', () => {
        assert.deepStrictEqual(admitWith({}, false), { admitted: false, basis: 'conversation' });
        assert.deepStrictEqual(admitWith({}, undefined), { admitted: false, basis: 'conversation' });
    });

    test('a chat with at least one action is admitted on work evidence', () => {
        const result = admitWith({}, true);
        assert.strictEqual(result.admitted, true);
        assert.strictEqual(result.basis, 'work-evidence');
        assert.strictEqual(result.grade, 'observed');
    });

    test('the verdict cannot depend on the clock — the rule takes no time input', () => {
        const results = [0, 1, 2].map(() => admitWith({}, true));
        assert.deepStrictEqual(results[0], results[1]);
        assert.deepStrictEqual(results[1], results[2]);
    });

    test('a persisted true is never demoted by a re-parse (monotonic)', () => {
        assert.strictEqual(mergeActionEvidence(true, false), true);
        assert.strictEqual(mergeActionEvidence(true, true), true);
        assert.strictEqual(mergeActionEvidence(false, true), true);
        assert.strictEqual(mergeActionEvidence(undefined, true), true);
        assert.strictEqual(mergeActionEvidence(undefined, false), false);
    });
});


suite('agentAdmission — evidence extraction', () => {
    test('work evidence is a tool call, a command, a file edit or a planner step', () => {
        assert.strictEqual(blocksHaveActionEvidence([toolBlock()]), true);
        assert.strictEqual(blocksHaveActionEvidence([commandBlock('npm test')]), true);
        assert.strictEqual(blocksHaveActionEvidence([fileEditBlock('src/a.ts')]), true);
        assert.strictEqual(
            blocksHaveActionEvidence([noticeBlock('progress', '- [ ] step', { stepType: 'plan' })]),
            true
        );
    });

    test('prose, reasoning and UI notices are not work evidence', () => {
        assert.strictEqual(blocksHaveActionEvidence([textBlock('All done!')]), false);
        assert.strictEqual(blocksHaveActionEvidence([thinkingBlock()]), false);
        assert.strictEqual(blocksHaveActionEvidence([noticeBlock('confirmation', 'Allow this command?')]), false);
        assert.strictEqual(blocksHaveActionEvidence([]), false);
        assert.strictEqual(blocksHaveActionEvidence(undefined), false);
    });

    test('the flag is found in any assistant message, not just the last one', () => {
        assert.strictEqual(messagesHaveActionEvidence([
            { blocks: [textBlock('thinking about it')] },
            { blocks: [commandBlock('npm run build')] },
            { blocks: [textBlock('done')] },
        ]), true);
        assert.strictEqual(messagesHaveActionEvidence([{ blocks: [textBlock('hi')] }, {}]), false);
        assert.strictEqual(messagesHaveActionEvidence(undefined), false);
    });
});

suite('agentSourceCapabilities — one reviewed row per source', () => {
    test('every SessionSource has exactly one row, decided', () => {
        assert.ok(AGENT_SOURCE_CAPABILITY_VERSION.length > 0, 'the table is pinned to a parser generation');
        const rows = Object.values(AGENT_SOURCE_CAPABILITIES);
        assert.strictEqual(rows.length, SESSION_SOURCES.length, 'adding a source without a decision must fail');
        for (const source of SESSION_SOURCES) {
            const row = AGENT_SOURCE_CAPABILITIES[source];
            assert.ok(row, `${source} must have a capability row`);
            assert.strictEqual(row.source, source, `${source} row names the right source`);
            assert.ok(['run', 'task', 'chat', 'unsupported'].includes(row.class), `${source} has a class`);
            assert.ok(row.grade === 'observed' || row.grade === 'reconstructed', `${source} has a grade`);
        }
    });

    test('a delegation claim requires a parser that surfaces the identity', () => {
        for (const row of Object.values(AGENT_SOURCE_CAPABILITIES)) {
            if (!row.namesDelegations) { continue; }
            assert.ok(
                PARSED_DELEGATION_IDENTITY.includes(row.source),
                `${row.source} cannot claim delegation identity without a parser test`
            );
        }
    });

    test('an unknown source value degrades to unsupported instead of throwing', () => {
        const unknown = capabilityFor('not-a-source' as SessionSource);
        assert.strictEqual(unknown.class, 'unsupported');
    });
});
