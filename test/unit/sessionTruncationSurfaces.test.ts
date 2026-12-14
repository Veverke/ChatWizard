/**
 * test/unit/sessionTruncationSurfaces.test.ts
 *
 * A capped chat (`Session.truncated`) must not look like a complete one — and
 * must not look like a *damaged* one either.
 *
 * This is the surface half of the fix: the parser records the cap on the
 * session, and everything the user looks at has to reflect it. The regression
 * this guards is the original complaint — the truncation existed only as a
 * `[warn]` line in the output channel, so nothing in the Sessions view said the
 * chat was incomplete.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';
import {
    PARSE_WARNING_SESSION_SCHEME,
    SessionParseWarningDecorationProvider,
    SessionTreeItem,
    SessionTreeProvider,
    TRUNCATED_SESSION_SCHEME,
} from '../../src/views/sessionTreeProvider';
import { SessionIndex, toSummary } from '../../src/index/sessionIndex';
import type { Session, SessionSummary, SessionTruncation } from '../../src/types/index';

const TRUNCATION: SessionTruncation = { limit: 'bytes', kept: 50 * 1024 * 1024, totalBytes: 173_510_741 };

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id: 's1',
        title: 'Troubleshoot failed deployment validation',
        source: 'copilot',
        workspaceId: 'copilot-agent',
        workspacePath: 'c:\\src\\devops',
        filePath: 'c:\\Users\\me\\.copilot\\session-state\\s1\\events.jsonl',
        messageCount: 40,
        userMessageCount: 20,
        assistantMessageCount: 20,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-05-16T14:32:00.000Z',
        ...overrides,
    };
}

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 's1',
        title: 'Troubleshoot failed deployment validation',
        source: 'copilot',
        workspaceId: 'copilot-agent',
        filePath: 'c:\\Users\\me\\.copilot\\session-state\\s1\\events.jsonl',
        messages: [
            { id: 's1-0', role: 'user', content: 'why did it fail?', codeBlocks: [] },
            { id: 's1-1', role: 'assistant', content: 'because of X', codeBlocks: [] },
        ],
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-05-16T14:32:00.000Z',
        ...overrides,
    };
}

function tooltipText(item: SessionTreeItem): string {
    if (item.tooltip instanceof vscode.MarkdownString) { return item.tooltip.value; }
    return typeof item.tooltip === 'string' ? item.tooltip : '';
}

function iconId(item: SessionTreeItem): string | undefined {
    const icon = item.iconPath;
    return icon instanceof vscode.ThemeIcon ? icon.id : undefined;
}

suite('Capped transcript — user-facing surfaces', () => {
    suite('summary', () => {
        test('truncation reaches the summary the tree renders', () => {
            const summary = toSummary(makeSession({ truncated: TRUNCATION }));
            assert.strictEqual(summary.isTruncated, true);
        });

        test('a complete chat claims nothing', () => {
            const summary = toSummary(makeSession());
            assert.strictEqual(summary.isTruncated, undefined);
        });

        test('a capped chat can be capped *and* carry parse errors', () => {
            const summary = toSummary(makeSession({
                truncated: TRUNCATION,
                parseErrors: ['Line 12: invalid JSON'],
            }));
            assert.strictEqual(summary.isTruncated, true);
            assert.strictEqual(summary.hasParseErrors, true);
        });
    });

    suite('tree row', () => {
        test('a capped chat keeps its source icon — ✂ is a badge, not the icon', () => {
            const item = new SessionTreeItem(makeSummary({ isTruncated: true }));
            // Source identity comes first: a `cut` codicon *replaced* the
            // github/plug/hubot codicon, so a capped chat stopped saying which
            // tool it came from (the reported regression).
            assert.strictEqual(iconId(item), 'github', 'the row still says GitHub Copilot');
            const icon = item.iconPath as vscode.ThemeIcon;
            assert.strictEqual((icon.color as vscode.ThemeColor).id, 'list.warningForeground');
        });

        test('a capped chat keeps a bundled brand icon too', () => {
            const item = new SessionTreeItem(
                makeSummary({ source: 'cline', isTruncated: true }), false, vscode.Uri.file('c:\\ext'),
            );
            const icon = item.iconPath as { light: vscode.Uri; dark: vscode.Uri };
            assert.ok(icon.dark, 'the brand SVG pair is used, not a codicon');
            assert.ok(/cline_dark\.svg$/.test(icon.dark.fsPath.replace(/\\/g, '/')),
                `unexpected brand icon: ${icon.dark.fsPath}`);
            assert.strictEqual(item.resourceUri?.scheme, TRUNCATED_SESSION_SCHEME);
        });

        test('a parse-error chat keeps the ⚠ badge it had', () => {
            const item = new SessionTreeItem(makeSummary({ hasParseErrors: true }));
            assert.strictEqual(iconId(item), 'github', 'a warning tints the source icon, it does not replace it');
            assert.strictEqual(item.resourceUri?.scheme, PARSE_WARNING_SESSION_SCHEME);
        });

        test('the badge travels on a dedicated scheme so a brand icon cannot hide it', () => {
            const item = new SessionTreeItem(makeSummary({ isTruncated: true }));
            assert.strictEqual(item.resourceUri?.scheme, TRUNCATED_SESSION_SCHEME);
        });

        test('a capped chat that also has parse errors shows the cap (the bigger caveat)', () => {
            const item = new SessionTreeItem(makeSummary({ isTruncated: true, hasParseErrors: true }));
            assert.strictEqual(item.resourceUri?.scheme, TRUNCATED_SESSION_SCHEME);
            assert.strictEqual(iconId(item), 'github', 'the source icon survives, the ✂ badge wins');
        });

        test('the tooltip says the transcript is partial and how to load the rest', () => {
            const text = tooltipText(new SessionTreeItem(makeSummary({ isTruncated: true })));
            assert.match(text, /Partial transcript/);
            assert.match(text, /later turns are missing/);
            assert.match(text, /Load all messages/);
        });

        test('a complete chat says nothing about partial transcripts', () => {
            const text = tooltipText(new SessionTreeItem(makeSummary()));
            assert.ok(!/Partial transcript/.test(text), text);
        });
    });

    suite('decoration provider', () => {
        const provider = new SessionParseWarningDecorationProvider();

        test('✂ for a capped chat', () => {
            const decoration = provider.provideFileDecoration(
                vscode.Uri.from({ scheme: TRUNCATED_SESSION_SCHEME, path: '/s1' })
            );
            assert.strictEqual(decoration?.badge, '✂');
            assert.match(String(decoration?.tooltip), /Partial transcript/);
        });

        test('⚠ for a damaged chat', () => {
            const decoration = provider.provideFileDecoration(
                vscode.Uri.from({ scheme: PARSE_WARNING_SESSION_SCHEME, path: '/s1' })
            );
            assert.strictEqual(decoration?.badge, '⚠');
        });

        test('nothing for any other uri', () => {
            assert.strictEqual(
                provider.provideFileDecoration(vscode.Uri.file('c:\\src\\app.ts')),
                undefined
            );
        });
    });

    suite('"only with warnings" filter', () => {
        let index: SessionIndex;

        setup(() => {
            index = new SessionIndex();
            index.upsert(makeSession({ id: 'capped', truncated: TRUNCATION }));
            index.upsert(makeSession({ id: 'damaged', parseErrors: ['Line 2: invalid JSON'] }));
            index.upsert(makeSession({ id: 'clean' }));
        });

        teardown(() => { index.clear(); });

        test('a capped chat is included — the cap is a warning the user asked for', () => {
            const provider = new SessionTreeProvider(index);
            provider.setFilter({ onlyWithWarnings: true });
            const ids = provider.getVisibleSummaries().map(s => s.id).sort();
            assert.deepStrictEqual(ids, ['capped', 'damaged']);
        });
    });
});
