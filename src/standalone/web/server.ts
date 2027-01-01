import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import * as https from 'node:https';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { CommandContext } from '../commands/context';
import { currentDaemon } from '../daemonTransport';
import { isSystemFolder } from '../folders';
import { claim } from '../localState';
import { codicoHome } from '../projectContext';
import { createBoard, BoardError } from './board';
import { html, css, script } from './page';

export const WEB_HELP = `codico dashboard [--once | --json]
codico dashboard --web [--cwd <folder>] [--project <folder> ...] [--port <port>]
                       [--host <name or IPv4> --cert <chain.pem> --key <key.pem>]

The terminal dashboard shows all projects. The web dashboard shares only the current
folder and additional --project folders. Run codico daemon start first (enables schedules).
By default the web server listens on 127.0.0.1 and chooses a free port. For a phone,
use a private network address and a trusted TLS certificate. Keep the link private.
Press Enter for another single-use link. Ctrl+C disconnects all browsers and leaves jobs running.
`;

function settings(args: string[], cwd: string) {
    const folders = [cwd];
    let host = '127.0.0.1', port = '0', cert = '', key = '';
    for (let i = 0; i < args.length; i++) {
        const name = args[i];
        if (name === '--web') { continue; }
        const value = args[++i];
        if (!value || value.startsWith('--')) { throw new Error(WEB_HELP); }
        switch (name) {
            case '--host': host = value.toLowerCase(); break;
            case '--port': port = value; break;
            case '--cert': cert = value; break;
            case '--key': key = value; break;
            case '--project': folders.push(value); break;
            default: throw new Error(WEB_HELP);
        }
    }
    if (!/^\d{1,5}$/.test(port) || Number(port) > 65535 || !/^[a-z0-9.-]+$/.test(host)
        || new URL('http://' + host).hostname !== host || host === '0.0.0.0') { throw new Error('Use a specific host and port'); }
    if (!!cert !== !!key || (!cert && host !== '127.0.0.1')) { throw new Error('Remote access requires both --cert and --key for HTTPS'); }
    const projects = [...new Set(folders.map(f => fs.realpathSync.native(path.resolve(f))))];
    if (projects.some(f => isSystemFolder(f) || !fs.statSync(f).isDirectory())) { throw new Error('Choose a project directory'); }
    return { projects, host, port: Number(port), tls: cert ? { cert: fs.readFileSync(cert), key: fs.readFileSync(key) } : undefined };
}

const secret = () => randomBytes(32).toString('base64url');
const lifetime = 8 * 60 * 60 * 1000;

// Explicit bearer per tab. Browser cookies would also be sent to unrelated services on other local ports.
export function devices() {
    const sessions = new Map<string, number>();
    let code = '', until = 0;
    return {
        issue() {
            code = secret();
            until = Date.now() + 120000;
            return code;
        },
        redeem(value: unknown) {
            if (!code || value !== code || Date.now() >= until) { return; }
            code = '';
            const token = secret();
            for (const [id, end] of sessions) { if (end <= Date.now()) { sessions.delete(id); } }
            sessions.set('Bearer ' + token, Date.now() + lifetime);
            return token;
        },
        valid: (auth: string) => (sessions.get(auth) ?? 0) > Date.now(),
        revoke: (auth: string) => sessions.delete(auth),
    };
}

function gateway(projects: string[]) {
    const board = createBoard(projects);
    const auth = devices();
    let origin: URL;
    async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        const reply = (status: number, body: unknown) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(body));
        };
        if (!origin || req.headers.host !== origin.host) { return reply(403, { error: 'Unexpected host' }); }
        if (req.method === 'GET') {
            const asset = req.url === '/' ? ['text/html', html] : req.url === '/app.js' ? ['text/javascript', script]
                : req.url === '/app.css' ? ['text/css', css] : undefined;
            if (!asset) { return reply(404, {}); }
            res.writeHead(200, { 'Content-Type': asset[0] + '; charset=utf-8' });
            res.end(asset[1]);
            return;
        }
        if (req.method !== 'POST' || req.url !== '/api' || req.headers.origin !== origin.origin ||
            req.headers['content-type'] !== 'application/json') { return reply(403, { error: 'Invalid request' }); }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
            size += chunk.length;
            if (size > 65536) { return reply(413, { error: 'Request too large' }); }
            chunks.push(chunk);
        }
        let input;
        try { input = JSON.parse(Buffer.concat(chunks).toString()); } catch { return reply(400, {}); }
        if (!input || typeof input !== 'object' || Array.isArray(input)) { return reply(400, {}); }
        const header = req.headers.authorization ?? '';
        if (input.action === 'pair') {
            const token = auth.redeem(input.code);
            return token ? reply(200, { token }) : reply(401, { error: 'Link expired or already used' });
        }
        if (!auth.valid(header)) { return reply(401, { error: 'Pair this tab from the terminal' }); }
        if (input.action === 'logout') { auth.revoke(header); return reply(200, {}); }
        reply(200, await board(input));
    }
    return {
        listener(req: http.IncomingMessage, res: http.ServerResponse) {
            handle(req, res).catch(error => {
                if (res.headersSent || res.destroyed) { return; }
                const known = error instanceof BoardError;
                res.writeHead(known ? 409 : 500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: known ? error.message : 'Dashboard request failed. Check the project and daemon.' }));
            });
        },
        pair(url: URL) { origin = url; return url.origin + '/#' + auth.issue(); },
    };
}

export async function webDashboard(args: string[], ctx: CommandContext): Promise<number> {
    const { projects, host, port, tls } = settings(args, ctx.cwd);
    if (!await currentDaemon()) { throw new Error('Start the daemon with codico daemon start first. This also runs your schedules.'); }
    const release = claim(path.join(codicoHome(), 'web', 'owner.json'));
    if (!release) { throw new Error('A web dashboard is already open. Press Enter in its terminal for a new link.'); }
    try {
        const app = gateway(projects);
        const server = tls ? https.createServer(tls, app.listener) : http.createServer(app.listener);
        server.requestTimeout = 15000;
        server.headersTimeout = 10000;
        server.maxConnections = 64;
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, host, () => { server.off('error', reject); resolve(); });
        });
        const address = server.address();
        if (!address || typeof address === 'string') { throw new Error('Missing server address'); }
        const origin = new URL((tls ? 'https://' : 'http://') + host + ':' + address.port);
        const print = () => {
            const url = app.pair(origin);
            ctx.out.write(ctx.json ? JSON.stringify({ url, projects }) + '\n' :
                'Private pairing link (single use, 2 minutes)\n' + url + '\nEnter for another link · Ctrl+C to disconnect all devices\n');
        };
        const input = ctx.interactive ? createInterface({ input: process.stdin, terminal: false }) : undefined;
        const stop = () => { server.close(); server.closeAllConnections(); };
        try {
            process.once('SIGINT', stop);
            process.once('SIGTERM', stop);
            input?.on('line', print);
            print();
            await new Promise<void>(resolve => server.once('close', resolve));
        } finally {
            input?.close();
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
            if (server.listening) { stop(); }
        }
        return 0;
    } finally { release(); }
}
