/**
 * test/unit/toolCallsProvider.test.ts
 *
 * UX pass — "LLM Tool Calls" section of the Commands view.
 *
 * Verifies grouping (per session, newest first), the self-describing row
 * labels (`toolName [target]`), the shared filters / workspace scope and the
 * resilience of the query path. The provider is constructed against an
 * in-memory `LogService`, so no VS Code host is needed.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { LogService } from '../../src/logs/logService';
import { createDefaultLogSourceRegistry } from '../../src/logs/logSourceRegistry';
import {
    MAX_TOOL_CALLS_PER_QUERY,
    ToolCallsProvider,
    ToolCallsGroupItem,
    ToolCallLeafItem,
    ToolCallRunItem,
    TOOL_CALLS_ICON,
    formatToolCallBadge,
    groupConsecutiveToolCalls,
    toolCallDescription,
    toolCallIdentity,
} from '../../src/logs/toolCallsProvider';
import { ToolCallEvent } from '../../src/logs/types';

function makeToolCall(overrides: Partial<ToolCallEvent> & { id: string; timestamp: string }): ToolCallEvent {
    return {
        type: 'toolCall',
        tool: 'copilot',
        toolName: 'view',
        arguments: { path: 'src/extension.ts' },
        sessionId: 's1',
        workspacePath: '/repo',
        ...overrides,
    } as ToolCallEvent;
}

function tmpDir(): string {
    const d = path.join(os.tmpdir(), `cw-tool-calls-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(d, { recursive: true });
    return d;
}

suite('ToolCallsProvider — display helpers', () => {
    test('formatToolCallBadge maps the captured outcome', () => {
        assert.strictEqual(formatToolCallBadge(makeToolCall({ id: 't1', timestamp: 'T' })), '');
        assert.strictEqual(formatToolCallBadge(makeToolCall({ id: 't1', timestamp: 'T', success: true })), '✓ ok');
        assert.strictEqual(formatToolCallBadge(makeToolCall({ id: 't1', timestamp: 'T', success: false })), '✗ failed');
    });

    test('toolCallDescription joins the badge and the local time', () => {
        const local = new Date(2026, 0, 1, 10, 5, 0).toISOString();
        assert.strictEqual(
            toolCallDescription(makeToolCall({ id: 't1', timestamp: local })),
            '10:05',
            'no outcome → time only'
        );
        assert.strictEqual(
            toolCallDescription(makeToolCall({ id: 't1', timestamp: local, success: false })),
            '✗ failed · 10:05'
        );
        assert.strictEqual(toolCallDescription(makeToolCall({ id: 't1', timestamp: 'not-a-date' })), '');
    });

    test('rows are self-describing', () => {
        const read = new ToolCallLeafItem(makeToolCall({ id: 't1', timestamp: 'T' }));
        assert.strictEqual(read.label, 'view [src/extension.ts]');
        assert.strictEqual(read.contextValue, 'toolCall');
        assert.strictEqual(read.command?.command, 'chatwizard.logs.toolCalls.showDetails');
        assert.ok(String(read.tooltip).includes('Reads a file from the workspace: src/extension.ts'));
        assert.ok(String(read.tooltip).includes('"path": "src/extension.ts"'), 'tooltip carries the arguments');

        const shell = new ToolCallLeafItem(makeToolCall({
            id: 't2',
            timestamp: 'T',
            toolName: 'powershell',
            arguments: { command: 'npm test' },
        }));
        assert.strictEqual(shell.label, 'powershell [npm test]');

        const failed = new ToolCallLeafItem(makeToolCall({ id: 't3', timestamp: 'T', success: false }));
        assert.ok(failed.iconPath instanceof vscode.ThemeIcon);
        assert.strictEqual((failed.iconPath as vscode.ThemeIcon).id, 'tools');
        assert.ok((failed.iconPath as vscode.ThemeIcon).color, 'failed calls use the error colour');
    });

    test('the section owns the tools icon for its session rows and leaves', () => {
        assert.strictEqual(TOOL_CALLS_ICON, 'tools');

        const group = new ToolCallsGroupItem('s1', 'Chat', [
            makeToolCall({ id: 't1', timestamp: '2026-01-01T10:00:00.000Z' }),
        ], '/repo');
        assert.strictEqual((group.iconPath as vscode.ThemeIcon).id, TOOL_CALLS_ICON);

        const leaf = new ToolCallLeafItem(makeToolCall({ id: 't2', timestamp: '2026-01-01T10:00:00.000Z' }));
        assert.strictEqual((leaf.iconPath as vscode.ThemeIcon).id, TOOL_CALLS_ICON);
    });
});

suite('ToolCallsProvider — grouping and ordering', () => {
    let dir: string;
    let service: LogService;

    setup(() => {
        dir = tmpDir();
        service = new LogService(dir, createDefaultLogSourceRegistry());
    });

    teardown(() => {
        try { service.dispose(); } catch { /* ignore */ }
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('groups tool calls by session, newest call first', () => {
        service.ingestEvents([
            makeToolCall({ id: 't1', sessionId: 'sess-a', timestamp: '2026-01-01T10:00:00.000Z' }),
            makeToolCall({
                id: 't2', sessionId: 'sess-a', timestamp: '2026-01-01T10:05:00.000Z',
                toolName: 'powershell', arguments: { command: 'npm test' },
            }),
            makeToolCall({ id: 't3', sessionId: 'sess-b', timestamp: '2026-01-02T10:00:00.000Z', toolName: 'grep' }),
            // Commands are not tool calls: they must not leak into this section.
            {
                type: 'command', id: 'c1', timestamp: '2026-01-03T10:00:00.000Z',
                tool: 'copilot', commandText: 'npm test', sessionId: 'sess-b',
            },
        ]);

        const provider = new ToolCallsProvider(service, (id) => (id === 'sess-b' ? 'Release session' : undefined));
        const groups = provider.getGroups();

        assert.strictEqual(groups.length, 2);
        assert.strictEqual(groups[0].sessionId, 'sess-b');
        assert.strictEqual(groups[0].label, 'Release session');
        assert.strictEqual(groups[0].events.length, 1, 'only tool calls are listed');
        assert.strictEqual(groups[0].description, '1 tool call · /repo');
        assert.strictEqual(groups[1].label, 'Session sess-a');

        const leaves = provider.getChildren(groups[1]) as ToolCallLeafItem[];
        assert.deepStrictEqual(leaves.map((leaf) => leaf.label), ['powershell [npm test]', 'view [src/extension.ts]']);
    });

    test('harvested chat titles label sessions the live index no longer knows', () => {
        service.ingestEvents([
            makeToolCall({
                id: 't1',
                timestamp: '2026-01-01T10:00:00.000Z',
                sessionId: '1787652725913',
                sessionTitle: 'Investigate the failing release workflow',
            }),
        ]);

        const provider = new ToolCallsProvider(service, () => undefined);
        assert.strictEqual(provider.getGroups()[0].label, 'Investigate the failing release workflow');
    });

    test('children/parents round-trip and groups start collapsed', () => {
        service.ingestEvents([makeToolCall({ id: 't1', sessionId: 'sess-a', timestamp: '2026-01-01T10:00:00.000Z' })]);

        const provider = new ToolCallsProvider(service);
        const [group] = provider.getChildren() as ToolCallsGroupItem[];
        assert.strictEqual(group.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
        assert.strictEqual(group.contextValue, 'toolCallsGroup');

        const [leaf] = provider.getChildren(group) as ToolCallLeafItem[];
        assert.strictEqual(provider.getTreeItem(leaf), leaf);
        assert.strictEqual(provider.getParent(leaf), group);
        assert.strictEqual(provider.getParent(group), undefined);
        assert.deepStrictEqual(provider.getChildren(leaf), [], 'leaves have no children');
    });
});


suite('ToolCallsProvider — filters, scope and resilience', () => {
    let dir: string;
    let service: LogService;

    setup(() => {
        dir = tmpDir();
        service = new LogService(dir, createDefaultLogSourceRegistry());
        service.ingestEvents([
            makeToolCall({
                id: 't1', sessionId: 'sess-a', timestamp: '2026-01-01T10:00:00.000Z',
                toolName: 'powershell', arguments: { command: 'npm test' }, success: true,
            }),
            makeToolCall({
                id: 't2', sessionId: 'sess-a', timestamp: '2026-01-01T10:05:00.000Z',
                toolName: 'grep', arguments: { query: 'registerLogCommands' }, success: false,
            }),
            makeToolCall({
                id: 't3', sessionId: 'sess-b', timestamp: '2026-01-02T10:00:00.000Z',
                tool: 'cline', workspacePath: '/other', toolName: 'read_file', arguments: { path: '/other/a.ts' },
            }),
        ]);
    });

    teardown(() => {
        try { service.dispose(); } catch { /* ignore */ }
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    test('search narrows the rows and the counts', () => {
        const provider = new ToolCallsProvider(service);
        assert.strictEqual(provider.getGroups().length, 2);

        provider.setFilters({ search: 'registerLogCommands' });
        const groups = provider.getGroups();
        assert.strictEqual(groups.length, 1);
        assert.deepStrictEqual(groups[0].events.map((event) => event.id), ['t2']);
        assert.strictEqual(provider.filtersActive(), true);
    });

    test('failures-only keeps failed tool calls', () => {
        const provider = new ToolCallsProvider(service);
        provider.setFilters({ failuresOnly: true });
        assert.deepStrictEqual(
            provider.getGroups().flatMap((group) => group.events.map((event) => event.id)),
            ['t2']
        );
    });

    test('workspace scope and agent filters apply', () => {
        const provider = new ToolCallsProvider(service);
        provider.setWorkspaceScope(['/repo']);
        assert.deepStrictEqual(
            provider.getGroups().flatMap((group) => group.events.map((event) => event.id)).sort(),
            ['t1', 't2']
        );
        assert.deepStrictEqual(provider.getFilters().workspacePaths, ['/repo']);

        provider.setWorkspaceScope([]);
        provider.setFilters({ tool: 'cline' });
        assert.deepStrictEqual(
            provider.getGroups().flatMap((group) => group.events.map((event) => event.id)),
            ['t3']
        );

        // getFilters returns a copy: mutating it must not leak into the provider.
        provider.getFilters().search = 'nope';
        assert.strictEqual(provider.getFilters().search, undefined);
    });

    test('a broken store degrades to an empty section', () => {
        const broken = { getEvents: () => { throw new Error('store down'); } } as unknown as LogService;
        const provider = new ToolCallsProvider(broken);
        assert.deepStrictEqual(provider.getGroups(), []);
        assert.deepStrictEqual(provider.getChildren(), []);
    });

    test('the render cap is a documented constant', () => {
        assert.strictEqual(MAX_TOOL_CALLS_PER_QUERY, 2000);
    });
});

suite('ToolCallsProvider — consecutive identical calls collapse into runs', () => {
    // Local timestamps (the rows render local time, so the expectation must too).
    const call = (id: string, minutes: number, overrides: Partial<ToolCallEvent> = {}): ToolCallEvent =>
        makeToolCall({
            id,
            timestamp: new Date(2026, 0, 1, 10, minutes, 0).toISOString(),
            ...overrides,
        });

    test('only neighbours merge — an interleaved call starts a new run', () => {
        const runs = groupConsecutiveToolCalls([
            call('a', 4),
            call('b', 3),
            call('c', 2, { toolName: 'grep', arguments: { query: 'x' } }),
            call('d', 1),
        ]);

        assert.deepStrictEqual(
            runs.map((run) => run.events.map((event) => event.id)),
            [['a', 'b'], ['c'], ['d']],
            'view a, view a, grep x, view a is three runs'
        );
    });

    test('identity is the tool plus its identifying argument', () => {
        const atFile = call('a', 2);
        const atOtherFile = call('b', 1, { arguments: { path: 'src/other.ts' } });
        const otherTool = call('c', 0, { toolName: 'read_file' });

        assert.strictEqual(toolCallIdentity(atFile), toolCallIdentity(call('d', 5)));
        assert.notStrictEqual(toolCallIdentity(atFile), toolCallIdentity(atOtherFile));
        assert.notStrictEqual(toolCallIdentity(atFile), toolCallIdentity(otherTool));
    });

    test('a repeated call renders as one row that carries the count in its title', () => {
        const events = [
            call('a', 4, { success: true }),
            call('b', 3, { success: true }),
            call('c', 2, { success: true }),
        ];
        const group = new ToolCallsGroupItem('s1', 'Chat', events, '/repo');

        const children = group.children();
        assert.strictEqual(children.length, 1, 'three identical calls are one row');

        const run = children[0];
        assert.ok(run instanceof ToolCallRunItem);
        assert.strictEqual(run.label, 'view [src/extension.ts] × 3');
        assert.strictEqual(run.description, '✓ ok · 10:02–10:04', 'newest-first time span');
        assert.strictEqual(run.contextValue, 'toolCallRun');
        assert.strictEqual(run.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
        assert.strictEqual((run.iconPath as vscode.ThemeIcon).id, TOOL_CALLS_ICON);
        assert.strictEqual((run.iconPath as vscode.ThemeIcon).color, undefined, 'all succeeded');
    });

    test('a run containing a failure says so and turns red', () => {
        const run = new ToolCallRunItem([call('a', 2), call('b', 1, { success: false })]);

        assert.strictEqual(run.description, '✗ 1 failed · 10:01–10:02');
        assert.ok((run.iconPath as vscode.ThemeIcon).color, 'a merged run must not hide the red row');
    });

    test('singleton calls stay flat rows (grouping only adds a level where there is repetition)', () => {
        const group = new ToolCallsGroupItem('s1', 'Chat', [
            call('a', 2),
            call('b', 1, { toolName: 'grep', arguments: { query: 'x' } }),
        ], '/repo');

        const children = group.children();
        assert.deepStrictEqual(children.map((node) => node.constructor.name), ['ToolCallLeafItem', 'ToolCallLeafItem']);
        assert.deepStrictEqual(children.map((node) => node.label), ['view [src/extension.ts]', 'grep [x]']);
    });

    test('expanding a run lists its calls newest first, and its parent chain resolves', () => {
        const events = [call('a', 3), call('b', 2), call('c', 1)];
        const group = new ToolCallsGroupItem('s1', 'Chat', events, '/repo');
        const run = group.children()[0] as ToolCallRunItem;

        const leaves = run.events.map((event) => new ToolCallLeafItem(event));
        assert.deepStrictEqual(leaves.map((leaf) => leaf.event.id), ['a', 'b', 'c']);
        assert.strictEqual(leaves[0].command?.command, 'chatwizard.logs.toolCalls.showDetails');

        // The provider reports the row's real parent so `reveal()` can walk it.
        const provider = new ToolCallsProvider(
            { getEvents: () => events } as unknown as LogService
        );
        const providerGroup = provider.getChildren()[0] as ToolCallsGroupItem;
        const providerRun = provider.getChildren(providerGroup)[0] as ToolCallRunItem;
        const providerLeaf = provider.getChildren(providerRun)[0] as ToolCallLeafItem;

        assert.strictEqual(provider.getParent(providerLeaf), providerRun);
        assert.strictEqual(provider.getParent(providerRun), providerGroup);
    });

    test('the section count still counts calls, not rows', () => {
        const events = [call('a', 3), call('b', 2), call('c', 1), call('d', 0, { toolName: 'grep', arguments: { query: 'x' } })];
        const group = new ToolCallsGroupItem('s1', 'Chat', events, '/repo');

        assert.strictEqual(group.children().length, 2, 'one run + one call');
        assert.strictEqual(group.events.length, 4, 'the count is unchanged by grouping');
        assert.strictEqual(group.description, '4 tool calls · /repo');
    });
});

