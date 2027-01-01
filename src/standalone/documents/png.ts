/** A PNG from raw pixels: what a scanned page is given to the model as. */
import { deflateSync } from 'node:zlib';

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) { c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return c >>> 0; });
function chunk(type: string, data: Buffer): Buffer {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    let crc = 0xffffffff;
    for (const byte of body) { crc = CRC[(crc ^ byte) & 0xff] ^ (crc >>> 8); }
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
    return out;
}

/** Raw pixels: 1 (grey), 3 (RGB) or 4 (RGBA) values each. */
export interface Pixels { data: Uint8Array | Uint8ClampedArray; width: number; height: number; channels: 1 | 3 | 4 }

/** The image no larger than `side` pixels a side (each pixel the mean of those it covers), turned clockwise by `turn` degrees. */
export function png(image: Pixels, side: number, turn = 0): Buffer {
    const { data, width, height, channels } = image;
    const scale = Math.min(1, side / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const colors = channels === 1 ? 1 : 3;
    const small = Buffer.alloc(w * h * colors);
    for (let y = 0; y < h; y++) {
        const top = Math.floor(y * height / h), bottom = Math.max(top + 1, Math.floor((y + 1) * height / h));
        for (let x = 0; x < w; x++) {
            const left = Math.floor(x * width / w), right = Math.max(left + 1, Math.floor((x + 1) * width / w));
            for (let color = 0; color < colors; color++) {
                let sum = 0;
                for (let sy = top; sy < bottom; sy++) { for (let sx = left; sx < right; sx++) { sum += data[(sy * width + sx) * channels + color]; } }
                small[(y * w + x) * colors + color] = Math.round(sum / ((bottom - top) * (right - left)));
            }
        }
    }
    const quarter = ((Math.round(turn / 90) % 4) + 4) % 4;
    const [outWidth, outHeight] = quarter % 2 ? [h, w] : [w, h];
    const stride = outWidth * colors + 1;
    const raw = Buffer.alloc(stride * outHeight);
    for (let y = 0; y < outHeight; y++) {
        // Each line is written as its difference from the one above, which packs better
        raw[y * stride] = y ? 2 : 0;
        for (let x = 0; x < outWidth; x++) {
            const from = (px: number, py: number): number => {
                const [sx, sy] = quarter === 1 ? [py, h - 1 - px] : quarter === 2 ? [w - 1 - px, h - 1 - py] : quarter === 3 ? [w - 1 - py, px] : [px, py];
                return (sy * w + sx) * colors;
            };
            const here = from(x, y), above = y ? from(x, y - 1) : 0;
            for (let color = 0; color < colors; color++) { raw[y * stride + 1 + x * colors + color] = (small[here + color] - (y ? small[above + color] : 0)) & 0xff; }
        }
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(outWidth, 0); header.writeUInt32BE(outHeight, 4);
    header[8] = 8; header[9] = colors === 1 ? 0 : 2;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
