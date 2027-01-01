/** Reading the parts of an Office file: a zip of XML files. Sizes are limited, since a small zip can unpack to anything. */
import { inflateRawSync } from 'node:zlib';

const MAX_PART = 64 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;

export class Zip {
    private readonly entries = new Map<string, { method: number; packed: number; at: number }>();
    private unpacked = 0;

    /** Throws when the data is no zip that can be read. */
    constructor(private readonly data: Buffer) {
        // The list of files is at the end, before a comment of 64 KB at most
        let end = -1;
        for (let at = data.length - 22; at >= Math.max(0, data.length - 65_557); at--) {
            if (data.readUInt32LE(at) === 0x06054b50) { end = at; break; }
        }
        if (end < 0) { throw new Error('it is damaged, or not what its name says'); }
        const count = data.readUInt16LE(end + 10);
        let at = data.readUInt32LE(end + 16);
        for (let i = 0; i < count; i++) {
            if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) { throw new Error('it is damaged'); }
            const name = data.toString('utf8', at + 46, at + 46 + data.readUInt16LE(at + 28));
            if (data.readUInt16LE(at + 8) & 1) { throw new Error('it is protected by a password'); }
            this.entries.set(name, { method: data.readUInt16LE(at + 10), packed: data.readUInt32LE(at + 20), at: data.readUInt32LE(at + 42) });
            at += 46 + data.readUInt16LE(at + 28) + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
        }
    }

    get names(): string[] { return [...this.entries.keys()]; }

    /** The text of a part; undefined when there is none of that name. */
    text(name: string): string | undefined {
        const entry = this.entries.get(name.replace(/^\//, ''));
        if (!entry) { return undefined; }
        const { data } = this;
        if (entry.at + 30 > data.length || data.readUInt32LE(entry.at) !== 0x04034b50) { throw new Error('it is damaged'); }
        const start = entry.at + 30 + data.readUInt16LE(entry.at + 26) + data.readUInt16LE(entry.at + 28);
        const packed = data.subarray(start, start + entry.packed);
        let part: Buffer;
        if (entry.method === 0) { part = packed; }
        else if (entry.method === 8) {
            try { part = inflateRawSync(packed, { maxOutputLength: MAX_PART }); }
            catch (error) { throw new Error((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? 'it is too large once unpacked' : 'it is damaged'); }
        } else { throw new Error('it is packed in a way Codico cannot read'); }
        this.unpacked += part.length;
        if (this.unpacked > MAX_TOTAL) { throw new Error('it is too large once unpacked'); }
        const utf16 = part[0] === 0xff && part[1] === 0xfe;
        return part.toString(utf16 ? 'utf16le' : 'utf8').replace(/^\ufeff/, '');
    }
}
