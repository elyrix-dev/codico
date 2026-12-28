import * as http from 'http';
import * as https from 'https';
import type * as vscode from 'vscode';

export interface ProviderRequestOptimizer {
    optimize(provider: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface AccoProviderOptimizerOptions {
    baseUrl?: string;
    timeoutMs?: number;
    /**
     * Who sends the requests, for ACCO's observability reports (`acco` 1.24 and later). An older ACCO is not
     * sent the option, which it would refuse: its version is read from /v1/health first.
     */
    framework?: string;
}

export interface AccoProviderTelemetry {
    attempts: number;
    changed: number;
    failOpen: number;
    inputChars: number;
    outputChars: number;
    charsSaved: number;
    totalLatencyMs: number;
    /** Tokens as ACCO counts them, when it reports them (ACCO 1.24 and later). */
    inputTokens: number;
    outputTokens: number;
    tokensSaved: number;
    /** The version /v1/health reported, once asked. */
    version?: string;
}

const telemetry: AccoProviderTelemetry = {
    attempts: 0,
    changed: 0,
    failOpen: 0,
    inputChars: 0,
    outputChars: 0,
    charsSaved: 0,
    totalLatencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    tokensSaved: 0,
};

export function getAccoProviderTelemetry(): AccoProviderTelemetry {
    return { ...telemetry };
}

export function resetAccoProviderTelemetry(): void {
    telemetry.attempts = telemetry.changed = telemetry.failOpen = 0;
    telemetry.inputChars = telemetry.outputChars = telemetry.charsSaved = telemetry.totalLatencyMs = 0;
    telemetry.inputTokens = telemetry.outputTokens = telemetry.tokensSaved = 0;
    delete telemetry.version;
    healthByAddress.clear();
}

/** What ACCO's /v1/health says: its version, and the project it serves. */
export interface AccoHealth {
    status: string;
    version: string;
    root?: string;
}

/** The version that knows the `framework` option of /v1/provider/optimize. */
const FRAMEWORK_SINCE = [1, 24, 0];

/** Whether a version such as "1.24.0" (or "1.25.0rc1") is at least `minimum`. */
export function accoVersionAtLeast(version: string | undefined, minimum: number[] = FRAMEWORK_SINCE): boolean {
    const parts = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version ?? '');
    if (!parts) { return false; }
    const numbers = [Number(parts[1]), Number(parts[2]), Number(parts[3] ?? 0)];
    for (let i = 0; i < 3; i++) {
        if (numbers[i] !== minimum[i]) { return numbers[i] > minimum[i]; }
    }
    return true;
}

/** A request ACCO answered with an error status (as opposed to one that did not reach it). */
class AccoHttpError extends Error {
    constructor(readonly status: number) { super(`ACCO bridge HTTP ${status}`); }
}

/**
 * Minimal client for ACCO's /v1/provider/optimize boundary.
 *
 * Codico keeps canonical history, agent control, mutation and verification.
 * ACCO receives only the provider-facing request copy and may return an
 * optimized copy. Any bridge error fails open to the original request.
 */
/**
 * What /v1/health answered, by ACCO's address, for every optimizer of this process (the extension makes one for each
 * turn). Asked again after ten minutes, so that an ACCO restarted with another version or project is seen.
 */
const HEALTH_TTL_MS = 10 * 60 * 1000;
const healthByAddress = new Map<string, { at: number; health: Promise<AccoHealth | undefined> }>();

export class AccoProviderOptimizer implements ProviderRequestOptimizer {
    private readonly endpoint: URL;
    private readonly timeoutMs: number;
    private readonly framework: string | undefined;

    constructor(options: AccoProviderOptimizerOptions = {}) {
        this.endpoint = new URL('/v1/provider/optimize', options.baseUrl ?? 'http://127.0.0.1:8770');
        if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(this.endpoint.hostname)) {
            throw new Error('Codico ACCO integration only accepts a loopback base URL');
        }
        if (this.endpoint.protocol !== 'http:' && this.endpoint.protocol !== 'https:') {
            throw new Error('Codico ACCO integration requires http or https');
        }
        this.timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? 3000));
        this.framework = options.framework?.trim() || undefined;
    }

    /**
     * ACCO's /v1/health: its version and the project it serves. Kept ten minutes once it answered; asked again next
     * time when it could not be reached; undefined for an ACCO that answers without it (older than its health endpoint).
     */
    health(): Promise<AccoHealth | undefined> {
        const address = this.endpoint.origin;
        const known = healthByAddress.get(address);
        if (known && Date.now() - known.at < HEALTH_TTL_MS) { return known.health; }
        const health = this.request('GET', '/v1/health').then(value => {
            const found = value as { status?: unknown; version?: unknown; root?: unknown } | undefined;
            if (!found || typeof found.version !== 'string') { return undefined; }
            telemetry.version = found.version;
            return { status: String(found.status ?? ''), version: found.version, ...(typeof found.root === 'string' ? { root: found.root } : {}) };
        }, error => {
            // Not reached: ask again next time. Reached but no such endpoint: an older ACCO, until it is asked again.
            if (!(error instanceof AccoHttpError) && healthByAddress.get(address)?.health === health) { healthByAddress.delete(address); }
            return undefined;
        });
        healthByAddress.set(address, { at: Date.now(), health });
        return health;
    }

    async optimize(provider: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
        const startedAt = Date.now();
        const originalJson = JSON.stringify(body);
        telemetry.attempts++;
        telemetry.inputChars += originalJson.length;
        try {
            const options = this.framework && accoVersionAtLeast((await this.health())?.version) ? { framework: this.framework } : {};
            const payload = JSON.stringify({ provider, body, options });
            const response = await this.request('POST', this.endpoint.pathname + this.endpoint.search, payload);
            if (!response || typeof response !== 'object' || Array.isArray(response)) {
                telemetry.outputChars += originalJson.length;
                return body;
            }
            const answer = response as { body?: unknown; metadata?: unknown; changed?: unknown; original_tokens?: unknown; output_tokens?: unknown };
            const optimized = answer.body;
            const metadata = answer.metadata;
            // ACCO 1.24 says it at the top level too; earlier versions in the metadata only
            const changed = answer.changed === true || Boolean(
                metadata &&
                typeof metadata === 'object' &&
                !Array.isArray(metadata) &&
                (metadata as Record<string, unknown>).changed === true
            );
            const tokensIn = typeof answer.original_tokens === 'number' ? answer.original_tokens : undefined;
            const tokensOut = typeof answer.output_tokens === 'number' ? answer.output_tokens : undefined;
            if (changed && optimized && typeof optimized === 'object' && !Array.isArray(optimized)) {
                const optimizedBody = optimized as Record<string, unknown>;
                const optimizedJson = JSON.stringify(optimizedBody);
                telemetry.changed++;
                telemetry.outputChars += optimizedJson.length;
                telemetry.charsSaved += Math.max(0, originalJson.length - optimizedJson.length);
                if (tokensIn !== undefined && tokensOut !== undefined) {
                    telemetry.inputTokens += tokensIn;
                    telemetry.outputTokens += tokensOut;
                    telemetry.tokensSaved += Math.max(0, tokensIn - tokensOut);
                }
                return optimizedBody;
            }
            telemetry.outputChars += originalJson.length;
            if (tokensIn !== undefined) { telemetry.inputTokens += tokensIn; telemetry.outputTokens += tokensIn; }
            return body;
        } catch {
            telemetry.failOpen++;
            telemetry.outputChars += originalJson.length;
            return body;
        } finally {
            telemetry.totalLatencyMs += Math.max(0, Date.now() - startedAt);
        }
    }

    private request(method: 'GET' | 'POST', path: string, payload?: string): Promise<unknown> {
        return new Promise((resolve, reject) => {
            const transport = this.endpoint.protocol === 'https:' ? https : http;
            const req = transport.request({
                protocol: this.endpoint.protocol,
                hostname: this.endpoint.hostname,
                port: this.endpoint.port || undefined,
                path,
                method,
                headers: payload === undefined ? {} : {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload),
                },
            }, res => {
                let raw = '';
                let bytes = 0;
                res.setEncoding('utf8'); // keeps characters split across chunks intact
                res.on('data', (chunk: string) => {
                    bytes += chunk.length;
                    if (bytes > 16 * 1024 * 1024) {
                        req.destroy(new Error('ACCO response exceeded safety limit'));
                        return;
                    }
                    raw += chunk.toString();
                });
                res.on('end', () => {
                    if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
                        reject(new AccoHttpError(res.statusCode ?? 0));
                        return;
                    }
                    try {
                        resolve(raw ? JSON.parse(raw) : {});
                    } catch (error) {
                        reject(error);
                    }
                });
            });

            req.setTimeout(this.timeoutMs, () => req.destroy(new Error('ACCO bridge timeout')));
            req.on('error', reject);
            if (payload !== undefined) { req.write(payload); }
            req.end();
        });
    }
}


export function accoOptimizerFromConfiguration(
    config: vscode.WorkspaceConfiguration,
    /** False for requests ACCO has no request shape for: Ollama, and the login-based CLI providers. */
    supported: boolean,
): ProviderRequestOptimizer | undefined {
    if (!supported || !config.get<boolean>('accoEnabled', false)) { return undefined; }
    try {
        return new AccoProviderOptimizer({
            baseUrl: config.get<string>('accoBaseUrl', 'http://127.0.0.1:8770'),
            timeoutMs: config.get<number>('accoTimeoutMs', 3000),
            framework: 'codico-vscode',
        });
    } catch {
        return undefined;
    }
}
