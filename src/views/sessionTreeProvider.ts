import * as vscode from 'vscode';
import * as path from 'path';
import { SessionIndex } from '../index/sessionIndex';
import { Session, SessionSummary, SessionSource, SessionFolder, SessionFolderOrigin, FolderStats } from '../types/index';
import { FolderStore } from '../index/folderStore';
import { extractWorkItemsFromSession } from '../utils/workItemExtractor';
import { compareSessionRecency, sessionActivityIso } from '../utils/sessionRecency';
import { friendlySourceName, sourceCodiconId } from '../ui/sourceUi';
import { sourceBrandIconUris } from '../ui/sourceBrandIcons';
import { entityFacetLabel, type EntityFacetType } from './entityFacets';

/**
 * Returns a brand icon `{ light, dark }` URI pair for sources that have bundled SVGs.
 * Falls back to a ThemeIcon for copilot and claude (which use built-in codicons).
 */
function sourceBrandIcon(
    source: SessionSource,
    extensionUri: vscode.Uri
): { light: vscode.Uri; dark: vscode.Uri } | vscode.ThemeIcon {
    const brand = sourceBrandIconUris(source, extensionUri);
    return brand ?? new vscode.ThemeIcon(sourceCodiconId(source));
}

/** Deterministic colored-circle emoji for a tag name — consistent across sessions. */
const _TAG_COLOR_PALETTE = ['🔴', '🟠', '🟡', '🟢', '🔵', '🟣', '🟤'];
function tagColorEmoji(tag: string): string {
    let hash = 0;
    for (let i = 0; i < tag.length; i++) { hash = (hash * 31 + tag.charCodeAt(i)) & 0xffff; }
    return _TAG_COLOR_PALETTE[hash % _TAG_COLOR_PALETTE.length];
}

/** Formats an ISO date string as "DD-Mon-YY" (e.g. "16-Jul-26"). */
function shortDate(iso: string): string {
    const d = new Date(iso);
    const day = d.getDate().toString().padStart(2, '0');
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const month = months[d.getMonth()];
    const year = d.getFullYear().toString().slice(-2);
    return `${day}-${month}-${year}`;
}

/**
 * Formats an ISO timestamp as "DD-Mon-YY HH:mm" in the user's **local** time
 * (e.g. "16-Jul-26 14:32").
 *
 * Session rows need minute precision, not just the day: two chats routinely
 * carry the same title (`Refactor auth flow`, `Untitled Session`) and the date
 * alone cannot tell them apart. Returns `''` for a missing or unparseable
 * timestamp so the row omits the segment instead of printing `Invalid Date`.
 */
export function shortDateTime(iso: string | undefined): string {
    if (!iso) { return ''; }
    const ms = Date.parse(iso);
    if (isNaN(ms)) { return ''; }
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${shortDate(iso)} ${hh}:${mm}`;
}

/**
 * How fresh the last chat turn is — "just now", "5 min ago", "3 h ago",
 * "2 d ago". Empty once the turn is a week or more old (the absolute date is
 * then the useful number) or when the timestamp cannot be parsed.
 *
 * `now` is injectable so the value is testable without freezing the clock.
 */
export function lastTurnAge(iso: string | undefined, now: number = Date.now()): string {
    if (!iso) { return ''; }
    const ms = Date.parse(iso);
    if (isNaN(ms)) { return ''; }
    const diff = now - ms;
    // A future timestamp means clock skew, not a turn from the future.
    if (diff < 60_000) { return 'just now'; }
    const minutes = Math.floor(diff / 60_000);
    if (minutes < 60) { return `${minutes} min ago`; }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) { return `${hours} h ago`; }
    const days = Math.floor(hours / 24);
    if (days < 7) { return `${days} d ago`; }
    return '';
}

/** Builds a date range string from a set of session summaries. */
function dateRangeLabel(summaries: SessionSummary[]): string | undefined {
    let min: string | undefined;
    let max: string | undefined;
    for (const s of summaries) {
        const d = s.updatedAt.slice(0, 10);
        if (!min || d < min) { min = d; }
        if (!max || d > max) { max = d; }
    }
    if (!min || !max) { return undefined; }
    const same = min === max;
    return same ? shortDate(min) : `${shortDate(min)} - ${shortDate(max)}`;
}

/**
 * `contextValue` of a session row — what every Sessions-view menu entry keys
 * its `when` clause on.
 *
 * Grammar: `session[.<state>][.<status>][.src-<source>]` where `state` is
 * `pinned` / `archived` / `userArchived` (absent = an open, unpinned chat),
 * `status` is the chat's open/resolved/revisit marker, and the trailing
 * `src-<source>` names the tool that produced the chat.
 *
 * The source segment is what lets a menu entry be offered only where the action
 * can work (e.g. "Open original chat" for Copilot / Claude Code). It is
 * deliberately absent on archived rows: their origin file is gone, so no
 * source-specific action may be offered for them.
 */
export function sessionContextValue(
    source: SessionSource,
    row: { pinned?: boolean; archived?: boolean; userArchived?: boolean; status?: string } = {},
): string {
    const archived = row.userArchived === true || row.archived === true;
    const state = row.pinned ? '.pinned'
        : row.userArchived ? '.userArchived'
            : row.archived ? '.archived'
                : '';
    const status = row.status ? `.${row.status}` : '';
    const src = archived ? '' : `.src-${source}`;
    return `session${state}${status}${src}`;
}

export class SessionTreeItem extends vscode.TreeItem {
    readonly summary: SessionSummary;
    readonly pinned: boolean;

    constructor(summary: SessionSummary, pinned = false, extensionUri?: vscode.Uri, tags?: string[], summaryText?: string, public readonly status?: 'open' | 'resolved' | 'revisit') {
        const statusBadge = status === 'resolved' ? '✓ ' : status === 'revisit' ? '⟲ ' : '';
        super(`${statusBadge}${summary.title || 'Untitled Session'}`, vscode.TreeItemCollapsibleState.None);

        this.id      = summary.id;   // stable identity → enables treeView.reveal()
        this.summary = summary;
        this.pinned  = pinned;

        const workspaceName = path.basename(summary.workspacePath ?? summary.workspaceId);
        // Date **and** local time of the last chat turn — the only thing that
        // separates two chats sharing a title. Omitted when the source did not
        // record a usable timestamp.
        const lastTurn = shortDateTime(summary.updatedAt);
        const lastTurnAgeLabel = lastTurnAge(summary.updatedAt);
        const msgCount = summary.messageCount;
        const sizeKb = summary.fileSizeBytes !== undefined
            ? `${(summary.fileSizeBytes / 1024).toFixed(1)} KB`
            : undefined;

        const archivedPrefix = summary.userArchived
            ? '🧊 archived (by you)  ·  '
            : summary.archived
                ? '📦 archived (auto)  ·  '
                : '';
        const tagsSuffix = tags && tags.length > 0 ? `  ·  ${tags.map(t => `${tagColorEmoji(t)} #${t}`).join(' ')}` : '';
        const metaParts = lastTurn
            ? [workspaceName, lastTurn, `${msgCount} msgs`]
            : [workspaceName, `${msgCount} msgs`];
        if (sizeKb) { metaParts.push(sizeKb); }
        this.description = `${archivedPrefix}${metaParts.join(' · ')}${tagsSuffix}`;

        const sourceName = friendlySourceName(summary.source);
        const modelLine = summary.model ? `\n\n**Model:** ${summary.model}` : '';
        const sizeLine = sizeKb ? `\n\n**Size:** ${msgCount} messages · ${sizeKb}` : `\n\n**Size:** ${msgCount} messages`;
        // "16-Jul-26 14:32 · 5 min ago" — the row already shows the timestamp;
        // the tooltip adds how fresh it is. Falls back to the raw ISO value when
        // the timestamp cannot be parsed, so no information is ever lost.
        const lastTurnText = lastTurn
            ? (lastTurnAgeLabel ? `${lastTurn} · ${lastTurnAgeLabel}` : lastTurn)
            : summary.updatedAt;
        const pinnedLine = pinned ? `\n\n📌 *Pinned*` : '';
        const archivedLine = summary.userArchived
            ? `\n\n🧊 *Archived by you — original source file deleted, ChatWizard copy retained*`
            : summary.archived
                ? `\n\n📦 *Auto-archived — source file was pruned by the AI tool, ChatWizard copy retained*`
                : '';
        const tagsLine = tags && tags.length > 0 ? `\n\n**Tags:** ${tags.map(t => `\`#${t}\``).join(' ')}` : '';
        const summaryLine = summaryText ? `\n\n**Summary:** ${summaryText}` : '';
        const interruptedLine = summary.interrupted ? `\n\n⚠ *Response not available — cancelled or incomplete*` : '';
        const parseErrorsLine = summary.hasParseErrors ? `\n\n⚠ *This session has parse errors — some lines could not be read*` : '';
        // A capped chat is *incomplete* ("some lines were never read"), which is
        // a strictly bigger caveat than a damaged line — it gets its own icon and
        // its own wording, and it explains the one way out (the reader's
        // "Load all messages" re-reads the whole transcript).
        const truncatedLine = summary.isTruncated
            ? `\n\n✂ *Partial transcript — this chat was too large to index in full, so later turns are missing. ` +
              'Open it and press "Load all messages" to read the whole conversation.*'
            : '';

        const config = vscode.workspace.getConfiguration('chatwizard');
        const labelColor = config.get<string>('tooltipLabelColor', '');

        let tooltip: vscode.MarkdownString;
        if (labelColor) {
            const lbl = (t: string) => `<span style="color:${labelColor};">${t}</span>`;
            const sizeText = sizeKb ? `${msgCount} messages · ${sizeKb}` : `${msgCount} messages`;
            tooltip = new vscode.MarkdownString(
                `${lbl('Title:')} ${summary.title || 'Untitled Session'}\n\n` +
                `${lbl('Source:')} ${sourceName}` +
                (summary.model ? `\n\n${lbl('Model:')} ${summary.model}` : '') +
                `\n\n${lbl('Workspace:')} ${workspaceName}` +
                `\n\n${lbl('Last turn:')} ${lastTurnText}` +
                `\n\n${lbl('Size:')} ${sizeText}` +
                `\n\n${summary.userMessageCount} prompts · ${summary.assistantMessageCount} responses` +
                pinnedLine + archivedLine + tagsLine + summaryLine + interruptedLine + truncatedLine + parseErrorsLine
            );
            tooltip.isTrusted = true;
            tooltip.supportHtml = true;
        } else {
            tooltip = new vscode.MarkdownString(
                `**Title:** ${summary.title || 'Untitled Session'}\n\n` +
                `**Source:** ${sourceName}${modelLine}\n\n` +
                `**Workspace:** ${workspaceName}\n\n` +
                `**Last turn:** ${lastTurnText}` +
                sizeLine + `\n\n` +
                `${summary.userMessageCount} prompts · ${summary.assistantMessageCount} responses` +
                pinnedLine + archivedLine + tagsLine + summaryLine + interruptedLine + truncatedLine + parseErrorsLine
            );
        }
        this.tooltip = tooltip;

        if (pinned) {
            this.iconPath = new vscode.ThemeIcon('pinned');
        } else if (extensionUri && sourceBrandIconUris(summary.source, extensionUri)) {
            // Prefer bundled brand SVGs (Cursor, Cline, …) even when interrupted / parse warnings —
            // codicon fallbacks like $(edit) are misleading for product identity.
            this.iconPath = sourceBrandIcon(summary.source, extensionUri);
        } else if (summary.isTruncated) {
            // ✂ — a capped transcript. The scissors are the **badge** (see the
            // resourceUri below), never the row icon: using the `cut` codicon
            // here replaced the chat's source, so every capped Copilot / Claude
            // / Continue chat lost the icon saying which tool it came from.
            // The icon stays the source codicon, tinted so the row still reads
            // as a warning. Deliberately *not* the ⚠ meaning of parse errors:
            // this chat parsed perfectly, it simply is not all here.
            const yellow = new vscode.ThemeColor('list.warningForeground');
            this.iconPath = new vscode.ThemeIcon(sourceCodiconId(summary.source), yellow);
        } else if (summary.interrupted) {
            const red = new vscode.ThemeColor('list.errorForeground');
            this.iconPath = new vscode.ThemeIcon(sourceCodiconId(summary.source), red);
        } else if (summary.hasParseErrors) {
            const yellow = new vscode.ThemeColor('list.warningForeground');
            this.iconPath = new vscode.ThemeIcon(sourceCodiconId(summary.source), yellow);
        } else if (extensionUri) {
            this.iconPath = sourceBrandIcon(summary.source, extensionUri);
        } else {
            this.iconPath = new vscode.ThemeIcon(sourceCodiconId(summary.source));
        }

        if (summary.isTruncated) {
            // Synthetic URI lets the FileDecorationProvider add a ✂ badge overlay
            // — the badge is what survives a bundled brand SVG icon.
            this.resourceUri = vscode.Uri.from({ scheme: TRUNCATED_SESSION_SCHEME, path: '/' + summary.id });
        } else if (summary.hasParseErrors) {
            // Synthetic URI lets the FileDecorationProvider add a ⚠ badge overlay on the icon
            this.resourceUri = vscode.Uri.from({ scheme: PARSE_WARNING_SESSION_SCHEME, path: '/' + summary.id });
        }

        this.contextValue = sessionContextValue(summary.source, {
            pinned,
            archived: summary.archived === true,
            userArchived: summary.userArchived === true,
            status,
        });

        this.command = {
            command: 'chatwizard.openSession',
            title: 'Open Session',
            arguments: [summary],
        };
    }
}

export class LoadingTreeItem extends vscode.TreeItem {
    constructor() {
        super('Indexing sessions…', vscode.TreeItemCollapsibleState.None);
        this.iconPath = new vscode.ThemeIcon('loading~spin');
        this.contextValue = 'loading';
    }
}

/**
 * The single row **Group by Context** shows while an automatic classification
 * run is in flight.
 *
 * The topic folders are not rendered at all during a run: the classification is
 * written progressively, so a tree built mid-run lists a partial (often
 * single-category) structure that has nothing to do with the result. The row
 * carries the animated `loading~spin` codicon, which is visible from a glance —
 * unlike a title-bar description, which is easy to miss.
 */
export class ClassifyingTreeItem extends vscode.TreeItem {
    constructor(label?: string) {
        super('Classifying your chat history…', vscode.TreeItemCollapsibleState.None);
        this.id = 'autoFolder:__classifying__';
        this.iconPath = new vscode.ThemeIcon('loading~spin');
        this.description = label ?? 'auto-classification running';
        this.contextValue = 'autoFolderClassifying';
        const tooltip = new vscode.MarkdownString(
            '**Auto-classification is running**\n\n' +
            (label ? `_${label}_\n\n` : '') +
            'The topic folders are hidden until the run completes, because the ' +
            'categories produced so far are not the final classification.',
        );
        tooltip.isTrusted = true;
        this.tooltip = tooltip;
    }
}

// ---------------------------------------------------------------------------
// Date grouping
// ---------------------------------------------------------------------------

export type GroupMode = 'none' | 'date' | 'branch' | 'workItem' | 'tag' | 'folder' | 'context';

/**
 * Returns a bucket label for a given ISO date string.
 * Buckets (in descending recency): "This Week", "Last Week",
 * "This Month", "Last Month", then full month names like "March 2025".
 */
export function getDateBucket(isoDate: string): string {
    const now = new Date();
    const d = new Date(isoDate);

    // Start of the current ISO week (Monday)
    const dayOfWeek = now.getDay() === 0 ? 6 : now.getDay() - 1; // 0=Mon…6=Sun
    const thisWeekStart = new Date(now);
    thisWeekStart.setHours(0, 0, 0, 0);
    thisWeekStart.setDate(thisWeekStart.getDate() - dayOfWeek);

    const lastWeekStart = new Date(thisWeekStart);
    lastWeekStart.setDate(lastWeekStart.getDate() - 7);

    if (d >= thisWeekStart) { return 'This Week'; }
    if (d >= lastWeekStart) { return 'Last Week'; }

    // Calendar months
    const nowYear = now.getFullYear();
    const nowMonth = now.getMonth(); // 0-based
    const dYear = d.getFullYear();
    const dMonth = d.getMonth();

    if (dYear === nowYear && dMonth === nowMonth) { return 'This Month'; }

    const lastMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    if (dYear === lastMonthDate.getFullYear() && dMonth === lastMonthDate.getMonth()) { return 'Last Month'; }

    // Older: full month label
    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];
    return `${MONTHS[dMonth]} ${dYear}`;
}

/** Sort order for date bucket labels (most recent first). */
function dateBucketOrder(label: string): number {
    if (label === 'This Week') { return 0; }
    if (label === 'Last Week') { return 1; }
    if (label === 'This Month') { return 2; }
    if (label === 'Last Month') { return 3; }
    // For older buckets "Month YYYY", parse and sort by year/month descending
    const match = /^(\w+) (\d{4})$/.exec(label);
    if (match) {
        const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
            'July', 'August', 'September', 'October', 'November', 'December'];
        const monthIdx = MONTHS.indexOf(match[1]);
        const year = parseInt(match[2], 10);
        return 4 + (3000 - year) * 12 + (11 - monthIdx);
    }
    return 9999;
}

/**
 * Branch a session is grouped under in **Group by Branch**.
 *
 * Two independent recorders can know the branch:
 *  - `gitContext` — ChatWizard's own snapshot (the only source for Cline, Roo,
 *    Claude, … whose files carry no branch, read from the repository at index time);
 *  - `chronicleData.branch` — Copilot's own Chronicle record.
 *
 * Reading them through one helper keeps group rows, their children and the
 * exports in agreement: the tree used to *group* by `gitContext` but filter the
 * children by `chronicleData` only, so every group with a real branch expanded
 * to nothing.
 */
export function branchGroupKey(session: Session | undefined | null): string {
    return session?.gitContext?.branch ?? session?.chronicleData?.branch ?? '[no branch recorded]';
}

export class DateGroupTreeItem extends vscode.TreeItem {
    readonly bucketLabel: string;

    constructor(label: string, count: number) {
        super(label, vscode.TreeItemCollapsibleState.Expanded);
        this.bucketLabel = label;
        this.description = `${count} session${count === 1 ? '' : 's'}`;
        this.iconPath = new vscode.ThemeIcon('calendar');
        this.contextValue = 'dateGroup';
    }
}

export class ContextGroupTreeItem extends vscode.TreeItem {
    readonly groupKey: string;
    readonly groupMode: 'branch' | 'workItem' | 'tag';

    constructor(label: string, count: number, mode: 'branch' | 'workItem' | 'tag') {
        super(label, vscode.TreeItemCollapsibleState.Expanded);
        this.groupKey = label;
        this.groupMode = mode;
        this.description = `${count} session${count === 1 ? '' : 's'}`;
        this.iconPath = new vscode.ThemeIcon(
            mode === 'branch' ? 'git-branch' : mode === 'tag' ? 'bookmark' : 'tag'
        );
        this.contextValue = 'contextGroup';
    }
}

// ---------------------------------------------------------------------------
// Folder group tree item
// ---------------------------------------------------------------------------

export class FolderGroupTreeItem extends vscode.TreeItem {
    readonly folder: SessionFolder;
    readonly stats: FolderStats;
    readonly index: SessionIndex;
    /** Who owns this folder — the user's manual tree or the auto-classifier's tree. */
    readonly origin: SessionFolderOrigin;

    constructor(
        folder: SessionFolder,
        stats: FolderStats,
        index: SessionIndex,
        allSummaries: SessionSummary[],
        origin: SessionFolderOrigin = 'user',
        /**
         * Checkbox state for "Select Folders to Filter…" — the folder rows turn
         * into checkboxes that drive `SessionFilter.folderIds`. Left `undefined`
         * (no checkbox at all) whenever that mode is off.
         */
        checkboxState?: vscode.TreeItemCheckboxState,
    ) {
        const childSessionCount = folder.sessionIds.length;
        const subfolderCount = folder.childFolderIds.length;
        const parts: string[] = [];
        if (subfolderCount > 0) { parts.push(`${subfolderCount} folder${subfolderCount === 1 ? '' : 's'}`); }
        if (childSessionCount > 0) { parts.push(`${childSessionCount} session${childSessionCount === 1 ? '' : 's'}`); }

        super(folder.name, subfolderCount > 0 || childSessionCount > 0
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None);

        this.folder = folder;
        this.stats = stats;
        this.index = index;
        this.origin = origin;
        this.id = origin === 'auto' ? `autoFolder:${folder.id}` : `folder:${folder.id}`;
        if (checkboxState !== undefined) { this.checkboxState = checkboxState; }

        // Date range
        if (stats.minDate && stats.maxDate) {
            const dateLabel = stats.minDate === stats.maxDate
                ? shortDate(stats.minDate)
                : `${shortDate(stats.minDate)} - ${shortDate(stats.maxDate)}`;
            parts.push(dateLabel);
        }
        if (origin === 'auto') { parts.push('auto'); }
        this.description = parts.length > 0 ? parts.join(' · ') : 'empty';
        this.iconPath = new vscode.ThemeIcon(origin === 'auto' ? 'symbol-folder' : 'folder');
        this.contextValue = origin === 'auto' ? 'autoFolder' : 'sessionFolder';

        // Build tooltip with hover stats overlay
        this.tooltip = this._buildTooltip(stats);
    }

    private _buildTooltip(stats: FolderStats): vscode.MarkdownString {
        const lines: string[] = [];
        lines.push(`**📁 ${this.folder.name}**`);
        lines.push('');
        if (this.origin === 'auto') {
            lines.push('*Auto-classified folder — rebuilt in the background from your chat history.*');
            lines.push('');
        }
        lines.push(`**Total Chats:** ${stats.totalChats}`);
        lines.push(`**Total Size:** ${stats.totalSizeFormatted}`);
        lines.push(`**Sources:** ${stats.sources.length > 0 ? stats.sources.join(', ') : '—'}`);
        lines.push(`**Models:** ${stats.models.length > 0 ? stats.models.join(', ') : '—'}`);
        const md = new vscode.MarkdownString(lines.join('\n'));
        md.isTrusted = true;
        return md;
    }
}

export class LoadMoreTreeItem extends vscode.TreeItem {
    readonly remaining: number;
    constructor(remaining: number) {
        super(`⋯ Load more (${remaining} remaining)`, vscode.TreeItemCollapsibleState.None);
        this.remaining = remaining;
        this.contextValue = 'loadMore';
        this.command = {
            command: 'chatwizard.loadMoreSessions',
            title: 'Load More Sessions',
            arguments: [],
        };
    }
}

// ---------------------------------------------------------------------------
// Sort types
// ---------------------------------------------------------------------------

export type SortMode = 'date' | 'workspace' | 'length' | 'title' | 'model';
export type SortKey = SortMode | 'source';
export type SortDirection = 'asc' | 'desc';

export interface SortCriterion {
    key: SortKey;
    direction: SortDirection;
}

export type SortStack = SortCriterion[];

/** Direction each sort key starts with — also drives the order of the sort menu. */
export const DEFAULT_DIRECTION: Record<SortKey, SortDirection> = {
    date: 'desc',
    workspace: 'asc',
    length: 'desc',
    title: 'asc',
    model: 'asc',
    source: 'asc',
};

export const SORT_KEY_LABELS: Record<SortKey, string> = {
    date: 'Date',
    workspace: 'Workspace',
    length: 'Message Count',
    title: 'Title (A–Z)',
    model: 'AI Model',
    source: 'Source',
};

const SHORT_LABEL: Record<SortKey, string> = {
    date: 'Date',
    workspace: 'Workspace',
    length: 'Length',
    title: 'A–Z',
    model: 'Model',
    source: 'Source',
};

// ---------------------------------------------------------------------------
// Filter types
// ---------------------------------------------------------------------------

/**
 * The entity a `SessionFilter` keeps — what the picker picked, kept in the
 * shape the filter summary needs to restate it.
 */
export interface SessionEntityFilter {
    /** Facet the value belongs to (`files`, `pullRequests`, `errors`). */
    type: EntityFacetType;
    /** Value as the user saw it (`src/auth.ts`, `#123`, `TypeError`). */
    label: string;
    /**
     * Normalised facet key. For the free-text path this is the normalised
     * query, so re-running the filter resolves the same values again.
     */
    key: string;
}

export interface SessionFilter {
    title?: string;        // case-insensitive substring
    /** Content-search query ("Session contains…"), shown in the filter summary. */
    content?: string;
    /**
     * Session IDs whose content matched `content`. Computed by the full-text
     * search engine when the "Session contains…" filter is applied; sessions not
     * in the set are hidden from the view.
     */
    contentSessionIds?: ReadonlySet<string>;
    /**
     * Entity filter ("Session mentions entity…") — the artifact the retained
     * sessions must mention, and the type it belongs to.
     *
     * Independent of `content`: the two criteria are ANDed, so a chat that
     * mentions `src/auth.ts` *and* says "debounce" is what a user who set both
     * asked for. Only the facets in `./entityFacets` can be set here (Files,
     * Pull Requests, Errors) — the types that identify a chat rather than
     * describe a theme.
     */
    entity?: SessionEntityFilter;
    /** Session IDs that mention `entity`. Computed by `buildEntityFacets`. */
    entitySessionIds?: ReadonlySet<string>;
    dateFrom?: string;     // YYYY-MM-DD lower bound (inclusive)
    dateTo?: string;       // YYYY-MM-DD upper bound (inclusive)
    model?: string;        // case-insensitive substring
    source?: SessionSource; // exact source to show
    status?: 'open' | 'resolved' | 'revisit'; // filter by feature-28 status
    minMessages?: number;
    maxMessages?: number;
    hideInterrupted?: boolean;   // when true, hide sessions whose last message has no assistant reply
    onlyWithWarnings?: boolean;  // when true, show only sessions that have parse errors / skipped turns
    tags?: string[];             // when set, show only sessions tagged with any of these tags (OR)
    archivedOnly?: boolean;      // when true, show only sessions served from the ChatWizard archive
    liveOnly?: boolean;          // when true, hide sessions served from the ChatWizard archive
    /**
     * Folder filter — show only the sessions that live in one of these folders.
     *
     * A folder always means the folder **and its subfolders** (what the tree shows
     * when you expand it). IDs are resolved against *both* trees — the user's own
     * folders and the auto-classified ones — so a folder picked in either grouping
     * mode works.
     */
    folderIds?: string[];
    /**
     * Folder filter — case-insensitive substring matched against each folder's
     * full path (`"Git/Branching"`). Sessions in a matching folder (or one of its
     * subfolders) are the only ones shown.
     *
     * `folderName` and `folderIds` combine like every other criterion (AND), so
     * the two ways of choosing folders can also narrow each other.
     */
    folderName?: string;
}

// ---------------------------------------------------------------------------
// Sort comparator
// ---------------------------------------------------------------------------

function compareBy(key: SortKey, a: SessionSummary, b: SessionSummary): number {
    switch (key) {
        case 'date':
            // Ascending by *activity* — the sort stack negates this for `Date ↓`,
            // so the default order is "most recently active first", with the
            // newer `createdAt` breaking a tie (issue #112). `updatedAt` may be
            // older than `createdAt` in a skewed transcript, and stamps from
            // different producers may carry different offsets, so this compares
            // parsed instants instead of strings.
            return compareSessionRecency(b, a);
        case 'workspace': {
            const wa = path.basename(a.workspacePath ?? a.workspaceId);
            const wb = path.basename(b.workspacePath ?? b.workspaceId);
            return wa.localeCompare(wb);
        }
        case 'length':
            return a.messageCount - b.messageCount;
        case 'title':
            return a.title.localeCompare(b.title);
        case 'model': {
            const ma = a.model ?? '';
            const mb = b.model ?? '';
            return ma.localeCompare(mb);
        }
        case 'source':
            return a.source.localeCompare(b.source);
    }
}

// ---------------------------------------------------------------------------
// Parse-warning / capped-transcript file decoration provider
// ---------------------------------------------------------------------------

/**
 * Synthetic schemes a `SessionTreeItem.resourceUri` can carry so the
 * `FileDecorationProvider` below can badge the row.
 *
 * Two schemes, not one: ⚠ means "some lines could not be read" and ✂ means
 * "the transcript was too large to read in full" — different facts, different
 * remedies (see `Session.truncated` and `reparseSessionInFull`).
 */
export const PARSE_WARNING_SESSION_SCHEME = 'chatwizard-warn';
export const TRUNCATED_SESSION_SCHEME = 'chatwizard-truncated';

/**
 * Adds a ⚠ badge (parse errors) or a ✂ badge (capped transcript) plus the
 * warning colour to tree items that carry one of the schemes above.
 * Register via vscode.window.registerFileDecorationProvider() in extension.ts.
 * Works alongside the coloured icon set on SessionTreeItem.
 */
export class SessionParseWarningDecorationProvider implements vscode.FileDecorationProvider {
    provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
        if (uri.scheme === PARSE_WARNING_SESSION_SCHEME) {
            return {
                badge: '⚠',
                color: new vscode.ThemeColor('list.warningForeground'),
                tooltip: 'This session has parse errors',
                propagate: false,
            };
        }
        if (uri.scheme === TRUNCATED_SESSION_SCHEME) {
            return {
                badge: '✂',
                color: new vscode.ThemeColor('list.warningForeground'),
                tooltip: 'Partial transcript — this chat was too large to index in full, ' +
                    'so later turns are missing (open it and press "Load all messages")',
                propagate: false,
            };
        }
        return undefined;
    }
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export type SessionTreeNode = SessionTreeItem | DateGroupTreeItem | ContextGroupTreeItem | FolderGroupTreeItem | LoadMoreTreeItem | LoadingTreeItem | ClassifyingTreeItem | vscode.TreeItem;

/**
 * Depth limit for walking a row's descendants (export, de-duplication).
 * Real folder trees are a handful of levels deep; the cap only protects against
 * a corrupt tree whose folders point back at each other.
 */
const MAX_NODE_WALK_DEPTH = 32;

export class SessionTreeProvider implements vscode.TreeDataProvider<SessionTreeNode> {
    private _onDidChangeTreeData = new vscode.EventEmitter<SessionTreeNode | undefined | void>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    private sortStack: SortStack = [{ key: 'date', direction: 'desc' }];
    private _filter: SessionFilter = {};
    /** Ordered list of pinned session IDs (first = top of list) */
    private _pinnedIds: string[] = [];
    /** Full display order set by drag-and-drop; empty means use sort stack */
    private _manualOrder: string[] = [];
    private _sortedCache: SessionSummary[] | null = null;
    /**
     * Filtered (but not yet sorted) result of applying `_filter` to all summaries.
     * Invalidated only when filter settings or underlying data change — not on sort-only changes.
     * This avoids O(n) re-filter work for sort-only interactions (Item 9).
     */
    private _filteredCache: SessionSummary[] | null = null;
    private _visibleCount = 200;
    private _filterDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    /** Debounce handle for change-listener — coalesces rapid live-watch upserts (Item 9). */
    private _changeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    /** True until the first change event fires (initial batch index complete) */
    private _loading = true;
    /** Safety timeout handle — clears _loading if no change arrives within 30 s */
    private _loadingTimeout: ReturnType<typeof setTimeout> | null = null;
    /** Group mode — on by default */
    private _groupMode: GroupMode = 'date';
    /** Folder store — set externally after construction */
    private _folderStore: FolderStore | null = null;
    /**
     * Auto-classifier folder store — a second, independent tree. Set externally
     * once the background classifier has loaded it. Used by groupMode='context'.
     */
    private _autoFolderStore: FolderStore | null = null;
    /** Subscription to folder-tree edits of the user's own tree (invalidates the folder filter). */
    private _folderStoreSub: { dispose: () => void } | null = null;
    /** Subscription to folder-tree edits of the auto-classified tree. */
    private _autoFolderStoreSub: { dispose: () => void } | null = null;
    /**
     * True while folder rows render as checkboxes ("Select Folders to Filter…").
     * Ticking one adds the folder to `_filter.folderIds`.
     */
    private _folderCheckboxMode = false;
    /**
     * Lazily computed session IDs allowed by the folder criteria.
     * `undefined` = not computed yet, `null` = no folder criterion set.
     * Reset together with the filtered-list cache.
     */
    private _folderFilterIdsCache: ReadonlySet<string> | null | undefined = undefined;
    /**
     * True while a shared classification run is in flight.
     *
     * Drives **Group by Context**: no topic folder is rendered while it is set —
     * the classification is written progressively, so a tree built mid-run is a
     * partial (frequently one-category) structure that is not the result. The
     * view shows a single animated spinner row instead, and the spinner goes
     * away exactly when the run reports it is done.
     */
    private _classificationBusy = false;
    /** Human-readable reason of the in-flight classification (e.g. "Classifying 12 chats…"). */
    private _classificationBusyLabel: string | undefined;

    constructor(private readonly index: SessionIndex, private readonly extensionUri?: vscode.Uri) {
        // If the index already has data (e.g. in tests where sessions are upserted
        // before the provider is constructed), skip the loading state immediately.
        if (index.getAllSummaries().length > 0) {
            this._loading = false;
        } else {
            // Safety timeout: if no change event fires within 30 s, clear the loading
            // spinner so the tree shows empty-state UI instead of spinning forever.
            this._loadingTimeout = setTimeout(() => {
                if (this._loading) {
                    this._loading = false;
                    this.refresh();
                }
                this._loadingTimeout = null;
            }, 30_000);
        }
        index.addChangeListener(() => {
            this._loading = false;
            if (this._loadingTimeout !== null) {
                clearTimeout(this._loadingTimeout);
                this._loadingTimeout = null;
            }
            // Coalesce rapid sequential upserts (live-watch) into one tree refresh (Item 9).
            this._filteredCache = null;
            this._sortedCache = null;
            if (this._changeDebounceTimer !== null) { return; }
            this._changeDebounceTimer = setTimeout(() => {
                this._changeDebounceTimer = null;
                this.refresh();
            }, 100);
        });
    }

    // ------------------------------------------------------------------
    // Pin management
    // ------------------------------------------------------------------

    pin(id: string): void {
        if (!this._pinnedIds.includes(id)) { this._pinnedIds.push(id); }
    }

    unpin(id: string): void {
        this._pinnedIds = this._pinnedIds.filter(p => p !== id);
    }

    isPinned(id: string): boolean { return this._pinnedIds.includes(id); }

    getPinnedIds(): string[] { return [...this._pinnedIds]; }

    setPinnedIds(ids: string[]): void { this._pinnedIds = ids; }

    getManualOrder(): string[] { return [...this._manualOrder]; }

    setManualOrder(order: string[]): void { this._manualOrder = order; }

    // ------------------------------------------------------------------
    // Folder store
    // ------------------------------------------------------------------

    /** Attach a FolderStore to this provider. Must be called before groupMode='folder'. */
    setFolderStore(store: FolderStore): void {
        this._folderStore = store;
        this._folderStoreSub?.dispose();
        // Creating / renaming / moving / deleting a folder (or moving a chat into
        // one) changes which sessions the folder filter matches — drop the cached
        // filtered list so the next render re-evaluates it.
        this._folderStoreSub = store.onDidChange(() => this._invalidateFilterAndSort());
        // A filter evaluated before the store was attached saw no folders at all.
        this._invalidateFilterAndSort();
    }

    getFolderStore(): FolderStore | null { return this._folderStore; }

    /** Attach the auto-classified folder store. Must be called before groupMode='context'. */
    setAutoFolderStore(store: FolderStore): void {
        this._autoFolderStore = store;
        this._autoFolderStoreSub?.dispose();
        this._autoFolderStoreSub = store.onDidChange(() => this._invalidateFilterAndSort());
        // Same as above: folder-filter results and the Group-by-Context metadata
        // are now stale (the tree this store holds just changed / appeared).
        this._invalidateFilterAndSort();
    }

    getAutoFolderStore(): FolderStore | null { return this._autoFolderStore; }

    /** True when the automatic classifier has produced at least one folder. */
    hasAutoFolders(): boolean {
        return (this._autoFolderStore?.getCached()?.size ?? 0) > 0;
    }

    // ------------------------------------------------------------------
    // Classification in flight (Group by Context spinner)
    // ------------------------------------------------------------------

    /**
     * Tells the view whether a shared classification run is in flight.
     *
     * While it is, **Group by Context** renders nothing but a spinner row: the
     * classification store is written progressively, so any tree built from it
     * mid-run is a partial structure (the reported symptom: a single category
     * while the run was still going). The spinner disappears only when the run
     * reports it is done, which is what `busy = false` means.
     */
    setClassificationBusy(busy: boolean, label?: string): void {
        const nextLabel = busy ? label : undefined;
        if (this._classificationBusy === busy && this._classificationBusyLabel === nextLabel) { return; }
        this._classificationBusy = busy;
        this._classificationBusyLabel = nextLabel;
        this._onDidChangeTreeData.fire();
    }

    /** True while a classification run is in flight (the Context tree shows a spinner). */
    isClassificationBusy(): boolean { return this._classificationBusy; }

    /** Why the classification is running, when known ("Classifying 12 chats…"). */
    getClassificationBusyLabel(): string | undefined { return this._classificationBusyLabel; }

    // ------------------------------------------------------------------
    // Folder rows as checkboxes (Filter by Folder — manual selection)
    // ------------------------------------------------------------------

    /**
     * True while folder rows render checkboxes that drive the folder filter.
     * The view title bar toggles this through `chatwizard.selectFolderFilter`.
     */
    isFolderCheckboxMode(): boolean { return this._folderCheckboxMode; }

    /**
     * Turns the checkbox affordance on folder rows on/off. When off, folder rows
     * carry no checkbox at all (the plain tree the view always had).
     *
     * Leaving the mode **drops the folder selection** the checkboxes made. The
     * checkboxes *are* the selection UI: without this, unticking every row is the
     * only way back, and a forgotten tick keeps hiding nearly every chat with no
     * checkbox left to untick — the tree then looks broken (no `(uncategorized)`,
     * a single date bucket) instead of filtered.
     *
     * The selection is `SessionFilter.folderIds` — the same criterion
     * *Filter Sessions… → Folders… → Select folders…* writes, and the same one the
     * tick boxes render — so that criterion goes with the mode. A **name** filter
     * (`folderName`) is not the checkboxes' and is left alone.
     */
    setFolderCheckboxMode(on: boolean): void {
        if (this._folderCheckboxMode === on) { return; }
        this._folderCheckboxMode = on;
        if (!on) { this._dropFolderIdFilter(); }
        this._onDidChangeTreeData.fire();
    }

    /** Removes the checkbox-driven folder selection from the filter (no event fired). */
    private _dropFolderIdFilter(): void {
        if (!this._filter.folderIds || this._filter.folderIds.length === 0) { return; }
        const rest: SessionFilter = { ...this._filter };
        delete rest.folderIds;
        this._filter = rest;
        this._invalidateFilterAndSort();
    }

    /**
     * True while a folder criterion (`folderIds` or `folderName`) narrows the view.
     *
     * A folder filter can hide *every* chat outside the chosen folders — including
     * the whole `(uncategorized)` bucket and every other date group — so the view
     * must be able to say so and offer a one-click way out
     * ({@link clearFolderFilter}).
     */
    hasFolderFilter(): boolean {
        const f = this._filter;
        return (f.folderIds !== undefined && f.folderIds.length > 0) ||
               (f.folderName !== undefined && f.folderName !== '');
    }

    /**
     * Human-readable summary of the active folder criteria — folder paths for a
     * selection (`"Git/Branching, Docs"`, first three then `+N`), the term for a
     * name filter (`name contains "git"`) — or `null` when none is set.
     */
    getFolderFilterSummary(): string | null {
        const f = this._filter;
        const parts: string[] = [];
        if (f.folderName) { parts.push(`name contains "${f.folderName}"`); }
        if (f.folderIds && f.folderIds.length > 0) {
            const names = f.folderIds.map(id => this._folderPathById(id) ?? id);
            const shown = names.slice(0, 3).join(', ');
            parts.push(names.length > 3 ? `${shown} +${names.length - 3}` : shown);
        }
        return parts.length > 0 ? parts.join(' · ') : null;
    }

    /**
     * Drops both folder criteria and leaves the checkbox selection mode. Every
     * other filter criterion (title, date, tags, …) is kept.
     *
     * @returns `true` when a folder criterion was actually removed.
     */
    clearFolderFilter(): boolean {
        const hadFilter = this.hasFolderFilter();
        const rest: SessionFilter = { ...this._filter };
        delete rest.folderIds;
        delete rest.folderName;
        this._filter = rest;
        this._folderCheckboxMode = false;
        this._invalidateFilterAndSort();
        this._onDidChangeTreeData.fire();
        return hadFilter;
    }

    /** Checkbox state for a folder row, or `undefined` when checkboxes are off. */
    private _checkboxStateFor(folderId: string): vscode.TreeItemCheckboxState | undefined {
        if (!this._folderCheckboxMode) { return undefined; }
        return (this._filter.folderIds ?? []).includes(folderId)
            ? vscode.TreeItemCheckboxState.Checked
            : vscode.TreeItemCheckboxState.Unchecked;
    }

    // ------------------------------------------------------------------
    // Group-by-Context header metadata
    // ------------------------------------------------------------------

    /**
     * Header metadata for **Group by Context**.
     *
     * - **categories** are the topics the classifier computed — top-level folders
     *   of the shared structure that the user did **not** create. A folder you
     *   created is not a category, however high it sits in the tree.
     * - **user folders** are the folders **you** own: every folder of your own
     *   folder tree (both views render it) plus the folders you created/kept
     *   by hand inside the classification tree.
     *
     * Returns `null` while neither tree exists yet, so the view description
     * simply does not mention it.
     */
    getContextTreeStats(): { categories: number; userFolders: number } | null {
        const folders = this._autoFolderStore?.getCached();
        const userTree = this._folderStore?.getCached();
        const userTreeSize = userTree?.size ?? 0;
        if ((folders?.size ?? 0) + userTreeSize === 0) { return null; }

        let categories = 0;
        let userFolders = userTreeSize;
        for (const folder of folders?.values() ?? []) {
            if (folder.manual) {
                // Created/renamed/moved by hand inside the classification tree.
                userFolders++;
                continue;
            }
            if (folder.parentId === null) { categories++; }
        }
        return { categories, userFolders };
    }

    // ------------------------------------------------------------------
    // Group mode
    // ------------------------------------------------------------------

    getGroupMode(): GroupMode { return this._groupMode; }

    setGroupMode(mode: GroupMode): void {
        this._groupMode = mode;
        this._onDidChangeTreeData.fire();
    }

    /**
     * Move `draggedIds` to just before `beforeId` in the full display order.
     * Saves the result to `_manualOrder` so unpinned items keep their new positions.
     */
    reorder(draggedIds: string[], beforeId: string | undefined): void {
        const current = this._buildOrderedSummaries().map(s => s.id);
        const order = current.filter(id => !draggedIds.includes(id));

        if (beforeId !== undefined) {
            const idx = order.indexOf(beforeId);
            idx >= 0 ? order.splice(idx, 0, ...draggedIds) : order.push(...draggedIds);
        } else {
            order.push(...draggedIds);
        }

        this._manualOrder = order;
        // Keep pinned IDs sorted to match the new order
        const pinnedSet = new Set(this._pinnedIds);
        this._pinnedIds = order.filter(id => pinnedSet.has(id));
        this._sortedCache = null;
    }

    // ------------------------------------------------------------------
    // Sort stack
    // ------------------------------------------------------------------

    restoreStack(stack: SortStack): void {
        if (stack.length > 0) { this.sortStack = stack; }
    }

    setSortStack(stack: SortStack): void {
        if (stack.length > 0) { this.sortStack = stack; this._manualOrder = []; this._invalidateSortOnly(); }
    }

    getSortStack(): SortStack {
        return this.sortStack.map(c => ({ ...c }));
    }

    setSortMode(mode: SortMode): void {
        this._invalidateSortOnly();
        this._manualOrder = [];
        if (this.sortStack[0]?.key === mode) {
            const cur = this.sortStack[0].direction;
            this.sortStack = [{ key: mode, direction: cur === 'asc' ? 'desc' : 'asc' }];
        } else {
            this.sortStack = [{ key: mode, direction: DEFAULT_DIRECTION[mode] }];
        }
    }

    getPrimary(): { key: SortKey; direction: SortDirection } {
        const first = this.sortStack[0] ?? { key: 'date' as SortKey, direction: 'desc' as SortDirection };
        return { key: first.key, direction: first.direction };
    }

    // ------------------------------------------------------------------
    // Filters
    // ------------------------------------------------------------------

    setFilter(filter: SessionFilter): void {
        this._filter = filter;
        this._invalidateFilterAndSort();
    }

    clearFilter(): void {
        this._filter = {};
        this._invalidateFilterAndSort();
    }

    getFilter(): SessionFilter { return { ...this._filter }; }

    /**
     * The sessions the view is currently showing — the active filter applied, in
     * display order, **before** the 200-row pagination slice.
     *
     * Commands that act on "what the user sees" (Combine Chats) use this instead
     * of re-implementing the filter: whatever `Filter Sessions…` left in the tree
     * is exactly the set they operate on, and no filter means the whole history.
     */
    getVisibleSummaries(): SessionSummary[] {
        return [...this._buildOrderedSummaries()];
    }

    hasActiveFilter(): boolean {
        const f = this._filter;
        return !!(f.title || f.content || f.dateFrom || f.dateTo || f.model || f.source || f.status ||
                  f.minMessages !== undefined || f.maxMessages !== undefined ||
                  f.hideInterrupted || f.onlyWithWarnings || (f.tags && f.tags.length > 0) ||
                  (f.folderIds && f.folderIds.length > 0) || f.folderName ||
                  f.archivedOnly || f.liveOnly ||
                  f.entity !== undefined || f.entitySessionIds !== undefined);
    }

    /**
     * True when the chat carries a warning the user should see: non-fatal parse
     * errors (⚠) **or** a capped transcript (✂).
     *
     * Both belong to `Filter Sessions… → only with warnings`; a capped chat was
     * excluded while the truncation was only a `parseErrors` string, and it must
     * not become invisible in that filter now that the two states are distinct.
     */
    private _hasWarnings(s: SessionSummary): boolean {
        return !!(s.hasParseErrors || s.isTruncated);
    }

    private _matchesFilter(s: SessionSummary): boolean {
        const f = this._filter;
        if (f.title && !s.title.toLowerCase().includes(f.title.toLowerCase())) { return false; }
        if (f.contentSessionIds !== undefined && !f.contentSessionIds.has(s.id)) { return false; }
        if (f.entitySessionIds !== undefined && !f.entitySessionIds.has(s.id)) { return false; }
        const day = s.updatedAt.slice(0, 10);
        if (f.dateFrom && day < f.dateFrom) { return false; }
        if (f.dateTo && day > f.dateTo) { return false; }
        if (f.model !== undefined && f.model !== '') {
            if (!(s.model ?? '').toLowerCase().includes(f.model.toLowerCase())) { return false; }
        }
        if (f.source && s.source !== f.source) { return false; }
        if (f.status && this.index.getSidecarMeta(s.id)?.status !== f.status) { return false; }
        if (f.minMessages !== undefined && s.messageCount < f.minMessages) { return false; }
        if (f.maxMessages !== undefined && s.messageCount > f.maxMessages) { return false; }
        if (f.hideInterrupted && s.interrupted) { return false; }
        if (f.onlyWithWarnings && !this._hasWarnings(s)) { return false; }
        if (f.tags && f.tags.length > 0) {
            const sessionTags = this.index.getSidecarMeta(s.id)?.tags ?? [];
            if (!f.tags.some(t => sessionTags.includes(t))) { return false; }
        }
        const folderAllowed = this._folderFilterSessionIds();
        if (folderAllowed !== null && !folderAllowed.has(s.id)) { return false; }
        if (f.archivedOnly && !s.archived) { return false; }
        if (f.liveOnly && s.archived) { return false; }
        return true;
    }

    // ------------------------------------------------------------------
    // Folder filter resolution
    // ------------------------------------------------------------------

    /**
     * Session IDs allowed by the folder criteria, or `null` when no folder
     * criterion is set. Computed once per filtered-list rebuild.
     */
    private _folderFilterSessionIds(): ReadonlySet<string> | null {
        if (this._folderFilterIdsCache === undefined) {
            this._folderFilterIdsCache = this._computeFolderFilterSessionIds();
        }
        return this._folderFilterIdsCache;
    }

    private _computeFolderFilterSessionIds(): ReadonlySet<string> | null {
        const f = this._filter;
        const byId = f.folderIds && f.folderIds.length > 0
            ? this._sessionIdsInFolders(f.folderIds)
            : null;
        const byName = f.folderName ? this._sessionIdsInMatchingFolders(f.folderName) : null;
        if (!byId) { return byName; }
        if (!byName) { return byId; }
        // Both ways of choosing folders set → the session must satisfy both.
        const both = new Set<string>();
        for (const id of byId) { if (byName.has(id)) { both.add(id); } }
        return both;
    }

    /**
     * Sessions inside any of `folderIds` — including their subfolders — looked up
     * in both trees (folder IDs are unique across them).
     */
    private _sessionIdsInFolders(folderIds: readonly string[]): ReadonlySet<string> {
        const ids = new Set<string>();
        const wanted = new Set(folderIds);
        for (const store of [this._folderStore, this._autoFolderStore]) {
            const folders = store?.getCached();
            if (!folders) { continue; }
            for (const folderId of wanted) {
                if (!folders.has(folderId)) { continue; }
                for (const sid of this._collectDescendantFolderSessionIds(folderId, folders, new Set())) {
                    ids.add(sid);
                }
            }
        }
        return ids;
    }

    /** Sessions inside every folder whose full path contains `term` (and their subfolders). */
    private _sessionIdsInMatchingFolders(term: string): ReadonlySet<string> {
        const needle = term.toLowerCase();
        const ids = new Set<string>();
        for (const store of [this._folderStore, this._autoFolderStore]) {
            const folders = store?.getCached();
            if (!store || !folders) { continue; }
            for (const folder of folders.values()) {
                const path = store.getPath(folder.id) || folder.name;
                if (!path.toLowerCase().includes(needle)) { continue; }
                for (const sid of this._collectDescendantFolderSessionIds(folder.id, folders, new Set())) {
                    ids.add(sid);
                }
            }
        }
        return ids;
    }

    /** Full path of a folder in either tree (`"Git/Branching"`), or `undefined`. */
    private _folderPathById(folderId: string): string | undefined {
        for (const store of [this._folderStore, this._autoFolderStore]) {
            const folder = store?.getCached()?.get(folderId);
            if (!folder) { continue; }
            return store!.getPath(folderId) || folder.name;
        }
        return undefined;
    }

    private _filterDescription(): string {
        const f = this._filter;
        const parts: string[] = [];
        if (f.title) { parts.push(`title:"${f.title}"`); }
        if (f.content) { parts.push(`contains:"${f.content}"`); }
        if (f.entity) { parts.push(`mentions:${entityFacetLabel(f.entity.type)} "${f.entity.label}"`); }
        if (f.dateFrom || f.dateTo) { parts.push(`date:${f.dateFrom ?? '*'}→${f.dateTo ?? '*'}`); }
        if (f.model) { parts.push(`model:"${f.model}"`); }
        if (f.source) { parts.push(`source:${friendlySourceName(f.source)}`); }
        if (f.minMessages !== undefined || f.maxMessages !== undefined) {
            parts.push(`msgs:${f.minMessages ?? 0}–${f.maxMessages ?? '∞'}`);
        }
        if (f.hideInterrupted) { parts.push('hide:interrupted'); }
        if (f.onlyWithWarnings) { parts.push('warnings only'); }
        if (f.tags && f.tags.length > 0) { parts.push(`tags:${f.tags.map(t => `#${t}`).join(',')}`); }
        if (f.folderName) { parts.push(`folder:"${f.folderName}"`); }
        if (f.folderIds && f.folderIds.length > 0) {
            const names = f.folderIds.map(id => this._folderPathById(id) ?? id);
            const shown = names.slice(0, 3);
            const more = names.length > shown.length ? `, +${names.length - shown.length}` : '';
            parts.push(`folder:${shown.join(',')}${more}`);
        }
        if (f.archivedOnly) { parts.push('archived only'); }
        if (f.liveOnly) { parts.push('live only'); }
        return parts.length > 0 ? `⊘ ${parts.join(' · ')}` : '';
    }

    // ------------------------------------------------------------------
    // Description (shown in TreeView subtitle)
    // ------------------------------------------------------------------

    getDescription(): string {
        const count = this.index.getAllSummaries().length;
        const countPart = `${count.toLocaleString()} session${count === 1 ? '' : 's'}`;
        const sortPart = this.sortStack
            .map(c => `${SHORT_LABEL[c.key]} ${c.direction === 'asc' ? '↑' : '↓'}`)
            .join(' · ');
        const filterPart = this._filterDescription();
        const modePart = this._groupMode === 'context' ? 'context (auto)' : '';
        const right = filterPart ? `${sortPart}  ·  ${filterPart}` : sortPart;
        // Group by Context: how many categories the classifier computed and how
        // many folders are yours. While a run is in flight neither number means
        // anything yet, so the title says what the view is doing instead.
        const classifying = this._groupMode === 'context' && this._classificationBusy;
        const stats = this._groupMode === 'context' && !classifying ? this.getContextTreeStats() : null;
        const statsPart = classifying
            ? 'classifying…'
            : stats
                ? `${stats.categories} categor${stats.categories === 1 ? 'y' : 'ies'}  ·  ` +
                  `${stats.userFolders} user folder${stats.userFolders === 1 ? '' : 's'}`
                : '';
        const tail = [modePart, statsPart].filter(Boolean).join('  ·  ');
        return tail ? `${countPart}  ·  ${right}  ·  ${tail}` : `${countPart}  ·  ${right}`;
    }

    // ------------------------------------------------------------------
    // Cache management
    // ------------------------------------------------------------------

    /** Invalidate only the sort cache — filtered list stays valid (sort-only change). */
    private _invalidateSortOnly(): void {
        this._sortedCache = null;
        this._visibleCount = 200;
    }

    /** Invalidate both filter and sort caches (data or filter change). */
    private _invalidateFilterAndSort(): void {
        this._filteredCache = null;
        this._sortedCache = null;
        this._folderFilterIdsCache = undefined;
        this._visibleCount = 200;
    }

    /** @deprecated Use _invalidateSortOnly or _invalidateFilterAndSort */
    private invalidateSortCache(): void {
        this._invalidateFilterAndSort();
    }

    loadMore(): void {
        this._visibleCount += 200;
        this._onDidChangeTreeData.fire();
    }

    setFilterDebounced(filter: SessionFilter): void {
        this._filter = filter;
        this._invalidateFilterAndSort();
        if (this._filterDebounceTimer) { clearTimeout(this._filterDebounceTimer); }
        this._filterDebounceTimer = setTimeout(() => {
            this._filterDebounceTimer = null;
            this._onDidChangeTreeData.fire();
        }, 150);
    }

    // ------------------------------------------------------------------
    // TreeDataProvider
    // ------------------------------------------------------------------

    refresh(): void { this._onDidChangeTreeData.fire(); }

    getTreeItem(element: SessionTreeNode): vscode.TreeItem { return element; }

    // Required by VS Code for treeView.reveal() to work.
    getParent(element: SessionTreeNode): DateGroupTreeItem | ContextGroupTreeItem | FolderGroupTreeItem | vscode.TreeItem | undefined {
        // When grouping is active, SessionTreeItems are nested under a group header.
        if (element instanceof SessionTreeItem) {
            if (this._groupMode === 'date') {
                const bucket = getDateBucket(sessionActivityIso(element.summary));
                const all = this._buildOrderedSummaries();
                const bucketed = this._buildBuckets(all);
                const grp = bucketed.find(b => b.label === bucket);
                if (grp) { return new DateGroupTreeItem(grp.label, grp.items.length); }
            } else if (this._groupMode === 'branch') {
                const session = this.index.get(element.summary.id);
                return new ContextGroupTreeItem(branchGroupKey(session), 0, 'branch');
            } else if (this._groupMode === 'workItem') {
                const session = this.index.get(element.summary.id);
                if (!session) { return undefined; }
                const pattern = vscode.workspace.getConfiguration('chatwizard').get<string>('workItemPattern', '');
                const keys = extractWorkItemsFromSession(session.title, session.messages, pattern || undefined);
                const key = keys.length > 0 ? keys[0] : '(no work item)';
                return new ContextGroupTreeItem(key, 0, 'workItem');
            } else if (this._groupMode === 'tag') {
                const tags = this.index.getSidecarMeta(element.summary.id)?.tags ?? [];
                const key = tags.length > 0 ? tags[0] : '(untagged)';
                return new ContextGroupTreeItem(key, 0, 'tag');
            } else if (this._groupMode === 'folder') {
                // Find the parent folder for this session
                const parent = this._getParentFolderForSession(element.summary.id);
                if (parent) { return parent; }
                // Session not in any folder → parent is the (uncategorized) group
                return this._makeUncategorizedItem(this._buildOrderedSummaries());
            } else if (this._groupMode === 'context') {
                return this._getParentAutoFolderForSession(element.summary.id);
            }
        }
        if (element instanceof FolderGroupTreeItem && element.folder.parentId) {
            // Return the parent FolderGroupTreeItem for a subfolder
            return element.origin === 'auto'
                ? this._getParentAutoFolderGroup(element.folder.parentId)
                : this._getParentFolderGroup(element.folder.parentId);
        }
        return undefined;
    }

    /** Finds the FolderGroupTreeItem that contains a given session. */
    private _getParentFolderForSession(sessionId: string): FolderGroupTreeItem | undefined {
        const folders = this._folderStore?.getCached();
        if (!folders) { return undefined; }
        const all = this._buildOrderedSummaries();
        for (const folder of folders.values()) {
            if (folder.sessionIds.includes(sessionId)) {
                const descendantIds = this._collectDescendantFolderSessionIds(folder.id, folders, new Set());
                const idSet = new Set(descendantIds);
                const relevant = all.filter(s => idSet.has(s.id));
                const stats = this._computeFolderStats(relevant);
                return new FolderGroupTreeItem(folder, stats, this.index, all, 'user', this._checkboxStateFor(folder.id));
            }
        }
        return undefined;
    }

    /** Builds a FolderGroupTreeItem for a given folder ID. */
    private _getParentFolderGroup(folderId: string): FolderGroupTreeItem | undefined {
        const folders = this._folderStore?.getCached();
        if (!folders) { return undefined; }
        const folder = folders.get(folderId);
        if (!folder) { return undefined; }
        const all = this._buildOrderedSummaries();
        const descendantIds = this._collectDescendantFolderSessionIds(folder.id, folders, new Set());
        const idSet = new Set(descendantIds);
        const relevant = all.filter(s => idSet.has(s.id));
        const stats = this._computeFolderStats(relevant);
        return new FolderGroupTreeItem(folder, stats, this.index, all, 'user', this._checkboxStateFor(folder.id));
    }

    // ------------------------------------------------------------------
    // Auto-classified (context) tree helpers
    // ------------------------------------------------------------------

    /** Finds the auto-classified folder that directly contains a session. */
    private _getParentAutoFolderForSession(sessionId: string): FolderGroupTreeItem | vscode.TreeItem | undefined {
        const folders = this._autoFolderStore?.getCached();
        if (folders) {
            for (const folder of folders.values()) {
                if (folder.sessionIds.includes(sessionId)) {
                    return this._makeAutoFolderItem(folder, folders);
                }
            }
        }
        // Group by Context also renders the user's own folders, so a chat filed
        // there resolves to that folder row before the (unclassified) bucket.
        const userParent = this._getParentFolderForSession(sessionId);
        if (userParent) { return userParent; }
        if (!folders) { return undefined; }
        // Session not placed in the auto tree (yet) → parent is the (unclassified) bucket
        return this._makeAutoUnclassifiedItem(this._buildOrderedSummaries());
    }

    /** Builds an auto-classified FolderGroupTreeItem for a given folder ID. */
    private _getParentAutoFolderGroup(folderId: string): FolderGroupTreeItem | undefined {
        const folders = this._autoFolderStore?.getCached();
        if (!folders) { return undefined; }
        const folder = folders.get(folderId);
        if (!folder) { return undefined; }
        return this._makeAutoFolderItem(folder, folders);
    }

    /** Creates a context-mode folder item (stats computed from all descendants). */
    private _makeAutoFolderItem(
        folder: SessionFolder,
        folders: Map<string, SessionFolder>,
    ): FolderGroupTreeItem {
        const all = this._buildOrderedSummaries();
        const idSet = new Set(this._collectDescendantFolderSessionIds(folder.id, folders, new Set()));
        const relevant = all.filter(s => idSet.has(s.id));
        const stats = this._computeFolderStats(relevant);
        return new FolderGroupTreeItem(folder, stats, this.index, all, 'auto', this._checkboxStateFor(folder.id));
    }

    /**
     * Root-level items for groupMode='context': the classifier's topic folders
     * **plus the user's own folders**.
     *
     * A folder the user creates is theirs, not a classification category — but it
     * must survive switching between **Group by Folder** and **Group by Context**:
     * your folder tree is stored once (`chatwizard-folders.json`) and both views
     * render it. That is why a folder created in either view shows up in both.
     *
     * When neither tree exists yet, a placeholder item explains how it fills up.
     */
    private _buildAutoFolderGroups(): SessionTreeNode[] {
        const folders = this._autoFolderStore?.getCached();
        const userFolders = this._folderStore?.getCached();
        const items: SessionTreeNode[] = [];

        if (folders && folders.size > 0) {
            const roots = Array.from(folders.values())
                .filter(f => f.parentId === null)
                .sort((a, b) => a.name.localeCompare(b.name));
            for (const folder of roots) {
                items.push(this._makeAutoFolderItem(folder, folders));
            }
        }

        // Your own folders, rendered after the computed categories. `origin`
        // 'user' makes every folder action edit your tree, exactly like in
        // Group by Folder (create subfolder, rename, delete, move chats…).
        if (userFolders && userFolders.size > 0) {
            const userRoots = Array.from(userFolders.values())
                .filter(f => f.parentId === null)
                .sort((a, b) => a.name.localeCompare(b.name));
            for (const folder of userRoots) {
                items.push(this._makeUserFolderItem(folder, userFolders));
            }
        }

        if (folders && folders.size > 0) {
            // Sessions that are in neither tree (new since the last run, released
            // from a folder, or orphaned by a deleted one) stay visible here. A
            // chat filed in one of *your* folders is not "unclassified" — it is
            // listed under that folder above.
            const unclassified = this._autoUnclassifiedSummaries(this._buildOrderedSummaries(), folders)
                .filter(s => !this._isInUserFolder(s.id, userFolders));
            if (unclassified.length > 0) {
                items.push(this._makeAutoUnclassifiedItem(unclassified));
            }
        }

        return items.length > 0 ? items : [this._makeAutoClassifyPlaceholder()];
    }

    /** True when `sessionId` sits in a folder of the user's own tree. */
    private _isInUserFolder(sessionId: string, userFolders: Map<string, SessionFolder> | null | undefined): boolean {
        if (!userFolders) { return false; }
        for (const folder of userFolders.values()) {
            if (folder.sessionIds.includes(sessionId)) { return true; }
        }
        return false;
    }

    /** A folder row of the user's own tree (used by Group by Context too). */
    private _makeUserFolderItem(
        folder: SessionFolder,
        folders: Map<string, SessionFolder>,
    ): FolderGroupTreeItem {
        const all = this._buildOrderedSummaries();
        const idSet = new Set(this._collectDescendantFolderSessionIds(folder.id, folders, new Set()));
        const stats = this._computeFolderStats(all.filter(s => idSet.has(s.id)));
        return new FolderGroupTreeItem(folder, stats, this.index, all, 'user', this._checkboxStateFor(folder.id));
    }

    /** Sessions not assigned to any folder of the auto tree. */
    private _autoUnclassifiedSummaries(
        summaries: SessionSummary[],
        folders: Map<string, SessionFolder>,
    ): SessionSummary[] {
        const assigned = new Set<string>();
        for (const folder of folders.values()) {
            for (const id of folder.sessionIds) { assigned.add(id); }
        }
        return summaries.filter(s => !assigned.has(s.id));
    }

    /** The `(unclassified)` bucket shown in context mode. */
    private _makeAutoUnclassifiedItem(uncategorized: SessionSummary[]): vscode.TreeItem {
        const item = new vscode.TreeItem(
            '(unclassified)',
            vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.id = 'autoFolder:__unclassified__';
        const dateLabel = dateRangeLabel(uncategorized);
        item.description = dateLabel
            ? `${uncategorized.length} session${uncategorized.length === 1 ? '' : 's'} · ${dateLabel}`
            : `${uncategorized.length} session${uncategorized.length === 1 ? '' : 's'}`;
        item.iconPath = new vscode.ThemeIcon('question');
        item.contextValue = 'autoFolderUnclassified';
        const tooltip = new vscode.MarkdownString(
            `**Unclassified**\n\n${uncategorized.length} session${uncategorized.length === 1 ? '' : 's'} the auto-classifier has not placed in a folder.\n\n` +
            'They are picked up on the next classification run, or drop them onto a folder now.',
        );
        tooltip.isTrusted = true;
        item.tooltip = tooltip;
        return item;
    }

    /** Shown in context mode before the first classification completed. */
    private _makeAutoClassifyPlaceholder(): vscode.TreeItem {
        const item = new vscode.TreeItem(
            '(not classified yet)',
            vscode.TreeItemCollapsibleState.None,
        );
        item.id = 'autoFolder:__pending__';
        item.description = 'classifying in the background…';
        item.iconPath = new vscode.ThemeIcon('loading~spin');
        item.contextValue = 'autoFolderPending';
        const tooltip = new vscode.MarkdownString(
            '**Context auto-classification**\n\n' +
            'ChatWizard groups the whole chat history into topic folders from the same classification the ' +
            'Knowledge Base uses. The tree is built in the background; chats the Knowledge Base already ' +
            'classified are reused without another model call.',
        );
        tooltip.isTrusted = true;
        item.tooltip = tooltip;
        return item;
    }

    /** Child items of an auto-classified folder: subfolders, then sessions in the view's sort order. */
    private _getAutoFolderChildren(element: FolderGroupTreeItem): SessionTreeNode[] {
        const folders = this._autoFolderStore?.getCached();
        if (!folders) { return []; }

        const pinnedSet = new Set(this._pinnedIds);
        const result: SessionTreeNode[] = [];

        const subfolders = element.folder.childFolderIds
            .map(id => folders.get(id))
            .filter((f): f is SessionFolder => f !== undefined)
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const sub of subfolders) {
            result.push(this._makeAutoFolderItem(sub, folders));
        }

        const all = this._buildOrderedSummaries();
        const sessionIdsInFolder = new Set(element.folder.sessionIds);
        // The group's chats follow the sort button (pins on top) — see
        // `_inViewOrder`; this used to re-sort by `updatedAt` alone.
        const sessions = this._inViewOrder(
            all.filter(s => sessionIdsInFolder.has(s.id)), pinnedSet);
        for (const s of sessions) {
            result.push(new SessionTreeItem(s, pinnedSet.has(s.id), this.extensionUri,
                this.index.getSidecarMeta(s.id)?.tags,
                this.index.getSidecarMeta(s.id)?.summary,
                this.index.getSidecarMeta(s.id)?.status));
        }

        return result;
    }

    private _buildOrderedSummaries(): SessionSummary[] {
        if (this._sortedCache !== null) {
            return this._sortedCache;
        }

        // Use cached filtered list when only sort changed (Item 9).
        if (this._filteredCache === null) {
            const all = this.index.getAllSummaries();
            this._filteredCache = this.hasActiveFilter()
                ? all.filter(s => this._matchesFilter(s))
                : all;
        }
        let summaries = this._filteredCache;

        // If the user has manually reordered via drag-and-drop, honour that order.
        if (this._manualOrder.length > 0) {
            const byId = new Map(summaries.map(s => [s.id, s]));
            const ordered = this._manualOrder
                .map(id => byId.get(id))
                .filter((s): s is SessionSummary => s !== undefined);
            // Append sessions that arrived after the last drag (not yet in manual order)
            const inManual = new Set(this._manualOrder);
            const extras = summaries.filter(s => !inManual.has(s.id));
            this._sortedCache = [...ordered, ...extras];
            return this._sortedCache;
        }

        const pinnedSet = new Set(this._pinnedIds);
        const pinned = this._pinnedIds
            .map(id => summaries.find(s => s.id === id))
            .filter(Boolean) as SessionSummary[];
        const unpinned = summaries.filter(s => !pinnedSet.has(s.id));

        unpinned.sort((a, b) => {
            for (const criterion of this.sortStack) {
                const raw = compareBy(criterion.key, a, b);
                if (raw !== 0) { return criterion.direction === 'asc' ? raw : -raw; }
            }
            return 0;
        });

        this._sortedCache = [...pinned, ...unpinned];
        return this._sortedCache;
    }

    /**
     * Orders one group's chats the way the view draws them: pinned first (in
     * pin order), then the order `candidates` arrived in.
     *
     * Every caller passes a **filter of `_buildOrderedSummaries()`**, so that
     * arrival order is already the view's own: pins, the sort stack, and a
     * manual drag order when the user has one. Group rows used to re-sort their
     * children by `updatedAt` alone, which made the toolbar's sort button look
     * dead in every grouping mode except the flat list — sorting by title,
     * model, length or workspace changed nothing inside a date bucket, a
     * folder, or the `(uncategorized)` / `(unclassified)` buckets. Pins keep
     * floating to the top of their group, exactly as in the flat list.
     */
    private _inViewOrder(
        candidates: SessionSummary[],
        pinnedSet: Set<string> = new Set(this._pinnedIds),
    ): SessionSummary[] {
        if (pinnedSet.size === 0) { return candidates; }
        return [
            ...candidates.filter(s => pinnedSet.has(s.id)),
            ...candidates.filter(s => !pinnedSet.has(s.id)),
        ];
    }

    /** Groups a sorted list of summaries into date buckets. */
    private _buildBuckets(summaries: SessionSummary[]): { label: string; items: SessionSummary[] }[] {
        const bucketMap = new Map<string, SessionSummary[]>();
        for (const s of summaries) {
            // Bucket on the *activity* stamp (`updatedAt`, or `createdAt` when
            // that is missing/unusable) — the same value the date sort orders by,
            // so a row is never filed under a bucket its order disagrees with.
            const label = getDateBucket(sessionActivityIso(s));
            let arr = bucketMap.get(label);
            if (!arr) { arr = []; bucketMap.set(label, arr); }
            arr.push(s);
        }
        return Array.from(bucketMap.entries())
            .map(([label, items]) => ({ label, items }))
            .sort((a, b) => dateBucketOrder(a.label) - dateBucketOrder(b.label));
    }

    /** Groups summaries by branch (from gitContext or chronicleData). */
    private _buildBranchGroups(summaries: SessionSummary[]): ContextGroupTreeItem[] {
        const groupMap = new Map<string, number>();
        for (const s of summaries) {
            const key = branchGroupKey(this.index.get(s.id));
            groupMap.set(key, (groupMap.get(key) ?? 0) + 1);
        }
        return Array.from(groupMap.entries())
            .sort((a, b) => {
                // '[no branch recorded]' sorts last
                if (a[0] === '[no branch recorded]') { return 1; }
                if (b[0] === '[no branch recorded]') { return -1; }
                return b[1] - a[1]; // descending by count
            })
            .map(([key, count]) => new ContextGroupTreeItem(key, count, 'branch'));
    }

    /** Groups summaries by extracted work-item IDs. */
    private _buildWorkItemGroups(summaries: SessionSummary[]): ContextGroupTreeItem[] {
        const pattern = vscode.workspace.getConfiguration('chatwizard').get<string>('workItemPattern', '');
        const groupMap = new Map<string, number>();
        for (const s of summaries) {
            const session = this.index.get(s.id);
            if (!session) { continue; }
            const keys = extractWorkItemsFromSession(session.title, session.messages, pattern || undefined);
            if (keys.length === 0) {
                groupMap.set('(no work item)', (groupMap.get('(no work item)') ?? 0) + 1);
            } else {
                for (const key of keys) {
                    groupMap.set(key, (groupMap.get(key) ?? 0) + 1);
                }
            }
        }
        return Array.from(groupMap.entries())
            .sort((a, b) => {
                if (a[0] === '(no work item)') { return 1; }
                if (b[0] === '(no work item)') { return -1; }
                return b[1] - a[1];
            })
            .map(([key, count]) => new ContextGroupTreeItem(key, count, 'workItem'));
    }

    /** Groups summaries by tag. Sessions with multiple tags appear in each tag's group.
     *  Sessions with no tags are grouped under '(untagged)'. */
    private _buildTagGroups(summaries: SessionSummary[]): ContextGroupTreeItem[] {
        const groupMap = new Map<string, number>();
        for (const s of summaries) {
            const tags = this.index.getSidecarMeta(s.id)?.tags;
            if (!tags || tags.length === 0) {
                groupMap.set('(untagged)', (groupMap.get('(untagged)') ?? 0) + 1);
            } else {
                for (const tag of tags) {
                    groupMap.set(tag, (groupMap.get(tag) ?? 0) + 1);
                }
            }
        }
        return Array.from(groupMap.entries())
            .sort((a, b) => {
                if (a[0] === '(untagged)') { return 1; }
                if (b[0] === '(untagged)') { return -1; }
                return a[0].localeCompare(b[0]); // alphabetical
            })
            .map(([key, count]) => new ContextGroupTreeItem(key, count, 'tag'));
    }

    /** Builds folder group tree items. Root-level folders with stats. */
    private _buildFolderGroups(summaries: SessionSummary[]): FolderGroupTreeItem[] {
        if (!this._folderStore) { return []; }
        const folders = this._folderStore.getCached();
        if (!folders) { return []; }

        const rootFolders = Array.from(folders.values())
            .filter(f => f.parentId === null)
            .sort((a, b) => a.name.localeCompare(b.name));

        // Collect session IDs that are already assigned to any folder
        const assignedIds = new Set<string>();
        for (const f of folders.values()) {
            for (const sid of f.sessionIds) {
                assignedIds.add(sid);
            }
        }

        const items = rootFolders.map(f => {
            // Compute stats asynchronously — but for sync rendering use synchronous best-effort
            const descendantIds = this._collectDescendantFolderSessionIds(f.id, folders, new Set());
            const idSet = new Set(descendantIds);
            const relevant = summaries.filter(s => idSet.has(s.id));
            const stats = this._computeFolderStats(relevant);
            return new FolderGroupTreeItem(f, stats, this.index, summaries, 'user', this._checkboxStateFor(f.id));
        });

        // Add uncategorized group at the end
        const uncategorized = summaries.filter(s => !assignedIds.has(s.id));
        if (uncategorized.length > 0) {
            items.push(this._makeUncategorizedItem(summaries) as unknown as FolderGroupTreeItem);
        }

        return items;
    }

    /** Creates a TreeItem representing the (uncategorized) group. */
    private _makeUncategorizedItem(summaries: SessionSummary[]): vscode.TreeItem {
        const uncategorized = summaries.filter(s => {
            if (!this._folderStore) { return true; }
            const folders = this._folderStore.getCached();
            if (!folders) { return true; }
            const assignedIds = new Set<string>();
            for (const f of folders.values()) {
                for (const sid of f.sessionIds) {
                    assignedIds.add(sid);
                }
            }
            return !assignedIds.has(s.id);
        });
        const tooltip = new vscode.MarkdownString(
            `**📁 Uncategorized**\n\n${uncategorized.length} session${uncategorized.length === 1 ? '' : 's'} not assigned to any folder.`
        );
        tooltip.isTrusted = true;
        const item = new vscode.TreeItem(
            '(uncategorized)',
            vscode.TreeItemCollapsibleState.Expanded
        );
        item.id = 'folder:__uncategorized__';
        const dateLabel = dateRangeLabel(uncategorized);
        const desc = dateLabel
            ? `${uncategorized.length} session${uncategorized.length === 1 ? '' : 's'} · ${dateLabel}`
            : `${uncategorized.length} session${uncategorized.length === 1 ? '' : 's'}`;
        item.description = desc;
        item.iconPath = new vscode.ThemeIcon('folder-library');
        item.contextValue = 'folderUncategorized';
        item.tooltip = tooltip;
        return item;
    }

    /** Recursively collects all descendant session IDs for a folder. Synchronous version. */
    private _collectDescendantFolderSessionIds(
        folderId: string,
        map: Map<string, SessionFolder>,
        visited: Set<string>
    ): string[] {
        if (visited.has(folderId)) { return []; }
        visited.add(folderId);
        const folder = map.get(folderId);
        if (!folder) { return []; }
        const result = [...folder.sessionIds];
        for (const childId of folder.childFolderIds) {
            result.push(...this._collectDescendantFolderSessionIds(childId, map, visited));
        }
        return result;
    }

    /** Formats bytes to a human-readable string. */
    private _formatBytes(bytes: number): string {
        if (bytes === 0) { return '0 B'; }
        const units = ['B', 'KB', 'MB', 'GB'];
        const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
        const val = bytes / Math.pow(1024, i);
        return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
    }

    /** Computes FolderStats (size, sources, models, date range) from a list of summaries. */
    private _computeFolderStats(summaries: SessionSummary[]): FolderStats {
        let totalSizeBytes = 0;
        const sources = new Set<string>();
        const models = new Set<string>();
        let minDate: string | undefined;
        let maxDate: string | undefined;
        for (const s of summaries) {
            if (s.fileSizeBytes !== undefined) { totalSizeBytes += s.fileSizeBytes; }
            sources.add(s.source);
            if (s.model) { models.add(s.model); }
            const d = s.updatedAt.slice(0, 10);
            if (!minDate || d < minDate) { minDate = d; }
            if (!maxDate || d > maxDate) { maxDate = d; }
        }
        return {
            totalChats: summaries.length,
            totalSizeBytes,
            totalSizeFormatted: this._formatBytes(totalSizeBytes),
            sources: Array.from(sources).sort(),
            models: Array.from(models).sort(),
            minDate,
            maxDate,
        };
    }

    /** True if at least one session has branch data (from gitContext or chronicleData). */
    hasBranchData(): boolean {
        for (const s of this.index.getAllSummaries()) {
            const session = this.index.get(s.id);
            if (session?.gitContext?.branch ?? session?.chronicleData?.branch) { return true; }
        }
        return false;
    }

    /** True if at least one session has extractable work-item IDs. */
    hasWorkItems(): boolean {
        const pattern = vscode.workspace.getConfiguration('chatwizard').get<string>('workItemPattern', '');
        for (const s of this.index.getAllSummaries()) {
            const session = this.index.get(s.id);
            if (!session) { continue; }
            if (extractWorkItemsFromSession(session.title, session.messages, pattern || undefined).length > 0) { return true; }
        }
        return false;
    }

    /** True if at least one session has at least one tag. */
    hasTags(): boolean {
        for (const s of this.index.getAllSummaries()) {
            const tags = this.index.getSidecarMeta(s.id)?.tags;
            if (tags && tags.length > 0) { return true; }
        }
        return false;
    }

    /** Returns child items for a folder: subfolder groups + session items. */
    private _getFolderChildren(element: FolderGroupTreeItem): SessionTreeNode[] {
        const all = this._buildOrderedSummaries();
        const pinnedSet = new Set(this._pinnedIds);
        const result: SessionTreeNode[] = [];

        const folders = this._folderStore?.getCached();
        if (!folders) { return []; }

        // Add subfolder items first
        const subfolders = element.folder.childFolderIds
            .map(id => folders.get(id))
            .filter((f): f is SessionFolder => f !== undefined)
            .sort((a, b) => a.name.localeCompare(b.name));

        for (const sub of subfolders) {
            const descendantIds = this._collectDescendantFolderSessionIds(sub.id, folders, new Set());
            const idSet = new Set(descendantIds);
            const relevant = all.filter(s => idSet.has(s.id));
            const stats = this._computeFolderStats(relevant);
            result.push(new FolderGroupTreeItem(sub, stats, this.index, all, 'user', this._checkboxStateFor(sub.id)));
        }

        // Add session items directly in this folder, in the view's own order
        // (sort stack + pins), not a second "newest first" opinion.
        const sessionIdsInFolder = new Set(element.folder.sessionIds);
        const sessions = this._inViewOrder(
            all.filter(s => sessionIdsInFolder.has(s.id)), pinnedSet);
        for (const s of sessions) {
            result.push(new SessionTreeItem(s, pinnedSet.has(s.id), this.extensionUri,
                this.index.getSidecarMeta(s.id)?.tags,
                this.index.getSidecarMeta(s.id)?.summary,
                this.index.getSidecarMeta(s.id)?.status));
        }

        return result;
    }

    getChildren(element?: SessionTreeNode): SessionTreeNode[] {
        if (this._loading) {
            return [new LoadingTreeItem()];
        }

        // When a DateGroupTreeItem is expanded, return its session children in
        // the view's own order: the sort button applies inside a bucket too
        // (date ↓ is only the default), and pins stay on top of the bucket.
        if (element instanceof DateGroupTreeItem) {
            const all = this._buildOrderedSummaries();
            const pinnedSet = new Set(this._pinnedIds);
            const bucketItems = this._inViewOrder(
                all.filter(s => getDateBucket(sessionActivityIso(s)) === element.bucketLabel),
                pinnedSet,
            );
            return bucketItems
                .map(s => new SessionTreeItem(s, pinnedSet.has(s.id), this.extensionUri, this.index.getSidecarMeta(s.id)?.tags, this.index.getSidecarMeta(s.id)?.summary, this.index.getSidecarMeta(s.id)?.status));
        }

        // When a ContextGroupTreeItem is expanded, return matching session children
        if (element instanceof ContextGroupTreeItem) {
            const all = this._buildOrderedSummaries();
            const pinnedSet = new Set(this._pinnedIds);
            const pattern = vscode.workspace.getConfiguration('chatwizard').get<string>('workItemPattern', '');
            const matched = all.filter(s => {
                if (element.groupMode === 'branch') {
                    const session = this.index.get(s.id);
                    if (!session) { return false; }
                    return branchGroupKey(session) === element.groupKey;
                } else if (element.groupMode === 'tag') {
                    const tags = this.index.getSidecarMeta(s.id)?.tags ?? [];
                    return tags.length === 0
                        ? element.groupKey === '(untagged)'
                        : tags.includes(element.groupKey);
                } else {
                    const session = this.index.get(s.id);
                    if (!session) { return false; }
                    const keys = extractWorkItemsFromSession(session.title, session.messages, pattern || undefined);
                    return keys.length === 0
                        ? element.groupKey === '(no work item)'
                        : keys.includes(element.groupKey);
                }
            });
            return this._inViewOrder(matched, pinnedSet)
                .map(s => new SessionTreeItem(s, pinnedSet.has(s.id), this.extensionUri, this.index.getSidecarMeta(s.id)?.tags, this.index.getSidecarMeta(s.id)?.summary, this.index.getSidecarMeta(s.id)?.status));
        }

        // When a FolderGroupTreeItem is expanded, return subfolder items + session children
        if (element instanceof FolderGroupTreeItem) {
            return element.origin === 'auto'
                ? this._getAutoFolderChildren(element)
                : this._getFolderChildren(element);
        }

        // When the (uncategorized) group is expanded, return unassigned sessions
        if (element instanceof vscode.TreeItem && element.id === 'folder:__uncategorized__') {
            const all = this._buildOrderedSummaries();
            const pinnedSet = new Set(this._pinnedIds);
            const folders = this._folderStore?.getCached();
            if (!folders) { return []; }
            const assignedIds = new Set<string>();
            for (const f of folders.values()) {
                for (const sid of f.sessionIds) {
                    assignedIds.add(sid);
                }
            }
            const uncategorized = this._inViewOrder(
                all.filter(s => !assignedIds.has(s.id)), pinnedSet);
            return uncategorized.map(s => new SessionTreeItem(s, pinnedSet.has(s.id), this.extensionUri,
                this.index.getSidecarMeta(s.id)?.tags,
                this.index.getSidecarMeta(s.id)?.summary,
                this.index.getSidecarMeta(s.id)?.status));
        }

        // When the (unclassified) bucket is expanded, return sessions the auto
        // classifier has not placed in any folder — minus the ones filed in one of
        // *your* folders: those are listed under that folder row, which is also
        // how the bucket's own count and date range are computed.
        if (element instanceof vscode.TreeItem && element.id === 'autoFolder:__unclassified__') {
            const folders = this._autoFolderStore?.getCached();
            if (!folders) { return []; }
            const pinnedSet = new Set(this._pinnedIds);
            const userFolders = this._folderStore?.getCached();
            const unclassified = this._inViewOrder(
                this._autoUnclassifiedSummaries(this._buildOrderedSummaries(), folders)
                    .filter(s => !this._isInUserFolder(s.id, userFolders)),
                pinnedSet,
            );
            return unclassified.map(s => new SessionTreeItem(s, pinnedSet.has(s.id), this.extensionUri,
                this.index.getSidecarMeta(s.id)?.tags,
                this.index.getSidecarMeta(s.id)?.summary,
                this.index.getSidecarMeta(s.id)?.status));
        }

        if (element) { return []; }

        // A classification run is in flight: the structure it is writing is
        // partial, so no topic folder is rendered — a single animated spinner row
        // says what the view is doing, for as long as the run lasts.
        if (this._groupMode === 'context' && this._classificationBusy) {
            return [new ClassifyingTreeItem(this._classificationBusyLabel)];
        }

        const pinnedSet = new Set(this._pinnedIds);
        const all = this._buildOrderedSummaries();

        // Grouped view
        if (this._groupMode === 'date') {
            const buckets = this._buildBuckets(all);
            return buckets.map(b => new DateGroupTreeItem(b.label, b.items.length));
        }
        if (this._groupMode === 'branch') {
            return this._buildBranchGroups(all);
        }
        if (this._groupMode === 'workItem') {
            return this._buildWorkItemGroups(all);
        }
        if (this._groupMode === 'tag') {
            return this._buildTagGroups(all);
        }
        if (this._groupMode === 'folder') {
            return this._buildFolderGroups(all);
        }
        if (this._groupMode === 'context') {
            return this._buildAutoFolderGroups();
        }

        // Flat view (original behaviour with pagination)
        const visible = all.slice(0, this._visibleCount);
        const items: SessionTreeNode[] = visible.map(s => new SessionTreeItem(s, pinnedSet.has(s.id), this.extensionUri, this.index.getSidecarMeta(s.id)?.tags, this.index.getSidecarMeta(s.id)?.summary, this.index.getSidecarMeta(s.id)?.status));
        const remaining = all.length - visible.length;
        if (remaining > 0) {
            items.push(new LoadMoreTreeItem(remaining));
        }
        return items;
    }

    /** Returns sessions in the same order as the tree view (sort, pins, filters applied). */
    getSortedSummaries(): SessionSummary[] {
        return this._buildOrderedSummaries();
    }

    /**
     * Every session under a tree row, in tree order and de-duplicated.
     *
     * **Export Group to Markdown…** uses this for rows that are not folders — a
     * date bucket ("Last Week"), a branch / tag / work-item group, or the system
     * `(uncategorized)` / `(unclassified)` buckets. Walking `getChildren` means
     * the exported file holds exactly the chats the row expands to, using the
     * view's own grouping rules instead of a second copy of them (which is how
     * the branch groups once exported/expanded to nothing: the filter read
     * `chronicleData` while the grouping read `gitContext`).
     *
     * Cycle-safe — a broken folder tree can point back at itself — and depth
     * capped, so a corrupt tree can never hang the export.
     */
    getSessionsUnderNode(element: SessionTreeNode): SessionSummary[] {
        const sessions: SessionSummary[] = [];
        const seenSessions = new Set<string>();
        const seenNodes = new Set<SessionTreeNode>();

        const walk = (node: SessionTreeNode, depth: number): void => {
            if (depth > MAX_NODE_WALK_DEPTH || seenNodes.has(node)) { return; }
            seenNodes.add(node);
            for (const child of this.getChildren(node)) {
                if (child instanceof SessionTreeItem) {
                    if (seenSessions.has(child.summary.id)) { continue; }
                    seenSessions.add(child.summary.id);
                    sessions.push(child.summary);
                } else if (child instanceof LoadMoreTreeItem) {
                    continue; // pagination row — not a group
                } else {
                    walk(child, depth + 1);
                }
            }
        };

        walk(element, 0);
        return sessions;
    }

    /** Returns true when any non-flat grouping is active. */
    isGrouped(): boolean {
        return this._groupMode !== 'none';
    }
}
