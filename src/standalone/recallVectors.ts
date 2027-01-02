/** A small, session-local cache. Only exchanges already authorized by Recall are candidates. */
import { createHash } from 'node:crypto';
import { looksLikeSecret } from '../projectMemory';
import { embed, embeddingEndpoint } from './semanticIndex';

export interface VectorCandidate { key: string; asked: string; last: string }
const clip = (s: string) => s.slice(0, 700);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

function normalize(row: number[]): number[] {
    if (!Array.isArray(row) || !row.length || row.length > 8192 || !row.every(Number.isFinite)) { throw new Error('Bad vector'); }
    const length = Math.sqrt(row.reduce((total, x) => total + x * x, 0));
    if (!length || !Number.isFinite(length)) { throw new Error('Empty vector'); }
    return row.map(x => x / length);
}

export class RecallVectors {
    private readonly vectors = new Map<string, number[]>();
    private source = '';

    async scores(model: string, url: string, query: string, candidates: VectorCandidate[], signal?: AbortSignal): Promise<Map<string, number>> {
        const scores = new Map<string, number>();
        signal?.throwIfAborted();
        if (!model.startsWith('ollama/') || !candidates.length || looksLikeSecret(query)) { return scores; }
        const endpoint = embeddingEndpoint(model, url);
        if ('error' in endpoint || !endpoint.local || !endpoint.ollama) { return scores; }
        const target = new URL(endpoint.url);
        if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.search || target.hash) { return scores; }
        const source = JSON.stringify([model, endpoint.url]);
        if (source !== this.source) { this.vectors.clear(); this.source = source; }
        const entries = candidates.slice(0, 48).flatMap(one => {
            const text = clip(one.asked) + '\n' + clip(one.last);
            return looksLikeSecret(text) ? [] : [{ key: one.key, text, id: hash(text) }];
        });
        if (!entries.length) { return scores; }
        const missing = new Map(entries.filter(e => !this.vectors.has(e.id)).map(e => [e.id, e.text]));
        const stop = new AbortController();
        const abort = () => stop.abort();
        signal?.addEventListener('abort', abort, { once: true });
        const timeout = setTimeout(abort, 2200);
        try {
            const [q, ...batch] = (await embed(endpoint, [clip(query), ...missing.values()], stop.signal)).map(normalize);
            if (source !== this.source || stop.signal.aborted) { return scores; }
            const fresh = new Map([...missing.keys()].map((id, i) => [id, batch[i]]));
            for (const { key, id } of entries) {
                const v = fresh.get(id) ?? this.vectors.get(id);
                if (!v || v.length !== q.length) { this.vectors.clear(); return new Map(); }
                scores.set(key, v.reduce((sum, x, i) => sum + x * q[i], 0));
            }
            for (const [id, vector] of fresh) { this.vectors.set(id, vector); }
            while (this.vectors.size > 256) { this.vectors.delete(this.vectors.keys().next().value!); }
            return scores;
        } catch {
            // A missing model, slow server or malformed vector must leave keyword ranking intact.
            return new Map();
        } finally {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', abort);
            signal?.throwIfAborted();
        }
    }
}
