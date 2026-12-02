/**
 * test/unit/messageBlocks.test.ts
 *
 * The block helpers are the single source of truth for three separate paths:
 *   - `blocksToPlainText` — `data-raw` (copy as reference) and the export
 *     fallback, so reasoning / tool activity never silently disappears;
 *   - `sessionRenderSignature` — the reader's HTML cache key, which must move
 *     whenever the rendered output can change;
 *   - `countTruncatedBlocks` — the header badge that keeps size-cap truncation
 *     visible instead of silent.
 *
 * Every block kind is exercised here, including the branches where an optional
 * payload is absent (`title`, `result`, `output`, line stats), because those are
 * exactly the shapes a source tool persists for an aborted or failed turn.
 */

import * as assert from 'assert';
import {
    blocksToPlainText,
    countTruncatedBlocks,
    formatBlockDuration,
    hasVisibleBlocks,
    isVisibleMessage,
    sessionRenderSignature,
} from '../../src/utils/messageBlocks';
import { MessageBlock } from '../../src/types/index';

suite('messageBlocks — blocksToPlainText', () => {
    test('renders prose and reasoning, with the title only when present', () => {
        const text = blocksToPlainText([
            { kind: 'text', text: 'Here is the plan.' },
            { kind: 'thinking', text: 'Read the work plan first.', title: 'Reviewed the plan' },
            { kind: 'thinking', text: 'Then edit the file.' },
        ]);

        assert.strictEqual(
            text,
            'Here is the plan.\n\n'
            + '[Thinking] Reviewed the plan\nRead the work plan first.\n\n'
            + '[Thinking]\nThen edit the file.',
        );
    });

    test('renders a tool call with arguments, result and error', () => {
        const text = blocksToPlainText([
            {
                kind: 'tool',
                toolId: 'run_in_terminal',
                label: 'Ran npm test',
                input: '{"command":"npm test"}',
                result: '42 passing',
                error: 'exit 1',
            },
        ]);

        assert.strictEqual(
            text,
            '[Tool: run_in_terminal] Ran npm test\n\n'
            + '{"command":"npm test"}\n\n'
            + '42 passing\n\n'
            + 'Error: exit 1',
        );
    });

    test('a tool call with no logged payload renders the label alone', () => {
        const text = blocksToPlainText([
            { kind: 'tool', toolId: 'manage_todo_list', label: 'Updated the todo list' },
        ]);

        assert.strictEqual(text, '[Tool: manage_todo_list] Updated the todo list');
    });
});


suite('messageBlocks — blocksToPlainText: commands', () => {
    test('renders exit code, context, output and error text', () => {
        const text = blocksToPlainText([
            {
                kind: 'command',
                commandText: 'npm test',
                toolId: 'run_commands',
                cwd: 'C:\\src\\app',
                shell: 'pwsh',
                exitCode: 2,
                output: '2 failing',
                errorText: 'test failed',
            },
        ]);

        assert.strictEqual(
            text,
            '[Command: run_commands] npm test (exit 2)\n'
            + 'C:\\src\\app · pwsh\n\n'
            + '2 failing\n\n'
            + 'Error: test failed',
        );
    });

    test('a command with no metadata falls back to "shell" and drops the empty parts', () => {
        assert.strictEqual(
            blocksToPlainText([{ kind: 'command', commandText: 'pwd' }]),
            '[Command: shell] pwd',
        );
    });

    test('command context keeps whichever of cwd / shell was logged', () => {
        assert.strictEqual(
            blocksToPlainText([{ kind: 'command', commandText: 'ls', cwd: 'C:\\src' }]),
            '[Command: shell] ls\nC:\\src',
        );
        assert.strictEqual(
            blocksToPlainText([{ kind: 'command', commandText: 'ls', shell: 'bash' }]),
            '[Command: shell] ls\nbash',
        );
    });
});

suite('messageBlocks — blocksToPlainText: file edits', () => {
    test('renders line stats, previous path and diff', () => {
        const text = blocksToPlainText([
            {
                kind: 'fileEdit',
                operation: 'rename',
                filePath: 'src/new.ts',
                oldPath: 'src/old.ts',
                addedLines: 3,
                removedLines: 1,
                diffText: '--- a/src/old.ts\n+++ b/src/new.ts',
            },
        ]);

        assert.strictEqual(
            text,
            '[rename] src/new.ts +3 −1 (from src/old.ts)\n\n'
            + '--- a/src/old.ts\n+++ b/src/new.ts',
        );
    });

    test('one side of the line stats still prints both sides', () => {
        assert.strictEqual(
            blocksToPlainText([
                { kind: 'fileEdit', operation: 'patch', filePath: 'src/a.ts', addedLines: 4 },
            ]),
            '[patch] src/a.ts +4 −0',
        );
        assert.strictEqual(
            blocksToPlainText([
                { kind: 'fileEdit', operation: 'delete', filePath: 'src/a.ts', removedLines: 7 },
            ]),
            '[delete] src/a.ts +0 −7',
        );
    });

    test('a file edit without stats or a diff prints just the path', () => {
        assert.strictEqual(
            blocksToPlainText([{ kind: 'fileEdit', operation: 'mkdir', filePath: 'src/lib' }]),
            '[mkdir] src/lib',
        );
    });
});

suite('messageBlocks — blocksToPlainText: notices', () => {
    test('uses the title when logged and the variant otherwise', () => {
        assert.strictEqual(
            blocksToPlainText([
                { kind: 'notice', variant: 'error', title: 'Request failed', text: 'Timed out.' },
                { kind: 'notice', variant: 'limit', text: 'Rate limited.' },
            ]),
            '[Request failed] Timed out.\n\n[limit] Rate limited.',
        );
    });

    test('an empty block list renders the empty string', () => {
        assert.strictEqual(blocksToPlainText([]), '');

suite('messageBlocks — formatBlockDuration', () => {
    test('milliseconds below one second', () => {
        assert.strictEqual(formatBlockDuration(850.4), '850ms');
        assert.strictEqual(formatBlockDuration(0), '0ms');
    });

    test('seconds keep one decimal below ten seconds and round above', () => {
        assert.strictEqual(formatBlockDuration(4_200), '4.2s');
        assert.strictEqual(formatBlockDuration(12_500), '13s');
    });

    test('minutes drop the seconds part when it rounds to zero', () => {
        assert.strictEqual(formatBlockDuration(60_000), '1m');
        assert.strictEqual(formatBlockDuration(72_400), '1m 12s');
    });

    test('negative and non-finite durations render nothing', () => {
        assert.strictEqual(formatBlockDuration(-1), '');
        assert.strictEqual(formatBlockDuration(Number.NaN), '');
        assert.strictEqual(formatBlockDuration(Number.POSITIVE_INFINITY), '');
    });
});

suite('messageBlocks — visibility helpers', () => {
    test('hasVisibleBlocks ignores blank prose but accepts any chip', () => {
        assert.strictEqual(hasVisibleBlocks(undefined), false);
        assert.strictEqual(hasVisibleBlocks([]), false);
        assert.strictEqual(hasVisibleBlocks([{ kind: 'text', text: '   \n ' }]), false);
        assert.strictEqual(hasVisibleBlocks([{ kind: 'text', text: 'Done.' }]), true);
        assert.strictEqual(hasVisibleBlocks([{ kind: 'thinking', text: '' }]), true);
    });

    test('isVisibleMessage honours the removed flag before anything else', () => {
        assert.strictEqual(isVisibleMessage({ content: 'hello', removed: true }), false);
    });

    test('isVisibleMessage keeps prose, skipped turns and chip-only turns', () => {
        assert.strictEqual(isVisibleMessage({ content: 'hello' }), true);
        assert.strictEqual(isVisibleMessage({ content: '   ', skipped: true }), true);
        assert.strictEqual(
            isVisibleMessage({ content: '', blocks: [{ kind: 'tool', toolId: 't', label: 'Ran t' }] }),
            true,
        );
    });

    test('isVisibleMessage drops a turn with no prose and no visible chip', () => {
        assert.strictEqual(isVisibleMessage({ content: '   ' }), false);
        assert.strictEqual(isVisibleMessage({ content: '', blocks: [{ kind: 'text', text: ' ' }] }), false);
    });
});

    });
});


suite('messageBlocks — sessionRenderSignature', () => {
    test('a session without messages has a zeroed signature', () => {
        assert.strictEqual(sessionRenderSignature(null as never), 'm0.b0.n0.c0.k0.s0.r0');
        assert.strictEqual(sessionRenderSignature({ messages: [] }), 'm0.b0.n0.c0.k0.s0.r0');
    });

    test('counts messages, blocks, visible payload characters and flags', () => {
        const signature = sessionRenderSignature({
            messages: [
                // prose + one text block, two code blocks, skipped
                { content: 'abc', codeBlocks: [{}, {}], skipped: true, blocks: [{ kind: 'text', text: 'hello' }] },
                // a turn with no blocks at all still counts as a message
                {},
                // removed turn; reasoning with and without a title
                {
                    removed: true,
                    blocks: [
                        { kind: 'thinking', text: 'abc', title: 'xy' },
                        { kind: 'thinking', text: 'zz' },
                    ],
                },
                // tool calls with and without a result
                {
                    content: 'q',
                    blocks: [
                        { kind: 'tool', toolId: 't1', label: 'abc', result: 'de' },
                        { kind: 'tool', toolId: 't2', label: 'ab' },
                    ],
                },
                // commands with and without captured output
                {
                    blocks: [
                        { kind: 'command', commandText: 'ls', output: 'out' },
                        { kind: 'command', commandText: 'pwd' },
                    ],
                },
                { blocks: [{ kind: 'fileEdit', operation: 'patch', filePath: 'src/a.ts' }] },
                { blocks: [{ kind: 'notice', variant: 'error', text: 'boom' }] },
                // a block kind this revision does not render still counts as a block
                { blocks: [{ kind: 'video', url: 'x' } as unknown as MessageBlock] },
            ],
        });

        assert.strictEqual(signature, 'm8.b10.n9.c43.k2.s1.r1');
    });
});

suite('messageBlocks — countTruncatedBlocks', () => {
    test('counts only non-prose blocks that were cut by a size cap', () => {
        const messages: Array<{ blocks?: MessageBlock[] }> = [
            { blocks: undefined },
            { blocks: [{ kind: 'text', text: 'a' }] },
            { blocks: [{ kind: 'tool', toolId: 't', label: 'Ran t', truncated: true }] },
            { blocks: [{ kind: 'command', commandText: 'ls', truncated: true }] },
            { blocks: [{ kind: 'tool', toolId: 't', label: 'Ran t' }] },
        ];

        assert.strictEqual(countTruncatedBlocks(messages), 2);
    });

    test('no blocks means nothing was truncated', () => {
        assert.strictEqual(countTruncatedBlocks([]), 0);
    });
});
