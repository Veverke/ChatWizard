/**
 * test/unit/agents.encoding.test.ts
 *
 * The status and outcome encodings (work plan Phase 6, Appendix F): one entry
 * per value, distinct icons **and** shapes, theme-aware colours, and a dashed
 * neutral `unknown`. These are the tables the strip, the cards and the legend
 * all read, so a gap here is a gap in every surface.
 */

import * as assert from 'assert';
import {
    AGENT_OUTCOME_ENCODINGS,
    AGENT_OUTCOME_ORDER,
    agentOutcomeEncodingCss,
    outcomeEncoding,
} from '../../src/agents/agentOutcomeEncoding';
import {
    AGENT_STATUS_ENCODINGS,
    AGENT_STATUS_ORDER,
    agentStatusEncodingCss,
    statusEncoding,
} from '../../src/agents/agentStatusEncoding';
import { AgentOutcomeKind, AgentStatus } from '../../src/agents/types';

const STATUSES: readonly AgentStatus[] = ['queued', 'running', 'waiting-input', 'stuck', 'failed', 'completed', 'idle'];
const OUTCOMES: readonly AgentOutcomeKind[] = ['succeeded', 'partial', 'failed', 'unknown'];

suite('agent encodings — one table, one meaning', () => {
    test('exactly one entry per status (7) and per outcome (4)', () => {
        assert.deepStrictEqual(Object.keys(AGENT_STATUS_ENCODINGS).sort(), [...STATUSES].sort());
        assert.deepStrictEqual(Object.keys(AGENT_OUTCOME_ENCODINGS).sort(), [...OUTCOMES].sort());
        assert.deepStrictEqual([...AGENT_STATUS_ORDER].sort(), [...STATUSES].sort(),
            'the presentation order covers every status exactly once');
        assert.deepStrictEqual([...AGENT_OUTCOME_ORDER].sort(), [...OUTCOMES].sort(),
            'the presentation order covers every outcome exactly once');
        assert.strictEqual(new Set(AGENT_STATUS_ORDER).size, STATUSES.length);
        assert.strictEqual(new Set(AGENT_OUTCOME_ORDER).size, OUTCOMES.length);
    });

    test('every entry carries an icon, a shape, a label, an explanation and a theme colour', () => {
        for (const encoding of Object.values(AGENT_STATUS_ENCODINGS)) {
            assert.ok(encoding.icon.length > 0, `${encoding.label} needs an icon`);
            assert.ok(encoding.shape.length > 0, `${encoding.label} needs a shape`);
            assert.ok(encoding.chipLabel.length > 0, `${encoding.label} needs a chip label`);
            assert.ok(encoding.explanation.length > 12, `${encoding.label} needs a legend explanation`);
            assert.ok(encoding.className.startsWith('cw-status-'), `${encoding.label} needs its class`);
            assert.ok(encoding.colourVar.startsWith('var(--'), `${encoding.label} must use a theme variable`);
        }
        for (const encoding of Object.values(AGENT_OUTCOME_ENCODINGS)) {
            assert.ok(encoding.icon.length > 0);
            assert.ok(encoding.shape.length > 0);
            assert.ok(encoding.chipLabel.length > 0);
            assert.ok(encoding.explanation.length > 12, `${encoding.label} needs a legend explanation`);
            assert.ok(encoding.className.startsWith('cw-outcome-'));
            assert.ok(encoding.colourVar.startsWith('var(--'));
        }
    });

    test('icons AND shapes are unique, so the encoding survives greyscale and colour blindness', () => {
        const statusIcons = Object.values(AGENT_STATUS_ENCODINGS).map((encoding) => encoding.icon);
        const statusShapes = Object.values(AGENT_STATUS_ENCODINGS).map((encoding) => encoding.shape);
        assert.strictEqual(new Set(statusIcons).size, statusIcons.length, 'status icons must be unique');
        assert.strictEqual(new Set(statusShapes).size, statusShapes.length, 'status shapes must be unique');

        const outcomeIcons = Object.values(AGENT_OUTCOME_ENCODINGS).map((encoding) => encoding.icon);
        const outcomeShapes = Object.values(AGENT_OUTCOME_ENCODINGS).map((encoding) => encoding.shape);
        assert.strictEqual(new Set(outcomeIcons).size, outcomeIcons.length, 'outcome icons must be unique');
        assert.strictEqual(new Set(outcomeShapes).size, outcomeShapes.length, 'outcome shapes must be unique');

        // The four marks a reader must tell apart without colour.
        assert.strictEqual(AGENT_STATUS_ENCODINGS.running.icon, '●');
        assert.strictEqual(AGENT_STATUS_ENCODINGS.stuck.icon, '▲');
        assert.strictEqual(AGENT_STATUS_ENCODINGS.failed.icon, '✕');
        assert.strictEqual(AGENT_OUTCOME_ENCODINGS.unknown.icon, '?');
    });

    test('unknown is neutral and dashed — never green, never hidden', () => {
        const unknown = AGENT_OUTCOME_ENCODINGS.unknown;
        assert.strictEqual(unknown.dashed, true);
        assert.ok(!unknown.colourVar.includes('iconPassed'), 'unknown must not borrow the success colour');
        assert.strictEqual(AGENT_OUTCOME_ENCODINGS.succeeded.dashed, false);

        const css = agentOutcomeEncodingCss();
        assert.ok(css.includes('.cw-outcome-unknown { color: var(--cw-text-muted'));
        assert.ok(/\.cw-outcome-unknown \{[^}]*border-style: dashed;/.test(css),
            'the dashed treatment is part of the generated rule');
    });

    test('the generated CSS is the only place a status or outcome colour is declared', () => {
        const statusCss = agentStatusEncodingCss();
        for (const encoding of Object.values(AGENT_STATUS_ENCODINGS)) {
            assert.ok(statusCss.includes(`.${encoding.className} { color: ${encoding.colourVar}; }`),
                `${encoding.className} must be emitted from its entry`);
        }
        const outcomeCss = agentOutcomeEncodingCss();
        for (const encoding of Object.values(AGENT_OUTCOME_ENCODINGS)) {
            assert.ok(outcomeCss.includes(`.${encoding.className} {`), `${encoding.className} must be emitted`);
            assert.ok(outcomeCss.includes(encoding.colourVar));
        }
        const literalHex = /color:\s*#[0-9a-f]{3,6}/i.exec(`${statusCss}\n${outcomeCss}`);
        assert.strictEqual(literalHex, null, 'no generated rule may hard-code a hex colour');
    });

    test('the encoding depends on the value only — a demo row cannot recolour anything', () => {
        // Pure lookup by value: there is no execution in scope, so synthetic data
        // cannot change a colour, and a broken value degrades instead of throwing.
        assert.strictEqual(statusEncoding('running'), AGENT_STATUS_ENCODINGS.running);
        assert.strictEqual(statusEncoding('not-a-status'), AGENT_STATUS_ENCODINGS.idle);
        assert.strictEqual(statusEncoding(undefined), AGENT_STATUS_ENCODINGS.idle);
        assert.strictEqual(outcomeEncoding('partial'), AGENT_OUTCOME_ENCODINGS.partial);
        assert.strictEqual(outcomeEncoding('nope'), AGENT_OUTCOME_ENCODINGS.unknown);
        assert.strictEqual(outcomeEncoding(undefined), AGENT_OUTCOME_ENCODINGS.unknown);
    });
});
