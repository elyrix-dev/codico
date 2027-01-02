/** Agent Client Protocol v1. The SDK owns framing, validation and the initialization gate. */
import type * as ACP from '@agentclientprotocol/sdk' with { 'resolution-mode': 'import' };
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { Readable, Writable } from 'node:stream';
import type { CliOptions } from './cli';
import { type UserConfig, workspaceSettings } from './config';
import { isSystemFolder, sameFolder } from './folders';
import { takesImages } from './models';
import { Lifecycle } from './lifecycle';
import { announceAgents } from './daemonPresence';
import { loadPolicy } from './risk';
import { PluginHost } from './plugins/host';
import { StandaloneAgent } from './agent';
import { SessionStore, type SavedSession } from './sessions';
import { readableTurns } from './commands/history';
import { ProjectContext } from './projectContext';
import { StdioMcp, type StdioServerConfig, loadMcpConfig } from './mcp';
import { AcpTurn, promptParts } from './acpTurn';
import { BackgroundCommands } from './backgroundCommands';
import { Recall } from './recall';
import { assistantFolder } from './assistant';
import { accoOptimizer } from './acco';
import { PLAN_PROMPT } from '../agentPrompts';

interface Session {
    lifecycle: Lifecycle;
    opened: Promise<void>;
    store: SessionStore;
    saved: SavedSession;
    mode: string;
    servers: StdioServerConfig[];
    mcp?: StdioMcp;
    agent?: StandaloneAgent;
    /** Commands that run on from one prompt to the next. */
    background: BackgroundCommands;
    /** What was said in earlier conversations; none when they are not kept. */
    recall?: Recall;
    turn?: AcpTurn;
    running?: { controller: AbortController; done: Promise<ACP.PromptResponse> };
    cost: number;
    closing?: boolean;
}

const modes = [
    { id: 'ask', name: 'Ask', description: 'Read and search only' },
    { id: 'plan', name: 'Plan', description: 'Prepare a plan without changing files or running commands' },
    { id: 'agent', name: 'Agent', description: 'Request approval for each change and command' },
];

export async function runAcp(opts: CliOptions, config: UserConfig, version: string): Promise<number> {
    // Lazy loading keeps ordinary chat and one-shot startup independent of the protocol schemas.
    const { AgentApp, RequestError, PROTOCOL_VERSION, ndJsonStream } = await import('@agentclientprotocol/sdk');
    const app = new AgentApp();
    const sessions = new Map<string, Session>();
    const allowed = opts.permissionsExplicit && opts.permissions === 'read' ? modes.slice(0, 2) : modes;
    const initial = opts.plan ? 'plan' : allowed.length === 2 ? 'ask' : 'agent';
    const vision = takesImages;
    const invalid = (message: string): never => { throw RequestError.invalidParams(undefined, message); };
    const modeState = (mode: string) => ({
        modes: { currentModeId: mode, availableModes: allowed },
        configOptions: [{ id: 'mode', name: 'Mode', type: 'select' as const, category: 'mode', currentValue: mode,
            options: allowed.map(({ id, name, description }) => ({ value: id, name, description })) }],
    });

    function workspace(cwd: string): SessionStore {
        if (!path.isAbsolute(cwd)) { return invalid('Expected an absolute workspace directory'); }
        let root: string;
        try {
            root = fs.realpathSync(cwd);
            if (!fs.statSync(root).isDirectory()) { throw new Error(); }
        } catch { return invalid('Workspace directory does not exist'); }
        if (opts.cwdExplicit ? !sameFolder(root, opts.cwd) : isSystemFolder(root)) {
            return invalid('Workspace is outside the configured --cwd or is a system folder');
        }
        return new SessionStore(root);
    }

    function get(id: string): Session {
        const session = sessions.get(id);
        if (!session || session.closing) { throw RequestError.resourceNotFound(id); }
        if (session.running) { throw RequestError.invalidRequest(undefined, 'Session is busy'); }
        return session;
    }

    function setMode(session: Session, value: unknown): void {
        const mode = allowed.find(item => item.id === value);
        if (!mode) { return invalid('Unknown or disallowed mode'); }
        session.mode = mode.id;
    }

    async function open(params: ACP.NewSessionRequest | ACP.LoadSessionRequest | ACP.ResumeSessionRequest): Promise<Session> {
        const store = workspace(params.cwd);
        let saved: SavedSession;
        if ('sessionId' in params) {
            if (sessions.has(params.sessionId)) { throw RequestError.invalidRequest(undefined, 'Session already open'); }
            try { saved = store.load(params.sessionId); } catch { throw RequestError.resourceNotFound(params.sessionId); }
        } else { saved = store.create(opts.model); }

        const servers: StdioServerConfig[] = (params.mcpServers ?? []).map(server => {
            if (!/^[\w.-]{1,64}$/.test(server.name)) { return invalid('Invalid MCP server name'); }
            if ('command' in server) {
                return { name: server.name, command: server.command, args: server.args,
                    env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])) };
            }
            if (server.type !== 'http' || !/^https?:\/\//i.test(server.url)) { return invalid('Unsupported MCP transport'); }
            return { name: server.name, command: '', args: [], env: {}, url: server.url,
                headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) };
        });
        if (opts.allowMcp && (!opts.permissionsExplicit || opts.permissions === 'all')) { servers.push(...loadMcpConfig(store.workspace)); }
        if (servers.length > 20 || new Set(servers.map(s => s.name)).size !== servers.length) {
            return invalid('Use up to 20 MCP servers with unique names');
        }
        // ACP never starts project shell hooks. Only installed and explicitly granted plugins participate.
        const plugins = new PluginHost(store.workspace);
        const lifecycle = new Lifecycle(() => [plugins], text => process.stderr.write(text + '\n'));
        const session: Session = { store, saved, lifecycle, opened: Promise.resolve(), mode: initial, servers, cost: 0, background: new BackgroundCommands(true) };
        if (!opts.noSession) { session.recall = new Recall({ cwd: saved.workspace, current: () => saved.id, ask: async text => session.turn?.approve('command', text) ?? false, personal: assistantFolder() }); }
        const seen = new Set<string>();
        for (const option of params.configOptions ?? []) {
            if (seen.has(option.configId)) { return invalid('Duplicate config option'); }
            seen.add(option.configId);
            if (option.configId === 'mode' && allowed.some(m => m.id === option.value)) {
                setMode(session, option.value);
            }
        }
        sessions.set(saved.id, session);
        session.opened = lifecycle.start(saved.id, opts.model, 'sessionId' in params ? 'resume' : 'new');
        await session.opened;
        return session;
    }

    async function close(id: string): Promise<void> {
        const session = sessions.get(id);
        if (!session) { return; }
        session.closing = true;
        session.running?.controller.abort();
        await session.opened;
        await session.running?.done.catch(() => undefined);
        session.agent?.workspace.apps.stop();
        await session.background.stop();
        await session.agent?.workspace.debugging?.stop();
        await session.mcp?.close();
        await session.lifecycle.end();
        sessions.delete(id);
    }

    async function run(session: Session, ctx: ACP.AgentRequestContext<ACP.PromptRequest>, controller: AbortController): Promise<ACP.PromptResponse> {
        const { saved, mode } = session;
        const cwd = saved.workspace;
        const model = mode === 'plan' && opts.planModel ? opts.planModel : opts.model;
        let input;
        try { input = promptParts(ctx.params.prompt, vision(model)); }
        catch (error) { return invalid((error as Error).message); }
        const turn = session.turn = new AcpTurn(ctx.client, saved.id, cwd, controller);
        const cancel = () => controller.abort();
        ctx.signal.addEventListener('abort', cancel, { once: true });
        if (ctx.signal.aborted) { cancel(); }
        const timer = opts.timeoutSeconds ? setTimeout(cancel, opts.timeoutSeconds * 1000) : undefined;
        try {
            await session.opened;
            const policy = loadPolicy(cwd);
            const writable = mode === 'agent';
            const permissions = !writable ? 'read' : opts.permissionsExplicit ? opts.permissions : 'all';
            if (permissions === 'all' && session.servers.length && !session.mcp) {
                session.mcp = new StdioMcp(cwd, async (kind, text) => session.turn?.approve(kind, text) ?? false,
                    new Set(workspaceSettings(cwd).disabledMcp));
                const issues = await session.mcp.connect(session.servers, false, controller.signal);
                for (const issue of issues) { process.stderr.write('codico: ' + issue + '\n'); }
                if (controller.signal.aborted) {
                    await session.mcp.close();
                    session.mcp = undefined;
                }
            }
            controller.signal.throwIfAborted();
            const previous = session.agent;
            if (config.costBudget !== undefined && session.cost >= config.costBudget) {
                throw new Error('Session cost budget reached');
            }
            const agent = new StandaloneAgent({
                cwd, model, lifecycle: session.lifecycle, plugins: new PluginHost(cwd), project: new ProjectContext(cwd), commandFiles: true, mcp: writable ? session.mcp : undefined,
                permissions,
                approve: (kind, text) => turn.approve(kind, text),
                review: async (kind, text, request) => {
                    const result = policy.review(request);
                    if (result.decision === 'deny') { return { approved: false, reason: result.reason }; }
                    return { approved: await turn.approve(kind, text, request), asked: true };
                },
                onEvent: event => turn.event(event), apps: previous?.workspace.apps, debugging: previous?.workspace.debugging, background: session.background, recall: session.recall,
                maxSteps: opts.maxSteps, effort: opts.effort, ollamaUrl: opts.ollamaUrl, commandTimeoutSeconds: opts.commandTimeoutSeconds,
                extraInstructions: [opts.system, mode === 'plan' ? PLAN_PROMPT : ''].filter(Boolean).join('\n'),
                compaction: opts.compaction, summaryModel: config.summaryModel,
                autoReview: config.autoReview === 'off' ? undefined : { model: config.reviewerModel },
                sandbox: { setting: config.sandbox ?? 'unattended', network: config.sandboxNetwork !== false,
                    writable: config.sandboxWritable?.map(folder => folder.replace(/^~(?=$|[\\/])/, os.homedir())) },
                budget: { tokens: config.tokenBudget, costUsd: config.costBudget === undefined ? undefined : config.costBudget - session.cost },
                requestOptimizer: accoOptimizer(config, cwd, message => process.stderr.write(message + '\n')),
            });
            if (previous) { agent.carryOver(previous); }
            session.agent = agent;
            agent.history.push(...saved.history);
            try {
                await agent.run(input.text, controller.signal, input.images);
            } finally {
                session.cost += agent.spent.costUsd;
                saved.history = agent.history;
                saved.model = opts.model;
                if (!opts.noSession) { session.store.save(saved); }
            }
            return { stopReason: 'end_turn' };
        } catch (error) {
            if (controller.signal.aborted) { return { stopReason: 'cancelled' }; }
            const message = (error as Error).message;
            if (/^Stopped after \d+ model requests/.test(message)) { return { stopReason: 'max_turn_requests' }; }
            throw RequestError.internalError(undefined, message);
        } finally {
            clearTimeout(timer);
            ctx.signal.removeEventListener('abort', cancel);
            await turn.flush();
            session.turn = undefined;
        }
    }

    app.onRequest('initialize', () => ({
        protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'codico', title: 'Codico', version }, authMethods: [],
        agentCapabilities: { loadSession: !opts.noSession, promptCapabilities: { embeddedContext: true, image: vision(opts.model) && vision(opts.planModel ?? opts.model) },
            mcpCapabilities: { http: true }, sessionCapabilities: { options: {}, close: {}, ...(!opts.noSession && { list: {}, resume: {} }) } },
    }));
    app.onRequest('session/options', ({ params }) => {
        const store = workspace(params.cwd);
        if (params.sessionId != null) {
            if (opts.noSession) { throw RequestError.resourceNotFound(params.sessionId); }
            try { store.load(params.sessionId); } catch { throw RequestError.resourceNotFound(params.sessionId); }
        }
        return modeState(initial);
    });
    app.onRequest('session/new', async ({ params }) => {
        const session = await open(params);
        return { sessionId: session.saved.id, ...modeState(session.mode) };
    });
    if (!opts.noSession) {
        app.onRequest('session/list', ({ params }) => {
            const store = workspace(params.cwd ?? opts.cwd);
            return { sessions: store.list().map(({ id, title, updatedAt }) => ({ sessionId: id, cwd: store.workspace, title, updatedAt })) };
        });
        app.onRequest('session/resume', async ({ params }) => modeState((await open(params)).mode));
        app.onRequest('session/load', async ({ params, client }) => {
            const session = await open(params);
            for (const { role, text } of readableTurns(session.saved.history)) {
                // History retains tool names without reliable outcomes. Never report a replayed denial as success.
                const update: ACP.SessionUpdate = {
                    sessionUpdate: role === 'you' ? 'user_message_chunk' : 'agent_message_chunk',
                    content: { type: 'text', text: role === 'tools' ? `\nTool requests: ${text}\n` : text },
                };
                await client.notify('session/update', { sessionId: params.sessionId, update });
            }
            return modeState(session.mode);
        });
    }
    app.onRequest('session/set_mode', ({ params }) => { setMode(get(params.sessionId), params.modeId); });
    app.onRequest('session/set_config_option', ({ params }) => {
        if (params.configId !== 'mode') { return invalid('Unknown config option'); }
        const session = get(params.sessionId);
        setMode(session, params.value);
        return { configOptions: modeState(session.mode).configOptions };
    });
    app.onRequest('session/close', ({ params }) => close(params.sessionId));
    app.onRequest('session/prompt', ctx => {
        const session = get(ctx.params.sessionId);
        const controller = new AbortController();
        const done = run(session, ctx, controller).finally(() => { session.running = undefined; });
        session.running = { controller, done };
        return done;
    });
    app.onNotification('session/cancel', ({ params }) => { sessions.get(params.sessionId)?.running?.controller.abort(); });

    const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
    const stop = () => connection.close();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const withdraw = announceAgents(() => [...sessions.values()].map(s => ({
        source: 'acp', cwd: s.store.workspace, model: s.saved.model, session: opts.noSession ? undefined : s.saved.id,
        state: s.running ? 'working' : 'idle', signal: s.running?.controller.signal, interrupt: () => s.running?.controller.abort(),
    })));
    try { await connection.closed; } finally { withdraw(); }
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await Promise.all([...sessions.keys()].map(close));
    return 0;
}
