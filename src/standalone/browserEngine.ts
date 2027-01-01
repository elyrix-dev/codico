/** Selecting an engine never grants browser access. Only the CLI reads executable overrides. */
export const BROWSER_ENGINES = ['chromium', 'firefox', 'webkit'] as const;
export type BrowserEngine = typeof BROWSER_ENGINES[number];

export function browserEngine(value: unknown): BrowserEngine {
    const engine = BROWSER_ENGINES.find(name => name === value);
    if (!engine) { throw new Error('Browser engine must be chromium, firefox or webkit'); }
    return engine;
}

export function browserExecutable(engine: BrowserEngine): string | undefined {
    const keys = { chromium: 'CODICO_CHROME_PATH', firefox: 'CODICO_FIREFOX_PATH', webkit: 'CODICO_WEBKIT_PATH' };
    return process.env[keys[engine]] || undefined;
}
