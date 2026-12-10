/**
 * test/unit/llmClient.test.ts
 *
 * Unit tests for llmClient — the central LLM completion client.
 * Uses sinon to stub vscode.lm.selectChatModels and vscode.workspace.getConfiguration.
 */

import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { setupMockLmApi } from './mockLmApi.js';

suite('llmClient', () => {
    let mock: ReturnType<typeof setupMockLmApi>;

    setup(() => {
        // Each test gets fresh stubs
    });

    teardown(() => {
        if (mock) { mock.restore(); }
    });

    suite('promptLlm', () => {
        test('returns response text when VS Code LM API is available', async () => {
            mock = setupMockLmApi({ responseText: 'Hello from mock' });
            const { promptLlm } = await import('../../src/analytics/llmClient.js');
            const result = await promptLlm(undefined, 'test prompt');
            assert.strictEqual(result, 'Hello from mock');
        });

        test('returns null when no model is available', async () => {
            mock = setupMockLmApi({ modelAvailable: false });
            const { promptLlm } = await import('../../src/analytics/llmClient.js');
            const result = await promptLlm(undefined, 'test prompt');
            assert.strictEqual(result, null);
        });

        test('passes system prompt inlined with user content', async () => {
            mock = setupMockLmApi({ responseText: 'system-aware response' });
            const { promptLlm } = await import('../../src/analytics/llmClient.js');
            const result = await promptLlm('You are a helper', 'test prompt');
            assert.strictEqual(result, 'system-aware response');
        });

        test('respects timeout option', async () => {
            mock = setupMockLmApi({ responseText: 'timed response' });
            const { promptLlm } = await import('../../src/analytics/llmClient.js');
            const result = await promptLlm(undefined, 'test', { timeoutMs: 5000 });
            assert.strictEqual(result, 'timed response');
        });

        test('returns null when provider is cursor and not in cursor', async () => {
            mock = setupMockLmApi({ configProvider: 'cursor', modelAvailable: false });
            const { promptLlm } = await import('../../src/analytics/llmClient.js');
            const result = await promptLlm(undefined, 'test');
            assert.strictEqual(result, null);
        });

        /**
         * Several flows share the free LLM (KB classification, the automatic
         * classifier, command purposes, action items, …) and all of them log
         * through this one client, so `[INFO] [LLM] VS Code LM: selected …` said
         * nothing about *who* was asking. The flow now rides along as a nested
         * context on every line the call emits.
         */
        test('every line a call emits cites the requesting flow', async () => {
            mock = setupMockLmApi({ responseText: 'flow-aware response' });
            const { promptLlm } = await import('../../src/analytics/llmClient.js');
            const { getSharedChannel } = await import('../../src/utils/logger.js');
            const channel = getSharedChannel();

            const lines: string[] = [];
            const original = channel.appendLine.bind(channel);
            (channel as unknown as { appendLine: (v: string) => void }).appendLine = (v: string) => { lines.push(v); };
            try {
                const result = await promptLlm(undefined, 'test', { flow: 'KB-LLM' });
                assert.strictEqual(result, 'flow-aware response');
            } finally {
                (channel as unknown as { appendLine: typeof original }).appendLine = original;
            }

            const llmLines = lines.filter(l => l.includes('[LLM'));
            assert.ok(llmLines.length > 0, 'the call must log its provider selection');
            assert.ok(
                llmLines.every(l => l.includes('[LLM > KB-LLM]')),
                `every line must name the flow, got: ${JSON.stringify(llmLines)}`
            );
        });

        test('a call without a flow keeps the plain [LLM] context', async () => {
            mock = setupMockLmApi({ responseText: 'anonymous response' });
            const { promptLlm } = await import('../../src/analytics/llmClient.js');
            const { getSharedChannel } = await import('../../src/utils/logger.js');
            const channel = getSharedChannel();

            const lines: string[] = [];
            const original = channel.appendLine.bind(channel);
            (channel as unknown as { appendLine: (v: string) => void }).appendLine = (v: string) => { lines.push(v); };
            try {
                await promptLlm(undefined, 'test');
            } finally {
                (channel as unknown as { appendLine: typeof original }).appendLine = original;
            }

            const llmLines = lines.filter(l => l.includes('[LLM'));
            assert.ok(llmLines.length > 0, 'the call must log its provider selection');
            assert.ok(llmLines.every(l => l.includes('[LLM]')), JSON.stringify(llmLines));
            assert.ok(!llmLines.some(l => l.includes('[LLM >')), JSON.stringify(llmLines));
        });
    });

    suite('isLlmAvailable', () => {
        test('returns true when models are available', async () => {
            mock = setupMockLmApi({ modelAvailable: true });
            const { isLlmAvailable } = await import('../../src/analytics/llmClient.js');
            const result = await isLlmAvailable(500);
            assert.strictEqual(result, true);
        });

        // Note: "returns false when no models available" is not tested here
        // because isLlmAvailable falls through to findCursorAgent() which
        // uses fs.existsSync (non-configurable in Node.js, can't stub).
        // The null-return path is covered by promptLlm tests above.
    });

    suite('isRunningInCursor', () => {
        let envStub: sinon.SinonStub;

        teardown(() => {
            if (envStub) { envStub.restore(); }
        });

        test('returns true when appName contains cursor', () => {
            envStub = sinon.stub(vscode.env, 'appName').get(() => 'Cursor');
            const { isRunningInCursor } = require('../../src/analytics/llmClient.js');
            assert.strictEqual(isRunningInCursor(), true);
        });

        test('returns false when appName does not contain cursor', () => {
            envStub = sinon.stub(vscode.env, 'appName').get(() => 'Visual Studio Code');
            const { isRunningInCursor } = require('../../src/analytics/llmClient.js');
            assert.strictEqual(isRunningInCursor(), false);
        });
    });
});