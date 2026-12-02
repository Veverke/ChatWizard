/**
 * test/unit/markdownSerializer.blockKinds.test.ts
 *
 * Block-level Markdown export. `markdownSerializeBlocks.test.ts` covers the
 * thinking / tool / notice happy path; this file pins the *degenerate* shapes a
 * real transcript produces — commands with no exit code, file edits with only
 * one side of the line stats, an operation a newer parser invented, notices
 * without a title — because an export that drops them loses exactly the part of
 * an aborted run a user needs to continue from.
 *
 * It also covers the metadata fallbacks of the session / combined / folder
 * serializers (untitled sessions, blank first lines, folderless exports).
 */

import * as assert from 'assert';
import {
    serializeBlocksToMarkdown,
    serializeFolderExport,
    serializeSession,
    serializeSessions,
} from '../../src/export/markdownSerializer';
import { MessageBlock, Session } from '../../src/types/index';

function makeSession(overrides: Partial<Session>): Session {
    return {
        id: 'sess',
        title: 'Test Session',
        source: 'copilot',
        workspaceId: 'ws',
        workspacePath: 'C:\\src\\app',
        messages: [],
        filePath: 'C:\\src\\app\\sess.jsonl',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:01:00.000Z',
        ...overrides,
    };
}

suite('serializeBlocksToMarkdown — reasoning edge cases', () => {
    test('a reasoning block without duration or title still gets a summary', () => {
        const markdown = serializeBlocksToMarkdown([{ kind: 'thinking', text: 'Hmm.' }]);

        assert.ok(markdown.includes('<details><summary>💭 — Thought</summary>'), markdown);
    });

    test('a logged duration is rendered as "Thought for …"', () => {
        const markdown = serializeBlocksToMarkdown([
            { kind: 'thinking', text: 'Hmm.', durationMs: 4_200 },
        ]);

        assert.ok(markdown.includes('Thought for 4.2s'), markdown);
    });

    test('a reasoning block with no captured text says so instead of rendering nothing', () => {
        const markdown = serializeBlocksToMarkdown([{ kind: 'thinking', text: '' }]);

        assert.ok(markdown.includes('_(no reasoning text captured)_'), markdown);
    });
});

suite('serializeBlocksToMarkdown — tool calls', () => {
    test('arguments, result, error and a payload that already contains a fence', () => {
        const markdown = serializeBlocksToMarkdown([
            {
                kind: 'tool',
                toolId: 'run_in_terminal',
                label: 'Ran npm test',
                input: '{"command":"npm test"}',
                result: '```\n42 passing\n```',
                error: 'exit 1',
            },
        ]);

        assert.ok(markdown.includes('**Arguments**'), markdown);
        assert.ok(markdown.includes('````\n```\n42 passing\n```\n````'), 'a payload with fences uses a longer fence');
        assert.ok(markdown.includes('**Error**'), markdown);
        assert.ok(markdown.includes('exit 1'), markdown);
    });

    test('the sanitiser strips unsafe links from a payload unless it is disabled', () => {
        const block: MessageBlock = {
            kind: 'tool',
            toolId: 'fetch_page',
            label: 'Fetched page',
            result: '[click](javascript:alert(1))',
        };

        assert.ok(!serializeBlocksToMarkdown([block]).includes('javascript:'));
        assert.ok(serializeBlocksToMarkdown([block], false).includes('javascript:alert(1)'));
    });
});

suite('serializeBlocksToMarkdown — commands', () => {
    test('exit code, context, output and error text are all exported', () => {
        const markdown = serializeBlocksToMarkdown([
            {
                kind: 'command',
                commandText: 'npm test',
                cwd: 'C:\\src\\app',
                shell: 'pwsh',
                exitCode: 2,
                output: '2 failing',
                errorText: 'boom',
            },
        ]);

        assert.ok(markdown.includes('⚙ Ran `npm test` — exit 2</summary>'), markdown);
        assert.ok(markdown.includes('**Context** — C:\\src\\app · pwsh'), markdown);
        assert.ok(markdown.includes('**Output**'), markdown);
        assert.ok(markdown.includes('**Error**'), markdown);
    });

    test('a command with no captured metadata exports the bare summary', () => {
        const markdown = serializeBlocksToMarkdown([{ kind: 'command', commandText: 'pwd' }]);

        assert.ok(markdown.includes('⚙ Ran `pwd`</summary>'), markdown);
        assert.ok(!markdown.includes('**Context**'), 'no context line without cwd / shell');
        assert.ok(!markdown.includes('**Output**'), 'no output fence without output');
    });

    test('a multi-line command is collapsed to its first line in the summary', () => {
        const markdown = serializeBlocksToMarkdown([
            { kind: 'command', commandText: `echo ${'x'.repeat(200)}\nsecond line` },
        ]);

        assert.ok(markdown.includes(`⚙ Ran \`echo ${'x'.repeat(115)}…\``), markdown);
        assert.ok(!markdown.includes('second line'), 'the summary stays one line');
    });

    test('a command without text still serializes', () => {
        const markdown = serializeBlocksToMarkdown([{ kind: 'command', commandText: '' }]);

        assert.ok(markdown.includes('⚙ Ran ``</summary>'), markdown);
    });
});

suite('serializeBlocksToMarkdown — file edits', () => {
    test('every known operation has its own verb', () => {
        const markdown = serializeBlocksToMarkdown([
            { kind: 'fileEdit', operation: 'create', filePath: 'src/a.ts' },
            { kind: 'fileEdit', operation: 'delete', filePath: 'src/b.ts' },
            { kind: 'fileEdit', operation: 'move', filePath: 'src/c.ts' },
            { kind: 'fileEdit', operation: 'rename', filePath: 'src/d.ts' },
            { kind: 'fileEdit', operation: 'mkdir', filePath: 'src/e' },
            { kind: 'fileEdit', operation: 'patch', filePath: 'src/f.ts' },
        ]);

        for (const [verb, file] of [
            ['Created', 'a.ts'],
            ['Deleted', 'b.ts'],
            ['Moved', 'c.ts'],
            ['Renamed', 'd.ts'],
            ['Created folder', 'e'],
            ['Updated', 'f.ts'],
        ]) {
            assert.ok(markdown.includes(`✎ ${verb} ${file}`), `${verb} ${file} missing from\n${markdown}`);
        }
    });

    test('an operation this revision does not know falls back to "Updated"', () => {
        const block = { kind: 'fileEdit', operation: 'teleport', filePath: 'src/g.ts' } as unknown as MessageBlock;

        assert.ok(serializeBlocksToMarkdown([block]).includes('✎ Updated g.ts'));
    });

    test('line stats print both sides when only one side was logged', () => {
        const markdown = serializeBlocksToMarkdown([
            { kind: 'fileEdit', operation: 'patch', filePath: 'src/a.ts', addedLines: 4 },
            { kind: 'fileEdit', operation: 'patch', filePath: 'src/b.ts', removedLines: 7 },
        ]);

        assert.ok(markdown.includes('✎ Updated a.ts +4 −0'), markdown);
        assert.ok(markdown.includes('✎ Updated b.ts +0 −7'), markdown);
    });

    test('a move keeps the previous path and the raw diff', () => {
        const markdown = serializeBlocksToMarkdown([
            {
                kind: 'fileEdit',
                operation: 'move',
                filePath: 'src/c.ts',
                oldPath: 'src/old-c.ts',
                toolId: 'apply_patch',
                diffText: '--- a/src/old-c.ts\n+++ b/src/c.ts',
            },
        ]);

        assert.ok(markdown.includes('**From:** `src/old-c.ts`'), markdown);
        assert.ok(markdown.includes('**Tool:** `apply_patch`'), markdown);
        assert.ok(markdown.includes('```diff\n--- a/src/old-c.ts\n+++ b/src/c.ts\n```'), markdown);
    });
});

suite('serializeBlocksToMarkdown — notices', () => {
    test('a notice without a title is labelled with its variant', () => {
        const markdown = serializeBlocksToMarkdown([{ kind: 'notice', variant: 'limit', text: 'Rate limited.' }]);

        assert.ok(markdown.includes('> ⏹ **limit** — Rate limited.'), markdown);
    });

    test('an unknown variant falls back to the warning glyph and collapses newlines', () => {
        const block = { kind: 'notice', variant: 'mystery', text: 'line one\nline two' } as unknown as MessageBlock;

        assert.ok(serializeBlocksToMarkdown([block]).includes('> ⚠ **mystery** — line one line two'));
    });
});

suite('markdownSerializer — metadata fallbacks', () => {
    test('an untitled session exports as "Untitled Session"', () => {
        const markdown = serializeSession(makeSession({ title: '' }));

        assert.ok(markdown.startsWith('# Untitled Session'), markdown);
    });

    test('a user turn that starts with a blank line is headed "Prompt"', () => {
        const markdown = serializeSession(makeSession({
            messages: [{ id: 'm1', role: 'user', content: '   \nhello there', codeBlocks: [] }],
        }));

        assert.ok(markdown.includes('## Prompt'), markdown);
    });

    test('the combined export lists an untitled session in the table of contents', () => {
        const markdown = serializeSessions([makeSession({ title: '' })], 'combined');

        assert.ok(markdown.includes('1. [Untitled Session](#untitled-session)'), markdown);
    });

    test('a folder export without a folder name keeps the generic title', () => {
        const markdown = serializeFolderExport([makeSession({})]);

        assert.ok(markdown.includes('# Chat Wizard Export'), markdown);
        assert.ok(!markdown.includes('- **Folder:**'), 'no folder line without a folder');
    });
});
