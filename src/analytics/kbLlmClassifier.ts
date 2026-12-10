// src/analytics/kbLlmClassifier.ts
// Feature 23 — LLM-based KB entry classification.
// Uses the central llmClient (VS Code LM API → Cursor CLI) to freely generate
// category labels from session content. Falls back gracefully when unavailable.

import type { Session } from '../types/index';
import type { KbEntry } from '../types/kb';
import { createLogger } from '../utils/logger';
import { askFreeModel } from './freeModel';

const log = createLogger().withContext('KB-LLM');

// Re-exported: tests and callers classify provider errors with this helper.
export { isRateLimitedError } from './freeModel';

/** Per-request budget for a classification/refinement prompt. */
const KB_LLM_TIMEOUT_MS = 30_000;

// ── Prompt building ─────────────────────────────────────────────────────────

/**
 * Maximum characters for the conversation portion of the classification prompt.
 * ~6000 token budget (1 token ≈ 4 chars for English), safe for all Copilot models.
 * Older messages are dropped first when the limit is exceeded.
 */
const MAX_CONVERSATION_CHARS = 24_000;

/**
 * Build the full user message for the classification request.
 *
 * Instructions are embedded INLINE (not as systemPrompt) because not all
 * Copilot LM models consistently honor the `systemPrompt` request option.
 * Embedding them in the user message guarantees the model sees them.
 *
 * The prompt asks for both the TOP-LEVEL folder (general topic) and the
 * SECOND-LEVEL folder (particular subject) in a single pass. The LLM
 * returns both at once since it already reads the full conversation.
 *
 * Response format: "TopLevel|SecondLevel" on a single line.
 */
export function buildClassificationPrompt(session: Session, levels: 2 | 3 = 2): string {
    const depth = levels === 3 ? 3 : 2;
    const intro = [
        'You are a session categorizer for a software developer\'s chat history.',
        `Read the conversation below and classify it into a ${depth}-level folder structure.`,
        '',
        `I use a ${depth}-level folder structure:`,
        '  - Top-level folders capture the general topic (e.g. "Git", "Bugs", "Testing").',
        '  - Second-level folders capture the particular subject within that topic',
        '    (e.g. "Branch Management" under "Git", "UI Crash" under "Bugs").',
        ...(depth === 3 ? [
            '  - Third-level folders capture a narrower aspect of that subject',
            '    (e.g. "Merge Conflicts" under "Git|Branch Management").',
        ] : []),
        '',
        'Since all chats are about software development, think in terms of both:',
        '  - **Technology/tool** categories: "Git", "Docker", "React", "Python", "Vs Code", "CSS", "API", "Database", "Deployment"',
        '  - **Activity/concept** categories: "Bugs" (problems, fixes, errors), "Testing" (test setup, fixes, additions),',
        '    "Architecture" (plans, design decisions, brainstorming), "Refactoring" (code restructuring, cleanup),',
        '    "Features" (planned features, intents, new capabilities), "Best Practices" (recommendations, patterns, conventions)',
        '',
        'Examples:',
        ...(depth === 3 ? [
            '- Git branch management, resolving conflicts → "Git|Branch Management|Merge Conflicts"',
            '- Git branch cleanup → "Git|Branch Management|Cleanup"',
            '- Fixing a UI crash → "Bugs|UI Crash|Rendering"',
            '- Test fixture setup → "Testing|Fixture Setup"',
            '- Restructuring a module → "Refactoring|Module Restructure|Split Files"',
        ] : [
            '- Git branch management → "Git|Branch Management"',
            '- Fixing a UI crash → "Bugs|UI Crash"',
            '- Test fixture setup → "Testing|Fixture Setup"',
            '- Restructuring a module → "Refactoring|Module Restructure"',
        ]),
        '- Planning a new MCP server → "Features|MCP Server"',
        '- Coding conventions discussion → "Best Practices|Coding Conventions"',
        '- Database schema design → "Architecture|Schema Design"',
        '- Docker container config → "Docker|Container Config"',
        '- Deployment pipeline → "Deployment|Pipeline Setup"',
        '- Python debugging session → "Python|Debugging"',
        '',
        'Rules:',
        '- Return ONLY one line — no commentary, no markdown, no punctuation.',
        depth === 3
            ? '- Format: TopLevel|SecondLevel|ThirdLevel (separated by pipe characters).'
            : '- Format: TopLevel|SecondLevel (separated by a pipe character).',
        depth === 3
            ? '- Use 1-2 words for TopLevel, 1-3 words for SecondLevel and ThirdLevel, Title Case.'
            : '- Use 1-2 words for TopLevel, 1-3 words for SecondLevel, Title Case.',
        '- Keep TopLevel BROAD — it should group multiple related chats together.',
        '- Make SecondLevel SPECIFIC — it distinguishes this chat from others in the same folder.',
        ...(depth === 3 ? [
            '- ThirdLevel is OPTIONAL: omit it when the chat has no narrower aspect',
            '  (return "TopLevel|SecondLevel" in that case).',
        ] : []),
        '- Use "Other" as TopLevel ONLY if the session truly does not fit any recognizable',
        '  software development topic.',
        '- Do NOT default to "Other" for sessions about bugs, testing, architecture,',
        '  refactoring, features, or best practices — those are valid top-level categories.',
        depth === 3
            ? '- If unsure about the lower levels, return fewer of them.'
            : '- If unsure about the second level, return just "TopLevel" without a pipe.',
        '',
        '=== CONVERSATION ===',
        `Session title: ${session.title}`,
        '',
    ].join('\n');

    // Build conversation messages newest-first, stop when we exceed the budget.
    let conversation = '';
    const reversed = [...session.messages].reverse();

    for (const msg of reversed) {
        const block = `[${msg.role.toUpperCase()}]\n${msg.content}\n\n`;
        if (conversation.length + block.length > MAX_CONVERSATION_CHARS) {
            const remaining = MAX_CONVERSATION_CHARS - conversation.length;
            if (remaining > 50) {
                conversation =
                    `[${msg.role.toUpperCase()}]\n${msg.content.slice(0, remaining - 12)}...[truncated]\n\n` +
                    conversation;
            }
            break;
        }
        conversation = block + conversation;
    }

    return intro + conversation;
}

export function buildSystemPrompt(): string {
    // Kept for backwards compatibility with tests, but no longer used in the API call.
    return [
        'You are a session categorizer for a software developer\'s chat history.',
        'Read the conversation and identify the broad subject area it deals with.',
        '',
        'I use a 2-level folder structure:',
        '  - Top-level folders capture the general topic (e.g. "Git", "Bugs", "Testing").',
        '  - Second-level folders capture the particular subject within that topic.',
        '',
        'Your task: give me the TOP-LEVEL folder name for this chat.',
        '',
        'Since all chats are about software development, think in terms of both:',
        '  - Technology/tool categories: "Git", "Docker", "React", "Python", "Vs Code", "CSS", "API", "Database", "Deployment"',
        '  - Activity/concept categories: "Bugs", "Testing", "Architecture", "Refactoring", "Features", "Best Practices"',
        '',
        'Rules:',
        '- Return ONLY the folder name — no commentary, no markdown, no punctuation.',
        '- Use 1-2 words, Title Case.',
        '- Keep it BROAD — it should group multiple related chats together.',
        '- Use "Other" ONLY if the session truly does not fit any recognizable software development topic.',
        '- Do NOT default to "Other" for sessions about bugs, testing, architecture, refactoring,',
        '  features, or best practices — those are valid top-level categories.',
    ].join('\n');
}

// ── Response parsing ────────────────────────────────────────────────────────

/** Minimum sanity checks for LLM output — prompt handles the rest. */
const REJECT_PATTERNS = [
    /^```/,         // code fence
    /^#\s/,         // single # heading (e.g. "# Summary of Updates", "# Changelog")
    /^##+\s/,       // markdown heading (## or more)
    /^\*\*/,       // bold markdown
    /^\* /,        // unordered list item
    /^\- /,        // unordered list item
    /^`/,           // backtick-wrapped text
    /^\/\//,        // code comment (// ...)
    /^\[/m,         // markdown link, image, or task marker ([X], [![...)
    /^\d+[.\)]\s/, // numbered list (1. or 1))
    /^\p{So}/u, // emoji/symbol prefix (e.g. "✅ COMPLETED") — Unicode "Symbol, other"
    /^graph\s+\w+[:;{]/i, // Mermaid diagram syntax (e.g. "graph TD;")
    /^sequenceDiagram/i,   // Mermaid sequence diagram keyword
    /^(let|const|var)\s/,  // JS/TS variable declaration (e.g. "let showTimer = null;")
    /^function\s/,         // JS/TS function declaration
    /^if\s*\(/,            // JS/TS if statement
    /^yes\s/i,      // conversational response
    /^no\s/i,       // conversational response
    /^sorry/i,      // refusal
    /^i can'?t/i,   // refusal
];

export interface ParsedClassification {
    folder: string;
    subtype: string | null;
    /** Third-level label — only populated when the caller asked for 3 levels. */
    subSubtype: string | null;
}

/**
 * Parse the model's one-line answer.
 *
 * @param levels How many labels the request asked for. With `levels === 2` the
 *               third component is ignored and `subSubtype` is always `null`.
 */
export function parseClassification(raw: string, levels: 2 | 3 = 2): ParsedClassification | null {
    let cleaned = raw.trim();

    // Strip markdown code fences
    const FENCE_PATTERN = /^```(?:\w+)?\n?([\s\S]*?)\n?```$/;
    const fenceMatch = cleaned.match(FENCE_PATTERN);
    if (fenceMatch) {
        cleaned = fenceMatch[1].trim();
    } else if (/^```(?:\w+)?/.test(cleaned)) {
        cleaned = cleaned.replace(/^```(?:\w+)?\n?/, '').replace(/```$/, '').trim();
    }

    // Take the first line
    const firstLine = cleaned.split('\n')[0].trim();

    // Empty or explicit no-topic markers
    if (!firstLine || firstLine === '(none)' || firstLine === 'Other' || firstLine === 'other') {
        return null;
    }

    // Try pipe-delimited format: "TopLevel|SecondLevel[|ThirdLevel]"
    const pipeIndex = firstLine.indexOf('|');
    if (pipeIndex > 0) {
        const parts = firstLine.split('|').map(p => p.trim());
        const topLevel = parts[0] ?? '';
        const secondLevel = normalizeLevel(parts[1]);
        const thirdLevel = levels === 3 ? normalizeLevel(parts[2]) : null;
        if (topLevel && topLevel !== 'Other' && topLevel !== 'other' && topLevel !== '(none)') {
            return {
                folder: topLevel,
                subtype: secondLevel,
                // A third label identical to the second adds no structure.
                subSubtype: thirdLevel && thirdLevel !== secondLevel ? thirdLevel : null,
            };
        }
        return null;
    }

    // No pipe — treat entire response as top-level folder (backward compat)
    if (!cleaned || cleaned === '(none)' || cleaned === 'Other' || cleaned === 'other') {
        return null;
    }

    const wordCount = firstLine.split(/\s+/).length;
    if (wordCount > 3) {
        return null;
    }

    for (const pattern of REJECT_PATTERNS) {
        if (pattern.test(firstLine)) {
            return null;
        }
    }

    return { folder: firstLine, subtype: null, subSubtype: null };
}

/** Normalises a level label: blanks, "General" and placeholder markers mean "no label". */
function normalizeLevel(raw: string | undefined): string | null {
    const value = (raw ?? '').trim();
    if (!value) { return null; }
    if (/^(general|none|n\/a|other)$/i.test(value)) { return null; }
    return value;
}

// ── Category refinement (2nd pass) ────────────────────────────────────────

/**
 * Build the prompt for refining and deduplicating the raw 1st-pass category labels.
 * The LLM sees all labels at once and merges variants (e.g. "Git Pull" + "Git Push" → "Git"),
 * subsumptions (e.g. "Error Handling" ⊂ "Debugging"), and exact duplicates.
 */
export function buildRefinePrompt(labels: string[]): string {
    return [
        'You are a category refinement expert. Below is the complete list of category',
        'labels assigned to individual chat sessions. Your job is to merge/refine them',
        'so that:',
        '',
        '- **Variants** of the same topic are merged (e.g. "Git Pull" and "Git Push" → "Git")',
        '- **Sub-categories** that belong under a broader category are merged upward',
        '  (e.g. "Error Handling" under "Debugging")',
        '- **Typos / near-duplicates** are collapsed into one canonical label',
        '- Labels that are **already unique and self-consistent** are kept as-is',
        '',
        'Rules:',
        '- Return ONLY a JSON object — no commentary, no markdown fences.',
        '- The output is a mapping: each **input label** → **refined label**.',
        '- Every input label must appear as a key in the output.',
        '- If a label is already fine as-is, map it to itself.',
        '- Refined labels should be Title Case, 1-3 words, broad enough to cover variants.',
        '- Do NOT create more than 20 distinct refined labels.',
        '- If unsure, keep labels as-is rather than over-merging.',
        '',
        'Example:',
        'Input: ["Git Pull", "Git Push", "Error Handling", "Debugging Strategy", "Docker", "Docker Compose"]',
        'Output: {"Git Pull":"Git","Git Push":"Git","Error Handling":"Debugging","Debugging Strategy":"Debugging","Docker":"Docker","Docker Compose":"Docker"}',
        '',
        '=== LABELS TO REFINE ===',
        labels.map(l => `- "${l}"`).join('\n'),
    ].join('\n');
}

/**
 * Parse the JSON response from the refinement pass.
 * Returns a Map<inputLabel, refinedLabel> or null on failure.
 */
export function parseRefineResponse(raw: string): Map<string, string> | null {
    const cleaned = raw.trim();
    const FENCE_PATTERN = /^```(?:json)?\s*\n?([\s\S]*?)\n?\s*```$/;
    const fenceMatch = cleaned.match(FENCE_PATTERN);
    const jsonStr = fenceMatch ? fenceMatch[1].trim() : cleaned;

    // Reject if the output is too large (>50 entries) — likely an LLM artifact
    try {
        const parsed = JSON.parse(jsonStr);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { return null; }

        const keys = Object.keys(parsed);
        if (keys.length > 50) { return null; }

        const result = new Map<string, string>();
        for (const [input, refined] of Object.entries(parsed)) {
            if (typeof refined === 'string' && refined.trim()) {
                result.set(input, refined.trim());
            }
        }
        return result.size > 0 ? result : null;
    } catch {
        return null;
    }
}

/** Log label for the knowledge-base classification flow (see `LlmCompletionOptions.flow`). */
export const KB_LLM_FLOW = 'KB-LLM';

/**
 * Refine raw 1st-pass category labels by asking the LLM to merge similar labels,
 * collapse variants, and subsume narrow categories into broader ones.
 *
 * This is the **2nd pass** of the 3-pass pipeline:
 *   1. classifySessionWithLlm — per-session free-form label
 *   2. refineCategories — merge/deduplicate across all labels
 *   3. refineSubtypes — consolidate subtypes per parent category
 *
 * @param flow Which feature is asking (default: the knowledge base). The reader
 *             of the output channel needs it: the same refinement prompt is
 *             reused by the automatic history classifier.
 *
 * Returns a Map<originalLabel, refinedLabel> or `null` on failure.
 */
export async function refineCategories(
    labels: string[],
    flow: string = KB_LLM_FLOW,
): Promise<Map<string, string> | null> {
    if (labels.length < 2) { return null; }

    const unique = [...new Set(labels)];
    if (unique.length < 2) { return null; }

    const parsed = await askFreeModel({
        userContent: buildRefinePrompt(unique),
        timeoutMs: KB_LLM_TIMEOUT_MS,
        transform: parseRefineResponse,
        flow,
        // An unparseable answer is worth another ask — this is the same retry
        // budget rate-limited calls get, owned by the shared component.
        retryRejectedAnswers: true,
    });

    if (!parsed) {
        log.debug(`Category refinement unavailable — keeping ${unique.length} labels as-is`);
        return null;
    }

    log.info(`Refined ${unique.length} unique labels → ${new Set(parsed.values()).size} canonical labels`);
    return parsed;
}

// ── Subtype refinement (3rd pass) ─────────────────────────────────────────

/**
 * Build the prompt for refining second-level (subtype) labels within a parent category.
 * Shows all entries under one parent with their titles, summaries, and current subtypes,
 * asking the LLM to consolidate into broader, reusable labels.
 */
export function buildSubtypeRefinePrompt(
    parentType: string,
    childEntries: { title: string; summary: string; subtype?: string | null | undefined }[],
): string {
    const entryBlock = childEntries.map((e, i) =>
        [
            `Entry ${i + 1}:`,
            `  Title:   ${e.title}`,
            `  Summary: ${e.summary.slice(0, 300)}`,
            `  Current: ${e.subtype ?? '(none)'}`,
        ].join('\n'),
    ).join('\n\n');

    return [
        'You are a label consolidator. Below are entries under the parent category',
        `"${parentType}". Each entry has a title, summary, and current second-level label.`,
        'Your job is to consolidate these fine-grained second-level labels into broader,',
        'reusable labels that can group multiple entries together.',
        '',
        'Rules:',
        '- Return ONLY a JSON object — no commentary, no markdown fences.',
        '- Each key is a CURRENT second-level label (exactly as shown).',
        '- Each value is the CONSOLIDATED label you want to map it to.',
        '- Merge similar labels under the same consolidated name.',
        '- Use Title Case for consolidated labels, 1-3 words.',
        '- If a label is already good, map it to itself.',
        '- Use "General" for entries that lack a specific second-level focus.',
        '',
        'Example:',
        'Input entries with labels: ["Git Pull", "Git Push", "Error Handling", "Debugging Strategy", "Docker", "Docker Compose"]',
        'Output: {"Git Pull":"Git","Git Push":"Git","Error Handling":"Debugging","Debugging Strategy":"Debugging","Docker":"Docker","Docker Compose":"Docker"}',
        '',
        '=== ENTRIES UNDER "' + parentType + '" ===',
        entryBlock,
    ].join('\n');
}

/**
 * Parse the JSON response from the subtype refinement pass.
 * Returns a Map<currentSubtypeOrNull, refinedSubtype> or null on failure.
 */
export function parseSubtypeRefineResponse(raw: string): Map<string, string> | null {
    const cleaned = raw.trim();
    const FENCE_PATTERN = /^```(?:json)?\s*\n?([\s\S]*?)\n?\s*```$/;
    const fenceMatch = cleaned.match(FENCE_PATTERN);
    const jsonStr = fenceMatch ? fenceMatch[1].trim() : cleaned;

    try {
        const parsed = JSON.parse(jsonStr);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { return null; }

        const result = new Map<string, string>();
        for (const [current, refined] of Object.entries(parsed)) {
            if (typeof refined === 'string' && refined.trim()) {
                result.set(current, refined.trim());
            }
        }
        return result.size > 0 ? result : null;
    } catch {
        return null;
    }
}

/**
 * Refine second-level (subtype) labels across all entries.
 *
 * For each parent category, asks the LLM to consolidate fine-grained per-session
 * subtypes into broader reusable labels — the true 3rd pass of the pipeline:
 *   1. classifySessionWithLlm — per-session free-form label + subtype
 *   2. refineCategories — merge/deduplicate top-level labels
 *   3. refineSubtypes — consolidate subtypes per parent category
 *
 * Returns a Map<currentSubtypeOrNull, refinedSubtype> or `null` on failure.
 */
export async function refineSubtypes(
    entries: KbEntry[],
    flow: string = KB_LLM_FLOW,
): Promise<Map<string, string> | null> {
    // Group entries by parent type
    const byParent = new Map<string, KbEntry[]>();
    for (const entry of entries) {
        const arr = byParent.get(entry.type);
        if (arr) { arr.push(entry); } else { byParent.set(entry.type, [entry]); }
    }

    const allMappings = new Map<string, string>();

    for (const [parentType, parentEntries] of byParent) {
        // Skip parents with too few entries — no consolidation needed
        if (parentEntries.length < 2) { continue; }

        const parsed = await askFreeModel({
            userContent: buildSubtypeRefinePrompt(parentType, parentEntries),
            timeoutMs: KB_LLM_TIMEOUT_MS,
            transform: parseSubtypeRefineResponse,
            flow,
            retryRejectedAnswers: true,
        });

        if (!parsed) {
            log.debug(`Skipped subtype refinement for "${parentType}" — LLM unavailable`);
            continue;
        }

        // Merge per-parent mappings into the global map
        for (const [current, refined] of parsed) {
            allMappings.set(current, refined);
        }
        log.info(
            `Refined ${parentEntries.length} subtypes under "${parentType}" → ` +
            `${new Set(parsed.values()).size} distinct labels`,
        );
    }

    return allMappings.size > 0 ? allMappings : null;
}

// ── Session classification (1st pass) ─────────────────────────────────────

/**
 * Classify a session into a folder structure using a free model.
 *
 * The LLM generates the TOP-LEVEL folder (general topic) and the SECOND-LEVEL
 * folder (particular subject) from the conversation content — plus a
 * THIRD-LEVEL folder when `levels === 3` (used by the automatic history
 * classifier; the knowledge base asks for two levels).
 *
 * Returns `{ folder, subtype, subSubtype }` on success, or `null` if no provider
 * is available or the response could not be parsed.
 */
export async function classifySessionWithLlm(
    session: Session,
    levels: 2 | 3 = 2,
    flow: string = KB_LLM_FLOW,
): Promise<ParsedClassification | null> {
    const raw = await askFreeModel({
        userContent: buildClassificationPrompt(session, levels),
        timeoutMs: KB_LLM_TIMEOUT_MS,
        flow,
    });

    if (raw === null) {
        log.debug(`No response from any LLM provider for ${session.id} — falling back to embedding`);
        return null;
    }

    const parsed = parseClassification(raw, levels);
    if (parsed === null) {
        // Distinguish expected refusals/empty responses from genuine misbehavior
        const trimmed = raw.trim().toLowerCase();
        const isExpectedRefusal =
            !trimmed ||
            trimmed === '(none)' ||
            trimmed === 'other' ||
            /^sorry/i.test(trimmed) ||
            /^i can'?t/i.test(trimmed);
        if (isExpectedRefusal) {
            log.debug(`LLM returned expected refusal/empty for ${session.id} — falling back to embedding`);
        } else {
            log.warn(`LLM returned unparseable output for ${session.id}: "${raw.slice(0, 100)}" — falling back to embedding`);
        }
        return null;
    }

    const label = parsed.subSubtype
        ? `${parsed.folder}|${parsed.subtype}|${parsed.subSubtype}`
        : `${parsed.folder}|${parsed.subtype}`;
    log.info(`Classified ${session.id} as "${label}"`);
    return parsed;
}