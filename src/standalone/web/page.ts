// Static assets are embedded in both the compiled and single-file CLI. All runtime text uses DOM text nodes.
export const html = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Codico · Task board</title><link rel="stylesheet" href="/app.css"><script defer src="/app.js"></script></head>
<body>
<header><div class="wrap row"><strong class="brand"><span>❯_</span> codico</strong><span class="space"></span>
<span id="status">Connecting…</span><button hidden id="logout">Disconnect</button></div></header>
<main class="wrap" hidden>
<div class="row heading"><h1>Task board</h1><span class="space"></span>
<button class="primary" id="new">＋ New task</button></div>
<div class="row filters"><select id="filter" aria-label="Filter by project"></select>
<select id="view" aria-label="Board"></select><span class="space"></span><span id="summary"></span></div>
<div id="agents"></div><div id="lanes"></div>
</main>
<p role="alert" id="notice" hidden></p>
<dialog id="compose" aria-labelledby="title">
<form><div class="row"><h2 id="title">New task</h2><span class="space"></span><button type="button" class="close" aria-label="Close">✕</button></div>
<label>Project<select id="project"></select></label>
<label>Conversation<select id="session"></select></label>
<label>Task<textarea required maxlength="8000" rows="5" placeholder="Describe what you want Codico to do"></textarea></label>
<label>Access<select id="access"><option value="read">Read only</option><option value="edit">Request edits</option><option value="command">Request edits and commands</option></select></label>
<label><input type="checkbox" id="worktree"> Isolate changes in a Git worktree from HEAD</label>
<label><input type="checkbox" id="team"> Run as a team (requires edit access)</label>
<div class="row actions"><button id="save">Save draft</button><button class="primary" id="run">Start task</button></div>
</form></dialog>
<dialog id="detail" aria-labelledby="name"><div class="row"><b id="ref"></b><span class="space"></span><button class="close" aria-label="Close">✕</button></div>
<h2 id="name"></h2><p id="where"></p><div id="controls" class="row actions"></div>
<p id="decision" role="status" class="add"></p><div id="output"></div><div id="patch"></div></dialog>
</body></html>`;

export const css = String.raw`
*{box-sizing:border-box}
:root{color-scheme:dark;--base:#0c1016;--panel:#131922;--raised:#1c2430;--line:#2b3544;--ink:#f2f5fc;--soft:#a5b2c5;--mint:#66e4bf;--gold:#ffbf69;--blue:#8eb6ff;--red:#ff969e}
body{background:var(--base);color:var(--ink);font:15px/1.5 system-ui,sans-serif;margin:0}
.wrap{width:min(94%,1560px);margin:auto}
header{border-bottom:1px solid var(--line);background:#10151d}
header .row{height:74px}
.brand{font:700 23px monospace;letter-spacing:-1px}
.brand span{color:var(--mint);letter-spacing:-4px;margin-right:5px}
.row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.space{flex:1}
h1,h2,h3,p{margin:0}
h1{font-size:clamp(26px,3vw,36px);letter-spacing:-1.3px}
h2{font-size:21px;line-height:1.35;white-space:pre-wrap}
h3{font-size:14px;display:flex;align-items:center;gap:10px;padding:5px 4px 16px}
h3 span,.tag{font:12px monospace;padding:4px 7px;border-radius:6px;color:var(--soft);background:var(--line)}
h3:before,.live:before{content:'';display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--tone,var(--mint))}
.live:before{margin-right:8px}
.heading{margin:34px 0 20px}
.filters{padding-bottom:20px}
select,button,textarea{font:inherit;color:inherit;background:var(--panel);border:1px solid var(--line);border-radius:9px;padding:10px 14px;max-width:100%}
button,select{cursor:pointer;font-size:14px;font-weight:550;min-height:42px}
button:hover,select:hover,.drop{border-color:var(--mint)}
:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.primary{background:var(--mint);color:#08231e;border:0;font-weight:700}
.primary:hover{background:#a2ffe1}
.danger,.failed{color:var(--red)}
button:disabled,select:disabled{opacity:.55;cursor:default}
#summary,#status,#where,#ref,.empty,small{font-size:13px;color:var(--soft)}
#agents{display:flex;gap:10px;overflow-x:auto}
.agent{white-space:nowrap;display:flex;align-items:center;gap:12px;background:var(--panel);padding:10px 15px;border-radius:10px;margin-bottom:20px;border-left:3px solid var(--blue)}
#lanes{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;margin-bottom:40px}
section{border:1px solid var(--line);background:var(--panel);border-radius:14px;padding:14px;min-height:45vh}
section:nth-child(1){--tone:var(--soft)}
section:nth-child(2){--tone:var(--blue)}
section:nth-child(3){--tone:var(--gold)}
article{border:1px solid var(--line);background:var(--raised);border-radius:10px;padding:14px;margin-bottom:12px;overflow-wrap:anywhere}
article:last-child{margin:0}
article .row{margin-top:12px;gap:6px}
article .task{display:block;width:100%;text-align:left;background:none;border:0;padding:0;min-height:0;font-size:16px;line-height:1.4;margin:8px 0;font-weight:600;white-space:pre-wrap}
.task:hover{color:var(--mint)}
article[draggable=true]{cursor:grab}
.empty{border:1px dashed var(--line);text-align:center;padding:22px 10px;border-radius:9px}
dialog{background:var(--panel);color:var(--ink);padding:24px;border:1px solid #394858;border-radius:16px;width:min(540px,94%);max-width:94%;overflow-wrap:anywhere}
dialog::backdrop{background:#01060bd1}
#detail{width:min(860px,94%)}
#detail h2,#where,#output,#patch,.actions,label{margin-top:18px}
label{display:block;color:var(--soft);font-size:14px}
label select,textarea{display:block;background:var(--base);color:var(--ink);width:100%;margin-top:6px;font-size:16px}
input{accent-color:var(--mint)}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--base);font:14px/1.6 monospace;padding:14px;border-radius:10px}
.question{border:1px solid var(--gold);padding:14px;border-radius:12px;color:var(--gold)}
.add{color:var(--mint)}.del{color:var(--red)}
#notice{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:3;max-width:92%;background:#34251a;color:#ffddae;border:1px solid #976d3a;padding:14px;border-radius:10px;overflow-wrap:anywhere}
@media(max-width:1000px){#lanes{grid-template-columns:repeat(2,minmax(0,1fr))}section{min-height:180px}}
@media(max-width:620px){
.wrap{width:92%}.row{gap:7px}.heading{margin-top:22px}.brand{font-size:19px}
#lanes{grid-template-columns:100%;gap:12px}section{min-height:0}
section:has(.question){order:-1}
.filters select{width:calc(50% - 4px)}#summary{width:100%}
button,select{padding:9px 10px;min-height:44px}
dialog{padding:16px}#status{font-size:12px}.empty{padding:10px}
}`;


export const script = String.raw`'use strict';
const $ = selector => document.querySelector(selector);
const pairing = location.hash.slice(1);
history.replaceState(null, '', '/');
let token = sessionStorage.getItem('codico');
let data, editing, selected, version = 0, last = '', busy = false;
const lanes = ['Drafts','Running','Needs attention','Completed'];
const short = path => path.split(/[/\\]/).pop();
const label = i => {
    const path = data.projects[i];
    return data.projects.filter(p => short(p) === short(path)).length > 1 ? path : short(path);
};
function node(tag, value = '', cls = '') {
    const el = document.createElement(tag);
    el.textContent = value;
    el.className = cls;
    return el;
}
function notice(message = '') {
    const box = $('#notice');
    ($('dialog[open]') || document.body).append(box);
    box.textContent = message;
    box.hidden = !message;
}
function lock(message) {
    token = '';
    sessionStorage.removeItem('codico');
    document.body.append($('#notice'));
    document.querySelectorAll('dialog[open]').forEach(el => el.close());
    $('main').hidden = $('#logout').hidden = true;
    $('main').replaceChildren();
    $('#detail').replaceChildren();
    $('#compose').replaceChildren();
    $('#status').textContent = 'Disconnected';
    $('#status').className = '';
    notice(message + '. Press Enter in the dashboard terminal and open the new link.');
}
async function api(action, values = {}) {
    const response = await fetch('/api', { method:'POST', headers:{ 'Content-Type':'application/json',
        Authorization:'Bearer ' + (token || '') }, body: JSON.stringify({ ...values, action }) });
    const body = await response.json();
    if (response.status === 401) { if (action !== 'pair') lock(body.error); throw Error(body.error); }
    if (!response.ok) throw Error(body.error || 'Request failed');
    return body;
}
async function perform(fn) {
    if (busy) return;
    busy = true;
    notice();
    try { await fn(); if (token) await refresh(); }
    catch (e) { if (token) notice(e.message); }
    finally { busy = false; }
}
function button(title, fn, cls) {
    const el = node('button', title, cls);
    el.onclick = () => perform(fn);
    return el;
}
function choices(el, options) {
    const before = el.value;
    el.replaceChildren(...options.map(([text,value]) => new Option(text,value)));
    if (options.some(([,v]) => String(v) === before)) el.value = before;
}
const matches = item => $('#filter').value === '*' || item.project === Number($('#filter').value);
const projectOptions = () => data.projects.map((p,i) => [label(i),i]);
function render() {
    choices($('#filter'), [['All projects','*'], ...projectOptions()]);
    const boards = data.boards.filter(matches);
    choices($('#view'), [['Job board',''], ...boards.map(b => [label(b.project) + ' · Team ' + b.id.slice(0,8),b.id])]);
    const board = boards.find(b => b.id === $('#view').value);
    const agents = data.agents.filter(matches);
    $('#agents').replaceChildren(...agents.map(a => {
        const card = node('div', (a.name || a.kind) + ' · ' + a.state, 'agent');
        card.append(node('small', label(a.project) + ' / ' + a.model));
        if (a.turn) card.append(button('Interrupt', () => api('interrupt',{project:a.project,id:a.turn}),'danger'));
        return card;
    }));
    const headings = board ? ['To do','In progress','Blocked or failed','Completed'] : lanes;
    const columns = headings.map(() => []);
    if (board) {
        for (const t of board.tasks) {
            const card = node('article');
            card.append(node('small', t.id + ' · ' + (t.owner || 'Unassigned') + ' · ' + t.status),node('h4',t.title));
            if (t.details) {
                const details = node('details');
                details.append(node('summary','Details'), node('p',t.details));
                card.append(details);
            }
            if (t.after.length) card.append(node('small','After ' + t.after.join(', ')));
            columns[t.status === 'todo' ? 0 : t.status === 'doing' ? 1 : t.status === 'done' ? 3 : 2].push(card);
        }
    } else {
        for (const d of data.drafts.filter(matches)) {
            const card = taskCard(d, () => compose(d));
            const row = node('div','','row');
            row.append(button('Edit', () => compose(d)), button(d.starting ? 'Starting…' : 'Start', () => launch(d), 'primary'));
            card.append(node('small', d.access + (d.worktree ? ' · worktree' : '') + (d.team ? ' · team' : '')), row);
            card.draggable = !d.starting;
            card.ondragstart = e => e.dataTransfer.setData('application/x-codico',d.id);
            columns[0].push(card);
        }
        for (const job of data.jobs.filter(matches)) {
            const card = taskCard(job, () => inspect(job));
            card.append(node('small',job.status + ' · ' + new Date(job.started).toLocaleString(),job.status === 'failed' ? 'failed' : ''));
            const row = node('div','','row');
            row.append(button(job.ask ? 'Review ' + job.ask.kind : 'Details', () => inspect(job), job.ask ? 'primary' : ''));
            if (job.ask) card.classList.add('question');
            card.append(row);
            columns[job.status === 'running' ? 1 : job.status === 'done' ? 3 : 2].push(card);
        }
    }
    $('#summary').textContent = agents.length + (agents.length === 1 ? ' active agent' : ' active agents') + ' · ' + columns[2].length + (columns[2].length === 1 ? ' needs attention' : ' need attention');
    $('#lanes').replaceChildren(...columns.map((cards,i) => {
        const lane = node('section');
        const title = node('h3',headings[i]);
        title.append(node('span',cards.length));
        lane.append(title,...cards);
        if (!cards.length) lane.append(node('p',board ? 'No tasks' : ['Save a task for later','Drop a draft here to start','Nothing to review','Finished jobs appear here'][i],'empty'));
        if (!board && i === 1) {
            lane.ondragover = e => { e.preventDefault(); lane.classList.add('drop'); };
            lane.ondragleave = () => lane.classList.remove('drop');
            lane.ondrop = e => {
                e.preventDefault();
                lane.classList.remove('drop');
                const draft = data.drafts.filter(matches).find(d => d.id === e.dataTransfer.getData('application/x-codico'));
                if (draft) perform(() => launch(draft));
            };
        }
        return lane;
    }));
}
function taskCard(item, open) {
    const card = node('article');
    card.append(node('small',label(item.project) + ' · ' + (item.branch || item.id.slice(0,8))),
        button(item.task.length > 130 ? item.task.slice(0,130) + '…' : item.task,open,'task'));
    return card;
}
async function launch(d) {
    const result = await api('run',{id:d.id,project:d.project});
    if (result.uncommitted) notice('Started from HEAD without ' + result.uncommitted + ' local changes.');
}
async function sessions(resume) {
    const project = Number($('#project').value);
    const select = $('#session');
    select.replaceChildren(new Option('Loading…',''));
    select.disabled = true;
    const result = await api('sessions',{project});
    if (project !== Number($('#project').value)) return;
    choices(select,[['New conversation',''],...result.sessions.map(s => [s.title + ' · ' + s.id.slice(0,8),s.id])]);
    select.value = resume || '';
    if (resume && select.value !== resume) throw Error('This conversation is no longer available.');
    select.disabled = false;
    $('#worktree').disabled = !!resume;
}
async function compose(d = {}) {
    editing = d.id;
    $('#title').textContent = editing ? 'Edit draft' : d.resume ? 'Resume conversation' : 'New task';
    choices($('#project'),projectOptions());
    $('#project').value = d.project ?? (Number($('#filter').value) || 0);
    $('#project').disabled = !!editing;
    $('textarea').value = d.task || '';
    $('#access').value = d.access || 'read';
    $('#worktree').checked = !!d.worktree;
    $('#team').checked = !!d.team;
    $('#access').onchange();
    $('#run').hidden = !!editing;
    $('#remove')?.remove();
    if (editing) {
        const remove = button('Delete draft', async () => {
            await api('remove',{project:d.project,id:d.id});
            $('#compose').close();
        },'danger');
        remove.id = 'remove';
        remove.type = 'button';
        $('#save').after(remove);
    }
    $('#compose').showModal();
    $('textarea').focus();
    await sessions(d.resume);
}
$('#access').onchange = () => {
    $('#team').disabled = $('#access').value === 'read';
    if ($('#team').disabled) $('#team').checked = false;
};
$('#project').onchange = () => sessions().catch(e => notice(e.message));
$('#session').onchange = () => {
    $('#worktree').disabled = !!$('#session').value;
    if ($('#worktree').disabled) $('#worktree').checked = false;
};
$('form').onsubmit = e => {
    e.preventDefault();
    if ($('#session').disabled) return;
    perform(async () => {
        const project = Number($('#project').value);
        const result = await api(editing ? 'edit' : e.submitter === $('#run') ? 'submit' : 'create',
            { project, id:editing, task:$('textarea').value, access:$('#access').value, worktree:$('#worktree').checked,
              team:$('#team').checked, resume:$('#session').value || undefined });
        $('#compose').close();
        $('#view').value = '';
        if ($('#filter').value !== '*') $('#filter').value = project;
        last = '';
        if (result.uncommitted) notice('Started from HEAD without ' + result.uncommitted + ' local changes.');
    });
};
function inspect(job) {
    selected = { ...job };
    $('#decision').textContent = '';
    $('#patch').replaceChildren();
    $('#controls').replaceChildren();
    $('#output').textContent = 'Loading…';
    $('#name').textContent = job.task;
    $('#where').textContent = data.projects[job.project] + ' · ' + (job.branch || 'Shared checkout');
    $('#ref').textContent = job.id;
    $('#detail').showModal();
}
async function detail(job, rev) {
    const ref = {id:job.id, project:job.project};
    const result = await api('detail',ref);
    if (selected !== job || rev !== version) return;
    const { ask, answer, status, session, reply } = result;
    const signature = JSON.stringify(result);
    if (job.rendered === signature) return;
    job.rendered = signature;
    $('#ref').textContent = job.id + ' · ' + status;
    const controls = $('#controls');
    controls.replaceChildren(button('View changes',async () => {
        const diff = await api('changes',ref);
        if (selected !== job) return;
        const pre = node('pre');
        for (const line of diff.patch.split('\n')) pre.append(node('span',line + '\n',line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : ''));
        if (diff.untracked) pre.append(node('span','Untracked files\n' + diff.untracked));
        if (!diff.patch && !diff.untracked) pre.textContent = 'No changes';
        if (diff.truncated) pre.append(node('span','\nPreview truncated. Review the full diff locally.'));
        $('#patch').replaceChildren(node('h3',job.branch ? 'Worktree since task start' : 'Shared checkout since HEAD'),pre);
    }));
    if (status === 'waiting' || status === 'running') {
        controls.append(button('Stop job', () => api('cancel',{...ref,started:job.started}),'danger'));
    } else if (session && !job.branch) {
        controls.append(button('Resume',() => { $('#detail').close(); return compose({project:job.project,resume:session}); },'primary'));
    }
    const output = $('#output');
    output.replaceChildren();
    if (reply && session && status !== 'waiting' && status !== 'running') {
        const follow = node('textarea');
        follow.placeholder = 'Continue in this worktree with the same permissions';
        follow.maxLength = 8000;
        follow.setAttribute('aria-label','Follow-up');
        output.append(follow,button('Continue in worktree',async () => {
            await api('reply',{...ref,started:job.started,task:follow.value});
            $('#detail').close();
        }));
    }
    if (ask) {
        $('#decision').textContent = '';
        const box = node('div','','question');
        const respond = async approve => {
            await api('answer',{...ref,seq:ask.seq,approve});
            if (selected === job) $('#decision').textContent = approve ? 'Approved' : 'Denied';
        };
        const actions = node('div','','row');
        actions.append(button('Deny',() => respond(false)),button('Approve once',() => respond(true),'primary'));
        box.append(node('strong','Review ' + ask.kind),node('pre',ask.description));
        if (ask.command && ask.command !== ask.description) box.append(node('pre',ask.command));
        box.append(actions);
        output.append(box);
    }
    if (answer) output.append(node('pre',answer));
}
async function refresh() {
    const rev = ++version;
    const next = await api('snapshot');
    if (!token || rev !== version) return;
    const fingerprint = JSON.stringify(next);
    if (fingerprint !== last) { data = next; render(); last = fingerprint; }
    $('main').hidden = $('#logout').hidden = false;
    $('#status').textContent = data.online ? 'Live' : 'Daemon stopped';
    $('#status').className = data.online ? 'live' : '';
    if (selected) await detail(selected,rev);
}
async function poll() {
    if (!token) return;
    try { if (!busy && !document.hidden) await refresh(); }
    catch { if (token) { $('#status').className = ''; $('#status').textContent = 'Reconnecting…'; } }
    setTimeout(poll,2000);
}
$('#filter').onchange = $('#view').onchange = render;
$('#new').onclick = () => perform(() => compose());
$('#logout').onclick = () => perform(async () => {
    try { await api('logout'); } finally { lock('Disconnected'); }
});
document.querySelectorAll('.close').forEach(el => el.onclick = () => el.closest('dialog').close());
$('#detail').onclose = () => { selected = undefined; };
(async () => {
    if (pairing) {
        token = (await api('pair',{code:pairing})).token;
        sessionStorage.setItem('codico',token);
    }
    if (!token) return lock('Pairing required');
    await poll();
})().catch(e => lock(e.message));`;
