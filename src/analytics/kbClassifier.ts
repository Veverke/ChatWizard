// src/analytics/kbClassifier.ts
// Feature 23 — KB Entry Classification
// Supports embedding-based (local ONNX model) and LLM-based classification.
//
// Priority: LLM → embedding → default category.
// Heuristic phrase-matching has been removed — the local ONNX embedding model
// (all-MiniLM-L6-v2) provides far better semantic understanding.

import type { Session } from '../types/index';
import type { KbEntryType } from '../types/kb';
import { EMBEDDING_FALLBACK_CATEGORIES } from '../types/kb';
import type { IEmbeddingEngine } from '../search/semanticContracts';
import { classifySessionWithLlm, KB_LLM_FLOW } from './kbLlmClassifier';
import { classifySessionWithEmbedding } from './kbEmbeddingClassifier';
import { createLogger } from '../utils/logger';

const log = createLogger().withContext('KB');

// ── Module-level embedding engine (set during extension activation) ─────────
let _globalEmbeddingEngine: IEmbeddingEngine | null | undefined;

/**
 * Register the embedding engine for use as a classification fallback.
 * Call once during extension activation from extension.ts.
 */
export function setKbEmbeddingEngine(engine: IEmbeddingEngine | null | undefined): void {
    _globalEmbeddingEngine = engine;
}

/** Resolve the effective embedding engine: explicit param wins over global. */
function resolveEngine(explicit?: IEmbeddingEngine | null): IEmbeddingEngine | null | undefined {
    return explicit !== undefined ? explicit : _globalEmbeddingEngine;
}

export interface CategoryClassification {
    type: KbEntryType;
    subtype: string | null;
    /** Third-level label — only populated when `levels === 3` (automatic classifier). */
    subSubtype: string | null;
    usedLlm: boolean;
}

/**
 * Classify a session using the given categories.
 *
 * Tries the free AI model (Copilot LM API) first — the LLM generates a
 * free-form category label from the conversation content with no predefined
 * buckets. Falls back to embedding-based classification (local ONNX model)
 * when the model is unavailable. If neither is available, returns "Other"
 * as a safe default.
 *
 * @param session    The session to classify.
 * @param categories  The list of valid category names used for the embedding fallback
 *                     (defaults to EMBEDDING_FALLBACK_CATEGORIES, which is broader
 *                     than the legacy five built-in types).
 * @param embeddingEngine Optional. If provided and ready, used as fallback
 *                        when LLM is unavailable.
 * @param levels     How many folder levels to ask the model for. The knowledge
 *                     base uses 2 (topic + sub-topic); the automatic history
 *                     classifier uses up to 3.
 * @param flow       Which feature is asking — stamped on every LLM log line this
 *                     call produces (`[LLM > KB-LLM]` / `[LLM > AutoClassify]`).
 *                     Defaults to the knowledge base.
 * @returns The best-matching category, optional subtype(s), and whether the LLM was used.
 */
export async function classifySessionWithCategories(
    session: Session,
    categories: string[],
    embeddingEngine?: IEmbeddingEngine | null,
    levels: 2 | 3 = 2,
    flow: string = KB_LLM_FLOW,
): Promise<CategoryClassification> {
    // Resolve which embedding engine to use
    const engine = resolveEngine(embeddingEngine);

    // Try LLM first — no predefined categories, it invents a label freely
    const llmResult = await classifySessionWithLlm(session, levels, flow);
    if (llmResult) {
        return {
            type: llmResult.folder,
            subtype: llmResult.subtype,
            subSubtype: llmResult.subSubtype,
            usedLlm: true,
        };
    }

    log.debug(`LLM returned null for session ${session.id} — trying embedding fallback`);

    // Embedding fallback — uses local ONNX model when available.
    // Uses the broad EMBEDDING_FALLBACK_CATEGORIES (Git, Docker, React, Bugs, …)
    // rather than the caller-provided `categories` (legacy 5 types like
    // "decision", "learning", …) because those are too abstract for embedding
    // similarity to match real session content.
    const embeddingResult = await classifySessionWithEmbedding(engine, session, EMBEDDING_FALLBACK_CATEGORIES);
    if (embeddingResult) {
        log.info(`KB: embedding fallback classified ${session.id} as "${embeddingResult}"`);
        return { type: embeddingResult, subtype: null, subSubtype: null, usedLlm: false };
    }

    log.warn(`LLM and embedding both unavailable for session ${session.id} — using "Other"`);

    // No LLM, no embedding — label as Other instead of leaking a heuristic type name
    return { type: 'Other', subtype: null, subSubtype: null, usedLlm: false };
}