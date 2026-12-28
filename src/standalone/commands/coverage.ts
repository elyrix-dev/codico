/**
 * Tests for what the tests do not run yet, from a coverage report, as the extension's "Generate Tests from Coverage":
 *   codico coverage [report] [--json]      the files with uncovered lines, least covered first
 * In the chat, /coverage [file or report] asks Codico to write the tests for one of them. The report is LCOV
 * (coverage/lcov.info) or Istanbul JSON (coverage/coverage-final.json), found in the usual places when none is named.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildCoveragePrompt, discoverCoverageFile, FileCoverage, parseCoverage } from '../../coverageProvider';
import { CommandContext } from './context';

export const NO_COVERAGE_REPORT = 'No coverage report found (coverage/lcov.info, coverage/coverage-final.json, .nyc_output/…). Run the tests with '
    + 'coverage first, such as npx jest --coverage, npx vitest run --coverage or npx c8 --reporter=lcov npm test, or name the report.';

/** A file of the report with lines no test ran; `file` is relative to the project. */
export interface CoverageGap extends FileCoverage { file: string }

/** Lines as ranges: 12-14, 20. */
export function lineRanges(lines: number[]): string {
    const parts: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        let end = i;
        while (end + 1 < lines.length && lines[end + 1] === lines[end] + 1) { end++; }
        parts.push(end > i ? `${lines[i]}-${lines[end]}` : String(lines[i]));
        i = end;
    }
    return parts.join(', ');
}

/** The report (the one named, else the first in the usual places), and its files with uncovered lines, least covered first. */
export async function coverageGaps(cwd: string, report?: string): Promise<{ report: string; gaps: CoverageGap[] } | { error: string }> {
    const found = report ? path.resolve(cwd, report) : await discoverCoverageFile(cwd);
    if (!found) { return { error: NO_COVERAGE_REPORT }; }
    const shown = path.relative(cwd, found) || found;
    let map: Map<string, FileCoverage>;
    try { map = await parseCoverage(found); } catch (error) { return { error: `${shown} could not be read: ${(error as Error).message}` }; }
    if (map.size === 0) { return { error: `${shown} has no coverage the reader knows (LCOV .info, or Istanbul coverage-final.json)` }; }
    const gaps = [...map.values()]
        .filter(entry => entry.uncoveredLines.length > 0)
        .map(entry => {
            // Report paths are absolute, or relative to the folder the tests ran in: the project
            const absolute = path.resolve(cwd, entry.filePath);
            return { ...entry, filePath: absolute, file: path.relative(cwd, absolute).split(path.sep).join('/') };
        })
        .sort((a, b) => a.coveredPct - b.coveredPct || a.file.localeCompare(b.file));
    return { report: found, gaps };
}

/** The request that asks for tests of one file's uncovered lines, with its source marked. */
export function coverageRequest(cwd: string, gap: CoverageGap): string | { error: string } {
    let source: string;
    try { source = fs.readFileSync(path.resolve(cwd, gap.filePath), 'utf8'); } catch { return { error: `${gap.file} could not be read: is the report older than the code?` }; }
    return buildCoveragePrompt(gap.file, gap.uncoveredLines, source, gap.coveredPct);
}

/** "src/parser.ts  42% covered · 18 lines no test runs: 12-20, 31" */
export const gapText = (gap: CoverageGap): string =>
    `${gap.coveredPct}% covered · ${gap.uncoveredLines.length} line${gap.uncoveredLines.length === 1 ? '' : 's'} no test runs: ${lineRanges(gap.uncoveredLines)}`;

export async function coverageCommand(args: string[], ctx: CommandContext): Promise<number> {
    const { p, out } = ctx;
    const report = args.find(arg => !arg.startsWith('--'));
    if (args.filter(arg => !arg.startsWith('--')).length > 1) { throw new Error('codico coverage [report] [--json]'); }
    const found = await coverageGaps(ctx.cwd, report);
    if ('error' in found) { throw new Error(found.error); }
    if (ctx.json) {
        out.write(JSON.stringify({ report: found.report, files: found.gaps.map(gap => ({ file: gap.file, coveredPct: gap.coveredPct, uncoveredLines: gap.uncoveredLines, totalLines: gap.totalLines })) }, null, 2) + '\n');
        return 0;
    }
    if (!found.gaps.length) { out.write(`${p.green('✓')} Every tracked line is covered (${path.relative(ctx.cwd, found.report) || found.report}).\n`); return 0; }
    const width = Math.min(60, Math.max(...found.gaps.map(gap => gap.file.length)));
    for (const gap of found.gaps) { out.write(`${gap.file.padEnd(width)}  ${p.gray(gapText(gap))}\n`); }
    out.write(p.gray(`\n${path.relative(ctx.cwd, found.report) || found.report} · in the chat, /coverage <file> asks Codico to write the tests`) + '\n');
    return 0;
}
