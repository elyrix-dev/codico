/**
 * `codico marketplace`: community skills, agents, MCP servers and hooks from a registry, installed into this
 * project as the extension's "Codico: Marketplace" installs them: the same files, recorded in the same
 * .codico/packages.json, so that either can update or remove what the other installed.
 *   codico marketplace [list] [--installed]        the registry's packages, the installed ones marked
 *   codico marketplace search <words>              by name, description, tag or publisher
 *   codico marketplace show <id>[@version]         its versions, and the review: what it adds and declares, and the scan
 *   codico marketplace install <id>[@version]      after the review and a yes (--yes; --force as well when the scan found danger)
 *   codico marketplace update [id…]                installed packages with a newer version, each after its review
 *   codico marketplace remove <id>                 what it added; files changed since are kept
 * For publishers, no editor needed (as in the extension's codico launcher):
 *   codico package check [folder]                  validation, the scan, and its registry entry (commit and content hash)
 *   codico registry verify <index.json> [id…]      what the registry's CI runs: each entry checked against its commit
 * The registry: --registry <url>, else marketplaceRegistry (codico config set), else Codico's. Never one a project
 * names: a cloned repository does not choose where its packages come from.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { download } from '../../download';
import { compareVersions, DEFAULT_REGISTRY, latestVersion, Lock, LockEntry, parseRegistry, RegistryPackage, RegistryVersion, search, updates } from '../../marketplace';
import { installSummary, MarketplaceInstaller, Prepared } from '../../marketplaceInstaller';
import { checkPackage, verifyRegistry } from '../../packageTools';
import { configFile, loadUserConfig } from '../config';
import type { Paint } from '../tui/ansi';
import { CommandContext, takeOption } from './context';
import type { Confirm } from './pr';

export const MARKETPLACE_HELP = `Usage: codico marketplace [list|search|show|install|update|remove]

  codico marketplace [list] [--installed]    The registry's packages: skills, agents, MCP servers and hooks
  codico marketplace search <words>          Those whose name, description, tags or publisher match
  codico marketplace show <id>[@version]     Its versions, and the review: what it adds and declares, and the scan
  codico marketplace install <id>[@version]  Install it into this project, after the review and a yes
  codico marketplace update [<id>…]          Update installed packages that have a newer version
  codico marketplace remove <id>             Remove what it added (files you changed since are kept)

  codico package check [folder]              Before you submit a package: validation, the security scan, and its
                                             registry entry (the commit, and the hash of what git serves for it)
  codico registry verify <index.json> [<id>…]
                                             What the registry's CI runs: each package's latest version downloaded at
                                             its commit, and its hash, manifest, publisher's account and scan checked

Options:
  --yes              Install, update or remove without asking (the review is printed all the same)
  --force            With --yes: install even though the security scan found dangerous patterns
  --registry <url>   Another registry for this command (codico config set marketplaceRegistry <url> keeps one)
  --json             Output for programs
  --cwd <dir>        The project (default: the current folder)

Packages go in .codico/skills, .codico/agents, .codico/hooks.json and .mcp.json, recorded in .codico/packages.json:
the VS Code extension sees them too. Nothing in a package runs when it is installed; its MCP servers start with
--allow-mcp or from /mcp and its hooks once approved, each asking first.
CODICO_ARCHIVE_URL: a mirror that serves <owner>/<repo>/<commit>.tar.gz (what it serves is checked against the registry's hash).
`;

// ── Where packages come from ────────────────────────────────────────────────────

export interface MarketplaceSource {
    /** The registry's index.json. */
    registry: string;
    /** A mirror of GitHub's archives; what it serves is checked against the registry's hash all the same. */
    archiveUrl?: (repo: string, commit: string) => string;
    /** Downloads (a stand-in in tests). */
    fetch?: (url: string) => Promise<Buffer>;
}

/** The registry: the one given, else the user's (marketplaceRegistry), else Codico's. */
export function marketplaceSource(given?: string): MarketplaceSource {
    const registry = given?.trim() || loadUserConfig().config.marketplaceRegistry || DEFAULT_REGISTRY;
    const mirror = process.env.CODICO_ARCHIVE_URL?.trim().replace(/\/+$/, '');
    return { registry, ...(mirror ? { archiveUrl: (repo: string, commit: string) => `${mirror}/${repo}/${commit}.tar.gz` } : {}) };
}

const REGISTRY_TTL_MS = 10 * 60 * 1000;
const fetched = new Map<string, { at: number; packages: RegistryPackage[] }>();

/** The registry's well-formed packages (kept ten minutes). */
export async function registryPackages(source: MarketplaceSource, fresh = false): Promise<RegistryPackage[]> {
    const kept = fetched.get(source.registry);
    if (!fresh && kept && Date.now() - kept.at < REGISTRY_TTL_MS) { return kept.packages; }
    let value: unknown;
    try { value = JSON.parse((await (source.fetch ?? download)(source.registry)).toString('utf8')); }
    catch (error) { throw new Error(`the marketplace could not be read from ${source.registry}: ${(error as Error).message}`); }
    const { packages } = parseRegistry(value);
    fetched.set(source.registry, { at: Date.now(), packages });
    return packages;
}

/** The installer for the project in `root`. */
export function marketplaceInstaller(root: string, source: MarketplaceSource): MarketplaceInstaller {
    const fetch = source.fetch ?? download;
    return new MarketplaceInstaller({ root, fetchJson: async url => JSON.parse((await fetch(url)).toString('utf8')), fetchBuffer: fetch, ...(source.archiveUrl ? { archiveUrl: source.archiveUrl } : {}) });
}

// ── What is shown ───────────────────────────────────────────────────────────────

const KINDS: Record<string, string> = { skills: 'skill', agents: 'agent', mcpServers: 'MCP server', hooks: 'hook' };
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What a package's latest version contains: "2 skills, 1 MCP server". */
export function packageContents(pkg: RegistryPackage): string {
    return Object.entries(pkg.contains ?? {}).filter(([, n]) => n).map(([kind, n]) => plural(n as number, KINDS[kind] ?? kind)).join(', ');
}

/** A package in a list: "1.2.0 · installed 1.0.0 · 2 skills, 1 MCP server". */
export function packageHint(pkg: RegistryPackage, lock: Lock): string {
    const latest = latestVersion(pkg)!;
    const installed = lock.packages[pkg.id]?.version;
    return [latest.version, installed ? (installed === latest.version ? 'installed' : `installed ${installed}`) : '', packageContents(pkg)].filter(Boolean).join(' · ');
}

const newestFirst = (pkg: RegistryPackage): RegistryVersion[] => [...pkg.versions].sort((a, b) => compareVersions(b.version, a.version));

/** "acme/kit@1.2.0": the id, and the version asked for. */
export function packageRef(text: string): { id: string; version?: string } {
    const at = text.lastIndexOf('@');
    return at > 0 ? { id: text.slice(0, at).toLowerCase(), version: text.slice(at + 1) } : { id: text.toLowerCase() };
}

/** The package named, and the version of it asked for (the latest when none is). */
export function findPackage(packages: RegistryPackage[], text: string): { pkg: RegistryPackage; version: RegistryVersion } {
    const ref = packageRef(text);
    const pkg = packages.find(candidate => candidate.id === ref.id);
    if (!pkg) {
        const near = search(packages, ref.id.split('/').pop() ?? '').slice(0, 3).map(candidate => candidate.id);
        throw new Error(`${ref.id} is not in the marketplace${near.length ? ` (did you mean ${near.join(', ')}?)` : ''}`);
    }
    const version = ref.version ? pkg.versions.find(candidate => candidate.version === ref.version) : latestVersion(pkg);
    if (!version) { throw new Error(`${pkg.id} has no version ${ref.version} (it has ${newestFirst(pkg).map(v => v.version).join(', ')})`); }
    return { pkg, version };
}

/** The review (installSummary), with its warnings in colour. */
export function reviewText(prepared: Prepared, p: Paint): string {
    return installSummary(prepared).split('\n').map((line, at) => at === 0 ? p.bold(line)
        : line.startsWith('⛔') || line.startsWith('Security scan: HIGH') ? p.red(line)
            : line.startsWith('⚠') ? p.yellow(line)
                : line.startsWith('Files go in') ? p.gray(line) : line).join('\n');
}

/** What installing did, and what comes next: how to use it, and when its servers and hooks run. */
export function installedLines(prepared: Prepared, kept: string[]): string[] {
    const { plan } = prepared;
    const uses = [...plan.skills.map(skill => `/${skill}`), ...plan.agents.map(agent => `@${agent}`)];
    const lines = [`Installed ${prepared.pkg.id} ${prepared.version.version}.${uses.length ? ` Use ${uses.join(', ')} in the chat.` : ''}`];
    const servers = plan.mcpServers.map(server => server.name);
    if (servers.length) { lines.push(`Its MCP server${servers.length === 1 ? '' : 's'} (${servers.join(', ')}) start${servers.length === 1 ? 's' : ''} with --allow-mcp or from /mcp, asking first.`); }
    if (plan.hooks.length) { lines.push(`Its ${plan.hooks.length === 1 ? 'hook runs once you approve it' : `${plan.hooks.length} hooks run once you approve them`} in the chat, or with --allow-hooks.`); }
    if (kept.length) { lines.push(`Kept your changes to ${kept.join(', ')}.`); }
    return lines;
}

/** What removing a package does, said before asking. */
export function removalText(entry: LockEntry): string {
    const parts = [plural(entry.files.length, 'file') + ' it added'];
    if (entry.mcpServers.length) { parts.push(`its MCP server${entry.mcpServers.length === 1 ? '' : 's'} ${entry.mcpServers.join(', ')}`); }
    if (entry.hooks.length) { parts.push(`its ${plural(entry.hooks.length, 'hook')}`); }
    return `removes the ${parts.join(', ')}. Files you have changed since are kept.`;
}

/** A package for programs (--json). */
function packageJson(pkg: RegistryPackage, lock: Lock, pending: ReturnType<typeof updates>): Record<string, unknown> {
    return {
        id: pkg.id, description: pkg.description, publisher: pkg.publisher.github, verified: pkg.publisher.verified,
        latest: latestVersion(pkg)!.version, installed: lock.packages[pkg.id]?.version ?? null,
        update: pending.find(update => update.id === pkg.id)?.to ?? null,
        contains: pkg.contains ?? {}, tags: pkg.tags ?? [], ...(pkg.homepage ? { homepage: pkg.homepage } : {}),
    };
}

/** The review for programs: what it adds, declares, and what the scan found. */
function reviewJson(prepared: Prepared): Record<string, unknown> {
    const { plan, manifest, scan } = prepared;
    return {
        version: prepared.version.version, commit: prepared.version.commit,
        adds: { skills: plan.skills, agents: plan.agents, mcpServers: plan.mcpServers.map(({ name, command, args, env }) => ({ name, command, args, env: Object.keys(env ?? {}) })), hooks: plan.hooks },
        permissions: manifest.permissions ?? {}, scan: { risk: scan.risk, findings: scan.findings },
        ...(prepared.sourceProblem ? { sourceProblem: prepared.sourceProblem } : {}),
    };
}

// ── codico marketplace ──────────────────────────────────────────────────────────

const USAGE = 'codico marketplace [list|search|show|install|update|remove] (codico marketplace --help)';

export async function marketplaceCommand(args: string[], ctx: CommandContext, confirm?: Confirm, given?: MarketplaceSource): Promise<number> {
    const { p, out, err } = ctx;
    const [registry, a1] = takeOption(args, '--registry', true);
    const [yes, a2] = takeOption(a1, '--yes', false);
    const [force, a3] = takeOption(a2, '--force', false);
    const [installedOnly, rest] = takeOption(a3, '--installed', false);
    const unknown = rest.find(word => word.startsWith('--'));
    if (unknown) { throw new Error(`${unknown} is not an option of codico marketplace (codico marketplace --help)`); }
    const source = given ?? marketplaceSource(registry);
    const installer = marketplaceInstaller(ctx.cwd, source);
    const [action = 'list', ...words] = rest;
    // Under --json only the result goes to standard output; what is said goes to standard error.
    const info = ctx.json ? err : out;

    if (action === 'list' || action === 'search') {
        if (action === 'list' && words.length) { throw new Error(USAGE); }
        if (action === 'search' && !words.length) { throw new Error('codico marketplace search needs words to look for'); }
        const lock = installer.lock();
        if (installedOnly) { return listInstalled(lock, source, ctx); }
        const all = await registryPackages(source);
        const shown = action === 'search' ? search(all, words.join(' ')) : all;
        const pending = updates(lock, all);
        if (ctx.json) { out.write(JSON.stringify(shown.map(pkg => packageJson(pkg, lock, pending)), null, 2) + '\n'); return 0; }
        if (!shown.length) { info.write(p.gray(action === 'search' ? `No package matches "${words.join(' ')}".` : `The marketplace has no packages (${source.registry}).`) + '\n'); return 0; }
        for (const pkg of shown) {
            out.write(`${p.bold(pkg.id)}${pkg.publisher.verified ? p.green(' ✓') : ''}  ${p.gray(packageHint(pkg, lock))}\n`);
            out.write(`  ${pkg.description}${pkg.tags?.length ? p.gray(`  [${pkg.tags.join(', ')}]`) : ''}\n`);
        }
        info.write(p.gray(`\n${plural(shown.length, 'package')} · ✓ verified publisher · codico marketplace show <id> for its review, install <id> to add it`) + '\n');
        if (pending.length) { info.write(p.yellow(`Updates: ${pending.map(update => `${update.id} ${update.from} → ${update.to}`).join(', ')} · codico marketplace update`) + '\n'); }
        return 0;
    }

    if (action === 'show') {
        if (words.length !== 1) { throw new Error('codico marketplace show needs a package id, such as acme/react-kit'); }
        const all = await registryPackages(source);
        const { pkg, version } = findPackage(all, words[0]);
        const lock = installer.lock();
        const prepared = await installer.prepare(pkg, version);
        if (ctx.json) {
            out.write(JSON.stringify({ ...packageJson(pkg, lock, updates(lock, all)), versions: newestFirst(pkg), review: 'error' in prepared ? { version: version.version, error: prepared.error } : reviewJson(prepared) }, null, 2) + '\n');
            return 'error' in prepared ? 1 : 0;
        }
        const installed = lock.packages[pkg.id];
        out.write(`${p.bold(pkg.id)} — ${pkg.description}\n`);
        out.write(p.gray(`Publisher: ${pkg.publisher.github}${pkg.publisher.verified ? ' (verified)' : ' (not verified)'}${pkg.homepage ? ` · ${pkg.homepage}` : ''}${pkg.tags?.length ? ` · ${pkg.tags.join(', ')}` : ''}`) + '\n');
        out.write(p.gray(`Versions: ${newestFirst(pkg).map(v => `${v.version}${v.published ? ` (${v.published.slice(0, 10)})` : ''}`).join(', ')}${installed ? ` · installed here: ${installed.version}` : ''}`) + '\n');
        out.write(p.gray(`Source: https://github.com/${version.repo}/tree/${version.commit}${version.path ? `/${version.path}` : ''}`) + '\n\n');
        if ('error' in prepared) { err.write(`codico: ${pkg.id} ${version.version} cannot be installed: ${prepared.error}\n`); return 1; }
        out.write(reviewText(prepared, p) + '\n');
        return 0;
    }

    if (action === 'install') {
        if (words.length !== 1) { throw new Error('codico marketplace install needs a package id, such as acme/react-kit (or acme/react-kit@1.2.0)'); }
        const { pkg, version } = findPackage(await registryPackages(source), words[0]);
        if (installer.lock().packages[pkg.id]?.version === version.version) { info.write(p.gray(`${pkg.id} ${version.version} is installed here already.`) + '\n'); return 0; }
        return installOne(installer, pkg, version, ctx, { yes, force, confirm });
    }

    if (action === 'update') {
        const lock = installer.lock();
        const named = words.map(word => packageRef(word).id);
        const missing = named.filter(id => !lock.packages[id]);
        if (missing.length) { throw new Error(`not installed here: ${missing.join(', ')}`); }
        const all = await registryPackages(source, true);
        const pending = updates(lock, all).filter(update => !named.length || named.includes(update.id));
        if (!pending.length) { info.write(p.gray(named.length ? 'Already up to date.' : 'Every installed package is up to date.') + '\n'); return 0; }
        let code = 0;
        for (const update of pending) {
            const pkg = all.find(candidate => candidate.id === update.id)!;
            info.write(p.bold(`${update.id}: ${update.from} → ${update.to}`) + '\n');
            code = Math.max(code, await installOne(installer, pkg, latestVersion(pkg)!, ctx, { yes, force, confirm }));
        }
        return code;
    }

    if (action === 'remove' || action === 'uninstall') {
        if (words.length !== 1) { throw new Error('codico marketplace remove needs the id of an installed package'); }
        const id = packageRef(words[0]).id;
        const lock = installer.lock();
        const entry = lock.packages[id];
        const here = Object.keys(lock.packages);
        if (!entry) { throw new Error(`${id} is not installed here${here.length ? ` (installed: ${here.join(', ')})` : ''}`); }
        info.write(`Removing ${p.bold(`${id} ${entry.version}`)} ${removalText(entry)}\n`);
        if (!yes) {
            if (!ctx.interactive || !confirm) { throw new Error('removing a package changes this project: add --yes to do it without asking'); }
            const go = await confirm(`Remove ${id} ${entry.version}?`, [
                { value: 'remove', label: 'Remove it', hint: 'files you changed are kept' },
                { value: 'no', label: 'Cancel', hint: 'nothing changes' },
            ]);
            if (go !== 'remove') { info.write(p.gray('Nothing was removed.') + '\n'); return 0; }
        }
        const { kept } = installer.uninstall(id);
        if (ctx.json) { out.write(JSON.stringify({ removed: id, version: entry.version, kept }) + '\n'); return 0; }
        out.write(`${p.green('✓')} Removed ${id}.${kept.length ? ` Kept because you changed them: ${kept.join(', ')}.` : ''}\n`);
        return 0;
    }

    throw new Error(USAGE);
}

/** The packages installed here, with the newer versions the registry has (when it can be read). */
async function listInstalled(lock: Lock, source: MarketplaceSource, ctx: CommandContext): Promise<number> {
    const { p, out, err } = ctx;
    const entries = Object.entries(lock.packages);
    let pending: ReturnType<typeof updates> = [];
    let unread: string | undefined;
    if (entries.length) { try { pending = updates(lock, await registryPackages(source)); } catch (error) { unread = (error as Error).message; } }
    if (ctx.json) {
        out.write(JSON.stringify(entries.map(([id, entry]) => ({ id, version: entry.version, commit: entry.commit, installedAt: entry.installedAt,
            files: entry.files.map(file => file.path), mcpServers: entry.mcpServers, hooks: entry.hooks.length, update: pending.find(update => update.id === id)?.to ?? null })), null, 2) + '\n');
        return 0;
    }
    if (!entries.length) { out.write(p.gray('No marketplace packages are installed here. See what there is: codico marketplace') + '\n'); return 0; }
    for (const [id, entry] of entries) {
        const update = pending.find(candidate => candidate.id === id);
        const parts = [plural(entry.files.length, 'file'), ...(entry.mcpServers.length ? [`MCP: ${entry.mcpServers.join(', ')}`] : []), ...(entry.hooks.length ? [plural(entry.hooks.length, 'hook')] : []), `installed ${entry.installedAt.slice(0, 10)}`];
        out.write(`${p.bold(id)} ${entry.version}${update ? p.yellow(` → ${update.to} available`) : ''}  ${p.gray(parts.join(' · '))}\n`);
    }
    if (unread) { err.write(p.yellow(`Updates were not looked for: ${unread}`) + '\n'); }
    else if (pending.length) { out.write(p.gray(`\ncodico marketplace update installs ${pending.length === 1 ? 'it after its review' : 'them, each after its review'}.`) + '\n'); }
    return 0;
}

/** Downloads and checks a version, shows the review, asks (unless --yes), installs. 0 installed or declined, 1 failed, 3 refused for its scan. */
async function installOne(installer: MarketplaceInstaller, pkg: RegistryPackage, version: RegistryVersion, ctx: CommandContext,
    how: { yes: boolean; force: boolean; confirm?: Confirm }): Promise<number> {
    const { p, out, err } = ctx;
    const info = ctx.json ? err : out;
    info.write(p.gray(`Checking ${pkg.id} ${version.version}…`) + '\n');
    const prepared = await installer.prepare(pkg, version);
    if ('error' in prepared) { err.write(`codico: ${pkg.id} was not installed: ${prepared.error}\n`); return 1; }
    info.write(reviewText(prepared, p) + '\n\n');
    if (prepared.sourceProblem) { err.write(`codico: ${pkg.id} was not installed: ${prepared.sourceProblem}.\n`); return 1; }
    const risky = prepared.scan.risk === 'high';
    if (how.yes) {
        if (risky && !how.force) { err.write(`codico: the security scan found dangerous patterns in ${pkg.id}, so it was not installed. Read the review above; --force installs it all the same.\n`); return 3; }
    } else {
        if (!ctx.interactive || !how.confirm) { throw new Error(`installing changes this project: read the review above, then add --yes to install without asking${risky ? ' (and --force: the scan found dangerous patterns)' : ''}`); }
        const go = await how.confirm(risky ? `The security scan found dangerous patterns in ${pkg.id} ${version.version}. Install it all the same?` : `Install ${pkg.id} ${version.version} into this project?`, risky
            ? [{ value: 'no', label: 'Cancel', hint: 'nothing is written' }, { value: 'install', label: 'Install it anyway', hint: 'you have read what the scan found' }]
            : [{ value: 'install', label: 'Install', hint: 'writes what is listed above' }, { value: 'no', label: 'Cancel', hint: 'nothing is written' }]);
        if (go !== 'install') { info.write(p.gray('Nothing was installed.') + '\n'); return 0; }
    }
    let kept: string[];
    try { ({ kept } = installer.install(prepared)); }
    catch (error) { err.write(`codico: ${pkg.id} could not be installed: ${(error as Error).message}\n`); return 1; }
    if (ctx.json) { out.write(JSON.stringify({ installed: pkg.id, version: version.version, ...(reviewJson(prepared).adds as object), kept }) + '\n'); return 0; }
    const [first, ...more] = installedLines(prepared, kept);
    out.write(`${p.green('✓')} ${first}\n${more.map(line => p.gray(`  ${line}`) + '\n').join('')}`);
    return 0;
}

// ── Updates, once a day ─────────────────────────────────────────────────────────

const DAY_MS = 24 * 3600 * 1000;

/**
 * For a project with packages installed, at most once a day: those with a newer version in the registry.
 * Nothing when it was looked at less than a day ago, or the registry cannot be read (offline: next time).
 */
export async function dailyUpdates(root: string, source: MarketplaceSource = marketplaceSource(), now = Date.now()): Promise<ReturnType<typeof updates>> {
    const lock = marketplaceInstaller(root, source).lock();
    if (!Object.keys(lock.packages).length) { return []; }
    const file = path.join(path.dirname(configFile()), 'marketplace-checked.json');
    let checked: Record<string, number> = {};
    try { checked = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, number>; } catch { /* the first time */ }
    if (now - (checked[root] ?? 0) < DAY_MS) { return []; }
    checked[root] = now;
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(checked, null, 2) + '\n'); } catch { /* looked at all the same */ }
    try { return updates(lock, await registryPackages(source)); } catch { return []; }
}

// ── For publishers ──────────────────────────────────────────────────────────────

const MARK = { danger: '⛔', warning: '⚠', info: '·' } as const;
const RISK = { high: 'HIGH RISK', medium: 'things to check', low: 'nothing found' } as const;

/** `codico package check [folder]`: is the package valid, what the scan finds, and its registry entry (on standard output). 1 not valid, 3 high risk. */
export async function packageCommand(args: string[], ctx: CommandContext): Promise<number> {
    const { out, err } = ctx;
    const [action, folder, ...extra] = args;
    if (action !== 'check' || extra.length) { throw new Error('usage: codico package check [folder] [--json]'); }
    const result = checkPackage(path.resolve(ctx.cwd, folder ?? '.'));
    if (ctx.json) { out.write(JSON.stringify(result, null, 2) + '\n'); }
    else {
        for (const problem of result.problems) { err.write(`✗ ${problem}\n`); }
        for (const warning of result.warnings) { err.write(`⚠ ${warning}\n`); }
        if (result.scan) {
            err.write(`\nScan: ${RISK[result.scan.risk]}\n`);
            for (const finding of result.scan.findings) { err.write(`  ${MARK[finding.severity]} ${finding.file}${finding.line ? `:${finding.line}` : ''} — ${finding.text}\n`); }
        }
        if (result.entry) { err.write('\nRegistry entry (add it to index.json in a pull request to the registry):\n'); out.write(JSON.stringify(result.entry, null, 2) + '\n'); }
    }
    return result.problems.length ? 1 : result.scan?.risk === 'high' ? 3 : 0;
}

/** `codico registry verify <index.json> [id…]`: each package's latest version checked against its commit. 1 a problem, 3 high risk. */
export async function registryCommand(args: string[], ctx: CommandContext, fetch: (url: string) => Promise<Buffer> = download): Promise<number> {
    const { out, err } = ctx;
    const [action, file, ...only] = args;
    if (action !== 'verify' || !file) { throw new Error('usage: codico registry verify <index.json> [<package id>…] [--json]'); }
    const { results, problems } = await verifyRegistry(fs.readFileSync(path.resolve(ctx.cwd, file), 'utf8'), fetch, only, marketplaceSource().archiveUrl);
    if (ctx.json) { out.write(JSON.stringify({ results, problems }, null, 2) + '\n'); }
    else {
        for (const problem of problems) { err.write(`✗ ${problem}\n`); }
        for (const result of results) {
            err.write(`${result.ok ? '✓' : '✗'} ${result.id} ${result.version}${result.risk ? ` (scan: ${result.risk})` : ''}\n`);
            for (const problem of result.problems) { err.write(`    ✗ ${problem}\n`); }
            for (const finding of (result.findings ?? []).filter(f => f.severity !== 'info')) { err.write(`    ${MARK[finding.severity]} ${finding.file}${finding.line ? `:${finding.line}` : ''} — ${finding.text}\n`); }
        }
    }
    return problems.length || results.some(result => !result.ok) ? 1 : results.some(result => result.risk === 'high') ? 3 : 0;
}
