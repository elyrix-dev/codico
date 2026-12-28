/**
 * A WebSocket client for the connections the debugger makes on this machine (to Node's inspector): text messages,
 * pings and closing. Node 20, which the CLI supports, has no WebSocket client of its own.
 */
import * as net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export class WebSocketClient extends EventEmitter {
    private _buffer = Buffer.alloc(0);
    private _fragments: Buffer[] = [];
    private _closed = false;
    private _ended = false;

    private constructor(private readonly _socket: net.Socket) { super(); }

    /** Opens a ws:// address; rejects when it does not answer as a WebSocket within the time. */
    static connect(address: string, timeoutMs = 5000): Promise<WebSocketClient> {
        const url = new URL(address);
        if (url.protocol !== 'ws:') { return Promise.reject(new Error(`not a ws:// address: ${address}`)); }
        return new Promise((resolve, reject) => {
            const socket = net.connect({ host: url.hostname, port: Number(url.port) || 80 });
            const key = randomBytes(16).toString('base64');
            const expected = createHash('sha1').update(key + GUID).digest('base64');
            let head = Buffer.alloc(0);
            const fail = (error: Error): void => { clearTimeout(timer); socket.destroy(); reject(error); };
            const timer = setTimeout(() => fail(new Error(`no WebSocket answer from ${url.host} in time`)), timeoutMs);
            const onData = (chunk: Buffer): void => {
                head = Buffer.concat([head, chunk]);
                const end = head.indexOf('\r\n\r\n');
                if (end < 0) { return; }
                socket.off('data', onData);
                clearTimeout(timer);
                const lines = head.subarray(0, end).toString('latin1').split('\r\n');
                const accept = lines.find(line => /^sec-websocket-accept:/i.test(line))?.replace(/^[^:]*:\s*/, '').trim();
                if (!/^HTTP\/1\.1 101\b/.test(lines[0] ?? '') || accept !== expected) { fail(new Error(`${url.host} did not accept a WebSocket: ${lines[0] ?? 'no answer'}`)); return; }
                socket.off('error', fail);
                const client = new WebSocketClient(socket);
                socket.on('data', data => client._receive(data));
                socket.on('close', () => client._finish());
                socket.on('error', () => client._finish());
                resolve(client);
                // What came with the answer is read once the caller listens.
                const rest = head.subarray(end + 4);
                if (rest.length) { setImmediate(() => client._receive(rest)); }
            };
            socket.on('data', onData);
            socket.on('error', fail);
            socket.once('connect', () => socket.write([
                `GET ${url.pathname}${url.search} HTTP/1.1`, `Host: ${url.host}`, 'Upgrade: websocket', 'Connection: Upgrade',
                `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', '', '',
            ].join('\r\n')));
        });
    }

    get closed(): boolean { return this._closed; }

    private _receive(data: Buffer): void {
        this._buffer = Buffer.concat([this._buffer, data]);
        for (;;) {
            if (this._buffer.length < 2) { return; }
            const first = this._buffer[0];
            const second = this._buffer[1];
            const opcode = first & 0x0f;
            const masked = (second & 0x80) !== 0;
            let length = second & 0x7f;
            let offset = 2;
            if (length === 126) {
                if (this._buffer.length < 4) { return; }
                length = this._buffer.readUInt16BE(2);
                offset = 4;
            } else if (length === 127) {
                if (this._buffer.length < 10) { return; }
                length = Number(this._buffer.readBigUInt64BE(2));
                offset = 10;
            }
            const maskAt = offset;
            if (masked) { offset += 4; }
            if (this._buffer.length < offset + length) { return; }
            let payload = this._buffer.subarray(offset, offset + length);
            if (masked) {
                const mask = this._buffer.subarray(maskAt, maskAt + 4);
                payload = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
            }
            this._buffer = this._buffer.subarray(offset + length);
            if (opcode === 0x8) { this.close(); return; }
            if (opcode === 0x9) { this._write(payload, 0xa); continue; }
            if (opcode === 0xa) { continue; }
            this._fragments.push(payload);
            if (first & 0x80) {
                const text = Buffer.concat(this._fragments).toString('utf8');
                this._fragments = [];
                this.emit('message', text);
            }
        }
    }

    private _write(payload: Buffer, opcode: number): void {
        if (this._closed) { return; }
        const length = payload.length;
        const header = length < 126 ? Buffer.alloc(2) : length < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        if (length < 126) { header[1] = 0x80 | length; }
        else if (length < 65536) { header[1] = 0x80 | 126; header.writeUInt16BE(length, 2); }
        else { header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(length), 2); }
        // A client masks what it sends.
        const mask = randomBytes(4);
        const body = Buffer.alloc(length);
        for (let i = 0; i < length; i++) { body[i] = payload[i] ^ mask[i % 4]; }
        this._socket.write(Buffer.concat([header, mask, body]));
    }

    send(text: string): void { this._write(Buffer.from(text, 'utf8'), 0x1); }

    close(): void {
        if (this._closed) { return; }
        this._write(Buffer.alloc(0), 0x8);
        this._closed = true;
        this._socket.end();
        this._finish();
    }

    private _finish(): void {
        this._closed = true;
        if (this._ended) { return; }
        this._ended = true;
        this.emit('close');
    }
}
