/**
 * test/unit/agents.filterUi.test.ts
 *
 * Phase 7's filter **state** and filter **bar**: validation of what a webview
 * may store, the time presets resolved against an injected clock, the
 * per-mode "only problematic" wording, the `n of m` reading, the dismissible
 * active-filter summary, and the escaping of everything a session title can
 * contain.
 */

import * as assert from 'assert';
import {
    AGENT_TIME_PRESETS,
    activeFilterCount,
    activeFilterLabels,
    applyAgentFilterPatch,
    deserializeAgentFilterState,
    emptyAgentFilterState,
    filterSummaryText,
    isAgentFilterActive,
    missingSessionLabel,
    normaliseStatuses,
    resolveAgentFilterFrom,
    serializeAgentFilterState,
    toAgentFilter,
} from '../../src/agents/agentFilterState';
import {
    effectiveCountText,
    groupSessionFacets,
    renderFilterBar,
    zeroMatchCopy,
} from '../../src/agents/agentFilterBar';
import { AgentFacets } from '../../src/agents/types';
import { NOW } from '../fixtures/agents/agents';

const NOW_DATE = new Date(NOW);

/** Read an attribute the way `getAttribute()` would (the markup is entity-escaped). */
function decodedAttribute(html: string, name: string): string | undefined {
    const match = new RegExp(`${name}="([^"]*)"`).exec(html);
    if (!match) { return undefined; }
    return match[1]
        .replace(/&#(\d+);/g, (_all, code: string) => String.fromCodePoint(Number(code)))
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

/** A facet set with two sources and three sessions. */
function facets(): AgentFacets {
    return {
        sessions: [
            { value: 's-1', label: 'Fix the parser', count: 3, source: 'copilot' },
            { value: 's-2', label: 'Migrate the cache', count: 2, source: 'cline' },
            { value: 's-3', label: 'Ship the docs', count: 1, source: 'copilot' },
        ],
        models: [
            { value: 'gpt-4o', label: 'gpt-4o', count: 4 },
            { value: 'claude-sonnet-4.5', label: 'claude-sonnet-4.5', count: 2 },
        ],
        statuses: [{ value: 'stuck', label: 'stuck', count: 2 }],
        sources: [{ value: 'copilot', label: 'GitHub Copilot', count: 4 }],
    };
}

suite('agentFilterState — persisted payload', () => {
    test('an empty filter is off by default, except the conversations default it is given', () => {
        const plain = emptyAgentFilterState();
        assert.deepStrictEqual(plain.statuses, []);
        assert.strictEqual(plain.timePreset, 'any');
        assert.strictEqual(plain.onlyProblematic, false);
        assert.strictEqual(plain.includeConversations, false);
        assert.strictEqual(emptyAgentFilterState(true).includeConversations, true);
        assert.strictEqual(isAgentFilterActive(plain), false);
    });

    test('a stored filter round-trips exactly', () => {
        const state = {
            ...emptyAgentFilterState(),
            sessionId: 's-1',
            sessionLabel: 'Fix the parser',
            model: 'gpt-4o',
            goal: 'parser',
            statuses: ['stuck', 'failed'] as const,
            timePreset: 'custom' as const,
            from: '2026-12-12T00:00:00.000Z',
            onlyProblematic: true,
        };
        const restored = deserializeAgentFilterState(serializeAgentFilterState({ ...state, statuses: [...state.statuses] }));
        assert.deepStrictEqual(restored.state, { ...state, statuses: ['stuck', 'failed'] }, 'statuses come back in documented order');
        assert.deepStrictEqual(restored.warnings, []);
    });

    test('a corrupt payload degrades to the defaults with one warning, never a throw', () => {
        for (const raw of ['nonsense', 42, []]) {
            const restored = deserializeAgentFilterState(raw);
            assert.strictEqual(restored.state.timePreset, 'any');
            assert.strictEqual(restored.warnings.length, 1);
        }
        assert.deepStrictEqual(deserializeAgentFilterState(undefined).warnings, [], 'nothing stored is not a problem');
    });

    test('unknown statuses, time presets and a custom bound without a date are dropped and reported', () => {
        const restored = deserializeAgentFilterState({
            statuses: ['stuck', 'exploded'],
            timePreset: 'yesterday',
            from: 'not-a-date',
        });
        assert.deepStrictEqual(restored.state.statuses, ['stuck']);
        assert.strictEqual(restored.state.timePreset, 'any');
        assert.strictEqual(restored.state.from, undefined);
        assert.strictEqual(restored.warnings.length, 2, 'the unknown status and the unknown preset are both named');
    });

    test('a custom preset without a usable lower bound falls back to any time', () => {

suite('agentFilterState — patches, presets and summaries', () => {
    test('a goal patch trims, and null clears it', () => {
        const set = applyAgentFilterPatch(emptyAgentFilterState(), { goal: '  parser  ' });
        assert.strictEqual(set.state.goal, 'parser');
        assert.strictEqual(set.changed, true);

        const cleared = applyAgentFilterPatch(set.state, { goal: null });
        assert.strictEqual(cleared.state.goal, undefined);
        assert.strictEqual(cleared.changed, true);
    });

    test('a goal paste is capped and a non-object patch changes nothing', () => {
        const long = 'x'.repeat(500);
        assert.strictEqual(applyAgentFilterPatch(emptyAgentFilterState(), { goal: long }).state.goal?.length, 200);
        const untouched = emptyAgentFilterState();
        for (const patch of [null, 'goal', [], 7]) {
            const applied = applyAgentFilterPatch(untouched, patch);
            assert.strictEqual(applied.changed, false);
            assert.strictEqual(applied.state, untouched);
        }
    });

    test('a session patch carries its label; clearing the id clears the label too', () => {
        const set = applyAgentFilterPatch(emptyAgentFilterState(), { sessionId: 's-1', sessionLabel: 'Fix the parser' });
        assert.strictEqual(set.state.sessionId, 's-1');
        assert.strictEqual(set.state.sessionLabel, 'Fix the parser');

        const cleared = applyAgentFilterPatch(set.state, { sessionId: null });
        assert.strictEqual(cleared.state.sessionId, undefined);
        assert.strictEqual(cleared.state.sessionLabel, undefined);
    });

    test('statuses are validated on the way in, and an unknown value is reported', () => {
        const set = applyAgentFilterPatch(emptyAgentFilterState(), { statuses: ['stuck', 'exploded'] });
        assert.deepStrictEqual(set.state.statuses, ['stuck']);
        assert.strictEqual(set.warnings.length, 1);
        assert.deepStrictEqual(applyAgentFilterPatch(emptyAgentFilterState(), { statuses: null }).state.statuses, []);
        assert.strictEqual(applyAgentFilterPatch(emptyAgentFilterState(), { statuses: 'stuck' }).warnings.length, 1);
    });

    test('a time preset patch clears the custom bound; a date patch becomes a custom bound', () => {
        const day = applyAgentFilterPatch(emptyAgentFilterState(), { timePreset: '24h' });
        assert.strictEqual(day.state.timePreset, '24h');
        assert.strictEqual(day.state.from, undefined);

        const custom = applyAgentFilterPatch(day.state, { from: '2026-12-01' });
        assert.strictEqual(custom.state.timePreset, 'custom');
        assert.strictEqual(custom.state.from, new Date(Date.parse('2026-12-01')).toISOString());

        const back = applyAgentFilterPatch(custom.state, { timePreset: 'any' });
        assert.strictEqual(back.state.from, undefined);
        assert.strictEqual(applyAgentFilterPatch(custom.state, { timePreset: null }).state.timePreset, 'any',
            'null means "no time filter"');
    });

    test('an unusable custom bound and an unusable label are refused with a warning', () => {
        const bad = applyAgentFilterPatch(
            { ...emptyAgentFilterState(), timePreset: 'custom', from: '2026-12-01T00:00:00.000Z' },
            { from: 'not-a-date' },
        );
        assert.strictEqual(bad.state.from, '2026-12-01T00:00:00.000Z', 'the previous bound survives');
        assert.strictEqual(bad.warnings.length, 1);

        const cleared = applyAgentFilterPatch(
            { ...emptyAgentFilterState(), timePreset: 'custom', from: '2026-12-01T00:00:00.000Z' },
            { from: null },
        );
        assert.strictEqual(cleared.state.timePreset, 'any', 'clearing the bound clears the custom preset');
        assert.strictEqual(cleared.state.from, undefined);

        const noLabel = applyAgentFilterPatch(
            { ...emptyAgentFilterState(), sessionId: 's-1', sessionLabel: 'Old title' },
            { sessionId: 's-2' },
        );
        assert.strictEqual(noLabel.state.sessionId, 's-2');
        assert.strictEqual(noLabel.state.sessionLabel, undefined, 'a label without an id would describe the wrong session');
    });

suite('agentFilterState — presets, filters and summaries', () => {
    test('time presets resolve against the injected clock, never the wall clock', () => {
        assert.strictEqual(resolveAgentFilterFrom(emptyAgentFilterState(), NOW_DATE), undefined);
        for (const preset of AGENT_TIME_PRESETS) {
            if (!preset.minutes) { continue; }
            const state = { ...emptyAgentFilterState(), timePreset: preset.value };
            assert.strictEqual(
                resolveAgentFilterFrom(state, NOW_DATE),
                new Date(NOW_DATE.getTime() - preset.minutes * 60_000).toISOString(),
                `${preset.value} is ${preset.minutes} minutes`,
            );
        }
        const custom = { ...emptyAgentFilterState(), timePreset: 'custom' as const, from: '2026-12-01T00:00:00.000Z' };
        assert.strictEqual(resolveAgentFilterFrom(custom, NOW_DATE), '2026-12-01T00:00:00.000Z');
    });

    test('toAgentFilter carries every active dimension and never the empty ones', () => {
        const empty = toAgentFilter(emptyAgentFilterState(), 'live', NOW_DATE);
        assert.deepStrictEqual(empty, { mode: 'live', onlyProblematic: false, includeConversations: false });

        const full = toAgentFilter({
            sessionId: 's-1',
            model: 'gpt-4o',
            goal: 'parser',
            statuses: ['stuck'],
            timePreset: 'hour',
            onlyProblematic: true,
            includeConversations: true,
        }, 'all', NOW_DATE);
        assert.strictEqual(full.mode, 'all');
        assert.strictEqual(full.sessionId, 's-1');
        assert.strictEqual(full.model, 'gpt-4o');
        assert.strictEqual(full.goal, 'parser');
        assert.deepStrictEqual(full.statuses, ['stuck']);
        assert.strictEqual(full.onlyProblematic, true);
        assert.strictEqual(full.includeConversations, true);
        assert.strictEqual(full.from, new Date(NOW_DATE.getTime() - 60 * 60_000).toISOString());
    });

    test('the active-filter count, labels and sentence follow the same seven dimensions', () => {
        const state = {
            ...emptyAgentFilterState(),
            sessionId: 's-1',
            sessionLabel: 'Fix the parser',
            model: 'gpt-4o',
            goal: 'parser',
            statuses: ['stuck' as const],
            timePreset: 'hour' as const,
            onlyProblematic: true,
            includeConversations: true,
        };
        assert.strictEqual(activeFilterCount(state), 7);
        assert.deepStrictEqual(activeFilterLabels(state), [
            'session: Fix the parser', 'gpt-4o', 'goal: parser', 'stuck', 'last hour', 'only problematic', 'including conversations',
        ]);

suite('agentFilterBar — the controls', () => {
    test('sessions are grouped by source, most-populated source first', () => {
        const groups = groupSessionFacets(facets());
        assert.deepStrictEqual(groups.map((group) => group.source), ['copilot', 'cline']);
        assert.strictEqual(groups[0].label, 'GitHub Copilot');
        assert.deepStrictEqual(groups[0].sessions.map((session) => session.label), ['Fix the parser', 'Ship the docs']);
    });

    test('the bar renders one control per dimension, grouped sessions and searchable options', () => {
        const html = renderFilterBar({
            state: emptyAgentFilterState(),
            mode: 'live',
            facets: facets(),
            matching: 27,
            total: 27,
        });
        assert.ok(html.includes('data-filter-focus="session"'), 'session picker');
        assert.ok(html.includes('data-filter-search="session"'), 'session search box');
        assert.ok(html.includes('cw-filter-group'), 'sessions are grouped, not one flat list');
        assert.ok(html.includes('data-filter-select="model"'));
        assert.ok(html.includes('data-filter-input="goal"'));
        assert.ok(html.includes('data-filter-select="time"'));
        assert.ok(html.includes('data-filter-status="stuck"'));
        assert.ok(html.includes('data-filter-problematic'));
        assert.ok(html.includes('data-filter-conversations'));
        assert.ok(html.includes('data-filter-count="27 of 27"'));
        assert.ok(html.includes('data-filter-matching="27"'));
        assert.ok(!html.includes('data-filter-clear'), 'nothing to clear on an empty filter');
        assert.ok(!html.includes('data-filter-summary'), 'no active-filter summary when nothing is active');
    });

    test('an active filter states itself and offers Clear all', () => {
        const html = renderFilterBar({
            state: { ...emptyAgentFilterState(), goal: 'parser', statuses: ['stuck'], timePreset: 'hour' },
            mode: 'live',
            facets: facets(),
            matching: 7,
            total: 27,
        });
        assert.ok(html.includes('data-filter-count="7 of 27"'));
        assert.ok(html.includes('data-filter-clear'), 'Clear all appears only when it can do something');
        assert.strictEqual(decodedAttribute(html, 'data-filter-summary'), '3 filters: goal: parser • stuck • last hour');
        assert.ok(html.includes('aria-pressed="true"'), 'the chosen status chip is pressed');
    });

    test('the status chips carry the encoding icon and the mode is part of the markup', () => {
        const html = renderFilterBar({ state: emptyAgentFilterState(), mode: 'completed', facets: facets(), matching: 12, total: 12 });
        assert.ok(html.includes('data-filter-mode="completed"'));
        assert.ok(html.includes('▲'), 'the stuck shape survives without colour');
        assert.ok(html.includes('Filter by status'));
    });

    test('"only problematic" explains what it means in the current mode', () => {
        const live = renderFilterBar({ state: emptyAgentFilterState(), mode: 'live', facets: facets(), matching: 1, total: 1 });
        assert.ok(live.includes('Live: waiting input, stuck'));
        const completed = renderFilterBar({ state: emptyAgentFilterState(), mode: 'completed', facets: facets(), matching: 1, total: 1 });
        assert.ok(completed.includes('Completed: runs whose outcome is failed or partial'));
        const all = renderFilterBar({ state: emptyAgentFilterState(), mode: 'all', facets: facets(), matching: 1, total: 1 });
        assert.ok(all.includes('All: the Live attention set'));
    });

    test('a hostile session title, goal or model is inert in the bar', () => {
        const hostile: AgentFacets = {
            sessions: [{ value: 'x" onmouseover="alert(1)', label: '<img src=x onerror=alert(1)>', count: 1, source: 'copilot' }],
            models: [{ value: '<script>alert(1)</script>', label: '<script>alert(1)</script>', count: 1 }],
            statuses: [],
            sources: [],
        };
        const html = renderFilterBar({
            state: { ...emptyAgentFilterState(), sessionId: 'x" onmouseover="alert(1)', sessionLabel: '<b>evil</b>', goal: '<img onerror>' },
            mode: 'live',
            facets: hostile,
            matching: 0,
            total: 1,
        });
        assert.ok(!html.includes('<img src=x'), 'the session title is escaped');
        assert.ok(!html.includes('<script>alert(1)</script>'), 'the model value is escaped');
        assert.ok(!html.includes('<b>evil</b>'));
        assert.ok(html.includes('&lt;img onerror&gt;'), 'the goal is escaped');
    });

    test('a vanished session is named, and the zero-match copy names every active filter', () => {
        const state = { ...emptyAgentFilterState(), sessionId: 'gone', sessionLabel: 'Deleted chat', statuses: ['stuck' as const] };
        const html = renderFilterBar({ state, mode: 'live', facets: facets(), matching: 0, total: 27, missingSession: 'Deleted chat' });
        assert.ok(html.includes('session filter: Deleted chat'));
        assert.ok(html.includes('(no longer in the dataset)'));

        const copy = zeroMatchCopy(state, 'Deleted chat');
        assert.strictEqual(copy.title, 'No agent runs match these filters');
        assert.ok(copy.detail.includes('2 filters: session: Deleted chat • stuck'));
        assert.ok(copy.detail.includes('no longer in the dataset'));
        assert.ok(zeroMatchCopy(emptyAgentFilterState()).detail.includes('the active filters'));
    });

    test('the effective count is plain text a reader and a test agree on', () => {
        assert.strictEqual(effectiveCountText(7, 27), '7 of 27');
        assert.strictEqual(effectiveCountText(Number.NaN, -3), '0 of 0');
    });
});

        assert.strictEqual(filterSummaryText(state),
            '7 filters: session: Fix the parser • gpt-4o • goal: parser • stuck • last hour • only problematic • including conversations');
        assert.strictEqual(filterSummaryText(emptyAgentFilterState()), '');
        assert.strictEqual(filterSummaryText({ ...emptyAgentFilterState(), goal: 'x' }), '1 filter: goal: x');
    });

    test('a stored session filter whose session vanished is reported, not silently dropped', () => {
        const state = { ...emptyAgentFilterState(), sessionId: 'gone', sessionLabel: 'Deleted chat' };
        assert.strictEqual(missingSessionLabel(state, facets()), 'Deleted chat');
        assert.strictEqual(missingSessionLabel({ ...state, sessionId: 's-1' }, facets()), undefined);
        assert.strictEqual(missingSessionLabel(emptyAgentFilterState(), facets()), undefined);
    });
});

});

        const restored = deserializeAgentFilterState({ timePreset: 'custom' });
        assert.strictEqual(restored.state.timePreset, 'any');
        assert.ok(restored.warnings.some((warning) => warning.includes('lower bound')));
    });

    test('normaliseStatuses keeps only known values, in documented order', () => {
        assert.deepStrictEqual(normaliseStatuses(['idle', 'nope', 'running', 'running']), ['running', 'idle']);
        assert.deepStrictEqual(normaliseStatuses('stuck'), []);
    });
});
