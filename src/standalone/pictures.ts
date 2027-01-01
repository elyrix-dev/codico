/**
 * Images the model is given to look at: a file of the project, the page in the browser, a window of the desktop. What can
 * be sent with any provider: png, jpeg, gif or webp, of 5 MB and 8,000 pixels a side at most.
 */
import * as path from 'node:path';

/** An image to show the model, and what it is, said with it. */
export interface Picture { url: string; what: string }

export const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_SIDE = 8000;

/** The type of an image file, by its name; undefined for another file (an svg is text). */
export const imageType = (file: string): string | undefined => IMAGE_TYPES[path.extname(file).slice(1).toLowerCase()];

/** The width and height of an image, from its first bytes; undefined when it is none of these. */
export function imageSize(data: Buffer): { type: string; width: number; height: number } | undefined {
    if (data.length < 30) { return undefined; }
    if (data.readUInt32BE(0) === 0x89504e47) { return { type: 'image/png', width: data.readUInt32BE(16), height: data.readUInt32BE(20) }; }
    if (data.toString('latin1', 0, 3) === 'GIF') { return { type: 'image/gif', width: data.readUInt16LE(6), height: data.readUInt16LE(8) }; }
    if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') {
        const kind = data.toString('latin1', 12, 16);
        if (kind === 'VP8X') { return { type: 'image/webp', width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) }; }
        if (kind === 'VP8L') { const bits = data.readUInt32LE(21); return { type: 'image/webp', width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) }; }
        return kind === 'VP8 ' ? { type: 'image/webp', width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff } : undefined;
    }
    if (data.readUInt16BE(0) !== 0xffd8) { return undefined; }
    // JPEG: a chain of parts, one of which (SOF) has the size
    for (let at = 2; at + 9 < data.length;) {
        if (data[at] !== 0xff) { return undefined; }
        const part = data[at + 1];
        if (part === 0xff) { at++; continue; }
        if (part >= 0xc0 && part <= 0xcf && part !== 0xc4 && part !== 0xc8 && part !== 0xcc) { return { type: 'image/jpeg', width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) }; }
        if (part === 0xda || part === 0xd9) { return undefined; }
        at += 2 + data.readUInt16BE(at + 2);
    }
    return undefined;
}

/** An image as the model can be given it, or why it cannot. `name`: what it is called. */
export function picture(data: Buffer, name: string): (Picture & { size: string }) | { problem: string } {
    if (data.length > MAX_IMAGE_BYTES) { return { problem: `it is ${(data.length / 1024 / 1024).toFixed(1)} MB, and an image can be 5 MB at most` }; }
    const found = imageSize(data);
    if (!found || !found.width || !found.height) { return { problem: 'it is no image that can be read' }; }
    const size = `${found.width}x${found.height}`;
    if (Math.max(found.width, found.height) > MAX_SIDE) { return { problem: `it is ${size}, and an image can have 8,000 pixels a side at most` }; }
    return { url: `data:${found.type};base64,${data.toString('base64')}`, what: `${name} (${size})`, size };
}
