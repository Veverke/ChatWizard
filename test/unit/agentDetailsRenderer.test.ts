/**
 * test/unit/agentDetailsRenderer.test.ts
 *
 * The drawer component's contract (work plan Phase 8, Appendix G.2/G.6):
 * every documented field renders, empty sections say *why* they are empty, a
 * pruned record says so, the honesty markers are present, `wide`/`narrow`
 * differ only where they must, and nothing interpolated can escape.
 */

import * as assert from 'assert';
import { buildAgentDetails } from '../../src/agents/agentDetailsModel';
import {
    AGENT_SECTION_LABELS,
    drawerAcknowledgementFor,
    elapsedText,
    PRUNED_NOTICE,
    progressText,
    renderAgentDrawer,
} from '../../src/agents/agentDetailsRenderer';
import { initialAgentDrawerState, openDrawer } from '../../src/agents/agentDrawerState';
import { AgentExecution, AgentDrawerState } from '../../src/agents/types';
import {
    NOW,
    commandEvent,
    errorEvent,
    makeExecution,
    minutesAgo,
    minutesFrom,
    plannerStepEvent,
    toolCallEvent,
} from '../fixtures/agents/agents';

const NOW_DATE = new Date(NOW);

function liveExecution(overrides: Partial<AgentExecution> = {}): AgentExecution {
    return makeExecution({
        executionId: 'exec-1',
        parentSessionId: 'session-1',
        startedAt: minutesAgo(30),
        lastActivityAt: minutesAgo(2),
        ...overrides,
    });
}

function eventSlice(execution: AgentExecution) {
    return [
        toolCallEvent(minutesFrom(execution.startedAt, 1), { toolName: 'view', arguments: { file_path: 'src/a.ts' }, success: true }),
        commandEvent(minutesFrom(execution.startedAt, 2), { commandText: 'npm test', exitCode: 0 }),
        errorEvent(minutesFrom(execution.startedAt, 3), 'Command failed'),
        plannerStepEvent(minutesFrom(execution.startedAt, 4), { description: 'Read the code', status: 'completed' }),
    ];
}

function openState(overrides: Partial<AgentDrawerState> = {}): AgentDrawerState {
    return {
        ...openDrawer(initialAgentDrawerState(), 'exec-1', 'card', 'exec-1').state,
        ...overrides,
    };
}

function render(execution = liveExecution(), state: AgentDrawerState = openState()) {
    const details = buildAgentDetails(execution, eventSlice(execution), NOW_DATE, { eventLimit: 50 });
    return { html: renderAgentDrawer({ state, details, now: NOW_DATE }), details };
}

/** Decode the entities `escapeHtml` emits, so assertions can read the DOM text. */
function decode(html: string): string {
    return html
        .replace(/&#(\d+);/g, (_all, code: string) => String.fromCodePoint(Number(code)))
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

suite('Agent details renderer — the shell', () => {
    test('a closed drawer renders nothing at all', () => {
        const details = buildAgentDetails(liveExecution(), [], NOW_DATE);
        assert.strictEqual(renderAgentDrawer({ state: initialAgentDrawerState(), details, now: NOW_DATE }), '');
    });

    test('exactly one aria-selected tab, and the tablist is a tablist', () => {
        const { html } = render();
        assert.strictEqual((html.match(/role="tab"/g) ?? []).length, 4);
        assert.strictEqual((html.match(/aria-selected="true"/g) ?? []).length, 1);
        assert.strictEqual((html.match(/role="tabpanel"/g) ?? []).length, 4);
        assert.ok(html.includes('role="tablist"'));
        for (const label of Object.values(AGENT_SECTION_LABELS)) {
            assert.ok(decode(html).includes(label), `${label} is a tab`);
        }
    });

    test('the focus the drawer was opened at is the selected tab', () => {
        const { html } = render(liveExecution(), openState({ focus: 'resources' }));
        assert.match(html, /data-drawer-section="resources"[^>]*aria-selected="true"/);
        assert.ok(html.includes('data-drawer-panel="resources"><h3'), 'the resources panel is the visible one');
        assert.match(html, /data-drawer-panel="overview"[^>]*hidden/, 'the others are hidden');
    });

    test('`wide` renders beside-the-grid markup; `narrow` renders Back', () => {
        const wide = render().html;
        assert.ok(wide.includes('cw-drawer-wide'));
        assert.ok(!wide.includes('data-drawer-back'), 'no Back button when the grid is visible');
        assert.ok(wide.includes('data-drawer-close'));

        const narrow = render(liveExecution(), openState({ layout: 'narrow' })).html;
        assert.ok(narrow.includes('cw-drawer-narrow'));
        assert.ok(narrow.includes('data-drawer-back'), 'narrow always offers a way back');
        assert.ok(narrow.includes('data-drawer-layout="narrow"'));
    });

    test('the header carries the goal, the actor, the model and the DEMO badge', () => {
        const demo = render(liveExecution({ isDemo: true })).html;
        assert.ok(decode(demo).includes('DEMO'));
        assert.ok(decode(demo).includes('GitHub Copilot'));
        assert.ok(decode(demo).includes('gpt-4o'));
        assert.ok(demo.includes('data-drawer-title'));
    });
});

suite('Agent details renderer — the four panels', () => {
    test('Overview renders the documented facts, including the evidence sentence', () => {
        const { html } = render();
        const text = decode(html);
        assert.ok(text.includes('Running'), 'the status');
        assert.ok(text.includes('in-flight tool'), 'the basis');
        assert.ok(text.includes('high confidence'));
        assert.ok(text.includes('session-1'), 'the parent session');
        assert.ok(text.includes('Open session'), 'the one navigation action');
        assert.ok(text.includes('observed'), 'the evidence grade');
        assert.ok(text.includes('provider-created execution context'), 'the admission basis');
        assert.ok(text.includes('1 file') || text.includes('0 files'));
    });

    test('Execution renders progress, planner steps, the timeline and bounded tool calls', () => {
        const { html } = render();
        const text = decode(html);
        assert.ok(text.includes('~40%'), 'heuristic progress keeps its marker');
        assert.ok(text.includes('phase heuristic'));
        assert.ok(text.includes('Read the code'), 'planner steps');
        assert.ok(html.includes('data-drawer-timeline'), 'the bucketed timeline');
        assert.ok(html.includes('data-tool-status="ok"'), 'a tool invocation renders its status');
        assert.ok(text.includes('src/a.ts'), 'the tool target');
        assert.ok(html.includes('data-step-state="done"'));
    });

    test('Resources renders exact totals, the estimated series and the missing context row', () => {
        const { html } = render();
        const text = decode(html);
        assert.ok(text.includes('est. 2,000'), 'an estimated total is labelled');
        assert.ok(html.includes('data-drawer-series'));
        assert.ok(html.includes('data-drawer-empty="context"'));
        assert.ok(text.includes('Context utilisation not recorded'), 'the row says why it is empty');
    });

    test('Health renders last activity, errors newest-first and the acknowledgement state', () => {
        const { html } = render();
        const text = decode(html);
        assert.ok(html.includes('data-drawer-last-activity'));
        assert.ok(html.includes('data-error-at='), 'errors render');
        assert.ok(text.includes('Command failed'));
        assert.ok(text.includes('Not acknowledged'));
    });

    test('an empty slice says why each list is empty — never a blank panel', () => {
        const execution = liveExecution({ status: 'completed', endedAt: minutesAgo(5) });
        const details = buildAgentDetails(execution, [], NOW_DATE);
        const html = renderAgentDrawer({ state: openState(), details, now: NOW_DATE });
        const text = decode(html);
        assert.ok(text.includes(PRUNED_NOTICE), 'a pruned record says so');
        assert.ok(!text.includes('No tool calls recorded'), 'it does not claim there were none');
    });

    test('a readable but quiet execution shows the documented empty words', () => {
        const execution = liveExecution();
        const details = buildAgentDetails(execution, [toolCallEvent(minutesAgo(20), { success: true })], NOW_DATE);
        const html = decode(renderAgentDrawer({ state: openState(), details, now: NOW_DATE }));
        assert.ok(html.includes('No errors recorded'));
        assert.ok(html.includes('No planner steps recorded'));
        assert.ok(html.includes('No repeated operations recorded'));
        assert.ok(html.includes('Context utilisation not recorded'));
    });

    test('a stuck execution renders its stall with the basis', () => {
        const execution = liveExecution({ status: 'stuck', statusBasis: 'in-flight-tool' });
        const { html } = render(execution);
        assert.ok(html.includes('data-drawer-stall="in-flight-tool"'));
        assert.ok(decode(html).includes('Stalled'));
    });

    test('`unknown` outcome is a neutral state, never green and never blank', () => {
        const execution = liveExecution({
            status: 'completed',
            endedAt: minutesAgo(3),
            outcome: { kind: 'unknown', basis: 'none', confidence: 'low' },
        });
        const { html } = render(execution);
        assert.ok(html.includes('data-drawer-outcome="unknown"'));
        assert.ok(decode(html).includes('Unknown'));
        assert.ok(!html.includes('cw-outcome-succeeded'), 'never counted as a success');
    });
});


suite('Agent details renderer — escaping, honesty & actions', () => {
    test('a goal, an error and a result containing markup are inert', () => {
        const execution = liveExecution({
            goal: '<img src=x onerror="alert(1)">',
            outcome: { kind: 'partial', basis: 'final-message', confidence: 'low', summary: '<script>alert(2)</script>' },
        });
        const details = buildAgentDetails(execution,
            [errorEvent(minutesAgo(5), '<img src=x onerror=alert(3)>')], NOW_DATE);
        const html = renderAgentDrawer({ state: openState(), details, now: NOW_DATE });
        assert.ok(html.includes('&lt;img'), 'the goal is escaped');
        assert.ok(!html.includes('<img'), 'no live img element');
        assert.ok(!html.includes('<script'), 'no live script element');
        assert.ok(!/onerror="alert/.test(html), 'no unescaped attribute payload');
    });

    test('a quote in a value cannot break an attribute', () => {
        const execution = liveExecution({ goal: 'Ship "the" fix' });
        const details = buildAgentDetails(execution, eventSlice(execution), NOW_DATE);
        const html = renderAgentDrawer({ state: openState(), details, now: NOW_DATE });
        assert.ok(html.includes('Ship &quot;the&quot; fix'), 'the goal is escaped in the markup');
        assert.ok(!html.includes('Ship "the" fix'), 'no raw quote reaches the document');
        assert.strictEqual((html.match(/="/g) ?? []).length, (html.match(/="[^"]*"/g) ?? []).length,
            'every attribute value is closed');
    });

    test('Acknowledge is present for an unacknowledged failure and absent for a completed run', () => {
        const failed = liveExecution({ status: 'failed', statusBasis: 'activity-recency' });
        const failedDetails = buildAgentDetails(failed, eventSlice(failed), NOW_DATE);
        assert.strictEqual(drawerAcknowledgementFor(failedDetails), 'acknowledge');
        assert.ok(renderAgentDrawer({ state: openState(), details: failedDetails, now: NOW_DATE })
            .includes('Acknowledge'));

        const completed = liveExecution({
            status: 'completed',
            endedAt: minutesAgo(3),
            outcome: { kind: 'succeeded', basis: 'terminal-record', confidence: 'high' },
        });
        const completedDetails = buildAgentDetails(completed, eventSlice(completed), NOW_DATE);
        assert.strictEqual(drawerAcknowledgementFor(completedDetails), undefined);
        assert.ok(!renderAgentDrawer({ state: openState(), details: completedDetails, now: NOW_DATE })
            .includes('data-ack-id'));
    });

    test('an acknowledged failure offers Unacknowledge', () => {
        const execution = liveExecution({ status: 'failed', acknowledged: true });
        const details = buildAgentDetails(execution, eventSlice(execution), NOW_DATE);
        assert.strictEqual(drawerAcknowledgementFor(details), 'unacknowledge');
        assert.ok(renderAgentDrawer({ state: openState(), details, now: NOW_DATE }).includes('Unacknowledge'));
    });

    test('a conversation offers no acknowledgement action', () => {
        const execution = liveExecution({ status: 'failed', conversation: true });
        const details = buildAgentDetails(execution, eventSlice(execution), NOW_DATE);
        assert.strictEqual(drawerAcknowledgementFor(details), undefined);
    });

    test('the elapsed value ticks from the injected clock without rebuilding the details', () => {
        const execution = liveExecution();
        const details = buildAgentDetails(execution, eventSlice(execution), NOW_DATE);
        assert.strictEqual(elapsedText(details, NOW_DATE), '30m');
        const later = new Date(Date.parse(NOW) + 15 * 60_000);
        assert.strictEqual(elapsedText(details, later), '45m', 'same details, new clock');
    });

    test('a terminal execution shows its recorded duration, not a growing elapsed', () => {
        const execution = liveExecution({ startedAt: minutesAgo(200), endedAt: minutesAgo(60) });
        const details = buildAgentDetails(execution, [], NOW_DATE);
        const later = new Date(Date.parse(NOW) + 60 * 60_000);
        assert.strictEqual(elapsedText(details, NOW_DATE), '2h 20m');
        assert.strictEqual(elapsedText(details, later), '2h 20m');
    });

    test('progress text never invents a percentage', () => {
        assert.strictEqual(progressText({ percent: null, basis: 'unknown', confidence: 'low' }),
            'progress unavailable (no planner or phase evidence)');
        assert.strictEqual(progressText({ percent: 72.4, basis: 'phase-heuristic', confidence: 'low' }),
            '~72% · phase heuristic · low confidence');
    });

    test('the drawer names no absolute path and loads no external host', () => {
        const execution = liveExecution({ filesTouched: ['src/a.ts'] });
        const { html } = render(execution);
        assert.ok(!/C:\\\\/.test(html), 'session ids and repo-relative paths only');
        assert.ok(!/https?:\/\//.test(html), 'no external host');
        assert.ok(!/<script/i.test(html), 'no script in the drawer');
        assert.ok(!/onclick=/i.test(html), 'no inline handler');
    });
});

