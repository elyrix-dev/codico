/**
 * ACCO (AI Coding Context Optimizer) in the CLI, as in the extension: each request to OpenRouter or to a provider of
 * your own key goes first through a local ACCO service (acco sdk-serve .), which may give back a smaller copy, with
 * shorter tool results and tool definitions. Codico's own conversation, its edits and its checks are unchanged: only
 * the copy that is sent is. Fail-open: when ACCO does not answer, is too slow or declines, the request goes out as it
 * was. Requests to Ollama, Claude Code and ChatGPT are not passed through: ACCO has no request shape for them.
 * Made for ACCO 1.24 (python -m pip install --upgrade acco), whose reports then show the CLI's requests as its own.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AccoHealth, AccoProviderOptimizer, accoVersionAtLeast, getAccoProviderTelemetry, ProviderRequestOptimizer } from '../accoProviderOptimizer';
import type { UserConfig } from './config';

export const ACCO_URL = 'http://127.0.0.1:8770';
export const ACCO_TIMEOUT_MS = 3000;
/** The ACCO this integration is made for. */
export const ACCO_VERSION = '1.24.0';
const UPGRADE = 'python -m pip install --upgrade acco';

type AccoSettings = Pick<UserConfig, 'acco' | 'accoUrl' | 'accoTimeoutMs'>;

/** ACCO is only ever on this computer: the request copy holds the conversation and the code. */
export const isLoopbackUrl = (url: string): boolean => {
    try {
        const parsed = new URL(url);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
    } catch { return false; }
};

const canonical = (folder: string): string => {
    let resolved = path.resolve(folder);
    try { resolved = fs.realpathSync.native(resolved); } catch { /* as given */ }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

/** What is worth saying about the ACCO that answered: an older version, or another project's. */
export function accoHealthProblems(health: AccoHealth, project?: string): string[] {
    const problems: string[] = [];
    if (!accoVersionAtLeast(health.version)) { problems.push(`ACCO ${health.version} is older than ${ACCO_VERSION}, which Codico is made for: update it with ${UPGRADE}`); }
    if (project && health.root && canonical(health.root) !== canonical(project)) {
        problems.push(`ACCO serves another project (${health.root}): what it keeps for recovery and its savings go there. Start it in this one with: acco sdk-serve .`);
    }
    return problems;
}

/**
 * The optimizer the settings ask for (codico config set acco true), or undefined. `notice` hears, once each, that
 * ACCO did not answer (the requests still go out, as they are), that it is older than 1.24, or that it serves
 * another project than `project`.
 */
export function accoOptimizer(settings: AccoSettings, project?: string, notice?: (message: string) => void): ProviderRequestOptimizer | undefined {
    if (!settings.acco) { return undefined; }
    const url = settings.accoUrl ?? ACCO_URL;
    let optimizer: AccoProviderOptimizer;
    try { optimizer = new AccoProviderOptimizer({ baseUrl: url, timeoutMs: settings.accoTimeoutMs ?? ACCO_TIMEOUT_MS, framework: 'codico-cli' }); } catch { return undefined; }
    let toldDown = false;
    let looked = false;
    return {
        async optimize(provider, body) {
            const before = getAccoProviderTelemetry().failOpen;
            const optimized = await optimizer.optimize(provider, body);
            if (!toldDown && getAccoProviderTelemetry().failOpen > before) {
                toldDown = true;
                notice?.(`ACCO did not answer at ${url}: requests go to the model as they are. Start it in the project with: acco sdk-serve .`);
            }
            if (!looked) {
                // Asked once already to choose the options: this does not ask again
                const health = await optimizer.health();
                if (health) { looked = true; for (const problem of accoHealthProblems(health, project)) { notice?.(problem); } }
            }
            return optimized;
        },
    };
}

/** What ACCO did in this session, for /status. */
export function accoSummary(settings: AccoSettings): string {
    if (!settings.acco) { return 'off (codico config set acco true, with acco sdk-serve . running)'; }
    const url = settings.accoUrl ?? ACCO_URL;
    const done = getAccoProviderTelemetry();
    const where = `${url}${done.version ? ` (ACCO ${done.version})` : ''}`;
    if (done.attempts === 0) { return `on · ${where} · no request through it yet (only OpenRouter and your own keys' providers go through it)`; }
    const saved = done.inputTokens > 0
        ? `${done.tokensSaved.toLocaleString('en-US')} tokens saved (${Math.round((100 * done.tokensSaved) / done.inputTokens)}%)`
        : `${done.charsSaved.toLocaleString('en-US')} characters saved (${done.inputChars > 0 ? Math.round((100 * done.charsSaved) / done.inputChars) : 0}%)`;
    return `on · ${where} · ${done.attempts} request${done.attempts === 1 ? '' : 's'}, ${done.changed} made smaller, ${saved}`
        + `${done.failOpen ? ` · ${done.failOpen} sent as ${done.failOpen === 1 ? 'it was' : 'they were'} (ACCO did not answer)` : ''}`
        + ` · ${Math.round(done.totalLatencyMs / done.attempts)} ms each`;
}

/** codico doctor: whether ACCO answers where the settings say, its version and its project (undefined when it is off). */
export async function accoCheck(settings: AccoSettings, project: string): Promise<{ status: 'ok' | 'warn'; detail: string } | undefined> {
    if (!settings.acco) { return undefined; }
    const url = settings.accoUrl ?? ACCO_URL;
    if (!isLoopbackUrl(url)) { return { status: 'warn', detail: `on, but ${url} is not on this computer: ACCO is only used at a local address` }; }
    const started = Date.now();
    let health: AccoHealth | undefined;
    try {
        const response = await fetch(new URL('/v1/health', url), { signal: AbortSignal.timeout(settings.accoTimeoutMs ?? ACCO_TIMEOUT_MS) });
        if (response.status === 404) { return { status: 'warn', detail: `on, but the ACCO at ${url} is too old to say its version: update it with ${UPGRADE}` }; }
        if (!response.ok) { return { status: 'warn', detail: `on, but ${url} answered HTTP ${response.status}: requests go out unoptimized` }; }
        const found = await response.json() as { status?: unknown; version?: unknown; root?: unknown };
        health = { status: String(found.status ?? ''), version: String(found.version ?? ''), ...(typeof found.root === 'string' ? { root: found.root } : {}) };
    } catch {
        return { status: 'warn', detail: `on, but not answering at ${url}: start it in the project with "acco sdk-serve ." (requests go out unoptimized meanwhile)` };
    }
    const problems = accoHealthProblems(health, project);
    const seen = `ACCO ${health.version} at ${url}${health.root ? ` for ${health.root}` : ''} (${Date.now() - started} ms)`;
    return problems.length ? { status: 'warn', detail: `${seen}: ${problems.join('; ')}` } : { status: 'ok', detail: `on · ${seen}` };
}
