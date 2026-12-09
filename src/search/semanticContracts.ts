// src/search/semanticContracts.ts

import { SemanticSearchResult, SemanticMessageResult } from './types';
import { Session } from '../types/index';

/** Embedding dimension for Xenova/all-MiniLM-L6-v2 */
export const SEMANTIC_DIMS = 384;

/**
 * Minimum cosine similarity score (0–1) for a result to be included.
 * For all-MiniLM-L6-v2 with fine-grained (message/paragraph) embeddings,
 * <0.35 is effectively noise/unrelated.
 */
export const SEMANTIC_MIN_SCORE = 0.35;

/**
 * Which turn types to include when searching the vector index.
 * Scope is a search-time filter only — indexing always covers both turn types.
 */
export type SemanticScope = 'both' | 'user' | 'assistant';

/**
 * Where the embedding model comes from.
 *
 * `localModelPath` wins when set: the loader is then told to read files from
 * that folder and never touch the network (`allowRemoteModels = false`).
 * `mirrorHost` is the legacy remote path, used only when no folder is supplied.
 */
export interface EmbeddingModelSource {
    /** Folder containing `config.json`, `tokenizer.json` and `onnx/*.onnx`. */
    localModelPath?: string;
    /** Hugging Face-compatible host, e.g. `https://hf-mirror.com`. */
    mirrorHost?: string;
}

/** Wraps @xenova/transformers — loads the ONNX model and produces normalized embeddings */
export interface IEmbeddingEngine {
    readonly isReady: boolean;
    load(onProgress?: (message: string) => void, modelSource?: EmbeddingModelSource): Promise<void>;
    embed(text: string): Promise<Float32Array>;
    /** Embed multiple texts in a single pipeline call. Falls back to sequential embed() if batching fails. */
    embedBatch(texts: string[]): Promise<Float32Array[]>;
    /** Release resources (e.g. terminate worker thread). */
    dispose(): void;
}

/** In-memory vector store with binary file persistence */
export interface ISemanticIndex {
    /** Number of stored **vectors** (one per title / message / paragraph). */
    readonly size: number;
    /**
     * Number of **distinct sessions** holding at least one vector.
     *
     * `size` counts entries — a few hundred chats easily reach several thousand
     * because every assistant paragraph is its own entry — so anything the user
     * sees ("N sessions indexed", "still indexing 40 / 92") must use this.
     */
    readonly sessionCount: number;
    add(sessionId: string, role: 'user' | 'assistant', messageIndex: number, paragraphIndex: number, embedding: Float32Array): void;
    remove(sessionId: string): void;
    has(sessionId: string): boolean;
    search(queryEmbedding: Float32Array, topK: number, minScore?: number, scope?: SemanticScope): SemanticMessageResult[];
    save(filePath: string): Promise<void>;
    saveSync(filePath: string): void;
    load(filePath: string): Promise<void>;
}

/** Orchestrates background embedding of sessions and exposes search */
export interface ISemanticIndexer {
    readonly isReady: boolean;
    readonly isIndexing: boolean;
    readonly indexedCount: number;
    /**
     * Set when the AI model could not be loaded (blocked network, missing files,
     * corrupt download…). The indexer then stays not-ready and the extension
     * keeps working without semantic search instead of retrying forever.
     */
    readonly modelLoadError?: string;
    initialize(): Promise<void>;
    scheduleSession(session: Session): void;
    removeSession(sessionId: string): void;
    search(query: string, topK: number, minScore?: number, scope?: SemanticScope): Promise<SemanticSearchResult[]>;
    dispose(): void;
}

/**
 * Stand-in for ISemanticIndexer used when semantic search is disabled.
 * All methods are no-ops; isReady is always false so tool callers
 * return the expected "not enabled" error message.
 */
export class NullSemanticIndexer implements ISemanticIndexer {
    readonly isReady = false;
    readonly isIndexing = false;
    readonly indexedCount = 0;
    /** Present for symmetry with the real indexer — semantic search is simply off. */
    readonly modelLoadError: string | undefined = undefined;
    async initialize(): Promise<void> { /* no-op */ }
    scheduleSession(_session: Session): void { /* no-op */ }
    removeSession(_sessionId: string): void { /* no-op */ }
    async search(_query: string, _topK: number, _minScore?: number, _scope?: SemanticScope): Promise<SemanticSearchResult[]> { return []; }
    dispose(): void { /* no-op */ }
}
