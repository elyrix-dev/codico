import * as https from 'node:https';
import { z } from 'zod';
import { resolvePublicHttpUrl } from '../../networkSecurity';
import type { PermissionPolicy } from '../risk';
import type { Installed } from './store';

const request = z.strictObject({
    url: z.string().max(4096), method: z.enum(['GET', 'POST']).default('GET'),
    body: z.string().max(512 * 1024).optional(), bearer: z.boolean().optional(),
});

/** No arbitrary headers, redirects, proxy credentials or ambient cookies. Pin the checked DNS answers. */
export async function pluginHttp(pkg: Installed, value: unknown, signal: AbortSignal, policy?: PermissionPolicy) {
    const { url, method, body, bearer } = request.parse(value);
    policy?.assertUrl(url);
    const origin = new URL(url).origin;
    if (!pkg.grants.includes('net:' + origin)) { throw new Error('Missing plugin permission net:' + origin); }
    if (method === 'GET' && body !== undefined) { throw new Error('GET does not accept a body'); }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; }
    if (bearer) {
        if (!pkg.grants.includes('token:' + origin)) { throw new Error('Missing plugin permission token:' + origin); }
        const variable = 'CODICO_PLUGIN_' + pkg.manifest.id.toUpperCase().replace(/-/g, '_') + '_TOKEN';
        const token = process.env[variable];
        if (!token) { throw new Error('Set ' + variable + ' to authorize this request'); }
        headers.Authorization = 'Bearer ' + token;
    }
    const target = await resolvePublicHttpUrl(url);
    signal.throwIfAborted();
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = https.request(target.url, { method, headers, signal, lookup: target.lookup, agent: false }, res => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('error', reject);
            res.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > 1024 * 1024) { res.destroy(new Error('Plugin HTTP response exceeds 1 MiB')); }
                else { chunks.push(chunk); }
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(body);
    });
}
