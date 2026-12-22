// src/search/types.ts

import { SessionSource } from '../types/index';

/** Filters that narrow a search to a subset of sessions/messages */
export interface SearchFilter {
    /** Restrict to a single AI source */
    source?: SessionSource;
    /** Restrict to a single workspace by opaque ID */
    workspaceId?: string;
    /** Only sessions updated on or after this ISO date string */
    dateFrom?: string;
    /** Only sessions updated on or before this ISO date string */
    dateTo?: string;
    /** Include user-turn messages in search (default: true) */
    searchPrompts?: boolean;
    /** Include assistant-turn messages in search (default: true) */
    searchResponses?: boolean;
    /** Restrict to sessions whose extracted entities contain `entityValue` under `entityType` */
    entityType?: 'filePaths' | 'functionNames' | 'errors' | 'decisions' | 'uris';
    /** Substring to match (case-insensitive) within the `entityType` list */
    entityValue?: string;
}

/** A search query issued by the caller */
export interface SearchQuery {
    /** The search term or regex pattern */
    text: string;
    /** Treat text as a regex pattern (default: false) */
    isRegex?: boolean;
    /** Optional filters */
    filter?: SearchFilter;
}

/** A single search hit: one message within one session that matched */
export interface SearchResult {
    /** ID of the session containing the match */
    sessionId: string;
    /** Zero-based index of the matching message within session.messages */
    messageIndex: number;
    /** Role of the matching message */
    messageRole: 'user' | 'assistant';
    /** Short excerpt of message content surrounding the match */
    snippet: string;
    /** Byte offset within snippet where the match starts */
    matchStart: number;
    /** Byte offset within snippet where the match ends (exclusive) */
    matchEnd: number;
    /** Relevance score; higher = more relevant */
    score: number;
}

/** A session-level result from semantic (vector) search */
export interface SemanticSearchResult {
    sessionId: string;
    score: number; // cosine similarity, 0–1
}

/**
 * A fine-grained hit from the vector index — identifies the exact message and
 * paragraph that matched the query. Aggregated to SemanticSearchResult (session-level)
 * by SemanticIndexer.search() before being returned to callers.
 */
export interface SemanticMessageResult {
    sessionId: string;
    role: 'user' | 'assistant';
    /** 0-based index of the message within session.messages */
    messageIndex: number;
    /** 0 for user messages; paragraph offset within an assistant response */
    paragraphIndex: number;
    score: number; // cosine similarity, 0–1
}

/** Return value of FullTextSearchEngine.search() */
export interface SearchResponse {
    /** Sorted result set, capped at MAX_RESULTS (500) */
    results: SearchResult[];
    /** Total matches found before any cap was applied; equals results.length if no truncation */
    totalCount: number;
    /**
     * Matches per session across the **whole** result set, counted before the
     * MAX_RESULTS cap was applied.
     *
     * A preview row represents one session with its best-scoring hit, so the
     * search panel reads this to say how many matching messages that session
     * has. Counting only `results` would under-report a session whose remaining
     * hits were cut off by the cap — the row would read `1 match` for a chat
     * that matched five times.
     *
     * Optional: hand-built responses (tests, callers) may omit it, and the panel
     * then counts `results` instead.
     */
    matchesBySession?: ReadonlyMap<string, number>;
}

/**
 * Readiness of the keyword index.
 *
 * Sessions reach the index progressively — restored cache entries are upserted as
 * they are read, the watcher publishes one batch after its first scan and the
 * archive restore publishes another — so a search issued during startup sees a
 * partial index. Search surfaces use this to say so instead of showing an empty
 * list that is indistinguishable from "no matches".
 */
export interface SearchIndexStatus {
    /** Sessions already indexed and therefore searchable. */
    indexedSessions: number;
    /** Sessions the index is expected to hold once loading finishes (≥ indexedSessions). */
    totalSessions: number;
    /** True while sessions are still being discovered/parsed. */
    isIndexing: boolean;
}
