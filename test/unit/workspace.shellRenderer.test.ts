/**
 * test/unit/workspace.shellRenderer.test.ts
 *
 * The shell markup contract (Appendix H.4–H.5): two real groups with
 * `aria-expanded`, exactly one `aria-current`, honest placeholder/proxy copy,
 * every interpolation escaped, and no external resource of any kind.
 */

import * as assert from 'assert';
import { CHATS_ROUTE_PROXIES } from '../../src/workspace/chatsWorkspace';
import { escapeHtml } from '../../src/views/sessionRenderer';
import {
    buildWorkspaceViewModel,
    renderMainRegion,
    renderNavigation,
    renderWorkspaceShell,
} from '../../src/workspace/workspaceShellRenderer';
import {
    createWorkspaceState,
    navigateTo,
    setGroupExpanded,
} from '../../src/workspace/workspaceNavigation';
import { WorkspaceLayoutState } from '../../src/workspace/types';

function stateAt(section: 'agents' | 'chats', sub: string): WorkspaceLayoutState {
    return navigateTo(createWorkspaceState(), { section, sub });
}

const ENABLED = { agentsEnabled: true };

function count(html: string, needle: string): number {
    return html.split(needle).length - 1;
}

suite('workspaceShellRenderer — navigation', () => {
    test('both groups render with aria-expanded and aria-controls', () => {
        const html = renderNavigation(createWorkspaceState());

        assert.strictEqual(count(html, 'data-toggle-group="agents"'), 1);
        assert.strictEqual(count(html, 'data-toggle-group="chats"'), 1);
        assert.ok(html.includes('aria-expanded="true"'));
        assert.ok(html.includes('aria-controls="cw-entries-agents"'));
        assert.ok(html.includes('aria-controls="cw-entries-chats"'));
        assert.ok(html.includes('role="list"'));
    });

    test('exactly one entry is current, and it is in the active group', () => {
        const html = renderNavigation(stateAt('chats', 'search'));
        assert.strictEqual(count(html, 'aria-current="page"'), 1);
        assert.ok(html.includes('data-section="chats" data-sub="search" aria-current="page"'));
        assert.ok(!html.includes('data-section="agents" data-sub="live" aria-current="page"'));
    });

    test('a collapsed group hides its entries but keeps its header', () => {
        const html = renderNavigation(setGroupExpanded(createWorkspaceState(), 'agents', false));

        assert.ok(html.includes('data-toggle-group="agents"'));
        assert.ok(html.includes('aria-expanded="false"'));
        assert.ok(/id="cw-entries-agents" role="list" hidden/.test(html), 'collapsed list must be hidden');
        assert.ok(!/id="cw-entries-chats" role="list" hidden/.test(html), 'the other group stays open');
    });

    test('labels are escaped, so an HTML title is inert', () => {
        const state = createWorkspaceState();
        state.groups[0].label = '<script>alert(1)</script>';
        state.groups[0].entries[0].label = '<img src=x onerror=alert(2)>';

        const html = renderNavigation(state);
        assert.ok(!html.includes('<script>alert(1)</script>'));
        assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
        assert.ok(html.includes('&lt;img src=x onerror=alert(2)&gt;'));
    });

    test('no groups available is an explicit state, not an empty pane', () => {
        const state = createWorkspaceState();
        state.groups = [];
        const html = renderNavigation(state);
        assert.ok(html.includes('No areas are available.'));
    });
});

suite('workspaceShellRenderer — main region', () => {
    test('the Agents placeholder says what actually exists today', () => {
        const html = renderMainRegion(stateAt('agents', 'live'), ENABLED);
        assert.ok(html.includes('Live Dashboard'));
        assert.ok(html.includes('Phase 5'));
        assert.ok(!html.includes('cw-note-warning'), 'no warning when the feature is enabled');
    });

    test('a wired Agents section replaces the placeholder with its own markup', () => {
        const html = renderMainRegion(stateAt('agents', 'live'), {
            agentsEnabled: true,
            agentsSectionHtml: '<div class="cw-agents-section" data-agent-mode="live"></div>',
        });
        assert.ok(html.includes('cw-agents-section'));
        assert.ok(html.includes('Live Dashboard'), 'the shell still owns the page heading');
        assert.ok(!html.includes('Phase 5'), 'the placeholder is gone once the controller is wired');
    });

    test('a disabled Agent Observatory is explained, not hidden', () => {
        const html = renderMainRegion(stateAt('agents', 'completed'), { agentsEnabled: false });
        assert.ok(html.includes('The Agent Observatory is disabled'));
        assert.ok(html.includes('chatwizard.agents.enabled'));
    });

    test('a source failure notice is shown and escaped', () => {
        const html = renderMainRegion(stateAt('agents', 'live'), {
            agentsEnabled: true,
            agentsNotice: 'source failed: <bad>',
        });
        assert.ok(html.includes('source failed: &lt;bad&gt;'));
        assert.ok(!html.includes('<bad>'));
    });

    test('every Chats entry renders its proxy, with a button only when a command exists', () => {
        for (const proxy of CHATS_ROUTE_PROXIES) {
            const html = renderMainRegion(stateAt('chats', proxy.route), ENABLED);
            assert.ok(html.includes(escapeHtml(proxy.label)), `${proxy.route} label`);
            assert.ok(html.includes('Proxy') || html.includes('Entities row'), `${proxy.route} proxy note`);
            if (proxy.command) {
                assert.ok(html.includes(`data-open-chats="${proxy.route}"`), `${proxy.route} button`);
            } else {
                assert.ok(!html.includes(`data-open-chats="${proxy.route}"`), `${proxy.route} must not fake a button`);
            }
        }
    });

    test('a Chats entry without a command says so instead of inventing one', () => {
        const html = renderMainRegion(stateAt('chats', 'entities'), ENABLED);
        assert.ok(html.includes('Entities row lives inside the session reader'));
        assert.ok(!html.includes('data-open-chats'));
    });
});

suite('workspaceShellRenderer — the document', () => {
    test('CSP names no external host and no script/file source', () => {
        const html = renderWorkspaceShell({ state: createWorkspaceState(), context: ENABLED });

        assert.ok(html.includes("default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;"));
        assert.ok(!/https?:\/\//.test(html), 'no http(s) reference anywhere');
        assert.ok(!/<script[^>]+src=/.test(html), 'no external script');
        assert.ok(!/<link[^>]+href=/.test(html), 'no stylesheet link');
    });

    test('the shell has the navigation, main and details landmarks', () => {
        const html = renderWorkspaceShell({ state: createWorkspaceState(), context: ENABLED });

        assert.ok(html.includes('role="navigation"'));
        assert.ok(html.includes('aria-label="Chat Wizard workspace"'));
        assert.ok(html.includes('id="cw-main"'));
        assert.ok(html.includes('role="main"'));
        assert.ok(html.includes('role="status"'));
        assert.ok(html.includes('aria-live="polite"'));
    });

    test('collapsing a group never removes the main region', () => {
        const collapsed = setGroupExpanded(createWorkspaceState(), 'agents', false);
        const html = renderWorkspaceShell({ state: collapsed, context: ENABLED });
        assert.ok(html.includes('id="cw-main"'));
        assert.ok(html.includes('data-route="agents/live"'));
    });

    test('the script posts intents and keeps keyboard navigation inside the nav', () => {
        const html = renderWorkspaceShell({ state: createWorkspaceState(), context: ENABLED });

        assert.ok(html.includes('acquireVsCodeApi()'));
        assert.ok(html.includes("post({ type: 'ready' })"));
        assert.ok(html.includes("type: 'toggleGroup'"));
        assert.ok(html.includes("type: 'navigate'"));
        assert.ok(html.includes("type: 'openChatsFeature'"));
        for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
            assert.ok(html.includes(key), `keyboard handling for ${key}`);
        }
    });

    test('the script posts the Agents intents and measures density without oscillating', () => {
        const html = renderWorkspaceShell({ state: createWorkspaceState(), context: ENABLED });

        // Phase 8: card activation posts `openAgentDetails` (with its region), the
        // drawer owns the rest of the interaction contract, and `activateCard` is gone.
        for (const intent of [
            "type: 'setMode'", "type: 'openAgentDetails'", "type: 'setDetailsFocus'",
            "type: 'closeDetails'", "type: 'openSession'", "type: 'setLayout'",
            "type: 'setDensity'", "type: 'refresh'",
        ]) {
            assert.ok(html.includes(intent), `the section must post ${intent}`);
        }
        assert.ok(!html.includes("type: 'activateCard'"), 'the superseded intent is gone');
        assert.ok(html.includes('ResizeObserver'), 'one observer supplies the density tier');
        assert.ok(html.includes('hysteresis'), 'a card on a tier boundary must not flip between tiers');
        for (const boundary of ['220', '180', '140', '700']) {
            assert.ok(html.includes(boundary), `the ${boundary}px boundary is part of the measurement`);
        }
        for (const key of ['ArrowRight', 'ArrowLeft', 'Escape']) {
            assert.ok(html.includes(key), `the keyboard contract must include ${key}`);
        }
    });

    test('the narrow layout keeps labels truncating instead of scrolling sideways', () => {
        const html = renderWorkspaceShell({ state: createWorkspaceState(), context: ENABLED });

        assert.ok(html.includes('@media (max-width: 520px)'));
        assert.ok(html.includes('text-overflow: ellipsis'));
        assert.ok(html.includes('overflow-x: hidden'));
        assert.ok(html.includes('grid-template-columns: 124px minmax(0, 1fr)'));
    });

    test('the main region is the only scroll container, so the mode header can pin', () => {
        const html = renderWorkspaceShell({ state: createWorkspaceState(), context: ENABLED });

        assert.ok(/\.cw-workspace \{[^}]*grid-template-rows: minmax\(0, 1fr\)[^}]*height: 100vh/.test(html),
            'the shell must be exactly one viewport tall, or the document scrolls instead of the main region');
        assert.ok(!html.includes('min-height: 100vh'),
            'a shell that grows with its content scrolls the page, which stops position: sticky from pinning');
        assert.ok(/\.cw-main \{[^}]*min-height: 0;[^}]*overflow: auto/.test(html),
            'the main region owns the scroll');
        assert.ok(/body \{[^}]*overflow-y: hidden/.test(html),
            'the document itself never scrolls');
    });

    test('focus restore targets the mode tab, not the section container sharing data-agent-mode', () => {
        const html = renderWorkspaceShell({ state: createWorkspaceState(), context: ENABLED });

        assert.ok(html.includes('main.querySelector(\'[role="tab"][data-agent-mode="\''),
            'the re-render must find the tab button; `.cw-agents-section` is a div and cannot take focus');
        assert.ok(html.includes('main.querySelectorAll(\'[role="tab"][data-agent-mode]\')'),
            'arrow keys must cycle the three tabs, not the section container');
        assert.ok(!html.includes('querySelectorAll(\'[data-agent-mode]\')'),
            'an unscoped query also picks up `.cw-agents-section` and breaks the roving tabindex');
    });

    test('the posted view model carries the route announcement', () => {
        const view = buildWorkspaceViewModel(stateAt('chats', 'timeline'), ENABLED);
        assert.strictEqual(view.announcement, 'Chats — Timeline');
        assert.ok(view.navHtml.includes('data-section="chats" data-sub="timeline" aria-current="page"'));
        assert.ok(view.mainHtml.includes('data-route="chats/timeline"'));
    });
});

