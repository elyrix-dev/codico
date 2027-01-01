/** The text of a Word, Excel or PowerPoint file (the formats of 2007 and later), as lines a model can read and quote. */
import * as path from 'node:path';
import { Zip } from './zip';
import { walkXml } from './xml';

/** A document as text. `outline`: where its parts start (a heading, a sheet, a slide), by line from 1. */
export interface DocumentText { lines: string[]; outline: Array<{ line: number; name: string }>; about: string }

/** A file is cut after this much text: past it, a script over the file is the better tool. */
const MAX_TEXT = 4_000_000;

class Lines {
    readonly lines: string[] = [];
    readonly outline: Array<{ line: number; name: string }> = [];
    private size = 0;
    full = false;
    add(line: string): void {
        if (this.full) { return; }
        this.size += line.length + 1;
        if (this.size > MAX_TEXT) { this.full = true; this.lines.push('[The rest is left out: the document is too long.]'); return; }
        this.lines.push(line);
    }
    part(name: string, line = `── ${name} ──`): void {
        if (this.lines.length && this.lines.at(-1) !== '') { this.add(''); }
        if (!this.full) { this.outline.push({ line: this.lines.length + 1, name }); }
        this.add(line);
    }
}

/** A cell of a table row: a | in it is not the end of the cell. Backslashes are left as they are (a path), but for those beside a |. */
const escapeCell = (text: string): string => text.replace(/[\\|]+/g, run => run.includes('|') ? run.replace(/[\\|]/g, '\\$&') : run);

/** Where a part's relations lead: id → { the part, its kind }. */
function relations(zip: Zip, part: string): Map<string, { target: string; kind: string }> {
    const folder = path.posix.dirname(part);
    const found = new Map<string, { target: string; kind: string }>();
    walkXml(zip.text(path.posix.join(folder, '_rels', path.posix.basename(part) + '.rels')) ?? '', { open: (name, attribute) => {
        const target = attribute('Target');
        if (name !== 'Relationship' || !target || attribute('TargetMode') === 'External') { return; }
        found.set(attribute('Id') ?? '', { target: target.startsWith('/') ? target.slice(1) : path.posix.join(folder, target), kind: (attribute('Type') ?? '').split('/').pop()! });
    } });
    return found;
}

interface Paragraph { text: string; heading: number; level: number; listed: boolean }

/**
 * The paragraphs and tables of a Word or PowerPoint part, which both write as p, t, tbl, tr and tc. `group`: an element whose
 * paragraphs belong together and are told with its label (a footnote, a comment).
 */
function paragraphs(xml: string, emit: (line: string, heading?: string) => void, options: { heading?: (style: string) => number; listed?: (style: string) => boolean; group?: { name: string; label: (attribute: (name: string) => string | undefined) => string | undefined } } = {}): void {
    const open: Paragraph[] = [];
    const tables: Array<{ row: string[]; cell: string[] }> = [];
    /** Inside one of these, nothing is text of the document: a copy for older programs, what was moved away, tab stops. */
    let skipped = 0;
    const SKIP = new Set(['Fallback', 'moveFrom', 'tabs', 'rPh', 'delText', 'instrText']);
    let inText = false;
    let shape = '';
    let described = '';
    let label: string | undefined;
    const write = (paragraph: Paragraph): void => {
        const text = paragraph.text.replace(/[ \t\u00a0]+$/gm, '');
        const table = tables.at(-1);
        if (table) { if (text.trim()) { table.cell.push(text.replace(/\s*\n\s*/g, ' ').trim()); } return; }
        const heading = shape === 'title' || shape === 'ctrTitle' ? 1 : paragraph.heading;
        const marked = !text.trim() ? '' : heading ? `${'#'.repeat(Math.min(heading, 6))} ${text.trim()}`
            : paragraph.listed || paragraph.level ? `${'  '.repeat(paragraph.level)}- ${text}` : text;
        for (const line of marked.split('\n')) { emit((label ?? '') + line, heading && text.trim() ? text.trim() : undefined); }
    };
    walkXml(xml, {
        open(name, attribute) {
            if (SKIP.has(name)) { skipped++; }
            if (skipped) { return; }
            const paragraph = open.at(-1);
            switch (name) {
                case 'p': open.push({ text: '', heading: 0, level: 0, listed: false }); break;
                case 't': inText = true; break;
                case 'tab': if (paragraph) { paragraph.text += '\t'; } break;
                case 'br': case 'cr': if (paragraph) { paragraph.text += '\n'; } break;
                case 'noBreakHyphen': if (paragraph) { paragraph.text += '-'; } break;
                case 'pStyle': if (paragraph) { const given = attribute('val') ?? ''; paragraph.heading ||= options.heading?.(given) ?? 0; paragraph.listed ||= options.listed?.(given) ?? false; } break;
                case 'outlineLvl': if (paragraph && Number(attribute('val')) < 6) { paragraph.heading ||= Number(attribute('val')) + 1; } break;
                case 'ilvl': if (paragraph) { paragraph.level = Math.min(8, Number(attribute('val')) || 0); } break;
                case 'numId': if (paragraph) { paragraph.listed = attribute('val') !== '0'; if (!paragraph.listed) { paragraph.level = 0; } } break;
                case 'pPr': if (paragraph && attribute('lvl')) { paragraph.level = Math.min(8, Number(attribute('lvl')) || 0); } break;
                case 'tbl': tables.push({ row: [], cell: [] }); break;
                case 'tr': if (tables.length) { tables.at(-1)!.row = []; } break;
                case 'tc': if (tables.length) { tables.at(-1)!.cell = []; } break;
                case 'sp': shape = ''; break;
                case 'ph': shape = attribute('type') ?? ''; break;
                case 'docPr': case 'cNvPr': described = attribute('descr') ?? ''; break;
                case 'blip': {
                    const said = `[image${described ? ': ' + described.replace(/\s+/g, ' ').slice(0, 300) : ''}]`;
                    if (paragraph) { paragraph.text += said; } else if (!tables.length) { emit(said); }
                    break;
                }
                case 'graphicData': {
                    const kind = /\/(chart|diagram)$/.exec(attribute('uri') ?? '')?.[1];
                    if (!kind) { break; }
                    const said = `[${kind}${described ? ': ' + described.replace(/\s+/g, ' ').slice(0, 300) : ''}]`;
                    if (paragraph) { paragraph.text += said; } else { emit(said); }
                    break;
                }
                case 'footnoteReference': case 'endnoteReference': if (paragraph) { paragraph.text += `[note ${attribute('id')}]`; } break;
                case 'commentReference': if (paragraph) { paragraph.text += `[comment ${attribute('id')}]`; } break;
                default: if (name === options.group?.name) { label = options.group.label(attribute); if (label === undefined) { skipped++; } }
            }
        },
        close(name) {
            if (SKIP.has(name)) { skipped--; return; }
            if (name === options.group?.name) { if (label === undefined) { skipped--; } label = undefined; return; }
            if (skipped) { return; }
            if (name === 't') { inText = false; }
            else if (name === 'p') { const paragraph = open.pop(); if (paragraph && !/^(?:sldNum|dt|ftr)$/.test(shape)) { write(paragraph); } }
            else if (name === 'sp') { shape = ''; }
            else if (name === 'tc') { const table = tables.at(-1); table?.row.push(table.cell.join(' / ')); }
            else if (name === 'tr') {
                const row = tables.at(-1)?.row;
                if (!row) { return; }
                const line = `| ${row.map(cell => escapeCell(cell)).join(' | ')} |`;
                if (tables.length > 1) { tables.at(-2)!.cell.push(row.join(', ')); } else { emit((label ?? '') + line); }
            } else if (name === 'tbl') { tables.pop(); if (!tables.length) { emit(''); } }
        },
        text(text) { if (inText && !skipped && open.length) { open.at(-1)!.text += text; } },
    });
}

/** Adds lines, without an empty one after another. */
const spaced = (out: Lines) => (line: string): void => { if (line !== '' || (out.lines.length && out.lines.at(-1) !== '')) { out.add(line); } };

function word(zip: Zip, main: string): DocumentText {
    const out = new Lines();
    const add = spaced(out);
    const related = [...relations(zip, main).values()];
    const part = (kind: string): string => zip.text(related.find(one => one.kind === kind)?.target ?? '') ?? '';
    // A heading is told by its style's own name, which stays English in every language: "heading 2"
    const styles = new Map<string, number>();
    const lists = new Set<string>();
    let style = '';
    walkXml(part('styles'), { open: (name, attribute) => {
        if (name === 'style') { style = attribute('styleId') ?? ''; }
        else if (name === 'numPr' && style) { lists.add(style); }
        else if (name === 'name' && style) {
            const given = (attribute('val') ?? '').toLowerCase();
            const level = given === 'title' ? 1 : Number(/^heading (\d)$/.exec(given)?.[1] ?? 0);
            if (level) { styles.set(style, level); }
        }
    } });
    const heading = (id: string): number => styles.get(id) ?? 0;
    for (const [kind, name] of [['header', 'Header'], ['footer', 'Footer']]) {
        const said = new Set<string>();
        for (const one of related.filter(given => given.kind === kind)) {
            const text: string[] = [];
            paragraphs(zip.text(one.target) ?? '', line => { if (line.trim()) { text.push(line.trim()); } });
            if (text.length) { said.add(text.join(' / ')); }
        }
        for (const text of said) { add(`[${name}: ${text}]`); }
    }
    if (out.lines.length) { add(''); }
    paragraphs(zip.text(main) ?? '', (line, title) => {
        if (title) { add(''); if (!out.full) { out.outline.push({ line: out.lines.length + 1, name: title.slice(0, 80) }); } }
        add(line);
    }, { heading, listed: id => lists.has(id) && !heading(id) });
    for (const [kind, element, title, tell] of [['footnotes', 'footnote', 'Notes', 'note'], ['endnotes', 'endnote', 'End notes', 'note'], ['comments', 'comment', 'Comments', 'comment']]) {
        const notes: string[] = [];
        paragraphs(part(kind), line => { if (/\]: ?\S/.test(line)) { notes.push(line); } }, { group: { name: element, label: attribute =>
            /separator/i.test(attribute('type') ?? '') ? undefined : `[${tell} ${attribute('id')}${attribute('author') ? ', ' + attribute('author') : ''}]: ` } });
        if (notes.length) { out.part(title); notes.forEach(add); }
    }
    return { lines: out.lines, outline: out.outline, about: 'Word document' };
}

function slides(zip: Zip, main: string): DocumentText {
    const out = new Lines();
    const add = spaced(out);
    const related = relations(zip, main);
    const order: string[] = [];
    walkXml(zip.text(main) ?? '', { open: (name, attribute) => {
        // Its id and the one of its relation have the same name without prefix: the second is the one that leads to a slide
        if (name === 'sldId') { const id = attribute('r:id'); if (id) { order.push(id); } }
    } });
    order.forEach((id, index) => {
        const target = related.get(id)?.target;
        const xml = target ? zip.text(target) : undefined;
        if (!target || xml === undefined) { return; }
        let title = '';
        const body: string[] = [];
        paragraphs(xml, (line, said) => { body.push(line); title ||= said ?? ''; });
        const hidden = /<(?:\w+:)?sld\b[^>]*\bshow="(?:0|false)"/.test(xml);
        out.part(`slide ${index + 1}${title ? ': ' + title.slice(0, 80) : ''}`, `── slide ${index + 1}${hidden ? ' (hidden)' : ''} ──`);
        body.forEach(add);
        const notes = [...relations(zip, target).values()].find(one => one.kind === 'notesSlide');
        const said: string[] = [];
        if (notes) { paragraphs(zip.text(notes.target) ?? '', line => { if (line.trim()) { said.push(line); } }); }
        if (said.length) { add('Speaker notes:'); said.forEach(add); }
    });
    return { lines: out.lines, outline: out.outline, about: `PowerPoint presentation, ${order.length} slide${order.length === 1 ? '' : 's'}` };
}

/** Column letters to a number from 0: A, B … Z, AA. */
const columnOf = (reference: string): number => [.../^[A-Z]+/.exec(reference)?.[0] ?? ''].reduce((sum, char) => sum * 26 + char.charCodeAt(0) - 64, 0) - 1;
function columnName(index: number): string {
    let name = '';
    for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) { name = String.fromCharCode(65 + (n - 1) % 26) + name; }
    return name;
}

type NumberKind = 'date' | 'time' | 'datetime' | 'percent' | undefined;
/** What a number format shows: Excel keeps a date as a count of days. */
function numberKind(id: number, code: string | undefined): NumberKind {
    if (code === undefined) {
        return id >= 14 && id <= 17 ? 'date' : id === 22 ? 'datetime' : (id >= 18 && id <= 21) || (id >= 45 && id <= 47) ? 'time' : id === 9 || id === 10 ? 'percent' : undefined;
    }
    const plain = code.split(';')[0].replace(/"[^"]*"|\\.|\[(?!h|m|s)[^\]]*\]|_.|\*./gi, '');
    const day = /[yd]/i.test(plain);
    const hour = /[hs]/i.test(plain);
    return day && hour ? 'datetime' : day || (/m/i.test(plain) && !hour) ? 'date' : hour ? 'time' : plain.includes('%') ? 'percent' : undefined;
}

function shownNumber(raw: string, kind: NumberKind, from1904: boolean): string {
    const value = Number(raw);
    if (!raw.trim() || !Number.isFinite(value)) { return raw; }
    // 0.1 + 0.2 is kept as 0.30000000000000004: as Excel shows it, to 15 digits
    const tidy = (n: number): string => String(Number(n.toPrecision(15)));
    if (kind === 'percent') { return tidy(value * 100) + '%'; }
    if (!kind || value < 0 || value > 2_958_465) { return tidy(value); }
    if (kind === 'time' && value >= 1) { const minutes = Math.round(value * 1440); return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`; }
    // Day 60 is the 29 February 1900, which never was: days before it count one less
    const days = from1904 ? value + 1462 : value < 60 ? value + 1 : value;
    const iso = new Date(Math.round((days - 25_569) * 86_400) * 1000).toISOString();
    const time = iso.slice(11, 19).replace(/:00$/, '');
    return kind === 'date' ? iso.slice(0, 10) : kind === 'time' ? time : `${iso.slice(0, 10)} ${time}`;
}

function workbook(zip: Zip, main: string): DocumentText {
    const out = new Lines();
    const related = relations(zip, main);
    const part = (kind: string): string => zip.text([...related.values()].find(one => one.kind === kind)?.target ?? '') ?? '';
    const sheets: Array<{ name: string; id: string; hidden: boolean }> = [];
    let from1904 = false;
    walkXml(zip.text(main) ?? '', { open: (name, attribute) => {
        if (name === 'sheet') { sheets.push({ name: attribute('name') ?? '', id: attribute('r:id') ?? attribute('id') ?? '', hidden: !/^(?:visible)?$/.test(attribute('state') ?? '') }); }
        else if (name === 'workbookPr') { from1904 = /^(?:1|true)$/.test(attribute('date1904') ?? ''); }
    } });
    const shared: string[] = [];
    let text = '';
    let inText = false;
    let phonetic = 0;
    walkXml(part('sharedStrings'), {
        open: name => { if (name === 'si') { text = ''; } else if (name === 't') { inText = true; } else if (name === 'rPh') { phonetic++; } },
        close: name => { if (name === 'si') { shared.push(text); } else if (name === 't') { inText = false; } else if (name === 'rPh') { phonetic--; } },
        text: said => { if (inText && !phonetic) { text += said; } },
    });
    const codes = new Map<number, string>();
    const kinds: NumberKind[] = [];
    let inCells = false;
    walkXml(part('styles'), {
        open: (name, attribute) => {
            if (name === 'numFmt') { codes.set(Number(attribute('numFmtId')), attribute('formatCode') ?? ''); }
            else if (name === 'cellXfs') { inCells = true; }
            else if (name === 'xf' && inCells) { const id = Number(attribute('numFmtId') ?? 0); kinds.push(numberKind(id, codes.get(id))); }
        },
        close: name => { if (name === 'cellXfs') { inCells = false; } },
    });
    for (const sheet of sheets) {
        const target = related.get(sheet.id);
        const title = `sheet "${sheet.name}"${sheet.hidden ? ' (hidden)' : ''}`;
        if (!target || target.kind !== 'worksheet') { out.part(title, `── ${title}: a chart or a macro sheet, without cells ──`); continue; }
        const rows: string[] = [];
        let last = 0, width = 0, size = 0;
        let row: Array<[number, string]> = [];
        let number = 0;
        let cell = { column: 0, type: '', kind: undefined as NumberKind, value: '', formula: '' };
        let into: 'value' | 'formula' | '' = '';
        walkXml(zip.text(target.target) ?? '', {
            open(name, attribute) {
                if (name === 'row') { number = Number(attribute('r')) || number + 1; row = []; }
                else if (name === 'c') {
                    const reference = attribute('r');
                    cell = { column: reference ? columnOf(reference) : (row.at(-1)?.[0] ?? -1) + 1, type: attribute('t') ?? 'n', kind: kinds[Number(attribute('s') ?? 0)], value: '', formula: '' };
                } else if (name === 'v' || name === 't') { into = 'value'; }
                else if (name === 'f') { into = 'formula'; }
            },
            close(name) {
                if (name === 'v' || name === 't' || name === 'f') { into = ''; }
                else if (name === 'c') {
                    const shown = cell.type === 's' ? shared[Number(cell.value)] ?? '' : cell.type === 'b' ? (cell.value === '1' ? 'TRUE' : 'FALSE')
                        : cell.type === 'n' ? shownNumber(cell.value, cell.kind, from1904) : cell.value;
                    const said = shown.replace(/\s*\n\s*/g, ' ').trim() + (cell.formula ? `${shown ? ' ' : ''}(=${cell.formula.replace(/\s+/g, ' ')})` : '');
                    if (said) { row.push([cell.column, escapeCell(said)]); }
                } else if (name === 'row' && row.length && size < MAX_TEXT) {
                    // A few empty cells are shown empty; after many, the next one says its column
                    let next = 0;
                    const cells: string[] = [];
                    for (const [column, said] of row) {
                        if (column - next > 5) { cells.push(`… ${columnName(column)}: ${said}`); }
                        else { for (; next < column; next++) { cells.push(''); } cells.push(said); }
                        next = column + 1;
                    }
                    const line = `${number}: ${cells.join(' | ')}`;
                    rows.push(line); size += line.length; last = number; width = Math.max(width, next);
                }
            },
            text(said) { if (into) { cell[into] += said; } },
        });
        out.part(title, `── ${title}${rows.length ? `: columns A to ${columnName(width - 1)}, rows to ${last}; each line starts with its row ──` : ': empty ──'}`);
        rows.forEach(line => out.add(line));
    }
    return { lines: out.lines, outline: out.outline, about: `Excel workbook, ${sheets.length} sheet${sheets.length === 1 ? '' : 's'}` };
}

/** The text of an Office file. Throws with the reason, as "…: it is …", when it cannot be read. */
export function officeText(data: Buffer): DocumentText {
    // An old format, or one of these locked with a password: both are in the container of the formats before 2007
    if (data.length > 8 && data.readUInt32BE(0) === 0xd0cf11e0) { throw new Error('it is protected by a password, or in the format from before 2007. Save it again without a password, as docx, xlsx or pptx'); }
    const zip = new Zip(data);
    const main = [...relations(zip, '').values()].find(one => one.kind === 'officeDocument')?.target;
    const kind = main?.split('/')[0];
    if (main && kind === 'word') { return word(zip, main); }
    if (main && kind === 'xl') { if (/\.bin$/.test(main)) { throw new Error('it is a binary workbook (xlsb). Save it again as xlsx'); } return workbook(zip, main); }
    if (main && kind === 'ppt') { return slides(zip, main); }
    throw new Error('it is no Word, Excel or PowerPoint file');
}
