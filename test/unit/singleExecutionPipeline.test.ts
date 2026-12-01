/**
 * test/unit/singleExecutionPipeline.test.ts
 *
 * End-to-end guard for the single execution pipeline
 * (`docs/design-single-execution-pipeline.md`).
 *
 * These are *simulated real use cases*, not coverage padding: a chat artifact is
 * written to disk in the shape the source tool persists, parsed exactly once,
 * and then checked at every consumer that used to have its own parser:
 *
 *   artifact → parser → Session.blocks → (a) reader chips
 *                                       → (b) Markdown export
 *                                       → (c) HTML export
 *                                       → (d) Commands view (agent_events)
 *
 * The invariant that motivated the redesign is asserted directly: the number of
 * `command` events equals the number of `⚙` command chips equals the number of
 * terminal invocations in the artifact, and every event carries the reader's own
 * message index.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import BetterSqlite3 from 'better-sqlite3';

import { parseCopilotSession } from '../../src/parsers/copilot';
import { parseClineV4Session } from '../../src/parsers/cline';
import { parseAiderHistory } from '../../src/parsers/aider';
import { capMessageBlocks } from '../../src/parsers/blockPayload';
import { projectSessionToEvents } from '../../src/logs/projectSessionToEvents';
import { LogService } from '../../src/logs/logService';
import { LOG_EVENTS_DB_FILENAME } from '../../src/logs/logEventStore';
import { CommandEvent, DiffEvent, FileOperationEvent, LogEvent, ToolCallEvent } from '../../src/logs/types';
import { renderMessageBlocks } from '../../src/views/sessionRenderer';
import { serializeSession } from '../../src/export/markdownSerializer';
import { exportSessionAsHtml } from '../../src/export/sessionHtmlExporter';
import { blocksToPlainText, countTruncatedBlocks } from '../../src/utils/messageBlocks';
import { Message, Session } from '../../src/types/index';

function tmpDir(prefix: string): string {
    const dir = path.join(os.tmpdir(), `cw-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** Count non-overlapping occurrences of a substring. */
function countOf(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
}

const TERMINAL_ID = '7b3a4f9e-1111-4222-8333-444455556666';
const SESSION_ID = 'c5bed271-0000-4000-8000-000000000001';

/** One response part carrying prose. */
function prose(text: string): Record<string, unknown> {
    return { value: text };
}

/** A `toolInvocationSerialized` part in the shape Copilot Chat 0.73 writes. */
function invocation(options: {
    toolId: string;
    invocationMessage: string;
    pastTenseMessage: string;
    args?: Record<string, unknown>;
    extra?: Record<string, unknown>;
}): Record<string, unknown> {
    return {
        kind: 'toolInvocationSerialized',
        toolId: options.toolId,
        invocationMessage: { value: options.invocationMessage },
        pastTenseMessage: { value: options.pastTenseMessage },
        isComplete: true,
        value: JSON.stringify({ tool: options.toolId, arguments: options.args ?? {} }),
        ...(options.extra ?? {}),
    };
}

/**
 * A Copilot `chatSessions/<id>.jsonl` with the same ingredients as the reference
 * session from the design audit: reasoning, a code edit, a terminal command with
 * a uuid, a created file, a todo-list tool and a request-level failure.
 */
function writeCopilotSession(dir: string): string {
    const snapshot = {
        kind: 0,
        v: {
            version: 3,
            sessionId: SESSION_ID,
            creationDate: 1796087332000,
            customTitle: 'Fix the panels',
            requests: [],
            inputState: {},
        },
    };
    const firstTurn = {
        requestId: 'request-1',
        timestamp: 1796087332000,
        message: { text: 'Fix the panels and run the tests', parts: [] },
        response: [
            {
                kind: 'thinking',
                value: 'Read the renderer before editing.',
                generatedTitle: 'Inspected renderer',
                reasoningDurationMs: 4200,
            },
            prose('Here is the fix:\n\n```'),
            { kind: 'undoStop', id: 'u1' },
            { kind: 'codeblockUri', uri: { fsPath: 'src/views/sessionRenderer.ts' }, isEdit: true },
            {
                kind: 'textEditGroup',
                uri: { fsPath: 'src/views/sessionRenderer.ts' },
                edits: [[{
                    range: { startLineNumber: 10, endLineNumber: 11 },
                    text: 'const exit = block.exitCode;\nconst failed = exit !== undefined && exit !== 0;',
                }]],
            },
            prose('```'),
            invocation({
                toolId: 'run_in_terminal',
                invocationMessage: 'Running npm test',
                pastTenseMessage: 'Ran npm test',
                args: { command: 'npm test', cwd: 'c:\\src\\_\\ChatWizard' },
                extra: {
                    toolSpecificData: {
                        kind: 'terminal',
                        commandLine: { original: 'npm test' },
                        terminalToolSessionId: TERMINAL_ID,
                    },
                },
            }),
            invocation({
                toolId: 'copilot_createFile',
                invocationMessage: 'Creating container.ts',
                pastTenseMessage: 'Created [](file:///c%3A/src/app/container.ts)',
                args: { filePath: 'src/app/container.ts' },
            }),
            invocation({
                toolId: 'manage_todo_list',
                invocationMessage: 'Updating the todo list',
                pastTenseMessage: 'Updated the todo list',
                args: { todos: ['add the chip'] },
            }),
        ],
        result: { errorDetails: { message: 'Timed out reading request body', code: '408' } },
    };
    // The exit code lives in a *later* user turn, keyed by the terminal uuid.
    const notificationTurn = {
        requestId: 'request-2',
        timestamp: 1796087340000,
        message: {
            text: `[Terminal ${TERMINAL_ID} notification: command completed with exit code 0]`,
            parts: [],
        },
        response: [],
    };
    const secondTurn = {
        requestId: 'request-3',
        timestamp: 1796087350000,
        message: { text: 'thanks', parts: [] },
        response: [prose('All green.')],
    };

    const filePath = path.join(dir, `${SESSION_ID}.jsonl`);
    fs.writeFileSync(filePath, [
        JSON.stringify(snapshot),
        JSON.stringify({ kind: 2, k: ['requests'], v: [firstTurn] }),
        JSON.stringify({ kind: 2, k: ['requests'], v: [notificationTurn] }),
        JSON.stringify({ kind: 2, k: ['requests'], v: [secondTurn] }),
    ].join('\n'), 'utf8');
    return filePath;
}

function copilotSession(dir: string): Session {
    const filePath = writeCopilotSession(dir);
    const { session, errors } = parseCopilotSession(filePath, 'ws-hash');
    assert.deepStrictEqual(errors, [], `unexpected parse errors: ${errors.join(', ')}`);
    return session;
}


suite('Copilot chat — one artifact, every consumer', () => {
    let dir: string;
    let session: Session;
    let events: LogEvent[];

    setup(() => {
        dir = tmpDir('pipeline-copilot');
        session = copilotSession(dir);
        events = projectSessionToEvents(session);
    });

    teardown(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    test('the parser captures reasoning, a code edit, the command, the created file and the tool', () => {
        const assistant = session.messages[1];
        assert.strictEqual(assistant.role, 'assistant');
        // Two text blocks: the leading prose and the spliced code fence the
        // `textEditGroup` stands for (content parity with the source chat).
        assert.deepStrictEqual((assistant.blocks ?? []).map(b => b.kind), [
            'thinking', 'text', 'text', 'fileEdit', 'command', 'fileEdit', 'tool', 'notice',
        ]);
        assert.ok((assistant.blocks?.[2] as { text: string }).text.startsWith('```typescript'),
            'the edit is spliced into the prose as a fenced block');

        const edit = assistant.blocks?.[3] as { operation: string; edits?: unknown[]; addedLines?: number };
        assert.strictEqual(edit.operation, 'patch');
        assert.strictEqual(edit.edits?.length, 1, 'the raw edit payload is kept for the Diff Explorer');
        assert.strictEqual(edit.addedLines, 2);

        // The fenced code still lands in the prose — content parity is not traded away.
        assert.ok(assistant.content.includes('const failed = exit !== undefined'),
            'the edit is still visible in the prose');
        assert.strictEqual(assistant.codeBlocks.length, 1);

        // Reasoning never leaks into the searchable content.
        assert.ok(!assistant.content.includes('Read the renderer before editing.'));
    });

    test('the terminal notification turn patches the exit code onto the command block', () => {
        const command = (session.messages[1].blocks ?? [])
            .find(b => b.kind === 'command') as { commandText: string; exitCode?: number; cwd?: string };
        assert.strictEqual(command.commandText, 'npm test');
        assert.strictEqual(command.cwd, 'c:\\src\\_\\ChatWizard');
        assert.strictEqual(command.exitCode, 0, 'the uuid correlation must attach the exit code');
    });

    test('a notification turn is housekeeping: no user message, no extra assistant turn', () => {
        assert.deepStrictEqual(session.messages.map(m => m.role),
            ['user', 'assistant', 'user', 'assistant'],
            'the terminal-notification turn must not become a message');
        assert.strictEqual(session.messages[2].content, 'thanks');
    });

    test('event counts match the artifact, and the command event count matches the ⚙ chips', () => {
        const commands = events.filter(e => e.type === 'command') as CommandEvent[];
        const toolCalls = events.filter(e => e.type === 'toolCall') as ToolCallEvent[];
        const fileOps = events.filter(e => e.type === 'fileOperation') as FileOperationEvent[];
        const diffs = events.filter(e => e.type === 'diff') as DiffEvent[];
        const errors = events.filter(e => e.type === 'error');

        assert.strictEqual(commands.length, 1, 'one run_in_terminal invocation → one command');
        assert.strictEqual(commands[0].exitCode, 0);
        // command + manage_todo_list (the two file edits are file operations).
        assert.strictEqual(toolCalls.length, 2);
        assert.deepStrictEqual(fileOps.map(f => `${f.operationType}:${f.filePath}`), [
            'patch:src/views/sessionRenderer.ts',
            'create:src/app/container.ts',
        ]);
        assert.strictEqual(diffs.length, 1);
        assert.strictEqual(diffs[0].filePath, 'src/views/sessionRenderer.ts');
        assert.strictEqual(errors.length, 1, 'the request-level failure survives');

        const readerHtml = renderMessageBlocks(session.messages[1].blocks ?? []);
        assert.strictEqual(
            countOf(readerHtml, 'cw-block-chip-command'),
            commands.length,
            'one ⚙ command chip per command event — the pair can never drift'
        );
        assert.strictEqual(countOf(readerHtml, 'cw-block-chip-file-edit'), fileOps.length);
    });

    test('every event carries the reader\'s message index (no chip drift)', () => {
        for (const event of events) {
            assert.ok(event.messageIndex !== undefined, `${event.type} is missing messageIndex`);
            const owner = session.messages[event.messageIndex as number];
            assert.ok(owner, `messageIndex ${event.messageIndex} is out of range`);
            assert.ok(owner.blocks && owner.blocks.length > 0,
                `messageIndex ${event.messageIndex} points at a turn without chips`);
        }
        // The command belongs to the first assistant turn (index 1) — the same turn
        // the reader stamps its per-turn Commands chip on.
        const command = events.find(e => e.type === 'command') as LogEvent;
        assert.strictEqual(command.messageIndex, 1);
    });

    test('the reader renders command and file-edit chips with their details', () => {
        const html = renderMessageBlocks(session.messages[1].blocks ?? []);
        assert.ok(html.includes('cw-block-chip-command'), 'command chip missing');
        assert.ok(html.includes('npm test'), 'command text missing from the chip');
        assert.ok(html.includes('exit 0'), 'the exit code must be visible');
        assert.ok(html.includes('cw-block-chip-file-edit cw-block-chip-patch'), 'patch chip missing');
        assert.ok(html.includes('sessionRenderer.ts'), 'the edited file name is shown');
        // The glyphs are HTML entities in the rendered chip (`&#9881;`, `&#9998;`).
        assert.ok(html.includes('Updated sessionRenderer.ts'), 'the chip names the operation and file');
        // `escapeHtml` turns the U+2212 minus into a numeric entity.
        assert.ok(html.includes('+2 &#8722;2'), 'the +added/−removed stats are shown');
    });

    test('the plain-text projection lists the command and the edited file', () => {
        const plain = blocksToPlainText(session.messages[1].blocks ?? []);
        assert.ok(plain.includes('npm test'), plain);
        assert.ok(plain.includes('sessionRenderer.ts'), plain);
        assert.ok(plain.includes('(exit 0)'), plain);
    });
});



suite('Copilot chat — exports keep the new chips (and stay sanitized)', () => {
    let dir: string;
    let session: Session;

    setup(() => {
        dir = tmpDir('pipeline-export');
        session = copilotSession(dir);
    });

    teardown(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    test('the Markdown export contains the command and file-edit chips', () => {
        const markdown = serializeSession(session);
        assert.ok(markdown.includes('⚙'), 'command chip missing from the Markdown export');
        assert.ok(markdown.includes('npm test'), markdown);
        assert.ok(markdown.includes('exit 0'), 'the exit code survives the export');
        assert.ok(markdown.includes('✎'), 'file-edit chip missing from the Markdown export');
        assert.ok(markdown.includes('sessionRenderer.ts'), markdown);
        assert.ok(markdown.includes('```diff'), 'the patch is exported as a diff fence');
        assert.ok(markdown.includes('Timed out reading request body'), 'the error notice survives');
    });

    test('the Markdown export sanitizes AI-produced payloads (SEC-9)', () => {
        const hostile: Session = {
            ...session,
            messages: [{
                id: 'm1',
                role: 'assistant',
                content: '',
                codeBlocks: [],
                blocks: [{
                    kind: 'command',
                    commandText: 'open [the docs](javascript:alert(1))',
                    output: 'see [details](javascript:alert(2))',
                }],
            }],
        };

        // SEC-9: the new payloads go through the same sanitizer as prose, so an
        // unsafe link scheme cannot ride out of a command and into a shared export.
        const sanitized = serializeSession(hostile, true);
        assert.ok(!sanitized.includes('javascript:'), 'command payloads must be sanitized');
        assert.ok(sanitized.includes('[the docs]'), sanitized);
        assert.ok(sanitized.includes('[details]'), sanitized);

        const raw = serializeSession(hostile, false);
        assert.ok(raw.includes('javascript:alert(1)'), 'sanity: sanitize=false keeps the payload');
    });

    test('the HTML export renders the chips and keeps them when sanitizing', async () => {
        const outputPath = path.join(dir, 'session.html');
        await exportSessionAsHtml(session, outputPath);
        const html = fs.readFileSync(outputPath, 'utf8');

        assert.ok(html.includes('⚙ Ran'), 'command chip missing from the HTML export');
        assert.ok(html.includes('npm test'));
        assert.ok(html.includes('exit 0'));
        assert.ok(html.includes('✎ Updated'), 'file-edit chip missing from the HTML export');
        assert.ok(html.includes('container.ts'), 'the created file is listed');
        assert.ok(html.includes('cw-block-pre'), 'the command body is rendered');
        assert.ok(html.includes('--- a/src/views/sessionRenderer.ts'),
            'the patch is derived from the block edits, not lost');
        assert.ok(!html.includes('<script'), 'the export contains no script tags');
    });
});

suite('Cline 4.x — the same pipeline, a different artifact', () => {
    const CLINE_ID = '1796075200555_2ly5i';
    let dir: string;
    let session: Session;

    setup(async () => {
        dir = tmpDir('pipeline-cline');
        const sessionDir = path.join(dir, CLINE_ID);
        fs.mkdirSync(sessionDir, { recursive: true });
        fs.writeFileSync(path.join(sessionDir, `${CLINE_ID}.json`), JSON.stringify({
            version: 1,
            session_id: CLINE_ID,
            started_at: '2026-11-11T17:49:46.484Z',
            ended_at: '2026-11-11T18:48:21.384Z',
            provider: 'cline',
            model: 'cline-pass/deepseek-v4.1-flash-1017',
            cwd: 'c:\\src\\_\\ChatWizard',
            workspace_root: 'c:\\src\\_\\ChatWizard',
            metadata: { title: 'Run the pipeline tests' },
        }), 'utf8');

        // Two commands in one `run_commands` call → two command blocks (design §5.1),
        // an `editor` patch with a search/replace payload, and a read_files tool.
        const transcript = {
            version: 1,
            updated_at: '2026-11-11T18:38:17.749Z',
            sessionId: CLINE_ID,
            messages: [
                {
                    id: 'c1',
                    role: 'user',
                    ts: 1794419388263,
                    content: [{ type: 'text', text: '<user_input mode="act">run the tests</user_input>' }],
                },
                {
                    id: 'c2',
                    role: 'assistant',
                    ts: 1794419389559,
                    content: [
                        { type: 'thinking', thinking: 'I should run lint and tests.' },
                        {
                            type: 'tool_use',
                            id: 'call-1',
                            name: 'run_commands',
                            input: { commands: ['npm run lint', 'npm test'] },
                        },
                        {
                            type: 'tool_use',
                            id: 'call-2',
                            name: 'editor',
                            input: {
                                path: 'src/logs/logService.ts',
                                old_text: 'ingestOld()',
                                new_text: 'ingestSession()',
                            },
                        },
                        {
                            type: 'tool_use',
                            id: 'call-3',
                            name: 'read_files',
                            input: { filePaths: ['src/logs/logService.ts'] },
                        },
                    ],
                },
                {
                    // Cline sends the tool results in the *next* message, which is
                    // how the parser correlates them (no session-wide map needed).
                    id: 'c3',
                    role: 'user',
                    ts: 1794419391000,
                    content: [
                        {
                            type: 'tool_result',
                            tool_use_id: 'call-1',
                            name: 'run_commands',
                            // Cline stores one entry per command.
                            content: [
                                { query: 'npm run lint', result: 'lint ok', success: true },
                                { query: 'npm test', result: '42 passing', success: true },
                            ],
                            is_error: false,
                        },
                        {
                            type: 'tool_result',
                            tool_use_id: 'call-2',
                            name: 'editor',
                            content: 'edited',
                            is_error: false,
                        },
                    ],
                },
            ],
        };
        fs.writeFileSync(path.join(sessionDir, `${CLINE_ID}.messages.json`), JSON.stringify(transcript), 'utf8');

        const parsed = await parseClineV4Session(sessionDir);
        assert.deepStrictEqual(parsed.errors, []);
        session = parsed.session;
    });

    teardown(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });


    test('one tool call with two commands yields two command blocks', () => {
        const commands = (session.messages[1].blocks ?? []).filter(b => b.kind === 'command') as Array<{
            commandText: string; toolId?: string; exitCode?: number; output?: string;
        }>;
        assert.deepStrictEqual(commands.map(c => c.commandText), ['npm run lint', 'npm test']);
        assert.ok(commands.every(c => c.toolId === 'run_commands'));
        assert.ok(commands.every(c => c.exitCode === 0), 'the tool_result supplies the exit code');
        assert.deepStrictEqual(commands.map(c => c.output), ['lint ok', '42 passing'],
            'per-command results are kept as output summaries');
    });

    test('the `editor` tool becomes a patch fileEdit with a renderable diff', () => {
        const events = projectSessionToEvents(session);
        const diffs = events.filter(e => e.type === 'diff') as DiffEvent[];
        assert.strictEqual(diffs.length, 1);
        assert.strictEqual(diffs[0].filePath, 'src/logs/logService.ts');
        assert.ok(diffs[0].diffText.includes('+ingestSession()'), diffs[0].diffText);

        const fileOps = events.filter(e => e.type === 'fileOperation') as FileOperationEvent[];
        assert.deepStrictEqual(fileOps.map(f => `${f.operationType}:${f.filePath}`),
            ['patch:src/logs/logService.ts']);
    });

    test('the reader shows the command chips and the Commands view agrees with them', () => {
        const html = renderMessageBlocks(session.messages[1].blocks ?? []);
        const commandChips = countOf(html, 'cw-block-chip-command');
        const events = projectSessionToEvents(session);
        assert.strictEqual(commandChips, 2);
        assert.strictEqual(events.filter(e => e.type === 'command').length, commandChips);
    });

    test('the read_files tool stays a tool call, not a command or an edit', () => {
        // `editor` is a file mutation → fileEdit block, so it contributes a
        // FileOperation/Diff pair rather than a generic tool call (design §5.1).
        const toolCalls = projectSessionToEvents(session).filter(e => e.type === 'toolCall') as ToolCallEvent[];
        assert.deepStrictEqual(toolCalls.map(t => t.toolName).sort(),
            ['read_files', 'run_commands', 'run_commands']);
    });

    test('reasoning stays in the reader and out of the Commands view', () => {
        const thinking = (session.messages[1].blocks ?? []).find(b => b.kind === 'thinking');
        assert.ok(thinking, 'the reader shows the reasoning');
        assert.strictEqual(
            projectSessionToEvents(session).some(e => JSON.stringify(e).includes('I should run lint')),
            false,
            'reasoning must never become an event (D1)'
        );
    });
});


suite('LogService.ingestSession — the single ingest entry point', () => {
    let dir: string;
    let service: LogService;
    let session: Session;

    setup(() => {
        dir = tmpDir('pipeline-service');
        service = new LogService(dir);
        session = copilotSession(dir);
    });

    teardown(() => {
        try { service.dispose(); } catch { /* ignore */ }
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    test('a parsed session fills the Commands view without reading the artifact twice', () => {
        const result = service.ingestSession(session);
        assert.deepStrictEqual(result.errors, [], 'a clean session reports no projection errors');
        assert.ok(result.ingested > 0);

        const stored = service.getEvents({ sessionId: session.id, limit: 500 });
        assert.strictEqual(stored.length, result.ingested);
        assert.deepStrictEqual(
            stored.map(e => e.type).sort(),
            ['command', 'diff', 'error', 'fileOperation', 'fileOperation', 'toolCall', 'toolCall']
        );
        assert.ok(stored.every(e => e.sourcePath === session.filePath), 'sourcePath points at the artifact');
        assert.ok(stored.every(e => e.sessionTitle === 'Fix the panels'), 'the cached title is stamped');
    });

    test('re-ingesting the same session is idempotent (stable ids upsert)', () => {
        service.ingestSession(session);
        const first = service.getEvents({ sessionId: session.id, limit: 500 });

        service.ingestSession(session);
        const second = service.getEvents({ sessionId: session.id, limit: 500 });

        assert.strictEqual(second.length, first.length);
        assert.deepStrictEqual(second.map(e => e.id).sort(), first.map(e => e.id).sort());
    });

    test('a block that vanished from a re-parse does not linger as a ghost row', () => {
        service.ingestSession(session);
        const assistant = session.messages[1];
        const trimmed: Session = {
            ...session,
            messages: session.messages.map((message, index) => index === 1
                ? { ...message, blocks: (assistant.blocks ?? []).filter(b => b.kind !== 'command') }
                : message),
        };

        service.ingestSession(trimmed);

        const stored = service.getEvents({ sessionId: session.id, limit: 500 });
        assert.strictEqual(stored.filter(e => e.type === 'command').length, 0,
            'the removed turn must not leave a command row behind');
        assert.strictEqual(stored.filter(e => e.type === 'diff').length, 1, 'other rows survive');
    });

    test('removing a session drops every row it contributed', () => {
        service.ingestSession(session);
        const removed = service.removeEventsForSession(session.id);
        assert.ok(removed > 0);
        assert.deepStrictEqual(service.getEvents({ sessionId: session.id }), []);
    });

    test('a session whose source has no blocks writes nothing (D8)', () => {
        const barren: Session = {
            ...session,
            id: 'barren-session',
            messages: [
                { id: 'b1', role: 'user', content: 'hi', codeBlocks: [] },
                { id: 'b2', role: 'assistant', content: 'hello', codeBlocks: [] },
            ],
        };
        const result = service.ingestSession(barren);
        assert.strictEqual(result.ingested, 0);
        assert.deepStrictEqual(service.getEvents({ sessionId: 'barren-session' }), []);
    });
});

suite('agent_events cutover — one-time rebuild (acceptance #8)', () => {
    let dir: string;

    setup(() => { dir = tmpDir('pipeline-cutover'); });
    teardown(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    test('rows written in the pre-cutover id format are gone after the first open', () => {
        const dbPath = path.join(dir, LOG_EVENTS_DB_FILENAME);
        // Simulate a store written by the six-adapter version: schema v1 and ids
        // shaped `:t{requestIndex}:i{itemIndex}:cmd`.
        const legacy = new BetterSqlite3(dbPath);
        legacy.exec(`
            CREATE TABLE agent_events (
                id TEXT PRIMARY KEY,
                event_type TEXT NOT NULL,
                timestamp TEXT NOT NULL,
                tool TEXT NOT NULL,
                session_id TEXT,
                workspace_id TEXT,
                workspace_path TEXT,
                file_path TEXT,
                source_path TEXT,
                message_index INTEGER,
                payload TEXT NOT NULL,
                raw TEXT
            );
            PRAGMA user_version = 1;
        `);
        legacy.prepare(
            `INSERT INTO agent_events (id, event_type, timestamp, tool, session_id, payload)
             VALUES (?, 'command', ?, 'copilot', 'legacy', '{}')`
        ).run('legacy:t0:i0:cmd', '2026-01-01T10:00:00.000Z');
        legacy.close();

        const service = new LogService(dir);
        try {
            assert.deepStrictEqual(service.getEvents({ limit: 100 }), [],
                'the cutover must not leave pre-cutover rows next to the new ones');
            assert.strictEqual(service.getStats().schemaVersion, 2);
        } finally {
            service.dispose();
        }
    });

    test('a store that is already current keeps its rows', () => {
        const first = new LogService(dir);
        first.ingestEvent({
            id: 'keep:m0:i0:command',
            type: 'command',
            tool: 'copilot',
            sessionId: 'keep',
            timestamp: '2026-01-01T10:00:00.000Z',
            commandText: 'npm test',
        } as LogEvent);
        first.dispose();

        const second = new LogService(dir);
        try {
            assert.strictEqual(second.getEvents({ sessionId: 'keep' }).length, 1);
        } finally {
            second.dispose();
        }
    });
});


suite('Payload caps — truncation is surfaced, never silent (D9)', () => {
    let dir: string;

    setup(() => { dir = tmpDir('pipeline-caps'); });
    teardown(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    test('a 20 000-char tool payload is capped, flagged, and still parses cleanly', () => {
        const snapshot = { kind: 0, v: { version: 3, sessionId: 'cap-1', creationDate: 1796087332000, requests: [] } };
        const turn = {
            requestId: 'r1',
            timestamp: 1796087332000,
            message: { text: 'big', parts: [] },
            response: [
                invocation({
                    toolId: 'manage_todo_list',
                    invocationMessage: 'Planning',
                    pastTenseMessage: 'Planned',
                    args: { items: ['x'.repeat(20_000)] },
                }),
            ],
        };
        const filePath = path.join(dir, 'cap-1.jsonl');
        fs.writeFileSync(filePath, [
            JSON.stringify(snapshot),
            JSON.stringify({ kind: 2, k: ['requests'], v: [turn] }),
        ].join('\n'), 'utf8');

        const { session, errors } = parseCopilotSession(filePath, 'ws', undefined, { maxBlockPayloadChars: 1_000 });
        assert.deepStrictEqual(errors, [], 'truncation is not a parse error');
        assert.strictEqual(countTruncatedBlocks(session.messages), 1);

        const tool = (session.messages[1].blocks ?? []).find(b => b.kind === 'tool') as {
            input?: string; truncated?: boolean;
        };
        assert.strictEqual(tool.truncated, true);
        assert.ok((tool.input ?? '').includes('… (truncated)'), 'the marker keeps the export honest');
        assert.ok((tool.input ?? '').length < 1_200);
    });

    test('the derived command-output cap is half the configured knob', () => {
        const snapshot = { kind: 0, v: { version: 3, sessionId: 'cap-2', creationDate: 1796087332000, requests: [] } };
        const turn = {
            requestId: 'r1',
            timestamp: 1796087332000,
            message: { text: 'run', parts: [] },
            response: [
                invocation({
                    toolId: 'run_in_terminal',
                    invocationMessage: 'Running',
                    pastTenseMessage: 'Ran',
                    args: { command: 'npm test', output: 'o'.repeat(3_000) },
                }),
            ],
        };
        const filePath = path.join(dir, 'cap-2.jsonl');
        fs.writeFileSync(filePath, [
            JSON.stringify(snapshot),
            JSON.stringify({ kind: 2, k: ['requests'], v: [turn] }),
        ].join('\n'), 'utf8');

        const { session } = parseCopilotSession(filePath, 'ws', undefined, { maxBlockPayloadChars: 1_000 });
        const command = (session.messages[1].blocks ?? []).find(b => b.kind === 'command') as {
            output?: string; truncated?: boolean;
        };
        assert.strictEqual(command.truncated, true);
        assert.ok((command.output ?? '').length <= 520,
            `expected the ½-of-cap budget (~500), got ${(command.output ?? '').length}`);
    });

    test('a capped payload still reaches the Commands view with no silent data loss', () => {
        const service = new LogService(dir);
        try {
            const session = copilotSession(dir);
            service.ingestSession(session);
            const stored = service.getEvents({ sessionId: session.id, limit: 100 });
            assert.ok(stored.some(e => e.type === 'command'));
            assert.ok(stored.some(e => e.type === 'diff'));
        } finally {
            service.dispose();
        }
    });
});


suite('Aider — prose-only transcript, same events (Phase D)', () => {
    let dir: string;

    setup(() => { dir = tmpDir('pipeline-aider'); });
    teardown(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    /** A `.aider.chat.history.md` with the shapes Aider actually writes. */
    function writeHistory(): string {
        const historyFile = path.join(dir, '.aider.chat.history.md');
        fs.writeFileSync(historyFile, [
            '# aider chat started at 2026-01-01 10:00:00',
            '#### run the tests',
            '> !npm test',
            '42 passing',
            '',
            '#### now fix the helper',
            'Applied edit to src/util.ts',
            '```diff',
            '--- a/src/util.ts',
            '+++ b/src/util.ts',
            '@@ -1 +1,2 @@',
            ' export const a = 1;',
            '+export const b = 2;',
            '```',
            '> /test',
            '',
        ].join('\n'), 'utf8');
        return historyFile;
    }

    test('a `> !cmd` line becomes a command block with its captured output', () => {
        const historyFile = writeHistory();
        const { session, errors } = parseAiderHistory({ historyFile, workspacePath: dir });
        assert.deepStrictEqual(errors, []);

        const commands = session.messages
            .flatMap(m => m.blocks ?? [])
            .filter(b => b.kind === 'command') as Array<{ commandText: string; shell?: string; output?: string; cwd?: string }>;

        assert.deepStrictEqual(commands.map(c => c.commandText), ['npm test', '/test']);
        assert.strictEqual(commands[0].shell, 'shell');
        assert.strictEqual(commands[0].output, '42 passing');
        assert.strictEqual(commands[0].cwd, dir);
        assert.strictEqual(commands[1].shell, 'aider', 'a slash command runs Aider\'s configured command');
    });

    test('`Applied edit to` and a fenced diff become one fileEdit with a diff', () => {
        const historyFile = writeHistory();
        const { session } = parseAiderHistory({ historyFile, workspacePath: dir });

        const edits = session.messages
            .flatMap(m => m.blocks ?? [])
            .filter(b => b.kind === 'fileEdit') as Array<{ filePath: string; operation: string; diffText?: string }>;
        assert.ok(edits.length >= 2, `expected the applied edit and its diff block, got ${edits.length}`);
        assert.ok(edits.every(e => e.filePath === 'src/util.ts'));

        const diffs = projectSessionToEvents(session).filter(e => e.type === 'diff') as DiffEvent[];
        assert.strictEqual(diffs.length, edits.filter(e => e.diffText).length);
        assert.ok(diffs[0].diffText.includes('+export const b = 2;'), diffs[0].diffText);
    });

    test('the Commands view gets the commands without any exit code being invented', () => {
        const historyFile = writeHistory();
        const { session } = parseAiderHistory({ historyFile, workspacePath: dir });

        const commands = projectSessionToEvents(session).filter(e => e.type === 'command') as CommandEvent[];
        assert.strictEqual(commands.length, 2);
        assert.ok(commands.every(c => c.exitCode === undefined), 'Aider records no exit codes');
    });
});


suite('Per-message block budget (design §6.3)', () => {
    test('capMessageBlocks keeps one message under 32 × the payload cap', () => {
        // 40 tool blocks with ~20 000 chars each: per-payload caps are not enough,
        // the message itself must be bounded.
        const blocks = Array.from({ length: 40 }, (_, index) => ({
            kind: 'tool' as const,
            toolId: `tool-${index}`,
            label: `Ran tool ${index}`,
            input: 'x'.repeat(20_000),
        }));

        const capped = capMessageBlocks(blocks);

        const size = JSON.stringify(capped).length;
        assert.ok(size <= 8_000 * 32, `expected ≤ ${8_000 * 32} chars, got ${size}`);
        assert.ok(capped.some(b => (b as { truncated?: boolean }).truncated === true),
            'a shortened payload is flagged');
        assert.ok(capped.some(b => b.kind === 'tool'), 'the message did not lose everything');
    });

    test('a message that already fits is returned untouched', () => {
        const blocks = [{ kind: 'tool' as const, toolId: 't', label: 'l', input: 'small' }];
        const capped = capMessageBlocks(blocks);
        assert.deepStrictEqual(capped, blocks);
        assert.strictEqual((capped[0] as { truncated?: boolean }).truncated, undefined);
    });

    test('a turn with hundreds of large edits keeps every chip instead of dropping them', () => {
        // The ChanGem specimen: one assistant turn carried 145 file edits, 33
        // reasoning blocks and 13 tool calls. The raw edit payloads (nested, so
        // invisible to a top-level-only shrinker) pushed the message over 32 × the
        // payload cap, and the old fallback popped blocks off the end — the chat
        // was stored with "… 111 more payloads omitted", i.e. the reasoning and
        // edit chips the user was looking for were gone.
        const blocks = [
            { kind: 'text' as const, text: 'x'.repeat(60_000) },
            ...Array.from({ length: 120 }, (_, index) => ({
                kind: 'fileEdit' as const,
                operation: 'patch' as const,
                filePath: `src/file-${index}.ts`,
                edits: Array.from({ length: 4 }, (_, group) => ({
                    startLine: group + 1,
                    endLine: group + 2,
                    text: 'y'.repeat(2_000),
                })),
            })),
            ...Array.from({ length: 40 }, (_, index) => ({
                kind: 'thinking' as const,
                text: 'z'.repeat(1_500),
                title: `Reviewed file-${index}.ts`,
            })),
        ];

        const cloned = JSON.parse(JSON.stringify(blocks)) as typeof blocks;
        const capped = capMessageBlocks(cloned);

        const omitted = capped.filter((block) => {
            const typed = block as { kind: string; title?: string };
            return typed.kind === 'notice' && typed.title === 'Payload limit';
        });
        assert.strictEqual(omitted.length, 0, 'no block may be dropped to satisfy the budget');
        assert.strictEqual(
            capped.filter((block) => block.kind === 'thinking').length, 40,
            'every reasoning chip survives'
        );
        assert.strictEqual(
            capped.filter((block) => block.kind === 'fileEdit').length, 120,
            'every edit chip survives'
        );
        assert.ok(
            JSON.stringify(capped).length <= 8_000 * 32,
            `expected ≤ ${8_000 * 32} chars, got ${JSON.stringify(capped).length}`
        );
        const shortened = capped.filter((block) => (block as { truncated?: boolean }).truncated === true);
        assert.ok(shortened.length > 0, 'what was shortened is flagged');
        assert.ok(
            shortened.some((block) => block.kind === 'fileEdit'),
            'the nested edit payloads are what got shortened'
        );
    });

    test('a fileEdit keeps at most 400 raw edit groups and says how many were dropped', () => {
        const edits = Array.from({ length: 450 }, (_, index) => ({
            startLine: index + 1,
            endLine: index + 1,
            text: `line ${index}`,
        }));

        const [block] = capMessageBlocks([{ kind: 'fileEdit' as const, operation: 'patch' as const, filePath: 'a.ts', edits }]);

        const typed = block as { edits: Array<{ text?: string }>; truncated?: boolean; omittedEditGroups?: number };
        assert.strictEqual(typed.edits.length, 400);
        assert.strictEqual(typed.truncated, true);
        assert.strictEqual(typed.omittedEditGroups, 50);
        assert.strictEqual(typed.edits[0].text, 'line 50', 'the oldest groups are the ones dropped');
    });

    test('the Copilot parser applies the budget to a turn with many tool calls', () => {
        const dir = tmpDir('pipeline-budget');
        try {
            const snapshot = { kind: 0, v: { version: 3, sessionId: 'budget-1', creationDate: 1796087332000, requests: [] } };
            const response = Array.from({ length: 30 }, (_, index) => invocation({
                toolId: 'manage_todo_list',
                invocationMessage: 'Planning',
                pastTenseMessage: 'Planned',
                args: { items: ['y'.repeat(20_000)] },
            }));
            const turn = {
                requestId: 'r1',
                timestamp: 1796087332000,
                message: { text: 'many calls', parts: [] },
                response,
            };
            const filePath = path.join(dir, 'budget-1.jsonl');
            fs.writeFileSync(filePath, [
                JSON.stringify(snapshot),
                JSON.stringify({ kind: 2, k: ['requests'], v: [turn] }),
            ].join('\n'), 'utf8');

            const { session } = parseCopilotSession(filePath, 'ws');
            const blocks = session.messages[1].blocks ?? [];
            assert.ok(blocks.length > 0);
            const size = JSON.stringify(blocks).length;
            assert.ok(size <= 8_000 * 32, `message block JSON must stay ≤ 256 KB, got ${size}`);
            assert.ok(countTruncatedBlocks(session.messages) > 0, 'truncation is surfaced, not silent');
            assert.deepStrictEqual(session.parseErrors ?? [], [], 'truncation is not a parse error');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

