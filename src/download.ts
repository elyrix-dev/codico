import * as http from 'http';
import * as https from 'https';

const MAX_DOWNLOAD = 50 * 1024 * 1024;

/**
 * A GET that follows a few redirects and stops at 50 MB. Only https addresses, and http ones on
 * this computer (a registry or mirror run locally). No editor needed: the extension and the CLI share it.
 */
export function download(url: string, hops = 4): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        if (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(target.hostname))) { reject(new Error(`only https addresses are used (${url})`)); return; }
        const request = (target.protocol === 'https:' ? https : http).get(target, { timeout: 30_000, headers: { 'User-Agent': 'Codico' } }, response => {
            const status = response.statusCode ?? 0;
            if (status >= 300 && status < 400 && response.headers.location && hops > 0) { response.resume(); resolve(download(new URL(response.headers.location, target).toString(), hops - 1)); return; }
            if (status !== 200) { response.resume(); reject(new Error(`HTTP ${status} from ${target.host}`)); return; }
            const chunks: Buffer[] = []; let size = 0;
            response.on('data', (chunk: Buffer) => { size += chunk.length; if (size > MAX_DOWNLOAD) { request.destroy(new Error('the download is too large')); } else { chunks.push(chunk); } });
            response.on('end', () => resolve(Buffer.concat(chunks)));
            response.on('error', reject);
        });
        request.on('timeout', () => request.destroy(new Error(`${target.host} did not answer in time`)));
        request.on('error', reject);
    });
}
