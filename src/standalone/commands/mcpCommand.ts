/**
 * `codico mcp`: the MCP servers of this project (.mcp.json).
 *   codico mcp list
 *   codico mcp add <name> -- <command> [args…] [--env KEY=VALUE]…     a local server (stdio)
 *   codico mcp add <name> <https://url> [--header "Name: value"]…      a remote server (streamable HTTP)
 *   codico mcp add <name>                                               one of the catalog (codico mcp catalog)
 *   codico mcp catalog                                                  known servers, each pinned to a version
 *   codico mcp remove <name>
 *   codico mcp login <name> [--new-client] / logout <name>              sign in to a remote server (OAuth)
 * Servers still start only with --allow-mcp (or from /mcp in the chat), and each start and tool call asks first.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { CommandContext, takeOption } from './context';
import { readHidden } from './auth';
import { forgetToken, McpClientNeeded, openInBrowser, OwnClient, probeChallenge, signIn, clientFrom, storedClient, storedToken } from '../mcpAuth';
import { KNOWN_REMOTES, knownRemote } from '../mcpKnown';
import { commandLine, McpCatalogEntry, parseCatalog } from '../../mcpCatalog';

type ServerEntry = { command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> };

/** The catalog the extension shows (media/mcpCatalog.json), bundled with the CLI: known servers, each checked with Codico and pinned to a version. */
// eslint-disable-next-line @typescript-eslint/no-var-requires
export const MCP_CATALOG: McpCatalogEntry[] = parseCatalog(JSON.stringify(require('../../../media/mcpCatalog.json')));

/** The project's MCP configuration file: .mcp.json (or mcp.json when that is the one there). */
export function configPath(cwd: string): string {
    const existing = ['.mcp.json', 'mcp.json'].map(f => path.join(cwd, f)).find(f => fs.existsSync(f));
    return existing ?? path.join(cwd, '.mcp.json');
}

function readConfig(file: string): { mcpServers: Record<string, ServerEntry> } {
    if (!fs.existsSync(file)) { return { mcpServers: {} }; }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: Record<string, ServerEntry> };
    return { ...parsed, mcpServers: parsed.mcpServers ?? {} };
}

function writeConfig(file: string, config: { mcpServers: Record<string, ServerEntry> }): void {
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n');
    fs.renameSync(temp, file);
}

/** Split `name: value` / `KEY=VALUE` options out of an argument list. */
function pairs(args: string[], flag: string, separator: RegExp): [Record<string, string>, string[]] {
    const found: Record<string, string> = {};
    const rest: string[] = [];
    for (let i = 0; i < args.length; i++) {
        if (args[i] !== flag) { rest.push(args[i]); continue; }
        const raw = args[++i];
        const at = raw?.search(separator) ?? -1;
        if (!raw || at <= 0) { throw new Error(`${flag} needs a value like ${flag === '--env' ? 'KEY=VALUE' : '"Name: value"'}`); }
        found[raw.slice(0, at).trim()] = raw.slice(at + 1).trim();
    }
    return [found, rest];
}

/** How `codico mcp login` talks to the person: questions, answers typed without being shown, and the browser. */
export interface LoginUi { line(label: string): Promise<string>; hidden(label: string): Promise<string>; open(url: string): void }

const terminalUi = (ctx: CommandContext): LoginUi => ({
    line: async label => {
        const reader = readline.createInterface({ input: process.stdin, output: ctx.out });
        try { return await reader.question(label); } finally { reader.close(); }
    },
    hidden: label => readHidden(label, ctx.out),
    open: openInBrowser,
});

/** What a client ID typed for this server must look like; what is wrong with it, or undefined. */
export function clientProblem(url: string, clientId: string): string | undefined {
    const client = knownRemote(url)?.signIn?.client;
    return client && !client.idPattern.test(clientId) ? `That does not look like a client ID of this service: it looks like ${client.idLooksLike}` : undefined;
}

/** The person's own client ID and secret, for a server that lets no application register. */
async function askClient(url: string, ctx: CommandContext, ui: LoginUi): Promise<OwnClient> {
    const client = knownRemote(url)?.signIn?.client;
    for (const line of client?.steps ?? ['This server lets no application register itself. Create an OAuth client (desktop application) with the service, and give it here.']) { ctx.out.write(line + '\n'); }
    if (client) { ctx.out.write(`\n  ${ctx.p.cyan(client.page)}\n\n`); }
    const clientId = (await ui.line('Client ID: ')).trim();
    if (!clientId) { throw new Error('No client ID given: not signed in'); }
    const problem = clientProblem(url, clientId);
    if (problem) { throw new Error(problem); }
    if (client?.noSecret) { return { clientId }; }
    const clientSecret = (await ui.hidden('Client secret (not shown; enter when there is none): ')).trim();
    return { clientId, ...(clientSecret ? { clientSecret } : {}) };
}

export async function mcpCommand(args: string[], ctx: CommandContext, ui?: LoginUi): Promise<number> {
    const { p, out } = ctx;
    const file = configPath(ctx.cwd);
    const [action = 'list', name, ...rest] = args;
    if (action === 'list') {
        const servers = Object.entries(readConfig(file).mcpServers);
        if (ctx.json) { out.write(JSON.stringify(Object.fromEntries(servers), null, 2) + '\n'); return 0; }
        if (!servers.length) { out.write(p.gray(`No MCP servers in ${path.basename(file)}. Add one with: codico mcp add <name> -- <command>, or one of codico mcp catalog`) + '\n'); return 0; }
        for (const [serverName, entry] of servers) {
            const signedIn = entry.url && storedToken(entry.url) ? p.green(' · signed in') : '';
            out.write(`${p.bold(serverName.padEnd(16))} ${entry.url ? p.cyan(entry.url) + p.gray(' (http)') + signedIn : [entry.command, ...(entry.args ?? [])].join(' ')}\n`);
        }
        out.write(p.gray(`\n${file} · servers start with --allow-mcp, or from /mcp in the chat`) + '\n');
        return 0;
    }
    if (action === 'catalog') {
        const configured = readConfig(file).mcpServers;
        const remotes = KNOWN_REMOTES.map(({ id, name: title, publisher, description, url, requires, tools, homepage }) =>
            ({ id, name: title, publisher, description, url, requires, tools, homepage, commandLine: url, added: !!configured[id] }));
        const rows = [...MCP_CATALOG.map(entry => ({ ...entry, commandLine: commandLine(entry.command, entry.args), added: !!configured[entry.id] })), ...remotes];
        if (ctx.json) { out.write(JSON.stringify(rows, null, 2) + '\n'); return 0; }
        for (const row of rows) {
            out.write(`${p.bold(row.id)}  ${row.name}, by ${row.publisher}${row.added ? p.green(' · added here') : ''}\n`);
            out.write(`  ${row.description}\n`);
            out.write(p.gray(`  ${row.commandLine} · ${row.tools} tools, each described to the model on every request · needs ${row.requires}`) + '\n');
        }
        out.write(p.gray('\nAdd one with: codico mcp add <name>. It starts with --allow-mcp or from /mcp in the chat, and asks before it does.') + '\n');
        return 0;
    }
    if (!name || !/^[\w.-]{1,64}$/.test(name)) { throw new Error(`codico mcp ${action} needs a server name (letters, digits, . _ -)`); }
    const config = readConfig(file);
    if (action === 'login' || action === 'logout') {
        const url = config.mcpServers[name]?.url;
        if (!url) { throw new Error(`${name} is not a remote (http) MCP server in ${path.basename(file)}`); }
        if (action === 'logout') {
            out.write(forgetToken(url) ? `${p.green('✓')} Signed out of ${name}\n` : p.gray(`Not signed in to ${name}.`) + '\n');
            return 0;
        }
        const known = knownRemote(url);
        // A known server may list its tools to anyone, and ask only when one is called.
        const challenge = (known?.builtIn ? '' : await probeChallenge(url)) ?? (known?.signIn ? '' : undefined);
        if (challenge === undefined) { out.write(p.gray(`${name} answered without asking for a sign-in: nothing to do.`) + '\n'); return 0; }
        const [again] = takeOption(rest, '--new-client', false);
        const talk = ui ?? terminalUi(ctx);
        const login = (client?: OwnClient): Promise<void> => signIn(url, challenge, {
            open: talk.open, client,
            onUrl: link => out.write(`Opening the sign-in page in your browser. If it does not open, visit:\n  ${link}\n`),
        });
        const give = async (): Promise<void> => {
            if (!ctx.interactive) { throw new Error(`Signing in to ${name} needs a client ID of your own: run codico mcp login ${name} in a terminal`); }
            await login(await askClient(url, ctx, talk));
        };
        const shared = again ? undefined : clientFrom(url);
        if (shared) { out.write(p.gray(`With the client ID you gave for ${shared.name}.`) + '\n'); }
        if (again || (known?.signIn?.client && !known.signIn.clientId && !storedClient(url))) { await give(); }
        else {
            try { await login(); }
            catch (error) { if (!(error instanceof McpClientNeeded)) { throw error; } await give(); }
        }
        out.write(`${p.green('✓')} Signed in to ${name}\n`);
        return 0;
    }
    if (action === 'remove') {
        if (!config.mcpServers[name]) { throw new Error(`No MCP server named ${name} in ${path.basename(file)}`); }
        delete config.mcpServers[name];
        writeConfig(file, config);
        out.write(`${p.green('✓')} Removed ${name}\n`);
        return 0;
    }
    if (action === 'add') {
        let entry: ServerEntry;
        const dash = rest.indexOf('--');
        if (dash >= 0) {
            const [env, before] = pairs(rest.slice(0, dash), '--env', /=/);
            if (before.length) { throw new Error('Put options before --, and the command after it'); }
            const [command, ...commandArgs] = rest.slice(dash + 1);
            if (!command) { throw new Error('codico mcp add <name> -- <command> needs a command after --'); }
            entry = { command, args: commandArgs, ...(Object.keys(env).length ? { env } : {}) };
        } else if (rest.length === 0 && MCP_CATALOG.some(known => known.id === name)) {
            // A server of the catalog, as it was checked with Codico
            const known = MCP_CATALOG.find(entry => entry.id === name)!;
            entry = { command: known.command, args: known.args };
            out.write(p.gray(`${known.name} by ${known.publisher}: ${commandLine(known.command, known.args)} (needs ${known.requires})`) + '\n');
        } else if (rest.length === 0 && KNOWN_REMOTES.some(known => known.id === name)) {
            const known = KNOWN_REMOTES.find(one => one.id === name)!;
            entry = { url: known.url };
            out.write(p.gray(`${known.name} by ${known.publisher}: ${known.url} (needs ${known.requires})`) + '\n');
        } else {
            const [headers, remaining] = pairs(rest, '--header', /:/);
            const url = remaining[0];
            if (!url || !/^https?:\/\//i.test(url)) { throw new Error(`Give a command after -- for a local server, an http(s) URL for a remote one, or the name of one of the catalog (${[...MCP_CATALOG, ...KNOWN_REMOTES].map(known => known.id).join(', ')})`); }
            entry = { url, ...(Object.keys(headers).length ? { headers } : {}) };
        }
        const replaced = !!config.mcpServers[name];
        config.mcpServers[name] = entry;
        writeConfig(file, config);
        out.write(`${p.green('✓')} ${replaced ? 'Updated' : 'Added'} ${name} in ${path.basename(file)}. Start Codico with --allow-mcp to use it.\n`);
        if (knownRemote(entry.url)?.signIn && !storedToken(entry.url!)) { out.write(`Sign in first: ${p.bold(`codico mcp login ${name}`)}\n`); }
        return 0;
    }
    throw new Error(`Unknown mcp action "${action}" (list, catalog, add, remove, login, logout)`);
}
