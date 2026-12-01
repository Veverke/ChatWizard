/**
 * test/unit/commandsViewProvider.test.ts
 *
 * UX pass — the single "Commands" sidebar view.
 *
 * The watch-logs panels (Terminal Commands / LLM Tool Calls / Unified Timeline
 * / Diff Explorer) are now sections of one tree view. These tests cover the
 * section rows, the delegated children/parents, the live counts and the node
 * helpers used by the commands. Providers are constructed against an in-memory
 * `LogService`, so no VS Code host is required.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { LogService } from '../../src/logs/logService';
import { createDefaultLogSourceRegistry } from '../../src/logs/logSourceRegistry';
import { ExecutedCommandsProvider, ExecCommandsGroupItem, ExecCommandsLeafItem } from '../../src/logs/executedCommandsProvider';
import { ToolCallsProvider, ToolCallsGroupItem, ToolCallLeafItem, ToolCallRunItem } from '../../src/logs/toolCallsProvider';
import { UnifiedTimelineProvider, TimelineGroupItem, TimelineEventItem } from '../../src/logs/unifiedTimelineProvider';
import { DiffExplorerProvider, DiffEventLeafItem, DiffFileGroupItem, DiffSessionGroupItem } from '../../src/logs/diffExplorerProvider';
import {
    COMMANDS_SECTIONS,
    CommandsSectionItem,
    CommandsTreeNode,
    CommandsViewProvider,
    describeCommandsSection,
    eventOfCommandsNode,
    subViewOfCommandsNode,
} from '../../src/logs/commandsViewProvider';
import { CommandEvent, LogEvent, ToolCallEvent } from '../../src/logs/types';

function makeCommand(overrides: Partial<CommandEvent> & { id: string; timestamp: string }): CommandEvent {
    return {
        type: 'command',
        tool: 'copilot',
        commandText: 'npm test',
        sessionId: 'sess-a',
        workspacePath: '/repo',
        ...overrides,
    } as CommandEvent;
}

function makeToolCall(overrides: Partial<ToolCallEvent> & { id: string; timestamp: string }): ToolCallEvent {
    return {
        type: 'toolCall',
        tool: 'copilot',
        toolName: 'view',
        arguments: { path: 'src/extension.ts' },
        sessionId: 'sess-a',
        workspacePath: '/repo',
        ...overrides,
    } as ToolCallEvent;
}

function makeDiff(overrides: Partial<LogEvent> & { id: string; timestamp: string }): LogEvent {
    return {
        type: 'diff',
        tool: 'copilot',
        sessionId: 'sess-a',
        workspaceId: 'ws-1',
        workspacePath: '/repo',
        filePath: '/repo/src/a.ts',
        diffText: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
        addedLines: 1,
        removedLines: 1,
        ...overrides,
    } as LogEvent;
}

function tmpDir(): string {
    const d = path.join(os.tmpdir(), `cw-commands-view-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(d, { recursive: true });
    return d;
}

suite('CommandsViewProvider — section helpers', () => {
    test('describes every section with singular/plural counts', () => {
        const counts = { commands: 1, toolCalls: 4, events: 2, changes: 3, files: 1 };
        assert.strictEqual(describeCommandsSection('executedCommands', counts), '1 command');
        assert.strictEqual(describeCommandsSection('toolCalls', counts), '4 tool calls');
        assert.strictEqual(describeCommandsSection('timeline', counts), '2 events');
        assert.strictEqual(describeCommandsSection('diffs', counts), '3 changes · 1 file');
        assert.strictEqual(
            describeCommandsSection('toolCalls', { commands: 0, toolCalls: 0, events: 0, changes: 0, files: 0 }),
            '0 tool calls'
        );
        assert.strictEqual(
            describeCommandsSection('executedCommands', { commands: 0, toolCalls: 0, events: 0, changes: 0, files: 0 }),
            '0 commands'
        );
    });

    test('section definitions keep the documented order', () => {
        assert.deepStrictEqual(COMMANDS_SECTIONS.map((s) => s.label), [
            'Terminal Commands',
            'LLM Tool Calls',
            'Unified Timeline',
            'Diff Explorer',
        ]);
    });

    test('every sub view owns a distinct row and leaf icon', () => {
        const groupIcons = {
            executedCommands: (new ExecCommandsGroupItem('s', 'S', []).iconPath as vscode.ThemeIcon).id,
            toolCalls: (new ToolCallsGroupItem('s', 'S', []).iconPath as vscode.ThemeIcon).id,
            timeline: (new TimelineGroupItem('s', 'S', []).iconPath as vscode.ThemeIcon).id,
            // The Diff Explorer's group row is its chat row (session-first).
            diffs: (new DiffSessionGroupItem('s', 'S', []).iconPath as vscode.ThemeIcon).id,
        };
        assert.deepStrictEqual(groupIcons, {
            executedCommands: 'terminal',
            toolCalls: 'tools',
            timeline: 'history',
            diffs: 'comment-discussion',
        });
        assert.strictEqual(
            new Set(Object.values(groupIcons)).size,
            4,
            'the session / file rows of the four sections are visually distinct'
        );

        // Inside the Diff Explorer the file rows keep the file family.
        assert.strictEqual(
            (new DiffFileGroupItem('/repo/a.ts', []).iconPath as vscode.ThemeIcon).id,
            'file-code',
            'a changed-file row still wears the file icon'
        );

        // Leaves are section-specific too: the Unified Timeline no longer
        // borrows the terminal / tools / diff icons of the dedicated sections.
        const leafIcons = [
            (new ExecCommandsLeafItem(makeCommand({ id: 'c1', timestamp: 'T', exitCode: 0 })).iconPath as vscode.ThemeIcon).id,
            (new ToolCallLeafItem(makeToolCall({ id: 't1', timestamp: 'T' })).iconPath as vscode.ThemeIcon).id,
            (new TimelineEventItem(makeCommand({ id: 'c2', timestamp: 'T' })).iconPath as vscode.ThemeIcon).id,
            (new DiffEventLeafItem(makeDiff({ id: 'd1', timestamp: 'T' })).iconPath as vscode.ThemeIcon).id,
        ];
        assert.deepStrictEqual(leafIcons, ['terminal', 'tools', 'history', 'diff']);
        assert.strictEqual(new Set(leafIcons).size, 4, 'no two sections share a leaf icon');
    });
});

suite('CommandsViewProvider — composite tree', () => {
    let dir: string;
    let service: LogService;
    let provider: CommandsViewProvider;

    setup(() => {
        dir = tmpDir();
        service = new LogService(dir, createDefaultLogSourceRegistry());
        provider = new CommandsViewProvider(
            new ExecutedCommandsProvider(service),
            new ToolCallsProvider(service),
            new UnifiedTimelineProvider(service),
            new DiffExplorerProvider(service)
        );
    });

    teardown(() => {
        try { provider.dispose(); } catch { /* ignore */ }
        try { service.dispose(); } catch { /* ignore */ }
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('roots are the four sections, in order', () => {
        const roots = provider.getChildren() as CommandsSectionItem[];
        assert.strictEqual(roots.length, 4);
        assert.deepStrictEqual(roots.map((r) => r.label), [
            'Terminal Commands',
            'LLM Tool Calls',
            'Unified Timeline',
            'Diff Explorer',
        ]);
        assert.strictEqual(roots[0].subView, 'executedCommands');
        assert.strictEqual(roots[1].subView, 'toolCalls');
        assert.strictEqual(roots[2].subView, 'timeline');
        assert.strictEqual(roots[3].subView, 'diffs');
    });

    test('all four sections start collapsed', () => {
        const roots = provider.getChildren() as CommandsSectionItem[];
        for (const section of roots) {
            assert.strictEqual(
                section.collapsibleState,
                vscode.TreeItemCollapsibleState.Collapsed,
                `${section.label} must start collapsed`
            );
        }
        // A re-render (refresh → getTreeItem) must never auto-expand them again.
        provider.refresh();
        for (const section of roots) {
            assert.strictEqual(provider.getTreeItem(section).collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
        }
    });

    test('every group below the sections starts collapsed too', () => {
        service.ingestEvents([
            makeCommand({ id: 'c1', timestamp: '2026-01-01T10:00:00.000Z' }),
            makeCommand({ id: 'c2', sessionId: 'sess-b', timestamp: '2026-01-01T10:05:00.000Z' }),
            makeToolCall({ id: 't1', timestamp: '2026-01-01T10:06:00.000Z' }),
            makeDiff({ id: 'd1', timestamp: '2026-01-02T10:00:00.000Z' }),
        ]);

        const [commandsSection, toolCallsSection, timelineSection, diffsSection] =
            provider.getChildren() as CommandsSectionItem[];

        const assertAllCollapsed = (items: CommandsTreeNode[], what: string): void => {
            assert.ok(items.length > 0, `${what} must list at least one row`);
            for (const item of items) {
                assert.strictEqual(
                    item.collapsibleState,
                    vscode.TreeItemCollapsibleState.Collapsed,
                    `${what} rows must start collapsed`
                );
            }
        };

        // Terminal Commands section → session groups.
        assertAllCollapsed(provider.getChildren(commandsSection), 'Terminal Commands sessions');
        // LLM Tool Calls section → session groups.
        assertAllCollapsed(provider.getChildren(toolCallsSection), 'LLM Tool Calls sessions');
        // Unified Timeline section → session groups.
        assertAllCollapsed(provider.getChildren(timelineSection), 'Unified Timeline sessions');
        // Diff Explorer section → chat groups (newest first) → changed files →
        // change rows. The workspace is already in scope, so there is no
        // workspace binder level.
        const diffSessions = provider.getChildren(diffsSection);
        assertAllCollapsed(diffSessions, 'Diff Explorer chats');
        const fileGroups = provider.getChildren(diffSessions[0]);
        assertAllCollapsed(fileGroups, 'Diff Explorer files');
        const changeRows = provider.getChildren(fileGroups[0]);
        assert.ok(changeRows.length > 0, 'a changed file expands to its change rows');
        for (const row of changeRows) {
            assert.strictEqual(
                row.collapsibleState,
                vscode.TreeItemCollapsibleState.None,
                'change rows are leaves'
            );
        }

        // A re-render must not auto-expand them again.
        provider.refresh();
        assertAllCollapsed(provider.getChildren(commandsSection), 'Terminal Commands sessions after refresh');
        assertAllCollapsed(provider.getChildren(toolCallsSection), 'LLM Tool Calls sessions after refresh');
        assertAllCollapsed(provider.getChildren(timelineSection), 'Unified Timeline sessions after refresh');
        assertAllCollapsed(provider.getChildren(diffsSection), 'Diff Explorer chats after refresh');
    });

    test('a run of identical tool calls is one row the composite can walk', () => {
        const ts = (minutes: number): string => new Date(2026, 0, 1, 10, minutes, 0).toISOString();
        service.ingestEvents([
            makeToolCall({ id: 't1', timestamp: ts(3) }),
            makeToolCall({ id: 't2', timestamp: ts(2) }),
            makeToolCall({ id: 't3', timestamp: ts(1), toolName: 'grep', arguments: { query: 'registerLogCommands' } }),
        ]);

        const toolCallsSection = (provider.getChildren() as CommandsSectionItem[])
            .find((section) => section.subView === 'toolCalls') as CommandsSectionItem;
        const [group] = provider.getChildren(toolCallsSection) as ToolCallsGroupItem[];

        const rows = provider.getChildren(group);
        assert.strictEqual(rows.length, 2, 'two identical calls collapse; the third stays a row');

        const run = rows[0] as ToolCallRunItem;
        assert.ok(run instanceof ToolCallRunItem);
        assert.strictEqual(run.label, 'view [src/extension.ts] × 2');
        assert.strictEqual(subViewOfCommandsNode(run), 'toolCalls');
        assert.strictEqual(eventOfCommandsNode(run), undefined, 'a run is not a single event');

        const leaves = provider.getChildren(run) as ToolCallLeafItem[];
        assert.deepStrictEqual(leaves.map((leaf) => leaf.event.id), ['t1', 't2']);

        // The parent chain is real, so `reveal()` and the context menus work.
        assert.strictEqual(provider.getParent(run), group);
        assert.strictEqual(provider.getParent(leaves[0]), run);

        // The section count stays a count of calls, not of rows.
        assert.strictEqual(provider.counts().toolCalls, 3);
    });

    test('sections delegate to their provider and count their rows', () => {
        service.ingestEvents([
            makeCommand({ id: 'c1', timestamp: '2026-01-01T10:00:00.000Z' }),
            makeCommand({ id: 'c2', timestamp: '2026-01-01T10:05:00.000Z', commandText: 'git status' }),
            makeToolCall({ id: 't1', timestamp: '2026-01-01T10:06:00.000Z' }),
            makeToolCall({
                id: 't2', timestamp: '2026-01-01T10:07:00.000Z', toolName: 'powershell',
                arguments: { command: 'npm test' },
            }),
            makeDiff({ id: 'd1', timestamp: '2026-01-02T10:00:00.000Z' }),
        ]);

        const [commandsSection, toolCallsSection, timelineSection, diffsSection] =
            provider.getChildren() as CommandsSectionItem[];

        const commandGroups = provider.getChildren(commandsSection) as ExecCommandsGroupItem[];
        assert.ok(commandGroups.length > 0, 'Terminal Commands section lists session groups');
        const leaves = provider.getChildren(commandGroups[0]) as ExecCommandsLeafItem[];
        assert.strictEqual(leaves.length, 2);

        const toolCallGroups = provider.getChildren(toolCallsSection) as ToolCallsGroupItem[];
        assert.ok(toolCallGroups.length > 0, 'LLM Tool Calls section lists session groups');
        const toolCallLeaves = provider.getChildren(toolCallGroups[0]) as ToolCallLeafItem[];
        assert.strictEqual(toolCallLeaves.length, 2);
        assert.strictEqual(toolCallLeaves[1].label, 'view [src/extension.ts]', 'rows identify their target');
        assert.strictEqual(toolCallLeaves[0].label, 'powershell [npm test]');

        const timelineGroups = provider.getChildren(timelineSection) as TimelineGroupItem[];
        assert.ok(timelineGroups.length > 0, 'Unified Timeline section lists session groups');
        const timelineLeaves = provider.getChildren(timelineGroups[0]) as TimelineEventItem[];
        // Two commands + two tool calls + one diff are all timeline events.
        assert.strictEqual(timelineLeaves.length, 5);

        const sessionGroups = provider.getChildren(diffsSection) as DiffSessionGroupItem[];
        assert.strictEqual(sessionGroups.length, 1, 'Diff Explorer lists chats first');
        const fileGroups = provider.getChildren(sessionGroups[0]) as DiffFileGroupItem[];
        assert.strictEqual(fileGroups.length, 1, 'a chat expands into its changed files');
        assert.strictEqual(fileGroups[0].filePath, '/repo/src/a.ts');
        assert.strictEqual(provider.getParent(fileGroups[0]), sessionGroups[0], 'files hang off their chat');
        assert.strictEqual(provider.getParent(sessionGroups[0]), diffsSection, 'chats hang off the section');

        assert.deepStrictEqual(provider.counts(), {
            commands: 2,
            toolCalls: 2,
            events: 5,
            changes: 1,
            files: 1,
            failedCommands: 0,
            filtered: false,
            capped: {
                executedCommands: false,
                toolCalls: false,
                timeline: false,
                diffs: false,
            },
        });
        assert.strictEqual(commandsSection.description, '2 commands');
        assert.strictEqual(toolCallsSection.description, '2 tool calls');
        assert.strictEqual(timelineSection.description, '5 events');
        assert.strictEqual(diffsSection.description, '1 change · 1 file');
    });

    test('getParent walks leaf → group → section', () => {
        service.ingestEvents([makeCommand({ id: 'c1', timestamp: '2026-01-01T10:00:00.000Z' })]);
        const [commandsSection] = provider.getChildren() as CommandsSectionItem[];
        const [group] = provider.getChildren(commandsSection) as ExecCommandsGroupItem[];
        const [leaf] = provider.getChildren(group) as ExecCommandsLeafItem[];

        assert.strictEqual(provider.getParent(leaf), group);
        assert.strictEqual(provider.getParent(group), commandsSection);
        assert.strictEqual(provider.getParent(commandsSection), undefined);
    });

    test('refresh reloads new events and re-describes the sections', () => {
        service.ingestEvents([makeCommand({ id: 'c1', timestamp: '2026-01-01T10:00:00.000Z' })]);
        assert.strictEqual(provider.counts().commands, 1);

        service.ingestEvents([makeCommand({ id: 'c2', timestamp: '2026-01-01T10:05:00.000Z' })]);
        provider.refresh();

        assert.strictEqual(provider.counts().commands, 2);
        const [section] = provider.getChildren() as CommandsSectionItem[];
        assert.strictEqual(section.description, '2 commands');
    });

    test('section lookup supports reveal()', () => {
        const roots = provider.getChildren() as CommandsSectionItem[];
        assert.strictEqual(provider.section('executedCommands'), roots[0]);
        assert.strictEqual(provider.section('toolCalls'), roots[1]);
        assert.strictEqual(provider.section('timeline'), roots[2]);
        assert.strictEqual(provider.section('diffs'), roots[3]);
    });
});


suite('CommandsViewProvider — node helpers', () => {
    test('eventOfCommandsNode resolves leaves of every section', () => {
        const command = makeCommand({ id: 'c1', timestamp: '2026-01-01T10:00:00.000Z' });
        const toolCall = makeToolCall({ id: 't1', timestamp: '2026-01-01T10:00:00.000Z' });
        const diff = makeDiff({ id: 'd1', timestamp: '2026-01-01T10:00:00.000Z' });

        assert.strictEqual(eventOfCommandsNode(new ExecCommandsLeafItem(command)), command);
        assert.strictEqual(eventOfCommandsNode(new ToolCallLeafItem(toolCall)), toolCall);
        assert.strictEqual(eventOfCommandsNode(new TimelineEventItem(diff)), diff);
        assert.strictEqual(eventOfCommandsNode(new DiffEventLeafItem(diff)), diff);
        assert.strictEqual(
            eventOfCommandsNode(new CommandsSectionItem('timeline', 'Unified Timeline', 'history', '')),
            undefined
        );
        assert.strictEqual(eventOfCommandsNode(undefined), undefined);
    });

    test('subViewOfCommandsNode maps groups and leaves to their section', () => {
        const command = makeCommand({ id: 'c1', timestamp: '2026-01-01T10:00:00.000Z' });
        const toolCall = makeToolCall({ id: 't1', timestamp: '2026-01-01T10:00:00.000Z' });
        const section = new CommandsSectionItem('diffs', 'Diff Explorer', 'diff', '0 changes');

        assert.strictEqual(subViewOfCommandsNode(new ExecCommandsLeafItem(command)), 'executedCommands');
        assert.strictEqual(subViewOfCommandsNode(new ToolCallLeafItem(toolCall)), 'toolCalls');
        assert.strictEqual(subViewOfCommandsNode(new TimelineEventItem(command)), 'timeline');
        assert.strictEqual(subViewOfCommandsNode(new DiffEventLeafItem(command)), 'diffs');
        assert.strictEqual(subViewOfCommandsNode(section), 'diffs');
        assert.strictEqual(subViewOfCommandsNode({}), undefined);
    });
});

suite('CommandsViewProvider — Phase 4 filters', () => {
    let dir: string;
    let service: LogService;
    let provider: CommandsViewProvider;

    setup(() => {
        dir = tmpDir();
        service = new LogService(dir, createDefaultLogSourceRegistry());
        provider = new CommandsViewProvider(
            new ExecutedCommandsProvider(service),
            new ToolCallsProvider(service),
            new UnifiedTimelineProvider(service),
            new DiffExplorerProvider(service)
        );
        service.ingestEvents([
            makeCommand({ id: 'c1', timestamp: '2026-01-01T10:00:00.000Z', commandText: 'npm test', exitCode: 0 }),
            makeCommand({ id: 'c2', timestamp: '2026-01-01T10:05:00.000Z', commandText: 'npm run build', exitCode: 2 }),
            makeToolCall({
                id: 't1', timestamp: '2026-01-01T10:06:00.000Z', toolName: 'powershell',
                arguments: { command: 'npm run lint' }, success: false,
            }),
            makeDiff({ id: 'd1', timestamp: '2026-01-02T10:00:00.000Z', filePath: '/repo/src/app.ts' }),
        ]);
    });

    teardown(() => {
        try { provider.dispose(); } catch { /* ignore */ }
        try { service.dispose(); } catch { /* ignore */ }
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('describeCommandsSection adds failed / filtered suffixes', () => {
        const base = { commands: 2, toolCalls: 1, events: 4, changes: 1, files: 1 };
        assert.strictEqual(
            describeCommandsSection('executedCommands', { ...base, failedCommands: 1 }),
            '2 commands · 1 failed'
        );
        assert.strictEqual(
            describeCommandsSection('executedCommands', { ...base, failedCommands: 0, filtered: true }),
            '2 commands · filtered'
        );
        assert.strictEqual(describeCommandsSection('toolCalls', { ...base, filtered: true }), '1 tool call · filtered');
        assert.strictEqual(describeCommandsSection('timeline', { ...base, filtered: true }), '4 events · filtered');
        assert.strictEqual(describeCommandsSection('diffs', { ...base, filtered: true }), '1 change · 1 file · filtered');
    });

    test('describeCommandsSection marks the sections whose row budget ran out', () => {
        const base = { commands: 2, toolCalls: 1, events: 4, changes: 1, files: 1 };

        // Per section: a capped Diff Explorer must not label the other lists.
        const capped = { ...base, capped: { diffs: true } };
        assert.strictEqual(describeCommandsSection('diffs', capped), '1 change · 1 file · capped');
        assert.strictEqual(describeCommandsSection('timeline', capped), '4 events');
        assert.strictEqual(
            describeCommandsSection('executedCommands', { ...base, filtered: true, capped: { executedCommands: true } }),
            '2 commands · filtered · capped'
        );
    });

    test('counts report failed commands and tool calls', () => {
        assert.strictEqual(provider.counts().failedCommands, 1);
        assert.strictEqual(provider.counts().toolCalls, 1);
        assert.strictEqual(provider.counts().filtered, false);
    });

    test('setFilters narrows every section and flags them as filtered', () => {
        provider.setFilters({ search: 'npm run', failuresOnly: true });
        const [commandsSection, toolCallsSection, timelineSection, diffsSection] =
            provider.getChildren() as CommandsSectionItem[];

        const counts = provider.counts();
        assert.strictEqual(counts.commands, 1, 'only the failed "npm run build" command matches');
        assert.strictEqual(counts.toolCalls, 1, 'only the failed "npm run lint" tool call matches');
        assert.strictEqual(counts.filtered, true);
        assert.strictEqual(provider.filtersActive(), true);
        assert.strictEqual(commandsSection.description, '1 command · 1 failed · filtered');
        assert.strictEqual(toolCallsSection.description, '1 tool call · filtered');
        assert.strictEqual(timelineSection.description, '2 events · filtered');
        assert.strictEqual(diffsSection.description, '0 changes · 0 files · filtered');
        // The diff file does not match the text query.
        assert.deepStrictEqual(provider.getChildren(diffsSection), []);
    });

    test('getFilters merges the section filters; clearFilters resets everything', () => {
        provider.setFilters({ search: 'npm', tool: 'copilot', failuresOnly: true, types: ['command'] });
        assert.deepStrictEqual(provider.getFilters(), {
            search: 'npm',
            tool: 'copilot',
            failuresOnly: true,
            types: ['command'],
        });

        provider.clearFilters();
        assert.deepStrictEqual(provider.getFilters(), {
            search: undefined,
            tool: undefined,
            failuresOnly: undefined,
            types: undefined,
        });
        assert.strictEqual(provider.filtersActive(), false);
        assert.strictEqual(provider.counts().commands, 2);
        assert.strictEqual(provider.counts().toolCalls, 1);
    });
});

suite('CommandsViewProvider — tree plumbing edge cases', () => {
    let dir: string;
    let service: LogService;
    let provider: CommandsViewProvider;

    setup(() => {
        dir = tmpDir();
        service = new LogService(dir, createDefaultLogSourceRegistry());
        provider = new CommandsViewProvider(
            new ExecutedCommandsProvider(service),
            new ToolCallsProvider(service),
            new UnifiedTimelineProvider(service),
            new DiffExplorerProvider(service)
        );
        service.ingestEvents([
            makeCommand({ id: 'c1', timestamp: '2026-01-01T10:00:00.000Z', workspacePath: '/repo' }),
            makeToolCall({ id: 't1', timestamp: '2026-01-01T10:01:00.000Z' }),
            makeDiff({ id: 'd1', timestamp: '2026-01-02T10:00:00.000Z' }),
        ]);
    });

    teardown(() => {
        try { provider.dispose(); } catch { /* ignore */ }
        try { service.dispose(); } catch { /* ignore */ }
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('section rows keep their tooltip in sync with the description', () => {
        const section = new CommandsSectionItem('diffs', 'Diff Explorer', 'diff', '');
        assert.strictEqual(section.tooltip, 'Diff Explorer', 'no description → plain label');

        section.setDescription('2 changes · 1 file');
        assert.strictEqual(section.tooltip, 'Diff Explorer — 2 changes · 1 file');

        section.setDescription('');
        assert.strictEqual(section.tooltip, 'Diff Explorer');
    });

    test('eventOfCommandsNode ignores values that are not events', () => {
        assert.strictEqual(eventOfCommandsNode(undefined), undefined);
        assert.strictEqual(eventOfCommandsNode('nope'), undefined);
        assert.strictEqual(eventOfCommandsNode({}), undefined);
        assert.strictEqual(eventOfCommandsNode({ event: { notAType: true } }), undefined);

        // A structurally identical event from another module copy still resolves.
        const foreign = {
            type: 'command', id: 'x1', timestamp: '2026-01-01T10:00:00.000Z', tool: 'copilot', commandText: 'npm test',
        };
        assert.strictEqual(eventOfCommandsNode({ event: foreign })?.id, 'x1');
    });

    test('getFilters reports the workspace scope', () => {
        provider.setWorkspaceScope(['/repo/chatwizard']);
        assert.deepStrictEqual(provider.getFilters().workspacePaths, ['/repo/chatwizard']);
    });

    test('getFilters falls back to the commands section scope', () => {
        const executed = new ExecutedCommandsProvider(service);
        const mixed = new CommandsViewProvider(
            executed,
            new ToolCallsProvider(service),
            new UnifiedTimelineProvider(service),
            new DiffExplorerProvider(service)
        );
        try {
            executed.setWorkspaceScope(['/repo/chatwizard']);
            assert.deepStrictEqual(mixed.getFilters().workspacePaths, ['/repo/chatwizard']);
        } finally {
            mixed.dispose();
        }
    });

    test('getParent maps every node kind back to its section (or file group)', () => {
        const [commandsSection, toolCallsSection, timelineSection, diffsSection] =
            provider.getChildren() as CommandsSectionItem[];

        assert.strictEqual(provider.getParent({} as CommandsTreeNode), undefined, 'unknown nodes have no parent');

        // Session headers are roots of their section.
        const commandGroups = provider.getChildren(commandsSection) as ExecCommandsGroupItem[];
        assert.strictEqual(provider.getParent(commandGroups[0]), commandsSection);

        const toolCallGroups = provider.getChildren(toolCallsSection) as ToolCallsGroupItem[];
        assert.strictEqual(provider.getParent(toolCallGroups[0]), toolCallsSection);
        const [toolCallRow] = provider.getChildren(toolCallGroups[0]);
        assert.strictEqual(provider.getParent(toolCallRow), toolCallGroups[0]);

        const timelineGroups = provider.getChildren(timelineSection) as TimelineGroupItem[];
        assert.strictEqual(provider.getParent(timelineGroups[0]), timelineSection);

        // Chats point at the section, files at their chat, changes at their file.
        const sessionGroups = provider.getChildren(diffsSection) as DiffSessionGroupItem[];
        assert.strictEqual(provider.getParent(sessionGroups[0]), diffsSection);
        const fileGroups = provider.getChildren(sessionGroups[0]) as DiffFileGroupItem[];
        assert.strictEqual(provider.getParent(fileGroups[0]), sessionGroups[0]);
        const [changeRow] = provider.getChildren(fileGroups[0]);
        assert.strictEqual(provider.getParent(changeRow), fileGroups[0]);

        // A leaf that is not in the tree still falls back to its section.
        const detachedCommand = new ExecCommandsLeafItem(
            makeCommand({ id: 'c-detached', sessionId: 'ghost-session', timestamp: '2026-01-01T10:00:00.000Z' })
        );
        assert.strictEqual(provider.getParent(detachedCommand), commandsSection);

        const detachedToolCall = new ToolCallLeafItem(
            makeToolCall({ id: 't-detached', sessionId: 'ghost-session', timestamp: '2026-01-01T10:00:00.000Z' })
        );
        assert.strictEqual(provider.getParent(detachedToolCall), toolCallsSection);

        const detachedEvent = new TimelineEventItem(
            makeCommand({ id: 'c-detached', sessionId: 'ghost-session', timestamp: '2026-01-01T10:00:00.000Z' })
        );
        assert.strictEqual(provider.getParent(detachedEvent), timelineSection);
    });

    test('getChildren yields nothing for rows it does not own', () => {
        const diffsSection = (provider.getChildren() as CommandsSectionItem[])[3];
        const sessionGroups = provider.getChildren(diffsSection) as DiffSessionGroupItem[];
        const fileGroups = provider.getChildren(sessionGroups[0]) as DiffFileGroupItem[];
        const [changeRow] = provider.getChildren(fileGroups[0]);

        assert.deepStrictEqual(provider.getChildren(changeRow), [], 'change rows are leaves');
        assert.deepStrictEqual(provider.getChildren({} as CommandsTreeNode), [], 'unknown nodes have no children');
    });
});

