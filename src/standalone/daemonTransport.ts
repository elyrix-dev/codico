/** One authenticated JSON request per loopback connection. No HTTP or remote listener. */
import * as fs from 'node:fs';
import * as net from 'node:net';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive, claim } from './localState';
import { daemonDir, ownerFile } from './daemonPresence';

interface Owner { pid: number; id: string; port: number; started: string }
export interface Request { action: string; args: string[]; cwd: string; filter: boolean }
export type Response = Record<string, unknown>;
export type Handler = (request: Request) => Promise<Response>;

const host = '127.0.0.1';
const sign = (key: string, text: string) => createHmac('sha256', key).update(text).digest('hex');
const verified = (proof: string, expected: string) => /^[0-9a-f]{64}$/.test(proof) &&
    timingSafeEqual(Buffer.from(proof), Buffer.from(expected));
const MAX_REQUEST = 256 * 1024;

function owner(): Owner | undefined {
    try {
        const record = JSON.parse(fs.readFileSync(ownerFile(), 'utf8')) as Owner;
        if (!/^[a-f\d-]{36}$/.test(record.id) || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535) { throw new Error('Invalid daemon record'); }
        return record;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; }
        throw error;
    }
}

export function running(): Owner | undefined {
    const record = owner();
    return record && alive(record.pid) ? record : undefined;
}

export async function request(record: Owner, command: Request): Promise<Response> {
    const line = JSON.stringify(command);
    if (Buffer.byteLength(line) > MAX_REQUEST) { throw new Error('Daemon request exceeds 256 KiB'); }
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host, port: record.port });
        socket.setTimeout(60_000, () => socket.destroy(new Error('Daemon response timed out. Check jobs before retrying.')));
        socket.on('error', reject);
        let authenticated = false;
        let reply = '';
        socket.setEncoding('utf8');
        socket.on('data', chunk => {
            reply += chunk;
            if (authenticated) { return; }
            if (reply.length > 128) { socket.destroy(new Error('Invalid daemon greeting')); return; }
            if (!reply.endsWith('\n')) { return; }
            const [nonce, proof] = reply.trim().split(' ');
            if (!verified(proof, sign(record.id, 'server:' + nonce))) { socket.destroy(new Error('Invalid daemon identity')); return; }
            authenticated = true;
            reply = '';
            socket.write(sign(record.id, 'client:' + nonce + ':' + line) + ' ' + line + '\n');
        });
        socket.on('end', () => {
            try {
                const { result, error } = JSON.parse(reply);
                if (error) { reject(new Error(error)); } else { resolve(result); }
            } catch { reject(new Error('Daemon disconnected. Check jobs before retrying.')); }
        });
    });
}

const ping: Request = { action: 'ping', args: [], cwd: '', filter: false };

// A dead worker can remain as a zombie or its PID may have been reused. Only
// a refused connection is evidence that a live PID no longer owns this endpoint.
async function reachable(record: Owner): Promise<boolean> {
    try { await request(record, ping); return true; }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') { return false; }
        throw error;
    }
}

export async function currentDaemon(): Promise<Owner | undefined> {
    const record = running();
    return record && await reachable(record) ? record : undefined;
}

export async function startDaemon(): Promise<Response> {
    const current = await currentDaemon();
    if (current) { return request(current, ping); }
    fs.mkdirSync(daemonDir(), { recursive: true, mode: 0o700 });
    const env = { ...process.env };
    if (env.CODICO_CONFIG) { env.CODICO_CONFIG = path.resolve(env.CODICO_CONFIG); }
    delete env.CODICO_JOB_ID;
    delete env.CODICO_JOB_ASKS;
    delete env.CODICO_JOB_POLICY_ROOT;
    const child = spawn(process.execPath, [process.argv[1], 'daemon', 'run'], {
        detached: true, windowsHide: true, stdio: 'ignore', cwd: daemonDir(), env,
    });
    let failure: Error | undefined;
    child.once('error', error => { failure = error; });
    child.unref();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
        await delay(80);
        if (failure) { throw failure; }
        const record = running();
        if (record && await reachable(record)) { return request(record, ping); }
        if (child.exitCode !== null) { break; }
    }
    throw new Error('Daemon did not start. Run codico daemon run to see the error.');
}

export async function stopDaemon(): Promise<void> {
    const current = await currentDaemon();
    if (!current) { return; }
    await request(current, { ...ping, action: 'stop' });
    const deadline = Date.now() + 15_000;
    while (running()?.id === current.id) {
        if (Date.now() > deadline) { throw new Error('Daemon is still shutting down'); }
        await delay(80);
    }
}

/** Bind before advertising readiness. Disconnecting a client never cancels a submitted job. */
export async function serve(handle: Handler, tick: () => void, ready: (info: Response) => void): Promise<void> {

    const started = new Date().toISOString();
    const info = { running: true, pid: process.pid, started };
    const previous = running();
    if (previous && await reachable(previous)) { throw new Error('A daemon is already running'); }
    let token: string | undefined;
    let closing = false;
    const server = net.createServer(socket => {
        socket.on('error', () => socket.destroy());
        socket.setTimeout(10_000, () => socket.destroy());
        socket.setEncoding('utf8');
        if (!token || closing) { socket.destroy(); return; }
        const nonce = randomUUID();
        socket.write(nonce + ' ' + sign(token, 'server:' + nonce) + '\n');
        let data = '';
        const read = (part: string) => {
            data += part;
            if (Buffer.byteLength(data) > MAX_REQUEST + 66) { socket.destroy(); return; }
            if (!data.includes('\n')) { return; }
            socket.off('data', read);
            const line = data.slice(65, -1);
            if (!token || closing || !verified(data.slice(0, 64), sign(token, 'client:' + nonce + ':' + line))) { socket.destroy(); return; }
            let input: Request;
            try { input = JSON.parse(line); } catch { socket.destroy(); return; }
            socket.setTimeout(60_000);
            if (!input || typeof input.action !== 'string') { socket.destroy(); return; }
            if (input.action === 'stop') { socket.end('{"result":{"running":false}}'); shutdown(); return; }
            const result = input.action === 'ping' ? Promise.resolve(info) : handle(input);
            void result.then(value => socket.end(JSON.stringify({ result: value })),
                error => socket.end(JSON.stringify({ error: String(error.message || error) })));
        };
        socket.on('data', read);
    });
    server.maxConnections = 32;
    const shutdown = () => {
        if (closing) { return; }
        closing = true;
        server.close();
    };
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host, port: 0 }, () => { server.off('error', reject); resolve(); });
    });
    let release: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
        const { port } = server.address() as net.AddressInfo;
        release = claim(ownerFile(), { port, started }, previous?.id);
        if (!release) { throw new Error('A daemon is already running'); }
        token = owner()!.id;
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
        const ended = new Promise<void>((resolve, reject) => {
            server.once('close', resolve);
            server.once('error', reject);
        });
        ready(info);
        tick();
        timer = setInterval(() => { if (!closing) { tick(); } }, 5000);
        await ended;
    } finally {
        clearInterval(timer);
        process.off('SIGINT', shutdown);
        process.off('SIGTERM', shutdown);
        shutdown();
        release?.();
    }
}
