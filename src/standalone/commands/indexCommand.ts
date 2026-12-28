/**
 * `codico index`: the project's semantic index, with which search_code also finds code by what it does.
 *   codico index [--model <id>]       build it, or bring it up to date: only pieces whose text changed are embedded
 *   codico index status               its model, files and pieces, its age, and the files changed since (--json)
 *   codico index search <words>       the pieces closest in meaning (--json)
 *   codico index clear                remove it
 * The model: --model, else embeddingModel (codico config), else the one the index was made with, else an embeddings
 * model the local server has (ollama pull nomic-embed-text). Where the text goes is said before anything is sent.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadUserConfig } from '../config';
import { NodeWorkspace } from '../nodeWorkspace';
import { embed, EmbeddingEndpoint, embeddingEndpoint, fileStamp, localEmbeddingModels, MAX_PIECES, NO_EMBEDDING_MODEL, removeIndex, savedIndex, SemanticIndex, UpdateReport } from '../semanticIndex';
import { CommandContext, takeOption, timeAgo } from './context';

export const INDEX_HELP = `Usage: codico index [update|status|search <words>|clear] [--model <id>]

  codico index                  Build this project's semantic index, or bring it up to date: only the pieces
                                whose text changed are embedded again
  codico index status           Its model, files and pieces, when it was updated, and the files changed since
  codico index search <words>   The pieces of code closest in meaning to the words
  codico index clear            Remove it: search_code goes back to words only

With an index, search_code also finds code by what it does, not only by its words: "where do we retry failed
requests" finds the loop with a backoff that never says "retry". A chat keeps the index up to date while it is open.

Options:
  --model <id>   The embeddings model: ollama/<name> (on this computer, e.g. ollama/nomic-embed-text),
                 direct:openai/<name>, direct:mistral/<name>, direct:google/<name>, or an OpenRouter id.
                 Default: embeddingModel (codico config), else the index's own, else one Ollama has.
  --json         Output for programs
  --cwd <dir>    The project (default: the current folder)

The files search_code reads are embedded (not .env files or credentials, nor what .codicoignore excludes), at most
${MAX_PIECES.toLocaleString('en-US')} pieces. With a provider's model, their text is sent to it. The index keeps no source text: for each piece, its
lines, a hash and its vector, in ~/.codico/index.
`;

export interface IndexRun { endpoint: EmbeddingEndpoint; index: SemanticIndex; report: UpdateReport; seconds: number; rebuilt: boolean }

/** The model to index with: the one given, else embeddingModel, else the index's own, else one the local server has. */
export async function indexModel(root: string, given: string | undefined, ollamaUrl: string, signal?: AbortSignal): Promise<{ id: string } | { error: string }> {
    const id = given?.trim() || loadUserConfig().config.embeddingModel?.trim() || savedIndex(root)?.model;
    if (id) { return { id }; }
    const found = await localEmbeddingModels(ollamaUrl, signal);
    return found.length ? { id: `ollama/${found[0]}` } : { error: NO_EMBEDDING_MODEL };
}

/**
 * Builds or updates a project's index. `said` hears where the text goes before anything is sent; `progress`, the
 * pieces embedded so far. A model other than the index's makes it again from the start.
 */
export async function updateProjectIndex(root: string, options: { model: string; ollamaUrl: string; signal?: AbortSignal;
    said?: (endpoint: EmbeddingEndpoint, rebuilding: boolean) => void; progress?: (done: number, total: number) => void }): Promise<IndexRun> {
    const endpoint = embeddingEndpoint(options.model, options.ollamaUrl);
    if ('error' in endpoint) { throw new Error(endpoint.error); }
    const existing = savedIndex(root);
    const rebuilding = !!existing && existing.model !== endpoint.id;
    options.said?.(endpoint, rebuilding);
    const index = existing ?? new SemanticIndex(root, endpoint.id);
    const workspace = new NodeWorkspace(root, 'read');
    const files = await workspace.codeFiles(options.signal);
    const started = Date.now();
    const report = await index.update(files, file => workspace.codeText(file, options.signal), (texts, signal) => embed(endpoint, texts, signal),
        { model: endpoint.id, signal: options.signal, progress: options.progress });
    return { endpoint, index, report, seconds: (Date.now() - started) / 1000, rebuilt: rebuilding };
}

/** What an update did, in a line. */
export function indexedText(run: IndexRun): string {
    const { report } = run;
    const done = report.embedded === 0 && !run.rebuilt
        ? `The index is up to date: ${report.files.toLocaleString('en-US')} files, ${report.pieces.toLocaleString('en-US')} pieces`
        : `Indexed ${report.files.toLocaleString('en-US')} files, ${report.pieces.toLocaleString('en-US')} pieces: ${report.embedded.toLocaleString('en-US')} embedded, ${report.kept.toLocaleString('en-US')} unchanged · ${Math.round(run.seconds)} s`;
    return done + (report.truncated ? ` (the first ${MAX_PIECES.toLocaleString('en-US')} pieces only: exclude what does not matter in .codicoignore)` : '');
}

/** Where the text goes, said before indexing. */
export const destinationText = (endpoint: EmbeddingEndpoint, rebuilding: boolean): string =>
    `Embeddings: ${endpoint.id}${endpoint.local ? `, on ${endpoint.destination}` : `. The files' text is sent to ${endpoint.destination}`}.${rebuilding ? ' The index was made with another model: it is made again.' : ''}`;

/** The pieces closest in meaning to the words, in files unchanged since they were embedded. */
export async function searchProjectIndex(root: string, query: string, ollamaUrl: string, limit = 10, signal?: AbortSignal): Promise<Array<{ file: string; start: number; end: number; score: number }>> {
    const index = savedIndex(root);
    if (!index) { throw new Error('this project has no semantic index: codico index builds one'); }
    const endpoint = embeddingEndpoint(index.model, ollamaUrl);
    if ('error' in endpoint) { throw new Error(endpoint.error); }
    const [vector] = await embed(endpoint, [query], signal);
    const current = (file: string): string | undefined => { try { return fileStamp(fs.lstatSync(path.join(root, ...file.split('/')))); } catch { return undefined; } };
    return index.nearest(vector, limit, current);
}

const USAGE = 'codico index [update|status|search <words>|clear] [--model <id>] (codico index --help)';

export async function indexCommand(args: string[], ctx: CommandContext, signal?: AbortSignal): Promise<number> {
    const { p, out, err } = ctx;
    const [model, rest] = takeOption(args, '--model', true);
    const unknown = rest.find(word => word.startsWith('--'));
    if (unknown) { throw new Error(`${unknown} is not an option of codico index (codico index --help)`); }
    const [action = 'update', ...words] = rest;
    const root = fs.realpathSync(ctx.cwd);
    const info = ctx.json ? err : out;

    if (action === 'update' || action === 'build') {
        if (words.length) { throw new Error(USAGE); }
        const chosen = await indexModel(root, model, ctx.ollamaUrl, signal);
        if ('error' in chosen) { throw new Error(chosen.error); }
        // A line that changes in a terminal; elsewhere, nothing until the end
        const live = !!err.isTTY && !ctx.json;
        let shown = '';
        const run = await updateProjectIndex(root, { model: chosen.id, ollamaUrl: ctx.ollamaUrl, signal,
            said: (endpoint, rebuilding) => info.write(p.gray(destinationText(endpoint, rebuilding)) + '\n'),
            progress: (done, total) => {
                if (!live || total === 0) { return; }
                shown = `Embedding ${done.toLocaleString('en-US')}/${total.toLocaleString('en-US')} pieces…`;
                err.write(`\r${shown}`);
            } }).finally(() => { if (shown) { err.write(`\r${' '.repeat(shown.length)}\r`); } });
        if (ctx.json) { out.write(JSON.stringify({ model: run.endpoint.id, ...run.report, seconds: Math.round(run.seconds * 10) / 10, path: run.index.status().path }) + '\n'); return 0; }
        out.write(`${p.green('✓')} ${indexedText(run)}\n`);
        if (run.report.embedded > 0 || run.rebuilt) { out.write(p.gray('  search_code now finds code by what it does too. codico index brings it up to date; a chat keeps it so while it is open.') + '\n'); }
        return 0;
    }

    if (action === 'status') {
        if (words.length) { throw new Error(USAGE); }
        const index = savedIndex(root);
        if (!index) {
            if (ctx.json) { out.write('null\n'); }
            else { out.write(p.gray('This project has no semantic index: codico index builds one.') + '\n'); }
            return 0;
        }
        const status = index.status();
        const changed = await index.changed(await new NodeWorkspace(root, 'read').codeFiles(signal));
        if (ctx.json) { out.write(JSON.stringify({ ...status, changed }, null, 2) + '\n'); return 0; }
        out.write(`${p.bold(status.model)} · ${status.files.toLocaleString('en-US')} files, ${status.pieces.toLocaleString('en-US')} pieces${status.dimensions ? ` of ${status.dimensions} numbers` : ''}`
            + ` · updated ${status.updatedAt ? timeAgo(status.updatedAt) : 'never'}${changed ? p.yellow(` · ${changed} file${changed === 1 ? '' : 's'} changed since (codico index)`) : ''}\n`);
        out.write(p.gray(status.path) + '\n');
        return 0;
    }

    if (action === 'search') {
        const query = words.join(' ').trim();
        if (!query) { throw new Error('codico index search needs words to look for'); }
        const found = await searchProjectIndex(root, query, ctx.ollamaUrl, 10, signal);
        if (ctx.json) { out.write(JSON.stringify(found.map(hit => ({ ...hit, score: Math.round(hit.score * 1000) / 1000 })), null, 2) + '\n'); return 0; }
        if (!found.length) { out.write(p.gray('Nothing in the index (files changed since they were embedded are left out: codico index).') + '\n'); return 0; }
        const width = Math.max(...found.map(hit => `${hit.file}:${hit.start}-${hit.end}`.length));
        for (const hit of found) { out.write(`${`${hit.file}:${hit.start}-${hit.end}`.padEnd(width)}  ${p.gray(hit.score.toFixed(2))}\n`); }
        return 0;
    }

    if (action === 'clear' || action === 'remove') {
        if (words.length) { throw new Error(USAGE); }
        const removed = removeIndex(root);
        if (ctx.json) { out.write(JSON.stringify({ removed }) + '\n'); return 0; }
        out.write(removed ? `${p.green('✓')} Removed this project's semantic index: search_code goes back to words only.\n` : p.gray('This project has no semantic index.') + '\n');
        return 0;
    }

    throw new Error(USAGE);
}
