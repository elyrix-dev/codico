/**
 * The programs that read and act on other applications' windows through each system's accessibility
 * interface: AT-SPI on Linux (Python with GObject), System Events on macOS (JavaScript for Automation),
 * UI Automation on Windows (PowerShell). Each takes one request, as base64 JSON in its first argument,
 * and prints one JSON answer. Elements are found by their path from the window (child indices), which
 * desktop.ts gets from `read` before it acts.
 *
 *   { op: 'windows' }                          → [{ id, app, title, pid, role }]
 *   { op: 'read', window, limit }              → { elements: [{ path, role, name, value?, states, actions }], more, covered? }
 *   { op: 'act', window, path, action, text? } → { ok, element? } or { error, detail }
 *     action: click, right_click, double_click, type, focus, toggle, or scroll (text: where to; path '': the window)
 *   { op: 'arrange', window, to }              → { ok } or { error, detail }: front, minimize, maximize, restore, close, left, right, 800x600
 *   { op: 'picture', window, most }            → { ok, data, type, width, height, of } (Windows): the window, no wider nor higher than most
 *   { op: 'under', window, x, y }              → { role, name }: what is at a point, in parts of the window's width and height
 *   { op: 'point', window, kind, x, y, toX, toY, to, text, of } → { ok }: a mouse step there, if the window still has the size \`of\`
 *   { op: 'keys', window, path, keys }         → { ok, element? } or { error, detail }: keys is [{ key, modifiers }]
 *     (desktop.ts parseKeys), pressed once the window is in front, and not at all when it cannot be brought there
 */

/** Linux: AT-SPI, which also works under Wayland. */
export const LINUX_BRIDGE = String.raw`
import sys, json, base64, time, warnings
warnings.filterwarnings('ignore')
def answer(value):
    sys.stdout.write(json.dumps(value))
    sys.stdout.flush()
    sys.exit(0)
try:
    import gi
    gi.require_version('Atspi', '2.0')
    from gi.repository import Atspi
except Exception as error:
    answer({'error': 'unavailable', 'detail': 'the accessibility library (python3-gi with AT-SPI) is not installed: ' + str(error)})
request = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
desktop = Atspi.get_desktop(0)
WINDOW_ROLES = ('frame', 'window', 'dialog', 'alert', 'file chooser')
STATES = [('focused', Atspi.StateType.FOCUSED, True), ('checked', Atspi.StateType.CHECKED, True),
          ('selected', Atspi.StateType.SELECTED, True), ('editable', Atspi.StateType.EDITABLE, True), ('expanded', Atspi.StateType.EXPANDED, True),
          ('hidden', Atspi.StateType.SHOWING, False)]

def windows():
    found = []
    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        if app is None:
            continue
        try:
            pid = app.get_process_id()
        except Exception:
            pid = 0
        for j in range(app.get_child_count()):
            node = app.get_child_at_index(j)
            if node is None or node.get_role_name() not in WINDOW_ROLES:
                continue
            found.append({'id': '%d:%d:%d' % (pid, i, j), 'app': app.get_name() or '', 'title': node.get_name() or '', 'pid': pid, 'role': node.get_role_name(), 'node': node})
    return found

def window_of(id):
    for item in windows():
        if item['id'] == id:
            return item['node']
    answer({'error': 'gone', 'detail': 'the window is not open any more'})

def text_of(node):
    # Through the interface classes: on the accessible itself, get_text is another method.
    try:
        if node.get_text_iface() is not None:
            return Atspi.Text.get_text(node, 0, Atspi.Text.get_character_count(node))
    except Exception:
        pass
    try:
        if node.get_value_iface() is not None:
            return str(Atspi.Value.get_current_value(node))
    except Exception:
        pass
    return None

def actions_of(node):
    try:
        action = node.get_action_iface()
        return [action.get_action_name(k) for k in range(action.get_n_actions())] if action is not None else []
    except Exception:
        return []

def describe(node, path):
    states = node.get_state_set()
    # GTK 4 says "sensitive" where others say "enabled".
    usable = states.contains(Atspi.StateType.ENABLED) or states.contains(Atspi.StateType.SENSITIVE)
    item = {'path': path, 'role': node.get_role_name(), 'name': node.get_name() or '',
            'states': ([] if usable else ['disabled']) + [name for name, state, present in STATES if states.contains(state) == present], 'actions': actions_of(node)}
    if node.get_editable_text_iface() is not None:
        item['actions'] = item['actions'] + ['type']
    value = text_of(node)
    if value is not None and value != item['name']:
        item['value'] = value[:500]
    return item

def read(window, limit):
    elements = []
    more = [0]
    def walk(node, path, depth):
        if depth > 40:
            return
        for i in range(node.get_child_count()):
            child = node.get_child_at_index(i)
            if child is None:
                continue
            here = path + [i]
            if len(elements) >= limit:
                more[0] += 1
            else:
                elements.append(describe(child, '/'.join(map(str, here))))
            walk(child, here, depth + 1)
    walk(window, [], 0)
    return {'elements': elements, 'more': more[0]}

def at(window, path):
    node = window
    for part in [int(p) for p in path.split('/') if p != '']:
        node = node.get_child_at_index(part) if part < node.get_child_count() else None
        if node is None:
            answer({'error': 'gone', 'detail': 'nothing is at ' + path + ' any more: read the window again'})
    return node

def act(window, path, kind, text):
    node = at(window, path)
    if kind == 'type':
        editable = node.get_editable_text_iface()
        if editable is None:
            answer({'error': 'refused', 'detail': 'it is not a field one can type in'})
        editable.set_text_contents(text)
    elif kind == 'focus':
        component = node.get_component_iface()
        if component is None or not component.grab_focus():
            answer({'error': 'refused', 'detail': 'it cannot take the focus'})
    elif kind == 'scroll':
        component = node.get_component_iface()
        if text or not path or component is None or not component.scroll_to(Atspi.ScrollType.ANYWHERE):
            answer({'error': 'refused', 'detail': 'on Linux only an element can be scrolled to: name it without to, or press pagedown with key'})
    else:
        names = actions_of(node)
        wanted = ['toggle', 'click', 'press', 'activate'] if kind == 'toggle' else ['showcontextmenu', 'showmenu', 'menu', 'popup'] if kind == 'right_click' else ['activate', 'open'] if kind == 'double_click' else ['click', 'press', 'activate', 'jump', 'open', 'toggle', 'select']
        chosen = next((names.index(name) for name in wanted if name in names), None)
        if chosen is None:
            answer({'error': 'refused', 'detail': 'it has no action to ' + kind + ' it' + (' (its actions: ' + ', '.join(names) + ')' if names else '')})
        node.get_action_iface().do_action(chosen)
    time.sleep(0.3)
    return {'ok': True, 'element': describe(node, path)}

KEYSYMS = {'enter': 0xff0d, 'tab': 0xff09, 'escape': 0xff1b, 'space': 0x20, 'backspace': 0xff08, 'delete': 0xffff, 'up': 0xff52, 'down': 0xff54,
           'left': 0xff51, 'right': 0xff53, 'home': 0xff50, 'end': 0xff57, 'pageup': 0xff55, 'pagedown': 0xff56}
MODIFIER_MASKS = {'shift': 1, 'ctrl': 4, 'alt': 8, 'meta': 64}

def press_keys(window, path, presses):
    target = at(window, path) if path else window
    component = target.get_component_iface()
    if component is not None:
        component.grab_focus()
    time.sleep(0.2)
    # Keys go to the window in front: this one, or none at all
    if not window.get_state_set().contains(Atspi.StateType.ACTIVE):
        answer({'error': 'refused', 'detail': 'the window could not be brought to the front: click on it, then try again'})
    for press in presses:
        key = press['key']
        sym = KEYSYMS.get(key) or (0xffbe + int(key[1:]) - 1 if len(key) > 1 and key[0] == 'f' and key[1:].isdigit() else ord(key))
        mask = sum(MODIFIER_MASKS[modifier] for modifier in press['modifiers'])
        if mask:
            Atspi.generate_keyboard_event(mask, None, Atspi.KeySynthType.LOCKMODIFIERS)
        done = Atspi.generate_keyboard_event(sym, None, Atspi.KeySynthType.SYM)
        if mask:
            Atspi.generate_keyboard_event(mask, None, Atspi.KeySynthType.UNLOCKMODIFIERS)
        if not done:
            answer({'error': 'refused', 'detail': 'this desktop does not let a program press keys (Wayland does not)'})
        time.sleep(0.06)
    time.sleep(0.3)
    result = {'ok': True}
    if path:
        result['element'] = describe(target, path)
    return result

op = request.get('op')
if op == 'windows':
    answer([{key: value for key, value in item.items() if key != 'node'} for item in windows()])
if op == 'arrange':
    answer({'error': 'refused', 'detail': 'on Linux a program cannot arrange the windows of others through the accessibility interface'})
if op == 'keys':
    answer(press_keys(window_of(request['window']), request.get('path', ''), request.get('keys', [])))
if op == 'read':
    answer(read(window_of(request['window']), int(request.get('limit', 300))))
if op == 'act':
    answer(act(window_of(request['window']), request['path'], request['action'], request.get('text', '')))
answer({'error': 'unknown', 'detail': 'unknown request ' + str(op)})
`;

/** macOS: System Events, which needs the Accessibility permission for the terminal. */
export const MAC_BRIDGE = String.raw`
function run(argv) {
    const decoded = $.NSString.alloc.initWithDataEncoding($.NSData.alloc.initWithBase64EncodedStringOptions(argv[0], 0), $.NSUTF8StringEncoding).js;
    const request = JSON.parse(decoded);
    const events = Application('System Events');
    const safe = (read, fallback) => { try { const value = read(); return value === null || value === undefined ? fallback : value; } catch (error) { return fallback; } };
    const role = element => String(safe(() => element.role(), 'AXUnknown')).replace(/^AX/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
    const windows = () => {
        const found = [];
        for (const process of events.applicationProcesses.whose({ backgroundOnly: false })()) {
            const pid = safe(() => process.unixId(), 0);
            safe(() => process.windows(), []).forEach((window, index) => found.push({ id: pid + ':' + index, app: safe(() => process.name(), ''), title: safe(() => window.name(), ''), pid, role: 'window', node: window, process }));
        }
        return found;
    };
    const windowOf = id => { const found = windows().find(item => item.id === id); if (!found) { throw new Error('gone: the window is not open any more'); } return found.node; };
    const describe = (element, path) => {
        const name = safe(() => element.name(), '') || safe(() => element.description(), '') || safe(() => element.title(), '');
        const value = safe(() => element.value(), null);
        const actions = safe(() => element.actions().map(action => action.name()), []).map(action => ({ AXPress: 'click', AXConfirm: 'confirm', AXShowMenu: 'menu', AXIncrement: 'increment', AXDecrement: 'decrement' }[action] || action));
        const states = [];
        if (safe(() => element.enabled(), true) === false) { states.push('disabled'); }
        if (safe(() => element.focused(), false) === true) { states.push('focused'); }
        if (safe(() => element.selected(), false) === true) { states.push('selected'); }
        const item = { path, role: role(element), name: String(name || ''), states, actions };
        if (/text field|text area|combo box/.test(item.role)) { item.actions.push('type'); }
        if (value !== null && typeof value !== 'object' && String(value) !== item.name) { item.value = String(value).slice(0, 500); }
        return item;
    };
    try {
        if (request.op === 'windows') { return JSON.stringify(windows().map(({ node, process, ...rest }) => rest)); }
        if (request.op === 'keys') {
            // Keys go to the application in front: this window's, raised first, or none at all
            const found = windows().find(item => item.id === request.window);
            if (!found) { throw new Error('gone: the window is not open any more'); }
            found.process.frontmost = true;
            safe(() => found.node.actions.byName('AXRaise').perform(), null);
            delay(0.2);
            if (!safe(() => found.process.frontmost(), false)) { return JSON.stringify({ error: 'refused', detail: 'the window could not be brought to the front: click on it, then try again' }); }
            let element = null;
            if (request.path) {
                element = found.node.entireContents()[Number(request.path)];
                if (!element) { return JSON.stringify({ error: 'gone', detail: 'nothing is at ' + request.path + ' any more: read the window again' }); }
                element.focused = true;
            }
            const codes = { enter: 36, tab: 48, space: 49, backspace: 51, escape: 53, delete: 117, home: 115, end: 119, pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126,
                f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111 };
            const held = { ctrl: 'control down', shift: 'shift down', alt: 'option down', meta: 'command down' };
            for (const press of request.keys) {
                const using = press.modifiers.map(modifier => held[modifier]);
                if (codes[press.key] !== undefined) { events.keyCode(codes[press.key], { using }); } else { events.keystroke(press.key, { using }); }
                delay(0.06);
            }
            delay(0.3);
            return JSON.stringify(element ? { ok: true, element: describe(element, request.path) } : { ok: true });
        }
        if (request.op === 'arrange') {
            const found = windows().find(item => item.id === request.window);
            if (!found) { throw new Error('gone: the window is not open any more'); }
            const window = found.node, attribute = name => window.attributes.byName(name);
            const size = /^(\d+)x(\d+)$/.exec(request.to);
            if (request.to === 'front') { found.process.frontmost = true; window.actions.byName('AXRaise').perform(); }
            else if (request.to === 'minimize') { attribute('AXMinimized').value = true; }
            else if (request.to === 'restore') { attribute('AXMinimized').value = false; }
            else if (request.to === 'close') { window.buttons.whose({ subrole: 'AXCloseButton' })[0].actions.byName('AXPress').perform(); }
            else if (size) { window.size = [Number(size[1]), Number(size[2])]; }
            else { const screen = Application('Finder').desktop.window.bounds(); const half = Math.floor(screen.width / 2); window.position = [request.to === 'right' ? half : 0, 25]; window.size = [request.to === 'maximize' ? screen.width : half, screen.height - 25]; }
            delay(0.3);
            return JSON.stringify({ ok: true });
        }
        const window = windowOf(request.window);
        const all = window.entireContents();
        if (request.op === 'read') {
            const limit = request.limit || 300;
            return JSON.stringify({ elements: all.slice(0, limit).map((element, index) => describe(element, String(index))), more: Math.max(0, all.length - limit) });
        }
        if (request.op === 'act') {
            const element = all[Number(request.path)];
            if (!element) { return JSON.stringify({ error: 'gone', detail: 'nothing is at ' + request.path + ' any more: read the window again' }); }
            if (request.action === 'type') { element.value = request.text || ''; }
            else if (['right_click', 'double_click', 'scroll'].includes(request.action)) {
                const wanted = { right_click: 'AXShowMenu', double_click: 'AXOpen', scroll: 'AXScrollToVisible' }[request.action];
                if (request.action === 'scroll' && request.text) { return JSON.stringify({ error: 'refused', detail: 'on macOS only an element can be scrolled to: name it without to, or press pagedown with key' }); }
                if (!safe(() => element.actions().map(action => action.name()), []).includes(wanted)) { return JSON.stringify({ error: 'refused', detail: 'it has no action for that' }); }
                element.actions.byName(wanted).perform();
            }
            else if (request.action === 'focus') { element.focused = true; }
            else {
                const names = safe(() => element.actions().map(action => action.name()), []);
                if (!names.includes('AXPress')) { return JSON.stringify({ error: 'refused', detail: 'it has no action to ' + request.action + ' it' + (names.length ? ' (its actions: ' + names.join(', ') + ')' : '') }); }
                element.actions.byName('AXPress').perform();
            }
            delay(0.3);
            return JSON.stringify({ ok: true, element: describe(element, request.path) });
        }
        return JSON.stringify({ error: 'unknown', detail: 'unknown request ' + request.op });
    } catch (error) {
        const text = String(error && error.message || error);
        if (/-1719|-25211|assistive access|not allowed/i.test(text)) { return JSON.stringify({ error: 'permission', detail: text }); }
        return JSON.stringify({ error: /^gone/.test(text) ? 'gone' : 'failed', detail: text.replace(/^gone: /, '') });
    }
}
`;

/**
 * Windows: looks 30 times a second whether the stop keys are all down, in any window, and says so once each time they are
 * (watchStopKey). It ends when Codico's process does. The loop is compiled: in PowerShell itself it would cost far more.
 */
export const WINDOWS_STOP_WATCHER = String.raw`
param([int]$Parent, [string]$Keys)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
public static class CodicoStop {
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    public static void Watch(int parent, int[] keys) {
        Process owner;
        try { owner = Process.GetProcessById(parent); } catch { return; }
        Console.Out.WriteLine("ready"); Console.Out.Flush();
        bool held = false;
        for (int round = 0; ; round++) {
            bool down = Array.TrueForAll(keys, key => (GetAsyncKeyState(key) & 0x8000) != 0);
            if (down && !held) { Console.Out.WriteLine("stop"); Console.Out.Flush(); }
            held = down;
            if (round % 30 == 0 && owner.HasExited) { return; }
            Thread.Sleep(33);
        }
    }
}
'@
[CodicoStop]::Watch($Parent, [int[]]($Keys -split ','))
`;

/**
 * Windows: UI Automation. One result is written at the end (exit inside a function does not end a script
 * run this way), lists stay lists (-InputObject), and what goes wrong is thrown and answered once.
 */
export const WINDOWS_BRIDGE = String.raw`
param([string]$Encoded)
$ErrorActionPreference = 'Stop'
# The answer in UTF-8, without a byte order mark: PowerShell writes in the console's old code page (IBM850 for French),
# where Réduire became R?duire and names no longer matched
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
function Fail($kind, $detail) { throw [System.InvalidOperationException]::new("$($kind): $detail") }
function Children($element) {
    $list = New-Object System.Collections.ArrayList
    $child = $Walker.GetFirstChild($element)
    while ($null -ne $child) { [void]$list.Add($child); $child = $Walker.GetNextSibling($child) }
    Write-Output -NoEnumerate $list
}
function AllWindows {
    $found = New-Object System.Collections.ArrayList
    $index = 0
    foreach ($window in (Children ([System.Windows.Automation.AutomationElement]::RootElement))) {
        $current = $window.Current
        if ($current.Name) {
            $app = $ProcessNames[$current.ProcessId]
            if ($null -eq $app) {
                $app = ''
                try { $app = (Get-Process -Id $current.ProcessId -ErrorAction Stop).ProcessName } catch { }
                $ProcessNames[$current.ProcessId] = $app
            }
            # Its handle, which it keeps while it is open: its place in the list changes as other windows come in front
            $handle = $current.NativeWindowHandle
            $id = if ($handle) { "$($current.ProcessId):$handle" } else { "$($current.ProcessId):i$index" }
            [void]$found.Add([pscustomobject]@{ id = $id; app = $app; title = [string]$current.Name; pid = [int]$current.ProcessId; role = [string]$current.LocalizedControlType; node = $window })
        }
        $index++
    }
    Write-Output -NoEnumerate $found
}
function WindowOf($id) {
    foreach ($item in (AllWindows)) { if ($item.id -eq $id) { return $item.node } }
    Fail 'gone' 'the window is not open any more'
}
function Pattern($element, $pattern) { $found = $null; if ($element.TryGetCurrentPattern($pattern, [ref]$found)) { return $found }; return $null }
# What a read asks of each element, fetched for a whole window in one call ($live is false): asked one by one, a page of a
# thousand elements took seconds
function Found($element, $pattern, $live) { if ($live) { return Pattern $element $pattern }; $found = $null; if ($element.TryGetCachedPattern($pattern, [ref]$found)) { return $found }; return $null }
function Describe($element, $path, $live = $true) {
    $view = if ($live) { 'Current' } else { 'Cached' }
    $current = $element.$view
    $role = ($current.ControlType.ProgrammaticName -replace '^ControlType\.', '') -creplace '([a-z])([A-Z])', '$1 $2'
    $states = New-Object System.Collections.ArrayList
    $actions = New-Object System.Collections.ArrayList
    if (-not $current.IsEnabled) { [void]$states.Add('disabled') }
    if ($current.HasKeyboardFocus) { [void]$states.Add('focused') }
    if ($current.IsOffscreen) { [void]$states.Add('hidden') }
    if (Found $element ([System.Windows.Automation.InvokePattern]::Pattern) $live) { [void]$actions.Add('click') }
    $toggle = Found $element ([System.Windows.Automation.TogglePattern]::Pattern) $live
    if ($toggle) { [void]$actions.Add('toggle'); if ([string]$toggle.$view.ToggleState -eq 'On') { [void]$states.Add('checked') } }
    $select = Found $element ([System.Windows.Automation.SelectionItemPattern]::Pattern) $live
    if ($select) { [void]$actions.Add('select'); if ($select.$view.IsSelected) { [void]$states.Add('selected') } }
    $value = Found $element ([System.Windows.Automation.ValuePattern]::Pattern) $live
    if ($value -and -not $value.$view.IsReadOnly) { [void]$actions.Add('type') }
    $item = [ordered]@{ path = $path; role = $role.ToLower(); name = [string]$current.Name; states = @($states); actions = @($actions) }
    # What a password field holds is never told
    if ($current.IsPassword) { [void]$states.Add('password'); $item.states = @($states) }
    elseif ($value) {
        $text = [string]$value.$view.Value
        if ($text -ne $item.name) { $item.value = $text.Substring(0, [Math]::Min(500, $text.Length)) }
    }
    return $item
}
function ReadCache {
    $cache = New-Object System.Windows.Automation.CacheRequest
    $cache.TreeScope = [System.Windows.Automation.TreeScope]::Subtree
    $cache.TreeFilter = [System.Windows.Automation.Automation]::ControlViewCondition
    $of = [System.Windows.Automation.AutomationElement]
    foreach ($property in $of::NameProperty, $of::ControlTypeProperty, $of::IsEnabledProperty, $of::HasKeyboardFocusProperty, $of::IsOffscreenProperty, $of::IsPasswordProperty,
        [System.Windows.Automation.ValuePattern]::ValueProperty, [System.Windows.Automation.ValuePattern]::IsReadOnlyProperty, [System.Windows.Automation.TogglePattern]::ToggleStateProperty,
        [System.Windows.Automation.SelectionItemPattern]::IsSelectedProperty) { $cache.Add($property) }
    foreach ($pattern in [System.Windows.Automation.InvokePattern]::Pattern, [System.Windows.Automation.TogglePattern]::Pattern, [System.Windows.Automation.SelectionItemPattern]::Pattern,
        [System.Windows.Automation.ValuePattern]::Pattern) { $cache.Add($pattern) }
    return $cache
}
function WalkWindow($window, $limit) {
    # A window that does not give all of it at once is read element by element
    try { $top = $window.GetUpdatedCache((ReadCache)) } catch { return (Walk $window $limit $true) }
    return (Walk $top $limit $false)
}
function Walk($window, $limit, $live) {
    $elements = New-Object System.Collections.ArrayList
    $more = 0
    $document = $false
    $stack = New-Object System.Collections.Stack
    $stack.Push(@($window, '', 0))
    while ($stack.Count -gt 0) {
        $entry = $stack.Pop()
        if ($entry[1]) {
            $type = if ($live) { $entry[0].Current.ControlType } else { $entry[0].Cached.ControlType }
            if ($type -eq [System.Windows.Automation.ControlType]::Document) { $document = $true }
            if ($elements.Count -ge $limit) { $more++ } else { [void]$elements.Add((Describe $entry[0] $entry[1] $live)) }
        }
        if ($entry[2] -gt 40) { continue }
        $children = if ($live) { Children $entry[0] } else { $entry[0].CachedChildren }
        if ($null -eq $children) { continue }
        for ($i = $children.Count - 1; $i -ge 0; $i--) {
            $path = if ($entry[1]) { "$($entry[1])/$i" } else { "$i" }
            $stack.Push(@($children[$i], $path, $entry[2] + 1))
        }
    }
    return @{ elements = @($elements); more = $more; document = $document }
}
function Chromium($window) { return ([string]$window.Current.ClassName) -like 'Chrome_WidgetWin*' }
function ReadWindow($window, $limit) {
    # Chrome, Edge and the apps made with Electron build what their page holds once asked: the first walk of their
    # window finds their own bar and tabs only, and there is a document half a second later. Covered by other windows,
    # they draw nothing and never build it, until they come to the front: that is said, as it takes the keyboard.
    $until = (Get-Date).AddSeconds(6)
    while ($true) {
        $read = WalkWindow $window $limit
        if (-not (Chromium $window) -or $read.document) { return @{ elements = $read.elements; more = $read.more } }
        AddNative
        $covered = [CodicoDesktop.Native]::Covered([IntPtr]$window.Current.NativeWindowHandle)
        if ($covered -or (Get-Date) -ge $until) { return @{ elements = $read.elements; more = $read.more; covered = $covered } }
        Start-Sleep -Milliseconds 400
    }
}
function At($window, $path) {
    $element = $window
    foreach ($part in ($path -split '/')) {
        if ($part -eq '') { continue }
        $children = Children $element
        if ([int]$part -ge $children.Count) { Fail 'gone' "nothing is at $path any more: read the window again" }
        $element = $children[[int]$part]
    }
    return $element
}
# The mouse, for what the accessibility interface has no action for: where the element is, in the window in front, if nothing covers it
function Mouse($window, $element, $right, $times) {
    AddNative
    $item = Pattern $element ([System.Windows.Automation.ScrollItemPattern]::Pattern)
    if ($item -and $element.Current.IsOffscreen) { try { $item.ScrollIntoView(); Start-Sleep -Milliseconds 200 } catch { } }
    $handle = [IntPtr]$window.Current.NativeWindowHandle
    if (-not [CodicoDesktop.Native]::Bring($handle)) { Fail 'refused' 'the window could not be brought to the front' }
    # In the units of the program itself: where the screen is scaled and the program is not, Windows mixes the two for the
    # rows of a list, and each row down is further off
    $before = [CodicoDesktop.Native]::UnitsOf($handle)
    try {
        $box = $element.Current.BoundingRectangle
        if ($box.IsEmpty -or $box.Width -lt 1 -or $box.Height -lt 1) { Fail 'refused' 'it is not on the screen' }
        $x = [int][Math]::Floor($box.X + $box.Width / 2); $y = [int][Math]::Floor($box.Y + $box.Height / 2)
        # What is there must be the element, something in it, or what it is in (its text in a button): not its neighbour
        Add-Type -AssemblyName WindowsBase
        $there = $null
        try { $there = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point $x, $y)) } catch { }
        if ($there -and -not (Within $there $element) -and -not (Within $element $there)) { Fail 'refused' "the $(($there.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '').ToLower()) ""$($there.Current.Name)"" is where it should be" }
        $wrong = [CodicoDesktop.Native]::Click($handle, $x, $y, $right, $times)
        if ($wrong) { Fail 'refused' $wrong }
    } finally { [CodicoDesktop.Native]::Units($before) }
}
function Within($one, $other) {
    for ($at = $one; $at; $at = $Walker.GetParent($at)) { if ([System.Windows.Automation.Automation]::Compare($at, $other)) { return $true } }
    return $false
}
# What scrolls: the element or what it is in, else the largest part of the window that does
function Scroller($window, $element, $across) {
    $property = if ($across) { [System.Windows.Automation.ScrollPattern]::HorizontallyScrollableProperty } else { [System.Windows.Automation.ScrollPattern]::VerticallyScrollableProperty }
    for ($one = $element; $one; $one = $Walker.GetParent($one)) {
        if ($one.GetCurrentPropertyValue($property) -eq $true) { return (Pattern $one ([System.Windows.Automation.ScrollPattern]::Pattern)) }
        if ([System.Windows.Automation.Automation]::Compare($one, $window)) { break }
    }
    $largest = $null; $area = 0
    foreach ($one in $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition $property, $true))) {
        $box = $one.Current.BoundingRectangle
        if (-not $box.IsEmpty -and $box.Width * $box.Height -gt $area) { $largest = $one; $area = $box.Width * $box.Height }
    }
    if ($largest) { return (Pattern $largest ([System.Windows.Automation.ScrollPattern]::Pattern)) }
    Fail 'refused' 'nothing in it scrolls that way'
}
function Scroll($window, $path, $to) {
    $element = if ($path) { At $window $path } else { $window }
    if (-not $to) {
        $item = Pattern $element ([System.Windows.Automation.ScrollItemPattern]::Pattern)
        if (-not $item) { Fail 'refused' 'it cannot be scrolled to' }
        $item.ScrollIntoView(); Start-Sleep -Milliseconds 300
        return [ordered]@{ ok = $true }
    }
    $across = $to -in 'left', 'right'
    $scroll = Scroller $window $element $across
    $none = [System.Windows.Automation.ScrollPattern]::NoScroll
    switch ($to) {
        'up' { $scroll.ScrollVertical([System.Windows.Automation.ScrollAmount]::LargeDecrement) }
        'down' { $scroll.ScrollVertical([System.Windows.Automation.ScrollAmount]::LargeIncrement) }
        'left' { $scroll.ScrollHorizontal([System.Windows.Automation.ScrollAmount]::LargeDecrement) }
        'right' { $scroll.ScrollHorizontal([System.Windows.Automation.ScrollAmount]::LargeIncrement) }
        'top' { $scroll.SetScrollPercent($none, 0) }
        'bottom' { $scroll.SetScrollPercent($none, 100) }
    }
    Start-Sleep -Milliseconds 300
    $at = if ($across) { $scroll.Current.HorizontalScrollPercent } else { $scroll.Current.VerticalScrollPercent }
    return [ordered]@{ ok = $true; at = [int][Math]::Round($at) }
}
function Arrange($window, $to) {
    AddNative
    $handle = [IntPtr]$window.Current.NativeWindowHandle
    if ($to -eq 'front') { if (-not [CodicoDesktop.Native]::Bring($handle)) { Fail 'refused' 'Windows keeps another window in front' }; return [ordered]@{ ok = $true } }
    if ($to -eq 'close') {
        $state = Pattern $window ([System.Windows.Automation.WindowPattern]::Pattern)
        if (-not $state) { Fail 'refused' 'this window cannot be closed this way' }
        $state.Close(); Start-Sleep -Milliseconds 400
        return [ordered]@{ ok = $true }
    }
    # Not through the accessibility interface, whose resize leaves the windows of some programs hidden
    $width = 0; $height = 0
    if ($to -match '^(\d+)x(\d+)$') { $width = [int]$Matches[1]; $height = [int]$Matches[2] }
    $wrong = [CodicoDesktop.Native]::Place($handle, $to, $width, $height)
    if ($wrong) { Fail 'refused' $wrong }
    Start-Sleep -Milliseconds 300
    return [ordered]@{ ok = $true }
}
function Act($window, $path, $action, $text) {
    if ($action -eq 'scroll') { return (Scroll $window $path $text) }
    $element = At $window $path
    switch ($action) {
        'right_click' { Mouse $window $element $true 1 }
        'double_click' { Mouse $window $element $false 2 }
        'type' { $value = Pattern $element ([System.Windows.Automation.ValuePattern]::Pattern); if (-not $value) { Fail 'refused' 'it is not a field one can type in' }; $value.SetValue([string]$text) }
        'focus' { $element.SetFocus() }
        'toggle' {
            $toggle = Pattern $element ([System.Windows.Automation.TogglePattern]::Pattern)
            if ($toggle) { $toggle.Toggle() } else { $invoke = Pattern $element ([System.Windows.Automation.InvokePattern]::Pattern); if (-not $invoke) { Fail 'refused' 'it has no action to toggle it' }; $invoke.Invoke() }
        }
        default {
            $invoke = Pattern $element ([System.Windows.Automation.InvokePattern]::Pattern)
            $select = Pattern $element ([System.Windows.Automation.SelectionItemPattern]::Pattern)
            $toggle = Pattern $element ([System.Windows.Automation.TogglePattern]::Pattern)
            if ($invoke) { $invoke.Invoke() } elseif ($select) { $select.Select() } elseif ($toggle) { $toggle.Toggle() } else { Mouse $window $element $false 1 }
        }
    }
    Start-Sleep -Milliseconds 300
    return [ordered]@{ ok = $true; element = (Describe $element $path) }
}
function AddNative {
    # Once in a session: the type cannot be added twice
    if (-not ('CodicoDesktop.Native' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
namespace CodicoDesktop {
    public static class Native {
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint kind);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr window);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int how);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr process);
        [DllImport("user32.dll")] static extern bool AttachThreadInput(uint one, uint other, bool attach);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [StructLayout(LayoutKind.Sequential)] struct Point { public int X; public int Y; }
        [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point at);
        [DllImport("user32.dll")] static extern bool GetCursorPos(out Point at);
        [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] static extern void mouse_event(uint what, uint x, uint y, uint data, IntPtr extra);
        [DllImport("user32.dll")] static extern int GetSystemMetrics(int what);
        // INPUT, for the mouse (its kind is 0)
        [StructLayout(LayoutKind.Sequential)] struct Input { public uint Kind; public Mouse At; public uint What { set { At.Flags = value; } } }
        [StructLayout(LayoutKind.Sequential)] struct Mouse { public int X, Y; public uint Data, Flags, Time; public IntPtr Extra; }
        [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, Input[] inputs, int size);
        [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")] static extern IntPtr GetWindowDpiAwarenessContext(IntPtr window);
        // Clicks at a point of the screen that shows this window, then puts the pointer back. Null, or why it did not.
        public static string Click(IntPtr window, int x, int y, bool right, int times) {
            Point at = new Point(); at.X = x; at.Y = y;
            IntPtr top = GetAncestor(WindowFromPoint(at), 2);
            if (top != window && GetAncestor(top, 3) != window) { return "something else is over it, or it is outside the window"; }
            Point was; GetCursorPos(out was);
            // A mouse set for the left hand has its buttons the other way round
            bool second = right != (GetSystemMetrics(23) != 0);
            SetCursorPos(x, y); Thread.Sleep(40);
            // All at once, so that nothing comes between the two clicks of a double click
            Input[] clicks = new Input[times * 2];
            for (int i = 0; i < clicks.Length; i++) { clicks[i].What = i % 2 == 0 ? (second ? 8u : 2u) : (second ? 16u : 4u); }
            if (SendInput((uint)clicks.Length, clicks, Marshal.SizeOf(typeof(Input))) != clicks.Length) { SetCursorPos(was.X, was.Y); return "Windows did not take the click"; }
            Thread.Sleep(80); SetCursorPos(was.X, was.Y);
            return null;
        }
        // Whether nothing of a window can be seen: others are over all of it, or it is minimized
        public static bool Covered(IntPtr window) {
            if (IsIconic(window)) { return true; }
            IntPtr before = UnitsOf(window);
            try {
                int[] box = Where(window);
                for (int i = 1; i < 16; i++) { for (int j = 1; j < 16; j++) { if (Shows(window, box[0] + box[2] * i / 16, box[1] + box[3] * j / 16)) { return false; } } }
                return true;
            } finally { Units(before); }
        }
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Box box);
        [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr window, IntPtr into, uint how);
        // Where a window is: left, top, width, height
        public static int[] Where(IntPtr window) { Box box; GetWindowRect(window, out box); return new int[] { box.Left, box.Top, box.Right - box.Left, box.Bottom - box.Top }; }
        public static bool Minimized(IntPtr window) { return IsIconic(window); }
        // The window as it draws itself, whatever is over it (PW_RENDERFULLCONTENT)
        public static bool Print(IntPtr window, IntPtr into) { return PrintWindow(window, into, 2); }
        static bool Shows(IntPtr window, int x, int y) { Point at = new Point(); at.X = x; at.Y = y; IntPtr top = GetAncestor(WindowFromPoint(at), 2); return top == window || GetAncestor(top, 3) == window; }
        // Turns the wheel, or drags from a point to another. Null, or why it did not
        public static string Wheel(IntPtr window, int x, int y, int turns) {
            if (!Shows(window, x, y)) { return "something else is over it, or it is outside the window"; }
            Point was; GetCursorPos(out was); SetCursorPos(x, y); Thread.Sleep(40);
            mouse_event(0x800, 0, 0, unchecked((uint)(turns * 120)), IntPtr.Zero); Thread.Sleep(150); SetCursorPos(was.X, was.Y);
            return null;
        }
        public static string Drag(IntPtr window, int x, int y, int toX, int toY) {
            if (!Shows(window, x, y) || !Shows(window, toX, toY)) { return "something else is over it, or it is outside the window"; }
            bool swapped = GetSystemMetrics(23) != 0;
            Point was; GetCursorPos(out was); SetCursorPos(x, y); Thread.Sleep(60);
            mouse_event(swapped ? 8u : 2u, 0, 0, 0, IntPtr.Zero);
            try { for (int i = 1; i <= 15; i++) { Thread.Sleep(20); SetCursorPos(x + (toX - x) * i / 15, y + (toY - y) * i / 15); } Thread.Sleep(80); }
            finally { mouse_event(swapped ? 16u : 4u, 0, 0, 0, IntPtr.Zero); }
            Thread.Sleep(80); SetCursorPos(was.X, was.Y);
            return null;
        }
        [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr window);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr window, int what);
        [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint how);
        [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr window, uint how);
        [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor, ref Monitor about);
        [StructLayout(LayoutKind.Sequential)] struct Box { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] struct Monitor { public int Size; public Box All; public Box Work; public int Flags; }
        // Minimizes, maximizes or restores a window, puts it on a half of its screen, or gives it a size, in its own units
        public static string Place(IntPtr window, string to, int width, int height) {
            if (to == "minimize") { ShowWindow(window, 6); return null; }
            if (to == "maximize") { ShowWindow(window, 3); return IsZoomed(window) ? null : "this window cannot be maximized"; }
            if (to == "restore") { ShowWindow(window, 9); return null; }
            // WS_THICKFRAME: a window whose size the person can change
            if ((GetWindowLong(window, -16) & 0x40000) == 0) { return "the size of this window cannot be changed"; }
            if (IsIconic(window) || IsZoomed(window)) { ShowWindow(window, 9); Thread.Sleep(150); }
            IntPtr before = UnitsOf(window);
            try {
                bool done;
                // Neither its place among the others nor the focus change (SWP_NOZORDER, SWP_NOACTIVATE)
                if (width > 0) { done = SetWindowPos(window, IntPtr.Zero, 0, 0, width, height, 0x16); }
                else {
                    Monitor about = new Monitor(); about.Size = Marshal.SizeOf(about);
                    if (!GetMonitorInfo(MonitorFromWindow(window, 2), ref about)) { return "its screen could not be found"; }
                    int half = (about.Work.Right - about.Work.Left) / 2;
                    done = SetWindowPos(window, IntPtr.Zero, to == "right" ? about.Work.Left + half : about.Work.Left, about.Work.Top, half, about.Work.Bottom - about.Work.Top, 0x14);
                }
                return done && IsWindowVisible(window) ? null : "Windows did not move it";
            } finally { Units(before); }
        }
        // Points of the screen in the units a window counts in (its DPI awareness); gives the ones before. Windows 10 and later
        public static IntPtr UnitsOf(IntPtr window) { try { return SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(window)); } catch (EntryPointNotFoundException) { return IntPtr.Zero; } }
        public static void Units(IntPtr before) { if (before != IntPtr.Zero) { SetThreadDpiAwarenessContext(before); } }
        // The window itself, or a dialog of it
        public static bool InFront(IntPtr window) { IntPtr front = GetForegroundWindow(); return front == window || (front != IntPtr.Zero && GetAncestor(front, 3) == window); }
        // Windows lets a program change what is in front only from the thread that has the keyboard: this one joins it for that
        public static bool Bring(IntPtr window) {
            if (InFront(window)) { return true; }
            if (IsIconic(window)) { ShowWindow(window, 9); }
            uint holder = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero), self = GetCurrentThreadId();
            bool joined = holder != 0 && holder != self && AttachThreadInput(self, holder, true);
            try { BringWindowToTop(window); SetForegroundWindow(window); } finally { if (joined) { AttachThreadInput(self, holder, false); } }
            for (int i = 0; i < 15; i++) { if (InFront(window)) { return true; } Thread.Sleep(20); }
            return false;
        }
    }
}
'@
    }
}
function Picture($window, $most) {
    AddNative
    Add-Type -AssemblyName System.Drawing
    $handle = [IntPtr]$window.Current.NativeWindowHandle
    if ([CodicoDesktop.Native]::Minimized($handle)) { Fail 'refused' 'the window is minimized: restore it first, with arrange' }
    if ((Chromium $window) -and [CodicoDesktop.Native]::Covered($handle)) { Fail 'refused' 'other windows cover it, and it draws nothing then: bring it to the front with arrange, and take the picture again' }
    $before = [CodicoDesktop.Native]::UnitsOf($handle)
    $whole = $null; $small = $null
    try {
        $box = [CodicoDesktop.Native]::Where($handle)
        if ($box[2] -lt 1 -or $box[3] -lt 1) { Fail 'refused' 'the window has no size' }
        $whole = New-Object System.Drawing.Bitmap $box[2], $box[3]
        $onto = [System.Drawing.Graphics]::FromImage($whole)
        $into = $onto.GetHdc()
        try { $printed = [CodicoDesktop.Native]::Print($handle, $into) } finally { $onto.ReleaseHdc($into) }
        # Some programs draw nothing when asked: then it is what the screen shows, with the window in front
        $first = $whole.GetPixel([int]($box[2] / 2), [int]($box[3] / 2)).ToArgb(); $one = $true
        for ($i = 1; $i -lt 20 -and $one; $i++) { for ($j = 1; $j -lt 20; $j++) { if ($whole.GetPixel([int]($box[2] * $i / 20), [int]($box[3] * $j / 20)).ToArgb() -ne $first) { $one = $false; break } } }
        if (-not $printed -or $one) {
            if (-not [CodicoDesktop.Native]::Bring($handle)) { Fail 'refused' 'the window draws nothing for a picture, and could not be brought to the front' }
            Start-Sleep -Milliseconds 250
            $onto.CopyFromScreen($box[0], $box[1], 0, 0, $whole.Size)
        }
        $onto.Dispose()
        $scale = [Math]::Min([double]1, [double]($most / [Math]::Max($box[2], $box[3])))
        $small = $whole
        if ($scale -lt 1) {
            $small = New-Object System.Drawing.Bitmap ([int]($box[2] * $scale)), ([int]($box[3] * $scale))
            $draw = [System.Drawing.Graphics]::FromImage($small)
            $draw.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $draw.DrawImage($whole, 0, 0, $small.Width, $small.Height); $draw.Dispose()
        }
        $type = 'image/png'
        $stream = New-Object System.IO.MemoryStream
        $small.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
        # A photograph is far larger as PNG
        if ($stream.Length -gt 1000000) { $type = 'image/jpeg'; $stream = New-Object System.IO.MemoryStream; $small.Save($stream, [System.Drawing.Imaging.ImageFormat]::Jpeg) }
        return [ordered]@{ ok = $true; type = $type; data = [Convert]::ToBase64String($stream.ToArray()); width = $small.Width; height = $small.Height; of = @($box[2], $box[3]) }
    } finally { [CodicoDesktop.Native]::Units($before); if ($small) { $small.Dispose() }; if ($whole) { $whole.Dispose() } }
}
function Under($window, $x, $y) {
    AddNative
    Add-Type -AssemblyName WindowsBase
    $handle = [IntPtr]$window.Current.NativeWindowHandle
    $before = [CodicoDesktop.Native]::UnitsOf($handle)
    try {
        $box = [CodicoDesktop.Native]::Where($handle)
        $there = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point ([int]($box[0] + $box[2] * $x)), ([int]($box[1] + $box[3] * $y))))
        if (-not $there -or -not (Within $there $window)) { return [ordered]@{ role = ''; name = '' } }
        return [ordered]@{ role = ($there.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '').ToLower(); name = [string]$there.Current.Name }
    } finally { [CodicoDesktop.Native]::Units($before) }
}
function AtPoint($window, $request) {
    AddNative
    $handle = [IntPtr]$window.Current.NativeWindowHandle
    if (-not [CodicoDesktop.Native]::Bring($handle)) { Fail 'refused' 'the window could not be brought to the front' }
    $before = [CodicoDesktop.Native]::UnitsOf($handle)
    try {
        $box = [CodicoDesktop.Native]::Where($handle)
        if ($box[2] -ne $request.of[0] -or $box[3] -ne $request.of[1]) { Fail 'refused' 'the window has another size than in the picture: take a new one' }
        $x = [int][Math]::Min($box[0] + $box[2] - 1, $box[0] + $box[2] * $request.x); $y = [int][Math]::Min($box[1] + $box[3] - 1, $box[1] + $box[3] * $request.y)
        $wrong = switch ($request.kind) {
            'right_click' { [CodicoDesktop.Native]::Click($handle, $x, $y, $true, 1) }
            'double_click' { [CodicoDesktop.Native]::Click($handle, $x, $y, $false, 2) }
            'scroll' { [CodicoDesktop.Native]::Wheel($handle, $x, $y, $(if ($request.to -eq 'up') { 5 } else { -5 })) }
            'drag' { [CodicoDesktop.Native]::Drag($handle, $x, $y, [int]($box[0] + $box[2] * $request.toX), [int]($box[1] + $box[3] * $request.toY)) }
            default { [CodicoDesktop.Native]::Click($handle, $x, $y, $false, 1) }
        }
        if ($wrong) { Fail 'refused' $wrong }
        if ($request.kind -eq 'type' -and $request.text) {
            Add-Type -AssemblyName System.Windows.Forms
            Start-Sleep -Milliseconds 150
            if (-not [CodicoDesktop.Native]::InFront($handle)) { Fail 'refused' 'another window came to the front: nothing was typed' }
            [System.Windows.Forms.SendKeys]::SendWait(([string]$request.text -replace '[+^%~(){}\[\]]', '{$0}'))
        }
    } finally { [CodicoDesktop.Native]::Units($before) }
    return [ordered]@{ ok = $true }
}
function PressKeys($window, $path, $keys) {
    Add-Type -AssemblyName System.Windows.Forms
    AddNative
    $target = if ($path) { At $window $path } else { $null }
    # Keys go to the window in front: this one, or none at all
    $handle = [IntPtr]$window.Current.NativeWindowHandle
    if (-not [CodicoDesktop.Native]::Bring($handle)) { try { $window.SetFocus() } catch { } }
    if ($target) { try { $target.SetFocus() } catch { Fail 'refused' 'it cannot take the focus' } }
    Start-Sleep -Milliseconds 150
    if (-not [CodicoDesktop.Native]::InFront($handle)) {
        Fail 'refused' 'the window could not be brought to the front (Windows keeps the one in front there): click on it, then try again'
    }
    $special = @{ enter = '{ENTER}'; tab = '{TAB}'; escape = '{ESC}'; space = ' '; backspace = '{BACKSPACE}'; delete = '{DELETE}'; up = '{UP}'; down = '{DOWN}'; left = '{LEFT}'; right = '{RIGHT}'; home = '{HOME}'; end = '{END}'; pageup = '{PGUP}'; pagedown = '{PGDN}' }
    $held = @{ ctrl = '^'; shift = '+'; alt = '%' }
    foreach ($press in @($keys)) {
        $name = [string]$press.key
        $code = if ($special.ContainsKey($name)) { $special[$name] } elseif ($name -match '^f([1-9]|1[0-2])$') { '{' + $name.ToUpper() + '}' } elseif ('+^%~(){}[]'.Contains($name)) { '{' + $name + '}' } else { $name }
        $prefix = ''
        foreach ($modifier in @($press.modifiers)) {
            if (-not $held.ContainsKey([string]$modifier)) { Fail 'refused' "the $modifier key cannot be pressed this way on Windows" }
            $prefix += $held[[string]$modifier]
        }
        [System.Windows.Forms.SendKeys]::SendWait($prefix + $code)
        Start-Sleep -Milliseconds 60
    }
    Start-Sleep -Milliseconds 300
    if ($target) { return [ordered]@{ ok = $true; element = (Describe $target $path) } }
    return [ordered]@{ ok = $true }
}
function Answer($encoded) {
    $result = $null
    try {
        if ($LoadProblem) { throw [System.InvalidOperationException]::new("UIAutomation: $LoadProblem") }
        $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) | ConvertFrom-Json
        switch ($request.op) {
            'windows' { $result = @(foreach ($item in (AllWindows)) { [ordered]@{ id = $item.id; app = $item.app; title = $item.title; pid = $item.pid; role = $item.role } }) }
            'read' { $result = ReadWindow (WindowOf $request.window) ([int]$request.limit) }
            'act' { $result = Act (WindowOf $request.window) ([string]$request.path) ([string]$request.action) ([string]$request.text) }
            'picture' { $result = Picture (WindowOf $request.window) ([int]$request.most) }
            'under' { $result = Under (WindowOf $request.window) ([double]$request.x) ([double]$request.y) }
            'point' { $result = AtPoint (WindowOf $request.window) $request }
            'arrange' { $result = Arrange (WindowOf $request.window) ([string]$request.to) }
            'keys' { $result = PressKeys (WindowOf $request.window) ([string]$request.path) $request.keys }
            default { $result = @{ error = 'unknown'; detail = "unknown request $($request.op)" } }
        }
    } catch {
        $message = $_.Exception.Message
        if ($message -match '^(gone|refused): (.*)$') { $result = @{ error = $Matches[1]; detail = $Matches[2] } }
        elseif ($message -match 'UIAutomation') { $result = @{ error = 'unavailable'; detail = 'UI Automation could not be loaded: ' + $message } }
        else { $result = @{ error = 'failed'; detail = $message } }
    }
    return (ConvertTo-Json -InputObject $result -Depth 6 -Compress)
}
# Loaded once, here: the functions above see what this block holds
$Walker = $null
$LoadProblem = $null
try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $Walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
} catch { $LoadProblem = $_.Exception.Message }
# The names of the programs, by process: asked of Windows once each
$ProcessNames = @{}
if ($Encoded) { [Console]::Out.Write((Answer $Encoded)) }
else {
    # For a session: one request a line, one answer a line, until Codico closes the input. Starting PowerShell and
    # loading UI Automation take most of a second: once is enough.
    while ($null -ne ($line = [Console]::In.ReadLine())) {
        if (-not $line.Trim()) { continue }
        [Console]::Out.WriteLine((Answer $line.Trim()))
        [Console]::Out.Flush()
    }
}
`;
