import { isUtf8 } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { collectSearchHits, CodeIndex, renderSearchResults } from '../codeSearch';
import { DEFAULT_MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_CHARS, READ_CONCURRENCY, searchPathPrefix } from '../searchPolicy';
import type { SearchCodeTool } from '../toolParser';
import { fileStamp, SemanticEvidence } from './semanticIndex';

type Revision = { stamp: string; chars: number };

/** A file's text as search_code reads it: undefined when it is too large, binary or gone. */
export async function readCodeText(absolute: string, signal?: AbortSignal): Promise<string | undefined> {
    try {
        const bytes = await fs.readFile(absolute, { signal });
        if (bytes.length <= MAX_FILE_BYTES && !bytes.includes(0) && isUtf8(bytes)) { return bytes.toString('utf8'); }
    } catch { /* deleted, excluded or moved since listing */ }
    return undefined;
}

/**
 * No watcher, subprocess or persistent copy of source. A metadata pass discovers external edits between
 * calls; concurrent requests share that pass. When the project has a semantic index, it adds evidence
 * (one request: the query's vector).
 */
export class WorkspaceCodeSearch {
    private index = new CodeIndex();
    private revisions = new Map<string, Revision>();
    private pending?: Promise<void>;
    private truncated = false;

    constructor(private readonly files: (signal: AbortSignal) => Promise<Array<{file: string; absolute: string}>>,
        private readonly resolve: (name: string) => string,
        private readonly evidence?: () => SemanticEvidence | undefined) {}

    private async read(file: string, signal: AbortSignal): Promise<string | undefined> {
        try { return await readCodeText(this.resolve(file), signal); } catch { return undefined; }
    }

    private async refresh(signal: AbortSignal): Promise<void> {
        const files = await this.files(signal);
        if (this.index.staleShare > 0.33) {
            this.index = new CodeIndex();
            this.revisions.clear();
        }
        let chars = 0;
        const seen = new Set<string>();
        this.truncated = files.length > DEFAULT_MAX_FILES;
        const count = Math.min(files.length, DEFAULT_MAX_FILES);
        batches: for (let at = 0; at < count; at += READ_CONCURRENCY) {
            signal.throwIfAborted();
            const batch = files.slice(at, Math.min(at + READ_CONCURRENCY, count));
            const rows = await Promise.all(batch.map(async ({file, absolute}) => {
                try {
                    // The walker supplies the path for metadata only. Every content read
                    // goes back through the workspace's path and symlink checks.
                    const stat = await fs.lstat(absolute);
                    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) { return; }
                    const stamp = fileStamp(stat);
                    const old = this.revisions.get(file);
                    if (old?.stamp === stamp) { return { file, revision: old }; }
                    const text = await this.read(file, signal);
                    if (text !== undefined) { return { file, revision: { stamp, chars: text.length }, text }; }
                } catch { /* no longer accessible */ }
                return;
            }));
            signal.throwIfAborted();
            // Commit in listing order so equal scores are independent of I/O completion order.
            for (const row of rows) {
                if (!row) { continue; }
                if (chars + row.revision.chars > MAX_TOTAL_CHARS) { this.truncated = true; break batches; }
                chars += row.revision.chars;
                seen.add(row.file);
                if (row.text !== undefined) {
                    this.index.addFile(row.file, row.text);
                    this.revisions.set(row.file, row.revision);
                }
            }
        }
        for (const file of this.revisions.keys()) {
            if (!seen.has(file)) { this.index.removeFile(file); this.revisions.delete(file); }
        }
    }

    async search(tool: SearchCodeTool, signal: AbortSignal): Promise<string> {
        const query = tool.query.trim();
        if (!query) { return 'Search query must contain a word or identifier'; }
        this.pending ??= this.refresh(signal).finally(() => { this.pending = undefined; });
        await this.pending;
        signal.throwIfAborted();
        const prefix = searchPathPrefix(tool.path ?? '');
        // The semantic index lifts what is closest in meaning, in files unchanged since they were embedded
        const boosts = await (this.evidence?.()?.(query, file => this.revisions.get(file)?.stamp, signal) ?? Promise.resolve([])).catch(() => []);
        signal.throwIfAborted();
        const hits = this.index.search(query, Math.min(20, Math.max(1, tool.maxResults ?? 8)), prefix, boosts);
        const result = await collectSearchHits(this.index, hits, query, file => this.read(file, signal));
        signal.throwIfAborted();
        const note = (prefix ? ', under ' + prefix : '') + (this.truncated ? ' (index limit reached)' : '');
        return renderSearchResults(query, result, this.index.fileCount, note);
    }
}
