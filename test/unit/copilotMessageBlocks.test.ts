/**
 * test/unit/copilotMessageBlocks.test.ts
 *
 * Copilot session parser — ordered message blocks (reasoning, tool calls,
 * notices, request failures).
 *
 * Regression guard for the "aborted conversation" failure mode: a turn that only
 * reasoned and called tools used to yield *no* assistant message at all, so the
 * exported transcript contained nothing but the prompt.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseCopilotSession } from '../../src/parsers/copilot';
import { DEFAULT_MAX_BLOCK_PAYLOAD_CHARS, toolPartToBlock } from '../../src/parsers/copilotBlocks';
import { Message, MessageBlock } from '../../src/types/index';

function snapshotLine(sessionId: string, creationDate = 1705400000000): string {
    return JSON.stringify({ kind: 0, v: { version: 3, sessionId, creationDate, requests: [], inputState: {} } });
}

function turnLine(
    requestId: string,
    timestamp: number,
    userText: string,
    response: unknown[],
    result?: unknown
): string {
    const turn: Record<string, unknown> = {
        requestId,
        timestamp,
        message: { text: userText, parts: [] },
        response,
    };
    if (result !== undefined) { turn['result'] = result; }
    return JSON.stringify({ kind: 2, k: ['requests'], v: [turn] });
}

function writeJsonl(lines: string[]): string {
    const dir = path.join(os.tmpdir(), `cw-copilot-blocks-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'session.jsonl');
    fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
    return filePath;
}

function parse(lines: string[]): Message[] {
    const filePath = writeJsonl(lines);
    const { session, errors } = parseCopilotSession(filePath, 'ws-hash');
    assert.deepStrictEqual(errors, [], `unexpected parse errors: ${errors.join(', ')}`);
    return session.messages;
}

function blocksOf(message: Message): MessageBlock[] {
    assert.ok(message.blocks && message.blocks.length > 0, 'expected blocks on the message');
    return message.blocks;
}

function thinkingPart(text: string, title?: string, durationMs?: number): Record<string, unknown> {
    const part: Record<string, unknown> = {
        kind: 'thinking',
        value: text,
        reasoningStartedAt: 1705400001000,
    };
    if (title !== undefined) { part['generatedTitle'] = title; }
    if (durationMs !== undefined) { part['reasoningDurationMs'] = durationMs; }
    return part;
}

function toolPart(options: {
    toolId: string;
    invocation: string;
    past: string;
    args?: Record<string, unknown>;
    extra?: Record<string, unknown>;
}): Record<string, unknown> {
    return {
        kind: 'toolInvocationSerialized',
        toolId: options.toolId,
        invocationMessage: { value: options.invocation },
        pastTenseMessage: { value: options.past },
        isComplete: true,
        value: JSON.stringify({ tool: options.toolId, arguments: options.args ?? {} }),
        ...(options.extra ?? {}),
    };
}

suite('parseCopilotSession — reasoning / tool / notice blocks', () => {
    test('persists thinking parts as blocks', () => {
        const messages = parse([
            snapshotLine('s1'),
            turnLine('r1', 1705400005000, 'do the thing', [
                thinkingPart('I will read the file first.', 'Reviewed the config loader.', 22046),
                { value: 'Done.' },
            ]),
        ]);

        const assistant = messages[1];
        assert.strictEqual(assistant.role, 'assistant');
        const thinking = blocksOf(assistant).find((block) => block.kind === 'thinking');
        assert.ok(thinking, 'expected a thinking block');
        assert.strictEqual((thinking as { text: string }).text, 'I will read the file first.');
        assert.strictEqual((thinking as { title?: string }).title, 'Reviewed the config loader.');
        assert.strictEqual((thinking as { durationMs?: number }).durationMs, 22046);
    });

    test('reasoning never leaks into Message.content', () => {
        const messages = parse([
            snapshotLine('s2'),
            turnLine('r1', 1705400005000, 'go', [
                thinkingPart('SECRET REASONING', 'hidden', 1200),
                { value: 'Visible answer.' },
            ]),
        ]);

        assert.strictEqual(messages[1].content, 'Visible answer.');
        assert.ok(!messages[1].content.includes('SECRET REASONING'));
    });

    test('emits an assistant turn when there is no prose, only chips', () => {
        const messages = parse([
            snapshotLine('s3'),
            turnLine('r1', 1705400005000, 'implement phase 1', [
                thinkingPart('Planning the modules.', 'Laid out the module graph.', 3000),
                toolPart({
                    toolId: 'copilot_createFile',
                    invocation: 'Creating container.ts',
                    past: 'Created [](file:///c%3A/src/app/container.ts)',
                    args: { filePath: 'src/app/container.ts' },
                }),
            ]),
        ]);

        assert.strictEqual(messages.length, 2);
        assert.strictEqual(messages[1].role, 'assistant');
        assert.strictEqual(messages[1].content, '', 'prose stays empty');
        const kinds = blocksOf(messages[1]).map((block) => block.kind);
        // Phase A: `copilot_createFile` is a structured file mutation, so it becomes
        // a `fileEdit` block instead of a generic tool chip (design §5.1).
        assert.deepStrictEqual(kinds, ['thinking', 'fileEdit']);
        const edit = blocksOf(messages[1])[1] as {
            operation: string; filePath: string; toolId?: string;
        };
        assert.strictEqual(edit.operation, 'create');
        assert.strictEqual(edit.filePath, 'src/app/container.ts');
        assert.strictEqual(edit.toolId, 'copilot_createFile');
    });

    test('captures tool arguments, label and status', () => {
        const messages = parse([
            snapshotLine('s4'),
            turnLine('r1', 1705400005000, 'plan the work', [
                toolPart({
                    toolId: 'manage_todo_list',
                    invocation: 'Updating the todo list',
                    past: 'Updated the todo list',
                    args: { items: ['one', 'two'] },
                }),
            ]),
        ]);

        const tool = blocksOf(messages[1]).find((block) => block.kind === 'tool');
        assert.ok(tool, 'expected a tool block');
        const typed = tool as {
            toolId: string; label: string; status?: string; input?: string;
        };
        assert.strictEqual(typed.toolId, 'manage_todo_list');
        assert.strictEqual(typed.label, 'Updated the todo list');
        assert.strictEqual(typed.status, 'ok');
        assert.ok(typed.input?.includes('"one"'), 'arguments are captured');
    });

    test('a terminal tool call becomes a command block with its command text', () => {
        const messages = parse([
            snapshotLine('s4b'),
            turnLine('r1', 1705400005000, 'run the tests', [
                toolPart({
                    toolId: 'run_in_terminal',
                    invocation: 'Running npm test',
                    past: 'Ran npm test',
                    args: { command: 'npm test', cwd: 'c:\\repo' },
                    extra: {
                        toolSpecificData: {
                            kind: 'terminal',
                            commandLine: { original: 'npm test' },
                            terminalToolSessionId: '7b3a4f9e-0000-4000-8000-000000000000',
                        },
                        isComplete: false,
                    },
                }),
            ]),
        ]);

        const command = blocksOf(messages[1]).find((block) => block.kind === 'command') as {
            commandText: string; cwd?: string; toolId?: string; exitCode?: number;
        };
        assert.ok(command, 'expected a command block');
        assert.strictEqual(command.commandText, 'npm test');
        assert.strictEqual(command.cwd, 'c:\\repo');
        assert.strictEqual(command.toolId, 'run_in_terminal');
        assert.strictEqual(command.exitCode, undefined, 'no fake exit code before the notification');
        assert.strictEqual(
            blocksOf(messages[1]).some((block) => block.kind === 'tool'),
            false,
            'a command is not also a generic tool chip'
        );
    });

    test('marks failed commands with the error text from the invocation', () => {
        const messages = parse([
            snapshotLine('s5'),
            turnLine('r1', 1705400005000, 'build', [
                toolPart({
                    toolId: 'run_in_terminal',
                    invocation: 'Running build',
                    past: 'Ran build',
                    args: { command: 'npm run build' },
                    extra: { isComplete: true, resultError: { message: 'exit code 1' } },
                }),
            ]),
        ]);

        const command = blocksOf(messages[1]).find((block) => block.kind === 'command') as {
            commandText: string; errorText?: string;
        };
        assert.strictEqual(command.commandText, 'npm run build');
        assert.strictEqual(command.errorText, 'exit code 1');
    });

    test('captures request-level failures as error notices', () => {
        const messages = parse([
            snapshotLine('s6'),
            turnLine('r1', 1705400005000, '@agent Try Again', [], {
                errorDetails: {
                    code: 'failed',
                    message: 'Sorry, your request failed. Reason: Request Failed: 408 Timed out reading request body.',
                },
                metadata: { maxToolCallsExceeded: true },
            }),
        ]);

        assert.strictEqual(messages.length, 2, 'a failed turn still produces an assistant message');
        const blocks = blocksOf(messages[1]);
        assert.strictEqual(blocks.length, 2);
        assert.strictEqual(blocks[0].kind, 'notice');
        assert.strictEqual((blocks[0] as { variant: string }).variant, 'error');
        assert.ok((blocks[0] as { text: string }).text.includes('Timed out reading request body'));
        assert.strictEqual((blocks[1] as { variant: string }).variant, 'limit');
    });


    test('preserves the original order of prose, reasoning and tool calls', () => {
        const messages = parse([
            snapshotLine('s7'),
            turnLine('r1', 1705400005000, 'mixed', [
                { value: 'First paragraph.' },
                thinkingPart('Second step reasoning.', 'Analyzed the repo'),
                toolPart({ toolId: 'run_in_terminal', invocation: 'Running', past: 'Ran' }),
                { value: 'Final paragraph.' },
            ]),
        ]);

        const kinds = blocksOf(messages[1]).map((block) => block.kind);
        assert.deepStrictEqual(kinds, ['text', 'thinking', 'tool', 'text']);
        assert.strictEqual(messages[1].content, 'First paragraph.\nFinal paragraph.');
    });

    test('captures confirmation, progress and MCP notices', () => {
        const messages = parse([
            snapshotLine('s8'),
            turnLine('r1', 1705400005000, 'loop', [
                { kind: 'mcpServersStarting', didStartServerIds: ['github'] },
                { kind: 'progressTaskSerialized', content: { value: 'Recovered from a request error' } },
                { kind: 'confirmation', title: 'Continue to iterate?', message: { value: 'Copilot has been working for a while.' } },
            ]),
        ]);

        const variants = blocksOf(messages[1])
            .filter((block) => block.kind === 'notice')
            .map((block) => (block as { variant: string }).variant);
        assert.deepStrictEqual(variants, ['mcp', 'progress', 'confirmation']);
    });

    test('captures the context a prompt carried as a reference notice', () => {
        const turn = {
            requestId: 'r1',
            timestamp: 1705400005000,
            message: { text: 'use the conventions', parts: [] },
            response: [{ value: 'ok' }],
            contentReferences: [
                { kind: 'reference', reference: { fsPath: 'c:\\Users\\me\\.copilot\\instructions\\chatwizard-global.instructions.md' } },
                { kind: 'reference', reference: { name: 'sessionRenderer.ts' } },
            ],
        };
        const messages = parse([
            snapshotLine('s11'),
            JSON.stringify({ kind: 2, k: ['requests'], v: [turn] }),
        ]);

        const first = blocksOf(messages[1])[0];
        assert.strictEqual(first.kind, 'notice');
        const notice = first as { variant: string; title?: string; text: string };
        assert.strictEqual(notice.variant, 'reference');
        assert.strictEqual(notice.title, 'Context attached (2)');
        assert.ok(notice.text.includes('chatwizard-global.instructions.md'));
        assert.ok(notice.text.includes('sessionRenderer.ts'));
    });

    test('skips structurally empty parts (undoStop / codeblockUri)', () => {
        const messages = parse([
            snapshotLine('s9'),
            turnLine('r1', 1705400005000, 'edit', [
                { value: 'Here you go:' },
                { kind: 'undoStop', id: 'u1' },
                { kind: 'codeblockUri', uri: { fsPath: 'src/a.ts' }, isEdit: true },
            ]),
        ]);

        const kinds = blocksOf(messages[1]).map((block) => block.kind);
        assert.deepStrictEqual(kinds, ['text']);
    });

    test('marks a capped tool payload as truncated so the header can say so', () => {
        const huge = { items: ['x'.repeat(20_000)] };
        const messages = parse([
            snapshotLine('s12'),
            turnLine('r1', 1705400005000, 'big plan', [
                toolPart({ toolId: 'manage_todo_list', invocation: 'Planning', past: 'Planned', args: huge }),
            ]),
        ]);

        const tool = blocksOf(messages[1]).find((block) => block.kind === 'tool') as {
            input?: string; truncated?: boolean;
        };
        assert.strictEqual(tool.truncated, true, 'capped payload must be flagged');
        assert.ok((tool.input ?? '').includes('… (truncated)'), 'head/tail kept with a marker');
        assert.ok((tool.input ?? '').length < 20_000);
    });

    test('a small payload is not flagged as truncated', () => {
        const messages = parse([
            snapshotLine('s13'),
            turnLine('r1', 1705400005000, 'small', [
                toolPart({ toolId: 'manage_todo_list', invocation: 'Planning', past: 'Planned', args: { items: ['a'] } }),
            ]),
        ]);
        const tool = blocksOf(messages[1]).find((block) => block.kind === 'tool') as { truncated?: boolean };
        assert.strictEqual(tool.truncated, undefined);
    });

    test('honours a configured payload cap instead of the default', () => {
        const filePath = writeJsonl([
            snapshotLine('s14'),
            turnLine('r1', 1705400005000, 'cap it', [
                toolPart({
                    toolId: 'manage_todo_list',
                    invocation: 'Planning',
                    past: 'Planned',
                    args: { items: ['y'.repeat(5_000)] },
                }),
            ]),
        ]);

        const { session } = parseCopilotSession(filePath, 'ws', undefined, { maxBlockPayloadChars: 1_000 });
        const tool = (session.messages[1].blocks ?? []).find((block) => block.kind === 'tool') as {
            input?: string; truncated?: boolean;
        };
        assert.strictEqual(tool.truncated, true, 'a 1 000-char cap must bite on a 5 000-char payload');
        assert.ok((tool.input ?? '').length < 1_200, `expected ~1000 chars, got ${(tool.input ?? '').length}`);
        assert.ok((tool.input ?? '').includes('… (truncated)'));
    });

    test('the default cap matches the chatwizard.maxBlockPayloadChars default', () => {
        assert.strictEqual(DEFAULT_MAX_BLOCK_PAYLOAD_CHARS, 8_000);
    });

    test('caps below the documented minimum fall back to the default', () => {
        const block = toolPartToBlock(
            toolPart({ toolId: 'x', invocation: 'i', past: 'p', args: { a: 'z'.repeat(9_000) } }) as never,
            { maxBlockPayloadChars: 10 }
        );
        assert.strictEqual(block?.truncated, true, '9 000 chars exceed the 8 000 default');
        assert.ok((block?.input ?? '').length > 1_000, 'the default (not 10) was applied');
    });

    test('still splices textEditGroup code into a fenced block', () => {
        const messages = parse([
            snapshotLine('s10'),
            turnLine('r1', 1705400005000, 'write it', [
                { value: '```' },
                { kind: 'undoStop', id: 'u2' },
                { kind: 'codeblockUri', uri: { fsPath: 'src/a.ts' }, isEdit: true },
                {
                    kind: 'textEditGroup',
                    uri: { fsPath: 'src/a.ts' },
                    edits: [[{ range: { startLineNumber: 1, endLineNumber: 0 }, text: 'export const a = 1;' }]],
                },
                { value: '```' },
            ]),
        ]);

        assert.strictEqual(messages[1].content, '```typescript\nexport const a = 1;\n```');
        assert.strictEqual(messages[1].codeBlocks.length, 1);
        assert.strictEqual(messages[1].codeBlocks[0].language, 'typescript');
    });
});
