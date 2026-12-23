// src/analytics/entityExtractor.ts
// Extracts structured entities from session content (Feature 19):
//   - File paths
//   - Function and class names
//   - Error messages and HTTP status codes
//   - Decision phrases
//   - Absolute URIs (http(s):// and www. links) — Feature 53
//   - Pull requests (PR URLs and `PR #123` mentions) — reader entity type "PRs"
//   - Semantic entities (frameworks, APIs, concepts, tools, languages) via LLM
//
// extractEntities() is a pure function — no I/O, fully unit-testable.
// extractEntitiesSmart() tries the LLM first, then falls back to the regex path.
// runEntityExtractionJob() (further down) performs background I/O via SidecarMetadataStore.

import { Session, ExtractedEntities, SessionMetadata } from '../types/index';
import { SidecarMetadataStore } from '../index/sidecarMetadataStore';
import { extractEntitiesWithLlm } from './entityLlmExtractor';
import { extractPullRequests, parseRepoHint } from './pullRequestExtractor';

/** Current version of the extractor — bump when extraction logic changes to invalidate caches. */
export const ENTITIES_VERSION = 5;

// ─── Regex patterns ───────────────────────────────────────────────────────────

const FILE_PATH_RE = /\b([\w.\-/\\]+\.(?:ts|js|mjs|cjs|tsx|jsx|py|go|rs|java|cs|cpp|c|h|rb|php|swift|kt|json|yaml|yml|toml|md|sh|bash|zsh|html|css|scss|sql|graphql|proto|xml|env|prisma))\b/g;

const FUNCTION_CLASS_RE = /\b(?:function|class|const|let|var|def|fn|func|method|async function|export function|export default function|export class|abstract class|interface)\s+([A-Za-z_]\w+)/g;

const BACKTICK_FUNC_RE = /`([A-Za-z_]\w+)\(\)`/g;

/**
 * Named exceptions — `TypeError: Cannot read …`, `JsonWebTokenError`,
 * `MyCustomException`. Bare `Error` / `Exception` are only matched when they
 * introduce a message (`Error: …`), so prose like "error handling" is ignored.
 */
const NAMED_ERROR_RE = /\b(?:[A-Za-z]\w*(?:Error|Exception)\b(?::\s*[^.;\n]{0,120})?|(?:Error|Exception):\s*[^.;\n]{0,120})/g;

/**
 * Well-known errno codes emitted by Node.js / the OS. This is deliberately an
 * allowlist: the old `E[A-Z_]{2,}` catch-all treated any uppercase word
 * starting with E (e.g. `ENTITIES`) as an error code.
 */
const ERRNO_CODES: readonly string[] = [
    'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EAGAIN', 'EBADF',
    'EBUSY', 'ECHILD', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EDEADLK',
    'EDOM', 'EDQUOT', 'EEXIST', 'EFAULT', 'EFBIG', 'EHOSTUNREACH', 'EINTR',
    'EINVAL', 'EIO', 'EISDIR', 'ELOOP', 'EMFILE', 'EMLINK', 'EMSGSIZE',
    'ENAMETOOLONG', 'ENETDOWN', 'ENETUNREACH', 'ENFILE', 'ENOBUFS', 'ENODATA',
    'ENODEV', 'ENOENT', 'ENOEXEC', 'ENOLCK', 'ENOLINK', 'ENOMEM', 'ENOMSG',
    'ENOPROTOOPT', 'ENOSPC', 'ENOSR', 'ENOSTR', 'ENOSYS', 'ENOTCONN',
    'ENOTDIR', 'ENOTEMPTY', 'ENOTFOUND', 'ENOTRECOVERABLE', 'ENOTSOCK',
    'ENOTSUP', 'ENOTTY', 'ENXIO', 'EOPNOTSUPP', 'EOVERFLOW', 'EOWNERDEAD',
    'EPERM', 'EPIPE', 'EPROTO', 'EPROTONOSUPPORT', 'ERANGE', 'EREMOTE',
    'EROFS', 'ESPIPE', 'ESRCH', 'ESTALE', 'ETIME', 'ETIMEDOUT', 'ETXTBSY',
    'EWOULDBLOCK', 'EXDEV',
];

/** Structured error codes: SQLite extended results, Node `ERR_*`, DNS `EAI_*`, errno. */
const ERROR_CODE_RE = new RegExp(
    String.raw`\b(?:SQLITE_[A-Z0-9_]+|ERR_[A-Z0-9_]+|EAI_[A-Z0-9_]+|(?:${ERRNO_CODES.join('|')}))\b`,
    'g',
);

/**
 * HTTP 4xx/5xx statuses. Requires the canonical reason phrase (or the word
 * "error"), so an arbitrary number such as "503 employees" is not an error.
 */
const HTTP_STATUS_RE = /\b(?:4\d\d|5\d\d)\s+(?:bad request|unauthorized|payment required|forbidden|not found|method not allowed|not acceptable|proxy authentication required|request timeout|conflict|gone|length required|precondition failed|payload too large|uri too long|unsupported media type|range not satisfiable|expectation failed|i'?m a teapot|unprocessable entity|too early|too many requests|request header fields too large|unavailable for legal reasons|internal server error|not implemented|bad gateway|service unavailable|gateway timeout|http version not supported|variant also negotiates|insufficient storage|loop detected|not extended|network authentication required|errors?)\b/gi;

const DECISION_RE = /\b(?:I\s+(?:decided|chose|will use|am going to|have decided|went with)|we\s+(?:chose|decided|will use|went with|are going to)|the\s+(?:approach|decision|plan|strategy|solution)\s+is|decided\s+to\s+use|going\s+with|sticking\s+with|opted\s+for)\s+.{0,80}/gi;

/**
 * Absolute URIs — `http(s)://…` links plus scheme-less `www.…` URLs.
 * Applied to the raw conversation text, so the trailing-punctuation trimmer
 * below removes sentence punctuation that is not part of the URI.
 */
const URI_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;

/** Trailing characters that end a sentence rather than a URI. */
const URI_TRAILING_RE = /[.,;:!?'"*_\]]+$/;

// ─── Extractor ────────────────────────────────────────────────────────────────

/**
 * Extracts structured entities from a session.
 * Pure function — all input via parameters, no side effects.
 */
export function extractEntities(session: Session): ExtractedEntities {
    const allContent = session.messages.map(m => m.content).join('\n');

    const filePaths = extractUnique(allContent, FILE_PATH_RE, 50);
    const functionNames = extractFunctionNames(allContent);
    const errors = extractErrors(allContent);
    const decisions = extractDecisions(allContent);
    const uris = extractUris(allContent);
    // PR references can live in the title too ("Opened PR #12"), and a bare
    // `PR #123` needs the session's repository to become a platform link.
    const pullRequests = extractPullRequests(
        `${session.title}\n${allContent}`,
        parseRepoHint(session.chronicleData?.repository),
    );

    return { filePaths, functionNames, errors, decisions, uris, pullRequests };
}

function extractUnique(text: string, re: RegExp, maxItems: number): string[] {
    const seen = new Set<string>();
    const results: string[] = [];
    const clone = new RegExp(re.source, re.flags);
    let match: RegExpExecArray | null;

    while ((match = clone.exec(text)) !== null && results.length < maxItems) {
        const val = (match[1] ?? match[0]).trim();
        const key = val.toLowerCase();
        if (val && !seen.has(key)) {
            seen.add(key);
            results.push(val);
        }
    }

    return results;
}

/**
 * Collects errors from three precise sources — named exceptions, structured
 * error codes and HTTP statuses — de-duplicating across them.
 *
 * Deliberately does NOT match arbitrary ALL-CAPS words: `ENTITIES`, `README`
 * or `TODO` are not error codes.
 */
function extractErrors(text: string): string[] {
    const seen = new Set<string>();
    const results: string[] = [];

    for (const re of [NAMED_ERROR_RE, ERROR_CODE_RE, HTTP_STATUS_RE]) {
        for (const value of extractUnique(text, re, 30)) {
            const key = value.toLowerCase();
            if (seen.has(key)) { continue; }
            seen.add(key);
            results.push(value);
            if (results.length >= 30) { return results; }
        }
    }

    return results;
}

function extractFunctionNames(text: string): string[] {
    const seen = new Set<string>();
    const results: string[] = [];

    // keyword + name pattern
    const clone1 = new RegExp(FUNCTION_CLASS_RE.source, FUNCTION_CLASS_RE.flags);
    let m: RegExpExecArray | null;
    while ((m = clone1.exec(text)) !== null && results.length < 40) {
        const name = m[1];
        if (name && !seen.has(name)) {
            seen.add(name);
            results.push(name);
        }
    }

    // backtick `name()` pattern
    const clone2 = new RegExp(BACKTICK_FUNC_RE.source, BACKTICK_FUNC_RE.flags);
    while ((m = clone2.exec(text)) !== null && results.length < 40) {
        const name = m[1];
        if (name && !seen.has(name)) {
            seen.add(name);
            results.push(name);
        }
    }

    return results;
}

/**
 * Collects URIs mentioned in the conversation — `http(s)://…` links and
 * `www.…` URLs — de-duplicated case-insensitively and capped at 30.
 *
 * Sentence punctuation that follows a URI is not part of it (`see
 * http://example.com.`), while a closing paren is kept only when it balances an
 * opening one (`…/wiki/Foo_(bar)`). Markdown emphasis markers are trimmed too,
 * so `**https://example.com**` yields the bare URL.
 */
function extractUris(text: string): string[] {
    const seen = new Set<string>();
    const results: string[] = [];
    const clone = new RegExp(URI_RE.source, URI_RE.flags);
    let m: RegExpExecArray | null;

    while ((m = clone.exec(text)) !== null && results.length < 30) {
        const uri = trimUri(m[0]);
        const key = uri.toLowerCase();
        if (uri && !seen.has(key)) {
            seen.add(key);
            results.push(uri);
        }
    }

    return results;
}

/** Trims sentence punctuation (and unbalanced closing parens) off a URI. */
function trimUri(raw: string): string {
    let uri = raw.replace(URI_TRAILING_RE, '');

    while (/\)$/.test(uri)) {
        const opens  = (uri.match(/\(/g) ?? []).length;
        const closes = (uri.match(/\)/g) ?? []).length;
        if (closes <= opens) { break; }
        uri = uri.slice(0, -1).replace(URI_TRAILING_RE, '');
    }

    return uri;
}

function extractDecisions(text: string): string[] {
    const results: string[] = [];
    const clone = new RegExp(DECISION_RE.source, DECISION_RE.flags);
    let m: RegExpExecArray | null;

    while ((m = clone.exec(text)) !== null && results.length < 20) {
        const val = m[0].trim().replace(/\s+/g, ' ');
        if (val.length > 5) {
            results.push(val);
        }
    }

    return results;
}

// ─── Smart extraction (LLM-first with regex fallback) ────────────────────────

/**
 * Extracts entities from a session, trying the LLM pass first and falling
 * back to the pure regex extractor when the LM API is unavailable.
 *
 * The regex result is always merged in (it is cheap and precise for
 * file paths / errors), while the LLM adds semantic entities.
 */
export async function extractEntitiesSmart(session: Session): Promise<ExtractedEntities> {
    // 1. Regex pass — precise for structured entities
    const regexResult = extractEntities(session);

    // 2. LLM pass — semantic entities; graceful fallback on failure
    let semantic: string[] | undefined;
    try {
        const llmResult = await extractEntitiesWithLlm(session);
        semantic = llmResult?.semantic;
    } catch {
        // LM API unavailable — keep regex-only result
    }

    if (semantic && semantic.length > 0) {
        // Deduplicate against regex-extracted values
        const seen = new Set<string>(
            [
                ...regexResult.filePaths,
                ...regexResult.functionNames,
                ...regexResult.errors,
                ...regexResult.decisions,
                ...(regexResult.uris ?? []),
            ].map(v => v.toLowerCase()),
        );
        const filtered = semantic.filter(item => !seen.has(item.toLowerCase()));
        return { ...regexResult, semantic: filtered };
    }

    return regexResult;
}

// ─── Background job ───────────────────────────────────────────────────────────

/**
 * Entities the reader shows for an **already-parsed** session.
 *
 * The background sweep below walks the whole history some time after
 * activation, and a chat that just ended (or one that appeared while VS Code was
 * running, i.e. the chat the user is looking at) used to show "No entities" for
 * minutes — until the sweep reached it — even though the regex pass is pure and
 * instantaneous. So the reader never trusts an empty or stale sidecar entry: it
 * runs the extractor on the in-memory transcript (pull requests included) and
 * keeps any semantic entities an earlier LLM pass already produced.
 *
 * `entitiesVersion` is deliberately left alone here — the background job still
 * upgrades the persisted entry (LLM pass included) the next time it runs.
 */
export function entitiesForReader(
    session: Session,
    cached?: Pick<SessionMetadata, 'entities' | 'entitiesVersion'> | null,
): ExtractedEntities {
    if (cached?.entities && cached.entitiesVersion === ENTITIES_VERSION) {
        return cached.entities;
    }

    const fresh = extractEntities(session);
    const semantic = cached?.entities?.semantic;
    return semantic && semantic.length > 0 ? { ...fresh, semantic } : fresh;
}

/** The `string[]` fields of `ExtractedEntities`. */
const ENTITY_ARRAY_KEYS = ['filePaths', 'functionNames', 'errors', 'decisions', 'uris'] as const;

/** True when at least one entity of any type was found. */
export function hasAnyEntity(entities?: ExtractedEntities | null): boolean {
    if (!entities) { return false; }
    if ((entities.semantic?.length ?? 0) > 0) { return true; }
    if ((entities.pullRequests?.length ?? 0) > 0) { return true; }
    return ENTITY_ARRAY_KEYS.some(key => (entities[key]?.length ?? 0) > 0);
}

/**
 * Runs entity extraction for all sessions that lack up-to-date entities.
 * Processes in batches to stay non-blocking.
 */
export async function runEntityExtractionJob(
    getAllSessionIds: () => string[],
    getSession: (id: string) => Session | undefined,
    store: SidecarMetadataStore,
    channel: { appendLine(msg: string): void },
): Promise<void> {
    // Yield to allow summary job (higher priority) to start first
    await delay(5000);

    const ids = getAllSessionIds();
    let processed = 0;
    let skipped = 0;
    const BATCH_SIZE = 50;

    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE);

        for (const id of batch) {
            const existing = await store.get(id);
            if (existing?.entitiesVersion === ENTITIES_VERSION) {
                skipped++;
                continue;
            }

            const session = getSession(id);
            if (!session) { continue; }

            try {
                const entities = await extractEntitiesSmart(session);
                await store.patch(id, { entities, entitiesVersion: ENTITIES_VERSION });
                processed++;
            } catch (err) {
                channel.appendLine(`[entities] Failed for ${id}: ${err}`);
            }
        }

        await delay(10);
    }

    channel.appendLine(`[entities] Background job complete — extracted: ${processed}, already cached: ${skipped}`);
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}
