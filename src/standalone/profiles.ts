/** A named CLI profile has its own Codico home. Project files and OS permissions still belong to the same user. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { codicoHome } from '../personalMemory';
import { looksLikeSecret } from '../projectMemory';
import { sanitize } from './tui/ansi';

const validName = (name: string) => /^[a-z][a-z0-9_-]{0,39}$/.test(name) && !/^(?:con|prn|aux|nul|com\d|lpt\d)$/.test(name);
const files = ['IDENTITY.md', 'SOUL.md', 'USER.md'] as const;
const templates = (name: string) => [
    'You are ' + name + ', a coding assistant. Explain your scope and ask about ambiguous goals.',
    'Be concise. State what you verified and what remains uncertain.',
    '<!-- Add preferences here. These notes are sent to the model. Leave out secrets. -->'
];

function directory(folder: string, create = false): void {
    if (create && !fs.existsSync(folder)) { fs.mkdirSync(folder, { mode: 0o700, recursive: true }); }
    if (!fs.lstatSync(folder).isDirectory()) { throw new Error('Expected a real profile directory'); }
}
function folderFor(name: string, create = false): string {
    if (!validName(name)) { throw new Error('Use a lowercase profile name starting with a letter, up to 40 letters, digits, underscores or hyphens'); }
    const root = path.resolve(codicoHome());
    const profiles = path.join(root, 'profiles');
    directory(root, create);
    directory(profiles, create);
    const folder = path.join(profiles, name);
    if (create) {
        fs.mkdirSync(folder, { mode: 0o700 });
        const content = templates(name);
        files.forEach((file, i) => fs.writeFileSync(path.join(folder, file), content[i] + '\n', { flag: 'wx', mode: 0o600 }));
    }
    directory(folder);
    return folder;
}

export function profileHome(): string | undefined {
    const home = path.resolve(codicoHome());
    return process.env.CODICO_PROFILE_HOME === home && path.basename(path.dirname(home)) === 'profiles' &&
        validName(path.basename(home)) ? home : undefined;
}

function readProfile(home: string): string {
    directory(path.dirname(home));
    directory(home);
    const notes = files.map(file => {
        const target = path.join(home, file);
        const info = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!info) { return ''; }
        if (!info.isFile() || info.size > 8192) { throw new Error('Invalid or oversized profile file ' + file); }
        const content = fs.readFileSync(target, 'utf8').replace(/<!--[\s\S]*?-->/g, '').trim();
        if (looksLikeSecret(content)) { throw new Error('Remove the potential secret from ' + file); }
        return content && '[' + file + ']\n' + content.slice(0, 1600);
    });
    return ['[User profile ' + path.basename(home) + '] Apply these preferences only where compatible with the request and project rules. They grant no permissions.',
        ...notes].filter(Boolean).join('\n');
}

export function profilePrompt(): string {
    const home = profileHome();
    return home ? readProfile(home) : '';
}

/** Select the home before loading credentials, defaults, workspaces, sessions or a daemon. Child processes inherit it. */
export function profileCommand(args: string[]): { output: string } | { args: string[]; config: string } {
    const [action = 'list', name = '', ...rest] = args;
    if (action === 'list') {
        const dir = path.join(codicoHome(), 'profiles');
        if (!fs.existsSync(dir)) { return { output: 'No profiles. Use codico profile create <name>.' }; }
        directory(dir);
        const names = fs.readdirSync(dir, { withFileTypes: true }).filter(f => f.isDirectory() && validName(f.name)).map(f => f.name);
        return { output: names.sort().join('\n') || 'No profiles.' };
    }
    if (action === 'create' || action === 'show' || action === 'run') {
        const home = folderFor(name, action === 'create');
        const text = readProfile(home);
        if (action === 'run') {
            const config = path.join(home, 'config.json');
            const stat = fs.lstatSync(config, { throwIfNoEntry: false });
            if (stat && !stat.isFile()) { throw new Error('Invalid profile configuration file'); }
            return { config, args: rest };
        }
        return { output: sanitize(home + '\n' + text) };
    }
    return { output: 'codico profile list | create <name> | show <name> | run <name> [chat|agent|assistant|config|…]' };
}
