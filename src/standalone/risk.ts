import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isIP } from 'node:net';
import { z } from 'zod';
import { isSimpleCommand, isValidRule, isWildcardRule, normalizeCommand, ruleAllows } from '../commandApprovals';
import { commandWords, isReadOnlyCommand } from './permissions';
import { codicoHome } from './projectContext';
import type { ReviewRequest } from './nodeWorkspace';

const kinds = z.enum(['command', 'edit', 'mcp', 'domain']);
const effects = z.enum(['allow', 'ask', 'deny']);
export type PermissionKind = z.infer<typeof kinds>;
export type PermissionRule = { kind: PermissionKind; effect: z.infer<typeof effects>; pattern: string };
export type Assessment = { risk: 'low' | 'medium' | 'high'; decision: PermissionRule['effect'] | 'default'; reason: string; rule?: PermissionRule };

function hostname(value: string): string {
    if (!value || /[\s/@?#%\\]/.test(value) || (value.includes(':') && !/^\[[a-f\d:.]+\]$/i.test(value))) {
        throw new Error('Expected a hostname without a port or path');
    }
    const host = new URL('https://' + value).hostname.replace(/\.$/, '');
    if (!(host.startsWith('[') && isIP(host.slice(1, -1)) === 6) && (host.length > 253 || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))) {
        throw new Error('Invalid hostname');
    }
    return host;
}

function editPath(value: string): string {
    const file = path.posix.normalize(value.replace(/\\/g, '/'));
    if (!file || file === '.' || file === '..' || file.startsWith('../') || file.startsWith('/') || file.includes(':')) {
        throw new Error('Expected a workspace-relative file path');
    }
    return process.platform === 'win32' || process.platform === 'darwin' ? file.toLowerCase() : file;
}

function patternFor(kind: PermissionKind, pattern: string): string {
    if (kind === 'domain') {
        if (!pattern.startsWith('*.')) { return hostname(pattern); }
        const suffix = hostname(pattern.slice(2));
        if (isIP(suffix) || suffix.startsWith('[')) { throw new Error('Expected a DNS suffix'); }
        return '*.' + suffix;
    }
    if (kind === 'edit') {
        const file = editPath(pattern);
        if (!file.includes('*') || /^[^*]+\/\*\*$/.test(file)) { return file; }
    }
    if (kind === 'mcp' && /^[\w.-]+\/(?:[\w.-]+|\*)$/.test(pattern)) { return pattern; }
    if (kind === 'command' && isValidRule(normalizeCommand(pattern))) { return normalizeCommand(pattern); }
    throw new Error('Invalid ' + kind + ' pattern');
}

const schema = z.strictObject({
    effect: effects, kind: kinds, pattern: z.string().trim().min(1).max(500).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/),
}).transform(({ effect, kind, pattern }) => {
    if (kind === 'domain' && effect === 'ask') { throw new Error('Domains support allow or deny'); }
    return { effect, kind, pattern: patternFor(kind, pattern) };
});
const document = z.strictObject({ rules: z.array(schema).max(200) });

export function permissionFile(cwd: string): string {
    const root = fs.realpathSync.native(cwd);
    const id = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex');
    return path.join(codicoHome(), 'permissions', id + '.json');
}

export function loadPolicy(cwd: string): PermissionPolicy {
    const file = permissionFile(cwd);
    try {
        if (!fs.lstatSync(file).isFile()) { throw new Error('Expected a regular file'); }
        return new PermissionPolicy(cwd, document.parse(JSON.parse(fs.readFileSync(file, 'utf8'))).rules);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return new PermissionPolicy(cwd); }
        throw new Error('Cannot read permission rules at ' + file + '. Check the JSON and rule patterns.');
    }
}

export function updatePolicy(cwd: string, effect: string, kind: string, pattern: string, remove: boolean) {
    const entry = schema.parse({ effect, kind, pattern });
    const rules = loadPolicy(cwd).rules.filter(r => r.kind !== entry.kind || r.pattern !== entry.pattern || r.effect !== entry.effect);
    if (!remove) { rules.push(entry); }
    const data = document.parse({ rules });
    const file = permissionFile(cwd);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + randomUUID();
    try {
        fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
    return data;
}

function classify(kind: PermissionKind, target: string, cwd: string): Pick<Assessment, 'risk' | 'reason'> {
    if (kind === 'edit') {
        return /(^|\/)(?:\.github\/workflows\/|\.codico\/|\.git\/|\.vscode\/|\.env(?:\.|$)|\.npmrc$|package\.json$|dockerfile$|makefile$)/i.test(target)
            ? { risk: 'high', reason: 'sensitive configuration or executable project settings' }
            : { risk: 'medium', reason: 'changes workspace files' };
    }
    if (kind === 'mcp') { return { risk: 'high', reason: 'external tool with unknown side effects' }; }
    if (kind === 'domain') { return { risk: 'medium', reason: 'network destination' }; }
    if (isReadOnlyCommand(target, cwd)) { return { risk: 'low', reason: 'read-only project command' }; }
    const command = normalizeCommand(target);
    if (!isSimpleCommand(command) || /[$%!^]/.test(command)) { return { risk: 'high', reason: 'shell composition or expansion' }; }
    if (/^(?:rm|rmdir|del|erase|rd|remove-item|sudo|doas|runas|chmod|chown|git (?:reset|clean|push|restore|checkout|rebase))(?:\s|$)/i.test(command)) {
        return { risk: 'high', reason: 'destructive, privileged or remote change' };
    }
    if (/^(?:curl|wget|ssh|scp|rsync|invoke-webrequest|git (?:fetch|pull|clone))(?:\s|$)/i.test(command)) {
        return { risk: 'high', reason: 'network transfer' };
    }
    const [program, option, ...files] = command.split(' ');
    const nodeTests = program === 'node' && option === '--test' && files.every(file =>
        /^(?:[\w.-]+\/)*[\w.-]+\.[cm]?[jt]sx?$/.test(file) && !file.startsWith('-') && !file.split('/').includes('..'));
    if (nodeTests || /^(?:(?:npm|pnpm|yarn|bun) (?:test|run (?:test|lint|build|typecheck))|pytest|cargo (?:test|check|build)|go test|tsc --noEmit)$/.test(command)) {
        return { risk: 'medium', reason: 'runs project checks or build scripts' };
    }
    return { risk: 'high', reason: 'unrecognized command or arbitrary code execution' };
}

// An allow matches only a single simple prefix or the exact command. Also check restrictive
// rules against individual shell segments, including quoted program names and absolute paths.
function commandMatch(rule: PermissionRule, target: string): boolean {
    if (ruleAllows(rule.pattern, target)) { return true; }
    if (rule.effect === 'allow') { return false; }
    const fold = (s: string) => process.platform === 'win32' ? s.toLowerCase() : s;
    return target.split(/[;&|<>\r\n()`]/).some(part => {
        const words = commandWords(part.trim()) ?? part.trim().split(/\s+/);
        while (words.length && /^[a-z_]\w*=/i.test(words[0])) { words.shift(); }
        if (!words.length) { return false; }
        words[0] = path.basename(words[0]).replace(/\.(exe|cmd|bat)$/i, '');
        return ruleAllows(fold(rule.pattern), fold(words.join(' ')));
    });
}

const priority = { deny: 3, ask: 2, default: 1, allow: 0 };
export class PermissionPolicy {
    constructor(private readonly cwd: string, readonly rules: readonly PermissionRule[] = []) {}
    get restricted(): boolean { return this.rules.some(r => r.kind === 'domain'); }

    check(kind: PermissionKind, value: string): Assessment {
        kinds.parse(kind);
        const target = kind === 'domain' ? hostname(value) : kind === 'edit' ? editPath(value) : value;
        const risk = classify(kind, target, this.cwd);
        const rule = this.rules.filter(r => {
            if (r.kind !== kind) { return false; }
            const p = r.pattern;
            if (kind === 'command') { return commandMatch(r, target); }
            if (kind === 'domain') { return p.startsWith('*.') ? target.endsWith(p.slice(1)) : target === p; }
            if (kind === 'mcp') { return p === target || (p.endsWith('/*') && target.startsWith(p.slice(0, -1))); }
            return p === target || (p.endsWith('/**') && target.startsWith(p.slice(0, -2)));
        }).sort((a,b) => priority[b.effect] - priority[a.effect] || Number(a.pattern.includes('*')) - Number(b.pattern.includes('*')))[0];
        const wildcard = rule && (kind === 'command' ? isWildcardRule(rule.pattern) : rule.pattern.includes('*'));
        if (rule && !(rule.effect === 'allow' && risk.risk === 'high' && wildcard)) {
            return { ...risk, rule, decision: rule.effect, reason: rule.effect + ' rule for ' + kind + ' · ' + risk.reason };
        }
        if (kind === 'domain' && this.rules.some(r => r.kind === 'domain' && r.effect === 'allow')) {
            return { ...risk, decision: 'deny', reason: 'outside the domain allowlist' };
        }
        return { ...risk, decision: risk.risk === 'high' ? 'ask' : 'default' };
    }

    review(request: ReviewRequest): Assessment {
        if (request.command !== undefined) { return this.check('command', request.command); }
        const files = request.files ?? (request.filepath ? [request.filepath] : []);
        return files.map(file => this.check('edit', file)).sort((a,b) => priority[b.decision] - priority[a.decision])[0]
            ?? { risk: 'high', decision: 'ask', reason: 'unspecified change' };
    }

    assertUrl(value: string): void {
        if (!this.restricted) { return; }
        const url = new URL(value);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) { throw new Error('Denied: expected HTTP(S) without credentials'); }
        const result = this.check('domain', url.hostname);
        if (result.decision === 'deny') { throw new Error('Denied: ' + url.hostname + ' · ' + result.reason); }
    }
}
