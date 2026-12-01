/**
 * test/unit/sessionProjection.test.ts
 *
 * The single execution pipeline (design `docs/design-single-execution-pipeline.md`).
 *
 * `logs/projectSessionToEvents()` is the *only* thing that turns a parsed
 * `Session` into Commands-view rows. These tests lock the contract that made the
 * six per-tool adapters unnecessary:
 *
 *   - every block kind maps to the documented event(s) (§6 table);
 *   - `thinking` never produces an event (D1) — enforced here, not by convention;
 *   - event ids are stable across re-projections, so `agent_events` upserts are
 *     idempotent (§6 invariants);
 *   - `messageIndex` is copied from the owning message (D2 — the chip-drift fix);
 *   - a session without blocks yields nothing, and nothing is regexed out of
 *     `content` (D8);
 *   - the module is pure: no `fs`, no `vscode` (acceptance #4).
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
    projectEventId,
    projectSessionToEvents,
    sessionSourcePath,
} from '../../src/logs/projectSessionToEvents';
import {
    CommandEvent,
    DiffEvent,
    ErrorEvent,
    FileOperationEvent,
    LogEvent,
    PlannerStepEvent,
    ToolCallEvent,
} from '../../src/logs/types';
import {
    Message,
    MessageBlock,
    MessageCommandBlock,
    MessageFileEditBlock,
    MessageNoticeBlock,
    MessageToolBlock,
    Session,
} from '../../src/types/index';

/** A message with the given blocks (prose is irrelevant to the projector). */
function message(blocks: MessageBlock[], overrides: Partial<Message> = {}): Message {
    return {
        id: `m-${Math.random().toString(36).slice(2, 8)}`,
        role: 'assistant',
        content: '',
        codeBlocks: [],
        blocks,
        timestamp: '2026-01-01T10:00:00.000Z',
        ...overrides,
    };
}

/** A minimal Session around the given messages. */
function session(messages: Message[], overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess-1',
        title: '  A projection test  ',
        source: 'copilot',
        workspaceId: 'ws-1',
        workspacePath: 'c:\\repo',
        messages,
        filePath: 'c:\\chat\\sess-1.jsonl',
        createdAt: '2026-01-01T09:00:00.000Z',
        updatedAt: '2026-01-01T10:30:00.000Z',
        ...overrides,
    };
}

function commandBlock(overrides: Partial<MessageCommandBlock> = {}): MessageCommandBlock {
    return { kind: 'command', commandText: 'npm test', toolId: 'run_in_terminal', ...overrides };
}

function fileEditBlock(overrides: Partial<MessageFileEditBlock> = {}): MessageFileEditBlock {
    return { kind: 'fileEdit', operation: 'patch', filePath: 'src/app.ts', ...overrides };
}

function toolBlock(overrides: Partial<MessageToolBlock> = {}): MessageToolBlock {
    return { kind: 'tool', toolId: 'manage_todo_list', label: 'Updated the todo list', ...overrides };
}

function noticeBlock(overrides: Partial<MessageNoticeBlock> = {}): MessageNoticeBlock {
    return { kind: 'notice', variant: 'error', text: 'Request failed: 408', ...overrides };
}

function ofType<T extends LogEvent>(events: LogEvent[], type: LogEvent['type']): T[] {
    return events.filter((event) => event.type === type) as T[];
}


suite('projectSessionToEvents — one pipeline', () => {
    test('a command block yields a CommandEvent and a ToolCallEvent', () => {
        const events = projectSessionToEvents(session([message([
            commandBlock({
                commandText: 'npm run build',
                cwd: 'c:\\repo',
                shell: 'pwsh',
                exitCode: 1,
                output: 'TS2304: cannot find name',
                startedAt: '2026-01-01T10:00:00.000Z',
                completedAt: '2026-01-01T10:00:02.000Z',
            }),
        ])]));

        const [command] = ofType<CommandEvent>(events, 'command');
        assert.ok(command, 'expected a command event');
        assert.strictEqual(command.commandText, 'npm run build');
        assert.strictEqual(command.cwd, 'c:\\repo');
        assert.strictEqual(command.shell, 'pwsh');
        assert.strictEqual(command.exitCode, 1);
        // A failed command's output is surfaced as stderr, so the row reads as a failure.
        assert.strictEqual(command.stderrSummary, 'TS2304: cannot find name');
        assert.strictEqual(command.timestamp, '2026-01-01T10:00:00.000Z', 'block start wins');

        const [tool] = ofType<ToolCallEvent>(events, 'toolCall');
        assert.ok(tool, 'expected a tool-call event for the same block');
        assert.strictEqual(tool.toolName, 'run_in_terminal');
        assert.deepStrictEqual(tool.arguments, { command: 'npm run build', cwd: 'c:\\repo' });
        assert.strictEqual(tool.success, false);
        assert.strictEqual(tool.durationMs, 2000);
    });

    test('a successful command reports stdout and success', () => {
        const events = projectSessionToEvents(session([message([
            commandBlock({ commandText: 'npm test', exitCode: 0, output: '42 passing' }),
        ])]));
        const [command] = ofType<CommandEvent>(events, 'command');
        assert.strictEqual(command.stdoutSummary, '42 passing');
        assert.strictEqual(command.stderrSummary, undefined);
        assert.strictEqual(ofType<ToolCallEvent>(events, 'toolCall')[0].success, true);
    });

    test('a command without an exit code never fakes one', () => {
        const events = projectSessionToEvents(session([message([commandBlock()])]));
        const [command] = ofType<CommandEvent>(events, 'command');
        assert.strictEqual(command.exitCode, undefined);
        assert.strictEqual(ofType<ToolCallEvent>(events, 'toolCall')[0].success, undefined);
    });

    test('a patch fileEdit yields a FileOperationEvent and a buildable DiffEvent', () => {
        const events = projectSessionToEvents(session([message([
            fileEditBlock({
                operation: 'patch',
                filePath: 'src/merge.ts',
                toolId: 'copilot_replaceString',
                addedLines: 2,
                removedLines: 1,
                edits: [{ startLine: 4, endLine: 5, text: 'const a = 1;\nconst b = 2;' }],
            }),
        ])]));

        const [operation] = ofType<FileOperationEvent>(events, 'fileOperation');
        assert.strictEqual(operation.operationType, 'patch');
        assert.strictEqual(operation.filePath, 'src/merge.ts');
        assert.strictEqual(operation.detail, 'tool: copilot_replaceString');

        const [diff] = ofType<DiffEvent>(events, 'diff');
        assert.ok(diff, 'a patch with edits must produce a diff the Explorer can render');
        assert.strictEqual(diff.filePath, 'src/merge.ts');
        assert.strictEqual(diff.addedLines, 2);
        assert.strictEqual(diff.removedLines, 1);
        assert.ok(diff.diffText.startsWith('--- a/src/merge.ts'), diff.diffText);
        assert.ok(diff.diffText.includes('+const a = 1;'), diff.diffText);
    });

    test('a literal patch wins over the raw edits payload', () => {
        const events = projectSessionToEvents(session([message([
            fileEditBlock({
                operation: 'patch',
                diffText: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new',
                edits: [{ startLine: 1, endLine: 1, text: 'ignored' }],
            }),
        ])]));
        const [diff] = ofType<DiffEvent>(events, 'diff');
        assert.strictEqual(diff.diffText, '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new');
    });

    test('create / delete / move / rename / mkdir yield a FileOperationEvent only', () => {
        const blocks: MessageFileEditBlock[] = [
            fileEditBlock({ operation: 'create', filePath: 'src/new.ts' }),
            fileEditBlock({ operation: 'delete', filePath: 'src/gone.ts' }),
            fileEditBlock({ operation: 'move', filePath: 'src/b.ts', oldPath: 'src/a.ts' }),
            fileEditBlock({ operation: 'rename', filePath: 'src/d.ts', oldPath: 'src/c.ts' }),
            fileEditBlock({ operation: 'mkdir', filePath: 'src/dir' }),
        ];
        const events = projectSessionToEvents(session([message(blocks)]));

        assert.deepStrictEqual(ofType<FileOperationEvent>(events, 'fileOperation').map(e => e.operationType),
            ['create', 'delete', 'move', 'rename', 'mkdir']);
        assert.strictEqual(ofType<DiffEvent>(events, 'diff').length, 0, 'no edits → no diff row');
        assert.strictEqual(ofType<FileOperationEvent>(events, 'fileOperation')[2].oldPath, 'src/a.ts');
    });

    test('a tool block yields a ToolCallEvent with parsed arguments', () => {
        const events = projectSessionToEvents(session([message([
            toolBlock({
                input: JSON.stringify({ todos: [{ title: 'ship it' }] }, null, 2),
                result: '3 todos updated',
                status: 'error',
                error: 'quota',
                startedAt: '2026-01-01T10:00:00.000Z',
                completedAt: '2026-01-01T10:00:01.500Z',
            }),
        ])]));

        const [call] = ofType<ToolCallEvent>(events, 'toolCall');
        assert.strictEqual(call.toolName, 'manage_todo_list');
        assert.deepStrictEqual(call.arguments, { todos: [{ title: 'ship it' }] });
        assert.strictEqual(call.resultSummary, '3 todos updated');
        assert.strictEqual(call.success, false);
        assert.strictEqual(call.durationMs, 1500);
    });

    test('a truncated tool input is kept as text instead of being dropped', () => {
        const events = projectSessionToEvents(session([message([
            toolBlock({ input: '{"a": "xxxxxxxx… (truncated)' }),
        ])]));
        const [call] = ofType<ToolCallEvent>(events, 'toolCall');
        assert.deepStrictEqual(call.arguments, { input: '{"a": "xxxxxxxx… (truncated)' });
    });

    test('error and limit notices become ErrorEvents', () => {
        const events = projectSessionToEvents(session([message([
            noticeBlock({ variant: 'error', title: 'Request failed', text: 'Timed out reading request body' }),
            noticeBlock({ variant: 'limit', text: 'Maximum tool calls exceeded' }),
        ])]));
        const errors = ofType<ErrorEvent>(events, 'error');
        assert.strictEqual(errors.length, 2);
        assert.strictEqual(errors[0].message, 'Request failed: Timed out reading request body');
        assert.strictEqual(errors[0].severity, 'error');
        assert.strictEqual(errors[1].message, 'Maximum tool calls exceeded');
    });

    test('a progress notice with a step type becomes a PlannerStepEvent (Cline parity)', () => {
        const events = projectSessionToEvents(session([message([
            noticeBlock({
                variant: 'progress',
                stepType: 'execute',
                title: 'Working',
                text: '  1. run the tests\n2. fix them',
            }),
        ])]));
        const [step] = ofType<PlannerStepEvent>(events, 'plannerStep');
        assert.strictEqual(step.stepType, 'execute');
        assert.strictEqual(step.description, '1. run the tests');
        assert.strictEqual(step.status, 'Working');
        assert.strictEqual(ofType<ErrorEvent>(events, 'error').length, 0);
    });

    test('confirmation / mcp / reference / plain progress notices are UI-only', () => {
        const events = projectSessionToEvents(session([message([
            noticeBlock({ variant: 'confirmation', text: 'Continue?' }),
            noticeBlock({ variant: 'mcp', text: 'Starting MCP servers' }),
            noticeBlock({ variant: 'reference', text: 'Context attached (2)' }),
            noticeBlock({ variant: 'progress', text: 'Recovered from a request error' }),
            noticeBlock({ variant: 'terminal', text: 'Command completed (exit code 0)' }),
        ])]));
        assert.deepStrictEqual(events, [], 'the reader shows them; the Commands view must not');
    });

    test('reasoning is never an event (D1)', () => {
        const events = projectSessionToEvents(session([message([
            { kind: 'thinking', text: 'SECRET chain of thought', title: 'Analyzed', durationMs: 1000 },
        ])]));
        assert.deepStrictEqual(events, []);
    });

    test('prose is never an event — the projector does not regex content (D8)', () => {
        const events = projectSessionToEvents(session([
            message([{ kind: 'text', text: '$ rm -rf / --no-preserve-root' }], { content: 'I ran npm test' }),
        ]));
        assert.deepStrictEqual(events, []);
    });

    test('a session without blocks yields no events at all (D8)', () => {
        const events = projectSessionToEvents(session([
            { id: 'm1', role: 'user', content: 'run npm test', codeBlocks: [] },
            { id: 'm2', role: 'assistant', content: 'Done.', codeBlocks: [] },
        ]));
        assert.deepStrictEqual(events, [], 'unblocked sources produce nothing, exactly as before');
    });


    test('ids look like `${sessionId}:m{messageIndex}:i{blockIndex}:{kind}` and are stable', () => {
        const s = session([
            message([toolBlock()]),
            message([commandBlock(), fileEditBlock({ edits: [{ startLine: 1, endLine: 1, text: 'x' }] })]),
        ]);

        const first = projectSessionToEvents(s);
        const second = projectSessionToEvents(s);

        assert.deepStrictEqual(
            first.map(e => e.id),
            second.map(e => e.id),
            're-projection must upsert the same rows'
        );
        assert.deepStrictEqual(first.map(e => e.id), [
            'sess-1:m0:i0:tool',
            'sess-1:m1:i0:command',
            'sess-1:m1:i0:command:tool',
            'sess-1:m1:i1:file',
            'sess-1:m1:i1:file:diff',
        ]);
        assert.strictEqual(projectEventId('s', 3, 7, 'command'), 's:m3:i7:command');
    });

    test('messageIndex is copied from the owning message, chip-only turns included (D2)', () => {
        const s = session([
            { id: 'u1', role: 'user', content: 'do it', codeBlocks: [], timestamp: '2026-01-01T10:00:00.000Z' },
            // A turn that only reasoned and called a tool has no prose — the exact
            // case that used to shift every later event's messageIndex.
            message([commandBlock()], { timestamp: '2026-01-01T10:00:05.000Z' }),
            { id: 'u2', role: 'user', content: 'again', codeBlocks: [], timestamp: '2026-01-01T10:01:00.000Z' },
            message([toolBlock()], { timestamp: '2026-01-01T10:01:05.000Z' }),
        ]);

        const events = projectSessionToEvents(s);
        assert.deepStrictEqual(events.map(e => e.messageIndex), [1, 1, 3]);
        assert.strictEqual(
            s.messages[events[2].messageIndex as number].blocks?.[0].kind,
            'tool',
            'the index points at the message the block belongs to'
        );
    });

    test('removed turns (Feature 51) produce no events', () => {
        const events = projectSessionToEvents(session([
            message([commandBlock()], { removed: true }),
            message([toolBlock()]),
        ]));
        assert.deepStrictEqual(events.map(e => e.type), ['toolCall']);
    });

    test('facets are copied from the session, and the title is trimmed', () => {
        const [event] = projectSessionToEvents(session([message([commandBlock()])]));
        assert.strictEqual(event.sessionId, 'sess-1');
        assert.strictEqual(event.tool, 'copilot');
        assert.strictEqual(event.workspaceId, 'ws-1');
        assert.strictEqual(event.workspacePath, 'c:\\repo');
        assert.strictEqual(event.sourcePath, 'c:\\chat\\sess-1.jsonl');
        assert.strictEqual(event.sessionTitle, 'A projection test');
    });

    test('the timestamp falls back from block → message → session', () => {
        const blockless = message([commandBlock()], { timestamp: undefined });
        const events = projectSessionToEvents(session([blockless]));
        assert.strictEqual(events[0].timestamp, '2026-01-01T10:30:00.000Z', 'session.updatedAt');

        const noMessageTs = message([commandBlock()], { timestamp: undefined });
        const s = session([noMessageTs], { updatedAt: undefined as unknown as string });
        assert.strictEqual(projectSessionToEvents(s)[0].timestamp, '2026-01-01T09:00:00.000Z');
    });

    test('Cline 4.x directories resolve to the transcript file for file-based UI', () => {
        const dirSession = session([], {
            source: 'cline',
            filePath: 'c:\\Users\\me\\.cline\\data\\sessions\\1796075200555_2ly5i',
        });
        assert.strictEqual(
            sessionSourcePath(dirSession),
            path.join('c:\\Users\\me\\.cline\\data\\sessions\\1796075200555_2ly5i',
                '1796075200555_2ly5i.messages.json')
        );

        const fileSession = session([], {
            source: 'cline',
            filePath: 'c:\\tasks\\abc\\ui_messages.json',
        });
        assert.strictEqual(sessionSourcePath(fileSession), 'c:\\tasks\\abc\\ui_messages.json');

        const copilot = session([], { source: 'copilot', filePath: 'c:\\chat\\x.jsonl' });
        assert.strictEqual(sessionSourcePath(copilot), 'c:\\chat\\x.jsonl');
    });

    test('the projector module imports neither fs nor vscode (acceptance #4)', () => {
        const source = fs.readFileSync(
            path.join(__dirname, '..', '..', '..', 'src', 'logs', 'projectSessionToEvents.ts'),
            'utf8'
        );
        const imports = source.split('\n').filter(line => /^\s*(import|export)\b.*from\s+['"]/.test(line));
        assert.ok(imports.length > 0, 'sanity: the file has imports');
        for (const line of imports) {
            assert.ok(!/['"](fs|node:fs|vscode)['"]/.test(line),
                `projectSessionToEvents must stay pure, found: ${line.trim()}`);
        }
    });

    test('a malformed session degrades to no events instead of throwing', () => {
        assert.deepStrictEqual(projectSessionToEvents(undefined as unknown as Session), []);
        assert.deepStrictEqual(projectSessionToEvents({ messages: [] } as unknown as Session), []);
        const withGarbage = session([
            message([null as unknown as MessageBlock, commandBlock()]),
        ]);
        assert.deepStrictEqual(projectSessionToEvents(withGarbage).map(e => e.type), ['command', 'toolCall']);
    });
});

