/**
 * test/unit/agents.drawerState.test.ts
 *
 * The drawer's state machine (work plan Phase 8, Appendix G.1/G.4/G.5): the
 * one region→section mapping, the selection/focus-return contract and the
 * "a view change closes the drawer and says so" rule.
 */

import * as assert from 'assert';
import {
    agentDrawerReducer,
    closeDrawer,
    DRAWER_VIEW_CHANGED_NOTICE,
    drawerForViewChange,
    initialAgentDrawerState,
    openDrawer,
    sectionForRegion,
    setDrawerFocus,
    setDrawerLayout,
} from '../../src/agents/agentDrawerState';
import { AgentCardRegion, AgentDetailsSection } from '../../src/agents/types';

suite('Agent drawer — the one region mapping (Appendix G.1)', () => {
    test('all five regions plus the card body map to the documented section', () => {
        const expected: Array<[AgentCardRegion, AgentDetailsSection]> = [
            ['card', 'overview'],
            ['status', 'health'],
            ['elapsed', 'execution'],
            ['progress', 'execution'],
            ['tokens', 'resources'],
            ['goal', 'overview'],
        ];
        for (const [region, section] of expected) {
            assert.strictEqual(sectionForRegion(region), section, `${region} opens ${section}`);
        }
        assert.strictEqual(sectionForRegion('nonsense'), 'overview', 'an unknown region falls back to the body');
        assert.strictEqual(sectionForRegion(undefined), 'overview');
    });

    test('the state starts closed, on Overview, in the given layout', () => {
        assert.deepStrictEqual(initialAgentDrawerState(), { open: false, focus: 'overview', layout: 'wide' });
        assert.deepStrictEqual(initialAgentDrawerState('narrow'), { open: false, focus: 'overview', layout: 'narrow' });
    });
});

suite('Agent drawer — open, focus, layout, close', () => {
    test('open sets the execution, the region-derived focus and the focus-return target', () => {
        const opened = openDrawer(initialAgentDrawerState(), 'exec-1', 'tokens', 'card-1');
        assert.strictEqual(opened.state.open, true);
        assert.strictEqual(opened.state.executionId, 'exec-1');
        assert.strictEqual(opened.state.focus, 'resources');
        assert.strictEqual(opened.state.returnFocusTo, 'card-1');
        assert.strictEqual(opened.state.layout, 'wide', 'opening never changes the layout');
    });

    test('setFocus keeps the selection target; an unknown section is ignored', () => {
        const opened = openDrawer(initialAgentDrawerState(), 'exec-1', 'card', 'card-1').state;
        const focused = setDrawerFocus(opened, 'health').state;
        assert.strictEqual(focused.focus, 'health');
        assert.strictEqual(focused.returnFocusTo, 'card-1', 'focus never loses the way back');
        assert.strictEqual(setDrawerFocus(focused, 'nonsense').state, focused);
        assert.strictEqual(setDrawerFocus(initialAgentDrawerState(), 'health').state.open, false,
            'a closed drawer cannot take focus');
    });

    test('setLayout keeps the selection and rejects an unknown layout', () => {
        const opened = openDrawer(initialAgentDrawerState(), 'exec-1', 'status', 'card-1').state;
        const narrow = setDrawerLayout(opened, 'narrow').state;
        assert.strictEqual(narrow.layout, 'narrow');
        assert.strictEqual(narrow.executionId, 'exec-1');
        assert.strictEqual(narrow.focus, 'health', 'the same selection survives a re-layout');
        assert.strictEqual(setDrawerLayout(narrow, 'huge').state, narrow);
        assert.strictEqual(setDrawerLayout(initialAgentDrawerState(), 'narrow').state.layout, 'narrow',
            'the width is tracked even while closed');
    });

    test('close clears the selection and hands the focus target back to the caller', () => {
        const opened = openDrawer(initialAgentDrawerState(), 'exec-1', 'elapsed', 'card-9').state;
        const closed = closeDrawer(opened);
        assert.strictEqual(closed.state.open, false);
        assert.strictEqual(closed.state.executionId, undefined);
        assert.strictEqual(closed.state.focus, 'overview');
        assert.strictEqual(closed.state.returnFocusTo, undefined);
        assert.strictEqual(closed.returnFocusTo, 'card-9', 'the panel must be able to restore focus');
        assert.strictEqual(closed.notice, undefined, 'closing on purpose is silent');
        assert.strictEqual(closeDrawer(closed.state).state, closed.state, 'closing twice is a no-op');
    });

    test('an unknown/blank execution id leaves the drawer closed', () => {
        const state = initialAgentDrawerState();

suite('Agent drawer — a view change closes it (Appendix G.5)', () => {
    test('modeOrFilterChanged closes an open drawer with the documented notice', () => {
        const opened = openDrawer(initialAgentDrawerState(), 'exec-1', 'card', 'card-1').state;
        const changed = drawerForViewChange(opened);
        assert.strictEqual(changed.state.open, false, 'never silently re-pointed at another execution');
        assert.strictEqual(changed.notice, DRAWER_VIEW_CHANGED_NOTICE);
        assert.strictEqual(changed.notice, 'Drawer closed — the view changed');
        assert.strictEqual(changed.returnFocusTo, 'card-1');
    });

    test('a view change while closed is silent', () => {
        const changed = drawerForViewChange(initialAgentDrawerState());
        assert.strictEqual(changed.state.open, false);
        assert.strictEqual(changed.notice, undefined);
    });

    test('the layout survives a view-change close (a function of the panel, not the drawer)', () => {
        const opened = setDrawerLayout(openDrawer(initialAgentDrawerState(), 'exec-1', 'card').state, 'narrow').state;
        assert.strictEqual(drawerForViewChange(opened).state.layout, 'narrow');
    });
});

        assert.strictEqual(openDrawer(state, '', 'card').state, state);
        assert.strictEqual(openDrawer(state, '   ', 'card').state, state);
        assert.strictEqual(agentDrawerReducer(state, { type: 'open', executionId: 'x', region: 'card' }).state.open, true);
    });
});

