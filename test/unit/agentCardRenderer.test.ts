/**
 * test/unit/agentCardRenderer.test.ts
 *
 * The card contract (work plan Phase 5, Appendix F): one component with two
 * emphases, the documented density survival, the honesty rules for a
 * `reconstructed` execution, inert escaping and the accessibility facts.
 */

import * as assert from 'assert';
import {
    AGENT_MODE_LABELS,
    AGENT_OUTCOME_VISUALS,
    AGENT_STATUS_VISUALS,
    completedFieldSet,
    densityForWidth,
    displayOutcome,
    displayStatus,
    formatDuration,
    formatTokenCount,
    liveFieldSet,
    maxCardsOf,
    renderCard,
    renderGrid,
} from '../../src/agents/agentCardRenderer';
import { DEMO_ID_PREFIX } from '../../src/agents/sources/demoAgentSource';
import { AgentExecution, AgentStatus } from '../../src/agents/types';
import { NOW, executionBatch, makeExecution, minutesAgo } from '../fixtures/agents/agents';

const NOW_DATE = new Date(NOW);
const STATUSES: readonly AgentStatus[] = ['queued', 'running', 'waiting-input', 'stuck', 'failed', 'completed', 'idle'];

/** A finished execution whose outcome is fully evidenced (duration 1h 04m). */
function finished(overrides: Partial<AgentExecution> = {}) {
    return makeExecution({
        status: 'completed',
        statusBasis: 'activity-recency',
        outcome: { kind: 'succeeded', basis: 'terminal-record', confidence: 'high' },
        startedAt: minutesAgo(124),
        endedAt: minutesAgo(60),
        lastActivityAt: minutesAgo(60),
        progress: { percent: 100, basis: 'native-planner', confidence: 'high' },
        ...overrides,
    });
}

function count(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
}

suite('agentCardRenderer — presentation tables', () => {
    test('every status and every outcome has exactly one presentation entry', () => {
        assert.deepStrictEqual(Object.keys(AGENT_STATUS_VISUALS).sort(), [...STATUSES].sort());
        assert.deepStrictEqual(Object.keys(AGENT_OUTCOME_VISUALS).sort(), ['failed', 'partial', 'succeeded', 'unknown']);
        for (const visual of Object.values(AGENT_STATUS_VISUALS)) {
            assert.ok(visual.icon.length > 0, `${visual.label} needs an icon`);
            assert.ok(visual.shape.length > 0, `${visual.label} needs a shape`);
        }
        assert.strictEqual(new Set(Object.values(AGENT_OUTCOME_VISUALS).map((v) => v.icon)).size, 4,
            'outcome icons must be unique');
    });

    test('densityForWidth implements the four documented boundaries', () => {
        assert.strictEqual(densityForWidth(220), 'xl');
        assert.strictEqual(densityForWidth(400), 'xl');
        assert.strictEqual(densityForWidth(219), 'l');
        assert.strictEqual(densityForWidth(180), 'l');
        assert.strictEqual(densityForWidth(179), 'm');
        assert.strictEqual(densityForWidth(140), 'm');
        assert.strictEqual(densityForWidth(139), 's');
        assert.strictEqual(densityForWidth(0), 's');
        assert.strictEqual(densityForWidth(Number.NaN), 'l', 'an unmeasured width keeps the default tier');
    });

    test('formatDuration produces the documented shapes and never a negative duration', () => {
        assert.strictEqual(formatDuration(7 * 60_000), '7m');
        assert.strictEqual(formatDuration(64 * 60_000), '1h 04m');
        assert.strictEqual(formatDuration(2 * 24 * 60 * 60_000), '2d');
        assert.strictEqual(formatDuration(45_000), '45s');
        assert.strictEqual(formatDuration(-90_000), '0s', 'clock skew never renders a negative duration');
        assert.strictEqual(formatDuration(Number.NaN), '0s');
    });

    test('formatTokenCount keeps exact numbers', () => {
        assert.strictEqual(formatTokenCount(1_234), '1,234');
        assert.strictEqual(formatTokenCount(0), '0');
        assert.strictEqual(formatTokenCount(Number.NaN), '0');
    });

    test('maxCardsOf clamps a settings value instead of trusting it', () => {
        assert.strictEqual(maxCardsOf(5), 5);
        assert.strictEqual(maxCardsOf(0), 500);
        assert.strictEqual(maxCardsOf(-3), 500);
        assert.strictEqual(maxCardsOf('nope'), 500);
        assert.strictEqual(maxCardsOf(2.7), 2);
    });
});

suite('agentCardRenderer — Live emphasis', () => {
    test('every status renders its own icon, class and label (never a colour-only cue)', () => {
        for (const status of STATUSES) {
            const html = renderCard(makeExecution({ status }), 'l', 'live', NOW_DATE);
            const visual = AGENT_STATUS_VISUALS[status];
            assert.ok(html.includes(visual.className), `${status} must carry ${visual.className}`);
            assert.ok(html.includes(visual.icon), `${status} must carry its glyph`);
            assert.ok(html.includes(`data-status="${status}"`));
            assert.ok(html.includes(visual.label), `${status} must be named for screen readers`);
        }
    });

    test('unknown progress renders an ellipsis and no arc fill — never a fake 0 %', () => {
        const html = renderCard(
            makeExecution({ progress: { percent: null, basis: 'unknown', confidence: 'low' } }),
            'l', 'live', NOW_DATE,
        );
        assert.ok(html.includes('cw-progress-unknown'));
        assert.ok(html.includes('…'));
        assert.strictEqual(count(html, 'cw-arc-fill'), 0, 'no arc is drawn for unknown progress');
        assert.ok(!html.includes('0%'));
    });

    test('heuristic progress is hatched and prefixed with ~', () => {
        const html = renderCard(
            makeExecution({ progress: { percent: 72, basis: 'phase-heuristic', confidence: 'low' } }),
            'l', 'live', NOW_DATE,
        );
        assert.ok(html.includes('cw-progress-heuristic'));
        assert.ok(html.includes('~72%'));
        assert.ok(html.includes('cw-arc-fill'));
    });

    test('native progress carries no ~ and no hatch', () => {
        const html = renderCard(
            makeExecution({ progress: { percent: 60, basis: 'native-planner', confidence: 'high' } }),
            'l', 'live', NOW_DATE,
        );
        assert.ok(!html.includes('cw-progress-heuristic'));
        assert.ok(html.includes('60%'));
        assert.ok(!html.includes('~60%'));
    });

    test('each token level maps to its own meter class', () => {
        for (const level of ['green', 'amber', 'red'] as const) {
            const html = renderCard(
                makeExecution({ tokens: { input: 10, output: 5, total: 15, level, estimated: false } }),
                'l', 'live', NOW_DATE,
            );
            assert.ok(html.includes(`cw-token-${level}`), `${level} must be visually distinct`);
        }
    });

    test('the elapsed badge is measured from the injected clock', () => {
        const html = renderCard(makeExecution({ startedAt: minutesAgo(12) }), 'l', 'live', NOW_DATE);
        assert.ok(html.includes('data-region="elapsed"'));
        assert.ok(html.includes('12m'));
    });

    test('a goal containing markup is inert, and a quote cannot break the title', () => {
        const goal = '<script>alert(1)</script> "quoted" & co';
        const html = renderCard(makeExecution({ goal }), 'l', 'live', NOW_DATE);

        assert.ok(!html.includes('<script>'), 'the goal must never become markup');
        assert.ok(html.includes('&lt;script&gt;'));
        assert.ok(html.includes('&quot;quoted&quot;'));
        assert.ok(html.includes('&amp; co'));
    });

    test('demo executions carry the DEMO badge', () => {
        const html = renderCard(
            makeExecution({ executionId: `${DEMO_ID_PREFIX}live-1`, isDemo: true }), 'l', 'live', NOW_DATE,
        );
        assert.ok(html.includes('cw-badge-demo'));
        assert.ok(html.includes('DEMO'));
        assert.ok(html.includes('demo data'), 'the accessible name says so too');
        assert.ok(!renderCard(makeExecution({ isDemo: false }), 'l', 'live', NOW_DATE).includes('DEMO'));
    });

    test('the tooltip carries goal, status basis, model and parent session', () => {
        const execution = makeExecution({
            goal: 'Refactor the parser',
            parentSessionId: 'session-42',
            model: 'claude-sonnet-4.5',
            status: 'stuck',
            statusBasis: 'in-flight-tool',
            statusConfidence: 'high',
        });
        const html = renderCard(execution, 'l', 'live', NOW_DATE);

        assert.ok(html.includes('title="Goal: Refactor the parser'));
        assert.ok(html.includes('Status: Stuck (in-flight tool, high confidence)'));
        assert.ok(html.includes('Model: claude-sonnet-4.5'));
        assert.ok(html.includes('Session: session-42'));
        assert.ok(!html.includes('<button'), 'a tooltip never carries controls');
    });

    test('the density tiers hide exactly the documented elements', () => {
        const xl = renderCard(makeExecution(), 'xl', 'live', NOW_DATE);
        const l = renderCard(makeExecution(), 'l', 'live', NOW_DATE);
        const m = renderCard(makeExecution(), 'm', 'live', NOW_DATE);
        const s = renderCard(makeExecution(), 's', 'live', NOW_DATE);

        for (const html of [xl, l, m, s]) {
            assert.ok(html.includes('data-region="status"'));
            assert.ok(html.includes('data-region="progress"'));
            assert.ok(html.includes('data-region="elapsed"'));
            assert.ok(html.includes('cw-token-green'));
        }
        assert.ok(xl.includes('cw-goal-2') && l.includes('cw-goal-2'));
        assert.ok(m.includes('cw-goal-1') && !m.includes('cw-goal-2'));
        assert.ok(!s.includes('cw-goal'), 'the smallest tier keeps the goal in the tooltip only');

        assert.ok(xl.includes('cw-spark') && l.includes('cw-spark') && m.includes('cw-spark'));
        assert.ok(!s.includes('cw-spark'), 'the sparkline drops at s');
        assert.ok(xl.includes('cw-meter-value') && l.includes('cw-meter-value'));
        assert.ok(!m.includes('cw-meter-value') && !s.includes('cw-meter-value'), 'm/s keep the bar only');
    });
});

suite('agentCardRenderer — Completed emphasis', () => {
    test('the outcome badge is rendered per kind, with unknown visibly neutral', () => {
        const cases: Array<[AgentExecution['outcome'], string]> = [
            [{ kind: 'succeeded', basis: 'terminal-record', confidence: 'high' }, 'cw-outcome-succeeded'],
            [{ kind: 'partial', basis: 'final-message', confidence: 'low' }, 'cw-outcome-partial'],
            [{ kind: 'failed', basis: 'tool-error', confidence: 'high' }, 'cw-outcome-failed'],
            [{ kind: 'unknown', basis: 'none', confidence: 'low' }, 'cw-outcome-unknown'],
        ];
        for (const [outcome, className] of cases) {
            const html = renderCard(finished({ outcome }), 'l', 'completed', NOW_DATE);
            assert.ok(html.includes(className), `${outcome.kind} must render ${className}`);
            assert.ok(html.includes(`data-outcome="${outcome.kind}"`));
        }
        const unknown = renderCard(finished({ outcome: { kind: 'unknown', basis: 'none', confidence: 'low' } }),
            'l', 'completed', NOW_DATE);
        assert.ok(!unknown.includes('cw-outcome-succeeded'), 'unknown is never green');
        assert.ok(unknown.includes('Unknown'));
    });

    test('duration, end timestamp and total tokens are present', () => {
        const html = renderCard(finished(), 'xl', 'completed', NOW_DATE);
        assert.ok(html.includes('1h 04m'), 'duration comes from endedAt - startedAt');
        assert.ok(html.includes('data-region="elapsed"'));
        assert.ok(html.includes('2,000'));
        assert.ok(html.includes('cw-ended'), 'the end timestamp survives the wide tiers');
    });

    test('the result excerpt is rendered, and absent when the artifact had none', () => {
        const withSummary = renderCard(finished({
            outcome: { kind: 'succeeded', basis: 'terminal-record', confidence: 'high', summary: 'All tests pass' },
        }), 'l', 'completed', NOW_DATE);
        assert.ok(withSummary.includes('cw-result'));
        assert.ok(withSummary.includes('All tests pass'));

        const withoutSummary = renderCard(finished({
            outcome: { kind: 'succeeded', basis: 'terminal-record', confidence: 'high' },
        }), 'l', 'completed', NOW_DATE);
        assert.ok(!withoutSummary.includes('cw-result'), 'no summary means no empty pill');
    });

    test('the files chip counts files without putting paths in the DOM', () => {
        const html = renderCard(finished({ filesTouched: ['src/a.ts', 'src/b.ts', 'src/c.ts'] }), 'xl', 'completed', NOW_DATE);
        assert.ok(html.includes('cw-chip-files'));
        assert.ok(html.includes('3 files'));
        assert.ok(!html.includes('src/a.ts'), 'paths never reach the DOM');
        assert.ok(!renderCard(finished(), 'xl', 'completed', NOW_DATE).includes('cw-chip-files'));
    });

    test('an acknowledged execution shows its chip', () => {
        const html = renderCard(finished({ acknowledged: true }), 'l', 'completed', NOW_DATE);
        assert.ok(html.includes('cw-chip-ack'));
        assert.ok(html.includes('acknowledged'));
        assert.ok(!renderCard(finished(), 'l', 'completed', NOW_DATE).includes('cw-chip-ack'));
    });

    test('the Completed tiers drop the excerpt and files first', () => {
        const overrides = {
            filesTouched: ['src/a.ts'],
            outcome: { kind: 'partial' as const, basis: 'final-message' as const, confidence: 'low' as const, summary: 'Half done' },
        };
        const xl = renderCard(finished(overrides), 'xl', 'completed', NOW_DATE);
        const m = renderCard(finished(overrides), 'm', 'completed', NOW_DATE);
        const s = renderCard(finished(overrides), 's', 'completed', NOW_DATE);

        assert.ok(xl.includes('cw-result') && xl.includes('cw-chip-files'));
        assert.ok(!m.includes('cw-result') && !m.includes('cw-chip-files'));
        assert.ok(!s.includes('cw-result') && !s.includes('cw-chip-files'));
        assert.ok(s.includes('cw-outcome-partial'));
        assert.ok(s.includes('1h 04m'));
        assert.ok(!s.includes('cw-ended'), 'the end time drops at s');
        assert.ok(m.includes('cw-ended'));
        assert.ok(xl.includes('cw-ended'));
    });
});


suite('agentCardRenderer — mode differences and honesty', () => {
    test('the same terminal execution differs between Live and Completed only by emphasis', () => {
        const execution = finished();
        const live = renderCard(execution, 'l', 'live', NOW_DATE);
        const completed = renderCard(execution, 'l', 'completed', NOW_DATE);

        assert.ok(live.includes('data-region="progress"'));
        assert.ok(live.includes('cw-status-completed'));
        assert.ok(!live.includes('cw-outcome'));
        assert.ok(completed.includes('cw-outcome-succeeded'));
        assert.ok(!completed.includes('data-region="progress"'));

        for (const html of [live, completed]) {
            assert.ok(html.includes(`data-card-id="${execution.executionId}"`));
            assert.ok(html.includes('cw-token-green'));
            assert.ok(html.includes(`data-session-id="${execution.parentSessionId}"`));
        }
    });

    test('mode "all" renders a terminal execution with the Completed emphasis and an open one as Live', () => {
        const done = renderCard(finished(), 'l', 'all', NOW_DATE);
        const open = renderCard(makeExecution(), 'l', 'all', NOW_DATE);

        assert.ok(done.includes('cw-agent-card-completed'));
        assert.ok(done.includes('cw-outcome-succeeded'));
        assert.ok(open.includes('cw-agent-card-live'));
        assert.ok(open.includes('data-region="progress"'));
    });

    test('a reconstructed execution never says "running" — it reads "recently active"', () => {
        const execution = makeExecution({ evidenceGrade: 'reconstructed', status: 'running', statusConfidence: 'low' });
        assert.strictEqual(displayStatus(execution).label, 'Recently active');

        const html = renderCard(execution, 'l', 'live', NOW_DATE);
        assert.ok(html.includes('Recently active'));
        assert.ok(!html.includes('>Running<'), 'the running claim is refused');
        assert.ok(html.includes('cw-status-hollow'), 'the low-confidence ring stays hollow/dashed');
        assert.ok(html.includes('reconstructed from the session record'),
            'the grade is stated in the tooltip and the accessible name');
    });

    test('a reconstructed execution shows no outcome stronger than unknown without a terminal record', () => {
        const execution = finished({
            evidenceGrade: 'reconstructed',
            outcome: { kind: 'succeeded', basis: 'final-message', confidence: 'high' },
        });
        assert.strictEqual(displayOutcome(execution).kind, 'unknown');

        const html = renderCard(execution, 'l', 'completed', NOW_DATE);
        assert.ok(html.includes('cw-outcome-unknown'));
        assert.ok(!html.includes('cw-outcome-succeeded'));
    });

    test('a reconstructed execution with a provider terminal record keeps its capped outcome', () => {
        const execution = finished({
            evidenceGrade: 'reconstructed',
            outcome: { kind: 'partial', basis: 'terminal-record', confidence: 'low' },
        });
        assert.strictEqual(displayOutcome(execution).kind, 'partial');
        const html = renderCard(execution, 'l', 'completed', NOW_DATE);
        assert.ok(html.includes('cw-outcome-partial'));
        assert.ok(html.includes('reconstructed from the session record'));
    });

    test('an observed execution keeps its confident status wording', () => {
        const execution = makeExecution({ evidenceGrade: 'observed', status: 'running' });
        assert.strictEqual(displayStatus(execution).label, 'Running');
        assert.ok(!renderCard(execution, 'l', 'live', NOW_DATE).includes('cw-status-hollow'));
    });
});


suite('agentCardRenderer — grid and accessibility contract', () => {
    test('the grid reflects the mode and density and renders one card per execution', () => {
        const executions = executionBatch(3);
        const html = renderGrid({ executions, mode: 'live', density: 'm', now: NOW_DATE });

        assert.ok(html.includes('data-density="m"'));
        assert.ok(html.includes('data-mode="live"'));
        assert.ok(html.includes('role="tabpanel"'));
        assert.ok(html.includes('aria-label="Live agent executions"'));
        assert.strictEqual(count(html, 'data-card-id='), 3);
    });

    test('the render cap is explicit: 250 matching rows render 5 and say so', () => {
        const executions = executionBatch(250);
        const html = renderGrid({ executions, mode: 'all', density: 'l', now: NOW_DATE, maxCards: 5 });

        assert.strictEqual(count(html, 'data-card-id='), 5);
        assert.ok(html.includes('Showing 5 of 250'));
        assert.ok(html.includes('chatwizard.agents.maxCards'), 'the notice names the setting that raises the cap');
    });

    test('no cap notice appears when nothing was dropped', () => {
        const html = renderGrid({ executions: executionBatch(2), mode: 'live', density: 'l', now: NOW_DATE, maxCards: 5 });
        assert.ok(!html.includes('Showing'));
    });

    test('every card is a keyboard-reachable button whose name carries the mode facts', () => {
        const liveCard = renderCard(makeExecution(), 'l', 'live', NOW_DATE);
        assert.ok(liveCard.includes('role="button"'));
        assert.ok(liveCard.includes('tabindex="0"'));
        const liveLabel = /aria-label="([^"]+)"/.exec(liveCard)?.[1] ?? '';
        for (const fact of ['Goal for', 'Running', 'elapsed', 'tokens']) {
            assert.ok(liveLabel.includes(fact), `the Live name must carry "${fact}" (${liveLabel})`);
        }

        const completedCard = renderCard(finished(), 'l', 'completed', NOW_DATE);
        const completedLabel = /aria-label="([^"]+)"/.exec(completedCard)?.[1] ?? '';
        for (const fact of ['Succeeded', 'duration', 'ended', 'tokens']) {
            assert.ok(completedLabel.includes(fact), `the Completed name must carry "${fact}" (${completedLabel})`);
        }

        const grid = renderGrid({ executions: [makeExecution()], mode: 'live', density: 'l', now: NOW_DATE });
        assert.ok(grid.includes('aria-label="Live agent executions"'), 'the grid region is named too');
    });

    test('the interaction hooks Phase 8 needs are already present, without a second card', () => {
        const html = renderCard(makeExecution(), 'l', 'live', NOW_DATE);
        for (const region of ['card', 'status', 'elapsed', 'progress', 'tokens', 'goal']) {
            assert.ok(html.includes(`data-region="${region}"`), `region ${region} must be marked`);
        }
    });

    test('the mode labels are the three documented ones', () => {
        assert.deepStrictEqual(AGENT_MODE_LABELS, { live: 'Live', completed: 'Completed', all: 'All' });
    });

    test('the field sets encode the Appendix F survival tables', () => {
        assert.deepStrictEqual(liveFieldSet('xl'), {
            goalLines: 2, showTokenNumber: true, showSparkline: true,
            showEndDate: false, showEndTime: false, showResultExcerpt: false, showFilesChip: false,
        });
        assert.deepStrictEqual(liveFieldSet('s'), {
            goalLines: 0, showTokenNumber: false, showSparkline: false,
            showEndDate: false, showEndTime: false, showResultExcerpt: false, showFilesChip: false,
        });
        assert.deepStrictEqual(completedFieldSet('l'), {
            goalLines: 2, showTokenNumber: true, showSparkline: false,
            showEndDate: true, showEndTime: true, showResultExcerpt: true, showFilesChip: true,
        });
        assert.deepStrictEqual(completedFieldSet('s'), {
            goalLines: 0, showTokenNumber: false, showSparkline: false,
            showEndDate: false, showEndTime: false, showResultExcerpt: false, showFilesChip: false,
        });
    });
});


suite('agentCardRenderer — defensive paths', () => {
    test('an unusable start time renders an em dash, never a negative or NaN duration', () => {
        const live = renderCard(makeExecution({ startedAt: 'not-a-date' }), 'l', 'live', NOW_DATE);
        assert.ok(live.includes('data-region="elapsed"'));
        assert.ok(!live.includes('NaN'));
        assert.ok(/cw-elapsed[^>]*>—</.test(live), 'the badge is explicit about not knowing');

        const completed = renderCard(finished({ startedAt: 'not-a-date', endedAt: undefined }),
            'l', 'completed', NOW_DATE);
        assert.ok(!completed.includes('NaN'));
        assert.ok(/cw-duration[^>]*>—</.test(completed));
    });

    test('an unparseable end time drops the end badge instead of printing garbage', () => {
        const html = renderCard(finished({ endedAt: 'not-a-date' }), 'xl', 'completed', NOW_DATE);
        assert.ok(!html.includes('cw-ended'));
        assert.ok(!html.includes('Invalid Date'));
    });

    test('a non-finite progress value degrades to the unknown state', () => {
        const html = renderCard(
            makeExecution({ progress: { percent: Number.NaN, basis: 'native-todo', confidence: 'high' } }),
            'l', 'live', NOW_DATE,
        );
        assert.ok(html.includes('cw-progress-unknown'));
        assert.ok(!html.includes('NaN%'));
    });

    test('an execution with no activity buckets renders no sparkline', () => {
        const html = renderCard(makeExecution({ activity: [] }), 'xl', 'live', NOW_DATE);
        assert.ok(!html.includes('cw-spark'));
        assert.ok(html.includes('data-region="tokens"'), 'the token meter is still there');
    });

    test('an unknown status value falls back to the neutral idle presentation', () => {
        const execution = makeExecution();
        (execution as unknown as { status: string }).status = 'teleported';
        const html = renderCard(execution, 'l', 'live', NOW_DATE);
        assert.ok(html.includes('cw-status-idle'));
        assert.ok(html.includes('Idle'));
    });

    test('an empty goal still yields a named card', () => {
        const html = renderCard(makeExecution({ goal: '' }), 'l', 'live', NOW_DATE);
        assert.ok(html.includes('aria-label="'));
        assert.ok(html.includes('title="Goal: '));
    });
});


