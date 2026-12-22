/**
 * test/unit/copilotAgentSessions.test.ts
 *
 * GitHub Copilot agent-host sessions (VS Code 1.146+ / Copilot Chat 1.0+):
 *   <COPILOT_HOME || ~/.copilot>/session-state/<id>/{events.jsonl,workspace.yaml}
 *
 * Covers discovery, the workspace.yaml parser, and the transcript parser.
 * Everything runs against temp directories so real user data is never touched.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTempDir } from '../helpers/fsCleanup';
import {
    discoverCopilotAgentSessionsAsync,
    getCopilotAgentHome,
    getCopilotAgentSessionStateRoot,
} from '../../src/readers/copilotWorkspace';
import {
    parseCopilotAgentSession,
    parseCopilotAgentWorkspaceYaml,
    stripCopilotAgentPreamble,
    readCopilotAgentWorkspaceMeta,
    copilotAgentTitleFromMeta,
    extractCopilotAgentReasoning,
    COPILOT_AGENT_MAX_EVENTS,
    COPILOT_AGENT_MAX_FILE_BYTES,
} from '../../src/parsers/copilotAgent';
import { projectSessionToEvents } from '../../src/logs/projectSessionToEvents';
import type { SessionTruncation } from '../../src/types/index';

const SESSION_ID = 'eafa37da-58b9-401e-94c0-15fdd56a42d1';

/**
 * A user turn written **after** the 50 MB the parser is willing to read, so a
 * capped parse cannot see it and a full read must.
 */
const LATE_TURN = 'a question asked long after the transcript outgrew the budget';

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-copilot-agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

const WORKSPACE_YAML = [
    `id: ${SESSION_ID}`,
    'cwd: C:\\Repos\\Mine\\ChatWizard',
    'git_root: C:\\Repos\\Mine\\ChatWizard',
    'repository: Veverke/ChatWizard',
    'host_type: github',
    'branch: v1.7-fixes',
    'client_name: vscode-agent-host',
    'name: testing - today is  nov 13rd',
    'user_named: false',
    'created_at: 2026-11-12T23:23:17.872Z',
    'updated_at: 2026-11-12T23:23:47.027Z',
    '',
].join('\n');

const EVENTS = [
    {
        type: 'session.start',
        data: {
            sessionId: SESSION_ID,
            selectedModel: 'gpt-6-luna',
            context: { cwd: 'C:\\Repos\\Mine\\ChatWizard', branch: 'v1.7-fixes' },
        },
        id: 'ev-1',
        timestamp: '2026-11-12T23:23:18.820Z',
    },
    {
        type: 'user.message',
        data: {
            content: 'testing - today is  nov 13rd',
            transformedContent: '<current_datetime>2026-11-13T01:23:49.066+02:00</current_datetime>\n\ntesting - today is  nov 13rd',
        },
        id: 'ev-2',
        timestamp: '2026-11-12T23:23:49.070Z',
    },
    {
        type: 'assistant.message',
        data: {
            content: '',
            toolRequests: [{ toolCallId: 'call-1', name: 'view', arguments: { path: 'src/extension.ts' } }],
        },
        id: 'ev-3',
        timestamp: '2026-11-12T23:23:50.000Z',
    },
    {
        type: 'assistant.message',
        data: { content: 'Here you go:\n\n```ts\nconst x = 1;\n```' },
        id: 'ev-4',
        timestamp: '2026-11-12T23:23:55.000Z',
    },
    {
        type: 'tool.execution_complete',
        data: { toolCallId: 'call-1' },
        id: 'ev-5',
        timestamp: '2026-11-12T23:23:56.000Z',
    },
];

/**
 * Creates `<root>/<id>/{events.jsonl,workspace.yaml}`.
 * Pass `null` as `workspaceYaml` to omit `workspace.yaml` entirely — an
 * explicit `undefined` would fall back to the default template.
 */
function writeSession(
    root: string,
    id: string,
    events: unknown[] | string,
    workspaceYaml: string | null = WORKSPACE_YAML
): string {
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    const body = typeof events === 'string'
        ? events
        : events.map(e => JSON.stringify(e)).join('\n') + '\n';
    fs.writeFileSync(path.join(dir, 'events.jsonl'), body, 'utf8');
    if (workspaceYaml !== null) {
        fs.writeFileSync(path.join(dir, 'workspace.yaml'), workspaceYaml, 'utf8');
    }
    return dir;
}

/**
 * Writes a session whose `events.jsonl` is just over the 50 MB parse budget:
 * the normal transcript, ~1 MB filler events the parser ignores, then a late
 * user turn the cap hides.
 *
 * Filler events cost parse time but no memory (no matching tool call), which is
 * what every real agent transcript looks like — an agent session logs a tool
 * event per call.
 */
function writeOversizedTranscript(root: string): string {
    const dir = path.join(root, SESSION_ID);
    fs.mkdirSync(dir, { recursive: true });
    const eventsFile = path.join(dir, 'events.jsonl');
    const fd = fs.openSync(eventsFile, 'w');
    try {
        fs.writeSync(fd, EVENTS.map(e => JSON.stringify(e)).join('\n') + '\n');
        const filler = JSON.stringify({
            type: 'tool.execution_complete',
            data: { toolCallId: 'filler', result: { content: 'x'.repeat(1024 * 1024) } },
            timestamp: '2026-11-12T23:24:00.000Z',
        }) + '\n';
        const chunk = Buffer.from(filler, 'utf8');
        let written = 0;
        while (written <= 50 * 1024 * 1024) {
            fs.writeSync(fd, chunk);
            written += chunk.length;
        }
        // Past the budget — only a `fullRead` parse can reach this turn.
        fs.writeSync(fd, JSON.stringify({
            type: 'user.message',
            data: { content: LATE_TURN },
            timestamp: '2026-11-12T23:30:00.000Z',
        }) + '\n');
    } finally {
        fs.closeSync(fd);
    }
    return dir;
}

suite('Copilot agent-host — paths', () => {
    test('getCopilotAgentHome honours COPILOT_HOME and defaults to ~/.copilot', () => {
        const original = process.env['COPILOT_HOME'];
        try {
            process.env['COPILOT_HOME'] = path.join('C:', 'copilot-home');
            assert.strictEqual(getCopilotAgentHome(), path.join('C:', 'copilot-home'));
            assert.strictEqual(
                getCopilotAgentSessionStateRoot(),
                path.join('C:', 'copilot-home', 'session-state')
            );

            delete process.env['COPILOT_HOME'];
            assert.strictEqual(getCopilotAgentHome(), path.join(os.homedir(), '.copilot'));
            assert.strictEqual(
                getCopilotAgentSessionStateRoot(),
                path.join(os.homedir(), '.copilot', 'session-state')
            );
        } finally {
            if (original === undefined) { delete process.env['COPILOT_HOME']; }
            else { process.env['COPILOT_HOME'] = original; }
        }
    });
});

suite('Copilot agent-host — discoverCopilotAgentSessionsAsync', () => {
    let root: string;

    setup(() => { root = tmpDir(); });
    teardown(() => { removeTempDir(root); });

    test('returns an empty list when the session-state root is missing', async () => {
        assert.deepStrictEqual(await discoverCopilotAgentSessionsAsync(path.join(root, 'nope')), []);
    });

    test('finds session dirs with a non-empty events.jsonl and skips everything else', async () => {
        writeSession(root, SESSION_ID, EVENTS);
        // Hidden helper directory (`.session-operation-locks` etc.) — skipped.
        fs.mkdirSync(path.join(root, '.session-operation-locks'), { recursive: true });
        // Directory without a transcript — skipped.
        fs.mkdirSync(path.join(root, 'no-transcript'), { recursive: true });
        // Empty transcript (0 bytes) — skipped.
        writeSession(root, 'empty-transcript', '');
        // Stray file — skipped.
        fs.writeFileSync(path.join(root, 'stray.json'), '{}', 'utf8');

        const sessions = await discoverCopilotAgentSessionsAsync(root);

        assert.deepStrictEqual(sessions.map(s => s.sessionId), [SESSION_ID]);
        assert.strictEqual(sessions[0].sessionDir, path.join(root, SESSION_ID));
        assert.strictEqual(sessions[0].eventsFile, path.join(root, SESSION_ID, 'events.jsonl'));
        assert.strictEqual(sessions[0].workspaceFile, path.join(root, SESSION_ID, 'workspace.yaml'));
    });
});

suite('Copilot agent-host — workspace.yaml + preamble helpers', () => {
    test('parseCopilotAgentWorkspaceYaml reads flat scalars and strips quotes', () => {
        const parsed = parseCopilotAgentWorkspaceYaml(
            [
                '# comment',
                `id: ${SESSION_ID}`,
                'cwd: C:\\Repos\\Mine\\ChatWizard',
                'name: "quoted title"',
                "branch: 'v1.7-fixes'",
                'empty:',
                'summary_count: 0',
            ].join('\n')
        );

        assert.strictEqual(parsed['id'], SESSION_ID);
        assert.strictEqual(parsed['cwd'], 'C:\\Repos\\Mine\\ChatWizard');
        assert.strictEqual(parsed['name'], 'quoted title');
        assert.strictEqual(parsed['branch'], 'v1.7-fixes');
        assert.strictEqual(parsed['empty'], '');
        assert.strictEqual(parsed['summary_count'], '0');
    });

    test('reads |- block scalars (auto-titled / child-chat names)', () => {
        const parsed = parseCopilotAgentWorkspaceYaml(
            [
                `id: ${SESSION_ID}`,
                'name: |-',
                '  Investigate the root cause of a recurring BDD failure.',
                '',
                '  ## The error',
                '  System.Net.Http.HttpRequestException',
                'user_named: false',
                'summary_count: 1',
                '',
            ].join('\n')
        );

        assert.strictEqual(
            parsed['name'],
            'Investigate the root cause of a recurring BDD failure.\n\n## The error\nSystem.Net.Http.HttpRequestException'
        );
        // Lines after the block must still parse as sibling keys.
        assert.strictEqual(parsed['user_named'], 'false');
        assert.strictEqual(parsed['summary_count'], '1');
    });

    test('folds > block scalars and keeps nested indentation in | scalars', () => {
        const folded = parseCopilotAgentWorkspaceYaml(
            ['name: >-', '  fix the', '  failing BDD', 'cwd: C:\\repo'].join('\n')
        );
        assert.strictEqual(folded['name'], 'fix the failing BDD');
        assert.strictEqual(folded['cwd'], 'C:\\repo');

        const literal = parseCopilotAgentWorkspaceYaml(
            ['name: |', '  first', '    indented deeper', '  last', 'user_named: false'].join('\n')
        );
        assert.strictEqual(literal['name'], 'first\n  indented deeper\nlast\n');
        assert.strictEqual(literal['user_named'], 'false');
    });

    test('an empty block scalar is an empty value, not the header marker', () => {
        const parsed = parseCopilotAgentWorkspaceYaml(['name: |-', 'user_named: false'].join('\n'));

        assert.strictEqual(parsed['name'], '');
        assert.strictEqual(parsed['user_named'], 'false');
    });

    test('unescapes double-quoted scalars (\\r\\n, \\\\ and \\")', () => {
        const parsed = parseCopilotAgentWorkspaceYaml(
            ['name: "line one\\r\\nline two\\\\tail \\"quoted\\""', "branch: 'it''s'"].join('\n')
        );

        assert.strictEqual(parsed['name'], 'line one\r\nline two\\tail "quoted"');
        assert.strictEqual(parsed['branch'], "it's");
    });

    test('stripCopilotAgentPreamble removes the injected <current_datetime> block', () => {
        assert.strictEqual(
            stripCopilotAgentPreamble('<current_datetime>2026-11-13T01:23:49.066+02:00</current_datetime>\n\nhello'),
            'hello'
        );
        assert.strictEqual(stripCopilotAgentPreamble('plain text'), 'plain text');
    });
});


/**
 * The reasoning an agent-host transcript logs, plus the turn timing that dates
 * it — measured on a real chat: `assistant.turn_start` at `49.612`, the message
 * that carries the reasoning at `53.865` (4 253 ms, against the usage record's
 * 4 056 ms `timeToFirstTokenMs`).
 */
const REASONING_TEXT = "I'm treating this as a diagram request, so I'll load the ChatWizard tools first.";

const EVENTS_WITH_REASONING = [
    {
        type: 'user.message',
        data: { content: 'draw the NCR deployment topology' },
        id: 'r1',
        timestamp: '2026-11-12T23:23:49.070Z',
    },
    {
        type: 'assistant.turn_start',
        data: { turnId: '0', interactionId: 'i1' },
        id: 'r2',
        timestamp: '2026-11-12T23:23:49.612Z',
    },
    {
        type: 'assistant.message',
        data: {
            content: 'Reading the retail-architecture docs.',
            reasoningText: REASONING_TEXT,
            reasoningBlocks: {
                provider: 'anthropic-messages',
                blocks: [{ type: 'thinking', thinking: REASONING_TEXT, signature: 'CAQS2gYKEAgUGAI4AUIIdGhpbmtpbmc' }],
            },
            reasoningOpaque: 'CAQS2gYKEAgUGAI4AUIIdGhpbmtpbmc',
            toolRequests: [{ toolCallId: 'rc1', name: 'view', arguments: { path: 'docs/README.md' } }],
        },
        id: 'r3',
        timestamp: '2026-11-12T23:23:53.865Z',
    },
];

suite('Copilot agent-host — parseCopilotAgentSession', () => {
    let root: string;

    setup(() => { root = tmpDir(); });
    teardown(() => { removeTempDir(root); });

    test('maps workspace.yaml + events.jsonl into a Session', () => {
        const dir = writeSession(root, SESSION_ID, EVENTS);

        const { session, errors } = parseCopilotAgentSession(dir);

        assert.deepStrictEqual(errors, []);
        assert.strictEqual(session.id, SESSION_ID);
        assert.strictEqual(session.source, 'copilot');
        assert.strictEqual(session.title, 'testing - today is  nov 13rd');
        assert.strictEqual(session.workspacePath, 'C:\\Repos\\Mine\\ChatWizard');
        assert.strictEqual(session.model, 'gpt-6-luna');
        assert.strictEqual(session.createdAt, '2026-11-12T23:23:17.872Z');
        // Last ACTIVITY, not the metadata rewrite: `workspace.yaml` says
        // 23:23:47 (issue #112 — Copilot stops refreshing that file while the
        // chat goes on), while the transcript's last event is 23:23:56.
        assert.strictEqual(session.updatedAt, '2026-11-12T23:23:56.000Z');
        assert.strictEqual(session.filePath, path.join(dir, 'events.jsonl'));
        assert.ok((session.fileSizeBytes ?? 0) > 0);
    });
    // ── Last activity (issue #112) ───────────────────────────────────────────
    //
    // Copilot stops rewriting `workspace.yaml` long before a session ends: on a
    // real index, 90 of 96 agent chats carried a metadata `updated_at` older
    // than their own last turn (one by three weeks). Taking it as authoritative
    // made a chat that was used minutes ago sort — and bucket ("Last Month") —
    // as an old one. These pin the rule: the newest known fact wins, and the
    // chat can never look older than its own creation.

    test('a stale workspace.yaml updated_at does not hide later activity', () => {
        const staleYaml = WORKSPACE_YAML.replace(
            'updated_at: 2026-11-12T23:23:47.027Z',
            'updated_at: 2026-11-01T08:00:00.000Z'
        );
        const dir = writeSession(root, SESSION_ID, EVENTS, staleYaml);

        const { session } = parseCopilotAgentSession(dir);

        assert.strictEqual(session.updatedAt, '2026-11-12T23:23:56.000Z',
            'the transcript\'s last timestamped event is the last activity');
    });

    test('a workspace.yaml rewrite newer than the transcript still wins', () => {
        const newerYaml = WORKSPACE_YAML.replace(
            'updated_at: 2026-11-12T23:23:47.027Z',
            'updated_at: 2026-11-20T09:30:00.000Z'
        );
        const dir = writeSession(root, SESSION_ID, EVENTS, newerYaml);

        const { session } = parseCopilotAgentSession(dir);

        assert.strictEqual(session.updatedAt, '2026-11-20T09:30:00.000Z',
            'a later metadata rewrite is activity too');
    });

    test('updatedAt never precedes createdAt', () => {
        const clockSkewYaml = WORKSPACE_YAML
            .replace('created_at: 2026-11-12T23:23:17.872Z', 'created_at: 2026-11-30T00:00:00.000Z')
            .replace('updated_at: 2026-11-12T23:23:47.027Z', 'updated_at: 2026-11-02T00:00:00.000Z');
        const dir = writeSession(root, SESSION_ID, EVENTS, clockSkewYaml);

        const { session } = parseCopilotAgentSession(dir);

        assert.strictEqual(session.createdAt, '2026-11-30T00:00:00.000Z');
        assert.strictEqual(session.updatedAt, '2026-11-30T00:00:00.000Z',
            'creation is the floor of activity');
    });

    test('a transcript without any timestamp falls back to the file mtime', () => {
        const untimed = [
            { type: 'session.start', data: { selectedModel: 'gpt-6-luna' }, id: 'u1' },
            { type: 'user.message', data: { content: 'no timestamps anywhere' }, id: 'u2' },
        ];
        const dir = writeSession(root, SESSION_ID, untimed, null);

        const { session } = parseCopilotAgentSession(dir);

        const mtime = fs.statSync(path.join(dir, 'events.jsonl')).mtime.toISOString();
        assert.strictEqual(session.updatedAt, mtime);
        assert.strictEqual(session.createdAt, mtime);
    });



    test('renders user/assistant turns and keeps tool-only turns as chip-only messages', () => {
        const dir = writeSession(root, SESSION_ID, EVENTS);

        const { session } = parseCopilotAgentSession(dir);

        // Phase C: the turn that only requested a tool used to be dropped; it now
        // survives as a chip-only assistant message carrying its `tool` block.
        assert.deepStrictEqual(session.messages.map(m => m.role), ['user', 'assistant', 'assistant']);
        assert.strictEqual(session.messages[0].content, 'testing - today is  nov 13rd');
        assert.strictEqual(session.messages[1].content, '', 'a tool-only turn has no prose');
        assert.strictEqual(session.messages[1].blocks?.[0]?.kind, 'tool');
        assert.ok(session.messages[2].content.startsWith('Here you go:'));
        assert.strictEqual(session.messages[2].codeBlocks.length, 1, 'fenced code blocks are extracted');
        assert.strictEqual(session.messages[2].codeBlocks[0].language, 'typescript');
        assert.strictEqual(session.messages[0].timestamp, '2026-11-12T23:23:49.070Z');
        assert.deepStrictEqual(session.messages.map(m => m.id),
            [`${SESSION_ID}-0`, `${SESSION_ID}-1`, `${SESSION_ID}-2`]);
    });

    test('the agent-host tool vocabulary reaches the Commands view (commands, file ops, diffs)', () => {
        // The tool names an agent host really writes: `powershell`, `edit`,
        // `create` and a patch-only `apply_patch` (measured on this machine:
        // 1 425 powershell / 707 edit / 178 create calls in c:\src\selling).
        // Every one of them used to land as a generic `tool` block → a
        // `toolCall` event and nothing else, so Terminal Commands and the Diff
        // Explorer read 0 for the whole workspace.
        const EVENTS_WITH_AGENT_TOOLS = [
            {
                type: 'user.message',
                data: { content: 'fix the metric docs' },
                id: 'e1',
                timestamp: '2026-11-12T23:23:49.070Z',
            },
            {
                type: 'assistant.message',
                data: {
                    content: '',
                    toolRequests: [
                        { toolCallId: 'c1', name: 'powershell', arguments: { command: 'npm test' } },
                        { toolCallId: 'c2', name: 'view', arguments: { path: 'docs/metrics.md' } },
                        { toolCallId: 'c3', name: 'create', arguments: { path: 'docs/new.md', file_text: '# Title\n\nbody' } },
                        { toolCallId: 'c4', name: 'edit', arguments: { path: 'docs/metrics.md', old_str: 'old', new_str: 'new' } },
                        {
                            toolCallId: 'c5',
                            name: 'apply_patch',
                            arguments: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch',
                        },
                    ],
                },
                id: 'e2',
                timestamp: '2026-11-12T23:23:50.000Z',
            },
            {
                type: 'tool.execution_complete',
                data: { toolCallId: 'c1', success: true, result: 'tests passed' },
                id: 'e3',
                timestamp: '2026-11-12T23:24:10.000Z',
            },
        ];
        const dir = writeSession(root, SESSION_ID, EVENTS_WITH_AGENT_TOOLS);

        const { session } = parseCopilotAgentSession(dir);

        const blocks = session.messages.find(m => m.role === 'assistant')?.blocks ?? [];
        assert.deepStrictEqual(
            blocks.map(b => b.kind),
            ['command', 'tool', 'fileEdit', 'fileEdit', 'fileEdit'],
            'a shell tool is a command, edit/create/apply_patch are file edits'
        );

        const command = blocks[0] as { commandText: string; exitCode?: number; output?: string };
        assert.strictEqual(command.commandText, 'npm test');
        assert.strictEqual(command.exitCode, 0, 'the completion record supplies the exit code');
        assert.strictEqual(command.output, 'tests passed');

        const create = blocks[2] as { operation: string; filePath: string; addedLines?: number };
        assert.strictEqual(create.operation, 'create');
        assert.strictEqual(create.filePath, 'docs/new.md');
        assert.strictEqual(create.addedLines, 3, 'the created file keeps its size');

        const edit = blocks[3] as { operation: string; filePath: string; diffText?: string };
        assert.strictEqual(edit.operation, 'patch');
        assert.ok(edit.diffText?.includes('+new'), String(edit.diffText));

        // A patch-only call names its target inside the patch, not in an argument.
        const patched = blocks[4] as { filePath: string; diffText?: string };
        assert.strictEqual(patched.filePath, 'src/a.ts', 'never grouped under "(unknown)"');
        assert.ok(patched.diffText?.startsWith('*** Begin Patch'), String(patched.diffText));

        // …and the Commands view is a projection of exactly these blocks.
        const events = projectSessionToEvents(session);
        const byType = (type: string): number => events.filter(e => e.type === type).length;
        assert.strictEqual(byType('command'), 1, 'Terminal Commands is no longer empty');
        assert.strictEqual(byType('fileOperation'), 3, 'create + edit + patch');
        assert.strictEqual(byType('diff'), 2, 'edit and patch carry a diff');
        assert.strictEqual(
            byType('toolCall'),
            2,
            'the shell command also projects its tool call, plus the plain `view` call'
        );
        assert.deepStrictEqual(
            events.filter(e => e.type === 'fileOperation').map(e => (e as { filePath: string }).filePath),
            ['docs/new.md', 'docs/metrics.md', 'src/a.ts']
        );
    });

    test('model reasoning becomes a thinking chip ahead of prose and tool calls', () => {
        // An agent chat used to be saved as its answers only: the model's own
        // reasoning — what Copilot shows under its "Thinking" chip — was dropped
        // even though `events.jsonl` logs it twice (`reasoningText` and
        // `reasoningBlocks`).
        const dir = writeSession(root, SESSION_ID, EVENTS_WITH_REASONING);

        const { session } = parseCopilotAgentSession(dir);

        const assistant = session.messages.find(m => m.role === 'assistant');
        assert.ok(assistant, 'expected an assistant turn');
        const blocks = assistant.blocks ?? [];
        assert.deepStrictEqual(
            blocks.map(b => b.kind),
            ['thinking', 'text', 'tool'],
            'reasoning leads the turn: before the prose it introduces and the tools it chose'
        );

        const thinking = blocks[0] as { text: string; startedAt?: string; durationMs?: number };
        assert.strictEqual(thinking.text, REASONING_TEXT);
        assert.strictEqual(thinking.startedAt, '2026-11-12T23:23:49.612Z', 'dated from assistant.turn_start');
        assert.strictEqual(thinking.durationMs, 4_253, 'turn start → message is the model\'s thinking span');
        assert.ok(
            !assistant.content.includes('diagram request'),
            'reasoning never leaks into the message text'
        );
        assert.strictEqual(assistant.content, 'Reading the retail-architecture docs.');
    });

    test('reasoningBlocks is the fallback when the flat reasoningText is empty', () => {
        const events = [
            {
                type: 'assistant.message',
                data: {
                    content: 'Done.',
                    reasoningText: '',
                    reasoningBlocks: {
                        provider: 'anthropic-messages',
                        blocks: [
                            { type: 'thinking', thinking: 'First I check the docs.' },
                            { type: 'redacted_thinking', data: 'opaque' },
                            { type: 'thinking', thinking: 'Then I write the diagram.' },
                        ],
                    },
                },
                id: 'f1',
                timestamp: '2026-11-12T23:23:53.865Z',
            },
        ];
        const dir = writeSession(root, SESSION_ID, events);

        const { session } = parseCopilotAgentSession(dir);

        const thinking = (session.messages[0].blocks ?? [])[0] as
            { kind: string; text: string; startedAt?: string; durationMs?: number };
        assert.strictEqual(thinking.kind, 'thinking');
        assert.strictEqual(thinking.text, 'First I check the docs.\n\nThen I write the diagram.');
        assert.strictEqual(thinking.startedAt, undefined);
        assert.strictEqual(thinking.durationMs, undefined, 'no turn start, no invented duration');
    });

    test('a reasoning-only turn (the model was interrupted) still surfaces its chip', () => {
        // The aborted-model case: no prose, no tool call, only what it had worked
        // out — which is exactly the part of a cut-off chat worth resuming from.
        const events = [
            {
                type: 'assistant.turn_start',
                data: { turnId: '0' },
                id: 'a1',
                timestamp: '2026-11-12T23:23:49.000Z',
            },
            {
                type: 'assistant.message',
                data: { content: '', reasoningText: 'I need the deployment doc before I draw anything.' },
                id: 'a2',
                timestamp: '2026-11-12T23:23:51.500Z',
            },
            { type: 'abort', data: { reason: 'user_cancelled' }, id: 'a3', timestamp: '2026-11-12T23:23:52.000Z' },
        ];
        const dir = writeSession(root, SESSION_ID, events);

        const { session } = parseCopilotAgentSession(dir);

        assert.strictEqual(session.messages.length, 1, 'the interrupted turn is kept');
        const message = session.messages[0];
        assert.strictEqual(message.role, 'assistant');
        assert.strictEqual(message.content, '', 'no prose was produced');
        assert.deepStrictEqual(
            (message.blocks ?? []).map(b => b.kind),
            ['thinking', 'notice'],
            'reasoning plus the stop breadcrumb, in that order'
        );
        const thinking = message.blocks?.[0] as { durationMs?: number };
        assert.strictEqual(thinking.durationMs, 2_500);
        assert.strictEqual((message.blocks?.[1] as { title?: string }).title, 'Stopped');
    });

    test('reasoning is not projected into the Commands view', () => {
        const dir = writeSession(root, SESSION_ID, EVENTS_WITH_REASONING);

        const { session } = parseCopilotAgentSession(dir);

        const events = projectSessionToEvents(session);
        assert.ok(events.length > 0, 'the turn still produces agent events');
        assert.strictEqual(
            events.some(e => JSON.stringify(e).includes('diagram request')),
            false,
            'reasoning is not an agent event (design D1)'
        );
    });

    test('extractCopilotAgentReasoning tolerates the shapes a transcript may carry', () => {
        assert.strictEqual(extractCopilotAgentReasoning({}), '');
        assert.strictEqual(extractCopilotAgentReasoning({ reasoningText: '   ' }), '');
        assert.strictEqual(
            extractCopilotAgentReasoning({ reasoningText: 'from the summary' }),
            'from the summary'
        );
        assert.strictEqual(
            extractCopilotAgentReasoning({
                reasoningText: 'summary wins',
                reasoningBlocks: { blocks: [{ type: 'thinking', thinking: 'block' }] },
            }),
            'summary wins'
        );
        assert.strictEqual(
            extractCopilotAgentReasoning({ reasoningBlocks: 'not-an-object' }),
            '',
            'a malformed payload yields no chip rather than a throw'
        );
        assert.strictEqual(
            extractCopilotAgentReasoning({ reasoningBlocks: { blocks: [{ type: 'tool_use' }, {}] } }),
            '',
            'non-thinking blocks are not reasoning'
        );
    });

    test("tool chips are titled with the model's own wording", () => {
        // `events.jsonl` logs `toolTitle` (the verb the UI showed while the call
        // ran) and `intentionSummary` (why the model made it) on 696 of 702 calls;
        // the parser used to keep neither, so every chip read `⚙ view`.
        const events = [
            {
                type: 'assistant.message',
                data: {
                    content: 'Listing the repos and reading the doc.',
                    toolRequests: [
                        {
                            toolCallId: 't1',
                            name: 'powershell',
                            arguments: { command: 'Get-ChildItem C:\\src\\devops' },
                            toolTitle: 'Running command',
                            intentionSummary: 'List devops repos',
                        },
                        {
                            toolCallId: 't2',
                            name: 'view',
                            arguments: { path: 'docs/README.md' },
                            toolTitle: 'Viewing file',
                            intentionSummary: 'view the file at docs/README.md.',
                        },
                        { toolCallId: 't3', name: 'grep', arguments: { query: 'x' } },
                    ],
                },
                id: 'w1',
                timestamp: '2026-11-12T23:23:50.000Z',
            },
        ];
        const dir = writeSession(root, SESSION_ID, events);

        const { session } = parseCopilotAgentSession(dir);

        const blocks = session.messages[0].blocks ?? [];
        assert.deepStrictEqual(
            blocks.map(b => b.kind),
            ['text', 'command', 'tool', 'tool'],
            'a shell call stays a command — its own text is the chip title'
        );

        const view = blocks[2] as { toolId: string; label: string; invocationLabel?: string };
        assert.strictEqual(view.label, 'view the file at docs/README.md.', 'the intention wins');
        assert.strictEqual(view.invocationLabel, 'Viewing file', 'the running label is kept too');

        const grep = blocks[3] as { label: string; invocationLabel?: string };
        assert.strictEqual(grep.label, 'grep', 'falls back to the tool id when the model logged no wording');
        assert.strictEqual(grep.invocationLabel, undefined);
    });

    test('a context compaction surfaces the summary the model wrote', () => {
        const events = [
            {
                type: 'assistant.message',
                data: { content: 'Continuing.' },
                id: 'c0',
                timestamp: '2026-11-12T23:23:50.000Z',
            },
            {
                type: 'session.compaction_start',
                data: {
                    model: 'claude-sonnet-5.5',
                    systemTokens: 11_747,
                    conversationTokens: 675_160,
                    toolDefinitionsTokens: 11_203,
                    currentTokens: 698_110,
                    tokenLimit: 872_000,
                    trigger: 'threshold',
                },
                id: 'c1',
                timestamp: '2026-11-12T23:23:51.000Z',
            },
            {
                type: 'session.compaction_complete',
                data: {
                    success: true,
                    outcome: 'applied',
                    preCompactionMessagesLength: 792,
                    messagesRemoved: 780,
                    preCompactionTokens: 703_695,
                    postCompactionTokens: 36_002,
                    tokensRemoved: 667_693,
                    summarizerProgress: { durationMs: 56_710 },
                    summaryContent: '<overview>\nThe user wants an evidence-based picture of the deployment.\n</overview>',
                },
                id: 'c2',
                timestamp: '2026-11-12T23:24:47.000Z',
            },
        ];
        const dir = writeSession(root, SESSION_ID, events);

        const { session } = parseCopilotAgentSession(dir);

        const notices = (session.messages[0].blocks ?? [])
            .filter(b => b.kind === 'notice') as Array<{ variant: string; title?: string; text: string }>;
        assert.strictEqual(notices.length, 2);
        assert.strictEqual(notices[0].variant, 'limit');
        assert.strictEqual(notices[0].title, 'Context compaction started');
        assert.ok(notices[0].text.includes('698,110 of 872,000 tokens'), notices[0].text);
        assert.ok(notices[0].text.includes('tool definitions 11,203'), notices[0].text);

        assert.strictEqual(notices[1].title, 'Context compacted');
        assert.ok(
            notices[1].text.startsWith('703,695 → 36,002 tokens (667,693 removed) · 780 of 792 messages summarized · in 57s'),
            notices[1].text
        );
        assert.ok(notices[1].text.includes('<overview>'), 'the model-written summary is the chip body');
    });

    test('a stop, a shed-image warning, a model switch and a subagent are noticed', () => {
        const events = [
            {
                type: 'assistant.message',
                data: { content: 'Working.' },
                id: 'b0',
                timestamp: '2026-11-12T23:23:50.000Z',
            },
            { type: 'abort', data: { reason: 'user_initiated' }, id: 'b1', timestamp: '2026-11-12T23:23:51.000Z' },
            {
                type: 'session.warning',
                data: {
                    warningType: 'image_limit',
                    message: 'Removed 25 images from the model request to stay within the 50-image request limit.',
                },
                id: 'b2',
                timestamp: '2026-11-12T23:23:52.000Z',
            },
            // A no-op restatement of the current model — 24 of them in the measured
            // chat — must not produce a chip.
            {
                type: 'session.model_change',
                data: {
                    previousModel: 'claude-sonnet-5.5',
                    newModel: 'claude-sonnet-5.5',
                    previousReasoningEffort: 'high',
                    reasoningEffort: 'high',
                },
                id: 'b3',
                timestamp: '2026-11-12T23:23:53.000Z',
            },
            {
                type: 'session.model_change',
                data: {
                    previousModel: 'claude-sonnet-5.5',
                    newModel: 'gpt-5.2',
                    previousReasoningEffort: 'high',
                    reasoningEffort: 'medium',
                },
                id: 'b4',
                timestamp: '2026-11-12T23:23:54.000Z',
            },
            {
                type: 'subagent.started',
                data: {
                    agentName: 'general-purpose',
                    agentDisplayName: 'cloud-repos-check',
                    agentDescription: 'Verify Selling cloud facts via gh api',
                    model: 'claude-sonnet-5.5',
                    agentType: 'general-purpose',
                    executionMode: 'background',
                },
                id: 'b5',
                timestamp: '2026-11-12T23:23:55.000Z',
            },
            {
                type: 'subagent.completed',
                data: {
                    agentDisplayName: 'cloud-repos-check',
                    totalToolCalls: 80,
                    totalTokens: 7_228_063,
                    durationMs: 1_051_574,
                },
                id: 'b6',
                timestamp: '2026-11-12T23:24:05.000Z',
            },
        ];
        const dir = writeSession(root, SESSION_ID, events);

        const { session } = parseCopilotAgentSession(dir);

        const notices = (session.messages[0].blocks ?? [])
            .filter(b => b.kind === 'notice') as Array<{ variant: string; title?: string; text: string }>;
        assert.deepStrictEqual(
            notices.map(n => n.title),
            [
                'Stopped',
                'Warning — image limit',
                'Model changed',
                'Subagent started — cloud-repos-check',
                'Subagent finished — cloud-repos-check',
            ],
            'the no-op model restatement is filtered out'
        );
        assert.strictEqual(notices[0].text, 'The run was stopped (user initiated).');
        assert.strictEqual(
            notices[2].text,
            'claude-sonnet-5.5 → gpt-5.2\nreasoning effort high → medium'
        );
        assert.strictEqual(
            notices[3].text,
            'Verify Selling cloud facts via gh api\n\nclaude-sonnet-5.5 · general-purpose · background'
        );
        assert.strictEqual(notices[4].text, '80 tool calls · 7,228,063 tokens · in 17m 32s');

        // …and none of them is an agent event: the Commands view stays a view of
        // tool calls, not of session history (design D1).
        assert.strictEqual(
            projectSessionToEvents(session).some(e => JSON.stringify(e).includes('cloud-repos-check')),
            false
        );
    });

    test('falls back to the first user turn when workspace.yaml has no name', () => {
        const yaml = `id: ${SESSION_ID}\ncwd: C:\\repo\ncreated_at: 2026-11-01T10:00:00.000Z\nupdated_at: 2026-11-01T10:05:00.000Z\n`;
        const dir = writeSession(root, SESSION_ID, EVENTS, yaml);

        const { session } = parseCopilotAgentSession(dir);
        assert.strictEqual(session.title, 'testing - today is  nov 13rd');
        assert.strictEqual(session.workspacePath, 'C:\\repo');
    });

    test('derives the title from a block-scalar name instead of the |- marker', () => {
        const yaml = [
            `id: ${SESSION_ID}`,
            'cwd: C:\\repo',
            'name: |-',
            '  Investigate the root cause of a recurring BDD failure.',
            '',
            '  ## The error',
            '  System.Net.Http.HttpRequestException',
            'created_at: 2026-11-01T10:00:00.000Z',
            'updated_at: 2026-11-01T10:05:00.000Z',
            '',
        ].join('\n');
        const dir = writeSession(root, SESSION_ID, EVENTS, yaml);

        const { session } = parseCopilotAgentSession(dir);
        assert.strictEqual(session.title, 'Investigate the root cause of a recurring BDD failure.');
        assert.strictEqual(session.workspacePath, 'C:\\repo');
    });

    test('derives the title from the first line of a quoted multi-line name', () => {
        const yaml = [
            `id: ${SESSION_ID}`,
            'cwd: C:\\repo',
            'name: "line one\\r\\nline two"',
            '',
        ].join('\n');
        const dir = writeSession(root, SESSION_ID, EVENTS, yaml);

        const { session } = parseCopilotAgentSession(dir);
        assert.strictEqual(session.title, 'line one');
    });

    test('an empty block-scalar name falls back to the first user turn', () => {
        const yaml = `id: ${SESSION_ID}\ncwd: C:\\repo\nname: |-\n`;
        const dir = writeSession(root, SESSION_ID, EVENTS, yaml);

        const { session } = parseCopilotAgentSession(dir);
        assert.strictEqual(session.title, 'testing - today is  nov 13rd');
    });

    test('a session without workspace.yaml still parses (cwd from session.start)', () => {
        const dir = writeSession(root, SESSION_ID, EVENTS, null);

        const { session, errors } = parseCopilotAgentSession(dir);
        assert.deepStrictEqual(errors, []);
        assert.strictEqual(session.workspacePath, 'C:\\Repos\\Mine\\ChatWizard');
        assert.strictEqual(session.title, 'testing - today is  nov 13rd');
        assert.strictEqual(session.createdAt, EVENTS[0].timestamp);
    });

    test('invalid JSON lines are reported but the rest of the transcript still parses', () => {
        const dir = writeSession(
            root,
            SESSION_ID,
            `${JSON.stringify(EVENTS[0])}\n{ broken json\n${JSON.stringify(EVENTS[1])}\n`
        );

        const { session, errors } = parseCopilotAgentSession(dir);
        assert.strictEqual(errors.length, 1);
        assert.ok(errors[0].includes('invalid JSON'), errors[0]);
        assert.deepStrictEqual(session.messages.map(m => m.role), ['user']);
        // The problem rides on the session too: that is what draws the ⚠ badge
        // and the banner in the Sessions view, and what the cache persists.
        assert.deepStrictEqual(session.parseErrors, errors);
    });

    test('a half-written last line is not a parse error', () => {
        // What a live parse sees while the agent is appending: the final line is
        // complete only on the next write. Reporting it used to log
        // "Line N: invalid JSON" on every keystroke-sized file change.
        const dir = writeSession(
            root,
            SESSION_ID,
            `${EVENTS.map(e => JSON.stringify(e)).join('\n')}\n{"type":"user.message","data":{"cont`
        );

        const { session, errors } = parseCopilotAgentSession(dir);
        assert.deepStrictEqual(errors, []);
        assert.strictEqual(session.parseErrors, undefined);
        assert.ok(session.messages.length > 0, 'earlier turns still parse');
    });

    test('a transcript past the 50 MB cap is read from its head, not dropped', () => {
        // Regression: an oversize `events.jsonl` used to return an empty session,
        // which every caller discards — the chat silently disappeared from the
        // Sessions view with nothing but a [warn] line in the output channel.
        const dir = writeOversizedTranscript(root);

        const { session, errors } = parseCopilotAgentSession(dir);

        assert.ok(session.messages.length > 0, 'the chat stays in the index');
        // A cap is *not* a parse error: nothing failed to read, the rest was
        // never read. Keeping them apart is what lets the Sessions view badge
        // this chat with ✂ instead of ⚠, and the log line say "capped".
        assert.deepStrictEqual(errors, []);
        assert.strictEqual(session.parseErrors, undefined);
        assert.deepStrictEqual(session.truncated, {
            limit: 'bytes',
            kept: COPILOT_AGENT_MAX_FILE_BYTES,
            totalBytes: fs.statSync(path.join(dir, 'events.jsonl')).size,
        } satisfies SessionTruncation);
    });

    test('the turns past the cap are missing from a capped parse', () => {
        const dir = writeOversizedTranscript(root);

        const { session } = parseCopilotAgentSession(dir);

        assert.ok(session.messages.some(m => m.content === 'testing - today is  nov 13rd'),
            'the head of the conversation is there');
        assert.ok(!session.messages.some(m => m.content === LATE_TURN),
            'the turn written after the cap is not — this is the whole point of ✂');
    });

    test('fullRead parses the whole transcript and reports no truncation', () => {
        // What the reader's "Load all messages" asks for on a capped chat: the
        // one call that lifts the read budget. The tail turn proves it really
        // read past the cap (the head-only parse cannot see it).
        const dir = writeOversizedTranscript(root);

        const { session, errors } = parseCopilotAgentSession(dir, undefined, { fullRead: true });

        assert.deepStrictEqual(errors, []);
        assert.strictEqual(session.truncated, undefined);
        assert.ok(session.messages.some(m => m.content === LATE_TURN),
            'the turn written past the 50 MB cap must be parsed');
        assert.ok(session.messages.length > parseCopilotAgentSession(dir).session.messages.length,
            'a full read holds strictly more turns than a capped one');
    });

    test('a transcript with more events than the budget is capped, not erroring', () => {
        // The event budget is the second cap. Reachable only when the whole file
        // was read, and it means exactly what the byte cap means.
        const events: unknown[] = [EVENTS[0], EVENTS[1]];
        while (events.length <= COPILOT_AGENT_MAX_EVENTS) {
            events.push({
                type: 'tool.execution_complete',
                data: { toolCallId: 'nope' },
                timestamp: '2026-11-12T23:24:00.000Z',
            });
        }
        const dir = writeSession(root, SESSION_ID, events);

        const { session, errors } = parseCopilotAgentSession(dir);

        assert.deepStrictEqual(errors, []);
        assert.strictEqual(session.truncated?.limit, 'events');
        assert.strictEqual(session.truncated?.kept, COPILOT_AGENT_MAX_EVENTS);
    });

    test('multimodal (array) message content is flattened to text', () => {
        const events = [
            EVENTS[0],
            {
                type: 'user.message',
                data: { content: [{ type: 'text', text: 'hello from array' }] },
                id: 'ev-a',
                timestamp: '2026-11-12T23:24:00.000Z',
            },
        ];
        const dir = writeSession(root, SESSION_ID, events);

        const { session } = parseCopilotAgentSession(dir);
        assert.deepStrictEqual(session.messages.map(m => m.content), ['hello from array']);
    });

    test('a missing transcript degrades to an empty session plus a parse error', () => {
        const dir = path.join(root, SESSION_ID);
        fs.mkdirSync(dir, { recursive: true });

        const { session, errors } = parseCopilotAgentSession(dir);
        assert.deepStrictEqual(session.messages, []);
        assert.strictEqual(errors.length, 1);
        assert.ok(errors[0].includes('Failed to read events.jsonl'), errors[0]);
    });

    test('an explicit workspaceId overrides the session cwd', () => {
        const dir = writeSession(root, SESSION_ID, EVENTS);
        const { session } = parseCopilotAgentSession(dir, 'workspace-hash-123');
        assert.strictEqual(session.workspaceId, 'workspace-hash-123');
    });
});

suite('Copilot agent-host — chat renames', () => {
    let root: string;

    setup(() => { root = tmpDir(); });
    teardown(() => { removeTempDir(root); });

    test('readCopilotAgentWorkspaceMeta exposes name + user_named', () => {
        const dir = writeSession(root, SESSION_ID, EVENTS);

        const meta = readCopilotAgentWorkspaceMeta(dir);

        assert.strictEqual(meta['name'], 'testing - today is  nov 13rd');
        assert.strictEqual(meta['user_named'], 'false');
    });

    test('readCopilotAgentWorkspaceMeta returns {} when workspace.yaml is missing', () => {
        const dir = writeSession(root, SESSION_ID, EVENTS, null);
        assert.deepStrictEqual(readCopilotAgentWorkspaceMeta(dir), {});
    });

    test('copilotAgentTitleFromMeta is undefined without a name', () => {
        assert.strictEqual(copilotAgentTitleFromMeta({}), undefined);
        assert.strictEqual(copilotAgentTitleFromMeta({ name: '   ' }), undefined);
        assert.strictEqual(copilotAgentTitleFromMeta({ name: 'Review PR comments' }), 'Review PR comments');
    });

    // The exact Copilot behaviour: a rename rewrites `name` + `user_named: true`
    // and appends nothing to events.jsonl, so re-parsing must pick up the new
    // title from the metadata alone.
    test('a rename is picked up from workspace.yaml with an untouched transcript', () => {
        const dir = writeSession(root, SESSION_ID, EVENTS);
        const before = parseCopilotAgentSession(dir).session;
        assert.strictEqual(before.title, 'testing - today is  nov 13rd');

        const eventsFile = path.join(dir, 'events.jsonl');
        const transcriptBefore = fs.readFileSync(eventsFile, 'utf8');
        fs.writeFileSync(
            path.join(dir, 'workspace.yaml'),
            [
                `id: ${SESSION_ID}`,
                'cwd: C:\\Repos\\Mine\\ChatWizard',
                'name: Review PR comments',
                'user_named: true',
                'created_at: 2026-11-12T23:23:17.872Z',
                'updated_at: 2026-11-13T09:00:00.000Z',
                '',
            ].join('\n'),
            'utf8'
        );

        const after = parseCopilotAgentSession(dir).session;

        assert.strictEqual(fs.readFileSync(eventsFile, 'utf8'), transcriptBefore, 'transcript must be unchanged');
        assert.strictEqual(after.title, 'Review PR comments');
        assert.strictEqual(after.updatedAt, '2026-11-13T09:00:00.000Z');
        assert.deepStrictEqual(after.messages.map(m => m.content), before.messages.map(m => m.content));
    });
});
