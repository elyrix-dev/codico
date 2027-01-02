/** The text of a PDF, page by page, and a picture of the pages that have none (scans). pdf.js reads it: dist/pdf.js, loaded at the first PDF. */
import type { DocumentText } from './office';
import { Pixels, png } from './png';

/** What is used of pdf.js. */
interface TextItem { str?: string; transform?: number[]; width?: number; hasEOL?: boolean }
interface Annotation { subtype?: string; fieldName?: string; fieldValue?: unknown; alternativeText?: string; contentsObj?: { str?: string } }
interface Page { view: number[]; rotate: number; getTextContent(): Promise<{ items: TextItem[] }>; getAnnotations(): Promise<Annotation[]>; cleanup(): unknown }
interface Pdf { numPages: number; getPage(page: number): Promise<Page>; destroy?(): Promise<void>; loadingTask?: { destroy(): Promise<void> } }

const MAX_PAGES = 3000;
const MAX_TEXT = 4_000_000;
/** Of a page with fewer letters than this, a picture is given too: a page number alone is not its text. */
const SCANNED = 20;

async function open(data: Buffer): Promise<Pdf> {
    const { getDocumentProxy } = await import('unpdf');
    try {
        // Nothing in the file is run, and nothing is fetched for it
        return await getDocumentProxy(new Uint8Array(data), { verbosity: 0, disableFontFace: true, stopAtErrors: false }) as unknown as Pdf;
    } catch (error) {
        throw new Error((error as Error).name === 'PasswordException' ? 'it is protected by a password' : 'it is damaged, or no PDF');
    }
}
const close = async (pdf: Pdf): Promise<void> => { try { await (pdf.loadingTask ?? { destroy: async () => pdf.destroy?.() }).destroy(); } catch { /* closed already */ } };

/** The lines of a page: pieces of text on one baseline are one line, with a wide gap (a column, a table cell) kept as one. */
export function pageLines(items: TextItem[]): string[] {
    const lines: string[] = [];
    let line = '';
    let end: { x: number; y: number } | undefined;
    const finish = (): void => { if (line.trim()) { lines.push(line.trim()); } line = ''; end = undefined; };
    for (const item of items) {
        const text = (item.str ?? '').replace(/[\0-\x08\x0b-\x1f\x7f]/g, '');
        const [a = 0, b = 0, , d = 0, x = 0, y = 0] = item.transform ?? [];
        const size = Math.max(Math.abs(d), Math.hypot(a, b), 1);
        if (text) {
            if (end && Math.abs(y - end.y) > size * 0.6) { finish(); }
            if (end) {
                const gap = x - end.x;
                if (gap > size * 1.5) { line = line.trimEnd() + '   '; }
                else if (gap > size * 0.15 && !/\s$/.test(line) && !/^\s/.test(text)) { line += ' '; }
            }
            line += text;
            end = { x: x + (item.width ?? 0), y };
        }
        if (item.hasEOL) { finish(); }
    }
    finish();
    return lines;
}

/** `scans`: the pages without text, by the line that stands for each. */
export async function pdfText(data: Buffer, signal?: AbortSignal): Promise<DocumentText & { scans: Map<number, number> }> {
    const pdf = await open(data);
    const lines: string[] = [];
    const outline: DocumentText['outline'] = [];
    const scans = new Map<number, number>();
    try {
        let size = 0;
        for (let number = 1; number <= pdf.numPages; number++) {
            signal?.throwIfAborted();
            if (number > MAX_PAGES || size > MAX_TEXT) { lines.push('', `[Pages ${number} to ${pdf.numPages} are left out: the document is too long.]`); break; }
            if (lines.length) { lines.push(''); }
            outline.push({ line: lines.length + 1, name: `page ${number}` });
            lines.push(`── page ${number} of ${pdf.numPages} ──`);
            let found: string[] = [];
            const notes: string[] = [];
            try {
                const page = await pdf.getPage(number);
                found = pageLines((await page.getTextContent()).items);
                for (const one of await page.getAnnotations().catch((): Annotation[] => [])) {
                    const value = Array.isArray(one.fieldValue) ? one.fieldValue.join(', ') : typeof one.fieldValue === 'string' ? one.fieldValue : '';
                    if (one.subtype === 'Widget' && value.trim() && value !== 'Off') { notes.push(`[filled in, ${(one.alternativeText || one.fieldName || 'field').slice(0, 120)}: ${value}]`); }
                    else if (one.subtype !== 'Widget' && one.subtype !== 'Link' && one.contentsObj?.str?.trim()) { notes.push(`[comment: ${one.contentsObj.str.trim()}]`); }
                }
                page.cleanup();
            } catch (error) { signal?.throwIfAborted(); notes.push(`[This page cannot be read: ${(error as Error).message.slice(0, 200)}]`); }
            lines.push(...found, ...notes.map(note => note.replace(/\s*[\r\n]+\s*/g, ' ')));
            if (found.join('').replace(/\s/g, '').length < SCANNED && !notes.length) {
                lines.push(found.length ? '[This page has little text: it may be a scan or a drawing.]' : '[This page has no text: it is a scan, a drawing or empty.]');
                scans.set(lines.length, number);
            }
            size += found.reduce((sum, line) => sum + line.length, 0);
        }
    } finally { await close(pdf); }
    return { lines, outline, scans, about: `PDF, ${pdf.numPages} page${pdf.numPages === 1 ? '' : 's'}` };
}

/** The images of a page, put where they are on it: a scan is often cut in strips. Undefined when there are none to speak of. */
export async function pagePicture(data: Buffer, number: number, side = 1600): Promise<Buffer | undefined> {
    const pdf = await open(data);
    try {
        const { extractImages } = await import('unpdf');
        const page = await pdf.getPage(number);
        const images = (await extractImages(pdf as never, number)).filter(image => image.width > 0 && image.height > 0 && image.bounds.width > 0 && image.bounds.height > 0);
        const [left, bottom, right, top] = page.view;
        const width = right - left, height = top - bottom;
        const covered = images.reduce((sum, image) => sum + image.bounds.width * image.bounds.height, 0);
        if (!images.length || width <= 0 || height <= 0 || covered < width * height * 0.05) { return undefined; }
        // No finer than the finest image on it
        const finest = Math.max(...images.map(image => Math.max(image.width / image.bounds.width, image.height / image.bounds.height)));
        const scale = Math.min(side / Math.max(width, height), finest);
        const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
        const canvas = new Uint8Array(w * h * 3).fill(255);
        for (const image of images) { paint(canvas, w, h, image, (image.bounds.x - left) * scale, (top - image.bounds.y - image.bounds.height) * scale, image.bounds.width * scale, image.bounds.height * scale); }
        let grey = true;
        for (let i = 0; i < canvas.length && grey; i += 3) { grey = canvas[i] === canvas[i + 1] && canvas[i] === canvas[i + 2]; }
        const pixels: Pixels = { data: grey ? canvas.filter((_, i) => i % 3 === 0) : canvas, width: w, height: h, channels: grey ? 1 : 3 };
        return png(pixels, side, page.rotate);
    } finally { await close(pdf); }
}

/** An RGBA image on the canvas, each pixel the mean of those it covers, over what is there where it is transparent. */
function paint(canvas: Uint8Array, w: number, h: number, image: { data: Uint8Array; width: number; height: number }, x0: number, y0: number, dw: number, dh: number): void {
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(h, Math.ceil(y0 + dh)); y++) {
        const top = Math.min(image.height - 1, Math.max(0, Math.floor((y - y0) * image.height / dh)));
        const bottom = Math.min(image.height, Math.max(top + 1, Math.floor((y + 1 - y0) * image.height / dh)));
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x0 + dw)); x++) {
            const left = Math.min(image.width - 1, Math.max(0, Math.floor((x - x0) * image.width / dw)));
            const right = Math.min(image.width, Math.max(left + 1, Math.floor((x + 1 - x0) * image.width / dw)));
            let red = 0, green = 0, blue = 0, alpha = 0;
            for (let sy = top; sy < bottom; sy++) {
                for (let sx = left; sx < right; sx++) {
                    const at = (sy * image.width + sx) * 4, a = image.data[at + 3];
                    red += image.data[at] * a; green += image.data[at + 1] * a; blue += image.data[at + 2] * a; alpha += a;
                }
            }
            const opaque = alpha / ((bottom - top) * (right - left) * 255);
            const to = (y * w + x) * 3;
            [red, green, blue].forEach((sum, color) => { canvas[to + color] = Math.round(canvas[to + color] * (1 - opaque) + (alpha ? sum / alpha : 0) * opaque); });
        }
    }
}
