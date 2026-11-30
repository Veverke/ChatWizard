/**
 * test/unit/markdownSerializeBlocks.test.ts
 *
 * Markdown export of sessions whose turns carry reasoning / tool blocks.
 * The "continue from where you stopped" workflow depends on this content
 * surviving the export.
 */

import * as assert from 'assert';
import { serializeBlocksToMarkdown, serializeSession } from '../../src/export/markdownSerializer';
import { Session, MessageBlock } from '../../src/types/index';

const SESSION: Session = {
    id: 'sess-1',
    title: 'Implement phase 1',
    source: 'copilot',
    workspaceId: 'ws',
    workspacePath: 'c:\\src\\_\\ChanGem',
    messages: [
        { id: 'm1', role: 'user', content: 'implement phase 1', codeBlocks: [] },
        {
            id: 'm2',
            role: 'assistant',
            content: '',
            codeBlocks: [],
            blocks: [
                { kind: 'thinking', text: 'I will read the work plan first.', title: 'Reviewed the plan', durationMs: 22_000 },
                {
                    kind: 'tool',
                    toolId: 'copilot_createFile',
                    label: 'Created [](file:///c%3A/src/app/container.ts)',
                    status: 'ok',
                    input: '{\n  "filePath": "src/app/container.ts"\n}',
                    result: 'written',
                },
                { kind: 'notice', variant: 'error', title: 'Request failed (failed)', text: 'Timed out reading request body.' },
            ],
        },
    ],
    filePath: 'c:\\src\\_\\ChanGem\\sess-1.jsonl',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
};

suite('serializeBlocksToMarkdown', () => {
    test('writes reasoning as a collapsed details block', () => {
        const markdown = serializeBlocksToMarkdown([
            { kind: 'thinking', text: 'I will read the work plan first.', title: 'Reviewed the plan', durationMs: 22_000 },
        ]);
        assert.ok(markdown.includes('<details><summary>💭 — Thought for 22s — Reviewed the plan</summary>'));
        assert.ok(markdown.includes('I will read the work plan first.'));
        assert.ok(markdown.includes('</details>'));
    });

    test('writes tool calls with arguments and result', () => {
        const markdown = serializeBlocksToMarkdown([
            { kind: 'tool', toolId: 'run_in_terminal', label: 'Ran npm test', input: '{"command":"npm test"}', result: '42 passing' },
        ]);
        assert.ok(markdown.includes('⚙ Ran npm test — `run_in_terminal`'));
        assert.ok(markdown.includes('"command":"npm test"'));
        assert.ok(markdown.includes('42 passing'));
    });

    test('writes notices as blockquotes and keeps prose inline', () => {
        const markdown = serializeBlocksToMarkdown([
            { kind: 'text', text: 'Done.' },
            { kind: 'notice', variant: 'error', title: 'Request failed', text: 'Timed out.' },
        ]);
        assert.ok(markdown.startsWith('Done.'));
        assert.ok(markdown.includes('> ⚠ **Request failed** — Timed out.'));
    });
});

suite('serializeSession — block-aware export', () => {
    test('includes reasoning and tool chips for a prose-less assistant turn', () => {
        const markdown = serializeSession(SESSION);
        assert.ok(markdown.includes('## implement phase 1'), markdown);
        assert.ok(markdown.includes('### Response'));
        assert.ok(markdown.includes('I will read the work plan first.'), 'reasoning must survive export');
        assert.ok(markdown.includes('copilot_createFile'), 'tool call must survive export');
        assert.ok(markdown.includes('Timed out reading request body.'), 'failure notice must survive export');
    });

    test('sessions without blocks are unchanged', () => {
        const plain: Session = {
            ...SESSION,
            messages: [
                { id: 'm1', role: 'user', content: 'hello', codeBlocks: [] },
                { id: 'm2', role: 'assistant', content: 'hi', codeBlocks: [] },
            ],
        };
        const markdown = serializeSession(plain);
        assert.ok(!markdown.includes('<details>'));
        assert.ok(markdown.includes('hi'));
    });
});
