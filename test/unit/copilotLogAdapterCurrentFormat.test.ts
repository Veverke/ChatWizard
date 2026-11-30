/**
 * test/unit/copilotLogAdapterCurrentFormat.test.ts
 *
 * Copilot Chat's *current* session format stores a tool invocation as
 * `{ kind:"toolInvocationSerialized", toolId, invocationMessage, pastTenseMessage,
 *    toolSpecificData, resultError, isComplete }` — with **no** `value` payload.
 *
 * The adapter used to read only the legacy `value` JSON string, so it silently
 * emitted zero events for every such session (no Tool Calls, no Terminal
 * Commands, no file operations). These tests lock the new behaviour in.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    hasInvalidInvocationPayload,
    parseCopilotLogEvents,
    parseToolInvocationPart,
} from '../../src/logs/adapters/copilotLogAdapter';
import { CommandEvent, FileOperationEvent, ToolCallEvent } from '../../src/logs/types';

function snapshotLine(sessionId: string): string {
    return JSON.stringify({ kind: 0, v: { version: 3, sessionId, creationDate: 1705400000000, requests: [], inputState: {} } });
}

function turnLine(
    requestId: string,
    userText: string,
    response: unknown[],
    timestamp = 1705400001000
): string {
    return JSON.stringify({
        kind: 2,
        k: ['requests'],
        v: [{ requestId, timestamp, message: { text: userText, parts: [] }, response }],
    });
}

function writeJsonl(name: string, lines: string[]): string {
    const dir = path.join(os.tmpdir(), `cw-copilot-current-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
    return filePath;
}

/** A terminal invocation in the current format (rich toolSpecificData). */
function terminalPart(command: string, terminalSessionId = '400b95d1-d1bb-490b-abf0-2a6e71610996'): Record<string, unknown> {
    return {
        kind: 'toolInvocationSerialized',
        invocationMessage: { value: `Running \`${command.slice(0, 20)}…\`` },
        isConfirmed: { type: 1, reason: 'auto-approve-all' },
        isComplete: true,
        source: { type: 'internal', label: 'Built-In' },
        icon: { id: 'terminal' },
        toolSpecificData: {
            kind: 'terminal',
            terminalToolSessionId: terminalSessionId,
            terminalCommandId: 'tool-56c23fb8',
            commandLine: { original: command, toolEdited: command },
        },
        toolCallId: 'toolu_01',
        toolId: 'run_in_terminal',
        startedAt: 1796046863939,
        completedAt: 1796046870745,
    };
}

/** A file-creation invocation in the current format (path only in the URI map). */
function createFilePart(fsPath: string): Record<string, unknown> {
    const uri = `file:///${fsPath.replace(/^\/+/, '')}`;
    return {
        kind: 'toolInvocationSerialized',
        invocationMessage: { value: `Creating [](${uri})`, uris: { [uri]: { path: fsPath } } },
        pastTenseMessage: { value: `Created [](${uri})`, uris: { [uri]: { path: fsPath } } },
        isConfirmed: { type: 1 },
        isComplete: true,
        source: { type: 'internal', label: 'Built-In' },
        toolCallId: 'toolu_02',
        toolId: 'copilot_createFile',
        startedAt: 1796046863939,
        completedAt: 1796046870745,
    };
}


suite('parseToolInvocationPart — current format', () => {
    test('resolves the tool id, command text and correlation id', () => {
        const parsed = parseToolInvocationPart(terminalPart('npm test') as never);
        assert.ok(parsed, 'a current-format part must parse');
        assert.strictEqual(parsed!.toolName, 'run_in_terminal');
        assert.strictEqual(parsed!.commandText, 'npm test');
        assert.strictEqual(parsed!.args['command'], 'npm test');
        assert.strictEqual(parsed!.correlationId, '400b95d1-d1bb-490b-abf0-2a6e71610996');
    });

    test('extracts file paths from the message URI map', () => {
        const parsed = parseToolInvocationPart(createFilePart('c:/src/_/ChanGem/src/app/container.ts') as never);
        assert.strictEqual(parsed!.toolName, 'copilot_createFile');
        assert.deepStrictEqual(parsed!.filePaths, ['c:/src/_/ChanGem/src/app/container.ts']);
    });

    test('accepts a plain-string invocation message', () => {
        const parsed = parseToolInvocationPart({
            kind: 'toolInvocationSerialized',
            toolId: 'manage_todo_list',
            invocationMessage: 'Multi-Replace String in Files',
        } as never);
        assert.strictEqual(parsed!.toolName, 'manage_todo_list');
    });

    test('a malformed legacy payload is reported, not silently parsed', () => {
        assert.strictEqual(hasInvalidInvocationPayload({ kind: 'toolInvocationSerialized', value: '{oops' } as never), true);
        assert.strictEqual(hasInvalidInvocationPayload({ kind: 'toolInvocationSerialized', value: 42 } as never), false);
        assert.strictEqual(hasInvalidInvocationPayload({ kind: 'toolInvocationSerialized', toolId: 'x' } as never), false);
    });
});

suite('parseCopilotLogEvents — current format', () => {
    test('emits toolCall and command events for a tool that has no `value`', () => {
        const filePath = writeJsonl('current-format.jsonl', [
            snapshotLine('sess-current'),
            turnLine('r1', 'run the tests', [terminalPart('npm test')]),
        ]);

        const { events, errors } = parseCopilotLogEvents(filePath, 'ws-hash');
        assert.deepStrictEqual(errors, []);

        const toolCalls = events.filter((e) => e.type === 'toolCall') as ToolCallEvent[];
        assert.strictEqual(toolCalls.length, 1, 'the invocation must produce a tool call');
        assert.strictEqual(toolCalls[0].toolName, 'run_in_terminal');
        assert.strictEqual(toolCalls[0].arguments?.['command'], 'npm test');

        const commands = events.filter((e) => e.type === 'command') as CommandEvent[];
        assert.strictEqual(commands.length, 1, 'a terminal tool must produce a command');
        assert.strictEqual(commands[0].commandText, 'npm test');
    });

    test('emits a file operation from the invocation URI when arguments are absent', () => {
        const filePath = writeJsonl('current-fileop.jsonl', [
            snapshotLine('sess-file'),
            turnLine('r1', 'create it', [createFilePart('c:/src/_/ChanGem/src/app/container.ts')]),
        ]);

        const { events } = parseCopilotLogEvents(filePath, 'ws-hash');
        const ops = events.filter((e) => e.type === 'fileOperation') as FileOperationEvent[];
        assert.strictEqual(ops.length, 1);
        assert.strictEqual(ops[0].operationType, 'create');
        assert.strictEqual(ops[0].filePath, 'c:/src/_/ChanGem/src/app/container.ts');
    });

    test('links a terminal notification back to the current-format command', () => {
        const filePath = writeJsonl('current-notification.jsonl', [
            snapshotLine('sess-notify'),
            turnLine('r1', 'run', [terminalPart('npm test')]),
            turnLine('r2', '[Terminal 400b95d1-d1bb-490b-abf0-2a6e71610996 notification: command failed with exit code 2]', []),
        ]);

        const { events } = parseCopilotLogEvents(filePath, 'ws-hash');
        const commands = events.filter((e) => e.type === 'command') as CommandEvent[];
        assert.strictEqual(commands.length, 1);
        assert.strictEqual(commands[0].commandText, 'npm test');
        assert.strictEqual(commands[0].exitCode, 2, 'exit code must be correlated via terminalToolSessionId');
        assert.ok(events.some((e) => e.type === 'error'), 'a failed exit code must record an ErrorEvent');
    });

    test('numbers messages exactly like the session reader (no drift)', () => {
        // Turn 1 reasons + calls a tool with no prose → the reader emits an assistant
        // message for it, so turn 2's user message is index 2, not 1.
        const filePath = writeJsonl('numbering.jsonl', [
            snapshotLine('sess-numbering'),
            turnLine('r1', 'first prompt', [terminalPart('npm test')]),
            turnLine('r2', 'second prompt', [terminalPart('npm run build')], 1705400002000),
        ]);

        const { events } = parseCopilotLogEvents(filePath, 'ws-hash');
        const turn1 = [...new Set(events
            .filter((e) => e.timestamp === new Date(1705400001000).toISOString())
            .map((e) => e.messageIndex))];
        const turn2 = [...new Set(events
            .filter((e) => e.timestamp === new Date(1705400002000).toISOString())
            .map((e) => e.messageIndex))];

        assert.deepStrictEqual(turn1, [0], 'turn 1 belongs to the first user message');
        assert.deepStrictEqual(turn2, [2], `expected message index 2, got ${turn2.join(',')}`);
    });

    test('legacy `value` payloads keep working', () => {
        const filePath = writeJsonl('legacy.jsonl', [
            snapshotLine('sess-legacy'),
            turnLine('r1', 'legacy', [{
                kind: 'toolInvocationSerialized',
                value: JSON.stringify({ tool: 'run_in_terminal', arguments: { command: 'npm run build' } }),
            }]),
        ]);

        const { events } = parseCopilotLogEvents(filePath, 'ws-hash');
        assert.strictEqual(events.filter((e) => e.type === 'toolCall').length, 1);
        const commands = events.filter((e) => e.type === 'command') as CommandEvent[];
        assert.strictEqual(commands[0].commandText, 'npm run build');
    });
});

