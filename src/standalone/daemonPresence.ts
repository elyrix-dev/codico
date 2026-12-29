import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { codicoHome } from './projectContext';
import { alive, writeJson } from './localState';

export const daemonDir = () => path.join(codicoHome(), 'daemon');
export const ownerFile = () => path.join(daemonDir(), 'owner.json');
const agentsDir = () => path.join(daemonDir(), 'agents');

export interface Presence {
    source: 'chat' | 'agent' | 'acp' | 'team';
    cwd: string;
    state: string;
    model: string;
    session?: string;
    job?: string;
    name?: string;
    turn?: string;
}

/** Discovery is optional, even in a read-only home. Never publish prompts, environment or transcripts.
 * A running client can join a service started later and rejoin it after a restart. */
type LiveAgent = Presence & { signal?: AbortSignal; interrupt?: () => void };
export function announceAgents(snapshot: () => LiveAgent[]): () => void {
    const turns = new WeakMap<AbortSignal, string>();
    const file = path.join(agentsDir(), randomUUID() + '.json');
    let previous = '';
    let written = 0;
    const update = () => {
        try {
            if (!fs.existsSync(ownerFile())) { previous = ''; return; }
            const agents = snapshot().map(({ signal, interrupt, ...agent }) => {
                if (!signal || signal.aborted || !interrupt) { return agent; }
                let turn = turns.get(signal);
                if (!turn) { turn = randomUUID(); turns.set(signal, turn); }
                const marker = path.join(agentsDir(), turn + '.interrupt');
                if (fs.existsSync(marker)) {
                    fs.rmSync(marker, { force: true });
                    interrupt();
                    return { ...agent, state: 'stopping' };
                }
                return { ...agent, turn };
            });
            const value = JSON.stringify(agents);
            if (value === previous && Date.now() - written < 15_000) { return; }
            writeJson(file, { pid: process.pid, agents });
            previous = value;
            written = Date.now();
        } catch { /* a missing daemon must not interrupt a turn */ }
    };
    update();
    const timer = setInterval(update, 1500);
    timer.unref();
    return () => {
        clearInterval(timer);
        if (written) { try { fs.rmSync(file, { force: true }); } catch { /* expires automatically */ } }
    };
}

export function activeAgents(): (Presence & { pid: number })[] {
    const agents: (Presence & { pid: number })[] = [];
    if (!fs.existsSync(agentsDir())) { return agents; }
    for (const name of fs.readdirSync(agentsDir())) {
        if (!/^[a-f0-9-]{36}\.(?:json|interrupt)$/.test(name)) { continue; }
        const file = path.join(agentsDir(), name);
        try {
            const stat = fs.lstatSync(file);
            if (!stat.isFile() || stat.size > 1024 * 1024) { continue; }
            if (name.endsWith('.interrupt')) {
                if (Date.now() - stat.mtimeMs > 60_000) { fs.rmSync(file, { force: true }); }
                continue;
            }
            const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid: number; agents: Presence[] };
            if (Date.now() - stat.mtimeMs > 60_000 || !alive(data.pid)) {
                fs.rmSync(file, { force: true });
                continue;
            }
            for (const entry of data.agents) { agents.push({ ...entry, pid: data.pid }); }
        } catch { /* exited since listing */ }
    }
    return agents;
}

/** Only the signal that published this random turn ID may consume the request.
 * A late interrupt cannot stop a later turn or another process that reused the PID. */
export function interruptTurn(turn: string): void {
    if (!/^[a-f0-9-]{36}$/.test(turn)) { throw new Error('Invalid turn'); }
    writeJson(path.join(agentsDir(), turn + '.interrupt'), {});
}
