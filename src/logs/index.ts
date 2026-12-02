/**
 * src/logs/index.ts
 *
 * Watch-logs subsystem public surface.
 *
 * **One execution pipeline.** Every row of the Commands view is a projection of
 * a `Session` the session index already parsed: `projectSessionToEvents()` turns
 * `messages[].blocks` into normalized `LogEvent`s, `LogService.ingestSession()`
 * persists them, and the providers below read that materialized index. There is
 * no per-tool adapter and no second read of a chat artifact.
 *
 * Phase 1 — foundations (schema, registry, storage, facade).
 * Phase 4 — UX pass: the panels live as sections of a single "Commands" sidebar
 *           view (`commandsViewProvider`); shared filters (search / agent /
 *           failures-only / event kind), per-agent statistics and a resilient
 *           query path (`logFilters`, `logStats`). Four sections — Terminal
 *           Commands, LLM Tool Calls, Unified Timeline and Diff Explorer
 *           (`toolCallsProvider`, `logEventSummary`) — so shell commands and
 *           structured tool calls are listed apart, with self-describing labels
 *           and a Description / Input / Output detail panel.
 */

export * from './types';
export * from './logSourceRegistry';
export * from './logEventStore';
export * from './logService';
export * from './projectSessionToEvents';
export * from './diffText';
export * from './logFilters';
export * from './logWorkspaceScope';
export * from './scopedEventQuery';
export * from './logStats';
export { classifyAgentTool, normalizeToolName, fileOperationOf } from '../parsers/agentToolMapping';
export type { AgentToolKind, AgentFileOperation } from '../parsers/agentToolMapping';
export * from './executedCommandsProvider';
export * from './toolCallsProvider';
export * from './unifiedTimelineProvider';
export * from './diffExplorerProvider';
export * from './commandsViewProvider';
export * from './diffViewer';
export * from './logEventSummary';
export * from './commandStatements';
export * from './commandPurpose';
export * from './logEventWebview';
export * from './runInTerminal';
export * from './logsCommands';