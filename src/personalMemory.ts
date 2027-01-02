import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { memoryPromptSection } from './projectMemory';

export function codicoHome(): string {
    return path.dirname(process.env.CODICO_CONFIG || path.join(os.homedir(), '.codico', 'config.json'));
}

/** Only the local, regular file of approved personal notes, with the same limits in both clients. */
export function personalMemorySection(): string {
    try {
        const home = codicoHome();
        if (!fs.lstatSync(home).isDirectory()) { return ''; }
        const file = path.join(home, 'memory.md');
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 100_000) { return ''; }
        return memoryPromptSection(fs.readFileSync(file, 'utf8'), true);
    } catch { return ''; }
}
