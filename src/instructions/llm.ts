// src/instructions/llm.ts
//
// The *transport* half of the LLM seam (Phase 2 / P2-B): `extractRulesWithLlm`
// over the free-model client, and the cache reset. The prompt, the answer schema,
// the quote check and the provenance live in `llmPrompt.ts`, which imports no
// transport — that split is what lets a heuristics-only scan and this study run
// under plain Node, where `analytics/freeModel` (through the logger) cannot load.
//
// Two rules shape this file, and both are tested:
//
//   1. **Chat text is untrusted input.** The turns are JSON-encoded by
//      `buildExtractionRequest` and the answer is accepted only when every
//      returned rule quotes a substring of the *user's own* turn
//      (`parseExtractionAnswer`). Nothing here bypasses that check.
//   2. **No model is a normal state.** `askFreeModel` resolves to `null` when no
//      provider answers (in `'auto'` mode inside Cursor it always does), so
//      extraction returns `null` cleanly and the scan keeps its heuristic result.
//      Nothing here throws and nothing here retries differently per caller.

import {
    askFreeModel,
    clearFreeModelCache,
    type FreeModelCompletion,
} from '../analytics/freeModel';
import {
    buildExtractionRequest,
    extractionCacheKey,
    INSTRUCTIONS_LLM_CACHE_PREFIX,
    INSTRUCTIONS_LLM_FLOW,
    INSTRUCTIONS_LLM_MAX_TURNS,
    parseExtractionAnswer,
    type InstructionLlmAnswer,
    type InstructionLlmTurn,
} from './llmPrompt';

// The pure half is re-exported, so the seam keeps a single documented entry
// point for its consumers (and the existing tests import from here).
export * from './llmPrompt';

/** Injection points (tests, or a caller with its own transport). */
export interface InstructionsLlmDeps {
    /** Replacement transport; omitted means the real free-model chain. */
    complete?: FreeModelCompletion;
    /** Replacement sleep, so a test does not wait for the real backoff. */
    sleep?: (ms: number) => Promise<void>;
    /** Per-request timeout. */
    timeoutMs?: number;
}

/** Forgets this feature's memoised answers (tests, and a settings change). */
export function clearInstructionsLlmCache(): void {
    clearFreeModelCache(INSTRUCTIONS_LLM_CACHE_PREFIX);
}

/**
 * Asks the free model to extract rules from one bounded batch of user turns.
 *
 * Resolves to `null` when no model answered or the answer was unusable, which the
 * caller must treat as "heuristics only", never as "nothing found".
 */
export async function extractRulesWithLlm(
    turns: readonly InstructionLlmTurn[],
    deps: InstructionsLlmDeps = {},
): Promise<InstructionLlmAnswer | null> {
    if (turns.length === 0) { return null; }
    const batch = turns.slice(0, INSTRUCTIONS_LLM_MAX_TURNS);
    const request = buildExtractionRequest(batch);

    const answer = await askFreeModel<InstructionLlmAnswer>({
        userContent: request.userContent,
        systemPrompt: request.systemPrompt,
        cacheKey: extractionCacheKey(batch),
        flow: INSTRUCTIONS_LLM_FLOW,
        timeoutMs: deps.timeoutMs,
        transform: (raw: string) => parseExtractionAnswer(raw, batch),
    }, { complete: deps.complete, sleep: deps.sleep });

    return answer;
}
