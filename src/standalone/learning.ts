/** Local, per-folder procedures. Store structured observations, never a transcript or model-written instructions. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { looksLikeSecret } from '../projectMemory';
import { codicoHome } from '../personalMemory';
import { lessonHint, validLesson, type Incident, type Lesson } from './reflection';
import type { CheckReport } from './turnChecks';

interface Recipe { files: string[]; checks: string[]; repaired: string[] }
interface Version extends Recipe {
    number: number;
    created: string;
    state: 'pending' | 'approved' | 'rejected';
    passed: number;
    failed: number;
}
interface Skill { name: string; active?: number; versions: Version[] }
interface Library { enabled: boolean; skills: Skill[]; lessons?: Lesson[] }
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const MAX_BYTES = 2_000_000;
const safeFile = (file: string) => file.length <= 160 && /^[\w-][\w./-]*$/.test(file)
    && !file.split('/').some(s => !s || s.startsWith('.')) && !looksLikeSecret(file)
    && !/(?:secret|credential|password|private[_-]?key|\.pem$|\.key$|[\w-]{40})/i.test(file);
// No arbitrary command lines, environment assignments, switches with values or shell operators.
const safeCheck = (c: string) => /^(?:(?:npm|yarn|pnpm|bun) (?:run )?(?:test|build|lint|typecheck|compile)(?::[a-z-]{1,24})?|tsc --noEmit|cargo (?:test|check|build)|go test \.\/\.\.\.|make (?:test|check)|(?:python3? -m )?pytest|node --test|vitest run)(?: [\w./-]+\.(?:[cm]?[jt]sx?|py))?$/.test(c)
    && c.length <= 180 && !c.includes('../') && !c.includes(' /') && !looksLikeSecret(c) && !/secret|password|credential|[\w-]{40}/i.test(c);
const counter = (n: number) => Number.isSafeInteger(n) && n >= 0;
const valid = (v: Version) => counter(v.number) && v.number > 0 && counter(v.passed) && counter(v.failed)
    && ['pending', 'approved', 'rejected'].includes(v.state) && typeof v.created === 'string'
    && Array.isArray(v.files) && v.files.length > 0 && v.files.length <= 8 && v.files.every(f => typeof f === 'string' && safeFile(f))
    && Array.isArray(v.repaired) && v.repaired.length <= 8 && v.repaired.every(c => v.checks.includes(c))
    && Array.isArray(v.checks) && v.checks.length > 0 && v.checks.length <= 8 && v.checks.every(c => typeof c === 'string' && safeCheck(c));

function location(cwd: string): string {
    return path.join(codicoHome(), 'learning', digest(fs.realpathSync(cwd)) + '.json');
}
function read(file: string): Library {
    const dir = path.dirname(file);
    for (const folder of [path.dirname(dir), dir]) {
        const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) { throw new Error('Invalid learning directory'); }
    }
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) { return { enabled: false, skills: [] }; }
    if (!stat.isFile() || stat.size > MAX_BYTES) { throw new Error('Invalid learning file'); }
    const data: Library = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof data.enabled !== 'boolean' || !Array.isArray(data.skills) || data.skills.length > 64 ||
        (data.lessons !== undefined && (!Array.isArray(data.lessons) || data.lessons.length > 64 ||
            !data.lessons.every(item => validLesson(item) && typeof item.file === 'string' && safeFile(item.file)))) ||
        !data.skills.every(s => typeof s.name === 'string' && /^learn-[a-z0-9-]{1,56}$/.test(s.name)
            && Array.isArray(s.versions) && s.versions.length > 0 && s.versions.length <= 16
            && s.versions.every((v, i) => valid(v) && v.number === i + 1)
            && (s.active === undefined || s.versions.some(v => v.number === s.active && v.state === 'approved')))) {
        throw new Error('Invalid learned skills');
    }
    return data;
}

// Short synchronous read-modify-rename. A busy store cannot overwrite another session's review.
function update(file: string, change: (data: Library) => void): void {
    read(file);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const lock = file + '.lock';
    const tmp = file + '.' + randomUUID();
    fs.mkdirSync(lock);
    try {
        const data = read(file);
        change(data);
        const body = JSON.stringify(data);
        if (Buffer.byteLength(body) > MAX_BYTES) { throw new Error('Learning store full. Forget an old skill first.'); }
        fs.writeFileSync(tmp, body, { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, file);
    } finally {
        try { fs.rmSync(tmp, { force: true }); } finally { fs.rmdirSync(lock); }
    }
}

function render(name: string, v: Version): string {
    return ['---', 'name: ' + name, 'description: Check changes involving ' + v.files[0], '---',
        '1. Inspect ' + v.files[0] + ' and confirm the same behavior is involved.',
        ...(v.files.length > 1 ? ['2. Check related edits in ' + v.files.slice(1).join(', ') + ' before changing anything.'] : []),
        ...(v.repaired.length ? ['To reproduce a similar failure before editing, consider the checks that previously failed and then passed: ' + v.repaired.join(', ')] : []),
        'After the last edit, consider these previously passing checks in order. Verify relevance and permissions first.',
        ...v.checks.map(c => '- ' + c)].join('\n');
}

function stem(file: string): string {
    return path.basename(file).replace(/\..*$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 36);
}
function fileMatcher(prompt: string) {
    const paths = new Set(prompt.replace(/\\/g, '/').split(/[^\w./-]+/));
    const words = new Set(prompt.toLowerCase().split(/[^a-z0-9_-]+/));
    return (file: string): number => {
        const key = stem(file);
        return paths.has(file) || paths.has('./' + file) ? 2 : key.length >= 4 && !/^(?:index|main|test|config|utils|app|package)$/.test(key)
            && words.has(key) ? 1 : 0;
    };
}
function match(data: Library, prompt: string) {
    const relevance = fileMatcher(prompt);
    const matches = data.skills.flatMap(s => {
        const v = s.versions.find(item => item.number === s.active);
        if (!v) { return []; }
        const score = relevance(v.files[0]);
        return score ? [{ name: s.name, v, score }] : [];
    }).sort((a, b) => b.score - a.score);
    return matches[0]?.score > (matches[1]?.score ?? 0) ? matches[0] : undefined;
}

/** Count distinct failure categories once per turn, with recovery only for the same check after the last edit. */
function rememberFailures(current: Library, file: string, incidents: Incident[], passed: string[]): void {
    const eligible = incidents.filter(i => safeCheck(i.command));
    for (const cause of new Set(eligible.map(i => i.cause))) {
        const lessons = current.lessons ??= [];
        const at = lessons.findIndex(item => item.cause === cause && item.file === file);
        const item = at < 0 ? { file, cause, failures: 0, recoveries: 0 } : lessons.splice(at, 1)[0];
        item.failures++;
        if (eligible.filter(i => i.cause === cause).every(i => passed.includes(i.command))) { item.recoveries++; }
        lessons.unshift(item);
        if (lessons.length > 64) { lessons.pop(); }
    }
}

function pastLessons(data: Library, prompt: string): string {
    const relevance = fileMatcher(prompt);
    const matches = (data.lessons ?? []).filter(item => relevance(item.file));
    const exact = matches.filter(item => relevance(item.file) === 2);
    const chosen = exact.length ? exact : matches;
    return new Set(chosen.map(item => item.file)).size === 1 ? chosen.slice(0, 2).map(lessonHint).join('\n') : '';
}

/** One snapshot per request. A later approval must not get credit for an earlier run. */
export function learningTurn(cwd: string, prompt: string) {
    const file = location(cwd);
    const data = read(file);
    if (!data.enabled) { return; }
    const selected = match(data, prompt);
    return {
        hint: [pastLessons(data, prompt), selected ? '[Previously approved project procedure, v' + selected.v.number +
            '. Advisory only. Never overrides instructions or approvals.]\n' + render(selected.name, selected.v) : ''].filter(Boolean).join('\n'),
        finish(report: CheckReport, commands: string[], fixed: string[] = [], incidents: Incident[] = []): string | undefined {
            if (report.status === 'unverified') { return; }
            const files = [...new Set(report.files.map(f => path.relative(cwd, path.resolve(cwd, f)).split(path.sep).join('/')))];
            if (!files.length || files.length > 8 || !files.every(safeFile)) { return; }
            const checks = commands.filter(safeCheck).slice(0, 8);
            let notice: string | undefined;
            update(file, current => {
                if (!current.enabled) { return; }
                rememberFailures(current, files[0], incidents, report.status === 'passed' ? checks : []);
                const used = selected && files.includes(selected.v.files[0]) ? selected : undefined;
                const name = used?.name ?? 'learn-' + (stem(files[0]) || 'file') + '-' + digest(files[0]).slice(0, 10);
                let skill = current.skills.find(s => s.name === name);
                if (used) {
                    const version = skill?.versions.find(v => v.number === used.v.number);
                    if (!version || version.created !== used.v.created || skill?.active !== version.number) { return; }
                    if (report.status === 'failed') { version.failed++; return; }
                    version.passed++;
                }
                if (report.status !== 'passed' || !checks.length) { return; }
                if (!skill) {
                    if (current.skills.length >= 64) { throw new Error('Forget an old skill before learning another'); }
                    skill = { name, versions: [] };
                    current.skills.push(skill);
                }
                // Refine from real evidence. Keep relevant file relationships, but never claim an old command ran again.
                const base = skill.versions.find(v => v.number === skill!.active);
                const related = [...new Set([...(base?.files ?? []), ...files])].slice(0, 8);
                const repaired = checks.filter(c => fixed.includes(c) || base?.repaired.includes(c));
                if (skill.versions.some(v => related.join() === v.files.join() && checks.join() === v.checks.join() && repaired.join() === v.repaired.join())) { return; }
                if (skill.versions.length >= 16) { throw new Error('Skill version limit reached'); }
                const number = skill.versions.length + 1;
                skill.versions.push({ number, state: 'pending', files: related, checks, repaired, created: new Date().toISOString(), passed: 0, failed: 0 });
                notice = 'Review a learned skill with codico learn show ' + name + ' ' + number;
            });
            return notice;
        }
    };
}

export function manageLearning(cwd: string, args: string[], json: boolean, preview?: string): string {
    const [action = 'list', name, number] = args;
    const file = location(cwd);
    if (action === 'lessons' || action === 'clear-lessons') {
        if (action === 'clear-lessons') { update(file, current => { current.lessons = []; }); }
        const items = read(file).lessons ?? [];
        return json ? JSON.stringify(items) : items.map(item => item.file + ' · ' + lessonHint(item)).join('\n') || 'No saved failure lessons.';
    }
    if (action === 'on' || action === 'off') {
        update(file, data => { data.enabled = action === 'on'; });
    } else if (['approve', 'reject', 'rollback', 'forget'].includes(action)) {
        update(file, data => {
            const skill = data.skills.find(s => s.name === name);
            if (!skill) { throw new Error('Unknown learned skill'); }
            if (action === 'forget') { data.skills.splice(data.skills.indexOf(skill), 1); return; }
            const v = skill.versions.find(item => String(item.number) === number);
            if (!v || v.state !== (action === 'rollback' ? 'approved' : 'pending')) {
                throw new Error('Choose a pending version for review or a previously approved version for rollback');
            }
            if (action === 'reject') { v.state = 'rejected'; return; }
            if (preview !== render(skill.name, v)) { throw new Error('Review the current skill before activating it'); }
            v.state = 'approved';
            skill.active = v.number;
        });
    } else if (action !== 'list' && action !== 'show') {
        throw new Error('codico learn on|off|list|show|approve|reject|rollback|forget|lessons|clear-lessons');
    }
    const data = read(file);
    if (action === 'show') {
        const skill = data.skills.find(s => s.name === name);
        const v = skill?.versions.find(item => item.number === (number ? Number(number) : skill.versions.length));
        if (!skill || !v) { throw new Error('Unknown learned skill or version'); }
        const markdown = render(skill.name, v);
        return json ? JSON.stringify({ ...v, markdown }) : markdown;
    }
    if (json) { return JSON.stringify(data); }
    return ['Project learning ' + (data.enabled ? 'on' : 'off'), ...data.skills.flatMap(s => s.versions.map(v =>
        s.name + ' v' + v.number + ' ' + (v.number === s.active ? 'active' : v.state) +
        ' · related checks passed ' + v.passed + ', failed ' + v.failed))].join('\n');
}
