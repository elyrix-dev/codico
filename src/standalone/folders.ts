/**
 * The folder Codico works in. A terminal opened as administrator on Windows starts in C:\Windows\System32, and some
 * start at the root of the disk: folders of the system, where Codico should not work by accident. There, the chat asks
 * where to work, and a one-shot run changes nothing unless --cwd names the folder; /cd moves a chat to another folder.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** On Unix: the root, and folders that hold more than the system's files but are no project. */
const POSIX_FOLDERS = new Set(['/', '/usr', '/var', '/opt', '/private', '/private/var', '/Library']);
/** On Unix: folders whose whole content is the system's. */
const POSIX_TREES = ['/bin', '/sbin', '/boot', '/dev', '/etc', '/proc', '/sys', '/lib', '/lib32', '/lib64',
    '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/libexec', '/System', '/private/etc'];

/** Whether the folder is one of the system's own: Windows' folder and its programs' folders, a disk's root, /etc… */
export function isSystemFolder(folder: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
    if (platform === 'win32') {
        const at = path.win32.resolve(folder).toLowerCase();
        // The root of a disk, or of a shared folder
        if (/^[a-z]:\\$/.test(at) || /^\\\\[^\\]+\\[^\\]+\\?$/.test(at)) { return true; }
        const trees = [env.SystemRoot || env.windir || 'C:\\Windows', env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.ProgramData]
            .filter((tree): tree is string => !!tree).map(tree => path.win32.resolve(tree).toLowerCase().replace(/\\$/, ''));
        return trees.some(tree => at === tree || at.startsWith(`${tree}\\`));
    }
    const at = path.posix.resolve(folder);
    return POSIX_FOLDERS.has(at) || POSIX_TREES.some(tree => at === tree || at.startsWith(`${tree}/`));
}

/** The folder the person or the model named: quotes taken off, ~ for the home folder, relative to `base`. */
export function namedFolder(typed: string, base: string): string | undefined {
    let text = typed.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
    if (!text) { return undefined; }
    if (text === '~' || /^~[\\/]/.test(text)) { text = path.join(os.homedir(), text.slice(1)); }
    return path.resolve(base, text);
}

/** A folder the person typed (see namedFolder). It must be there. */
export function typedFolder(typed: string, base: string): { folder: string } | { error: string } {
    const folder = namedFolder(typed, base);
    if (!folder) { return { error: 'No folder was given.' }; }
    try {
        if (!fs.statSync(folder).isDirectory()) { return { error: `${folder} is a file, not a folder.` }; }
    } catch { return { error: `There is no folder ${folder}.` }; }
    return { folder };
}

/** Whether two folders are the same one (on Windows and macOS, whatever the case of their letters). */
export function sameFolder(a: string, b: string): boolean {
    const real = (folder: string): string => { try { return fs.realpathSync.native(folder); } catch { return path.resolve(folder); } };
    const [x, y] = [real(a), real(b)];
    return process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y;
}
