/**
 * test/unit/workspace.navigation.test.ts
 *
 * Appendix H.1–H.2: the two groups, the fixed entry lists, the reducers, and
 * the `{ route, groups }` round-trip that makes "the same page after a restart"
 * a property of the model rather than of the DOM.
 */

import * as assert from 'assert';
import {
    AGENTS_ENTRIES,
    CHATS_ENTRIES,
    WORKSPACE_GROUPS,
    announcementFor,
    createWorkspaceState,
    deserializeWorkspaceState,
    entryLabelFor,
    findEntryForRoute,
    navigateTo,
    serializeWorkspaceState,
    setGroupExpanded,
    toggleGroup,
} from '../../src/workspace/workspaceNavigation';

function groupOf(state: ReturnType<typeof createWorkspaceState>, id: 'agents' | 'chats') {
    const group = state.groups.find((candidate) => candidate.id === id);
    assert.ok(group, `group "${id}" must exist`);
    return group;
}

suite('workspaceNavigation — the two groups', () => {
    test('Agents then Chats, each with its declared entries and labels', () => {
        assert.deepStrictEqual(WORKSPACE_GROUPS.map((group) => group.id), ['agents', 'chats']);
        assert.deepStrictEqual(WORKSPACE_GROUPS.map((group) => group.label), ['Agents', 'Chats']);
        assert.deepStrictEqual(
            AGENTS_ENTRIES.map((entry) => entry.label),
            ['Live Dashboard', 'Completed', 'Execution History'],
        );
        assert.deepStrictEqual(
            CHATS_ENTRIES.map((entry) => entry.id),
            ['sessions', 'search', 'entities', 'file-references', 'prompts', 'tool-calls', 'analytics', 'timeline'],
        );
    });

    test('every entry carries its own route, and ids are unique inside a section', () => {
        for (const group of WORKSPACE_GROUPS) {
            const ids = group.entries.map((entry) => entry.id);
            assert.strictEqual(new Set(ids).size, ids.length, `${group.id} entry ids must be unique`);
            for (const entry of group.entries) {
                assert.strictEqual(entry.route.section, group.id);
                assert.strictEqual(String(entry.route.sub), entry.id);
            }
        }
    });

    test('a fresh state starts on agents/live with both groups expanded', () => {
        const state = createWorkspaceState();
        assert.deepStrictEqual(state.route, { section: 'agents', sub: 'live' });
        assert.deepStrictEqual(state.groups.map((group) => group.expanded), [true, true]);
    });

    test('chats as the default section opens on chats/sessions', () => {
        const state = createWorkspaceState({ defaultSection: 'chats' });
        assert.deepStrictEqual(state.route, { section: 'chats', sub: 'sessions' });
    });

    test('an unknown default section falls back to agents instead of trusting it', () => {
        const state = createWorkspaceState({ defaultSection: 'nope' });
        assert.deepStrictEqual(state.route, { section: 'agents', sub: 'live' });
    });
});

suite('workspaceNavigation — reducers', () => {
    test('navigating sets exactly one route', () => {
        const state = navigateTo(createWorkspaceState(), { section: 'chats', sub: 'analytics' });
        assert.deepStrictEqual(state.route, { section: 'chats', sub: 'analytics' });
    });

    test('an invalid target falls back to the section default (never throws)', () => {
        const state = navigateTo(createWorkspaceState(), { section: 'chats', sub: 'live' });
        assert.deepStrictEqual(state.route, { section: 'chats', sub: 'sessions' });
    });

    test('collapsing the active group leaves the route untouched', () => {
        const before = createWorkspaceState();
        const collapsed = toggleGroup(before, 'agents');

        assert.deepStrictEqual(collapsed.route, before.route, 'collapsing a group is not navigation');
        assert.strictEqual(groupOf(collapsed, 'agents').expanded, false);
        assert.strictEqual(groupOf(collapsed, 'chats').expanded, true);
    });

    test('toggling a group twice returns to the previous expansion', () => {
        const before = createWorkspaceState();
        const twice = toggleGroup(toggleGroup(before, 'chats'), 'chats');
        assert.strictEqual(groupOf(twice, 'chats').expanded, groupOf(before, 'chats').expanded);
    });

    test('an unknown group id is ignored without a throw', () => {
        const before = createWorkspaceState();
        assert.deepStrictEqual(toggleGroup(before, 'plugins'), before);
        assert.deepStrictEqual(setGroupExpanded(before, 'plugins', false), before);
    });

    test('a deep link into a collapsed group expands it so the page is visible', () => {
        const collapsed = setGroupExpanded(createWorkspaceState(), 'chats', false);
        const navigated = navigateTo(collapsed, { section: 'chats', sub: 'search' });

        assert.deepStrictEqual(navigated.route, { section: 'chats', sub: 'search' });
        assert.strictEqual(groupOf(navigated, 'chats').expanded, true);
    });

    test('entry labels and the announcement come from the route table', () => {
        const state = navigateTo(createWorkspaceState(), { section: 'agents', sub: 'completed' });
        assert.strictEqual(entryLabelFor(state.route), 'Completed');
        assert.strictEqual(findEntryForRoute(state.route)?.id, 'completed');
        assert.strictEqual(announcementFor(state), 'Agents — Completed');
    });
});

suite('workspaceNavigation — persistence (R36)', () => {
    test('{ route, groups } round-trips', () => {
        const state = navigateTo(setGroupExpanded(createWorkspaceState(), 'agents', false), {
            section: 'chats',
            sub: 'analytics',
        });
        const stored = serializeWorkspaceState(state);
        const restored = deserializeWorkspaceState(stored);

        assert.deepStrictEqual(restored.warnings, []);
        assert.deepStrictEqual(restored.state.route, { section: 'chats', sub: 'analytics' });
        assert.deepStrictEqual(restored.state.groups.map((group) => group.expanded), [false, true]);
    });

    test('nothing stored means the default page and no warning', () => {
        const restored = deserializeWorkspaceState(undefined);
        assert.deepStrictEqual(restored.state.route, { section: 'agents', sub: 'live' });
        assert.deepStrictEqual(restored.warnings, []);
    });

    test('a stored route that no longer exists is reported, not silently dropped', () => {
        const restored = deserializeWorkspaceState({
            route: { section: 'agents', sub: 'retired-page' },
            groups: { agents: true, chats: true },
        });

        assert.deepStrictEqual(restored.state.route, { section: 'agents', sub: 'live' });
        assert.strictEqual(restored.warnings.length, 1);
        assert.ok(restored.warnings[0].includes('retired-page'), restored.warnings[0]);
    });

    test('a corrupt payload degrades to the default state with one honest warning', () => {
        const restored = deserializeWorkspaceState('not-an-object');

        assert.deepStrictEqual(restored.state.route, { section: 'agents', sub: 'live' });
        assert.ok(restored.warnings.some((warning) => warning.includes('not an object')), restored.warnings.join('; '));
    });

    test('an unknown stored group is reported, and a non-boolean expansion defaults to expanded', () => {
        const restored = deserializeWorkspaceState({
            route: { section: 'chats', sub: 'timeline' },
            groups: { chats: 'no', plugins: false },
        }, { defaultSection: 'agents' });

        assert.deepStrictEqual(restored.state.route, { section: 'chats', sub: 'timeline' });
        assert.deepStrictEqual(restored.state.groups.map((group) => group.expanded), [true, true]);
        assert.ok(restored.warnings.some((warning) => warning.includes('plugins')), restored.warnings.join('; '));
        assert.ok(restored.warnings.some((warning) => warning.includes('not a boolean')), restored.warnings.join('; '));
    });

    test('the default section decides where an invalid stored route lands', () => {
        const restored = deserializeWorkspaceState(
            { route: { section: 'gone', sub: 'gone' } },
            { defaultSection: 'chats' },
        );
        assert.deepStrictEqual(restored.state.route, { section: 'chats', sub: 'sessions' });
    });

    test('restoring never aliases the declared entry objects', () => {
        const restored = deserializeWorkspaceState({ route: { section: 'agents', sub: 'live' } });
        const entry = groupOf(restored.state, 'agents').entries[0];
        entry.label = 'mutated by a caller';

        assert.notStrictEqual(AGENTS_ENTRIES[0].label, 'mutated by a caller');
    });
});

