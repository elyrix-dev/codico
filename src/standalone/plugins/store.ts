import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { codicoHome } from '../projectContext';
import { HOOK_EVENTS } from '../../hooks';
import { guest } from './runtime';

const name = z.string().regex(/^[a-z][a-z0-9-]{0,29}$/);
const description = z.string().min(1).max(240).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/);
const origin = z.string().max(250).refine(raw => {
    try { const url = new URL(raw); return url.protocol === 'https:' && url.origin === raw; }
    catch { return false; }
}, 'Use an exact HTTPS origin without a path');
const manifest = z.strictObject({
    sdk: z.literal(1), id: name, version: z.string().regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/).max(60),
    description, network: z.array(origin).max(8).default([]),
});
const item = { name, description };
const contribution = z.discriminatedUnion('kind', [
    z.strictObject({ ...item, kind: z.literal('tool'), inputSchema: z.looseObject({ type: z.literal('object') }) }),
    z.strictObject({ ...item, kind: z.literal('provider'), models: z.array(z.string().regex(/^[a-zA-Z0-9._/-]{1,120}$/)).max(50).optional() }),
    z.strictObject({ ...item, kind: z.literal('command') }),
    z.strictObject({ ...item, kind: z.literal('hook'), event: z.enum(HOOK_EVENTS), match: z.string().min(1).max(200).optional() }),
    z.strictObject({ ...item, kind: z.literal('integration'), event: z.enum(['manual', 'turnEnd']) }),
]);
const bundle = z.strictObject({ manifest, source: z.string().min(1).max(256 * 1024) });
const snapshot = bundle.extend({ entries: z.array(contribution).min(1).max(40) });
const installed = snapshot.extend({ sha256: z.string(), grants: z.array(z.string()) });
export type Entry = z.infer<typeof contribution>;
export type Installed = z.infer<typeof installed>;
export const key = (entry: Entry) => entry.kind + ':' + entry.name;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const digest = ({ manifest, source, entries }: z.infer<typeof snapshot>) => hash(JSON.stringify({ manifest, source, entries }));

export function permissions(pkg: Installed): string[] {
    return [...pkg.entries.map(key), ...pkg.manifest.network.flatMap(url => ['net:' + url, 'token:' + url])];
}

function read(file: string): string {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) { throw new Error('Expected a regular plugin file up to 2 MiB'); }
    return fs.readFileSync(file, 'utf8');
}

export async function inspect(file: string): Promise<Installed> {
    const raw = fs.statSync(file).isDirectory()
        ? { manifest: JSON.parse(read(path.join(file, 'codico-plugin.json'))), source: read(path.join(file, 'plugin.js')) }
        : JSON.parse(read(file));
    const data = bundle.parse(raw);
    const pkg = snapshot.parse({ ...data, entries: await guest(data.source) });
    const keys = pkg.entries.map(key);
    if (new Set(keys).size !== keys.length) { throw new Error('Duplicate plugin registration'); }
    if (JSON.stringify(pkg.entries).length > 32000) { throw new Error('Plugin metadata too large'); }
    return { ...pkg, grants: [], sha256: digest(pkg) };
}

/** A clone cannot ship grants. Never load code or approval records from the project's .codico directory. */
export class PluginStore {
    private readonly folder: string;
    constructor(cwd: string) {
        const real = fs.realpathSync(cwd);
        const workspace = process.platform === 'win32' ? real.toLowerCase() : real;
        this.folder = path.join(codicoHome(), 'plugins', hash(workspace));
    }

    private file(id: string): string { return path.join(this.folder, 'pkg-' + name.parse(id) + '.json'); }

    get(id: string): Installed {
        const file = this.file(id);
        if (!fs.existsSync(file)) { throw new Error('Plugin not installed: ' + id); }
        const pkg = installed.parse(JSON.parse(read(file)));
        if (pkg.manifest.id !== id || digest(pkg) !== pkg.sha256 || pkg.grants.some(g => !permissions(pkg).includes(g))) {
            throw new Error('Invalid plugin snapshot: ' + id + '. Remove and reinstall it.');
        }
        return pkg;
    }

    list(): Installed[] {
        if (!fs.existsSync(this.folder)) { return []; }
        return fs.readdirSync(this.folder).sort().filter(f => /^pkg-[a-z0-9-]+\.json$/.test(f))
            .map(f => this.get(f.slice(4, -5)));
    }

    private save(pkg: Installed): void {
        const file = this.file(pkg.manifest.id);
        fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
        const tmp = file + '.' + randomUUID();
        try {
            fs.writeFileSync(tmp, JSON.stringify(pkg), { mode: 0o600, flag: 'wx' });
            fs.renameSync(tmp, file);
        } finally { fs.rmSync(tmp, { force: true }); }
    }

    install(pkg: Installed, update: boolean): void {
        const present = fs.existsSync(this.file(pkg.manifest.id));
        if (present !== update) { throw new Error(present ? 'Already installed. Use plugin update.' : 'Install this plugin first.'); }
        this.save({ ...pkg, grants: [] });
    }

    change(id: string, grant: boolean, names: string[]): Installed {
        const pkg = this.get(id);
        const allowed = permissions(pkg);
        if (!grant && !names.length) { names = allowed; }
        if (!names.length || names.some(n => !allowed.includes(n))) {
            throw new Error('Specify exact plugin permissions from: ' + allowed.join(' '));
        }
        pkg.grants = grant ? [...new Set([...pkg.grants, ...names])] : pkg.grants.filter(g => !names.includes(g));
        this.save(pkg);
        return pkg;
    }

    remove(id: string): void { fs.unlinkSync(this.file(id)); }
}
