// test/suite/markdownSerializer.test.ts

import * as assert from 'assert';
import {
    serializeSession,
    serializeSessions,
    serializeFolderExport,
    FOLDER_EXPORT_SEPARATOR,
} from '../../src/export/markdownSerializer';
import { Session, Message } from '../../src/types/index';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let _id = 0;
function msg(role: 'user' | 'assistant', content: string): Message {
    return { id: `m${++_id}`, role, content, codeBlocks: [], timestamp: undefined };
}

function makeSession(overrides: Partial<Session> & { id: string }): Session {
    return {
        title: 'Test Session',
        source: 'claude',
        workspaceId: 'ws1',
        workspacePath: '/home/user/project',
        messages: [],
        filePath: `/tmp/${overrides.id}.jsonl`,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-15T10:30:00.000Z',
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

suite('markdownSerializer', () => {

    test('empty session produces metadata header with no message sections', () => {
        const s = makeSession({ id: 'empty', messages: [] });
        const md = serializeSession(s);
        assert.ok(md.startsWith('# Test Session'), 'should start with H1 title');
        assert.ok(md.includes('**Source:** Claude Code'), 'should include source');
        assert.ok(md.includes('**Updated:** 2026-01-15 10:30'), 'should include date');
        assert.ok(!md.includes('## '), 'should have no H2 headings for empty session');
        assert.ok(!md.includes('### Response'), 'should have no H3 headings for empty session');
    });

    test('single user message produces H2 heading and content', () => {
        const s = makeSession({ id: 's1', messages: [msg('user', 'How do I sort an array?')] });
        const md = serializeSession(s);
        assert.ok(md.includes('## How do I sort an array?'), 'should have H2 with user content');
        assert.ok(md.includes('How do I sort an array?'), 'full content should appear');
    });

    test('single assistant message produces H3 Response heading and content', () => {
        const s = makeSession({ id: 's2', messages: [msg('assistant', 'Use Array.sort().')] });
        const md = serializeSession(s);
        assert.ok(md.includes('### Response'), 'should have H3 Response heading');
        assert.ok(md.includes('Use Array.sort().'), 'assistant content should appear');
    });

    test('user + assistant pair: H2 before user, H3 before assistant, with --- separator', () => {
        const s = makeSession({
            id: 's3',
            messages: [
                msg('user', 'Explain closures'),
                msg('assistant', 'A closure captures variables from outer scope.'),
            ],
        });
        const md = serializeSession(s);
        const h2Pos = md.indexOf('## Explain closures');
        const h3Pos = md.indexOf('### Response');
        const sepPos = md.indexOf('---');
        assert.ok(h2Pos > -1, 'H2 should exist');
        assert.ok(h3Pos > h2Pos, 'H3 should come after H2');
        assert.ok(sepPos > -1, '--- separator should exist');
        assert.ok(sepPos < h2Pos, '--- should precede H2');
    });

    test('fenced code block in message content appears verbatim', () => {
        const content = 'Here is the code:\n\n```typescript\nconst x = 1;\n```\n\nDone.';
        const s = makeSession({ id: 's4', messages: [msg('assistant', content)] });
        const md = serializeSession(s);
        assert.ok(md.includes('```typescript\nconst x = 1;\n```'), 'code fence should be preserved verbatim');
    });

    test('long first line in user message is truncated to 120 chars with ellipsis', () => {
        const longLine = 'A'.repeat(130);
        const s = makeSession({ id: 's5', messages: [msg('user', longLine)] });
        const md = serializeSession(s);
        const heading = `## ${'A'.repeat(120)}…`;
        assert.ok(md.includes(heading), 'heading should be truncated at 120 chars with ellipsis');
    });

    test('empty content messages are skipped', () => {
        const s = makeSession({
            id: 's6',
            messages: [
                msg('user', '   '),          // whitespace-only — skip
                msg('assistant', 'Hello'),
            ],
        });
        const md = serializeSession(s);
        assert.ok(!md.split('\n').some(l => l.startsWith('## ')), 'empty user message should not produce H2');
        assert.ok(md.includes('### Response'), 'non-empty assistant message should appear');
    });

    test('model line is included when session.model is set', () => {
        const s = makeSession({ id: 's7', model: 'claude-sonnet-4-6', messages: [] });
        const md = serializeSession(s);
        assert.ok(md.includes('**Model:** claude-sonnet-4-6'), 'model should appear in metadata');
    });

    test('model line is absent when session.model is undefined', () => {
        const s = makeSession({ id: 's8', model: undefined, messages: [] });
        const md = serializeSession(s);
        assert.ok(!md.includes('**Model:**'), 'model line should be absent when undefined');
    });

    test('serializeSessions combined mode includes TOC and all session titles', () => {
        const s1 = makeSession({ id: 'c1', title: 'Session Alpha', messages: [] });
        const s2 = makeSession({ id: 'c2', title: 'Session Beta', messages: [] });
        const md = serializeSessions([s1, s2], 'combined');
        assert.ok(md.includes('# Chat Wizard Export'), 'should include top-level heading');
        assert.ok(md.includes('Session Alpha'), 'should contain first session title');
        assert.ok(md.includes('Session Beta'), 'should contain second session title');
        // Both session H1s should appear
        assert.ok(md.includes('# Session Alpha'), 'session 1 H1 should appear');
        assert.ok(md.includes('# Session Beta'), 'session 2 H1 should appear');
    });
});

// ---------------------------------------------------------------------------
// Folder export — every chat of a folder in one document
// ---------------------------------------------------------------------------

suite('markdownSerializer — folder export', () => {

    test('the separator is the long rule line, longer than a session turn rule', () => {
        assert.strictEqual(FOLDER_EXPORT_SEPARATOR, '---------------------------------------');
        assert.ok(FOLDER_EXPORT_SEPARATOR.length > 3);
    });

    test('the header names the folder and counts the chats', () => {
        const s1 = makeSession({ id: 'f1', title: 'First chat', messages: [] });
        const s2 = makeSession({ id: 'f2', title: 'Second chat', messages: [] });
        const md = serializeFolderExport([s1, s2], 'Git/Branching');
        assert.ok(md.includes('# 📁 Git/Branching'), 'the folder becomes the document title');
        assert.ok(md.includes('- **Chats:** 2'), 'the chat count is reported');
        assert.ok(md.includes('- **Folder:** Git/Branching'), 'the folder path is reported');
        assert.ok(md.startsWith('<!-- Chat Wizard export'), 'the SEC-9 preamble is kept');
    });

    test('every chat heading appears, separated by exactly one rule line between them', () => {
        const s1 = makeSession({ id: 'g1', title: 'Alpha chat', messages: [] });
        const s2 = makeSession({ id: 'g2', title: 'Beta chat', messages: [] });
        const s3 = makeSession({ id: 'g3', title: 'Gamma chat', messages: [] });
        const md = serializeFolderExport([s1, s2, s3], 'Docs');

        const alpha = md.indexOf('# Alpha chat');
        const beta = md.indexOf('# Beta chat');
        const gamma = md.indexOf('# Gamma chat');
        assert.ok(alpha > -1 && beta > alpha && gamma > beta, 'chats keep their order and their H1s');

        const separators = md.split(FOLDER_EXPORT_SEPARATOR).length - 1;
        // One between Alpha/Beta, one between Beta/Gamma, plus the trailing one.
        assert.strictEqual(separators, 3, `expected 3 separators, found ${separators}`);
        assert.ok(md.indexOf(FOLDER_EXPORT_SEPARATOR) < beta, 'a separator precedes the second chat');
    });

    test('a chat with turns keeps its own --- rule inside its section', () => {
        const s1 = makeSession({ id: 'h1', title: 'With turns', messages: [msg('user', 'Question?')] });
        const s2 = makeSession({ id: 'h2', title: 'Empty chat', messages: [] });
        const md = serializeFolderExport([s1, s2], 'Mixed');
        const section = md.slice(md.indexOf('# With turns'), md.indexOf(FOLDER_EXPORT_SEPARATOR, md.indexOf('# With turns')));
        assert.ok(section.includes('## Question?'), 'the turn heading is inside the chat section');
        assert.ok(section.includes('\n---\n'), 'the per-turn rule is untouched');
    });

    test('unsafe links are stripped unless sanitize is off', () => {
        const s = makeSession({
            id: 'i1',
            title: 'Links',
            messages: [msg('assistant', 'Click [me](javascript:alert(1)) or [docs](https://example.com).')],
        });
        const safe = serializeFolderExport([s], 'Links');
        assert.ok(!safe.includes('javascript:'), 'javascript: URLs must be stripped');
        assert.ok(safe.includes('https://example.com'), 'https URLs survive');

        const raw = serializeFolderExport([s], 'Links', false);
        assert.ok(raw.includes('javascript:alert(1)'), 'sanitize=false keeps the raw text');
    });

    test('an empty list still produces a valid, self-describing document', () => {
        const md = serializeFolderExport([], 'Empty Folder');
        assert.ok(md.includes('- **Chats:** 0'));
        assert.ok(md.includes('# 📁 Empty Folder'));
    });
});

