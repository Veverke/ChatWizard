// test/unit/sortMenuData.test.ts
//
// Unit tests for the Sessions view's merged sort menu.
//
// The view title used to carry one button per sort field (each with `.asc` /
// `.desc` command variants). It now carries a single "Sort Sessions…" button
// whose quickPick offers every field × direction. These tests pin down the
// option list that menu builds:
//   1. every field the old buttons covered is still offered, in both directions;
//   2. the field's customary direction comes first (top of the list);
//   3. labels/descriptions are user-facing and never empty;
//   4. exactly one entry — the applied sort — is flagged as current;
//   5. a sort that has no menu entry (source / multi-key) flags nothing.

import * as assert from 'assert';
import {
    buildSortMenuItems,
    DEFAULT_SORT,
    formatSortCriterion,
    SORT_MENU_KEYS,
} from '../../src/commands/sortMenuData';
import { DEFAULT_DIRECTION } from '../../src/views/sessionTreeProvider';
import type { SortCriterion, SortDirection } from '../../src/views/sessionTreeProvider';

const ALL_SORT_CRITERIA: SortCriterion[] = [
    { key: 'date', direction: 'desc' },
    { key: 'workspace', direction: 'asc' },
    { key: 'length', direction: 'desc' },
    { key: 'title', direction: 'asc' },
    { key: 'model', direction: 'asc' },
];

function criterionId(c: { key: string; direction: SortDirection }): string {
    return `${c.key}:${c.direction}`;
}

suite('sortMenuData — option coverage', () => {

    test('offers every field the removed per-field buttons covered', () => {
        const keys = new Set(buildSortMenuItems(DEFAULT_SORT).map(i => i.key));
        assert.deepStrictEqual(
            [...keys].sort(),
            [...SORT_MENU_KEYS].sort(),
            'the menu must cover exactly the fields the toolbar buttons used to expose',
        );
    });

    test('offers both directions for every field, with no duplicates', () => {
        const items = buildSortMenuItems({ key: 'title', direction: 'asc' });
        assert.strictEqual(items.length, SORT_MENU_KEYS.length * 2, 'expected two entries per field');

        const ids = items.map(criterionId);
        assert.strictEqual(new Set(ids).size, ids.length, 'menu entries must be unique');
    });

    test("the field's customary direction is listed first", () => {
        const items = buildSortMenuItems({ key: 'title', direction: 'asc' });
        for (const key of SORT_MENU_KEYS) {
            const pair = items.filter(i => i.key === key);
            assert.strictEqual(pair.length, 2, `expected two entries for "${key}"`);
            assert.strictEqual(
                pair[0].direction,
                DEFAULT_DIRECTION[key],
                `"${key}" should list its customary direction (${DEFAULT_DIRECTION[key]}) first`,
            );
            assert.notStrictEqual(pair[0].direction, pair[1].direction, `"${key}" needs both directions`);
        }
    });

    test('every entry names its field and ends with its direction arrow', () => {
        for (const item of buildSortMenuItems(DEFAULT_SORT)) {
            assert.match(
                item.label,
                /^(Date|Workspace|Length|Title|Model) [↑↓]$/,
                `unexpected label for ${criterionId(item)}: "${item.label}"`,
            );
            assert.ok(
                item.label.endsWith(item.direction === 'asc' ? '↑' : '↓'),
                `entry ${criterionId(item)} label should end with its direction arrow`,
            );
            assert.ok(item.description.trim(), `entry ${criterionId(item)} has an empty description`);
        }
    });

});

suite('sortMenuData — current sort flag', () => {

    test('flags exactly the applied criterion', () => {
        for (const current of ALL_SORT_CRITERIA) {
            const flagged = buildSortMenuItems(current).filter(i => i.isCurrent);
            assert.strictEqual(flagged.length, 1, `expected one current entry for ${criterionId(current)}`);
            assert.strictEqual(criterionId(flagged[0]), criterionId(current));
        }
    });

    test('flags nothing when the applied sort has no menu entry', () => {
        // `source` and multi-key stacks are only reachable via Configure Sort Order…
        const flagged = buildSortMenuItems({ key: 'source', direction: 'asc' }).filter(i => i.isCurrent);
        assert.deepStrictEqual(flagged, [], 'no menu entry should claim to be the current sort');
    });

    test('flags nothing for the opposite direction of the applied sort', () => {
        const items = buildSortMenuItems({ key: 'date', direction: 'asc' });
        assert.deepStrictEqual(
            items.filter(i => i.isCurrent).map(criterionId),
            ['date:asc'],
            'the opposite direction of the applied sort must not be flagged',
        );
    });

});

suite('sortMenuData — defaults and formatting', () => {

    test('the default sort is Date, newest first', () => {
        assert.deepStrictEqual(DEFAULT_SORT, { key: 'date', direction: 'desc' });
    });

    test('the default sort is offered at the top of the menu', () => {
        const [first] = buildSortMenuItems(DEFAULT_SORT);
        assert.strictEqual(criterionId(first), criterionId(DEFAULT_SORT));
        assert.ok(first.isCurrent, 'the default sort should be flagged when it is applied');
    });

    test('formatSortCriterion renders field + arrow', () => {
        assert.strictEqual(formatSortCriterion({ key: 'date', direction: 'desc' }), 'Date ↓');
        assert.strictEqual(formatSortCriterion({ key: 'workspace', direction: 'asc' }), 'Workspace ↑');
        assert.strictEqual(formatSortCriterion({ key: 'length', direction: 'desc' }), 'Length ↓');
        assert.strictEqual(formatSortCriterion({ key: 'title', direction: 'asc' }), 'Title ↑');
        assert.strictEqual(formatSortCriterion({ key: 'model', direction: 'asc' }), 'Model ↑');
        assert.strictEqual(formatSortCriterion({ key: 'source', direction: 'asc' }), 'Source ↑');
    });

});
