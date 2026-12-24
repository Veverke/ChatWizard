/**
 * test/unit/llmClient.budget.test.ts
 *
 * The prompt-fit guard in `llmClient`: a request that cannot fit a model's
 * context window is skipped instead of sent. Sending it anyway is answered with
 * `Message exceeds token limit`, which VS Code surfaces as
 * `[CHAT] extension request ERRORED in STREAM` for every model the chain tries.
 */

import * as assert from 'assert';
import {
    CHARS_PER_TOKEN,
    estimatePromptTokens,
    fitsInputBudget,
} from '../../src/analytics/llmClient';


suite('llmClient — prompt budget', () => {
    test('estimates tokens from characters', () => {
        assert.strictEqual(CHARS_PER_TOKEN, 4);
        assert.strictEqual(estimatePromptTokens(''), 0);
        assert.strictEqual(estimatePromptTokens('abcd'), 1);
        assert.strictEqual(estimatePromptTokens('abcde'), 2);
        assert.strictEqual(estimatePromptTokens('a'.repeat(4_000)), 1_000);
    });

    test('a prompt that fits the window is sent', () => {
        assert.strictEqual(fitsInputBudget(1_000, 'a'.repeat(4_000)), true);
    });

    test('a prompt past the window is skipped, not sent', () => {
        // 1001 estimated tokens against a 1000-token budget: the provider would
        // answer "Message exceeds token limit".
        assert.strictEqual(fitsInputBudget(1_000, 'a'.repeat(4_004)), false);
    });

    test('a model that reports no limit is always tried', () => {
        assert.strictEqual(fitsInputBudget(0, 'a'.repeat(1_000_000)), true);
        assert.strictEqual(fitsInputBudget(undefined, 'a'.repeat(1_000_000)), true);
    });
});
