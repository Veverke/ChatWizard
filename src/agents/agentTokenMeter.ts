/**
 * src/agents/agentTokenMeter.ts
 *
 * Token totals → level + cost estimate (R7).
 *
 * Reuses the shipped pricing (`PRICE_TABLE`, `resolveModelId`) — no new
 * dependency and no second price list (§3.4). Token counts that come from
 * `SessionSummary.userTokens` / `assistantTokens` are text-derived estimates, so
 * the meter labels them `estimated`; the UI renders an `est.` prefix (§3.3).
 */

import { PRICE_TABLE, resolveModelId } from '../utils/modelPriceTable';
import { AgentTokenLevel, AgentTokenUsage } from './types';

/** R7 thresholds: < 25K green, 25–100K amber, > 100K red. */
export const TOKEN_AMBER_THRESHOLD = 25_000;
export const TOKEN_RED_THRESHOLD = 100_000;

export interface TokenMeterInput {
    /** Input (user) token count. */
    inputTokens?: number;
    /** Output (assistant) token count. */
    outputTokens?: number;
    /** Raw model name as recorded by the source. */
    model?: string;
    /** True when the counts were derived from message text rather than recorded by the provider. */
    estimated?: boolean;
}

export interface TokenMeterResult extends AgentTokenUsage {
    /** `undefined` when the model is not priced — never a guessed number. */
    estimatedCostUsd?: number;
}

/** Clamp a caller-supplied count to a usable non-negative integer. */
function count(value: number | undefined): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) { return 0; }
    return Math.round(value);
}

/** Level for a token total; zero tokens is `green`, not "unknown". */
export function tokenLevel(total: number): AgentTokenLevel {
    if (total >= TOKEN_RED_THRESHOLD) { return 'red'; }
    if (total >= TOKEN_AMBER_THRESHOLD) { return 'amber'; }
    return 'green';
}

/**
 * Meter one execution's tokens.
 *
 * Cost is `input × input price + output × output price`, using the resolved
 * model. An unknown model yields `undefined` (the UI omits the cost row) —
 * silently substituting a default model would invent a number.
 */
export function meterTokens(input: TokenMeterInput): TokenMeterResult {
    const inputCount = count(input.inputTokens);
    const outputCount = count(input.outputTokens);
    const total = inputCount + outputCount;

    const result: TokenMeterResult = {
        input: inputCount,
        output: outputCount,
        total,
        level: tokenLevel(total),
        estimated: input.estimated === true,
    };

    if (!input.model) { return result; }
    const modelId = resolveModelId(input.model);
    if (!modelId) { return result; }

    const price = PRICE_TABLE[modelId];
    result.estimatedCostUsd =
        (inputCount / 1_000_000) * price.inputUsdPerMillion
        + (outputCount / 1_000_000) * price.outputUsdPerMillion;
    return result;
}
