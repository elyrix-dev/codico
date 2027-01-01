import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { browserEngine } from '../browserEngine';

export const BROWSER_HELP = `codico browser install <chromium|firefox|webkit> ... [--dry-run]
codico agent "<task>" --allow-browser [--browser-engine <engine>] [--browser-path <file>]
codico config set browserEngine <engine>

Install one or more matching Playwright builds. Use --dry-run to preview downloads.
Chromium is the default. Selecting or installing an engine does not grant browser access.
Use Playwright builds for Firefox and WebKit. --browser-path overrides the selected engine's executable.
`;

/** Resolve the installer from this package, so it matches the runtime even in global installations. */
export function browserCommand(args: string[]): number {
    const [action, ...names] = args;
    const dryRun = names.includes('--dry-run');
    const engines = names.filter(name => name !== '--dry-run').map(browserEngine);
    if (action !== 'install' || !engines.length) { throw new Error(BROWSER_HELP); }
    const cli = path.join(path.dirname(require.resolve('playwright-core/package.json')), 'cli.js');
    const result = spawnSync(process.execPath, [cli, 'install', ...new Set(engines), ...(dryRun ? ['--dry-run'] : [])],
        { stdio: 'inherit', windowsHide: true });
    if (result.error) { throw result.error; }
    return result.status ?? 1;
}
