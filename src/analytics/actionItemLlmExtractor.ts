// src/analytics/actionItemLlmExtractor.ts
// Feature 34 — LLM-based action item extraction.
// Uses the central llmClient (VS Code LM API → Cursor CLI) to extract
// actionable follow-ups from sessions.

import type { Session, ActionItem } from '../types/index';
import { promptLlm } from './llmClient';

/** Log label for this flow (see `LlmCompletionOptions.flow`). */
const ACTION_ITEMS_LLM_FLOW = 'ActionItems';

// ── Prompt building ─────────────────────────────────────────────────────────

/**
 * Total characters of conversation sent with an action-item request (~12k
 * tokens). Per-message slicing alone is not enough: a long session joins into a
 * prompt that exceeds the model's input budget, and the request then fails
 * (`Message exceeds token limit`) instead of returning the action items it
 * already contains.
 */
export const ACTION_ITEMS_PROMPT_MAX_CHARS = 48_000;

/** Per-message slice used when building the action-item prompt. */
const ACTION_ITEMS_PROMPT_MESSAGE_CHARS = 2_000;

export function buildActionItemPrompt(session: Session): string {
    const parts: string[] = [];
    let used = 0;
    let omitted = 0;

    for (const m of session.messages) {
        const chunk = `[${m.role.toUpperCase()}]\n${m.content.slice(0, ACTION_ITEMS_PROMPT_MESSAGE_CHARS)}`;
        if (used + chunk.length > ACTION_ITEMS_PROMPT_MAX_CHARS) {
            omitted++;
            continue;
        }
        parts.push(chunk);
        used += chunk.length;
    }

    const lines = [
        `Session title: ${session.title}`,
        '',
        parts.join('\n\n'),
    ];
    if (omitted > 0) {
        lines.push('', `[${omitted} more message(s) omitted — prompt size cap]`);
    }
    return lines.join('\n');
}

export function buildActionItemSystemPrompt(): string {
    return [
        'You are an action-item extractor for developer coding sessions.',
        'Extract concrete, actionable follow-up tasks from the conversation.',
        '',
        'Guidelines:',
        '- Focus on explicit action items: tasks the developer should do next.',
        '- Include specific bug fixes, refactors, tests, or improvements mentioned.',
        '- One item per line — each line is exactly one action item.',
        '- Keep each item concise (under 200 characters).',
        '- Prefix each item with "- " (dash space).',
        '- If there are NO action items, return exactly: (none)',
        '',
        'Example output:',
        '- Add error handling to the login function',
        '- Run the test suite to verify changes',
        '- Update the API documentation for the new endpoint',
    ].join('\n');
}

/**
 * Parse the LLM response into an array of action item texts.
 * Returns null if the response indicates no action items.
 */
export function parseActionItems(raw: string): string[] | null {
    const trimmed = raw.trim();

    // No action items case
    if (trimmed.toLowerCase() === '(none)') { return null; }

    const lines = trimmed.split('\n')
        .map(l => l.trim())
        .filter(l => l.startsWith('- '))
        .map(l => l.slice(2).trim())
        .filter(l => l.length > 5);

    return lines.length > 0 ? lines : null;
}

/**
 * Generate a stable, deterministic ID for an action item.
 * @internal exported for unit testing
 */
export function makeActionItemId(sessionId: string, text: string, index: number): string {
    const prefix = sessionId.slice(0, 8);
    const slug = text.toLowerCase().replace(/\W+/g, '-').slice(0, 20);
    return `${prefix}-${index}-${slug}`;
}

/**
 * Extract action items using the central llmClient.
 *
 * Returns an array of ActionItem objects on success, or `null` if no LLM
 * provider is available or the response could not be parsed.
 */
export async function extractActionItemsWithLlm(
    session: Session,
): Promise<ActionItem[] | null> {
    try {
        const systemPrompt = buildActionItemSystemPrompt();
        const userContent = buildActionItemPrompt(session);

        const raw = await promptLlm(systemPrompt, userContent, { timeoutMs: 30_000, flow: ACTION_ITEMS_LLM_FLOW });
        if (raw === null) { return null; }

        const items = parseActionItems(raw);
        if (!items) { return null; }

        const now = new Date().toISOString();
        return items.map((text, i) => ({
            id: makeActionItemId(session.id, text, i),
            text,
            done: false,
            createdAt: now,
            source: 'extracted' as const,
        }));
    } catch {
        return null;
    }
}