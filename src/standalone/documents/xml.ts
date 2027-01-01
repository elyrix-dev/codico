/** A walk through XML, in one pass: what Office files need, and nothing that follows references (no DTD, no entities but the usual). */

export interface XmlWalk {
    /** `name` without its prefix; `attribute` reads one by its name without prefix, or with any prefix (`r:id`, which is not `id`). */
    open?(name: string, attribute: (name: string) => string | undefined): void;
    close?(name: string): void;
    text?(text: string): void;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(text: string): string {
    return text.includes('&') ? text.replace(/&(?:#(\d{1,7})|#x([\da-fA-F]{1,6})|(\w{2,4}));/g, (whole, decimal?: string, hex?: string, name?: string) => {
        if (name) { return ENTITIES[name] ?? whole; }
        const code = decimal ? Number(decimal) : parseInt(hex!, 16);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }) : text;
}

const local = (name: string): string => name.slice(name.indexOf(':') + 1);

export function walkXml(xml: string, walk: XmlWalk): void {
    for (let at = 0; at < xml.length;) {
        const tag = xml.indexOf('<', at);
        if (tag !== at) { walk.text?.(decodeEntities(xml.slice(at, tag < 0 ? undefined : tag))); }
        if (tag < 0) { return; }
        if (xml.startsWith('<!--', tag)) { at = after(xml, '-->', tag); continue; }
        if (xml.startsWith('<![CDATA[', tag)) { at = after(xml, ']]>', tag); walk.text?.(xml.slice(tag + 9, at - 3)); continue; }
        // Its end, past the quoted values (which may hold a >)
        let end = tag + 1;
        for (let quote = ''; end < xml.length; end++) {
            const char = xml[end];
            if (quote) { if (char === quote) { quote = ''; } }
            else if (char === '"' || char === "'") { quote = char; }
            else if (char === '>') { break; }
        }
        at = end + 1;
        if (xml[tag + 1] === '?' || xml[tag + 1] === '!') { continue; }
        if (xml[tag + 1] === '/') { walk.close?.(local(xml.slice(tag + 2, end).trim())); continue; }
        const alone = xml[end - 1] === '/';
        const inner = xml.slice(tag + 1, alone ? end - 1 : end);
        const space = inner.search(/\s/);
        const name = local(space < 0 ? inner : inner.slice(0, space));
        walk.open?.(name, wanted => {
            if (space < 0) { return undefined; }
            for (const found of inner.slice(space).matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
                if (wanted.includes(':') ? found[1].includes(':') && local(found[1]) === local(wanted) : local(found[1]) === wanted) { return decodeEntities(found[2] ?? found[3]); }
            }
            return undefined;
        });
        if (alone) { walk.close?.(name); }
    }
}

const after = (xml: string, mark: string, from: number): number => { const at = xml.indexOf(mark, from); return at < 0 ? xml.length : at + mark.length; };
