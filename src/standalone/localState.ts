/** Process coordination in the user's private Codico directory. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

export function alive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) { return false; }
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export function writeJson(file: string, value: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
        fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
}

/** Publish a complete owner record exclusively. A crashed process leaves a reclaimable record.
 * Never signal a PID from disk, or remove a successor's record on normal shutdown. */
export function claim(file: string, details: object = {}, disconnected?: string): (() => void) | undefined {
    const id = randomUUID();
    const temporary = file + '.' + id;
    const owner = () => {
        try { return JSON.parse(fs.readFileSync(file, 'utf8')) as { id: string; pid: number }; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
    };
    writeJson(temporary, { ...details, id, pid: process.pid });
    try {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                fs.linkSync(temporary, file);
                return () => { if (owner()?.id === id) { fs.rmSync(file, { force: true }); } };
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; }
                const prior = owner();
                if (!prior) { continue; }
                if (prior.id !== disconnected && alive(prior.pid)) { return undefined; }
                // Only one contender may retire this generation after a crash.
                if (!/^[a-f0-9-]{36}$/.test(prior.id)) { throw new Error('Invalid local owner record'); }
                const guard = file + '.recover-' + prior.id;
                try { fs.linkSync(temporary, guard); }
                catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') { return undefined; } throw e; }
                try { if (owner()?.id === prior.id) { fs.rmSync(file, { force: true }); } }
                finally { fs.rmSync(guard, { force: true }); }
            }
        }
        return undefined;
    } finally { fs.rmSync(temporary, { force: true }); }
}
