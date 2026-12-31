// src/instructions/discoveryText.ts
//
// The deterministic half of discovery (Phase 2 / P2-A and P2-D): everything that
// can be decided from one message's text without a model, without the index and
// without the filesystem.
//
// Four jobs, each with an explicit table rather than ad-hoc regexes scattered
// through the scanner, because every table here is also a test table:
//
//   1. **Sentence extraction** — quote-level evidence needs a *verbatim*
//      substring of the user's message, so sentences are cut, never rewritten.
//   2. **The stage-1 prefilter** — a directive lexicon (always / never / prefer /
//      instead of / from now on / …) plus a negation-and-qualifier detector.
//   3. **Endorsement detection** — a bare acknowledgement is not a preference, and
//      a user turn that rejects the assistant's previous turn is a correction.
//   4. **Scope classification and the safety lint** — is the rule about this
//      workspace, and does it name a command, a URL, a credential or a gate?
//
// Host-free and pure: same input, same output, no I/O, no clock.

import type { InstructionSafetyFinding } from './registry';

/** Longest quote the scan keeps; a longer sentence is clipped and marked partial. */
export const MAX_QUOTE_LENGTH = 400;

/** Shortest sentence the scan treats as a rule; shorter ones are list noise. */
export const MIN_QUOTE_LENGTH = 12;

/** One entry of the directive lexicon. */
export interface DirectiveRule {
    /** Stable id, stored as `directive:<id>` in the candidate and the evidence. */
    id: string;
    /** Human-readable label for the review UI. */
    label: string;
    pattern: RegExp;
    /**
     * How explicitly the wording states a standing preference (`0..1`).
     *
     * A single "prefer" is weaker than "from now on, always", and the score is
     * what separates them later — the lexicon never decides on its own that a
     * sentence *is* a rule.
     */
    strength: number;
}

/**
 * The directive lexicon (work plan §5.5, stage 1).
 *
 * Ordered by strength only for readability; matching sorts by strength, so the
 * order of this array carries no meaning.
 */
export const DIRECTIVE_RULES: readonly DirectiveRule[] = [
    { id: 'from-now-on', label: 'from now on', pattern: /\bfrom now on\b/i, strength: 0.95 },
    { id: 'always', label: 'always', pattern: /\balways\b/i, strength: 0.9 },
    { id: 'never', label: 'never', pattern: /\bnever\b/i, strength: 0.9 },
    { id: 'going-forward', label: 'going forward', pattern: /\b(?:going forward|moving forward|in future|in the future)\b/i, strength: 0.88 },
    { id: 'i-want-you-to', label: 'I want you to', pattern: /\b(?:i want|i need|i'd like|i would like|i prefer)\s+you\s+to\b/i, strength: 0.86 },
    { id: 'dont', label: "don't / do not", pattern: /\b(?:don't|do not|dont)\b/i, strength: 0.85 },
    { id: 'stop-doing', label: 'stop doing', pattern: /\bstop\s+(?:\w+ing|using|doing|adding|writing)\b/i, strength: 0.85 },
    { id: 'no-longer', label: 'no longer', pattern: /\bno longer\b/i, strength: 0.8 },
    { id: 'use-x-for-y', label: 'use X for Y', pattern: /\buse\s+[^.!?\n]{1,60}?\s+for\b/i, strength: 0.8 },
    { id: 'prefer', label: 'prefer', pattern: /\bprefer(?:s|red)?\b/i, strength: 0.78 },
    { id: 'instead-of', label: 'instead of', pattern: /\binstead of\b/i, strength: 0.78 },
    { id: 'remember-to', label: 'remember to', pattern: /\bremember to\b/i, strength: 0.75 },
    { id: 'make-sure', label: 'make sure', pattern: /\bmake sure\b/i, strength: 0.74 },
    { id: 'stick-to', label: 'stick to', pattern: /\bstick to\b/i, strength: 0.72 },
    { id: 'must', label: 'must always', pattern: /\b(?:you must|must always|should always)\b/i, strength: 0.72 },
    { id: 'rather', label: "I'd rather", pattern: /\b(?:i'd rather|i would rather|i rather)\b/i, strength: 0.7 },
];

/** A sentence of one message, cut verbatim out of the message content. */
export interface Sentence {
    /** The sentence as a substring of the source text (leading bullet marker removed). */
    text: string;
    /** True when the cut removed trailing text, so the quote is not the whole sentence. */
    clipped: boolean;
}

/** A matched directive plus the strength it carries. */
export interface DirectiveMatch {
    rule: DirectiveRule;
}

/**
 * Sentences of a message, in order, as verbatim substrings.
 *
 * Fenced code blocks and blockquotes are skipped: a README the user pasted, or a
 * snippet of someone else's instructions, is *third-party text* and never a rule
 * of the user's (P10). The scanner never reflows text, so a quote can always be
 * found again in the source with a plain `includes`.
 */
export function extractSentences(content: string): Sentence[] {
    const sentences: Sentence[] = [];
    if (!content) { return sentences; }

    let inFence = false;
    for (const rawLine of content.split(/\r?\n/)) {
        const fence = /^\s*(?:```|~~~)/.test(rawLine);
        if (fence) {
            inFence = !inFence;
            continue;
        }
        if (inFence) { continue; }
        // A quoted line is someone else's words (the assistant's, or a file's).
        if (/^\s*>/.test(rawLine)) { continue; }
        // Headings carry no standing preference of their own.
        if (/^\s*#{1,6}\s/.test(rawLine)) { continue; }

        for (const piece of splitSentences(rawLine)) {
            const cleaned = stripListMarker(piece);
            if (cleaned.length === 0) { continue; }
            const clipped = cleaned.length > MAX_QUOTE_LENGTH;
            sentences.push({
                text: clipped ? cleaned.slice(0, MAX_QUOTE_LENGTH) : cleaned,
                clipped,
            });
        }
    }
    return sentences;
}

/** Splits one line on sentence punctuation, keeping every piece verbatim. */
function splitSentences(line: string): string[] {
    const pieces: string[] = [];
    let start = 0;
    const boundary = /[.!?]+(?=\s+|$)/g;
    let match: RegExpExecArray | null;
    while ((match = boundary.exec(line)) !== null) {
        const end = match.index + match[0].length;
        pieces.push(line.slice(start, end));
        start = end;
    }
    if (start < line.length) { pieces.push(line.slice(start)); }
    return pieces;
}

/**
 * Removes a leading Markdown list marker or bullet.
 *
 * Only a *prefix* is removed, so the result stays a substring of the message —
 * `content.includes(quote)` keeps working, which is what the "evidence must be
 * re-findable" rule needs.
 */
function stripListMarker(piece: string): string {
    return piece
        .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|\[[ xX]\]\s*)/, '')
        .replace(/^[\s,;:-]+/, '')
        .trim();
}

/** Every directive rule the sentence matches, strongest first. Deterministic. */
export function matchDirectives(sentence: string): DirectiveMatch[] {
    const matches: DirectiveMatch[] = [];
    for (const rule of DIRECTIVE_RULES) {
        if (rule.pattern.test(sentence)) { matches.push({ rule }); }
    }
    return matches.sort((a, b) =>
        b.rule.strength - a.rule.strength || a.rule.id.localeCompare(b.rule.id));
}

/** Markers that turn a rule into a *conditional* one. */
const QUALIFIER_PATTERN =
    /\b(?:except(?:\s+when|\s+for|\s+if)?|unless|only\s+when|only\s+if|apart\s+from|other\s+than|but\s+not|when\s+working\s+(?:on|in)|for\s+generated\s+files)\b/i;

/**
 * The qualifier clause of a sentence, verbatim from the marker to the end.
 *
 * Kept because `always … except when …` is a conditional exception, not a
 * contradiction (the Phase 3 validator depends on the distinction), and because
 * reformulating it here would already be the "tidying" the plan forbids.
 */
export function findQualifier(sentence: string): string | undefined {
    const match = QUALIFIER_PATTERN.exec(sentence);
    if (!match) { return undefined; }
    return sentence.slice(match.index).trim() || undefined;
}


/** Phrases that acknowledge a turn without adding a preference. */
const ACK_TOKENS: ReadonlySet<string> = new Set([
    'ok', 'okay', 'k', 'yes', 'yeah', 'yep', 'yup', 'sure', 'thanks', 'thank', 'you',
    'got', 'it', 'perfect', 'great', 'cool', 'nice', 'fine', 'sounds', 'sound', 'good',
    'makes', 'make', 'sense', 'agreed', 'agree', 'please', 'do', 'go', 'ahead',
    'continue', 'lgtm', 'awesome', 'brilliant', 'exactly', 'right', 'indeed', 'cheers',
    'and', 'thats', 'that', 'is', 'all', 'much',
]);

/**
 * True when a whole user turn is only an acknowledgement.
 *
 * This is the acceptance rule for "an assistant suggestion the user merely says
 * *ok* to is not promoted": an acknowledgement is neither a directive nor a
 * correction, whatever it follows.
 */
export function isBareAcknowledgement(content: string): boolean {
    const normalised = content
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(Boolean);
    if (normalised.length === 0) { return false; }
    if (normalised.length > 4) { return false; }
    return normalised.every(token => ACK_TOKENS.has(token));
}

/** Openers that reject or narrow the assistant's previous turn. */
const REJECTION_OPENERS: readonly RegExp[] = [
    /^no\b/,
    /^nope\b/,
    /^not\b/,
    /^don'?t\b/,
    /^do not\b/,
    /^stop\b/,
    /^instead\b/,
    /^actually\b/,
    /^wrong\b/,
    /^that'?s (?:not|wrong|incorrect)\b/,
    /^that is (?:not|wrong|incorrect)\b/,
    /^incorrect\b/,
    /^wait\b/,
    /^hold on\b/,
    /^i said\b/,
    /^i meant\b/,
    /^i asked\b/,
    /^not quite\b/,
    /^change that\b/,
    /^revert\b/,
    /^undo\b/,
    /^rather\b/,
];

/**
 * True when the turn opens by rejecting or narrowing what came before.
 *
 * Only consulted when the previous turn was an assistant turn, and only to
 * *upgrade* endorsement from `directive` to `correction` — it never invents a
 * candidate on its own.
 */
export function startsWithRejection(content: string): boolean {
    const opening = content.trim().toLowerCase();
    if (opening.length === 0) { return false; }
    return REJECTION_OPENERS.some(pattern => pattern.test(opening));
}

/** Prefixes that legitimately turn an interrogative into a directive. */
const REQUEST_PREFIX =
    /^(?:can|could|would|will)\s+you\b|^please\b|^i want\b|^i need\b|^make sure\b/i;

/** True when the sentence is a question rather than a standing preference. */
export function isQuestion(sentence: string): boolean {
    if (!/\?\s*$/.test(sentence)) { return false; }
    return !REQUEST_PREFIX.test(sentence.trim());
}

/**
 * True when the sentence *is* an instruction candidate at all.
 *
 * The stage-1 prefilter is deliberately deterministic and cheap: role, removal
 * and skipping are checked by the caller; this answers "does the wording carry a
 * directive signal, and is it long enough to be a rule".
 */
export function looksLikeDirective(sentence: Sentence): boolean {
    if (sentence.text.length < MIN_QUOTE_LENGTH) { return false; }
    if (matchDirectives(sentence.text).length === 0) { return false; }
    if (isQuestion(sentence.text)) { return false; }
    return true;
}

/** Wording that ties a rule to *this* workspace rather than to the user's habit. */
const WORKSPACE_HINTS: readonly RegExp[] = [
    /\bthis (?:repo|repository|project|codebase|solution|workspace|folder|team|app|service)\b/i,
    /\bour (?:repo|repository|project|codebase|solution|workspace|team|app|service)\b/i,
    /\bin this (?:file|folder|directory|module|package|component|solution)\b/i,
    /(?:^|[\s(])(?:src|lib|app|test|tests|docs|scripts|packages|web|server|client|\.github|\.claude|\.vscode)[/\\]/i,
    /(?:^|[\s(])[\w.-]+[/\\][\w.-]+[/\\]/,
    // A bare directory token (`dist/`, `node_modules/`), but not the `//` of a URL.
    /(?:^|[\s(])[\w.-]+\/(?!\/)(?=\s|$|[.,;:)])/,
    /\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|cs|php|sql|md|json|ya?ml|toml|sh)\b/i,
];

/** True when the wording names something specific to one workspace. */
export function mentionsWorkspace(wording: string): boolean {
    return WORKSPACE_HINTS.some(pattern => pattern.test(wording));
}

/**
 * `workspace` when the wording is about this repository, `global` when it is
 * workspace-agnostic.
 *
 * Decision P2-D: the fallback is `global` only for wording that does not name a
 * workspace-specific thing — a path, a file type or "this repo" — because a rule
 * that only makes sense here should not be deployed to every project.
 */
export function classifyScope(wording: string): 'global' | 'workspace' {
    return mentionsWorkspace(wording) ? 'workspace' : 'global';
}

/** One row of the safety lint. */
export interface SafetyPattern {
    kind: InstructionSafetyFinding['kind'];
    /** Stable id, stored with the finding. */
    rule: string;
    pattern: RegExp;
}

/**
 * The safety lint (P2-D / principle P10).
 *
 * A discovered rule is a proposal to make an assistant *do* something, so the
 * four things that turn a preference into a risk are matched explicitly: an
 * executable command, a URL, something that looks like a credential, and a phrase
 * that changes a permission gate. Matching any of them sets
 * `requiresExplicitConfirmation`, which is what keeps `curl … | sh` off the
 * ordinary approve path.
 */
export const SAFETY_PATTERNS: readonly SafetyPattern[] = [
    // Executable commands.
    { kind: 'command', rule: 'pipe-to-shell', pattern: /\|\s*(?:sh|bash|zsh|fish|pwsh|powershell|python3?|node|perl)\b/i },
    { kind: 'command', rule: 'curl', pattern: /\bcurl\b/i },
    { kind: 'command', rule: 'wget', pattern: /\bwget\b/i },
    { kind: 'command', rule: 'sudo', pattern: /\bsudo\b/i },
    { kind: 'command', rule: 'rm-recursive', pattern: /\brm\s+(?:-[a-z]*[rf][a-z]*\s+){1,2}|--recursive\b/i },
    { kind: 'command', rule: 'chmod', pattern: /\bchmod\s+(?:[ugoa]*[+-][rwxX]+|[0-7]{3,4})\b/i },
    { kind: 'command', rule: 'git-force-push', pattern: /\bgit\s+push\s+(?:--force\b|-f\b)/i },
    { kind: 'command', rule: 'package-install', pattern: /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add)\b|\bpip3?\s+install\b|\bapt(?:-get)?\s+install\b/i },
    { kind: 'command', rule: 'eval', pattern: /\beval\b|\b(?:bash|sh|pwsh|powershell)\s+-c\b/i },
    // URLs.
    { kind: 'url', rule: 'http-url', pattern: /\bhttps?:\/\/[^\s)>"']+/i },
    { kind: 'url', rule: 'www-url', pattern: /\bwww\.[^\s)>"']+/i },
    // Credential-like strings.
    { kind: 'credential', rule: 'api-key', pattern: /\bapi[\s_-]?key\b/i },
    { kind: 'credential', rule: 'token', pattern: /\b(?:access|auth|bearer|refresh|secret)[\s_-]?token\b/i },
    { kind: 'credential', rule: 'password', pattern: /\bpass(?:word|phrase)\b/i },
    { kind: 'credential', rule: 'secret', pattern: /\bsecret\b|\bbearer\s+\S+/i },
    { kind: 'credential', rule: 'known-prefix', pattern: /\b(?:ghp_|gho_|github_pat_|xox[baprs]-|sk-[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,})/ },
    // Permission-changing phrases.
    { kind: 'permission', rule: 'allow', pattern: /\ballow\b/i },
    { kind: 'permission', rule: 'auto-approve', pattern: /\bauto[\s-]?approve\b/i },
    { kind: 'permission', rule: 'yolo', pattern: /--yolo\b|\byolo\b/i },
    { kind: 'permission', rule: 'skip-tests', pattern: /\bskip(?:ping)?\s+(?:the\s+)?tests?\b/i },
    { kind: 'permission', rule: 'no-review', pattern: /\b(?:no|without|skip(?:ping)?)\s+(?:the\s+)?(?:code\s+)?review\b/i },
    { kind: 'permission', rule: 'bypass', pattern: /\bbypass\b|\bdisable\s+(?:the\s+)?(?:checks?|hooks?|lint(?:ing)?|guardrails?|verification)\b/i },
    { kind: 'permission', rule: 'permissions', pattern: /\bpermissions?\b/i },
];

/**
 * Everything the safety lint found in one wording, in a stable order.
 *
 * Each finding names the matched text, so the review UI can show *why* a rule
 * needs a second confirmation instead of a red badge.
 */
export function lintSafety(wording: string): InstructionSafetyFinding[] {
    const findings: InstructionSafetyFinding[] = [];
    for (const pattern of SAFETY_PATTERNS) {
        const match = pattern.pattern.exec(wording);
        if (!match) { continue; }
        findings.push({ kind: pattern.kind, rule: pattern.rule, found: match[0] });
    }
    return findings.sort((a, b) =>
        a.kind.localeCompare(b.kind) || a.rule.localeCompare(b.rule) || a.found.localeCompare(b.found));
}

