/**
 * test/unit/agentToolMapping.test.ts
 *
 * The shared tool vocabulary every parser uses to turn a `name + arguments`
 * invocation into a `command` / `fileEdit` / `tool` block.
 *
 * The Copilot **agent host** (`~/.copilot/session-state/<id>/events.jsonl`)
 * names its tools after the shell and the verbs a model uses — `powershell`,
 * `edit`, `create`, `apply_patch` — not after the VS Code chat ids
 * (`run_in_terminal`, `copilot_replaceString`, …). When those names were
 * missing from the vocabulary, every agent-host call became a generic `tool`
 * block, i.e. a `toolCall` event and **no** `command` / `fileOperation` /
 * `diff` event: Terminal Commands and the Diff Explorer read `0` for a whole
 * workspace while LLM Tool Calls and the Unified Timeline still listed the
 * calls (measured on this machine: 1 425 `powershell`, 707 `edit` and 178
 * `create` calls in `c:\src\selling`). These tests pin the vocabulary down.
 */

import * as assert from 'assert';
import {
    classifyAgentTool,
    extractCommands,
    extractContent,
    extractFileEditPath,
    extractSearchReplace,
    fileOperationOf,
    normalizeToolName,
} from '../../src/parsers/agentToolMapping';

suite('agentToolMapping — the Copilot agent-host vocabulary', () => {
    test('shell tools are commands, including the agent host’s own names', () => {
        for (const name of ['run_in_terminal', 'execute_command', 'run_commands', 'powershell', 'pwsh', 'bash', 'sh', 'zsh']) {
            assert.strictEqual(classifyAgentTool(name), 'command', `${name} runs a command`);
        }
    });

    test('edit / create are file operations (not anonymous tool calls)', () => {
        assert.strictEqual(classifyAgentTool('edit'), 'fileOp');
        assert.strictEqual(fileOperationOf('edit'), 'patch');
        assert.strictEqual(classifyAgentTool('create'), 'fileOp');
        assert.strictEqual(fileOperationOf('create'), 'create');
        assert.strictEqual(classifyAgentTool('copilot_replaceString'), 'fileOp');
        assert.strictEqual(fileOperationOf('copilot_createFile'), 'create');
    });

    test('apply_patch is a diff', () => {
        assert.strictEqual(classifyAgentTool('apply_patch'), 'diff');
        assert.strictEqual(classifyAgentTool('apply_diff'), 'diff');
    });

    test('readers, searches and shell-output readers stay plain tool calls', () => {
        for (const name of ['view', 'grep', 'rg', 'glob', 'task', 'read_powershell', 'stop_powershell', 'manage_todo_list']) {
            assert.strictEqual(classifyAgentTool(name), 'tool', `${name} is not an execution`);
        }
    });

    test('tool names are matched case-insensitively and trimmed', () => {
        assert.strictEqual(normalizeToolName('  PowerShell '), 'powershell');
        assert.strictEqual(classifyAgentTool('PowerShell'), 'command');
        assert.strictEqual(classifyAgentTool(undefined), 'tool');
    });
});

suite('agentToolMapping — argument extraction', () => {
    test('a powershell invocation yields its command text', () => {
        assert.deepStrictEqual(
            extractCommands({ command: 'Get-ChildItem -Recurse', description: 'list files' }),
            ['Get-ChildItem -Recurse']
        );
        assert.deepStrictEqual(extractCommands({ commands: ['npm ci', 'npm test'] }), ['npm ci', 'npm test']);
        assert.deepStrictEqual(extractCommands(undefined), []);
    });

    test('an edit invocation yields its search/replace pair', () => {
        assert.deepStrictEqual(
            extractSearchReplace({ path: 'src/a.ts', old_str: 'old', new_str: 'new' }),
            { search: 'old', replace: 'new' }
        );
    });

    test('a create invocation yields its whole-file content (file_text)', () => {
        assert.strictEqual(
            extractContent({ path: 'notes.md', file_text: '# Title\n\nbody' }),
            '# Title\n\nbody'
        );
    });
});

suite('agentToolMapping — the file a change belongs to', () => {
    test('an explicit path argument wins', () => {
        assert.strictEqual(
            extractFileEditPath({ path: 'C:\\src\\devops\\notes.md', old_str: 'a', new_str: 'b' }),
            'C:\\src\\devops\\notes.md'
        );
    });

    test('a patch-only invocation resolves the path from its patch header', () => {
        const patch = [
            '*** Begin Patch',
            '*** Update File: src/logs/logService.ts',
            '@@',
            '-ingestOld()',
            '+ingestSession()',
            '*** End Patch',
        ].join('\n');
        assert.strictEqual(
            extractFileEditPath(patch),
            'src/logs/logService.ts',
            'apply_patch passes the patch text as its whole argument'
        );
    });

    test('a unified diff resolves the path from its ---/+++ header', () => {
        assert.strictEqual(
            extractFileEditPath('--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y'),
            'src/a.ts'
        );
    });

    test('no path anywhere stays undefined (never "(unknown)" from here)', () => {
        assert.strictEqual(extractFileEditPath({ old_str: 'a' }), undefined);
        assert.strictEqual(extractFileEditPath(undefined), undefined);
    });
});
