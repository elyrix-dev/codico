/**
 * Agents that work for the chat's own agent (the lead): it hands out parts of a task, they work at the same
 * time, and it reads their reports, has their work checked and brings it into the project. One that writes
 * works in a copy of the project of its own (projectCopy.ts), so agents never get in each other's way; one
 * that only reads works in the project itself.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { commitTaskWork, git, repositoryRoot, withinRepository } from '../backgroundGit';
import type { FileStat } from '../checkpointGit';
import { describe as describeRepositories, linkedBody } from '../crossRepo';
import type { NativeToolDefinition } from '../nativeTools';
import type { ChatMessage } from '../openRouterClient';
import { dependencyOrder, nameRepositories } from '../repositories';
import { parseJsonc } from './debugger';
import { cleanWorkerName, MAX_PATCH_CHARS, TeamTool } from '../teamTools';
import type { StandaloneAgent, StandaloneEvent } from './agent';
import type { Checkpoints } from './checkpoints';
import type { RepositoryGitHub } from './github';
import { ProjectCopy } from './projectCopy';
import { keptHistory } from './sessions';
import { isTaskStatus, TaskBoard, TaskStatus } from './taskBoard';
import { SavedAgent, SavedTeam, sweepTeams, teamKept, TeamStore } from './teamStore';

/** A git repository the team works in: the project's own, or another it goes with (an SDK, a frontend). */
export interface Repository { name: string; root: string }

const samePath = (a: string, b: string): boolean => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

/**
 * The repositories a team works across: the project's own first, then those `codico.repositories` lists in the
 * project's .vscode/settings.json (as the extension reads it), then those added with /repos. Paths are taken from
 * the project's top folder; those that are no git repository are left out. Empty: the project is none.
 */
export async function teamRepositories(cwd: string, added: readonly string[] = []): Promise<Repository[]> {
    const own = await repositoryRoot(cwd);
    if (!own) { return []; }
    const listed: string[] = [];
    try {
        const settings = parseJsonc(fs.readFileSync(path.join(own, '.vscode', 'settings.json'), 'utf8')) as Record<string, unknown>;
        const value = settings['codico.repositories'];
        if (Array.isArray(value)) { listed.push(...value.filter((entry): entry is string => typeof entry === 'string')); }
    } catch { /* no settings, or none for Codico */ }
    const roots = [own];
    for (const entry of [...listed, ...added]) {
        const root = await repositoryRoot(path.resolve(own, entry.replace(/^~(?=$|[\\/])/, os.homedir())));
        if (root && !roots.some(known => samePath(known, root))) { roots.push(root); }
    }
    return nameRepositories(roots);
}
import { Conversation, Recorder, restoredBlocks, savedTimeline } from './tui/conversation';
import { toolLabel } from './tui/renderer';

export type AgentRole = 'developer' | 'tester' | 'writer' | 'explorer' | 'reviewer';

export const AGENT_ROLES: Record<AgentRole, { what: string; writes: boolean; brief: string }> = {
    developer: { what: 'writes and checks a part of the work', writes: true, brief: 'You are a developer. Implement the task below completely, then check it: build it, and run or write the tests that show it works. Finish with a short report: what you changed, how you checked it and what came out, and anything left open.' },
    tester: { what: 'writes and runs tests', writes: true, brief: 'You are the tester. Write the tests the task below calls for, run them, and report exactly what passes and what fails, with the failing output. Change the code under test only if the task says so: otherwise report the fault.' },
    writer: { what: 'writes documentation', writes: true, brief: 'You write documentation. Read the code first and describe only what it does. Keep the project\'s tone and format. Finish with a short report of what you wrote and what you were unsure of.' },
    explorer: { what: 'reads and reports, changes nothing', writes: false, brief: 'You explore the project and report. You cannot change files. Answer the task below with what you found, naming files and lines.' },
    reviewer: { what: 'checks others\' work, changes nothing', writes: false, brief: 'You are the reviewer. You cannot change files. Report each problem with its file and line and why it is wrong, the most serious first, then say whether the work can go in as it is.' },
};
export const isAgentRole = (value: string | undefined): value is AgentRole => value !== undefined && value in AGENT_ROLES;

/** `waiting`: for the person's approval. */
export type AgentState = 'starting' | 'working' | 'waiting' | 'done' | 'failed' | 'stopped';

export interface Agent {
    readonly id: string;
    readonly name: string;
    readonly role: AgentRole;
    readonly task: string;
    model: string;
    state: AgentState;
    /** What it does right now, in a few words. */
    activity: string;
    /** Seconds it has worked, without the stretch it is in; and since when it is in one. */
    seconds: number;
    since?: number;
    steps: number;
    failed: number;
    tokens: { in: number; out: number };
    costUsd: number;
    /** What it said and did. */
    readonly talk: Conversation;
    report?: string;
    /** Why it failed. */
    note?: string;
    changes: FileStat[];
    /** Its work so far is in the project. */
    merged: boolean;
    /** A helper of the delegate tool: it reads and reports within one step of the lead. */
    helper?: boolean;
    copy?: ProjectCopy;
    /** Another repository than the project's, that it works in: its name, and its folder. */
    repo?: string;
    root?: string;
    /** The task of the board it works on: its state follows the agent's. */
    boardTask?: string;
}

export interface TeamHost {
    lifecycle?: import('./lifecycle').Lifecycle;
    checkpoints: Checkpoints;
    /** Where the copies are made. */
    folder: string;
    /** How many may work at once. */
    most(): number;
    model(role: AgentRole): string;
    /** The agent's runtime in its folder. */
    runner(agent: Agent, folder: string, onEvent: (event: StandaloneEvent) => void): StandaloneAgent;
    /** May this work come into the project? With a reason for the lead when not. */
    approve(agent: Agent, patch: string): Promise<{ approved: boolean; reason?: string }>;
    /** Throws for a file of the project (or of the repository at `root`) that must not be written. */
    allowed(file: string, root?: string): unknown;
    /** What agents did reached the files of the project (or of the repository at `root`). */
    brought(files: string[], root?: string): void;
    /** The repositories the team works across, the project's own first. One or none: a single repository. */
    repositories?(): Repository[];
    /** The checkpoint store of another repository than the project's: its copies are made from there. */
    checkpointsFor?(root: string): Checkpoints;
    /** Runs a command in a folder, asked like any command: the integrated tests. */
    runCommand?(command: string, cwd: string, signal: AbortSignal): Promise<{ exitCode: number | null; output: string; declined?: boolean }>;
    /** GitHub for a repository, to publish to. */
    github?(root: string): Promise<RepositoryGitHub | { error: string }>;
    /** Shows what would be published, and asks; true when the person agrees. */
    approvePublish?(plan: string): Promise<boolean>;
    /** Something changed that is shown. */
    changed(): void;
    /** For the transcript: an agent has started or ended. */
    say(agent: Agent, what: 'started' | 'ended'): void;
    /** For the transcript: an agent sent a message to another, or to the lead ("lead"). */
    told?(from: Agent, to: string, text: string): void;
    /** The task board, kept with the lead's conversation. None: the team keeps one while it lasts. */
    board?(): TaskBoard | undefined;
    /** For the transcript: an agent started by itself on a task of the board, the tasks it waited for being done. */
    scheduled?(agent: Agent, task: { id: string; title: string }): void;
    /**
     * Where the team is kept with the lead's conversation, so that it goes on after the program ends or stops (keep,
     * restore). None: it ends with the program.
     */
    store?(): TeamStore | undefined;
    /** The lead is at work on a request: a team that stops meanwhile goes on with it when it comes back. */
    leadBusy?(): boolean;
}

const WAIT_SECONDS = 600;
const MAX_WAIT_SECONDS = 1800;
const MAX_REPORT = 6000;
/** Started in one conversation, however few work at once: a lead that goes in circles ends here. */
const MAX_AGENTS = 30;
/** How often an agent's changed files are counted while it works. */
const COUNT_EVERY_MS = 1500;
/** Messages between the agents of a team, the lead's included: agents that go on talking stop here. */
const MAX_MESSAGES = 100;
const MAX_MESSAGE = 4000;
/** How long what changed waits before the team is written where it is kept: what changes meanwhile goes with it. */
const SAVE_EVERY_MS = 2000;
const AGENT_STATES: readonly AgentState[] = ['starting', 'working', 'waiting', 'done', 'failed', 'stopped'];
/** What an agent that was at work is told when its team comes back. */
const RESUME = (agent: Agent): string => `[Codico]\nCodico stopped while you were at work, and has started again. Go on with your task from where you were: what you did so far is above${agent.copy ? ', and your work so far is in your copy' : ''}. Do not do again what is done.`;

/** "backend's", "docs'". */
export const whose = (name: string): string => name.endsWith('s') ? `${name}'` : `${name}'s`;
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
/** A task's first words, for a commit or a pull request's title. */
const firstLine = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 72);
export const agentSeconds = (agent: Agent): number => agent.seconds + (agent.since ? (Date.now() - agent.since) / 1000 : 0);
export const isBusy = (agent: Agent): boolean => agent.state === 'starting' || agent.state === 'working' || agent.state === 'waiting';

/** The task board's arguments, for the lead and the agents. */
const BOARD_PROPERTIES = {
    id: { type: 'string', description: 'task: the task changed (t1, t2…); absent, a new one. start: the task of the board the agent works on.' },
    title: { type: 'string', description: 'task: a new task\'s title, or a new title.' },
    status: { type: 'string', enum: ['todo', 'doing', 'done', 'blocked', 'failed'], description: 'task: its state.' },
    after: { type: 'array', items: { type: 'string' }, description: 'task: the tasks it waits for.' },
    note: { type: 'string', description: 'task: a note written on it: what was found, what is left.' },
};

/** The team tool as the lead sees it. */
export const TEAM_DEFINITION: NativeToolDefinition = {
    name: 'team',
    description: 'Lead other agents that work at the same time as each other. "start" one (name, role, text = its complete task; worker = another agent whose work it starts from); "wait" until they have finished (workers = names, all by default) and read their reports; '
        + '"changes" shows what one changed; "review" has a reviewer check it (text = what to look at most); "message" sends one a correction or an answer (text); "merge" brings its work into the project. '
        + 'The agents can message each other and you: what they send you comes with "wait" and your other team calls. '
        + 'The task board, kept with this conversation, holds the work and its state for you and the agents: "tasks" shows it; "task" adds one (title, text = what is to be done, worker = whom it is for, after = the tasks it waits for) '
        + 'or changes one (id, with status, worker, after, title, text or a note). "start" with id starts an agent on a task of the board: its state follows the agent\'s, and its report becomes a note. '
        + 'A task given a role runs by itself: an agent with that role (named worker) starts on it as soon as the tasks it waits for are done, with what they found, as many at once as allowed; '
        + 'from = a task whose agent\'s work it starts from (a tester from a developer\'s). A task that waits for one that failed does not start: set that one to todo again, it runs again, and the rest follows. '
        + 'Across several repositories: "start" with repo = the repository it works in; "integrate" (command; repo = where it runs) runs the tests with every repository side by side and the agents\' work in, '
        + 'leaving the projects as they are; "publish" (workers = names) pushes each one\'s work as a branch and opens linked draft pull requests, a dependency first, after the user agrees.',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['start', 'wait', 'changes', 'review', 'message', 'merge', 'integrate', 'publish', 'tasks', 'task'] },
            repo: { type: 'string', description: 'start, task: the repository the agent works in (when there are several). integrate: the one the command runs in (by default the last in dependency order).' },
            command: { type: 'string', description: 'integrate: the test command, run with every repository side by side.' },
            role: { type: 'string', enum: Object.keys(AGENT_ROLES), description: 'start, and task to have it run by itself: ' + Object.entries(AGENT_ROLES).map(([role, { what }]) => `${role} ${what}`).join('; ') },
            name: { type: 'string', description: 'start: a short name after its part of the work (backend, frontend, docs).' },
            text: { type: 'string', description: 'start: the complete task (with id, the task\'s title and details when absent); the agent sees nothing of this conversation. message: what to tell it. review: what to look at most. task: what is to be done.' },
            worker: { type: 'string', description: 'The agent\'s name. start: the agent whose work the new one starts from.' },
            workers: { type: 'array', items: { type: 'string' }, description: 'wait: the agents waited for; all when absent. publish: the agents whose work is published, one per repository.' },
            timeout_seconds: { type: 'number', description: 'wait: how long at most (600 by default).' },
            ...BOARD_PROPERTIES,
            from: { type: 'string', description: 'task, with role: the task whose agent\'s work this task\'s agent starts from (it waits for it).' },
        },
        required: ['action'],
        additionalProperties: false,
    },
};

/** What is told of a task of the board. */
const taskLine = (task: { id: string; status: string; title: string; owner?: string }): string => `${task.id} [${task.status}] ${task.title}${task.owner ? ` · ${task.owner}` : ''}`;

/** The states a task of the board can be in, as said. */
const STATUS_WORDS = 'todo, doing, done, blocked or failed';

/** What the lead is told about leading. */
export const leadPrompt = (most: number): string => `[Team]
You can lead other agents with the team tool. You plan, hand out parts of the work, check them and bring them together.
Each agent that writes works in a copy of the project of its own, taken as the project is at that moment, at the same time as the others. It sees nothing of this conversation: give it a complete task (the goal, the files and conventions that matter, how to check its work, what to report).
Roles: ${Object.entries(AGENT_ROLES).map(([role, { what }]) => `${role} (${what})`).join(', ')}.
At most ${most} work at once. Split the work so that agents change different files.
1. Read what you need, then say in a few lines which parts there are and who does each.
2. start an agent for each independent part, named after it. A tester can start from a developer's work (worker: its name) once that is done.
3. wait, then read the reports. Look at the changes, or have review check them. Send corrections with message, then wait again.
4. merge the work you accept. If it conflicts with what came in meanwhile, the agent's copy gets the current state: message it to resolve the marked conflicts, wait, and merge again.
The agents can talk to each other (one asks the other about the interface it provides, say) and to you. Their messages to you come with wait; answer with message.
For work of several parts, put them on the task board first (task, with title, text and after for what a part waits for), then start an agent on each part that can begin (start with id). The board is kept with this conversation: the agents see it and write their notes on it, and it is there when the conversation goes on later.
To have the parts run by themselves in order, give each task its role (and worker for its agent's name; from for the task whose work it builds on): an agent starts on a task as soon as the tasks it waits for are done, and is told what they found. Then wait: it waits for all of it.
5. When everything is in, run the project's build and tests yourself and fix what fails. Report it as done only when they pass.
Make small changes yourself: an agent is for a part of some size.
Without native tool calls, write:
\`\`\`team
action: start
role: developer
name: backend
text:
<the complete task>
\`\`\`
\`\`\`team
action: wait
\`\`\``;

/** The team tool as an agent of the team sees it: the others, and messages to them or to the lead. */
export const MEMBER_TEAM_DEFINITION: NativeToolDefinition = {
    name: 'team',
    description: 'Talk to the other agents of your team, who work at the same time as you, and to the lead. "agents": who they are, their roles, tasks and states, and the reports of those that have finished. '
        + '"send" (worker = an agent\'s name, or "lead"; text): a message. It reaches them at their next step, and an answer comes to you the same way. '
        + '"tasks": the team\'s task board. "task": changes a task that is yours or nobody\'s (id, with status, note: what you found or what is left), or adds one you found (title, text).',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['agents', 'send', 'tasks', 'task'] },
            worker: { type: 'string', description: 'send: who it is for: an agent\'s name, or "lead".' },
            text: { type: 'string', description: 'send: the message. task: what is to be done, for a task you add.' },
            ...BOARD_PROPERTIES,
        },
        required: ['action'],
        additionalProperties: false,
    },
};

/** What an agent of a team is told about the others. */
export const memberPrompt = (name: string): string => `[Team]
You are "${name}". With the team tool you see the other agents ("agents": their roles, tasks and states, the reports of those that finished) and message one of them or the lead ("send", worker = its name or "lead"): a question, an answer, or what another needs to know (an interface or a schema you provide, a file you both change, a change that affects its part).
Messages come to you as [From <name>]. When one asks you something, answer it with send. Do not wait for an answer: go on with your task, and an answer comes at a later step. Send only what the work needs, briefly.
The team's task board ("tasks") shows all the work and its state. Write on your task what the others need to know ("task" with id and note), and add a task for work you found that is not yours.
Without native tool calls, write:
\`\`\`team
action: send
worker: backend
text: <the message>
\`\`\``;

export class Team {
    readonly agents: Agent[] = [];
    /** What agents sent the lead and it has not read yet: it comes with its next team call. */
    private readonly forLead: { from: string; role: AgentRole; text: string }[] = [];
    /** Messages sent in this team. */
    private mail = 0;
    /** This team's own name for its folders. */
    private readonly id = randomBytes(3).toString('hex');
    /** The copies of the last integration of the repositories. */
    private readonly integration: ProjectCopy[] = [];
    private readonly runners = new Map<Agent, StandaloneAgent>();
    private readonly stops = new Map<Agent, AbortController>();
    private readonly recorders = new Map<Agent, Recorder>();
    private readonly counted = new Map<Agent, { at: number; timer?: NodeJS.Timeout }>();
    /** Whoever waits for an agent looks again. */
    private readonly waiting = new Set<() => void>();
    /** The person said something: a wait ends, so that the lead reads it. */
    private nudged = false;
    /** Work comes into the project one agent at a time. */
    private bringing: Promise<unknown> = Promise.resolve();
    private tidied = false;
    /** Where this team is kept, once it has it (store). */
    private claimed?: TeamStore;
    private saveTimer?: NodeJS.Timeout;
    /** The agents at work when the team was kept: written down as at work, they go on when it comes back. */
    private readonly resting = new Set<Agent>();
    /** The team is written as kept for later: no Codico has it, and the lead is at no request. */
    private releasing = false;
    /** The team is coming back: not written until all of it is (what is not back yet would be taken as gone). */
    private restoring = false;
    /** Grows each time the team ends or is kept: what was under way is not part of what comes after. */
    private era = 0;

    constructor(private readonly host: TeamHost) { }

    get busy(): Agent[] { return this.agents.filter(isBusy); }

    // ── Kept with the conversation ─────────────────────────────────────────────────────────────────────

    /**
     * Where this team is kept: the host's place for the conversation, once this team has it. Undefined without one, or
     * while another Codico that still runs has the team of this conversation.
     */
    private store(): TeamStore | undefined {
        const store = this.host.store?.();
        if (!store) { return undefined; }
        if (this.claimed !== store) {
            if (store.heldBy() !== undefined) { return undefined; }
            this.claimed = store;
        }
        return store;
    }

    /** Something of the team changed: it is shown, and written soon. */
    private changed(): void { this.host.changed(); this.saveSoon(); }

    /** The team is written within two seconds: what changes meanwhile goes with it. */
    saveSoon(): void {
        if (this.saveTimer || !this.host.store || !this.agents.length) { return; }
        this.saveTimer = setTimeout(() => { this.saveTimer = undefined; this.saveNow(); }, SAVE_EVERY_MS);
        this.saveTimer.unref?.();
    }

    /** The team written where it is kept, as it is now: who its agents are, and each that changed. False: it could not be. */
    saveNow(): boolean {
        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;
        const members = this.agents.filter(agent => !agent.helper);
        const store = members.length && !this.restoring ? this.store() : undefined;
        if (!store) { return false; }
        const stateOf = (agent: Agent): AgentState => this.resting.has(agent) ? 'working' : agent.state;
        try {
            for (const agent of members) {
                const history = this.runners.get(agent)?.history ?? [];
                const signature = [stateOf(agent), history.length, agent.talk.version, agent.steps, agent.merged, agent.changes.length, agent.report?.length ?? -1, agent.note ?? ''].join('|');
                store.saveAgent(agent.id, signature, () => this.snapshot(agent, stateOf(agent), history));
            }
            store.saveTeam({ workspace: this.host.checkpoints.cwd, ...(this.releasing ? {} : { owner: process.pid }), leadBusy: !this.releasing && !!this.host.leadBusy?.(),
                mail: this.mail, forLead: this.forLead }, members.map(agent => ({ id: agent.id, name: agent.name, role: agent.role, state: stateOf(agent) })));
            return true;
        } catch { return false; /* a full disk: the next change tries again */ }
    }

    /** An agent as it is written: what it was given and where it stands, its copy, what it said and did, its history. */
    private snapshot(agent: Agent, state: AgentState, history: ChatMessage[]): SavedAgent {
        return {
            id: agent.id, name: agent.name, role: agent.role, task: agent.task, model: agent.model, state,
            ...(agent.report !== undefined ? { report: agent.report } : {}), ...(agent.note ? { note: agent.note } : {}),
            ...(agent.boardTask ? { boardTask: agent.boardTask } : {}), ...(agent.repo && agent.root ? { repo: agent.repo, root: agent.root } : {}),
            merged: agent.merged, seconds: agentSeconds(agent), steps: agent.steps, failed: agent.failed, tokens: { ...agent.tokens }, costUsd: agent.costUsd,
            changes: agent.changes, ...(agent.copy ? { copy: { folder: agent.copy.folder, ...agent.copy.origin } } : {}),
            history: keptHistory(history), talk: savedTimeline(agent.talk.blocks),
        };
    }

    /** Whose copy it is, should this program end without tidying up; and the team it is kept with, when it is. */
    private mark(copy: ProjectCopy, name: string): void {
        const team = this.store()?.folder;
        fs.writeFileSync(copy.folder + '.json', JSON.stringify({ pid: process.pid, ...copy.origin, name, ...(team ? { team } : {}) }), { mode: 0o600 });
    }

    /**
     * The team kept with its conversation, to go on later (the person quits, or goes to another conversation): the agents
     * at work stop and are written down as at work, and their copies stay, with the work not brought in. Gives what there
     * is to go on with, a phrase for each agent; undefined when there is nothing (no work under way, all of it brought
     * in) or nowhere to keep it: then close() ends the team.
     */
    async keep(): Promise<string[] | undefined> {
        const members = this.agents.filter(agent => !agent.helper);
        if (!members.length || !this.store()) { return undefined; }
        for (const agent of members) { if (agent.copy && !isBusy(agent)) { await this.count(agent); } }
        const unmerged = (agent: Agent): boolean => !!agent.copy && !agent.merged && agent.changes.length > 0;
        const going = members.filter(isBusy);
        if (!going.length && !members.some(unmerged) && !this.pending().length) { return undefined; }
        const said = members.filter(agent => isBusy(agent) || unmerged(agent))
            .map(agent => isBusy(agent) ? `${agent.name} was at work` : `${whose(agent.name)} work is not brought in yet`);
        // Nothing starts by itself, and the tasks of those at work stay as they are
        this.closed = true;
        this.era++;
        for (const agent of going) { this.resting.add(agent); }
        this.stopAll();
        await this.until(() => !this.busy.length, 10);
        await this.dropIntegration();
        this.releasing = true;
        let saved: boolean;
        try { saved = this.saveNow(); } finally { this.releasing = false; }
        if (!saved) {
            // It cannot be written: the team ends instead, and what was not brought in is kept as a patch
            this.resting.clear();
            this.closed = false;
            return undefined;
        }
        // The copies stay for the team to come back to
        this.release();
        return said;
    }

    /** The team as this program has it, let go: its agents, their runtimes, what they sent. */
    private release(): void {
        for (const agent of this.agents) { clearTimeout(this.counted.get(agent)?.timer); }
        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;
        this.agents.length = 0;
        this.forLead.length = 0;
        this.mail = 0;
        for (const map of [this.runners, this.stops, this.recorders, this.counted]) { map.clear(); }
        this.resting.clear();
        this.claimed = undefined;
        // The board it kept while it lasted (none was kept with a conversation) goes with it
        this.ownBoard = undefined;
        this.closed = false;
        this.host.changed();
    }

    /**
     * The team kept with this conversation, back (the program started again, or the conversation goes on): each agent
     * with its copy of the project, what it said and did, and its history. Those that were at work go on from where they
     * were; the others are as they were, their work there to bring in. Gives a line for each, and how many go on.
     */
    async restore(saved: SavedTeam): Promise<{ lines: string[]; resumed: number }> {
        if (this.agents.some(agent => !agent.helper)) { throw new Error('this conversation has a team already'); }
        const store = this.host.store?.();
        if (!store) { throw new Error('the team cannot be kept here'); }
        this.claimed = store;
        this.mail = saved.mail;
        this.forLead.push(...saved.forLead.map(sent => ({ from: sent.from, role: isAgentRole(sent.role) ? sent.role : 'developer' as AgentRole, text: sent.text })));
        const lines: string[] = [];
        const going: Agent[] = [];
        this.restoring = true;
        try { for (const kept of saved.agents) {
            const role: AgentRole = isAgentRole(kept.role) ? kept.role : 'developer';
            const wasBusy = kept.state === 'starting' || kept.state === 'working' || kept.state === 'waiting';
            const state: AgentState = wasBusy ? 'starting' : AGENT_STATES.includes(kept.state as AgentState) ? kept.state as AgentState : 'stopped';
            const agent: Agent = { id: kept.id, name: kept.name, role, task: kept.task, model: kept.model, state, activity: '', seconds: kept.seconds,
                steps: kept.steps, failed: kept.failed, tokens: { ...kept.tokens }, costUsd: kept.costUsd, talk: new Conversation(), changes: kept.changes, merged: kept.merged,
                ...(kept.report !== undefined ? { report: kept.report } : {}), ...(kept.note ? { note: kept.note } : {}),
                ...(kept.boardTask ? { boardTask: kept.boardTask } : {}), ...(kept.repo && kept.root ? { repo: kept.repo, root: kept.root } : {}) };
            const checkpoints = agent.root ? this.host.checkpointsFor?.(agent.root) : this.host.checkpoints;
            let folder = checkpoints?.cwd ?? agent.root ?? this.host.checkpoints.cwd;
            if (AGENT_ROLES[role].writes) {
                const copy = kept.copy ? await ProjectCopy.reopen(kept.copy.folder, { ...kept.copy,
                    now: checkpoints && samePath(checkpoints.store, kept.copy.store) ? () => checkpoints.now() : undefined }) : undefined;
                if (!copy) {
                    // Its copy was removed meanwhile, and its work with it: the task it had is for another agent
                    if (agent.boardTask && (wasBusy || this.board.find(agent.boardTask)?.status === 'doing')) { this.blockTask(agent.boardTask, `${whose(agent.name)} copy of the project is gone, and its work with it.`); }
                    lines.push(`${agent.name} (${role}): its copy of the project is gone, and its work with it`);
                    continue;
                }
                agent.copy = copy;
                folder = copy.folder;
                this.mark(copy, agent.name);
            }
            for (const block of restoredBlocks(kept.talk)) { agent.talk.add(block); }
            this.agents.push(agent);
            this.recorders.set(agent, new Recorder(agent.talk));
            const runner = this.host.runner(agent, folder, event => this.event(agent, event));
            runner.history?.push(...kept.history);
            this.runners.set(agent, runner);
            if (wasBusy) { going.push(agent); }
            const unmerged = !!agent.copy && !agent.merged && agent.changes.length > 0;
            lines.push(`${agent.name} (${role}) ${wasBusy ? 'goes on where it stopped' : agent.state === 'done' ? `has finished${unmerged ? ': its work is not brought in yet' : ''}`
                : agent.state === 'failed' ? `failed${agent.note ? `: ${agent.note}` : ''}` : `was stopped${unmerged ? ': its work is not brought in yet' : ''}`}`);
        } } finally { this.restoring = false; }
        this.saveNow();
        for (const agent of going) {
            agent.talk.add({ kind: 'note', text: 'Codico started again: it goes on from where it was.', at: Date.now() });
            // One that had not begun yet begins
            void this.work(agent, this.runners.get(agent)!.history?.length ? RESUME(agent) : this.brief(agent));
        }
        this.schedule();
        this.host.changed();
        return { lines, resumed: going.length };
    }

    find(name: string | undefined): Agent | undefined {
        const wanted = cleanWorkerName(name);
        return this.agents.find(agent => agent.name === wanted) ?? this.agents.find(agent => !!wanted && wanted.length >= 4 && agent.id.startsWith(wanted));
    }

    // ── What the lead does ─────────────────────────────────────────────────────────────────────────────

    /** The lead's call. The answer is text for the model; a call that makes no sense is explained, not thrown. */
    async run(tool: TeamTool, signal: AbortSignal): Promise<string> {
        return `${await this.leadCall(tool, signal)}${this.leadMail()}`;
    }

    private async leadCall(tool: TeamTool, signal: AbortSignal): Promise<string> {
        const tag = `[team ${tool.action}]`;
        try {
            switch (tool.action) {
                case 'start': return `${tag} ${await this.startCall(tool)}`;
                case 'wait': return `${tag} ${await this.waitCall(tool, signal)}`;
                case 'changes': return `${tag} ${await this.changesCall(this.named(tool))}`;
                case 'review': return `${tag} ${await this.reviewCall(this.named(tool), tool.text, signal)}`;
                case 'message': case 'send': return `${tag} ${this.messageCall(this.named(tool), tool.text)}`;
                case 'merge': return `${tag} ${await this.mergeCall(this.named(tool))}`;
                case 'integrate': return `${tag} ${await this.integrateCall(tool, signal)}`;
                case 'publish': return `${tag} ${await this.publishCall(tool)}`;
                case 'agents': return `${tag} ${this.roster()}`;
                case 'tasks': return `${tag} ${this.board.render()}`;
                case 'task': return `${tag} ${this.taskCall('lead', tool)}`;
                default: return `${tag} ERROR: use start, wait, changes, review, message, merge, integrate, publish, tasks or task.`;
            }
        } catch (error) { return `${tag} ERROR: ${(error as Error).message}`; }
    }

    /** The board of the lead's conversation, or the team's own while it lasts. */
    get board(): TaskBoard { return this.host.board?.() ?? (this.ownBoard ??= new TaskBoard()); }
    private ownBoard?: TaskBoard;

    /**
     * A task added (no id) or changed (id). An agent changes only a task that is its own or nobody's, and is its
     * only owner when it takes one; the lead changes any.
     */
    private taskCall(by: string, tool: TeamTool, member?: Agent): string {
        const status = tool.status;
        if (status !== undefined && !isTaskStatus(status)) { throw new Error(`a task's status is ${STATUS_WORDS}.`); }
        const owner = (name: string | undefined): string | undefined => {
            if (name === undefined) { return undefined; }
            const wanted = name.trim().toLowerCase();
            if (member && wanted && wanted !== member.name) { throw new Error('you can take a task for yourself only (worker: your name): ask the lead for the rest.'); }
            return wanted === 'lead' ? 'lead' : cleanWorkerName(wanted) ?? '';
        };
        // What a task runs with by itself: the lead's to say (an agent that gave tasks roles would start agents)
        const role = tool.role ?? tool.roleName;
        if ((role || tool.from || tool.repo) && member) { throw new Error('only the lead says which tasks run by themselves (role, from, repo): add the task, and tell the lead.'); }
        if (role && !isAgentRole(role)) { throw new Error(`a role is one of ${Object.keys(AGENT_ROLES).join(', ')}.`); }
        const repo = tool.repo?.trim() ? this.repository(tool.repo)?.name ?? '' : undefined;
        const run = { ...(role ? { role } : {}), ...(repo ? { repo } : {}), ...(tool.from ? { from: tool.from } : {}) };
        if (!tool.id) {
            if (!tool.title?.trim()) { throw new Error('give a new task its title, and what is to be done in text; id changes a task already on the board.'); }
            const task = this.board.add(by, { title: tool.title, details: tool.text, owner: owner(tool.worker), after: tool.after, status: status as TaskStatus | undefined, ...run });
            this.schedule();
            return `Added ${taskLine(task)}${task.after.length ? `, after ${task.after.join(', ')}` : ''}.${this.runsWhen(task.id)}`;
        }
        const task = this.board.find(tool.id);
        if (member && task?.owner && task.owner !== member.name) { throw new Error(`${task.id} is ${whose(task.owner)} task: send what you found to ${task.owner}, or to the lead.`); }
        const changed = this.board.update(by, tool.id, { status: status as TaskStatus | undefined, owner: owner(tool.worker), after: tool.after, title: tool.title, details: tool.text, note: tool.note, ...run });
        this.schedule();
        return `${taskLine(changed)}: changed.${this.runsWhen(changed.id)}`;
    }

    /** When a task that runs by itself starts, or that it has, for the lead. */
    private runsWhen(id: string): string {
        const task = this.board.find(id);
        const on = this.agents.find(agent => agent.boardTask === id && isBusy(agent));
        if (task?.role && on) { return ` It has started by itself: ${on.name} works on it.`; }
        if (!task?.role || task.status !== 'todo') { return ''; }
        const waiting = task.after.filter(other => this.board.find(other)?.status !== 'done');
        return waiting.length ? ` It runs by itself once ${waiting.join(', ')} ${waiting.length === 1 ? 'is' : 'are'} done.` : ' It runs by itself as soon as there is room.';
    }

    // ── Tasks that run by themselves ───────────────────────────────────────────────────────────────────

    private scheduling = false;
    private scheduleAgain = false;
    private closed = false;

    /**
     * Starts an agent on each task of the board that runs by itself and can: it is to do, the tasks it waits for are
     * done, and there is room. One that waits for a task that failed stays to do, and starts once that one is done
     * after all (set to todo again, it runs again). Called when the board changes and when an agent ends; one pass at a
     * time, another after it when it was called meanwhile.
     */
    private schedule(): void {
        if (this.closed) { return; }
        if (this.scheduling) { this.scheduleAgain = true; return; }
        this.scheduling = true;
        // A team that ends or is kept meanwhile starts nothing more
        const era = this.era;
        void (async () => {
            try {
                do {
                    this.scheduleAgain = false;
                    for (;;) {
                        const room = this.host.most() - this.busy.filter(agent => !agent.helper).length;
                        const next = this.ready()[0];
                        if (!next || room <= 0 || this.closed || this.era !== era) { break; }
                        try { await this.startScheduled(next); }
                        catch (error) { if (this.era === era) { this.blockTask(next.id, `It could not start: ${(error as Error).message}`); } }
                    }
                } while (this.scheduleAgain && !this.closed && this.era === era);
            } finally {
                this.scheduling = false;
                this.wake();
                // Asked meanwhile for the team that came after (kept, then back)
                if (this.scheduleAgain && !this.closed) { this.scheduleAgain = false; this.schedule(); }
            }
        })();
    }

    /** The tasks that run by themselves and can start now, in the board's order. */
    private ready(): ReturnType<TaskBoard['find']>[] {
        const running = new Set(this.agents.filter(isBusy).map(agent => agent.boardTask));
        return this.board.all.filter(task => task.status === 'todo' && task.role && !running.has(task.id)
            && task.after.every(id => this.board.find(id)?.status === 'done'));
    }

    /**
     * The tasks that run by themselves and will: to do or being done, and each task they wait for done, being done, or
     * one of these. A wait ends when there are none.
     */
    private pending(): string[] {
        const known = new Map<string, boolean>();
        const will = (id: string, seen = new Set<string>()): boolean => {
            if (known.has(id)) { return known.get(id)!; }
            const task = this.board.find(id);
            if (!task || seen.has(id)) { return false; }
            seen.add(id);
            const result = task.status === 'done' || task.status === 'doing' && this.agents.some(agent => agent.boardTask === id && isBusy(agent))
                || task.status === 'todo' && !!task.role && task.after.every(other => will(other, seen));
            known.set(id, result);
            return result;
        };
        return this.board.all.filter(task => task.role && (task.status === 'todo' || task.status === 'doing') && will(task.id)).map(task => task.id);
    }

    /** Until no agent works and no task that runs by itself is left to start (a pipeline's end), or the signal comes. */
    async idle(signal?: AbortSignal): Promise<void> {
        await this.until(() => !this.scheduling && !this.busy.some(agent => !agent.helper) && !this.pending().length, 7 * 24 * 3600, signal);
    }

    /** Tasks that run by themselves and cannot start, and why: what they wait for failed, is blocked, or waits for the lead. */
    private stuck(): string[] {
        const pending = new Set(this.pending());
        return this.board.all.filter(task => task.role && task.status === 'todo' && !pending.has(task.id)).map(task => {
            const cause = task.after.map(id => this.board.find(id)).find(other => other && other.status !== 'done' && !pending.has(other.id));
            return cause ? `${task.id} waits for ${cause.id}, which ${cause.status === 'failed' ? 'failed' : cause.status === 'blocked' ? 'is blocked' : 'nobody runs: start an agent on it, or give it a role'}` : `${task.id} cannot start`;
        });
    }

    private blockTask(id: string, note: string): void {
        try { this.board.update('lead', id, { status: 'blocked', note }); } catch { /* the board could not be written */ }
    }

    /**
     * An agent on a task that runs by itself: its role and name, the work it starts from, and what the tasks before it
     * found. A task that is to do again (it failed, was stopped, or the lead wants it again) goes back to the agent that
     * had it, which goes on with its copy and what it did.
     */
    private async startScheduled(task: NonNullable<ReturnType<TaskBoard['find']>>): Promise<void> {
        const had = [...this.agents].reverse().find(agent => agent.boardTask === task.id && !agent.helper);
        if (had && !isBusy(had)) {
            const why = had.state === 'failed' ? `failed${had.note ? `: ${had.note}` : ''}` : had.state === 'stopped' ? 'was stopped' : 'is to do again';
            this.message(had, `[From the lead]\nYour task ${task.id} ${why}. Do it again, from where you are.${task.notes.at(-1) && task.notes.at(-1)!.by !== had.name ? `\nThe last note on it: ${task.notes.at(-1)!.text}` : ''}`);
            this.host.scheduled?.(had, task);
            return;
        }
        const role = isAgentRole(task.role) ? task.role : 'developer';
        const from = task.from ? [...this.agents].reverse().find(agent => agent.boardTask === task.from && !agent.helper) : undefined;
        if (task.from && !from) { throw new Error(`no agent has worked on ${task.from}, the task its work starts from.`); }
        const repo = task.repo ? this.repository(task.repo) : from?.root ? { name: from.repo!, root: from.root } : undefined;
        const before = task.after.map(id => this.board.find(id)).filter((other): other is NonNullable<typeof other> => !!other)
            .map(other => `- ${other.id} ${other.title}: ${(other.notes.at(-1)?.text ?? 'done').replace(/\s+/g, ' ').trim().slice(0, 1500)}`);
        const text = [task.title, task.details ?? '',
            before.length ? `The tasks this one waited for are done. What they found:\n${before.join('\n')}` : '',
            from ? `You start from the work of ${from.name} (${task.from}): its changes are in your copy.` : ''].filter(Boolean).join('\n\n');
        const name = task.owner && task.owner !== 'lead' ? task.owner : cleanWorkerName(task.title.split(/\s+/).slice(0, 3).join('-')) ?? role;
        const agent = await this.start(role, name, text, from, repo, task.id);
        this.host.scheduled?.(agent, task);
    }

    /** What agents sent the lead since its last team call: it comes at the end of this one's answer. */
    private leadMail(): string {
        if (!this.forLead.length) { return ''; }
        const mail = this.forLead.splice(0).map(sent => `- ${sent.from} (${sent.role}): ${sent.text}`).join('\n');
        this.saveSoon();
        return `\n\nMessages from your agents (answer with message):\n${mail}`;
    }

    /** What the lead must know when it is about to finish while agents still work, or have written to it. */
    unfinished(): string | undefined {
        const busy = this.busy.filter(agent => !agent.helper);
        const mail = this.forLead.length ? ` ${this.forLead.length === 1 ? 'A message' : `${this.forLead.length} messages`} from your agents ${this.forLead.length === 1 ? 'waits' : 'wait'} for you: team (action agents) shows ${this.forLead.length === 1 ? 'it' : 'them'}.` : '';
        if (!busy.length) { return mail ? `[Team]${mail}` : undefined; }
        return `[Team] ${busy.map(agent => agent.name).join(', ')} ${busy.length === 1 ? 'is' : 'are'} still working. Wait for ${busy.length === 1 ? 'it' : 'them'} (team, action wait), read the reports and bring the work in, or say why it is not needed.${mail}`;
    }

    // ── What the agents of the team do ─────────────────────────────────────────────────────────────────

    /** An agent's call: the others of the team, or a message to one of them or to the lead. */
    async memberCall(from: Agent, tool: TeamTool): Promise<string> {
        const tag = `[team ${tool.action}]`;
        try {
            switch (tool.action) {
                case 'agents': return `${tag} ${this.roster(from)}`;
                case 'send': return `${tag} ${this.send(from, tool.worker ?? tool.name, tool.text)}`;
                case 'tasks': return `${tag} ${this.board.render()}`;
                case 'task': return `${tag} ${this.taskCall(from.name, tool, from)}`;
                default: return `${tag} ERROR: you can use "agents", "send", "tasks" and "task". The lead starts the agents, waits for them and brings their work in.`;
            }
        } catch (error) { return `${tag} ERROR: ${(error as Error).message}`; }
    }

    /** The agents of the team as one of them, or the lead, sees them. */
    private roster(from?: Agent): string {
        const others = this.agents.filter(agent => !agent.helper && agent !== from);
        const lead = from ? 'The lead is "lead".' : 'The agents:';
        if (!others.length) { return from ? `You are the only agent of the team. ${lead}` : 'No agent has been started.'; }
        return [lead, ...others.map(agent => {
            const state = isBusy(agent) ? 'working' : agent.state === 'done' ? 'finished' : agent.state;
            const report = agent.state === 'done' && agent.report ? `\n  Its report: ${agent.report.replace(/\s+/g, ' ').trim().slice(0, 800)}` : '';
            return `- ${agent.name} (${agent.role}${agent.repo ? `, in ${agent.repo}` : ''}): ${state}. Its task: ${agent.task.replace(/\s+/g, ' ').trim().slice(0, 200)}${report}`;
        })].join('\n');
    }

    /** A message from an agent: to another at work (it reads it at its next step), or to the lead (with its next team call). */
    private send(from: Agent, to: string | undefined, text: string | undefined): string {
        const said = text?.trim().slice(0, MAX_MESSAGE);
        if (!said) { throw new Error('give the message in "text".'); }
        const wanted = to?.trim().toLowerCase();
        if (!wanted) { throw new Error('say who it is for in "worker": an agent\'s name, or "lead".'); }
        if (this.mail >= MAX_MESSAGES) { throw new Error(`${MAX_MESSAGES} messages have been sent in this team, which is the most: go on with your task, and say in your report what is left to settle.`); }
        if (wanted === 'lead') {
            this.mail++;
            this.forLead.push({ from: from.name, role: from.role, text: said });
            this.host.told?.(from, 'lead', said);
            this.saveSoon();
            // A wait of the lead ends, so that it reads it
            this.wake();
            return 'Sent to the lead. Go on with your task: an answer comes to you as a message.';
        }
        const agent = this.find(wanted);
        if (!agent || agent.helper) { throw new Error(`no agent "${to}". ${this.roster(from)}`); }
        if (agent === from) { throw new Error('that is you.'); }
        if (!isBusy(agent)) {
            const state = agent.state === 'done' ? 'finished' : agent.state;
            return `${agent.name} has ${state}, and reads no more messages.${agent.report ? ` Its report: ${agent.report.replace(/\s+/g, ' ').trim().slice(0, 800)}` : ''} If you need more from it, tell the lead.`;
        }
        this.mail++;
        agent.talk.add({ kind: 'you', text: `[From ${from.name}] ${said}` });
        this.runners.get(agent)!.steer(`[From ${from.name} (${from.role})]\n${said}\n(If it asks something, answer with team send to "${from.name}".)`);
        this.host.told?.(from, agent.name, said);
        return `Sent to ${agent.name}: it reads it at its next step. Go on with your task: an answer comes to you as a message.`;
    }

    nudge(): void { this.nudged = true; this.wake(); }

    private named(tool: TeamTool): Agent {
        const agent = this.find(tool.worker ?? tool.name);
        if (agent) { return agent; }
        throw new Error(`no agent "${tool.worker ?? tool.name ?? ''}". ${this.agents.length ? `The agents: ${this.agents.map(a => a.name).join(', ')}.` : 'None has been started.'}`);
    }

    private async startCall(tool: TeamTool): Promise<string> {
        // A task of the board: the agent's task is its title and details, unless the text says more
        const onBoard = tool.id ? this.board.find(tool.id) : undefined;
        if (tool.id && !onBoard) { throw new Error(`no task "${tool.id}" on the board: team tasks shows them.`); }
        if (onBoard && this.agents.some(agent => agent.boardTask === onBoard.id && isBusy(agent))) { throw new Error(`an agent works on ${onBoard.id} already.`); }
        const task = tool.text?.trim() || (onBoard ? [onBoard.title, onBoard.details].filter(Boolean).join('\n\n') : '');
        if (!task) { throw new Error('give the agent its task in "text": complete, since it sees nothing of this conversation.'); }
        const role = tool.role ?? (isAgentRole(tool.roleName) ? tool.roleName : 'developer');
        const from = tool.worker ? this.named(tool) : undefined;
        if (from && isBusy(from)) { throw new Error(`${from.name} is still working: wait for it, then start an agent from its work.`); }
        // An agent that starts from another's work is in the same repository.
        const named = this.repository(tool.repo);
        if (from && tool.repo?.trim() && named?.root !== from.root) { throw new Error(`${from.name} works in ${from.repo ?? 'the project'}: an agent starts from the work of one in the same repository.`); }
        const repo = named ?? (from?.root ? { name: from.repo!, root: from.root } : undefined);
        const agent = await this.start(role, tool.name, task, from, repo, onBoard?.id);
        const waiting = onBoard?.after.filter(id => this.board.find(id)?.status !== 'done') ?? [];
        return `Started ${agent.name} (${role}${repo ? `, in ${repo.name}` : ''})${from ? ` from ${whose(from.name)} work` : ''}${onBoard ? ` on ${onBoard.id}` : ''}.`
            + `${waiting.length ? ` Note: ${onBoard!.id} waits for ${waiting.join(', ')}, not done yet.` : ''} Start the other independent parts now, if there are any, then wait.`;
    }

    /** The repository named, when it is another than the project's; undefined for the project's own, or none named. */
    private repository(name: string | undefined): Repository | undefined {
        if (!name?.trim()) { return undefined; }
        const repos = this.host.repositories?.() ?? [];
        const found = repos.find(repo => repo.name === name.trim().toLowerCase());
        if (!found) { throw new Error(`no repository "${name}". ${repos.length > 1 ? `The repositories: ${repos.map(repo => repo.name).join(', ')}.` : 'The project is a single repository: leave "repo" out.'}`); }
        return found === repos[0] ? undefined : found;
    }

    private async waitCall(tool: TeamTool, signal: AbortSignal): Promise<string> {
        const named = tool.workers?.length ? tool.workers.map(name => this.named({ ...tool, worker: name })) : tool.worker ? [this.named(tool)] : undefined;
        // All of them: the agents at work or whose work is not in, and the tasks that run by themselves, those still to start too
        const all = (): Agent[] => this.agents.filter(agent => !agent.helper && (isBusy(agent) || !agent.merged));
        const toStart = (): number => this.pending().filter(id => !this.agents.some(agent => agent.boardTask === id && isBusy(agent))).length;
        if (!named && !all().length && !toStart()) { throw new Error('there is no agent to wait for: start one first.'); }
        const seconds = Math.min(tool.timeoutSeconds ?? WAIT_SECONDS, MAX_WAIT_SECONDS);
        this.nudged = false;
        const finished = (): boolean => named ? !named.some(isBusy) : !this.busy.some(agent => !agent.helper) && !this.pending().length;
        await this.until(() => finished() || this.nudged || this.forLead.length > 0, seconds, signal);
        const targets = named ?? all();
        const working = targets.filter(isBusy).length;
        const queued = named ? 0 : toStart();
        const left = working + queued;
        const still = named ? `${working} of ${targets.length}` : `${working} at work${queued ? `, ${queued} task${queued === 1 ? '' : 's'} still to start` : ''}`;
        const head = this.nudged && left ? 'The user has sent a message, which follows. Read it, then wait again if the work goes on.'
            : this.forLead.length && left ? 'Your agents have written to you: their messages are at the end. Answer with message if they ask something, then wait again.'
            : left ? `Still working after ${seconds} s: ${still}. Wait again, or read what is there.` : 'They have finished.';
        this.nudged = false;
        // With tasks that run by themselves, the board says where the whole of it stands, and what cannot start, why
        const stuck = named ? [] : this.stuck();
        const board = !named && this.board.all.some(task => task.role) ? [this.board.render()] : [];
        const blocked = stuck.length ? [`Tasks that cannot start: ${stuck.join('; ')}. Set a task that failed to todo again to run it again, or change the plan.`] : [];
        return [head, ...await Promise.all(targets.map(agent => this.account(agent))), ...board, ...blocked].join('\n\n');
    }

    /** One agent as the lead reads it. */
    private async account(agent: Agent): Promise<string> {
        if (agent.copy) { await this.count(agent); }
        const state = isBusy(agent) ? 'still working' : agent.state === 'done' ? 'finished' : agent.state;
        return [`### ${agent.name} (${agent.role}${agent.repo ? `, in ${agent.repo}` : ''}): ${state}${agent.merged ? `, its work is in ${agent.repo ?? 'the project'}` : ''}${agent.note ? `: ${agent.note}` : ''}`,
            ...(agent.copy ? [agent.changes.length ? `Changed: ${agent.changes.map(file => `${file.path} +${file.added} -${file.removed}`).join(', ').slice(0, 1500)}` : 'Changed: nothing'] : []),
            ...(agent.report ? [`Report:\n${agent.report.length > MAX_REPORT ? '…' + agent.report.slice(-MAX_REPORT) : agent.report}`] : [])].join('\n');
    }

    private async changesCall(agent: Agent): Promise<string> {
        if (!agent.copy) { return `${agent.name} only reads: it has changed nothing.`; }
        const { patch, files } = await agent.copy.changes();
        if (!files.length) { return `${agent.name} has not changed any file${agent.merged ? ' since its work was brought in' : ''}.`; }
        const cut = patch.length - MAX_PATCH_CHARS;
        return `${agent.name}, ${plural(files.length, 'file')}:\n\`\`\`diff\n${patch.slice(0, MAX_PATCH_CHARS)}\n\`\`\`${cut > 0 ? `\n(cut: ${cut} more characters)` : ''}`;
    }

    private async reviewCall(agent: Agent, focus: string | undefined, signal: AbortSignal): Promise<string> {
        if (!agent.copy) { return `${agent.name} only reads: there is nothing to review.`; }
        const { patch, files } = await agent.copy.changes();
        if (!files.length) { return `${agent.name} has not changed any file: nothing to review.`; }
        const reviewer = await this.start('reviewer', `review-${agent.name}`, `Review the patch below. It was made for this task: "${agent.task.slice(0, 1500)}".\nThe files you can read are the project before this patch. Look for bugs, missed requirements, broken callers and missing tests; read the surrounding code where the patch depends on it.${focus ? `\nLook most at: ${focus}` : ''}\n\n\`\`\`diff\n${patch.slice(0, MAX_PATCH_CHARS)}\n\`\`\`${patch.length > MAX_PATCH_CHARS ? '\n(The patch was cut here.)' : ''}`);
        await this.until(() => !isBusy(reviewer), MAX_WAIT_SECONDS, signal);
        if (reviewer.state !== 'done') { throw new Error(`the review did not finish${reviewer.note ? `: ${reviewer.note}` : ''}. Look at the changes yourself.`); }
        return `Review of ${agent.name}:\n\n${reviewer.report ?? ''}`;
    }

    private messageCall(agent: Agent, text: string | undefined): string {
        if (!text?.trim()) { throw new Error('give the message in "text".'); }
        this.message(agent, `[From the lead]\n${text.trim()}`);
        return `Sent to ${agent.name}. Wait for it to see what it does with it.`;
    }

    private async mergeCall(agent: Agent): Promise<string> {
        if (isBusy(agent)) { throw new Error(`${agent.name} is still working: wait for it first.`); }
        if (!agent.copy) { return `${agent.name} only reads: there is nothing to bring in.`; }
        const { patch, files } = await agent.copy.changes();
        if (!files.length) { return `${agent.name} has not changed any file${agent.merged ? ' since its work was brought in' : ''}: nothing to bring in.`; }
        const answer = await this.host.approve(agent, patch);
        if (!answer.approved) { return `The user declined to bring in ${whose(agent.name)} work.${answer.reason ? ` The user said: ${answer.reason}` : ' Ask what to change, or go on without it.'}`; }
        const result = await this.bringIn(agent);
        if ('conflicts' in result) {
            return `Not brought in: it conflicts with what is in the project now, in ${result.conflicts.join(', ')}. Nothing was changed there. `
                + `${whose(agent.name)} copy now has the current state of the project, with conflict marks in these files: message it to resolve them and check its work again, wait, then merge.`;
        }
        return `Brought in ${whose(agent.name)} work${agent.repo ? ` (into ${agent.repo})` : ''}: ${result.files.join(', ') || 'nothing new'}${result.refused.length ? `\nLeft out, because these files are protected here: ${result.refused.join(', ')}` : ''}\nWhen the other parts are in too, run the project's build and tests before you report the task as done.`;
    }

    /** Where an agent's work goes in a checkout of its repository: the project's agents work in the chat's folder, which can be below the top. */
    private within(agent: Agent, checkout: string, repos: Repository[]): string {
        return agent.root ? checkout : path.join(checkout, withinRepository(repos[0].root, this.host.checkpoints.cwd));
    }

    /**
     * The integrated tests: a fresh copy of every repository as it is now, side by side in one folder (so that
     * "../sdk" between them resolves as it does on disk), each with its agents' work brought in; then the command,
     * asked like any command. The projects themselves stay as they are.
     */
    private async integrateCall(tool: TeamTool, signal: AbortSignal): Promise<string> {
        const repos = this.host.repositories?.() ?? [];
        if (!repos.length || !this.host.runCommand || !this.host.checkpointsFor) { throw new Error('integrate needs the project to be a git repository.'); }
        const command = (tool.command ?? tool.text)?.trim();
        if (!command) { throw new Error('give the test command in "command".'); }
        const runIn = tool.repo?.trim().toLowerCase() ?? dependencyOrder(describeRepositories(repos)).order.at(-1)!;
        if (!repos.some(repo => repo.name === runIn)) { throw new Error(`no repository "${runIn}". The repositories: ${repos.map(repo => repo.name).join(', ')}.`); }
        const working = this.agents.filter(agent => agent.copy && isBusy(agent));
        if (working.length) { throw new Error(`${working.map(agent => agent.name).join(', ')} ${working.length === 1 ? 'is' : 'are'} still working: wait first.`); }
        await this.dropIntegration();
        const folder = path.join(this.host.folder, `integration-${this.id}`);
        const lines: string[] = [];
        for (const repo of repos) {
            const scratch = await ProjectCopy.create(this.host.checkpointsFor(repo.root), path.join(folder, repo.name));
            if ('error' in scratch) { throw new Error(`${repo.name}: ${scratch.error}`); }
            this.integration.push(scratch);
            const brought: string[] = [];
            for (const agent of this.agents.filter(a => a.copy && !a.helper && (a.root ?? repos[0].root) === repo.root)) {
                const result = await agent.copy!.bringInto(this.within(agent, scratch.folder, repos), file => this.host.allowed(file, agent.root));
                if ('conflicts' in result) { lines.push(`✗ ${repo.name}: ${whose(agent.name)} work conflicts with ${brought.length ? `${brought.join(' and ')}'s` : 'what the repository has now'} in ${result.conflicts.join(', ')}; it is left out`); continue; }
                if (result.files.length) { brought.push(agent.name); }
            }
            lines.push(`${repo.name}: ${brought.length ? `with ${brought.map(whose).join(' and ')} work` : 'as it is'}`);
        }
        const result = await this.host.runCommand(command, path.join(folder, runIn), signal);
        if (result.declined) { return `The integration was made (${folder}), but the user declined the command.\n${lines.join('\n')}`; }
        const verdict = result.exitCode === 0 ? 'PASSED' : `FAILED (exit ${result.exitCode ?? 'none: it did not finish'})`;
        const output = result.output.length > 6000 ? `…${result.output.slice(-6000)}` : result.output;
        return `Integrated test ${verdict}: \`${command}\` in ${runIn}, with every repository side by side in ${folder}:\n${lines.join('\n')}\n\nOutput:\n${output}`;
    }

    private async dropIntegration(): Promise<void> {
        for (const copy of this.integration.splice(0)) { await copy.remove().catch(() => undefined); }
    }

    /**
     * Each chosen agent's work as a branch of its repository (from its last commit), pushed, and opened as a draft
     * pull request, a dependency first; then every pull request is told of the others and of the order to merge them
     * in. Asked first, with the plan. The projects' own checkouts stay as they are.
     */
    private async publishCall(tool: TeamTool): Promise<string> {
        const repos = this.host.repositories?.() ?? [];
        if (!repos.length || !this.host.github || !this.host.approvePublish) { throw new Error('publishing needs the project to be a git repository on GitHub.'); }
        const chosen = tool.workers?.length ? tool.workers.map(name => this.named({ ...tool, worker: name })) : this.agents.filter(agent => agent.copy && !agent.helper);
        const byRepo = new Map<string, { agent: Agent; files: FileStat[] }>();
        for (const agent of chosen) {
            if (!agent.copy) { throw new Error(`${agent.name} only reads: it has no work to publish.`); }
            if (isBusy(agent)) { throw new Error(`${agent.name} is still working: wait for it first.`); }
            const { files } = await agent.copy.changes();
            if (!files.length) { if (tool.workers?.length) { throw new Error(`${agent.name} has changed nothing to publish.`); } continue; }
            const root = agent.root ?? repos[0].root;
            const other = byRepo.get(root);
            if (other) { throw new Error(`one agent per repository can be published, and ${other.agent.name} and ${agent.name} both worked in ${agent.repo ?? repos[0].name}: name the ones to publish (workers), or bring one's work into the other's first.`); }
            byRepo.set(root, { agent, files });
        }
        if (!byRepo.size) { throw new Error('no agent has work to publish.'); }
        const order = dependencyOrder(describeRepositories(repos.filter(repo => byRepo.has(repo.root)))).order;
        const steps: Array<{ repo: Repository; agent: Agent; github: RepositoryGitHub; base: string; branch: string; stat: string }> = [];
        for (const name of order) {
            const repo = repos.find(r => r.name === name)!;
            const { agent, files } = byRepo.get(repo.root)!;
            const github = await this.host.github(repo.root);
            if ('error' in github) { throw new Error(`${repo.name}: ${github.error}`); }
            const base = await github.defaultBranch();
            if (!base) { throw new Error(`${repo.name}: GitHub did not say which branch pull requests go into.`); }
            steps.push({ repo, agent, github, base, branch: `codico/${agent.name}-${agent.id}`, stat: files.map(f => `${f.path} +${f.added} -${f.removed}`).join('\n') });
        }
        const plan = `Push ${steps.length === 1 ? 'a branch' : `${steps.length} branches`} and open ${steps.length === 1 ? 'a draft pull request' : `${steps.length} linked draft pull requests`}, in this order:\n`
            + steps.map((step, i) => `${i + 1}. ${step.github.slug}: ${whose(step.agent.name)} work as ${step.branch}, into ${step.base}\n${step.stat.split('\n').map(line => `     ${line}`).join('\n')}`).join('\n');
        if (!await this.host.approvePublish(plan)) { return 'The user declined publishing. Nothing was pushed.'; }
        const opened: Array<{ repo: string; number: number; url: string; name: string; github: RepositoryGitHub; agent: Agent }> = [];
        const sofar = (): string => `Published before it: ${opened.map(pr => pr.url).join(', ') || 'none'}.`;
        for (const step of steps) {
            const worktree = path.join(this.host.folder, `publish-${step.agent.id}`);
            await git(step.repo.root, ['worktree', 'remove', '--force', worktree]);
            fs.rmSync(worktree, { recursive: true, force: true });
            const added = await git(step.repo.root, ['worktree', 'add', '-B', step.branch, worktree, 'HEAD'], 120_000);
            if (!added.ok) { throw new Error(`${step.repo.name}: no branch could be made for the work: ${added.stderr.trim().split('\n').pop()}. ${sofar()}`); }
            try {
                const brought = await step.agent.copy!.bringInto(this.within(step.agent, worktree, repos), file => this.host.allowed(file, step.agent.root));
                if ('conflicts' in brought) { throw new Error(`${step.repo.name}: ${whose(step.agent.name)} work conflicts with what the repository has committed, in ${brought.conflicts.join(', ')}. ${sofar()}`); }
                const committed = await commitTaskWork(worktree, `Codico: ${firstLine(step.agent.task)}`);
                if ('error' in committed) { throw new Error(`${step.repo.name}: ${committed.error}. ${sofar()}`); }
                const pushed = await git(worktree, ['-c', 'credential.interactive=false', 'push', '--force-with-lease', '--set-upstream', 'origin', step.branch], 120_000);
                if (!pushed.ok) { throw new Error(`${step.repo.name}: the branch could not be pushed: ${pushed.stderr.trim().split('\n').pop()}. ${sofar()}`); }
            } finally {
                await git(step.repo.root, ['worktree', 'remove', '--force', worktree]);
            }
            const body = steps.length > 1 ? 'Linking the other pull requests…' : `## What changed\n\n${(step.agent.report ?? step.agent.task).trim().slice(0, 5000)}\n\n---\nOpened by Codico's agent team.`;
            const pull = await step.github.openPull(step.branch) ?? await step.github.createPull({ title: firstLine(step.agent.task), body, head: step.branch, base: step.base, draft: true });
            if ('error' in pull) { throw new Error(`${step.repo.name}: the pull request was not opened: ${pull.error}. ${sofar()}`); }
            opened.push({ repo: step.github.slug, number: pull.number, url: pull.url, name: step.repo.name, github: step.github, agent: step.agent });
        }
        // Now that every pull request has its number, each says where it stands.
        const unlinked: string[] = [];
        for (const pr of opened) {
            if (opened.length > 1 && !await pr.github.updatePull(pr.number, linkedBody(pr, opened, pr.agent.report ?? pr.agent.task))) { unlinked.push(`${pr.repo}#${pr.number}`); }
        }
        return `Opened ${opened.length === 1 ? 'a draft pull request' : `${opened.length} linked draft pull requests, to be merged in this order`}:\n${opened.map((pr, i) => `${i + 1}. ${pr.url} (${pr.name})`).join('\n')}`
            + (unlinked.length ? `\nThe links could not be written into ${unlinked.join(', ')}.` : '');
    }

    // ── What the person can do too ─────────────────────────────────────────────────────────────────────

    /** Bring an agent's work into the project. On a conflict nothing is written, and its copy catches up. */
    bringIn(agent: Agent): Promise<{ files: string[]; refused: string[] } | { conflicts: string[] }> {
        const work = this.bringing.then(async () => {
            const result = await agent.copy!.bringIn(file => this.host.allowed(file, agent.root));
            if ('conflicts' in result) {
                const marked = await agent.copy!.catchUp();
                return { conflicts: [...new Set([...result.conflicts, ...marked])] };
            }
            agent.merged = true;
            agent.changes = [];
            this.host.brought(result.files, agent.root);
            this.host.changed();
            this.saveNow();
            return result;
        });
        this.bringing = work.catch(() => undefined);
        return work;
    }

    /** Tell an agent something: it reads it at its next step, or starts to work again. */
    message(agent: Agent, text: string): void {
        agent.talk.add({ kind: 'you', text: text.replace(/^\[From the lead\]\n/, '') });
        if (isBusy(agent)) { this.runners.get(agent)!.steer(text); return; }
        void this.work(agent, text);
    }

    signalFor(agent: Agent): AbortSignal | undefined { return this.stops.get(agent)?.signal; }
    stop(agent: Agent): void { this.stops.get(agent)?.abort(); }
    stopAll(): void { for (const agent of this.busy) { this.stop(agent); } }

    /**
     * End the team: what was not brought in is kept as a patch file, and the team is no longer kept with its
     * conversation. Gives what there is to say about it. The program's next team starts afresh.
     */
    async close(): Promise<{ agent: Agent; patch: string }[]> {
        // No task starts by itself any more, and what was under way is not part of what comes after
        this.closed = true;
        this.era++;
        this.resting.clear();
        this.stopAll();
        await this.until(() => !this.busy.length, 10);
        await this.dropIntegration();
        const kept: { agent: Agent; patch: string }[] = [];
        await Promise.all(this.agents.map(async agent => {
            clearTimeout(this.counted.get(agent)?.timer);
            if (!agent.copy) { return; }
            const patch = await this.keepPatch(agent.copy, agent.name).catch(() => undefined);
            if (patch) { kept.push({ agent, patch }); }
            await agent.copy.remove().catch(() => undefined);
            fs.rmSync(agent.copy.folder + '.json', { force: true });
        }));
        const store = this.claimed;
        this.release();
        try { store?.remove(); } catch { /* in use: it is let go in two weeks */ }
        return kept;
    }

    private async keepPatch(copy: ProjectCopy, name: string): Promise<string | undefined> {
        const { patch, files } = await copy.changes();
        if (!files.length) { return undefined; }
        const file = path.join(this.host.folder, `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${name}.patch`);
        fs.writeFileSync(file, patch, { mode: 0o600 });
        return file;
    }

    // ── One agent ──────────────────────────────────────────────────────────────────────────────────────

    async start(role: AgentRole, wanted: string | undefined, task: string, from?: Agent, repo?: Repository, boardTask?: string): Promise<Agent> {
        const most = this.host.most();
        const working = this.busy.filter(agent => !agent.helper).length;
        if (working >= most) { throw new Error(`${working} agents are working, the most allowed at once. Wait for one to finish first.`); }
        if (this.agents.filter(agent => !agent.helper).length >= MAX_AGENTS) { throw new Error(`${MAX_AGENTS} agents have been started in this conversation, which is the most.`); }
        if (repo && !this.host.checkpointsFor) { throw new Error('this team works in the project\'s repository only.'); }
        // Another repository: its copies come from its own checkpoint store, and its work goes back there.
        const checkpoints = repo ? this.host.checkpointsFor!(repo.root) : this.host.checkpoints;
        const era = this.era;
        const agent = this.add(role, wanted, task);
        if (repo) { agent.repo = repo.name; agent.root = repo.root; }
        if (boardTask) { agent.boardTask = boardTask; }
        const { name } = agent;
        let folder = checkpoints.cwd;
        if (AGENT_ROLES[role].writes) {
            await this.tidy();
            const copy = await ProjectCopy.create(checkpoints, path.join(this.host.folder, `${name}-${agent.id}`), from?.copy);
            if ('error' in copy) { this.drop(agent); throw new Error(copy.error); }
            // The team ended or was kept while the copy was made: this agent is not part of what comes after
            if (this.era !== era) { await copy.remove().catch(() => undefined); this.drop(agent); throw new Error('the team has ended'); }
            agent.copy = copy;
            folder = copy.folder;
            this.mark(copy, name);
        }
        this.runners.set(agent, this.host.runner(agent, folder, event => this.event(agent, event)));
        this.host.say(agent, 'started');
        agent.talk.add({ kind: 'you', text: task });
        void this.work(agent, this.brief(agent));
        // At work: written now, should the program stop
        this.saveNow();
        return agent;
    }

    /** What an agent is told when it starts: its role, where it works, its task. */
    private brief(agent: Agent): string {
        const place = agent.copy ? `You work in a copy of ${agent.repo ? `the ${agent.repo} repository` : 'the project'} of your own, as it was when you started: change files freely, they are checked before they go into it. Installed packages are linked from it, so do not install, update or remove any; if one is missing, say so in your report. `
            + 'Files that hold secrets, such as .env, are not in the copy. git shows your own changes; there is no history and nowhere to push. ' : '';
        const onBoard = agent.boardTask ? `Your task is ${agent.boardTask} on the team's task board: write on it what the others need to know (team task, id ${agent.boardTask}, note). ` : '';
        return `[Agent: ${agent.role}] ${AGENT_ROLES[agent.role].brief}\nYou are "${agent.name}", one of several agents that work for a lead at the same time, on other parts. ${place}${onBoard}Use no fixed ports. Keep to the task.\n\n${agent.task}`;
    }

    private add(role: AgentRole, wanted: string | undefined, task: string): Agent {
        const base = cleanWorkerName(wanted) ?? role;
        let name = base;
        for (let n = 2; this.agents.some(agent => agent.name === name); n++) { name = `${base}-${n}`; }
        const agent: Agent = { id: randomBytes(4).toString('hex'), name, role, task, model: this.host.model(role), state: 'starting', activity: 'getting ready', seconds: 0, since: Date.now(),
            steps: 0, failed: 0, tokens: { in: 0, out: 0 }, costUsd: 0, talk: new Conversation(), changes: [], merged: false };
        this.agents.push(agent);
        this.recorders.set(agent, new Recorder(agent.talk));
        this.host.changed();
        return agent;
    }

    /** An agent that could not start, taken out again. */
    private drop(agent: Agent): void {
        const at = this.agents.indexOf(agent);
        if (at >= 0) { this.agents.splice(at, 1); }
        this.recorders.delete(agent);
        this.host.changed();
    }

    /** A read-only helper of the delegate tool, shown like the others while the lead waits for it. */
    helper(task: string): { model: string; event(event: StandaloneEvent): void; end(report: string | undefined, error?: string): void } {
        const old = this.agents.filter(agent => agent.helper && !isBusy(agent));
        if (old.length > 7) { this.agents.splice(this.agents.indexOf(old[0]), 1); }
        const agent = Object.assign(this.add('explorer', 'helper', task), { helper: true, state: 'working' as const, activity: 'thinking' });
        agent.talk.add({ kind: 'you', text: task });
        return {
            model: agent.model,
            event: event => this.event(agent, event),
            end: (report, error) => {
                this.recorders.get(agent)?.close();
                Object.assign(agent, { state: error === undefined ? 'done' : 'failed', report, note: error, seconds: agentSeconds(agent), since: undefined, activity: '' });
                this.host.changed();
            },
        };
    }

    private async work(agent: Agent, text: string): Promise<void> {
        const era = this.era;
        const stop = new AbortController();
        this.stops.set(agent, stop);
        Object.assign(agent, { state: 'working', activity: 'thinking', since: Date.now(), note: undefined });
        this.followBoard(agent);
        this.changed();
        const runner = this.runners.get(agent)!;
        const child = { subject: agent.role, name: agent.name, model: agent.model, callId: agent.id };
        try {
            await this.host.lifecycle?.fire({ event: 'subagentStart', ...child }, stop.signal);
            let next: string | undefined = text;
            // Messages that came too late for one turn are the next one.
            while (next !== undefined) {
                agent.report = await runner.run(next, stop.signal);
                next = runner.takePendingSteers().join('\n\n') || undefined;
            }
            agent.state = 'done';
        } catch (error) {
            const message = (error as Error).message.replace(/\s+/g, ' ');
            // Its budget used up: stopped, not failed; a message from the lead gives it another.
            const budget = /^Stopped: this request has (used \S+ tokens|cost \S+), its budget is (\S+)\./.exec(message);
            agent.state = stop.signal.aborted || budget ? 'stopped' : 'failed';
            agent.note = budget ? `it has ${budget[1]}, its budget is ${budget[2]} (a message gives it another)` : stop.signal.aborted ? undefined : message.slice(0, 300);
        }
        await this.host.lifecycle?.fire({ event: 'subagentStop', ...child,
            status: agent.state === 'done' ? 'success' : agent.state === 'stopped' ? 'cancelled' : 'error' }, AbortSignal.timeout(5000));
        this.recorders.get(agent)?.close();
        if (agent.copy) { await this.count(agent); }
        if (agent.changes.length) { agent.merged = false; }
        agent.seconds = agentSeconds(agent);
        agent.since = undefined;
        agent.activity = '';
        // Stopped because the team is kept for later (its task stays as it is), or of a team that has ended since
        if (this.resting.has(agent) || this.era !== era) { this.host.changed(); this.wake(); return; }
        this.followBoard(agent);
        this.host.say(agent, 'ended');
        this.host.changed();
        // Its end written now, should the program stop
        this.saveNow();
        this.wake();
        // Its task done, failed or stopped: the tasks that waited for it start, or are blocked
        this.schedule();
    }

    /**
     * The task of the board an agent works on follows it: doing while it works; then done with its report as a note,
     * failed with why, or blocked when it was stopped. A board that cannot be written does not stop the agent.
     */
    private followBoard(agent: Agent): void {
        if (!agent.boardTask) { return; }
        try {
            if (isBusy(agent)) { this.board.update(agent.name, agent.boardTask, { status: 'doing', owner: agent.name }); return; }
            const outcome: Record<string, { status: TaskStatus; note?: string }> = {
                done: { status: 'done', note: agent.report?.trim().slice(0, 1500) },
                failed: { status: 'failed', note: agent.note ? `It failed: ${agent.note}` : 'It failed.' },
                stopped: { status: 'blocked', note: agent.note ? `It was stopped: ${agent.note}` : 'It was stopped.' },
            };
            const { status, note } = outcome[agent.state] ?? { status: 'blocked' as TaskStatus };
            this.board.update(agent.name, agent.boardTask, { status, note });
        } catch { /* the task left the board, or the board could not be written */ }
    }

    private event(agent: Agent, e: StandaloneEvent): void {
        this.recorders.get(agent)?.take(e);
        if (e.type === 'toolStart') { agent.steps++; agent.activity = `${toolLabel(e.tool ?? 'tool')} ${(e.text ?? '').replace(/\s+/g, ' ').trim()}`.trim(); }
        else if (e.type === 'toolResult') {
            agent.activity = 'thinking';
            if (e.ok === false) { agent.failed++; }
            if (agent.copy && ['write_file', 'edit_file', 'run_terminal'].includes(e.tool ?? '')) { this.countSoon(agent); }
        } else if (e.type === 'delta') { agent.activity = 'writing'; }
        else if (e.type === 'usage') {
            agent.tokens.in += e.promptTokens ?? 0;
            agent.tokens.out += e.completionTokens ?? 0;
            agent.costUsd += e.costUsd ?? 0;
        }
        this.changed();
    }

    /** The agent waits for the person's answer while `ask` runs. */
    async asking<T>(agent: Agent, ask: () => Promise<T>): Promise<T> {
        const { activity } = agent;
        Object.assign(agent, { state: 'waiting', activity: 'needs your approval' });
        this.changed();
        try { return await ask(); }
        finally { if (agent.state === 'waiting') { Object.assign(agent, { state: 'working', activity }); } this.changed(); }
    }

    private countSoon(agent: Agent): void {
        const counted = this.counted.get(agent) ?? { at: 0 };
        this.counted.set(agent, counted);
        if (counted.timer) { return; }
        counted.timer = setTimeout(() => { counted.timer = undefined; counted.at = Date.now(); void this.count(agent); }, Math.max(0, counted.at + COUNT_EVERY_MS - Date.now()));
        counted.timer.unref?.();
    }
    private async count(agent: Agent): Promise<void> {
        const changes = await agent.copy?.changes().catch(() => undefined);
        if (changes) { agent.changes = changes.files; this.changed(); }
    }

    private wake(): void { for (const look of [...this.waiting]) { look(); } }
    /** Until something is so, the time is up or the signal comes. */
    private until(so: () => boolean, seconds: number, signal?: AbortSignal): Promise<void> {
        return new Promise(resolve => {
            const look = (): void => { if (so() || signal?.aborted) { done(); } };
            const done = (): void => { clearTimeout(timer); this.waiting.delete(look); signal?.removeEventListener('abort', look); resolve(); };
            const timer = setTimeout(done, seconds * 1000);
            this.waiting.add(look);
            signal?.addEventListener('abort', look);
            look();
        });
    }

    /**
     * Copies left by a Codico that ended without tidying up: their work is kept as a patch, the copies go. Those of a team
     * kept with its conversation stay, for it to come back to, unless nobody went on with it for two weeks; then the files
     * of such teams go too.
     */
    private async tidy(): Promise<void> {
        if (this.tidied) { return; }
        this.tidied = true;
        let names: string[] = [];
        try { names = fs.readdirSync(this.host.folder).filter(name => name.endsWith('.json')); } catch { /* none yet */ }
        for (const name of names) {
            const file = path.join(this.host.folder, name);
            try {
                const left = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid: number; cwd: string; store: string; name: string; team?: unknown };
                if (alive(left.pid)) { continue; }
                if (typeof left.team === 'string' && teamKept(left.team)) { continue; }
                const copy = await ProjectCopy.reopen(file.slice(0, -5), { cwd: left.cwd, store: left.store });
                if (copy) { await this.keepPatch(copy, left.name).catch(() => undefined); await copy.remove(); }
                fs.rmSync(file, { force: true });
            } catch { /* not one of ours, or in use: the next time */ }
        }
        const home = this.host.store?.()?.home;
        if (home) { try { sweepTeams(home); } catch { /* the next time */ } }
    }
}

function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
