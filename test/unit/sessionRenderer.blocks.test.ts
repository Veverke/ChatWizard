/**
 * test/unit/sessionRenderer.blocks.test.ts
 *
 * Reader rendering of ordered message blocks: reasoning / tool / notice chips are
 * collapsed by default (exactly like Copilot and Cline), expandable on click, and
 * prose keeps its Markdown rendering.
 */

import * as assert from 'assert';
import {
    humanizeToolLabel,
    renderMessage,
    renderMessageBlocks,
} from '../../src/views/sessionRenderer';
import { countTruncatedBlocks, isVisibleMessage } from '../../src/utils/messageBlocks';
import { Message, MessageBlock } from '../../src/types/index';

function assistant(blocks: MessageBlock[], content = ''): Message {
    return {
        id: 'm1',
        role: 'assistant',
        content,
        codeBlocks: [],
        blocks,
        timestamp: '2026-01-01T10:00:00.000Z',
    };
}

suite('renderMessageBlocks — collapsed chips', () => {
    test('renders prose as Markdown, not as a chip', () => {
        const html = renderMessageBlocks([{ kind: 'text', text: '**bold** text' }]);
        assert.ok(html.includes('<strong>bold</strong>'));
        assert.ok(!html.includes('<details'));
    });

    test('thinking renders as a closed details element with duration + title', () => {
        const html = renderMessageBlocks([{
            kind: 'thinking',
            text: 'I should read loader.ts first.',
            title: 'Reviewed loader.ts functions',
            durationMs: 22046,
        }]);

        assert.ok(html.includes('<details class="cw-block-chip cw-block-chip-thinking">'));
        assert.ok(!/<details[^>]*\sopen/.test(html), 'chip must be collapsed by default');
        assert.ok(html.includes('Thought for 22s'), html);
        assert.ok(html.includes('Reviewed loader.ts functions'));
        assert.ok(html.includes('I should read loader.ts first.'));
    });

    test('reasoning text stays out of Message.content but is in the chip body', () => {
        const msg = assistant([{ kind: 'thinking', text: 'private reasoning' }], '');
        const html = renderMessage(msg, 1, 1, [{ msg, origIdx: 1 }], 'Copilot', undefined, 'R1');

        assert.strictEqual(msg.content, '');
        assert.ok(html.includes('private reasoning'));
        // data-raw (copy-as-reference) must carry the reasoning for empty-prose turns
        assert.ok(html.includes('data-raw="[Thinking]'), html.slice(0, 400));
    });

    test('tool chips show label, tool id, arguments and result', () => {
        const html = renderMessageBlocks([{
            kind: 'tool',
            toolId: 'run_in_terminal',
            label: 'Ran npm test',
            status: 'ok',
            input: '{\n  "command": "npm test"\n}',
            result: 'ok 42 tests',
        }]);

        assert.ok(html.includes('cw-block-chip cw-block-chip-tool'));
        assert.ok(html.includes('Ran npm test'));
        assert.ok(html.includes('run_in_terminal'));
        assert.ok(html.includes('&quot;command&quot;: &quot;npm test&quot;'));
        assert.ok(html.includes('ok 42 tests'));
    });

    test('failed tool calls are flagged', () => {
        const html = renderMessageBlocks([{
            kind: 'tool',
            toolId: 'run_in_terminal',
            label: 'Ran build',
            status: 'error',
            error: 'exit code 1',
        }]);
        assert.ok(html.includes('cw-block-chip-error'));
        assert.ok(html.includes('exit code 1'));
    });

    test('notice chips expose the failure variant', () => {
        const html = renderMessageBlocks([{
            kind: 'notice',
            variant: 'error',
            title: 'Request failed (failed)',
            text: 'Timed out reading request body.',
        }]);
        assert.ok(html.includes('cw-block-chip-notice'));
        assert.ok(html.includes('cw-block-chip-error'));
        assert.ok(html.includes('Timed out reading request body.'));
    });

    test('consecutive text blocks form a single Markdown run', () => {
        const html = renderMessageBlocks([
            { kind: 'text', text: '```ts' },
            { kind: 'text', text: 'const a = 1;' },
            { kind: 'text', text: '```' },
        ]);
        assert.strictEqual((html.match(/<pre/g) ?? []).length, 1, html);
    });

    test('a chip-only turn still renders a message body', () => {
        const msg = assistant([{ kind: 'notice', variant: 'limit', title: 'Agent stopped', text: 'limit reached' }]);
        const html = renderMessage(msg, 1, 1, [{ msg, origIdx: 1 }], 'Copilot', undefined, 'R1');
        assert.ok(html.includes('message-body'));
        assert.ok(html.includes('limit reached'));
    });
});

suite('humanizeToolLabel', () => {
    test('turns markdown file links into bare names', () => {
        assert.strictEqual(
            humanizeToolLabel('Created [](file:///c%3A/src/app/container.ts)'),
            'Created container.ts'
        );
    });

    test('keeps labels without links unchanged', () => {
        assert.strictEqual(humanizeToolLabel('Starting: Create domain layer files (4/6)'), 'Starting: Create domain layer files (4/6)');
    });

suite('isVisibleMessage — one rule for first render and re-render', () => {
    test('a chip-only assistant turn is visible (prose absent)', () => {
        assert.strictEqual(isVisibleMessage({ content: '', blocks: [{ kind: 'thinking', text: 'plan' }] }), true);
    });

    test('a turn with neither prose nor chips is not visible', () => {
        assert.strictEqual(isVisibleMessage({ content: '   ' }), false);
    });

    test('removed turns stay hidden even with chips', () => {
        assert.strictEqual(
            isVisibleMessage({ content: '', removed: true, blocks: [{ kind: 'thinking', text: 'plan' }] }),
            false
        );
    });

    test('skipped-line placeholders are visible', () => {
        assert.strictEqual(isVisibleMessage({ content: '', skipped: true }), true);
    });
});

suite('countTruncatedBlocks — header metadata', () => {
    const truncatedTool: MessageBlock = {
        kind: 'tool', toolId: 'run_in_terminal', label: 'Ran npm test', truncated: true,
    };
    const plainTool: MessageBlock = { kind: 'tool', toolId: 'read_file', label: 'Read a.ts' };

    test('counts blocks whose payload was capped', () => {
        assert.strictEqual(countTruncatedBlocks([{ blocks: [truncatedTool, plainTool] }]), 1);
    });

    test('is zero for sessions without truncation', () => {
        assert.strictEqual(countTruncatedBlocks([{ blocks: [plainTool] }, {}]), 0);
    });
});

});
