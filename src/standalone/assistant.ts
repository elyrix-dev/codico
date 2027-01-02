/**
 * `codico assistant`: a chat about the person's own things rather than a project. Their services (mail, calendar, contacts,
 * files) are connected from the start. It works in a folder of its own, so that it has its own conversations, its own list
 * of services and its own memory, which is about the person.
 */
import { profileHome } from './profiles';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { StdioServerConfig, StdioMcpTool } from './mcp';
import { storedToken } from './mcpAuth';
import { KNOWN_REMOTES, knownRemote } from './mcpKnown';

export const assistantFolder = (home = profileHome() ?? os.homedir()): string => path.join(home, 'codico-assistant');

/** Makes the folder; the first time, with the services the person signed in to already, for a project. Gives its path. */
export function openAssistantFolder(home?: string): string {
    const folder = assistantFolder(home);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, '.mcp.json');
    const signedIn = KNOWN_REMOTES.filter(one => storedToken(one.url));
    if (signedIn.length && !fs.existsSync(file)) {
        fs.writeFileSync(file, JSON.stringify({ mcpServers: Object.fromEntries(signedIn.map(one => [one.id, { url: one.url }])) }, null, 2) + '\n');
    }
    return folder;
}

/**
 * How the assistant starts the servers of its folder: a service Codico knows, that the person signed in to, without asking
 * again; one not signed in to waits until it is needed; anything else (a program, an unknown address) asks as everywhere.
 */
export function startsHow(server: StdioServerConfig): 'now' | 'later' | 'ask' {
    if (!knownRemote(server.url) || Object.keys(server.headers ?? {}).length) { return 'ask'; }
    return storedToken(server.url!) ? 'now' : 'later';
}

/** The tools that do not ask in the assistant: those of the known services that only read. All the others ask each time. */
export function readsFreely(tools: readonly StdioMcpTool[], servers: readonly StdioServerConfig[]): string[] {
    const known = new Set(servers.filter(one => startsHow(one) === 'now').map(one => one.name));
    return tools.filter(tool => tool.readOnly && known.has(tool.server)).map(tool => `${tool.server}/${tool.name}`);
}

export const assistantPrompt = (folder: string): string => `[Personal assistant] In this chat you are the user's personal assistant, not a coding agent working on a project. You help with their mail, calendar, contacts, files and documents, with the web, and with everyday questions. You can still program when they ask for it.
- For anything about their own things, look in the connected services before you answer, and never make up what they hold. Use several together when it helps: the contacts for who someone is, the calendar for when they are free, the mail for what was said.
- Do the thing itself: an event goes in the calendar and an email in the mailbox. Do not write a file in its place.
- Send, invite, answer, change or delete only what they asked for. When the person, the time or the text is not clear, ask, or show what you would send.
- Answer briefly, in their language: names, days and local times, without ids or names of tools. Say plainly what you did and what you did not do.
- When they tell you something lasting about themselves (people, habits, how they like their emails), keep it with remember, and use what you were told before. What is only for how you work with them on everything, their projects too, is kept with everywhere: true.
- ${folder} is your own folder, for notes and for the files they ask you to make.`;
