import { editResultSnippet } from './fileReadWindow';
import { applyEditMatch, editFailureContext, resolveEditMatch, withoutCopiedLineNumbers, type EditMatch } from './editMatcher';

/** One replacement of edit_file. */
export interface EditPair { oldStr: string; newStr: string }
/** Where an edit goes in the text it is given, and what it puts there; a string says why it cannot be made. */
export type EditPlace = { start: number; end: number; text: string };
/** A part of the finished text that an edit wrote, by its offsets. */
export interface EditedRange { start: number; end: number }

/** All the replacements of a call, in order. */
export const editsOf = (tool: EditPair & { more?: EditPair[] }): EditPair[] => [{ oldStr: tool.oldStr, newStr: tool.newStr }, ...(tool.more ?? [])];

/**
 * Makes the edits in order, each in the text the ones before it left: all of them, or none when one cannot be made.
 * `find` says where one goes.
 */
export function makeEdits(source: string, edits: EditPair[], find: (text: string, edit: EditPair) => EditPlace | string): { text: string; ranges: EditedRange[]; written: string[] } | { problems: Array<{ edit: number; why: string }>; text: string } {
    let text = source;
    let ranges: EditedRange[] = [];
    const written: string[] = [];
    const problems: Array<{ edit: number; why: string }> = [];
    edits.forEach((edit, index) => {
        const place = find(text, edit);
        // The others are still looked at, so that the model hears of every problem at once
        if (typeof place === 'string') { problems.push({ edit: index + 1, why: place }); return; }
        const moved = place.text.length - (place.end - place.start);
        text = text.slice(0, place.start) + place.text + text.slice(place.end);
        ranges = ranges.map(range => range.start >= place.end ? { start: range.start + moved, end: range.end + moved }
            : range.end <= place.start ? range : { start: Math.min(range.start, place.start), end: Math.max(range.end, place.end) + moved });
        ranges.push({ start: place.start, end: place.start + place.text.length });
        written.push(place.text);
    });
    return problems.length ? { problems, text } : { text, ranges, written };
}

/** What is told when edits of a call cannot be made. */
export function editProblems(problems: Array<{ edit: number; why: string }>, count: number): string {
    return `none of the ${count} edits was made. ${problems.map(problem => `Edit ${problem.edit}: ${problem.why}`).join(' ')} (They are made in order, each in the text the ones before it left.)`;
}

/** The lines around each edited part, numbered; parts close to each other are shown as one. Also the line each edit is at. */
export function editedLines(text: string, ranges: EditedRange[], context = 3, maxChars = 8000): { text: string; at: number[] } {
    const lines = text.split(/\r?\n/);
    const starts = [0];
    for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) { starts.push(at + 1); }
    /** The index of the line an offset is on. */
    const lineOf = (offset: number): number => {
        let low = 0, high = starts.length - 1;
        while (low < high) { const middle = (low + high + 1) >> 1; if (starts[middle] <= offset) { low = middle; } else { high = middle - 1; } }
        return low;
    };
    const spans = ranges.map(range => ({ from: lineOf(range.start), to: lineOf(Math.max(range.start, range.end)) }));
    const parts: Array<{ from: number; to: number }> = [];
    for (const span of [...spans].sort((a, b) => a.from - b.from)) {
        const last = parts[parts.length - 1];
        if (last && span.from <= last.to + 2 * context + 1) { last.to = Math.max(last.to, span.to); } else { parts.push({ ...span }); }
    }
    let shown = '';
    for (const [index, part] of parts.entries()) {
        const snippet = editResultSnippet(lines, part.from, part.to - part.from + 1, context).text;
        if (shown && shown.length + snippet.length > maxChars) { shown += `\n… (${parts.length - index} more places, not shown)`; break; }
        shown += (shown ? '\n…\n' : '') + snippet;
    }
    return { text: shown, at: spans.map(span => span.from + 1) };
}

/** Where an edit goes as the editor's tool matches: exactly once, or once when only spaces differ. */
export function matchedPlace(text: string, edit: EditPair): EditPlace | string {
    const bare = withoutCopiedLineNumbers(text, edit.oldStr, edit.newStr);
    const found = resolveEditMatch(text, bare.oldText);
    const match = found.match;
    if (!match) { return found.error === 'ambiguous' ? `old_str matches ${found.candidates}+ locations; include more lines.` : 'old_str was not found.'; }
    const changed = applyEditMatch(text, match, bare.newText, bare.oldText);
    return { start: match.start, end: match.end, text: changed.slice(match.start, changed.length - (text.length - match.end)) };
}

/** An edit_file call made ready for its card: one edit and where it goes. Of several: what they wrote, and their places in the finished text. */
export interface PreparedEdit { edit: EditPair; match: EditMatch; written?: string; places?: (text: string) => string | undefined }

/** Gives the call as one edit of `content`, or why it cannot be made with the source around the place it meant. */
export function prepareEdit(content: string, tool: EditPair & { more?: EditPair[] }): PreparedEdit | { problem: string; source: string } {
    const edits = editsOf(tool);
    const around = (text: string, oldStr: string, where: string): string => {
        const fresh = editFailureContext(text, oldStr);
        return fresh ? `\nCurrent source near ${where}:\n\`\`\`\n${fresh}\n\`\`\`` : '';
    };
    const several = edits.length > 1 ? makeEdits(content, edits, matchedPlace) : undefined;
    if (several && 'problems' in several) {
        const first = several.problems[0].edit;
        return { problem: editProblems(several.problems, edits.length), source: around(several.text, edits[first - 1].oldStr, `edit ${first}`) };
    }
    const given = several ? asOneEdit(content, several.text) : edits[0];
    // Line numbers copied along from a numbered read are not part of the file
    const { oldText: oldStr, newText: newStr } = withoutCopiedLineNumbers(content, given.oldStr, given.newStr);
    const { match, ...missed } = resolveEditMatch(content, oldStr);
    if (!match) {
        const problem = 'candidates' in missed && missed.error === 'ambiguous'
            ? `old_str matches ${missed.candidates}+ locations after safe normalization — provide more context`
            : 'old_str not found, including safe whitespace-tolerant matching';
        return { problem, source: around(content, oldStr, 'the closest requested anchor') };
    }
    if (!several) { return { edit: { oldStr, newStr }, match }; }
    return {
        edit: { oldStr, newStr }, match, written: several.written.join('\n'),
        // Not when the user changed it on the card, or the file moved on meanwhile: then it is shown as one
        places: text => {
            if (text !== several.text) { return undefined; }
            const places = editedLines(text, several.ranges, 6);
            return `(${edits.length} edits, at lines ${places.at.join(', ')}).\nResult (numbered like read_file):\n\`\`\`\n${places.text}\n\`\`\``;
        },
    };
}

/** Two versions of a file as one edit: the lines between the first and the last change, and as many around as make them unique. */
export function asOneEdit(before: string, after: string): EditPair {
    const old = before.split('\n'), now = after.split('\n');
    let top = 0;
    while (top < old.length && top < now.length && old[top] === now[top]) { top++; }
    let bottom = 0;
    while (bottom < old.length - top && bottom < now.length - top && old[old.length - 1 - bottom] === now[now.length - 1 - bottom]) { bottom++; }
    for (;;) {
        const oldStr = old.slice(top, old.length - bottom).join('\n');
        if ((top === 0 && bottom === 0) || (oldStr.trim() && before.indexOf(oldStr) === before.lastIndexOf(oldStr))) {
            return { oldStr, newStr: now.slice(top, now.length - bottom).join('\n') };
        }
        if (top) { top--; }
        if (bottom) { bottom--; }
    }
}
