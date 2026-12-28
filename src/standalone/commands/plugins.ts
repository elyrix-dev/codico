import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandContext } from './context';
import { PluginHost } from '../plugins/host';
import { inspect, permissions, PluginStore, type Installed } from '../plugins/store';
import { sanitize } from '../tui/ansi';

export const PLUGIN_HELP = `codico plugin check|install|update <directory-or-bundle>
codico plugin pack <directory> <output.json>
codico plugin list | show <id> | remove <id>
codico plugin grant <id> <permission> ...
codico plugin revoke <id> [permission ...]
codico plugin run <id.command> [words ...]
codico plugin call <id.integration> [JSON]

Grants apply only to this workspace and installed snapshot. Install and update grant nothing.
Use --json for structured output and --cwd <folder> to select a workspace.
`;

function summary(pkg: Installed) {
    return { ...pkg.manifest, sha256: pkg.sha256, entries: pkg.entries, permissions: permissions(pkg), grants: pkg.grants };
}

export async function pluginCommand(args: string[], ctx: CommandContext): Promise<number> {
    const [action = 'list', id, ...rest] = args;
    const store = new PluginStore(ctx.cwd);
    const print = (value: unknown) => ctx.out.write((!ctx.json && typeof value === 'string' ? sanitize(value)
        : JSON.stringify(value, null, ctx.json ? undefined : 2)) + '\n');
    try {
        if (action === 'list' && !id) { print(store.list().map(summary)); return 0; }
        if (!id) { throw new Error(PLUGIN_HELP); }
        if (['check', 'pack', 'install', 'update'].includes(action)) {
            if (rest.length !== (action === 'pack' ? 1 : 0)) { throw new Error(PLUGIN_HELP); }
            const pkg = await inspect(path.resolve(ctx.cwd, id));
            if (action === 'pack') {
                fs.writeFileSync(path.resolve(ctx.cwd, rest[0]), JSON.stringify({ manifest: pkg.manifest, source: pkg.source }), { flag: 'wx' });
            } else if (action !== 'check') { store.install(pkg, action === 'update'); }
            print(summary(pkg));
        } else if (action === 'show' && !rest.length) { print(summary(store.get(id))); }
        else if (action === 'remove' && !rest.length) { store.remove(id); print({ removed: id }); }
        else if (action === 'grant' || action === 'revoke') { print(summary(store.change(id, action === 'grant', rest))); }
        else if (action === 'run') { print(await new PluginHost(ctx.cwd).command(id, rest.join(' '))); }
        else if (action === 'call' && rest.length <= 1) { print(await new PluginHost(ctx.cwd).integration(id, JSON.parse(rest[0] ?? '{}'))); }
        else { throw new Error(PLUGIN_HELP); }
        return 0;
    } catch (e) {
        const error = sanitize((e as Error).message).slice(0, 1500);
        ctx.err.write((ctx.json ? JSON.stringify({ error }) : 'codico: ' + error) + '\n');
        return 1;
    }
}
