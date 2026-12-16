/**
 * src/workspace/workspaceShellRenderer.ts
 *
 * Pure HTML for the unified workspace shell (Appendix H).
 *
 * Layout is the conventional **primary nav → secondary nav → main content**
 * shape, not a clone of the sidebar: two collapsible groups of short entries on
 * the left, the selected feature owning the whole main region. Inline CSS only —
 * no external host, no CDN, no motion (CSP lives in the panel).
 *
 * Every interpolated string goes through `escapeHtml()`, including labels and
 * notices, so a title such as `<script>alert(1)</script>` is inert.
 *
 * Phase 9 adds the client half of the 1 Hz tick: `<main>` carries the snapshot
 * generation the current DOM was rendered from (`data-agent-generation`), and a
 * `agentsTick` message may replace only the `[data-card-cell]` nodes whose
 * visible values moved (plus the open drawer's `[data-drawer-elapsed]`), keeping
 * every other node — and the scroll position and caret — untouched.
 *
 * Pure: no `vscode`, no DOM.
 */

import { escapeHtml } from '../views/sessionRenderer';
import { cwThemeCss } from '../webview/cwTheme';
import { agentDashboardCss } from '../agents/agentCardRenderer';
import { agentDrawerCss } from '../agents/agentDetailsRenderer';
import { agentFilterBarCss } from '../agents/agentFilterBar';
import { agentOutcomeEncodingCss } from '../agents/agentOutcomeEncoding';
import { agentStatusEncodingCss } from '../agents/agentStatusEncoding';
import { agentSummaryStripCss } from '../agents/agentSummaryStrip';
import { ChatsRoute, WorkspaceLayoutState, WorkspaceNavEntry, WorkspaceNavGroup, WorkspaceShellContext, WorkspaceViewModel } from './types';
import { chatsProxyFor } from './chatsWorkspace';
import { announcementFor, entryLabelFor, groupLabelFor } from './workspaceNavigation';
import { renderTargetFor, routeKey } from './workspaceRouter';

/** One nav entry as a real button; the client reads only these `data-` attributes. */
function renderEntry(entry: WorkspaceNavEntry, active: boolean): string {
    const current = active ? ' aria-current="page"' : '';
    return `<li><button type="button" class="cw-nav-entry${active ? ' cw-nav-entry-active' : ''}"`
        + ` data-section="${escapeHtml(entry.route.section)}" data-sub="${escapeHtml(String(entry.route.sub))}"`
        + `${current}><span class="cw-entry-label">${escapeHtml(entry.label)}</span></button></li>`;
}

/** One group: a real button header (`aria-expanded`/`aria-controls`) plus its entries. */
function renderGroup(group: WorkspaceNavGroup, route: WorkspaceLayoutState['route']): string {
    const chevron = group.expanded ? '▾' : '▸';
    const hidden = group.expanded ? '' : ' hidden';
    const entries = group.entries
        .map((entry) => renderEntry(entry, entry.route.section === route.section && entry.route.sub === route.sub))
        .join('');
    return `<div class="cw-group" data-group="${escapeHtml(group.id)}">`
        + `<button type="button" class="cw-group-header" data-toggle-group="${escapeHtml(group.id)}"`
        + ` aria-expanded="${group.expanded ? 'true' : 'false'}" aria-controls="cw-entries-${escapeHtml(group.id)}">`
        + `<span class="cw-chevron" aria-hidden="true">${chevron}</span>`
        + `<span class="cw-group-label">${escapeHtml(group.label)}</span>`
        + `</button>`
        + `<ul class="cw-group-entries" id="cw-entries-${escapeHtml(group.id)}" role="list"${hidden}>${entries}</ul>`
        + `</div>`;
}

/** Inner HTML of the left navigation; also sent on every route/expansion change. */
export function renderNavigation(state: WorkspaceLayoutState): string {
    const groups = state.groups.length > 0
        ? state.groups.map((group) => renderGroup(group, state.route)).join('')
        : '<p class="cw-nav-empty">No areas are available.</p>';
    return `<div class="cw-nav-brand">Chat Wizard</div>${groups}`;
}

/** The disabled/source-failure notices the Agents section must never hide. */
function renderAgentsNotices(context: WorkspaceShellContext): string {
    const notices: string[] = [];
    if (!context.agentsEnabled) {
        notices.push(
            '<p class="cw-note cw-note-warning" role="note">The Agent Observatory is disabled '
            + '(<code>chatwizard.agents.enabled</code> = false). Live derivation and execution-history '
            + 'writes are off; the Chats section still works.</p>'
        );
    }
    if (context.agentsNotice) {
        notices.push(`<p class="cw-note cw-note-warning" role="note">${escapeHtml(context.agentsNotice)}</p>`);
    }
    return notices.join('');
}

/** What each Agents route renders until its controller lands (Phase 5). */
const AGENTS_PLACEHOLDER: Readonly<Record<string, string>> = {
    live: 'The live agent grid renders here in Phase 5: one card per execution, Live by default, with the details drawer following in Phase 8.',
    completed: 'Completed executions render here in Phase 5, read from the durable history so they survive a restart.',
    history: 'Execution history renders here in Phase 5 as the full, filterable archive of terminal executions.',
};

function pageHeading(state: WorkspaceLayoutState, label: string): string {
    return `<h1 class="cw-page-heading" id="cw-page-heading" tabindex="-1">${escapeHtml(label)}</h1>`
        + `<p class="cw-page-subtitle">${escapeHtml(groupLabelFor(state.route.section))}</p>`;
}

function renderAgentsRegion(state: WorkspaceLayoutState, context: WorkspaceShellContext): string {
    const feature = String(state.route.sub);
    const heading = pageHeading(state, entryLabelFor(state.route)) + renderAgentsNotices(context);
    // Phase 5: the Agents section controller owns this region's body.
    if (context.agentsSectionHtml) {
        return heading + context.agentsSectionHtml;
    }
    const placeholder = AGENTS_PLACEHOLDER[feature]
        ?? 'This Agents page is declared by the workspace route model but has no view yet.';
    return heading
        + `<section class="cw-panel"><p class="cw-panel-text">${escapeHtml(placeholder)}</p>`
        + '<p class="cw-note">Shell, navigation and persisted route are in place; this section is wired to its controller in Phase 5.</p>'
        + '</section>';
}

function renderChatsRegion(state: WorkspaceLayoutState): string {
    const feature = state.route.sub as ChatsRoute;
    const proxy = chatsProxyFor(String(feature));
    const heading = pageHeading(state, proxy?.label ?? String(feature));
    if (!proxy) {
        return heading
            + '<section class="cw-panel"><p class="cw-panel-text">This Chats feature is not declared by the workspace route table.</p></section>';
    }
    const action = proxy.command
        ? `<button type="button" class="cw-button" data-open-chats="${escapeHtml(String(proxy.route))}">Open existing view</button>`
        : '';
    return heading
        + `<section class="cw-panel"><h2 class="cw-panel-title">${escapeHtml(proxy.label)}</h2>`
        + `<p class="cw-panel-text">${escapeHtml(proxy.description)}</p>`
        + `<p class="cw-note">${escapeHtml(proxy.proxyNote)}</p>${action}</section>`;
}

/** Inner HTML of the main region for the active route. */
export function renderMainRegion(state: WorkspaceLayoutState, context: WorkspaceShellContext): string {
    const target = renderTargetFor(state.route);
    const body = target.section === 'agents'
        ? renderAgentsRegion(state, context)
        : renderChatsRegion(state);
    return `<div class="cw-page" data-route="${escapeHtml(routeKey(state.route))}">${body}</div>`;
}

/** Everything the panel posts after every route/expansion change. */
export function buildWorkspaceViewModel(
    state: WorkspaceLayoutState,
    context: WorkspaceShellContext,
): WorkspaceViewModel {
    return {
        navHtml: renderNavigation(state),
        mainHtml: renderMainRegion(state, context),
        announcement: announcementFor(state),
    };
}


/** Shell CSS. No motion, no external font, no image: only theme variables. */
const WORKSPACE_CSS = `
html, body { height: 100%; }
body {
  margin: 0;
  padding: 0;
  font-family: var(--vscode-font-family, sans-serif);
  font-size: var(--vscode-font-size, 13px);
  line-height: 1.5;
  color: var(--vscode-editor-foreground);
  background: var(--vscode-editor-background);
  overflow-x: hidden;
  overflow-y: hidden;
}
* { box-sizing: border-box; }
/*
 * The shell is exactly one viewport tall and owns one scroll container per
 * pane. A fixed height (not min-height) is what makes .cw-main the scroller: a
 * document that grows with its content scrolls the whole page instead, and an
 * overflow:auto ancestor that never scrolls also stops position:sticky
 * descendants (the mode header) from pinning.
 */
.cw-workspace {
  display: grid;
  grid-template-columns: clamp(150px, 18vw, 230px) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  height: 100vh;
}
.cw-nav {
  min-width: 0;
  padding: 10px 8px 16px;
  border-right: 1px solid var(--cw-border, rgba(128,128,128,0.2));
  background: var(--cw-surface, transparent);
  overflow-y: auto;
  overflow-x: hidden;
}
.cw-nav-brand {
  padding: 2px 6px 10px;
  font-size: 0.75em;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  opacity: 0.6;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cw-group { display: flex; flex-direction: column; min-width: 0; margin-bottom: 6px; }
.cw-group-header {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px;
  border: none;
  border-radius: var(--cw-radius-sm, 5px);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 0.8em;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  text-align: left;
  cursor: pointer;
  opacity: 0.8;
}
.cw-group-header:hover { background: var(--cw-surface-raised, rgba(128,128,128,0.12)); opacity: 1; }
.cw-chevron { width: 0.9em; flex: 0 0 auto; text-align: center; }
.cw-group-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cw-group-entries { display: flex; flex-direction: column; gap: 1px; margin: 0; padding: 0 0 4px; list-style: none; }
.cw-group-entries[hidden] { display: none; }
.cw-nav-entry {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 6px 8px 6px 22px;
  border: none;
  border-radius: var(--cw-radius-sm, 5px);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 0.92em;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cw-nav-entry:hover { background: var(--cw-surface-raised, rgba(128,128,128,0.12)); }
.cw-nav-entry-active {
  background: var(--cw-surface-subtle, rgba(128,128,128,0.18));
  box-shadow: inset 2px 0 0 var(--cw-accent, #5B8AF5);
  font-weight: 600;
}
.cw-entry-label { overflow: hidden; text-overflow: ellipsis; }
.cw-group-header:focus-visible,
.cw-nav-entry:focus-visible,
.cw-button:focus-visible {
  outline: 2px solid var(--vscode-focusBorder, var(--cw-accent, #5B8AF5));
  outline-offset: -2px;
}
.cw-nav-empty { margin: 0; padding: 6px; opacity: 0.65; font-size: 0.9em; }
.cw-main { min-width: 0; min-height: 0; overflow: auto; padding: 20px 24px 32px; }
.cw-page-heading { margin: 0 0 2px; font-size: 1.3em; font-weight: 600; }
.cw-page-heading:focus { outline: none; }
.cw-page-subtitle { margin: 0 0 16px; font-size: 0.85em; letter-spacing: 0.04em; text-transform: uppercase; opacity: 0.55; }
.cw-panel {
  max-width: 760px;
  padding: 16px 18px;
  border: 1px solid var(--cw-border, rgba(128,128,128,0.2));
  border-radius: var(--cw-radius, 8px);
  background: var(--cw-surface-raised, rgba(128,128,128,0.08));
}
.cw-panel-title { margin: 0 0 6px; font-size: 1em; font-weight: 600; }
.cw-panel-text { margin: 0 0 8px; }
.cw-note { margin: 8px 0 0; font-size: 0.9em; opacity: 0.7; }
.cw-note-warning {
  margin: 0 0 14px;
  padding: 8px 10px;
  border-left: 3px solid var(--vscode-editorWarning-foreground, #cca700);
  background: var(--cw-surface-subtle, rgba(128,128,128,0.12));
  opacity: 1;
}
.cw-note code { font-family: var(--vscode-editor-font-family, monospace); font-size: 0.95em; }
.cw-button {
  margin-top: 10px;
  padding: 6px 14px;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius-sm, 5px);
  background: var(--cw-accent, #5B8AF5);
  color: var(--cw-accent-text, #ffffff);
  font: inherit;
  font-size: 0.9em;
  cursor: pointer;
}
.cw-button:hover { background: var(--cw-accent-hover, #4a7ae0); }
.cw-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
@media (max-width: 520px) {
  .cw-workspace { grid-template-columns: 124px minmax(0, 1fr); }
  .cw-nav-brand { display: none; }
  .cw-nav { padding: 8px 4px 12px; }
  .cw-nav-entry { padding-left: 10px; font-size: 0.86em; }
  .cw-main { padding: 14px 12px 24px; }
  .cw-page-heading { font-size: 1.15em; }
}
`;


/**
 * Shell behaviour. Kept to navigation plumbing: post intents, paint the posted
 * HTML, restore focus and announce the new page. No data logic lives here.
 */
const WORKSPACE_SCRIPT = `
(function () {
  var vscode = acquireVsCodeApi();
  var nav = document.getElementById('cw-nav');
  var main = document.getElementById('cw-main');

  function post(message) { vscode.postMessage(message); }

  function escapeValue(value) {
    return window.CSS && window.CSS.escape ? window.CSS.escape(value) : String(value);
  }

  function focusKey(el) {
    if (!el || !el.getAttribute) { return ''; }
    var group = el.getAttribute('data-toggle-group');
    if (group) { return 'group:' + group; }
    var section = el.getAttribute('data-section');
    if (section) { return 'entry:' + section + '/' + el.getAttribute('data-sub'); }
    return '';
  }

  function captureFocus() {
    return nav && nav.contains(document.activeElement) ? focusKey(document.activeElement) : '';
  }

  function findByKey(key) {
    if (!key) { return null; }
    if (key.indexOf('group:') === 0) {
      return nav.querySelector('[data-toggle-group="' + escapeValue(key.slice(6)) + '"]');
    }
    if (key.indexOf('entry:') === 0) {
      var parts = key.slice(6).split('/');
      var sub = parts.slice(1).join('/');
      return nav.querySelector('[data-section="' + escapeValue(parts[0]) + '"][data-sub="' + escapeValue(sub) + '"]');
    }
    return null;
  }

  // ── Agents section: density, focus and activation (Phase 5) ────────────
  function currentDensity() {
    if (!main) { return ''; }
    var grid = main.querySelector('.cw-agent-grid');
    return grid ? (grid.getAttribute('data-density') || '') : '';
  }

  var lastDensity = currentDensity();
  /** Wide is 700 px or more, otherwise narrow (Appendix G.3): one observer, one decision. */
  var lastLayout = '';

  function measureLayout() {
    if (!main) { return; }
    var width = main.getBoundingClientRect().width;
    if (!width) { return; }
    var layout = width >= 700 ? 'wide' : 'narrow';
    if (layout === lastLayout) { return; }
    lastLayout = layout;
    post({ type: 'setLayout', layout: layout });
  }

  /**
   * What a focused element is, across a re-render (Phase 5 + Phase 7).
   * Filter inputs keep their caret; cards, tabs, chips and actions keep focus.
   */
  function mainFocusKey(el) {
    if (!el || !el.getAttribute) { return ''; }
    var input = el.getAttribute('data-filter-input');
    if (input) { return 'input:' + input; }
    var select = el.getAttribute('data-filter-select');
    if (select) { return 'select:' + select; }
    var focus = el.getAttribute('data-filter-focus');
    if (focus) { return 'focus:' + focus; }
    var ack = el.getAttribute('data-ack-id');
    if (ack) { return 'ack:' + ack; }
    var filterStatus = el.getAttribute('data-filter-status');
    if (filterStatus) { return 'status:' + filterStatus; }
    // Drawer (Phase 8): the tab, its heading and its actions keep focus.
    var drawerTab = el.getAttribute('data-drawer-section');
    if (drawerTab) { return 'dt:' + drawerTab; }
    var drawerHeading = el.getAttribute('data-drawer-heading');
    if (drawerHeading) { return 'dh:' + drawerHeading; }
    if (el.hasAttribute('data-drawer-back')) { return 'dback'; }
    if (el.hasAttribute('data-drawer-close')) { return 'dclose'; }
    if (el.hasAttribute('data-open-session')) { return 'dsession'; }
    var card = el.getAttribute('data-card-id');
    if (card) { return 'card:' + card; }
    if (el.getAttribute('role') === 'tab' && el.getAttribute('data-agent-mode')) {
      return 'mode:' + el.getAttribute('data-agent-mode');
    }
    return '';
  }

  function captureMainFocus() {
    if (!main || !main.contains(document.activeElement)) { return { key: '', start: null, end: null }; }
    var el = document.activeElement;
    return {
      key: mainFocusKey(el),
      start: typeof el.selectionStart === 'number' ? el.selectionStart : null,
      end: typeof el.selectionEnd === 'number' ? el.selectionEnd : null
    };
  }

  function findMainByKey(key) {
    if (!key || !main) { return null; }
    var selector = '';
    if (key.indexOf('card:') === 0) { selector = '[data-card-id="' + escapeValue(key.slice(5)) + '"]'; }
    else if (key.indexOf('dt:') === 0) { selector = '[data-drawer-section="' + escapeValue(key.slice(3)) + '"]'; }
    else if (key.indexOf('dh:') === 0) { selector = '[data-drawer-heading="' + escapeValue(key.slice(3)) + '"]'; }
    else if (key === 'dback') { selector = '[data-drawer-back]'; }
    else if (key === 'dclose') { selector = '[data-drawer-close]'; }
    else if (key === 'dsession') { selector = '[data-open-session]'; }
    else if (key.indexOf('mode:') === 0) {
      // The tab, not the .cw-agents-section container: that div carries the same
      // data-agent-mode value but cannot take focus, so focusing it would
      // silently drop keyboard focus on the floor after every re-render.
      return main.querySelector('[role="tab"][data-agent-mode="' + escapeValue(key.slice(5)) + '"]');
    }
    else if (key.indexOf('input:') === 0) { selector = '[data-filter-input="' + escapeValue(key.slice(6)) + '"]'; }
    else if (key.indexOf('select:') === 0) { selector = '[data-filter-select="' + escapeValue(key.slice(7)) + '"]'; }
    else if (key.indexOf('focus:') === 0) { selector = '[data-filter-focus="' + escapeValue(key.slice(6)) + '"]'; }
    else if (key.indexOf('ack:') === 0) { selector = '[data-ack-id="' + escapeValue(key.slice(4)) + '"]'; }
    else if (key.indexOf('status:') === 0) { selector = '[data-filter-status="' + escapeValue(key.slice(7)) + '"]'; }
    if (!selector) { return null; }
    return main.querySelector(selector);
  }

  /** The statuses currently pressed, gathered from the one place they are drawn. */
  function pressedStatuses() {
    var values = [];
    if (!main) { return values; }
    var chips = main.querySelectorAll('[data-filter-status][aria-pressed="true"]');
    for (var index = 0; index < chips.length; index++) {
      var value = chips[index].getAttribute('data-filter-status');
      if (value && values.indexOf(value) < 0) { values.push(value); }
    }
    return values;
  }

  function toggleStatus(status) {
    var values = pressedStatuses();
    var at = values.indexOf(status);
    if (at >= 0) { values.splice(at, 1); } else { values.push(status); }
    post({ type: 'setFilter', filter: { statuses: values } });
  }

  /**
   * One observation point for every card width (Appendix F).
   *
   * The tier is decided here and applied by the extension, so the card markup
   * and the CSS never disagree about what a tier shows. A small hysteresis band
   * keeps a card that sits exactly on a boundary (220/180/140 px) from flipping
   * between two tiers on every render — the flip would change the card's own
   * height and could toggle the scrollbar, which changes the measured width
   * again: a layout feedback loop, not a feature.
   */
  function densityForWidth(width, current) {
    var hysteresis = 8;
    if (current === 'xl' && width >= 220 - hysteresis) { return 'xl'; }
    if (current === 'l' && width >= 180 - hysteresis && width < 220 + hysteresis) { return 'l'; }
    if (current === 'm' && width >= 140 - hysteresis && width < 180 + hysteresis) { return 'm'; }
    if (current === 's' && width < 140 + hysteresis) { return 's'; }
    return width >= 220 ? 'xl' : (width >= 180 ? 'l' : (width >= 140 ? 'm' : 's'));
  }

  function measureDensity() {
    if (!main) { return; }
    var card = main.querySelector('.cw-agent-card');
    if (!card) { return; }
    var width = card.getBoundingClientRect().width;
    if (!width) { return; }
    var density = densityForWidth(width, lastDensity);
    if (density === lastDensity) { return; }
    lastDensity = density;
    post({ type: 'setDensity', density: density });
  }

  function render(payload) {
    var previous = captureFocus();
    var previousMain = captureMainFocus();
    var scrollTop = main ? main.scrollTop : 0;
    // The drawer's focus contract (G.4) survives a re-render: remember whether
    // it was open and which card opened it.
    var previousDrawer = main ? main.querySelector('#cw-agent-drawer') : null;
    var drawerReturn = previousDrawer ? previousDrawer.getAttribute('data-drawer-return') : '';
    nav.innerHTML = payload.navHtml;
    if (main) {
      main.innerHTML = payload.mainHtml;
      main.scrollTop = scrollTop;
      // Phase 9: the generation a tick must match before patching this DOM.
      main.setAttribute('data-agent-generation',
        payload.snapshot ? String(payload.snapshot.generation) : '');
    }
    lastDensity = currentDensity();
    var target = findByKey(previous);
    if (target && typeof target.focus === 'function') { target.focus(); }
    var drawer = main ? main.querySelector('#cw-agent-drawer') : null;
    if (drawer) {
      if (!previousDrawer || previousMain.key === '') {
        // Opened: focus moves to the selected section's heading (G.4).
        var heading = drawer.querySelector('[data-drawer-heading]:not([hidden])')
          || drawer.querySelector('[data-drawer-section][aria-selected="true"]');
        if (heading && typeof heading.focus === 'function') { heading.focus(); }
      } else {
        var drawerTarget = findMainByKey(previousMain.key);
        if (drawerTarget && typeof drawerTarget.focus === 'function') { drawerTarget.focus(); }
      }
    } else if (previousDrawer && drawerReturn) {
      // Closed: focus returns to the card that opened it, scrolled into view (G.4).
      var origin = main.querySelector('[data-card-id="' + escapeValue(drawerReturn) + '"]');
      if (origin && typeof origin.focus === 'function') {
        origin.focus();
        if (typeof origin.scrollIntoView === 'function') {
          origin.scrollIntoView({ block: 'nearest' });
        }
      }
    } else {
      var mainTarget = findMainByKey(previousMain.key);
      if (mainTarget && typeof mainTarget.focus === 'function') {
        mainTarget.focus();
        // A re-render must not move the caret out of the middle of a typed goal.
        if (previousMain.start !== null && typeof mainTarget.setSelectionRange === 'function') {
          try { mainTarget.setSelectionRange(previousMain.start, previousMain.end); } catch (error) { /* not a text input */ }
        }
      }
    }
    var status = document.getElementById('cw-status');
    if (status) { status.textContent = payload.announcement || ''; }
  }

  nav.addEventListener('click', function (event) {
    var target = event.target && event.target.closest ? event.target.closest('[data-toggle-group],[data-section]') : null;
    if (!target) { return; }
    var group = target.getAttribute('data-toggle-group');
    if (group) { post({ type: 'toggleGroup', id: group }); return; }
    post({
      type: 'navigate',
      section: target.getAttribute('data-section'),
      sub: target.getAttribute('data-sub')
    });
  });

  main.addEventListener('click', function (event) {
    var target = event.target && event.target.closest
      ? event.target.closest('[role="tab"][data-agent-mode],[data-card-id],[data-region],[data-drawer-section],'
        + '[data-drawer-close],[data-drawer-back],[data-open-session],[data-agents-retry],[data-open-chats],'
        + '[data-ack-id],[data-filter-status],[data-filter-problematic],[data-filter-conversations],'
        + '[data-filter-clear],[data-filter-widen],[data-filter-session]')
      : null;
    if (!target) { return; }

    // Drawer controls (Phase 8).
    var drawerSection = target.getAttribute('data-drawer-section');
    if (drawerSection) { post({ type: 'setDetailsFocus', section: drawerSection }); return; }
    if (target.hasAttribute('data-drawer-close') || target.hasAttribute('data-drawer-back')) {
      var drawer = main.querySelector('#cw-agent-drawer');
      post({
        type: 'closeDetails',
        returnFocusTo: drawer ? drawer.getAttribute('data-drawer-return') : null
      });
      return;
    }
    var openSessionId = target.getAttribute('data-open-session');
    if (openSessionId) { post({ type: 'openSession', sessionId: openSessionId }); return; }

    // Acknowledgement (Phase 7).
    var ackId = target.getAttribute('data-ack-id');
    if (ackId) {
      post({
        type: 'acknowledgeExecution',
        executionId: ackId,
        acknowledged: target.getAttribute('data-ack-acknowledged') !== 'true'
      });
      return;
    }

    // ── Filters (Phase 7) ────────────────────────────────────────────────
    if (target.hasAttribute('data-filter-clear')) { post({ type: 'clearFilters' }); return; }
    if (target.hasAttribute('data-filter-widen')) { post({ type: 'setFilter', filter: { timePreset: '24h' } }); return; }
    var filterStatus = target.getAttribute('data-filter-status');
    if (filterStatus) { toggleStatus(filterStatus); return; }
    if (target.hasAttribute('data-filter-problematic')) {
      post({ type: 'setFilter', filter: { onlyProblematic: target.getAttribute('aria-pressed') !== 'true' } });
      return;
    }
    if (target.hasAttribute('data-filter-conversations')) {
      post({ type: 'setFilter', filter: { includeConversations: target.getAttribute('aria-pressed') !== 'true' } });
      return;
    }
    if (target.hasAttribute('data-filter-session')) {
      var sessionId = target.getAttribute('data-filter-session');
      post({
        type: 'setFilter',
        filter: {
          sessionId: sessionId || null,
          sessionLabel: target.getAttribute('data-session-label') || null
        }
      });
      return;
    }

    var mode = target.getAttribute('data-agent-mode');
    if (mode) { post({ type: 'setMode', mode: mode }); return; }

    // Card regions (Phase 8, G.1): a click opens the drawer at the region's
    // section. It no longer opens the session — that lives in Open session.
    var card = target.closest('[data-card-id]');
    if (card) {
      var regionEl = target.closest('[data-region]');
      var region = regionEl && card.contains(regionEl) ? regionEl.getAttribute('data-region') : 'card';
      post({ type: 'openAgentDetails', executionId: card.getAttribute('data-card-id'), region: region });
      return;
    }
    if (target.hasAttribute('data-agents-retry')) { post({ type: 'refresh' }); return; }
    post({ type: 'openChatsFeature', sub: target.getAttribute('data-open-chats') });
  });

  // ── Filter inputs: type-ahead goal, custom lower bound, session search ──
  var goalTimer = null;

  function filterSessionOptions(query) {
    if (!main) { return; }
    var list = main.querySelector('.cw-filter-options');
    if (!list) { return; }
    var needle = (query || '').trim().toLowerCase();
    var options = list.querySelectorAll('.cw-filter-option');
    for (var index = 0; index < options.length; index++) {
      var text = options[index].getAttribute('data-search-text') || '';
      options[index].hidden = needle.length > 0 && text.indexOf(needle) < 0;
    }
    var groups = list.querySelectorAll('.cw-filter-group');
    for (var groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      var sibling = groups[groupIndex].nextElementSibling;
      var visible = false;
      while (sibling && !sibling.classList.contains('cw-filter-group')) {
        if (sibling.classList.contains('cw-filter-option') && !sibling.hidden) { visible = true; }
        sibling = sibling.nextElementSibling;
      }
      groups[groupIndex].hidden = !visible;
    }
  }

  main.addEventListener('input', function (event) {
    var element = event.target;
    if (!element || !element.getAttribute) { return; }
    var search = element.getAttribute('data-filter-search');
    if (search === 'session') { filterSessionOptions(element.value); return; }
    var kind = element.getAttribute('data-filter-input');
    if (kind === 'goal') {
      // Typing is committed after a short pause: 120 ms is below the plan's
      // 150 ms allowance and keeps a 250-card grid from rebuilding per keystroke.
      var value = element.value;
      if (goalTimer) { clearTimeout(goalTimer); }
      goalTimer = setTimeout(function () {
        goalTimer = null;
        post({ type: 'setFilter', filter: { goal: value } });
      }, 120);
      return;
    }
    if (kind === 'from') {
      if (!element.value) { post({ type: 'setFilter', filter: { from: null } }); return; }
      var parsed = new Date(element.value + 'T00:00:00');
      if (!isNaN(parsed.getTime())) { post({ type: 'setFilter', filter: { from: parsed.toISOString() } }); }
    }
  });

  main.addEventListener('change', function (event) {
    var element = event.target;
    if (!element || !element.getAttribute) { return; }
    var kind = element.getAttribute('data-filter-select');
    if (kind === 'model') { post({ type: 'setFilter', filter: { model: element.value || null } }); return; }
    if (kind === 'time') { post({ type: 'setFilter', filter: { timePreset: element.value } }); }
  });

  // ── Phase 9: the 1 Hz tick patches only what moved ─────────────────────
  /**
   * A tick carries changed card cells (already rendered and escaped by the
   * extension) and, at most, the open drawer's elapsed text. Everything else —
   * the filter bar, the strip, the tabs, the drawer's event-derived sections —
   * is untouched, so an unchanged card keeps its DOM node, its scroll position
   * and the user's caret.
   */
  function patchAgentTick(payload) {
    if (!main) { return; }
    var generation = main.getAttribute('data-agent-generation');
    if (!generation || String(payload.generation) !== generation) { return; }
    var section = main.querySelector('.cw-agents-section');
    if (!section) { return; }
    if (section.getAttribute('data-agent-mode') !== payload.mode) { return; }
    // The section declares data-density (the same attribute the grid CSS reads).
    if (section.getAttribute('data-density') !== payload.density) { return; }

    var focus = captureMainFocus();
    var scrollTop = main.scrollTop;
    var holder = document.createElement('template');
    var cards = payload.cards || [];
    for (var index = 0; index < cards.length; index++) {
      var card = cards[index];
      if (!card || !card.cellId || typeof card.html !== 'string') { continue; }
      var cell = main.querySelector('[data-card-cell="' + escapeValue(card.cellId) + '"]');
      if (!cell) { continue; }
      holder.innerHTML = card.html;
      var next = holder.content && holder.content.firstElementChild
        ? holder.content.firstElementChild
        : holder.firstElementChild;
      if (!next) { continue; }
      cell.replaceWith(next);
    }
    main.scrollTop = scrollTop;

    var drawerValue = payload.drawer;
    if (drawerValue) {
      var drawer = main.querySelector('#cw-agent-drawer');
      if (drawer && drawer.getAttribute('data-drawer-id') === drawerValue.executionId) {
        var elapsed = drawer.querySelector('[data-drawer-elapsed]');
        if (elapsed) { elapsed.textContent = drawerValue.elapsed || ''; }
      }
    }

    var target = findMainByKey(focus.key);
    if (target && typeof target.focus === 'function') {
      target.focus();
      if (focus.start !== null && typeof target.setSelectionRange === 'function') {
        try { target.setSelectionRange(focus.start, focus.end); } catch (error) { /* not a text input */ }
      }
    }
  }

  main.addEventListener('keydown', function (event) {
    var active = document.activeElement;
    if (!active || !active.getAttribute) { return; }
    var key = event.key;

    if (active.getAttribute('role') === 'tab' && active.getAttribute('data-agent-mode')) {
      if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') { return; }
      var tabs = Array.prototype.slice.call(main.querySelectorAll('[role="tab"][data-agent-mode]'));
      if (tabs.length === 0) { return; }
      var index = tabs.indexOf(active);
      var nextIndex = index;
      if (key === 'ArrowRight') { nextIndex = index < 0 ? 0 : (index + 1) % tabs.length; }
      if (key === 'ArrowLeft') { nextIndex = index <= 0 ? tabs.length - 1 : index - 1; }
      if (key === 'Home') { nextIndex = 0; }
      if (key === 'End') { nextIndex = tabs.length - 1; }
      event.preventDefault();
      var nextTab = tabs[nextIndex];
      nextTab.focus();
      post({ type: 'setMode', mode: nextTab.getAttribute('data-agent-mode') });
      return;
    }

    if ((key === 'Enter' || key === ' ' || key === 'Spacebar') && active.getAttribute('data-card-id')) {
      event.preventDefault();
      // G.1: Enter/Space activates the card's default region (Overview).
      post({ type: 'openAgentDetails', executionId: active.getAttribute('data-card-id'), region: 'card' });
      return;
    }

    if (active.getAttribute('data-drawer-section')
      && (key === 'ArrowRight' || key === 'ArrowLeft' || key === 'Home' || key === 'End')) {
      var drawerTabs = Array.prototype.slice.call(main.querySelectorAll('[data-drawer-section]'));
      if (drawerTabs.length === 0) { return; }
      var drawerIndex = drawerTabs.indexOf(active);
      var nextDrawerIndex = drawerIndex;
      if (key === 'ArrowRight') { nextDrawerIndex = drawerIndex < 0 ? 0 : (drawerIndex + 1) % drawerTabs.length; }
      if (key === 'ArrowLeft') { nextDrawerIndex = drawerIndex <= 0 ? drawerTabs.length - 1 : drawerIndex - 1; }
      if (key === 'Home') { nextDrawerIndex = 0; }
      if (key === 'End') { nextDrawerIndex = drawerTabs.length - 1; }
      event.preventDefault();
      var nextDrawerTab = drawerTabs[nextDrawerIndex];
      post({ type: 'setDetailsFocus', section: nextDrawerTab.getAttribute('data-drawer-section') });
      nextDrawerTab.focus();
      return;
    }

    if (key === 'Escape') {
      var openDrawerEl = main.querySelector('#cw-agent-drawer');
      if (openDrawerEl) {
        event.preventDefault();
        post({ type: 'closeDetails', returnFocusTo: openDrawerEl.getAttribute('data-drawer-return') });
      }
      return;
    }

    if (key === 'Tab') {
      // Only narrow traps focus: in wide the grid must stay usable (G.4).
      var trap = main.querySelector('#cw-agent-drawer[data-drawer-layout="narrow"]');
      if (!trap) { return; }
      var focusables = Array.prototype.slice.call(trap.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      )).filter(function (el) { return el.offsetParent !== null; });
      if (focusables.length === 0) { return; }
      var firstFocusable = focusables[0];
      var lastFocusable = focusables[focusables.length - 1];
      if (!event.shiftKey && active === lastFocusable) { event.preventDefault(); firstFocusable.focus(); }
      if (event.shiftKey && active === firstFocusable) { event.preventDefault(); lastFocusable.focus(); }
    }
  });

  nav.addEventListener('keydown', function (event) {
    var key = event.key;
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') { return; }
    var entries = Array.prototype.slice.call(nav.querySelectorAll('.cw-nav-entry')).filter(function (el) {
      return el.offsetParent !== null;
    });
    if (entries.length === 0) { return; }
    var index = entries.indexOf(document.activeElement);
    var next = index;
    if (key === 'ArrowDown') { next = index < 0 ? 0 : Math.min(entries.length - 1, index + 1); }
    if (key === 'ArrowUp') { next = index <= 0 ? 0 : index - 1; }
    if (key === 'Home') { next = 0; }
    if (key === 'End') { next = entries.length - 1; }
    if (next !== index) { event.preventDefault(); entries[next].focus(); }
  });

  window.addEventListener('message', function (event) {
    var message = event.data;
    if (!message) { return; }
    if (message.type === 'agentsTick') { patchAgentTick(message); return; }
    if (message.type !== 'navigation') { return; }
    render(message);
  });

  // One observation point drives both the density tier (Appendix F) and the
  // drawer layout (Appendix G.3) — never a second observer.
  if (typeof window.ResizeObserver === 'function' && main) {
    var sizeObserver = new window.ResizeObserver(function () {
      measureDensity();
      measureLayout();
    });
    sizeObserver.observe(main);
  }

  measureLayout();
  post({ type: 'ready' });
})();
`;

/** Options for the full shell document. */
export interface WorkspaceShellOptions {
    state: WorkspaceLayoutState;
    context: WorkspaceShellContext;
}

/**
 * The complete Webview document for the workspace.
 *
 * The initial nav/main regions are server-rendered from the restored state, so
 * the first paint is already correct even before the webview answers `ready`.
 */
export function renderWorkspaceShell(options: WorkspaceShellOptions): string {
    const { state, context } = options;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chat Wizard</title>
<style>
${cwThemeCss()}
${WORKSPACE_CSS}
${agentDashboardCss()}
${agentDrawerCss()}
${agentFilterBarCss()}
${agentStatusEncodingCss()}
${agentOutcomeEncodingCss()}
${agentSummaryStripCss()}
</style>
</head>
<body>
<div class="cw-workspace">
  <nav id="cw-nav" class="cw-nav" role="navigation" aria-label="Chat Wizard workspace">${renderNavigation(state)}</nav>
  <main id="cw-main" class="cw-main" role="main" data-agent-generation="${context.agentsSectionHtml ? escapeHtml(String(context.agentsGeneration ?? '')) : ''}">${renderMainRegion(state, context)}</main>
</div>
<div id="cw-status" class="cw-sr" role="status" aria-live="polite"></div>
<script>${WORKSPACE_SCRIPT}</script>
</body>
</html>`;
}

