/**
 * Documents the model can read as it reads a file: PDF, Word, Excel and PowerPoint. Each becomes lines of text, which
 * read_file numbers and gives in parts; the pages of a PDF without text are given as pictures.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DocumentText, officeText } from './office';
import { pagePicture, pdfText } from './pdf';

export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
/** A paragraph is one line of its file: cut into lines of about this length, so a part of it can be asked for. */
const LINE = 400;

const OFFICE = new Set(['docx', 'docm', 'dotx', 'dotm', 'xlsx', 'xlsm', 'xltx', 'xltm', 'pptx', 'pptm', 'potx', 'ppsx', 'ppsm']);
const OTHER: Record<string, string> = { doc: 'docx', dot: 'docx', odt: 'docx', pages: 'docx', xls: 'xlsx', xlsb: 'xlsx', ods: 'xlsx', numbers: 'xlsx', ppt: 'pptx', odp: 'pptx', key: 'pptx' };
const extension = (file: string): string => path.extname(file).slice(1).toLowerCase();

/** Whether a file is a document Codico reads, by its name. */
export const isDocument = (file: string): boolean => extension(file) === 'pdf' || OFFICE.has(extension(file));
/** For a document in a format Codico does not read, the one to save it in. */
export const betterFormat = (file: string): string | undefined => OTHER[extension(file)];

export type ReadDocument = DocumentText & { scans: Map<number, number> };

/** A long line cut at spaces; `moved` tells where a line of the original starts now. */
function wrap(document: ReadDocument): ReadDocument {
    const lines: string[] = [];
    const moved: number[] = [];
    for (const line of document.lines) {
        moved.push(lines.length + 1);
        let rest = line;
        while (rest.length > LINE * 1.25) {
            const space = rest.lastIndexOf(' ', LINE);
            const at = space > LINE / 2 ? space + 1 : LINE;
            lines.push(rest.slice(0, at).trimEnd());
            rest = rest.slice(at);
        }
        lines.push(rest);
    }
    return { ...document, lines, outline: document.outline.map(one => ({ ...one, line: moved[one.line - 1] ?? one.line })),
        scans: new Map([...document.scans].map(([line, page]) => [moved[line - 1] ?? line, page])) };
}

/** Documents already read: the next part of one is asked for right after the first. */
export class Documents {
    private readonly read = new Map<string, { at: string; document: ReadDocument }>();

    /** Throws with the reason ("it is protected by a password") when it cannot be read. */
    async text(file: string, signal?: AbortSignal): Promise<ReadDocument> {
        const stat = await fs.promises.stat(file);
        if (stat.size > MAX_DOCUMENT_BYTES) { throw new Error(`it is ${(stat.size / 1024 / 1024).toFixed(0)} MB, and a document can be 50 MB at most`); }
        const at = `${stat.mtimeMs}:${stat.size}`;
        const known = this.read.get(file);
        if (known?.at === at) { return known.document; }
        const data = await fs.promises.readFile(file, { signal });
        const document = wrap(extension(file) === 'pdf' ? await pdfText(data, signal) : { ...officeText(data), scans: new Map<number, number>() });
        this.read.delete(file);
        this.read.set(file, { at, document });
        if (this.read.size > 4) { this.read.delete(this.read.keys().next().value!); }
        return document;
    }

    /** A page of a PDF as a png; undefined when it has no image. */
    async page(file: string, page: number): Promise<Buffer | undefined> { return pagePicture(await fs.promises.readFile(file), page); }
}

/** Where the parts of a document start, no more than `most` of them: of 300 pages, every sixth. */
export function partsOf(document: DocumentText, most = 50): string {
    const step = Math.ceil(document.outline.length / most) || 1;
    return document.outline.filter((_, i) => i % step === 0).map(one => `${one.line} ${one.name}`).join(', ');
}
