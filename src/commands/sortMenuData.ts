// src/commands/sortMenuData.ts
//
// Data layer for the Sessions view's single "Sort Sessions…" button.
//
// The Sessions toolbar used to carry one button per sort field (15 commands:
// field × { base, .asc, .desc }, each shown by a `when` clause). It now carries
// one button whose quickPick offers every field × direction plus the multi-key
// builder, so this module builds that option list. It performs no VS Code API
// calls, which keeps the ordering and labelling rules unit-testable.

import type { SortCriterion, SortDirection, SortKey } from '../views/sessionTreeProvider';
import { DEFAULT_DIRECTION } from '../views/sessionTreeProvider';

/** One selectable sort criterion in the menu. */
export interface SortMenuItem {
    /** Sort key applied when the item is picked. */
    readonly key: SortKey;
    /** Direction applied when the item is picked. */
    readonly direction: SortDirection;
    /** Primary line, e.g. "Date ↓". */
    readonly label: string;
    /** Secondary line explaining the order, e.g. "newest first". */
    readonly description: string;
    /** True when the item matches the view's current primary sort. */
    readonly isCurrent: boolean;
}

/**
 * Fields offered one-click in the menu — the same set the removed per-field
 * toolbar buttons covered. `source` stays reachable through the multi-key
 * builder ("Configure Sort Order…"), exactly as it was before.
 */
export const SORT_MENU_KEYS: readonly SortKey[] = ['date', 'workspace', 'length', 'title', 'model'];

/** The sort applied by the menu's "Reset to Default" entry. */
export const DEFAULT_SORT: SortCriterion = { key: 'date', direction: DEFAULT_DIRECTION.date };

const KEY_LABELS: Record<SortKey, string> = {
    date: 'Date',
    workspace: 'Workspace',
    length: 'Length',
    title: 'Title',
    model: 'Model',
    source: 'Source',
};

const DIRECTION_ARROWS: Record<SortDirection, string> = { asc: '↑', desc: '↓' };

/** Plain-language reading of each direction, per field. */
const DIRECTION_HINTS: Record<SortKey, Record<SortDirection, string>> = {
    date: { asc: 'oldest first', desc: 'newest first' },
    workspace: { asc: 'A → Z', desc: 'Z → A' },
    length: { asc: 'fewest messages first', desc: 'most messages first' },
    title: { asc: 'A → Z', desc: 'Z → A' },
    model: { asc: 'A → Z', desc: 'Z → A' },
    source: { asc: 'A → Z', desc: 'Z → A' },
};

/** Formats a criterion the way the menu shows it, e.g. `Date ↓`. */
export function formatSortCriterion(criterion: SortCriterion): string {
    return `${KEY_LABELS[criterion.key]} ${DIRECTION_ARROWS[criterion.direction]}`;
}

/**
 * Builds the full option list: two entries per field — the field's customary
 * direction first, so the most likely pick sits at the top — each flagged when
 * it is the sort currently applied.
 */
export function buildSortMenuItems(current: SortCriterion): SortMenuItem[] {
    const items: SortMenuItem[] = [];
    for (const key of SORT_MENU_KEYS) {
        const preferred = DEFAULT_DIRECTION[key];
        const other: SortDirection = preferred === 'asc' ? 'desc' : 'asc';
        for (const direction of [preferred, other]) {
            items.push({
                key,
                direction,
                label: `${KEY_LABELS[key]} ${DIRECTION_ARROWS[direction]}`,
                description: DIRECTION_HINTS[key][direction],
                isCurrent: current.key === key && current.direction === direction,
            });
        }
    }
    return items;
}
