import type { CommandContext } from './context';
import { loadPolicy, permissionFile, updatePolicy, type PermissionKind } from '../risk';

export const PERMISSIONS_HELP = `codico permissions list | path
codico permissions check <kind> <target>
codico permissions [remove] <allow|ask|deny> <kind> <pattern>

  command  "npm test" or "git push *"
  edit     src/file.ts or "src/**"
  mcp      server/tool or "server/*"
  domain   example.com or "*.example.com" (allow or deny)

Deny wins over ask, then allow. High risk requires an exact allow.
The first allowed domain enables an allowlist. Check never runs a tool.
Use --json for structured output and --cwd <folder> to select a workspace.
`;

export function permissionsCommand(args: string[], ctx: CommandContext): number {
    const { cwd, json, out } = ctx;
    const [action = 'list', kind, target] = args;
    const print = (value: unknown, text: string) => out.write((json ? JSON.stringify(value) : text) + '\n');
    if (action === 'path' && args.length === 1) {
        const file = permissionFile(cwd);
        print({ file }, file);
    } else if (action === 'check' && args.length === 3) {
        const result = loadPolicy(cwd).check(kind as PermissionKind, target);
        print(result, result.decision + ' · ' + result.risk + ' risk · ' + result.reason);
    } else {
        const remove = action === 'remove';
        const [effect, type, pattern] = args.slice(remove ? 1 : 0);
        const { rules } = action === 'list' && args.length <= 1 ? loadPolicy(cwd)
            : args.length === (remove ? 4 : 3) ? updatePolicy(cwd, effect, type, pattern, remove)
            : (() => { throw new Error(PERMISSIONS_HELP); })();
        print({ rules }, rules.map(r => [r.effect, r.kind, r.pattern].join(' ')).join('\n') || 'No permission rules.');
    }
    return 0;
}
