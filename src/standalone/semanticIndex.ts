/**
 * The semantic index: the project's files cut into the pieces search_code ranks, each with an embedding (a vector
 * that stands for what the piece means), computed by an embeddings model: on this computer (Ollama, LM Studio) or a
 * provider's. search_code asks it for the pieces closest in meaning to a query and lifts them among its results, so
 * code is found by what it does, not only by its words. The extension's "Codico: Index Workspace" does the same there.
 *
 * Kept in ~/.codico/index/<project>.json: for each file, its pieces' lines, a hash of their text and their vectors.
 * No source text. A piece whose text has not changed keeps its vector, so an update embeds only what changed. Only
 * the files search_code reads are embedded: not .env files or credentials, nor what .codicoignore excludes.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { chunkBySymbols, CodeBoost, extractSymbols } from '../codeSearch';
import { codicoHome } from './projectContext';

// ── Embeddings models ───────────────────────────────────────────────────────────

/** Where the text of the pieces is sent, and as what. */
export interface EmbeddingEndpoint {
    /** As given: ollama/nomic-embed-text, direct:openai/text-embedding-3-small, or an OpenRouter id. */
    id: string;
    /** The OpenAI-compatible embeddings address. */
    url: string;
    /** The model's name there. */
    model: string;
    key?: string;
    /** The server is on this computer: nothing leaves it. */
    local: boolean;
    /** A local server (Ollama's own address is tried when the OpenAI-compatible one is missing). */
    ollama: boolean;
    /** Where the text goes, said before indexing. */
    destination: string;
}

const PROVIDERS: Record<string, { url: string; key: string; name: string }> = {
    openai: { url: 'https://api.openai.com/v1/embeddings', key: 'OPENAI_API_KEY', name: 'OpenAI' },
    mistral: { url: 'https://api.mistral.ai/v1/embeddings', key: 'MISTRAL_API_KEY', name: 'Mistral' },
    google: { url: 'https://generativelanguage.googleapis.com/v1beta/openai/embeddings', key: 'GOOGLE_API_KEY', name: 'Google' },
};

const onThisComputer = (url: string): boolean => {
    try { return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(url).hostname); } catch { return false; }
};

/** The address, key and destination of an embeddings model, or what is missing. */
export function embeddingEndpoint(id: string, ollamaUrl: string, env: NodeJS.ProcessEnv = process.env): EmbeddingEndpoint | { error: string } {
    const given = id.trim();
    if (given.startsWith('ollama/')) {
        const model = given.slice('ollama/'.length);
        if (!model) { return { error: 'ollama/ needs a model name, such as ollama/nomic-embed-text' }; }
        const base = ollamaUrl.replace(/\/+$/, '');
        const local = onThisComputer(base);
        let host = base;
        try { host = new URL(base).host; } catch { /* said as given */ }
        return { id: given, url: `${base}/v1/embeddings`, model, local, ollama: true, destination: local ? 'this computer (nothing leaves it)' : `the server at ${host}` };
    }
    const direct = /^direct:([a-z]+)\/(.+)$/.exec(given);
    if (direct) {
        const provider = PROVIDERS[direct[1]];
        if (!provider) { return { error: `${direct[1]} has no embeddings Codico can use: direct:openai/…, direct:mistral/… and direct:google/… do` }; }
        const key = env[provider.key];
        if (!key) { return { error: `${given} needs ${provider.key} (codico auth set ${direct[1]} <key>)` }; }
        return { id: given, url: provider.url, model: direct[2], key, local: false, ollama: false, destination: `${provider.name} (${new URL(provider.url).host})` };
    }
    if (/^(?:claude-code|chatgpt|codex)\//.test(given)) { return { error: `${given} is a chat model reached through a login: it has no embeddings` }; }
    const routed = given.replace(/^openrouter\//, '');
    if (/^[\w.-]+\/[\w.:-]+$/.test(routed)) {
        const key = env.OPENROUTER_API_KEY;
        if (!key) { return { error: `${given} is an OpenRouter model: it needs OPENROUTER_API_KEY (codico auth set openrouter <key>)` }; }
        return { id: given, url: 'https://openrouter.ai/api/v1/embeddings', model: routed, key, local: false, ollama: false, destination: 'OpenRouter (openrouter.ai)' };
    }
    return { error: `${given || '(none)'} is not an embeddings model Codico knows: ollama/<name>, direct:openai/<name>, direct:mistral/<name>, direct:google/<name> or an OpenRouter id` };
}

/** An AbortSignal for one request: the caller's, and a time limit. `done` lets go of both. */
function limited(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; done: () => void } {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('no answer in time')), ms);
    const follow = (): void => controller.abort(signal?.reason);
    if (signal?.aborted) { controller.abort(signal.reason); } else { signal?.addEventListener('abort', follow, { once: true }); }
    return { signal: controller.signal, done: () => { clearTimeout(timer); signal?.removeEventListener('abort', follow); } };
}

type Reply = { status: number; ok: boolean; text: string };

function problem(reply: Reply, endpoint: EmbeddingEndpoint): string {
    let detail = reply.text;
    try {
        const json = JSON.parse(reply.text) as { error?: { message?: string } | string; message?: string };
        detail = String((typeof json.error === 'object' ? json.error?.message : json.error) ?? json.message ?? '');
    } catch { /* not JSON: said as it is */ }
    detail = detail.replace(/\s+/g, ' ').trim().slice(0, 240);
    return `${endpoint.id}: HTTP ${reply.status}${detail ? ` (${detail})` : ''}`;
}

const parsed = (reply: Reply, endpoint: EmbeddingEndpoint): unknown => {
    try { return JSON.parse(reply.text); } catch { throw new Error(`${endpoint.id} did not answer with JSON`); }
};

/** The vectors of some texts, in their order. */
export async function embed(endpoint: EmbeddingEndpoint, texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) { return []; }
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'Codico' };
    if (endpoint.key) { headers.authorization = `Bearer ${endpoint.key}`; }
    if (endpoint.url.startsWith('https://openrouter.ai/')) { headers['x-title'] = 'Codico'; }
    const send = async (url: string): Promise<Reply> => {
        const request = limited(signal, 120_000);
        try {
            const response = await fetch(url, { method: 'POST', ...(endpoint.local ? { redirect: 'error' as const } : {}), headers, body: JSON.stringify({ model: endpoint.model, input: texts }), signal: request.signal });
            // The body is read while the time limit still applies
            return { status: response.status, ok: response.ok, text: await response.text() };
        } catch (error) {
            if (signal?.aborted) { throw signal.reason instanceof Error ? signal.reason : new Error('stopped'); }
            const cause = (error as { cause?: { code?: string; message?: string; errors?: Array<{ code?: string }> } }).cause;
            const reason = request.signal.aborted ? 'no answer in time' : cause?.code ?? cause?.errors?.[0]?.code ?? cause?.message ?? (error as Error).message;
            throw new Error(`${endpoint.destination} could not be reached for ${endpoint.id} (${reason})`);
        } finally { request.done(); }
    };
    const reply = await send(endpoint.url);
    let vectors: unknown;
    if (reply.status === 404 && endpoint.ollama) {
        // An Ollama older than its OpenAI-compatible embeddings answers on its own address
        const native = await send(endpoint.url.replace(/\/v1\/embeddings$/, '/api/embed')).catch(() => undefined);
        if (!native?.ok) {
            // The answer that says most: an error other than "not found", else the one about the model
            const answers = [native, reply].filter((answer): answer is Reply => !!answer);
            throw new Error(problem(answers.find(answer => answer.status !== 404) ?? answers.find(answer => /model/i.test(answer.text)) ?? reply, endpoint));
        }
        vectors = (parsed(native, endpoint) as { embeddings?: unknown }).embeddings;
    } else if (!reply.ok) {
        throw new Error(problem(reply, endpoint));
    } else {
        const json = parsed(reply, endpoint) as { data?: Array<{ index?: number; embedding?: unknown }> };
        vectors = (json.data ?? []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(item => item.embedding);
    }
    if (!Array.isArray(vectors) || vectors.length !== texts.length || vectors.some(vector => !Array.isArray(vector) || vector.length === 0 || typeof vector[0] !== 'number')) {
        throw new Error(`${endpoint.id} did not answer with one vector for each text`);
    }
    return vectors as number[][];
}

/** Names local servers give embeddings models. */
const EMBEDDING_NAME = /embed|minilm|(?:^|[-_/])bge|(?:^|[-_/])e5[-_]|(?:^|[-_/])gte|arctic/i;
/** The better ones for code first. */
const PREFERRED = ['nomic-embed-text', 'mxbai-embed-large', 'embeddinggemma', 'qwen3-embedding', 'snowflake-arctic-embed', 'bge-m3', 'granite-embedding', 'all-minilm'];

/** The embeddings models the local server has, the better ones first (none when it cannot be reached). */
export async function localEmbeddingModels(ollamaUrl: string, signal?: AbortSignal): Promise<string[]> {
    const base = ollamaUrl.replace(/\/+$/, '');
    const names: string[] = [];
    const get = async (url: string): Promise<unknown> => {
        const request = limited(signal, 4000);
        try { const response = await fetch(url, { signal: request.signal }); return response.ok ? await response.json() : undefined; }
        catch { return undefined; }
        finally { request.done(); }
    };
    const tags = await get(`${base}/api/tags`) as { models?: Array<{ name?: string; model?: string }> } | undefined;
    for (const model of tags?.models ?? []) { const name = model.name ?? model.model; if (name) { names.push(name); } }
    if (names.length === 0) {
        const listed = await get(`${base}/v1/models`) as { data?: Array<{ id?: string }> } | undefined;
        for (const model of listed?.data ?? []) { if (model.id) { names.push(model.id); } }
    }
    const rank = (name: string): number => { const at = PREFERRED.findIndex(prefix => name.replace(/:latest$/, '').startsWith(prefix)); return at < 0 ? PREFERRED.length : at; };
    return [...new Set(names.filter(name => EMBEDDING_NAME.test(name)))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export const NO_EMBEDDING_MODEL = 'There is no embeddings model to index with. Get one for this computer: ollama pull nomic-embed-text '
    + '(free, and nothing leaves the computer). Or choose a provider\'s: codico config set embeddingModel direct:openai/text-embedding-3-small '
    + '(the files\' text is then sent to it).';

/** The model to index with: the one given, else embeddingModel (codico config), else one the local server has. */
export async function chooseEmbeddingModel(given: string | undefined, configured: string | undefined, ollamaUrl: string, signal?: AbortSignal): Promise<{ id: string } | { error: string }> {
    if (given?.trim()) { return { id: given.trim() }; }
    if (configured?.trim()) { return { id: configured.trim() }; }
    const found = await localEmbeddingModels(ollamaUrl, signal);
    return found.length ? { id: `ollama/${found[0]}` } : { error: NO_EMBEDDING_MODEL };
}

// ── The index ───────────────────────────────────────────────────────────────────

const VERSION = 1;
/** At most this many pieces (about 15 MB of vectors at 768 numbers each). */
export const MAX_PIECES = 20_000;
/** Pieces sent in one request. */
const BATCH = 32;
/** A piece's text is cut here: embeddings models read about 8,000 tokens at most. */
const MAX_PIECE_CHARS = 6_000;

export interface Piece {
    /** 1-based, inclusive. */
    start: number;
    end: number;
    hash: string;
    /** Quantized: each number times 127 over the largest. Cosines are unchanged by the scale. */
    vector: Int8Array;
    norm: number;
}
interface IndexedFile { stamp: string; pieces: Piece[] }
interface StoredIndex {
    version: number; root: string; model: string; dimensions: number; updatedAt: string; truncated?: boolean;
    files: Record<string, { stamp: string; pieces: Array<{ start: number; end: number; hash: string; vector: string }> }>;
}

export interface IndexStatus { model: string; dimensions: number; files: number; pieces: number; updatedAt: string; truncated: boolean; path: string }
export interface UpdateReport { files: number; pieces: number; embedded: number; kept: number; removed: number; truncated: boolean }

/** Where a project's index is kept. */
export function indexPath(root: string): string {
    return path.join(codicoHome(), 'index', `${createHash('sha256').update(root).digest('hex').slice(0, 24)}.json`);
}

/** A file's identity on disk, as search_code records it: a different stamp means the file may have changed. */
export const fileStamp = (stat: fs.Stats): string => [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');

const textHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);

/**
 * The pieces a file is embedded in: the chunks search_code ranks, so that a match lifts exactly one of them. The
 * text is the file's path and the piece's lines (not their numbers: a piece that only moved keeps its vector).
 */
export function piecesOf(file: string, text: string): Array<{ start: number; end: number; text: string }> {
    const ext = /\.([A-Za-z0-9]+)$/.exec(file)?.[1] ?? '';
    const lines = text.split('\n');
    return chunkBySymbols(lines, extractSymbols(lines, ext))
        .map(chunk => ({ start: chunk.start + 1, end: chunk.end, body: lines.slice(chunk.start, chunk.end).join('\n') }))
        .filter(piece => piece.body.trim())
        .map(piece => ({ start: piece.start, end: piece.end, text: `// ${file}\n${piece.body}`.slice(0, MAX_PIECE_CHARS) }));
}

function quantize(vector: number[]): { vector: Int8Array; norm: number } {
    let largest = 0;
    for (const value of vector) { largest = Math.max(largest, Math.abs(value)); }
    const scale = largest > 0 ? 127 / largest : 0;
    const out = new Int8Array(vector.length);
    let sum = 0;
    for (let i = 0; i < vector.length; i++) { const q = Math.round(vector[i] * scale); out[i] = q; sum += q * q; }
    return { vector: out, norm: Math.sqrt(sum) };
}

const normOf = (vector: Int8Array): number => { let sum = 0; for (const value of vector) { sum += value * value; } return Math.sqrt(sum); };

export class SemanticIndex {
    readonly files = new Map<string, IndexedFile>();
    dimensions = 0;
    updatedAt = '';
    truncated = false;

    constructor(readonly root: string, public model: string) {}

    /** The index saved for this project, or undefined. */
    static load(root: string): SemanticIndex | undefined {
        let raw: StoredIndex;
        try { raw = JSON.parse(fs.readFileSync(indexPath(root), 'utf8')) as StoredIndex; } catch { return undefined; }
        if (raw?.version !== VERSION || typeof raw.model !== 'string' || raw.root !== root || typeof raw.files !== 'object') { return undefined; }
        const index = new SemanticIndex(root, raw.model);
        index.dimensions = Number(raw.dimensions) || 0;
        index.updatedAt = String(raw.updatedAt ?? '');
        index.truncated = raw.truncated === true;
        for (const [file, entry] of Object.entries(raw.files)) {
            const pieces: Piece[] = [];
            for (const stored of entry?.pieces ?? []) {
                const bytes = Buffer.from(String(stored.vector), 'base64');
                const vector = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.length);
                if (vector.length !== index.dimensions) { continue; }
                pieces.push({ start: stored.start, end: stored.end, hash: stored.hash, vector, norm: normOf(vector) });
            }
            index.files.set(file, { stamp: String(entry?.stamp ?? ''), pieces });
        }
        return index;
    }

    /** Written whole, then moved into place: a reader never sees half of it. */
    save(): void {
        const stored: StoredIndex = { version: VERSION, root: this.root, model: this.model, dimensions: this.dimensions, updatedAt: this.updatedAt,
            ...(this.truncated ? { truncated: true } : {}), files: {} };
        for (const [file, entry] of this.files) {
            stored.files[file] = { stamp: entry.stamp, pieces: entry.pieces.map(piece => ({ start: piece.start, end: piece.end, hash: piece.hash,
                vector: Buffer.from(piece.vector.buffer, piece.vector.byteOffset, piece.vector.byteLength).toString('base64') })) };
        }
        const target = indexPath(this.root);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const temporary = `${target}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(stored));
        fs.renameSync(temporary, target);
        remember(this.root, this);
    }

    status(): IndexStatus {
        let pieces = 0;
        for (const entry of this.files.values()) { pieces += entry.pieces.length; }
        return { model: this.model, dimensions: this.dimensions, files: this.files.size, pieces, updatedAt: this.updatedAt, truncated: this.truncated, path: indexPath(this.root) };
    }

    /**
     * The pieces closest in meaning to a query's vector, best first. `current` gives a file's stamp now: a file that
     * changed since it was embedded is left out, since its lines may have moved.
     */
    nearest(query: number[], limit = 8, current?: (file: string) => string | undefined): Array<{ file: string; start: number; end: number; score: number }> {
        if (query.length !== this.dimensions || this.dimensions === 0) { return []; }
        let queryNorm = 0;
        for (const value of query) { queryNorm += value * value; }
        queryNorm = Math.sqrt(queryNorm);
        if (queryNorm === 0) { return []; }
        const found: Array<{ file: string; start: number; end: number; score: number }> = [];
        for (const [file, entry] of this.files) {
            if (current && current(file) !== entry.stamp) { continue; }
            for (const piece of entry.pieces) {
                if (piece.norm === 0) { continue; }
                let dot = 0;
                const vector = piece.vector;
                for (let i = 0; i < vector.length; i++) { dot += vector[i] * query[i]; }
                found.push({ file, start: piece.start, end: piece.end, score: dot / (piece.norm * queryNorm) });
            }
        }
        return found.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.start - b.start).slice(0, limit);
    }

    /** Files listed whose stamp is not the one they were embedded with, or that are not in the index. */
    async changed(list: Array<{ file: string; absolute: string }>): Promise<number> {
        let count = 0;
        for (const { file, absolute } of list) {
            const entry = this.files.get(file);
            if (!entry) { count++; continue; }
            try { if (fileStamp(await fs.promises.lstat(absolute)) !== entry.stamp) { count++; } } catch { count++; }
        }
        const listed = new Set(list.map(item => item.file));
        for (const file of this.files.keys()) { if (!listed.has(file)) { count++; } }
        return count;
    }

    /**
     * Brings the index up to date with the files listed: a file whose stamp changed is read again, and only its pieces
     * whose text is new are embedded (a piece that only moved within its file keeps its vector). Files no longer
     * listed leave it. It is saved as it goes: an update stopped half way keeps what it did.
     */
    async update(list: Array<{ file: string; absolute: string }>, read: (file: string) => Promise<string | undefined>,
        embedder: (texts: string[], signal?: AbortSignal) => Promise<number[][]>,
        options: { model: string; signal?: AbortSignal; progress?: (done: number, total: number) => void }): Promise<UpdateReport> {
        const { signal } = options;
        if (options.model !== this.model) { this.files.clear(); this.model = options.model; this.dimensions = 0; }
        const known = new Map<string, Piece>();
        for (const entry of this.files.values()) { for (const piece of entry.pieces) { known.set(piece.hash, piece); } }
        type Pending = { start: number; end: number; text: string; hash: string; made?: Piece };
        const work: Array<{ file: string; stamp: string; pieces: Pending[]; committed?: boolean }> = [];
        const listed = new Set<string>();
        let count = 0;
        let truncated = false;
        for (const { file, absolute } of list) {
            signal?.throwIfAborted();
            let stat: fs.Stats;
            try { stat = await fs.promises.lstat(absolute); } catch { continue; }
            if (!stat.isFile()) { continue; }
            const stamp = fileStamp(stat);
            const old = this.files.get(file);
            if (old && old.stamp === stamp) {
                if (count + old.pieces.length > MAX_PIECES) { truncated = true; break; }
                count += old.pieces.length;
                listed.add(file);
                continue;
            }
            const text = await read(file);
            if (text === undefined) { continue; }
            const pieces: Pending[] = piecesOf(file, text).map(piece => {
                const hash = textHash(piece.text);
                const reused = known.get(hash);
                return { ...piece, hash, ...(reused ? { made: { ...reused, start: piece.start, end: piece.end } } : {}) };
            });
            if (count + pieces.length > MAX_PIECES) { truncated = true; break; }
            count += pieces.length;
            listed.add(file);
            work.push({ file, stamp, pieces });
        }
        let removed = 0;
        for (const file of [...this.files.keys()]) { if (!listed.has(file)) { this.files.delete(file); removed++; } }
        const missing = work.flatMap(item => item.pieces.filter(piece => !piece.made));
        const kept = work.reduce((sum, item) => sum + item.pieces.filter(piece => piece.made).length, 0);
        // A file joins the index once each of its pieces has its vector
        const commit = (): void => {
            for (const item of work) {
                if (item.committed || !item.pieces.every(piece => piece.made)) { continue; }
                this.files.set(item.file, { stamp: item.stamp, pieces: item.pieces.map(piece => piece.made!) });
                item.committed = true;
            }
        };
        let embedded = 0;
        let finished = false;
        let saved = Date.now();
        options.progress?.(0, missing.length);
        try {
            for (let at = 0; at < missing.length; at += BATCH) {
                signal?.throwIfAborted();
                const batch = missing.slice(at, at + BATCH);
                const vectors = await embedder(batch.map(piece => piece.text), signal);
                batch.forEach((piece, i) => {
                    const vector = vectors[i];
                    if (this.dimensions && vector.length !== this.dimensions) { throw new Error(`${this.model} answered with vectors of ${vector.length} numbers; the index has ${this.dimensions}`); }
                    this.dimensions ||= vector.length;
                    piece.made = { start: piece.start, end: piece.end, hash: piece.hash, ...quantize(vector) };
                });
                embedded += batch.length;
                options.progress?.(embedded, missing.length);
                if (Date.now() - saved > 15_000) { commit(); this.save(); saved = Date.now(); }
            }
            finished = true;
        } finally {
            commit();
            if (finished) { this.truncated = truncated; this.updatedAt = new Date().toISOString(); }
            this.save();
        }
        return { files: this.files.size, pieces: count, embedded, kept, removed, truncated };
    }
}

/** Removes a project's index. True when there was one. */
export function removeIndex(root: string): boolean {
    loaded.delete(root);
    try { fs.rmSync(indexPath(root)); return true; } catch { return false; }
}

// ── What search_code gets from it ───────────────────────────────────────────────

const loaded = new Map<string, { mtimeMs: number; index: SemanticIndex }>();
const remember = (root: string, index: SemanticIndex): void => {
    try { loaded.set(root, { mtimeMs: fs.statSync(indexPath(root)).mtimeMs, index }); } catch { loaded.delete(root); }
};

/** A project's index as saved now: read again when another process (or the chat's update) has written it. */
export function savedIndex(root: string): SemanticIndex | undefined {
    let mtimeMs: number;
    try { mtimeMs = fs.statSync(indexPath(root)).mtimeMs; } catch { loaded.delete(root); return undefined; }
    const known = loaded.get(root);
    if (known && known.mtimeMs === mtimeMs) { return known.index; }
    const index = SemanticIndex.load(root);
    if (index) { loaded.set(root, { mtimeMs, index }); } else { loaded.delete(root); }
    return index;
}

/** How long search_code waits for the vector of its query before it goes on without the index. */
const EVIDENCE_MS = 2500;
const queryVectors = new Map<string, number[]>();

export type SemanticEvidence = (query: string, current: (file: string) => string | undefined, signal?: AbortSignal) => Promise<CodeBoost[]>;

/**
 * search_code's evidence from the project's semantic index, when it has one: the pieces closest in meaning to the
 * query lift the chunks they are, and can bring in one no word of the query matched. A model too slow to answer
 * is not waited for: its answer serves the next search.
 */
export function semanticEvidence(root: string, ollamaUrl: string): SemanticEvidence {
    return async (query, current) => {
        const index = savedIndex(root);
        if (!index || index.dimensions === 0 || index.files.size === 0) { return []; }
        const endpoint = embeddingEndpoint(index.model, ollamaUrl);
        if ('error' in endpoint) { return []; }
        const key = `${index.model}\n${query}`;
        let vector = queryVectors.get(key);
        if (!vector) {
            const asked = embed(endpoint, [query]).then(([found]) => {
                if (queryVectors.size >= 200) { queryVectors.clear(); }
                queryVectors.set(key, found);
                return found;
            });
            let timer: NodeJS.Timeout | undefined;
            vector = await Promise.race([asked.catch(() => undefined), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), EVIDENCE_MS); })]);
            clearTimeout(timer);
            if (!vector) { return []; }
        }
        const nearest = index.nearest(vector, 8, current);
        return nearest.map((hit, rank) => ({ file: hit.file, line: hit.start, toLine: hit.end, weight: 0.6 * (1 - rank / (nearest.length + 1)) }));
    };
}
