/**
 * MCP servers that are not connected, as the model hears of them: without this it does not know that a request about the
 * person's calendar could be answered, and looks for a way around (a file to import, a script). In the chat it may ask to
 * connect one (`/mcp <name>`, through chat_command: the person approves it); elsewhere it says how to start Codico with them.
 */
import { MCP_CATALOG } from './commands/mcpCommand';
import type { McpServerStatus, StdioServerConfig } from './mcp';
import { KNOWN_REMOTES, knownRemote } from './mcpKnown';

export interface McpOffer {
    /** The servers of this folder's .mcp.json. */
    configured: readonly StdioServerConfig[];
    /** How those that were started are doing. */
    statuses?: readonly McpServerStatus[];
    /** Turned off in this folder (/mcp): not offered. */
    disabled?: readonly string[];
    /** In the chat: the model may ask to connect one. */
    canConnect: boolean;
}

/** What a server is for: of one Codico knows in its words, of another only what it starts. */
function about(server: StdioServerConfig): string {
    const known = knownRemote(server.url) ?? MCP_CATALOG.find(one => one.command === server.command && one.args.join(' ') === server.args.join(' '));
    if (known) { return known.description; }
    return server.url ? `a remote server at ${new URL(server.url).host}` : `a local server, ${server.command.split(/[\\/]/).pop()!.slice(0, 40)}`;
}

/** The section of the system prompt; '' when there is nothing to offer. */
export function mcpOffer(given: McpOffer): string {
    const off = new Set(given.disabled ?? []);
    const state = (name: string) => given.statuses?.find(one => one.name === name)?.state;
    // One the person just refused is not asked for again
    const waiting = given.configured.filter(one => !off.has(one.name) && !['connected', 'denied', 'off'].includes(state(one.name) ?? ''));
    const lines = waiting.map(one => `- ${one.name}: ${about(one)}${state(one.name) === 'sign-in' ? ' (needs the user to sign in)' : state(one.name) === 'failed' ? ' (it did not start the last time)' : ''}`);
    if (!given.canConnect) {
        return lines.length ? `MCP servers set up in this folder, but not connected, as Codico was started without --allow-mcp:\n${lines.join('\n')}\nYou cannot use them now. When the task needs one, tell the user to start Codico with --allow-mcp.` : '';
    }
    // Services of the person's own (mail, calendar, files) that this folder has not set up
    const taken = new Set(given.configured.map(one => knownRemote(one.url)?.id));
    const more = KNOWN_REMOTES.filter(one => !taken.has(one.id) && !given.configured.some(other => other.name === one.id));
    if (!lines.length && !more.length) { return ''; }
    return [
        lines.length ? `MCP servers set up in this folder, but not connected:\n${lines.join('\n')}` : '',
        more.length ? `Services of the user that can be connected too: ${more.map(one => one.id).join(', ')}.` : '',
        'When the user asks for something that one of these is for (their mail, calendar, contacts, files…), call chat_command with /mcp <name>, such as /mcp ' + (waiting[0]?.name ?? more[0].id)
            + ': the user approves it, signs in if needed, and you go on with its tools. Do this rather than a way around it, such as a file to import, a script or the browser. If they decline, go on without it and do not ask again. Do not offer one the task does not need.',
    ].filter(Boolean).join('\n');
}
