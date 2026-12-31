// src/instructions/report.ts
//
// The read-only inspection report (Phase 1 / P1-E).
//
// Two requirements shape it:
//
//   1. **Determinism.** Two runs over the same tree must produce the same bytes,
//      so there is no timestamp, no environment dump and no map iteration order:
//      every array is sorted, and every path is rendered relative to the
//      workspace or the home directory.
//   2. **Provider- and model-independent facts only.** Nothing here mentions a
//      model, a vendor limit or a price; the size figures are a labelled estimate
//      plus an exact byte count (decision D7).
//
// Host-free: the command (`inspectCommand.ts`) supplies the resolved set and
// writes the output.

import { isInsidePath, relativeDisplayPath } from './adapters/fs';
import { BUILT_IN_ADAPTERS } from './adapters/index';
import type { InstructionAdapter, SourcesChecked } from './adapters/types';
import { TOKEN_ESTIMATE_LABEL, type EffectiveSetResult } from './effectiveSet';
import { normaliseGlobPath } from './globMatch';

/** Bumped when the JSON shape changes. */
export const INSPECT_REPORT_VERSION = 1;

export interface InspectReportSource {
    file: string;
    startLine: number;
    endLine: number;
    scope: string;
    verification: string;
    harnesses: string[];
}

export interface InspectReportEntry {
    instructionId: string;
    wording: string;
    sourceFile: string;
    startLine: number;
    endLine: number;
    headingPath: string[];
    scope: string;
    included: boolean;
    /** Always present; an excluded rule is never silent. */
    reason: string;
    verification: string;
    appliesTo: string[];
    qualifiers: string | null;
    /** Every file that carries the same wording. */
    sources: InspectReportSource[];
}

export interface InspectReportFile {
    file: string;
    scope: string;
    harnesses: string[];
    formatIds: string[];
    verification: string;
    rules: number;
    applicableRules: number;
    bytes: number;
    notes: string[];
}

export interface InspectReportRejection {
    file: string;
    harness: string;
    guessedFormat: string | null;
    reason: string;
}

export interface InspectReportFormat {
    harness: string;
    adapterId: string;
    formatId: string;
    location: string;
    scope: string;
    recursion: string;
    frontmatter: string[];
    verification: string;
    documented: string;
    unverified: string | null;
    sourcesChecked: SourcesChecked[];
}

/** The document the command prints and can save. */
export interface InspectReport {
    reportVersion: number;
    harness: string;
    harnessKnown: boolean;
    contextPath: string | null;
    workspaceRoot: string | null;
    sets: { available: string[]; applicable: string[]; loaded: string[] };
    budget: {
        bytes: number;
        estimatedTokens: number;
        estimateLabel: string;
        wordingBytes: number;
        overheadBytes: number;
        warnTokens: number;
        blockTokens: number;
        state: string;
        formatterContract: number;
        /** The exact text the size figures were computed from. */
        renderedSet: string;
    };
    entries: InspectReportEntry[];
    files: InspectReportFile[];
    rejected: InspectReportRejection[];
    unreadable: InspectReportRejection[];
    formats: InspectReportFormat[];
    notes: string[];
    sourcesChecked: SourcesChecked[];
    notInspected: string[];
}

/** A path as the report shows it: workspace-relative, home-relative, then absolute. */
export function displayPath(
    file: string,
    workspaceRoot: string | null,
    userHome: string | null,
): string {
    if (workspaceRoot && isInsidePath(file, workspaceRoot)) {
        return relativeDisplayPath(workspaceRoot, file);
    }
    if (userHome && isInsidePath(file, userHome)) {
        return `~/${relativeDisplayPath(userHome, file)}`;
    }
    return normaliseGlobPath(file);
}

/** One rejection as the report shows it. */
function toReportRejection(
    rejection: { file: string; harness: string; guessedFormat?: string; reason: string },
    workspaceRoot: string | null,
    userHome: string | null,
): InspectReportRejection {
    return {
        file: displayPath(rejection.file, workspaceRoot, userHome),
        harness: rejection.harness,
        guessedFormat: rejection.guessedFormat ?? null,
        reason: rejection.reason,
    };
}

/** Every format the adapters know, with its loading semantics and citations. */
function collectFormats(
    adapters: readonly InstructionAdapter[],
): InspectReportFormat[] {
    const formats: InspectReportFormat[] = [];
    for (const adapter of adapters) {
        for (const format of adapter.formats) {
            formats.push({
                harness: adapter.harness,
                adapterId: adapter.id,
                formatId: format.id,
                location: format.loading.location,
                scope: format.loading.scope,
                recursion: format.loading.recursion,
                frontmatter: [...format.loading.frontmatter].sort(),
                verification: format.loading.verification,
                documented: format.loading.documented,
                unverified: format.loading.unverified ?? null,
                sourcesChecked: [...format.sourcesChecked].sort((a, b) => a.url.localeCompare(b.url)),
            });
        }
    }
    return formats.sort((a, b) => (
        a.harness === b.harness ? a.formatId.localeCompare(b.formatId) : a.harness.localeCompare(b.harness)
    ));
}

/**
 * Builds the report from a resolved set.
 *
 * `userHome` is only used to shorten paths for display; it never changes a fact.
 */
export function buildInspectReport(
    result: EffectiveSetResult,
    options: { adapters?: readonly InstructionAdapter[]; userHome?: string } = {},
): InspectReport {
    const adapters = options.adapters ?? BUILT_IN_ADAPTERS;
    const workspaceRoot = result.workspaceRoot;
    const userHome = options.userHome ?? null;

    return {
        reportVersion: INSPECT_REPORT_VERSION,
        harness: result.harness,
        harnessKnown: result.harnessKnown,
        contextPath: result.contextPath,
        workspaceRoot: workspaceRoot === null ? null : normaliseGlobPath(workspaceRoot),
        sets: {
            available: [...result.sets.available],
            applicable: [...result.sets.applicable],
            loaded: [...result.sets.loaded],
        },
        budget: {
            bytes: result.budget.bytes,
            estimatedTokens: result.budget.estimatedTokens,
            estimateLabel: TOKEN_ESTIMATE_LABEL,
            wordingBytes: result.budget.wordingBytes,
            overheadBytes: result.budget.overheadBytes,
            warnTokens: result.budget.warnTokens,
            blockTokens: result.budget.blockTokens,
            state: result.budget.state,
            formatterContract: result.budget.formatterContract,
            renderedSet: result.budget.text,
        },
        entries: result.entries.map(entry => ({
            instructionId: entry.instructionId,
            wording: entry.wording,
            sourceFile: displayPath(entry.sourceFile, workspaceRoot, userHome),
            startLine: entry.span.startLine,
            endLine: entry.span.endLine,
            headingPath: [...entry.span.headingPath],
            scope: entry.scope,
            included: entry.included,
            reason: entry.reason,
            verification: entry.verification,
            appliesTo: [...(entry.conditions.appliesTo ?? [])],
            qualifiers: entry.conditions.qualifiers ?? null,
            sources: entry.sources.map(source => ({
                file: displayPath(source.file, workspaceRoot, userHome),
                startLine: source.span.startLine,
                endLine: source.span.endLine,
                scope: source.scope,
                verification: source.verification,
                harnesses: [...new Set(source.claims.map(claim => claim.harness))].sort(),
            })),
        })),
        files: result.files.map(file => ({
            file: displayPath(file.file, workspaceRoot, userHome),
            scope: file.scope,
            harnesses: [...file.harnesses],
            formatIds: [...file.formatIds],
            verification: file.verification,
            rules: file.rules,
            applicableRules: file.applicableRules,
            bytes: file.bytes,
            notes: [...file.notes],
        })),
        rejected: result.rejected.map(entry => toReportRejection(entry, workspaceRoot, userHome)),
        unreadable: result.unreadable.map(entry => toReportRejection(entry, workspaceRoot, userHome)),
        formats: collectFormats(adapters),
        notes: [...result.notes],
        sourcesChecked: result.sourcesChecked.map(citation => ({ date: citation.date, url: citation.url })),
        notInspected: [...result.notInspected],
    };
}

/**
 * The report as JSON text.
 *
 * Byte-identical for identical inputs: that is what the e2e run twice asserts.
 */
export function serialiseInspectReport(report: InspectReport): string {
    return `${JSON.stringify(report, null, 2)}\n`;
}

/**
 * The report as the output channel shows it.
 *
 * Same facts as the JSON, in a shape a person can read; every line is derived
 * from the report, never from the environment, so this text is deterministic too.
 */
export function renderInspectReportText(report: InspectReport): string {
    const lines: string[] = [];
    const indent = (text: string): string => text.split('\n').map(line => `  ${line}`).join('\n');
    const included = report.entries.filter(entry => entry.included);
    const excluded = report.entries.filter(entry => !entry.included);

    lines.push(`Chat Wizard - effective instructions (report v${report.reportVersion})`);
    lines.push(`harness: ${report.harness}${report.harnessKnown ? '' : ' (not a harness this build knows)'}`);
    lines.push(`workspace: ${report.workspaceRoot ?? '(none open)'}`);
    lines.push(`file context: ${report.contextPath ?? '(none selected)'}`);
    lines.push(
        `sets: available ${report.sets.available.length}, `
        + `applicable ${report.sets.applicable.length}, loaded ${report.sets.loaded.length}`,
    );
    lines.push(
        `budget: ${report.budget.estimateLabel} ${report.budget.estimatedTokens} | `
        + `${report.budget.bytes} bytes (exact) | warn ${report.budget.warnTokens} / `
        + `block ${report.budget.blockTokens} | state ${report.budget.state}`,
    );
    if (report.contextPath !== null) {
        lines.push(`matched context: ${report.contextPath}`);
    }
    lines.push('');

    lines.push(`APPLICABLE (${included.length})`);
    for (const entry of included) {
        lines.push(`- ${entry.instructionId} [${entry.scope}/${entry.verification}] ${entry.sourceFile}:${entry.startLine}-${entry.endLine}`);
        if (entry.headingPath.length > 0) {
            lines.push(`  under: ${entry.headingPath.join(' > ')}`);
        }
        lines.push(indent(entry.wording));
        lines.push(`  why: ${entry.reason}`);
        if (entry.sources.length > 1) {
            lines.push(`  also present in: ${entry.sources
                .map(source => `${source.file}:${source.startLine}-${source.endLine}`)
                .join(', ')}`);
        }
    }
    if (included.length === 0) { lines.push('- none'); }
    lines.push('');

    lines.push(`EXCLUDED, WITH REASON (${excluded.length})`);
    for (const entry of excluded) {
        lines.push(`- ${entry.instructionId} ${entry.sourceFile}:${entry.startLine}-${entry.endLine}`);
        lines.push(indent(entry.wording));
        lines.push(`  why: ${entry.reason}`);
    }
    if (excluded.length === 0) { lines.push('- none'); }
    lines.push('');

    lines.push(`FILES (${report.files.length})`);
    for (const file of report.files) {
        lines.push(
            `- ${file.file} [${file.scope}] ${file.verification} | ${file.rules} rule(s), `
            + `${file.applicableRules} applicable | ${file.bytes} bytes | ${file.harnesses.join(', ')}`,
        );
        for (const note of file.notes) { lines.push(`  note: ${note}`); }
    }
    if (report.files.length === 0) { lines.push('- none'); }
    lines.push('');

    lines.push(`REJECTED LOCATIONS (${report.rejected.length})`);
    for (const rejection of report.rejected) {
        lines.push(`- ${rejection.file} (${rejection.harness}): ${rejection.reason}`);
    }
    if (report.rejected.length === 0) { lines.push('- none'); }
    lines.push('');

    if (report.unreadable.length > 0) {
        lines.push(`UNREADABLE (${report.unreadable.length})`);
        for (const entry of report.unreadable) {
            lines.push(`- ${entry.file} (${entry.harness}): ${entry.reason}`);
        }
        lines.push('');
    }

    lines.push('NOTES');
    for (const note of report.notes) { lines.push(`- ${note}`); }
    lines.push('');

    lines.push('NOT INSPECTED');
    for (const note of report.notInspected) { lines.push(`- ${note}`); }
    lines.push('');

    lines.push('SOURCES CHECKED');
    for (const citation of report.sourcesChecked) {
        lines.push(`- ${citation.date}  ${citation.url}`);
    }

    return `${lines.join('\n')}\n`;
}


