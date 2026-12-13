/**
 * src/agents/agentSourceCapabilities.ts
 *
 * The declared, versioned `SourceCapability` table (§3.7).
 *
 * This is the **only** place where a source's agent-ness is decided. The rule is
 * a reviewed constant with its own tests, not a behaviour-based guess made while
 * rendering — `Addition III` forbids defining an agent through runtime
 * heuristics. Adding a source = adding a row; adding a *class* decision at a
 * call site is a defect.
 *
 * The rows transcribe Phase 0's source-class table (§3.7 + Appendix A). Every
 * class/grade below is backed by a parser file+line reference or an observed
 * artifact; the notes keep the two Phase 0 corrections visible (Antigravity is
 * `chat`, not `unsupported`; six `chat` parsers capture no blocks at all, so
 * their chats are conversations until parser task §9 item 13 lands).
 *
 * **Pinned parser generation:** bump `AGENT_SOURCE_CAPABILITY_VERSION` whenever a
 * parser starts (or stops) capturing blocks, notices, terminal records or
 * delegation identities, and re-run this table against the artifacts.
 */

import { SessionSource } from '../types/index';
import { SourceCapability } from './types';

/** Every source ChatWizard parses. The row-per-source test walks this list. */
export const SESSION_SOURCES: readonly SessionSource[] = [
    'copilot',
    'claude',
    'cline',
    'roocode',
    'cursor',
    'windsurf',
    'aider',
    'antigravity',
    'continue',
    'amazonq',
    'geminiCodeAssist',
    'zed',
    'tabnine',
];

/** Parser generation these rows were verified against (Phase 0, 13 Dec 2026). */
export const AGENT_SOURCE_CAPABILITY_VERSION = 'phase0-2026-12-13';

/**
 * Fallback for a source value the extension does not know (an older cache, a
 * hand-edited database). Never admitted, never crashes, and the empty state
 * says why.
 */
const UNSUPPORTED_CAPABILITY: SourceCapability = {
    source: 'copilot',
    class: 'unsupported',
    grade: 'reconstructed',
    namesDelegations: false,
    note: 'Unknown source — ChatWizard cannot classify its artifact, so it is not admitted.',
};


/**
 * One entry per source.
 *
 * `copilot` is declared `chat` although its agent-host artifact is a `run`
 * context: admission reads a `SessionSummary`, which cannot tell an agent-host
 * transcript (`workspaceId === 'copilot-agent'`) from a VS Code chat
 * transcript, and a text-only chat is a conversation (§3.7). The agent host
 * always records tool calls, so it clears the work-evidence gate anyway —
 * declaring the source `run` would only admit text-only chats it must not.
 */
export const AGENT_SOURCE_CAPABILITIES: Readonly<Record<SessionSource, SourceCapability>> = {
    copilot: {
        source: 'copilot',
        class: 'chat',
        grade: 'observed',
        namesDelegations: false,
        note: 'VS Code chat transcripts are plain chats; the agent host records tool calls, so it passes on work evidence. `subagent.*` carries agentId/parentId but the parser drops it (§9 item 13), so delegations stay inferred.',
    },
    claude: {
        source: 'claude',
        class: 'task',
        grade: 'observed',
        namesDelegations: false,
        note: 'A Claude Code session exists to run agent work. The parser drops tool_use/tool_result turns (claude.ts:29-39), so a session shows no blocks yet; sidechain entries are unparsed (§9 item 24).',
    },
    cline: {
        source: 'cline',
        class: 'task',
        grade: 'observed',
        namesDelegations: false,
        note: 'Cline 4.x records started_at/status/exit_code but the parser drops the terminal fields (§9 item 13), so outcome stays unknown even though the admission is context-based.',
    },
    roocode: {
        source: 'roocode',
        class: 'task',
        grade: 'observed',
        namesDelegations: false,
        note: 'A Roo Code task directory is created for agent work; a new_task child is its own task directory, not a delegation of this one.',
    },
    cursor: {
        source: 'cursor',
        class: 'chat',
        grade: 'observed',
        namesDelegations: false,
        note: 'The parser captures no blocks at all (cursor.ts:754-761), so every Cursor chat is a conversation until parser task §9 item 13 lands.',
    },
    windsurf: {
        source: 'windsurf',
        class: 'chat',
        grade: 'observed',
        namesDelegations: false,
        note: 'Structured tool calls appear when the payload carries them, plus a fenced-shell fallback; a prose-only Cascade chat is a conversation.',
    },
    aider: {
        source: 'aider',
        class: 'task',
        grade: 'reconstructed',
        namesDelegations: false,
        note: 'The execution id is a SHA-1 of the file path (stable, not provider-issued) and the start comes from the session header; mtime stands in for the end, so claims are capped at reconstructed.',
    },
    antigravity: {
        source: 'antigravity',
        class: 'chat',
        grade: 'observed',
        namesDelegations: false,
        note: 'Phase 0 correction: overview.txt carries MODEL/PLANNER_RESPONSE steps with tool_calls (parsers/antigravity.ts:206-231) and the parser emits real blocks, so the overview artifacts can be admitted on work evidence; the encrypted conversations/*.json sub-source is prose-only.',
    },
    continue: {
        source: 'continue',
        class: 'chat',
        grade: 'reconstructed',
        namesDelegations: false,
        note: 'Message timestamps are conditional and birthtime is the fallback; the parser captures no blocks (continueDev.ts:191-197), so chats are conversations today.',
    },
    amazonq: {
        source: 'amazonq',
        class: 'chat',
        grade: 'reconstructed',
        namesDelegations: false,
        note: 'createdAt has an epoch fallback and the parser captures no blocks (amazonQ.ts:149-155), so chats are conversations today.',
    },
    geminiCodeAssist: {
        source: 'geminiCodeAssist',
        class: 'chat',
        grade: 'reconstructed',
        namesDelegations: false,
        note: 'createdAt has an epoch fallback and the parser captures no blocks (geminiCodeAssist.ts:148-154), so chats are conversations today.',
    },
    zed: {
        source: 'zed',
        class: 'chat',
        grade: 'reconstructed',
        namesDelegations: false,
        note: 'Message timestamps fall back to mtime and the parser captures no blocks (zed.ts:107-113), so chats are conversations today.',
    },
    tabnine: {
        source: 'tabnine',
        class: 'chat',
        grade: 'reconstructed',
        namesDelegations: false,
        note: 'createdAt / message timestamp / mtime fallbacks; the parser captures no blocks (tabnine.ts:133-139), so chats are conversations today.',
    },
};

/**
 * Capability row for a source.
 *
 * Tolerates an unknown runtime value (stale cache) without throwing: the
 * fallback row is `unsupported`, which the admission rule refuses.
 */
export function capabilityFor(source: SessionSource): SourceCapability {
    return AGENT_SOURCE_CAPABILITIES[source] ?? UNSUPPORTED_CAPABILITY;
}
