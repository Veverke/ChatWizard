/**
 * test/unit/agents.tokenMeter.test.ts
 *
 * Token levels (R7) + cost estimates. An unknown model must never receive a
 * guessed price, and a zero count must never look like missing data.
 */

import * as assert from 'assert';
import { meterTokens, tokenLevel } from '../../src/agents/agentTokenMeter';

suite('agentTokenMeter — thresholds and pricing', () => {
    test('levels sit exactly on the 25 000 / 100 000 thresholds', () => {
        assert.strictEqual(tokenLevel(0), 'green');
        assert.strictEqual(tokenLevel(24_999), 'green');
        assert.strictEqual(tokenLevel(25_000), 'amber');
        assert.strictEqual(tokenLevel(99_999), 'amber');
        assert.strictEqual(tokenLevel(100_000), 'red');
    });

    test('input + output make the total, and the level follows the total', () => {
        const result = meterTokens({ inputTokens: 60_000, outputTokens: 45_000 });
        assert.strictEqual(result.total, 105_000);
        assert.strictEqual(result.level, 'red');
    });

    test('zero tokens is green, not unknown', () => {
        const result = meterTokens({ inputTokens: 0, outputTokens: 0 });
        assert.strictEqual(result.total, 0);
        assert.strictEqual(result.level, 'green');
    });

    test('the estimated flag passes through; absent means recorded', () => {
        assert.strictEqual(meterTokens({ inputTokens: 10, estimated: true }).estimated, true);
        assert.strictEqual(meterTokens({ inputTokens: 10 }).estimated, false);
    });

    test('a priced model yields a cost from input and output prices', () => {
        // gpt-4o: $5 / 1M input, $15 / 1M output.
        const result = meterTokens({ inputTokens: 1_000_000, outputTokens: 1_000_000, model: 'gpt-4o' });
        assert.strictEqual(result.estimatedCostUsd, 20);
    });

    test('an unknown model yields no cost at all', () => {
        assert.strictEqual(meterTokens({ inputTokens: 5_000, model: 'a-model-that-does-not-exist' }).estimatedCostUsd, undefined);
        assert.strictEqual(meterTokens({ inputTokens: 5_000 }).estimatedCostUsd, undefined);
    });

    test('a known model with zero tokens costs zero (a number, not undefined)', () => {
        assert.strictEqual(meterTokens({ model: 'gpt-4o' }).estimatedCostUsd, 0);
    });

    test('garbage counts are clamped to zero instead of producing NaN', () => {
        const result = meterTokens({
            inputTokens: Number.NaN,
            outputTokens: -5,
        });
        assert.strictEqual(result.total, 0);
        assert.ok(Number.isFinite(result.total));
    });
});
