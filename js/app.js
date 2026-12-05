// Sutra Studio: the website. Reads and writes the private content repository through the GitHub API.
import { Repo, ConflictError, GitHubError, bytesToBase64 } from './github.js';
import * as M from './model.js';

// Mirrors tools/chandas.py (metres the checker supports). Free text is also accepted.
const METRES = [
  ['anushtubh', 'अनुष्टुप्'], ['arya', 'आर्या'], ['indravajra', 'इन्द्रवज्रा'], ['upendravajra', 'उपेन्द्रवज्रा'],
  ['upajati', 'उपजातिः'], ['shalini', 'शालिनी'], ['rathoddhata', 'रथोद्धता'], ['svagata', 'स्वागता'],
  ['vamshastha', 'वंशस्थम्'], ['indravamsha', 'इन्द्रवंशा'], ['drutavilambita', 'द्रुतविलम्बितम्'],
  ['bhujangaprayata', 'भुजङ्गप्रयातम्'], ['totaka', 'तोटकम्'], ['vasantatilaka', 'वसन्ततिलका'],
  ['malini', 'मालिनी'], ['mandakranta', 'मन्दाक्रान्ता'], ['shikharini', 'शिखरिणी'], ['prithvi', 'पृथ्वी'],
  ['harini', 'हरिणी'], ['shardulavikridita', 'शार्दूलविक्रीडितम्'], ['sragdhara', 'स्रग्धरा'],
];
const metreName = (key) => METRES.find(([k]) => k === key)?.[1] || key || '';

const STATE_LABEL = {
  queued: 'Waiting for Claude', running: 'Claude is working', done: 'Ready for review',
  failed: 'Failed', stuck: 'Not picked up', unknown: 'Unknown',
};
const POLL_MS = (window.STUDIO_DEFAULTS || {}).pollMs || 15000;
const MAX_UPLOAD = 90 * 1024 * 1024;

// ---------------------------------------------------------------- html helpers
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
const raw = (s) => new Raw(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmt(v) {
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(fmt).join('');
  if (v == null || v === false) return '';
  return esc(v);
}
function html(strings, ...vals) {
  return raw(strings.reduce((out, s, i) => out + s + (i < vals.length ? fmt(vals[i]) : ''), ''));
}
const when = (d) => (d ? new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
const $ = (sel, root = document) => root.querySelector(sel);

// ---------------------------------------------------------------- config and state
const CFG_KEY = 'sutra-studio-config';
const defaults = window.STUDIO_DEFAULTS || {};
let cfg = { owner: defaults.owner || '', repo: defaults.repo || '', name: '', token: '' };
try { cfg = { ...cfg, ...JSON.parse(localStorage.getItem(CFG_KEY) || '{}') }; } catch { /* keep defaults */ }

let repo = null;
let snap = null;
let ctx = {};
let issuesCache = null;

function connect() {
  repo = cfg.owner && cfg.repo && cfg.token ? new Repo({ owner: cfg.owner, repo: cfg.repo, token: cfg.token, apiBase: defaults.apiBase }) : null;
  snap = null;
  issuesCache = null;
}
connect();

const me = () => cfg.name || 'unknown';

// ---------------------------------------------------------------- feedback UI
function toast(message, kind = 'info', ms = 4000) {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  box.appendChild(el);
  if (ms) setTimeout(() => el.remove(), ms);
  return el;
}

function explain(e) {
  if (e instanceof GitHubError) {
    if (e.status === 401) return 'GitHub rejected the access token. Check it in Settings.';
    if (e.status === 403 || e.status === 404) return `GitHub said: ${e.message}. Does the token have access to ${repo?.fullName}?`;
    return `GitHub error ${e.status}: ${e.message}`;
  }
  return e?.message || String(e);
}

let busy = false;
let pendingNav = null;
/** Ask act() to go to this page once the write has finished. */
const navigateAfter = (hash) => { pendingNav = hash; };
/** Run a write, show progress, then reload the repository state and re-render. */
async function act(label, fn) {
  if (busy) { toast('Please wait for the previous action to finish.'); return; }
  busy = true;
  document.body.classList.add('busy');
  const t = toast(`${label}…`, 'info', 0);
  try {
    const sha = await fn();
    snap = sha ? await repo.snapshot(sha) : await repo.latest();
    t.remove();
    toast(`${label}: done`, 'ok');
    closeDialog();
    const nav = pendingNav;
    pendingNav = null;
    if (nav && nav !== location.hash) location.hash = nav; // hashchange renders
    else await render();
  } catch (e) {
    t.remove();
    toast(explain(e), 'error', 9000);
    console.error(e);
  } finally {
    pendingNav = null;
    busy = false;
    document.body.classList.remove('busy');
  }
}

function openDialog(content) {
  const d = $('#dialog');
  d.innerHTML = fmt(content);
  if (!d.open) d.showModal();
  return d;
}
function closeDialog() { const d = $('#dialog'); if (d.open) d.close(); }

// ---------------------------------------------------------------- routing
function parseRoute() {
  const [path, query] = (location.hash.slice(1) || '/').split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  return { parts, query: new URLSearchParams(query || '') };
}
const link = (...parts) => '#/' + parts.map(encodeURIComponent).join('/');

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  const { parts, query } = parseRoute();
  ctx = { query };
  const app = $('#app');
  hideMenu();
  $('#who').textContent = cfg.name ? `${cfg.name} · ${repo?.fullName || ''}` : '';
  if (!repo || parts[0] === 'settings') { app.innerHTML = fmt(viewSettings()); return; }
  try {
    if (!snap) {
      app.innerHTML = '<p class="muted">Loading…</p>';
      snap = await repo.latest();
    }
    let view;
    if (parts[0] === 'p' && parts[1]) {
      ctx.pid = parts[1];
      if (!snap.has(M.paths.project(ctx.pid))) view = html`<p>Project not found. <a href="#/">All projects</a></p>`;
      else if (parts[2] === 'i' && parts[3]) { ctx.iid = parts[3]; view = await viewInstance(); }
      else { ctx.tab = parts[2] || 'kavya'; view = await viewProject(); }
    } else {
      view = await viewHome();
    }
    if (seq !== renderSeq) return; // a newer render started meanwhile
    hideMenu();
    app.innerHTML = fmt(view);
    $('#sync').textContent = `Synced ${new Date().toLocaleTimeString()}`;
    $('#banner').hidden = true;
    const focus = query.get('c');
    if (focus) document.getElementById(`cand-${focus}`)?.scrollIntoView({ block: 'center' });
  } catch (e) {
    if (seq !== renderSeq) return;
    app.innerHTML = fmt(html`<div class="panel error"><h2>Could not load the studio</h2><p>${explain(e)}</p>
      <p><a href="#/settings">Open settings</a></p></div>`);
    console.error(e);
  }
}

// ---------------------------------------------------------------- data loading helpers
async function loadProject(pid) {
  const [project, kavya] = await Promise.all([
    snap.json(M.paths.project(pid), { id: pid, title: pid }),
    snap.json(M.paths.kavya(pid), M.emptyKavya(pid)),
  ]);
  return { project, kavya };
}

async function loadInstance(pid, iid, { full = false } = {}) {
  const f = (name) => M.paths.file(pid, iid, name);
  const [request, status, candidates, review, notes] = await Promise.all([
    snap.json(f('request.json'), {}),
    snap.json(f('status.json'), { state: 'unknown' }),
    snap.json(f('candidates.json'), null),
    snap.json(f('review.json'), {}),
    full ? snap.text(f('notes.md')) : null,
  ]);
  return { iid, request, status, candidates, review, notes, state: M.displayState(status) };
}

async function loadInstances(pid) {
  const ids = snap.dirs(M.paths.instances(pid)).reverse();
  return Promise.all(ids.map((iid) => loadInstance(pid, iid)));
}

async function loadSkills() {
  const names = snap.dirs('skills').filter((n) => snap.has(`skills/${n}/SKILL.md`));
  return Promise.all(names.map(async (n) => ({ ...M.parseSkill(await snap.text(`skills/${n}/SKILL.md`), n), dir: n })));
}

async function issueFor(iid) {
  try {
    issuesCache = issuesCache || await repo.studioIssues(M.JOB_LABEL);
  } catch { return null; }
  return issuesCache.find((i) => i.title.endsWith(`/${iid}`)) || null;
}

// ---------------------------------------------------------------- views
function viewSettings() {
  return html`<section class="panel narrow">
    <h1>Settings</h1>
    <p>The studio keeps everything in a private GitHub repository. It needs a personal access token
      to read and write it. The token is stored only in this browser.</p>
    <form data-form="settings" class="stack">
      <label>Your name <small>(recorded on approvals)</small><input name="name" required value="${cfg.name}"></label>
      <label>Repository owner<input name="owner" required value="${cfg.owner}" placeholder="github-user"></label>
      <label>Repository name<input name="repo" required value="${cfg.repo}" placeholder="sanskrit-sutra-generation"></label>
      <label>Access token<input name="token" type="password" required value="${cfg.token}" autocomplete="off" placeholder="github_pat_…"></label>
      <div class="row"><button class="primary">Save and connect</button>
        ${repo ? html`<button type="button" data-action="forget">Forget token on this device</button>` : ''}</div>
    </form>
    <details class="help"><summary>How do I get a token?</summary>
      <ol>
        <li>On GitHub open <b>Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token</b>.</li>
        <li><b>Repository access</b>: <i>Only select repositories</i> → <b>${cfg.repo || 'sanskrit-sutra-generation'}</b> (the repository named above).</li>
        <li><b>Permissions</b>: <i>Contents</i>: Read and write, <i>Issues</i>: Read and write (Metadata: Read is added automatically).</li>
        <li>Choose an expiry, generate, and paste the token above.</li>
      </ol>
      <p>Anyone with this token can change the repository, so do not share it. Use <i>Forget token</i> on shared computers.</p>
    </details>
  </section>`;
}

async function viewHome() {
  const pids = snap.dirs('projects').filter((pid) => snap.has(M.paths.project(pid)));
  const cards = await Promise.all(pids.map(async (pid) => {
    const { project, kavya } = await loadProject(pid);
    const instances = await loadInstances(pid);
    const verses = kavya.sargas.reduce((n, s) => n + s.verses.length, 0);
    const active = instances.filter((i) => i.state === 'queued' || i.state === 'running').length;
    const toReview = instances.filter((i) => i.state === 'done' && M.reviewCounts(i.candidates, i.review).pending > 0).length;
    return html`<a class="card" href="${link('p', pid)}">
      <h2 class="dev">${project.title}</h2>
      <p class="muted">${project.description || ''}</p>
      <p>${verses} approved verses · ${kavya.sargas.length} sargas</p>
      <p>${active ? html`<span class="badge running">${active} generating</span>` : ''}
         ${toReview ? html`<span class="badge done">${toReview} to review</span>` : ''}</p>
    </a>`;
  }));
  return html`<section>
    <h1>Projects</h1>
    <div class="cards">${cards.length ? cards : html`<p class="muted">No projects yet. Create the first one below.</p>`}</div>
  </section>
  <section class="panel narrow">
    <h2>New project</h2>
    <form data-form="new-project" class="stack">
      <label>Title <small>(Devanagari is fine)</small><input name="title" required placeholder="e.g. गुरुगुणमहाकाव्यम्"></label>
      <label>Short id <small>(letters, digits, dashes; used in file names)</small><input name="id" pattern="([a-z0-9]|-)*" placeholder="guru-guna-mahakavya"></label>
      <label>Description<textarea name="description" rows="2"></textarea></label>
      <button class="primary">Create project</button>
    </form>
  </section>`;
}

const TABS = [
  ['kavya', 'Mahākāvya'], ['generate', 'Generate'], ['instances', 'Instances'], ['sources', 'Sources'],
  ['skills', 'Skills'], ['instructions', 'Instructions'], ['history', 'History'],
];

function projectHeader(project, active) {
  return html`<header class="project-head">
    <p class="crumbs"><a href="#/">Projects</a> /</p>
    <h1 class="dev">${project.title}</h1>
    <nav class="tabs">${TABS.map(([k, label]) => html`<a href="${link('p', project.id || ctx.pid, k)}" class="${k === active ? 'active' : ''}">${label}</a>`)}</nav>
  </header>`;
}

async function viewProject() {
  const { project, kavya } = await loadProject(ctx.pid);
  const body = {
    kavya: () => tabKavya(kavya),
    generate: () => tabGenerate(project, kavya),
    instances: () => tabInstances(),
    sources: () => tabSources(),
    skills: () => tabSkills(project),
    instructions: () => tabInstructions(),
    history: () => tabHistory(),
  }[ctx.tab];
  if (!body) return html`<p>Unknown tab.</p>`;
  return html`${projectHeader({ ...project, id: ctx.pid }, ctx.tab)}${await body()}`;
}

function tabKavya(kavya) {
  const sargas = kavya.sargas.map((s, si) => html`<section class="sarga">
    <h2 class="dev">${s.title} <button class="icon" title="Rename sarga" data-action="rename-sarga" data-sarga="${s.id}">✎</button></h2>
    ${s.verses.length ? s.verses.map((v, vi) => html`<article class="verse" tabindex="0" data-verse="${v.id}">
        <div class="num">${si + 1}.${vi + 1}</div>
        <div class="text dev">${v.text}</div>
        <button class="icon more" title="Options (or right-click the verse)" data-action="verse-menu" data-verse="${v.id}">⋯</button>
      </article>`)
    : html`<p class="muted">No verses yet. Approve candidates from an instance to add them here.</p>`}
  </section>`);
  return html`<p class="muted hint">Right-click a verse (or use ⋯) to see where it came from, edit, reorder, or send it back to staging.</p>
    ${sargas}
    <p><button data-action="add-sarga">+ Add sarga</button></p>`;
}

function metreOptions(selected = '') {
  return html`<datalist id="metres">${METRES.map(([k, n]) => html`<option value="${k}">${n}</option>`)}</datalist>
    <input name="chandas" list="metres" value="${selected}" placeholder="any (Claude chooses)">`;
}

async function tabGenerate(project, kavya) {
  const skills = await loadSkills();
  const parentId = ctx.query.get('parent');
  const parent = parentId ? await loadInstance(ctx.pid, parentId) : null;
  const pr = parent?.request || {};
  const enabled = new Set(parent ? pr.skills || [] : project.default_skills || []);
  const sargaSel = pr.context?.sarga || kavya.sargas[kavya.sargas.length - 1]?.id;
  return html`<section class="panel narrow">
    <h2>New generation</h2>
    ${parent ? html`<p class="note">Continuing in the context of <a href="${link('p', ctx.pid, 'i', parentId)}">${pr.title || parentId}</a>:
      Claude will read that instance (its request, candidates and your decisions) first.</p>` : ''}
    <form data-form="generate" class="stack">
      <input type="hidden" name="parent" value="${parentId || ''}">
      <label>Short title<input name="title" required value="${parent ? `${pr.title || ''} (continued)` : ''}" placeholder="e.g. गुरुवन्दना"></label>
      <label>Subject / प्रसंग<textarea name="brief" rows="3" required>${pr.brief || ''}</textarea></label>
      <div class="grid2">
        <label>Metre / छन्दः${metreOptions(pr.chandas || '')}</label>
        <label>Number of verses<input name="count" type="number" min="1" max="50" value="${pr.count || 5}"></label>
      </div>
      <label>Special directions / विशेषनिर्देशः<textarea name="instructions" rows="3">${pr.instructions || ''}</textarea></label>
      <div class="grid2">
        <label>Intended sarga<select name="sarga">${kavya.sargas.map((s) => html`<option value="${s.id}" ${s.id === sargaSel ? 'selected' : ''}>${s.title}</option>`)}</select></label>
        <label>Parallel variants <small>(separate Claude runs, compare later)</small>
          <select name="variants"><option>1</option><option>2</option><option>3</option></select></label>
      </div>
      <label class="check"><input type="checkbox" name="include_kavya" ${pr.context?.include_kavya === false ? '' : 'checked'}> Let Claude read the approved verses for continuity</label>
      <fieldset><legend>Skills for this run</legend>
        ${skills.length ? skills.map((s) => html`<label class="check" title="${s.description}"><input type="checkbox" name="skill" value="${s.dir}" ${enabled.has(s.dir) ? 'checked' : ''}> ${s.name}
          <small class="muted">${s.description}</small></label>`) : html`<p class="muted">No skills in the repository.</p>`}
      </fieldset>
      <button class="primary">Send to Claude</button>
      <p class="muted">Claude works in the background. You can close this page; results appear under Instances.</p>
    </form>
  </section>`;
}

function stateBadge(state) {
  return html`<span class="badge ${state}">${STATE_LABEL[state] || state}</span>`;
}

async function tabInstances() {
  const instances = await loadInstances(ctx.pid);
  if (!instances.length) return html`<p class="muted">No instances yet. <a href="${link('p', ctx.pid, 'generate')}">Start a generation</a>.</p>`;
  return html`<table class="list">
    <thead><tr><th>Created</th><th>Title</th><th>Type</th><th>Status</th><th>Review</th></tr></thead>
    <tbody>${instances.map((i) => {
      const c = M.reviewCounts(i.candidates, i.review);
      return html`<tr>
        <td>${when(i.request.created_at)}<br><small class="muted">${i.request.created_by || ''}</small></td>
        <td><a href="${link('p', ctx.pid, 'i', i.iid)}" class="dev">${i.request.title || i.iid}</a>
          ${i.request.group ? html`<br><small class="muted">variant group ${i.request.group.slice(-4)}</small>` : ''}</td>
        <td>${i.request.type || ''}</td>
        <td>${stateBadge(i.state)}</td>
        <td>${c.total ? `${c.approved} approved · ${c.rejected} rejected · ${c.pending} pending` : ''}</td>
      </tr>`;
    })}</tbody></table>`;
}

function checkBadge(check, chandas) {
  if (!check) return chandas ? html`<span class="badge">${metreName(chandas)}</span>` : '';
  if (check.ok === true) return html`<span class="badge ok" title="${(check.padas || []).join('  ')}">✓ ${metreName(chandas)}</span>`;
  if (check.ok === false) return html`<span class="badge failed" title="${(check.problems || []).join('\n')}">✗ ${metreName(chandas)}</span>`;
  return html`<span class="badge">? ${metreName(chandas)}</span>`;
}

function fieldsList(fields) {
  const entries = Object.entries(fields || {});
  if (!entries.length) return '';
  return html`<details><summary>Details (${entries.map(([k]) => k).join(', ')})</summary>
    <dl>${entries.map(([k, v]) => html`<dt>${k}</dt><dd class="dev">${typeof v === 'string' ? v : JSON.stringify(v)}</dd>`)}</dl></details>`;
}

async function viewInstance() {
  const { project, kavya } = await loadProject(ctx.pid);
  const inst = await loadInstance(ctx.pid, ctx.iid, { full: true });
  const { request: r, candidates, review, status } = inst;
  const issue = await issueFor(ctx.iid);
  const all = await loadInstances(ctx.pid);
  const followUps = all.filter((i) => i.request.parent?.instance === ctx.iid);
  const siblings = r.group ? all.filter((i) => i.request.group === r.group && i.iid !== ctx.iid) : [];
  const focus = ctx.query.get('c');
  const cands = candidates?.candidates || [];
  const lastSarga = kavya.sargas[kavya.sargas.length - 1]?.id;
  const targetSarga = r.context?.sarga && kavya.sargas.some((s) => s.id === r.context.sarga) ? r.context.sarga : lastSarga;

  const meta = html`<dl class="meta">
    <dt>Type</dt><dd>${r.type}</dd>
    ${r.brief ? html`<dt>Subject</dt><dd class="dev">${r.brief}</dd>` : ''}
    ${r.chandas ? html`<dt>Metre</dt><dd>${metreName(r.chandas)}</dd>` : ''}
    ${r.count ? html`<dt>Verses</dt><dd>${r.count}</dd>` : ''}
    ${r.instructions ? html`<dt>Directions</dt><dd class="dev">${r.instructions}</dd>` : ''}
    ${r.feedback ? html`<dt>Feedback</dt><dd class="dev">${r.feedback}</dd>` : ''}
    ${r.source ? html`<dt>Source</dt><dd>${r.source} ${r.pages ? `(pages ${r.pages})` : ''}</dd>` : ''}
    ${r.skills?.length ? html`<dt>Skills</dt><dd>${r.skills.join(', ')}</dd>` : ''}
    ${r.parent ? html`<dt>Context</dt><dd>continues <a href="${link('p', ctx.pid, 'i', r.parent.instance)}">${r.parent.instance}</a>
       ${r.parent.candidates?.length ? `(candidates ${r.parent.candidates.join(', ')})` : ''}</dd>` : ''}
    <dt>Requested</dt><dd>${when(r.created_at)} by ${r.created_by || '?'}</dd>
    <dt>Status</dt><dd>${stateBadge(inst.state)} ${status.message || ''}
      ${issue ? html` · <a href="${issue.html_url}" target="_blank" rel="noopener">issue #${issue.number}</a>` : ''}</dd>
  </dl>`;

  const stuck = ['stuck', 'failed', 'unknown'].includes(inst.state) || (inst.state === 'queued' && !issue);
  const related = followUps.length || siblings.length ? html`<p>
    ${siblings.length ? html`Variants: ${siblings.map((i) => html`<a href="${link('p', ctx.pid, 'i', i.iid)}">${i.iid.slice(-4)}</a> `)}` : ''}
    ${followUps.length ? html`Follow-ups: ${followUps.map((i) => html`<a href="${link('p', ctx.pid, 'i', i.iid)}">${i.request.title || i.iid}</a> `)}` : ''}
  </p>` : '';

  const candidateCards = cands.map((c) => {
    const rv = review?.[c.id];
    const st = rv?.state || 'pending';
    const where = rv?.verse ? M.verseNumber(kavya, rv.verse) : '';
    return html`<article class="candidate ${st} ${focus === c.id ? 'focus' : ''}" id="cand-${c.id}">
      <header>
        <label class="check"><input type="checkbox" name="cand" value="${c.id}" ${st === 'approved' ? 'disabled' : ''}> <b>${c.id}</b></label>
        ${checkBadge(c.chandas_check, c.chandas)}
        <span class="badge ${st}">${st}${where ? ` → ${where}` : ''}</span>
        ${c.revises ? html`<small class="muted">revises <a href="${link('p', ctx.pid, 'i', c.revises.split('/')[0])}?c=${c.revises.split('/')[1]}">${c.revises}</a></small>` : ''}
      </header>
      <div class="text dev">${c.text}</div>
      ${c.notes ? html`<p class="muted">${c.notes}</p>` : ''}
      ${c.chandas_check?.ok === false ? html`<ul class="problems">${(c.chandas_check.problems || []).map((p) => html`<li>${p}</li>`)}</ul>` : ''}
      ${fieldsList(c.fields)}
    </article>`;
  });

  return html`${projectHeader({ ...project, id: ctx.pid }, 'instances')}
    <section class="panel">
      <h2 class="dev">${r.title || ctx.iid}</h2>
      ${meta}
      ${stuck ? html`<p class="note">Not finished? If Claude never picked this up, check that the routine exists
        and has its GitHub issue trigger on, then <button data-action="ring" data-iid="${ctx.iid}">Ask Claude again</button></p>` : ''}
      ${related}
      <p><a class="button" href="${link('p', ctx.pid, 'generate')}?parent=${ctx.iid}">Continue in this context →</a></p>
    </section>
    ${candidates?.summary ? html`<p class="summary">${candidates.summary}</p>` : ''}
    ${cands.length ? html`<form data-form="review" class="review">
        <div class="actions sticky">
          <button type="button" data-action="select-all">Select all pending</button>
          <label>Add to <select name="sarga">${kavya.sargas.map((s) => html`<option value="${s.id}" ${s.id === targetSarga ? 'selected' : ''}>${s.title}</option>`)}</select></label>
          <button class="primary" name="op" value="approve">Approve selected</button>
          <button name="op" value="reject">Reject</button>
          <button name="op" value="reset">Undo decision</button>
          <button type="button" data-action="revise-dialog">Revise selected…</button>
        </div>
        ${candidateCards}
      </form>` : inst.state === 'done' && r.type === 'ingest' ? '' : html`<p class="muted">No candidates yet.</p>`}
    ${inst.notes ? html`<details class="panel" ${cands.length ? '' : 'open'}><summary>Claude's notes</summary><pre class="notes dev">${inst.notes}</pre></details>` : ''}`;
}

async function tabSources() {
  const own = snap.list(M.paths.sources(ctx.pid)).filter((p) => !p.endsWith('.transcript.md') && !p.endsWith('.gitkeep'));
  const shared = snap.list('Sources/Books_PDFs');
  const row = (path) => {
    const name = path.split('/').pop();
    const transcript = snap.has(`${path}.transcript.md`);
    return html`<li><span>${name}</span>
      ${transcript ? html`<span class="badge ok">transcribed</span>` : ''}
      <button data-action="ingest" data-path="${path}">Transcribe with Claude…</button></li>`;
  };
  return html`<section class="panel">
    <h2>Project sources</h2>
    ${own.length ? html`<ul class="files">${own.map(row)}</ul>` : html`<p class="muted">None yet.</p>`}
    <form data-form="upload" class="row">
      <input type="file" name="files" multiple required>
      <button class="primary">Upload</button>
    </form>
    <p class="muted">Text files (.txt, .md) are the most useful to Claude. Scanned PDFs and images must be
      transcribed first (button above) before Claude can draw on them while composing.</p>
  </section>
  <section class="panel">
    <h2>Shared library</h2>
    ${shared.length ? html`<ul class="files">${shared.map(row)}</ul>` : html`<p class="muted">Empty.</p>`}
  </section>`;
}

async function tabSkills(project) {
  const skills = await loadSkills();
  const enabled = new Set(project.default_skills || []);
  return html`<section class="panel narrow">
    <h2>Skills</h2>
    <p>Skills are extra instructions Claude follows during a run. Turned-on skills are pre-selected on
      every new generation; you can still change them per run.</p>
    <form data-form="skills" class="stack">
      ${skills.map((s) => html`<label class="check"><input type="checkbox" name="skill" value="${s.dir}" ${enabled.has(s.dir) ? 'checked' : ''}>
        <b>${s.name}</b> <small class="muted">${s.description}</small></label>`)}
      <button class="primary">Save defaults</button>
    </form>
    <p class="muted">To add a skill, add <code>skills/&lt;name&gt;/SKILL.md</code> to the repository.</p>
  </section>`;
}

async function tabInstructions() {
  const [root, proj] = await Promise.all([snap.text('instructions.md'), snap.text(M.paths.projectInstructions(ctx.pid))]);
  return html`<section class="panel">
    <h2>Project instructions</h2>
    <p class="muted">Rules for this project only. They refine the general instructions below.</p>
    <form data-form="instructions" class="stack"><input type="hidden" name="path" value="${M.paths.projectInstructions(ctx.pid)}">
      <textarea name="text" rows="12" class="dev">${proj || ''}</textarea><button class="primary">Save project instructions</button></form>
  </section>
  <section class="panel">
    <h2>General instructions (all projects)</h2>
    <form data-form="instructions" class="stack"><input type="hidden" name="path" value="instructions.md">
      <textarea name="text" rows="16" class="dev">${root || ''}</textarea><button class="primary">Save general instructions</button></form>
  </section>`;
}

async function tabHistory() {
  const commits = await repo.recentCommits(40);
  return html`<section class="panel">
    <h2>History</h2>
    <p class="muted">Every change, by people or by Claude, is saved as a step here. <b>Undo</b> puts the files
      that step changed back the way they were, as a new step, so an undo can itself be undone.</p>
    <ul class="history">${commits.map((c) => html`<li>
      <div><b>${c.commit.message.split('\n')[0]}</b><br>
        <small class="muted">${when(c.commit.author?.date)} · ${c.commit.author?.name || ''} · ${c.sha.slice(0, 7)}</small></div>
      ${c.parents.length === 1 ? html`<button data-action="undo" data-sha="${c.sha}">Undo</button>` : ''}
    </li>`)}</ul>
  </section>`;
}

// ---------------------------------------------------------------- verse context menu and origin
function showMenu(verseId, x, y) {
  const menu = $('#menu');
  menu.innerHTML = fmt(html`
    <button data-action="origin" data-verse="${verseId}">Show origin</button>
    <button data-action="edit-verse" data-verse="${verseId}">Edit text…</button>
    <button data-action="move-verse" data-verse="${verseId}" data-delta="-1">Move up</button>
    <button data-action="move-verse" data-verse="${verseId}" data-delta="1">Move down</button>
    <button data-action="move-to-sarga" data-verse="${verseId}">Move to sarga…</button>
    <button data-action="unapprove" data-verse="${verseId}" class="danger">Send back to staging</button>`);
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - r.width - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - r.height - 8)}px`;
  menu.querySelector('button').focus();
}
function hideMenu() { const m = $('#menu'); if (m) m.hidden = true; }

async function showOrigin(verseId) {
  const kavya = await snap.json(M.paths.kavya(ctx.pid));
  const f = M.findVerse(kavya, verseId);
  if (!f) return toast('Verse not found.', 'error');
  const o = f.verse.origin || {};
  const inst = o.instance && snap.has(M.paths.file(ctx.pid, o.instance, 'request.json'))
    ? await loadInstance(ctx.pid, o.instance) : null;
  const cand = inst?.candidates?.candidates?.find((c) => c.id === o.candidate);
  const parent = inst?.request.parent?.instance;
  openDialog(html`<h2>Origin of verse ${f.sargaIndex + 1}.${f.verseIndex + 1}</h2>
    ${inst ? html`<dl class="meta">
        <dt>Instance</dt><dd class="dev">${inst.request.title || o.instance} <small class="muted">(${inst.request.type})</small></dd>
        ${inst.request.brief ? html`<dt>Subject</dt><dd class="dev">${inst.request.brief}</dd>` : ''}
        ${inst.request.instructions ? html`<dt>Directions</dt><dd class="dev">${inst.request.instructions}</dd>` : ''}
        <dt>Candidate</dt><dd>${o.candidate}${cand?.revises ? ` (revision of ${cand.revises})` : ''}</dd>
        ${parent ? html`<dt>Built on</dt><dd><a href="${link('p', ctx.pid, 'i', parent)}" data-action="close-dialog">${parent}</a></dd>` : ''}
        <dt>Requested</dt><dd>${when(inst.request.created_at)} by ${inst.request.created_by || '?'}</dd>
        <dt>Approved</dt><dd>${when(o.approved_at)} by ${o.approved_by || '?'}</dd>
      </dl>` : html`<p class="muted">The originating instance (${o.instance || 'unknown'}) is no longer in the repository.</p>`}
    ${cand && cand.text !== f.verse.text ? html`<h3>Text as Claude first wrote it</h3><div class="text dev">${cand.text}</div>` : ''}
    ${cand?.notes ? html`<h3>Claude's note</h3><p>${cand.notes}</p>` : ''}
    ${(f.verse.history || []).length ? html`<h3>Edits</h3><ul>${f.verse.history.map((h) => html`<li>${when(h.at)} by ${h.by}:
      <div class="text dev small">${h.text}</div></li>`)}</ul>` : ''}
    <div class="row">
      ${inst ? html`<a class="button primary" href="${link('p', ctx.pid, 'i', o.instance)}?c=${o.candidate}" data-action="close-dialog">Open instance</a>` : ''}
      <button data-action="close-dialog">Close</button></div>`);
}

// ---------------------------------------------------------------- writes
async function createJobs(pid, base, variants = 1) {
  const at = M.nowIso();
  const reqs = Array.from({ length: variants }, () => ({
    ...base, id: M.newInstanceId(), project: pid, created_at: at, created_by: me(),
  }));
  if (variants > 1) reqs.forEach((r) => { r.group = reqs[0].id; });
  const label = `studio: request ${base.type}${variants > 1 ? ` ×${variants}` : ''} — ${base.title}`;
  const sha = await repo.commit(label, () => reqs.flatMap((r) => [
    { path: M.paths.file(pid, r.id, 'request.json'), json: r },
    { path: M.paths.file(pid, r.id, 'status.json'), json: { state: 'queued', updated_at: at, message: '' } },
  ]));
  for (const r of reqs) await ringDoorbell(pid, r);
  return { sha, ids: reqs.map((r) => r.id) };
}

async function ringDoorbell(pid, r) {
  try {
    await repo.ensureLabel(M.JOB_LABEL);
    await repo.createIssue(M.issueTitle(r.type, pid, r.id),
      `Sutra Studio job: \`projects/${pid}/instances/${r.id}/request.json\`\n\n`
      + `**${r.title || ''}**\n\n${r.brief || r.feedback || r.source || ''}\n\n`
      + `_Opened by Sutra Studio for ${r.created_by}. The Claude routine picks this up automatically; `
      + 'it closes this issue when done._', [M.JOB_LABEL]);
    issuesCache = null;
  } catch (e) {
    toast(`Saved, but could not notify Claude: ${explain(e)}. Use "Ask Claude again" on the instance.`, 'error', 12000);
  }
}

function selectedCandidates(form) {
  return [...form.querySelectorAll('input[name=cand]:checked')].map((i) => i.value);
}

const forms = {
  async settings(form, data) {
    cfg = { name: data.get('name').trim(), owner: data.get('owner').trim(), repo: data.get('repo').trim(), token: data.get('token').trim() };
    localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
    connect();
    try {
      snap = await repo.latest();
      toast('Connected.', 'ok');
      location.hash = '#/';
      await render();
    } catch (e) {
      toast(explain(e), 'error', 9000);
    }
  },

  'new-project': async (form, data) => {
    const title = data.get('title').trim();
    const pid = (data.get('id').trim() || M.slugify(title) || `project-${M.randomTag(4)}`).replace(/[^a-z0-9-]/g, '-');
    if (snap.has(M.paths.project(pid))) return toast(`A project with id "${pid}" already exists.`, 'error');
    const skills = snap.dirs('skills').filter((n) => snap.has(`skills/${n}/SKILL.md`));
    await act('Creating project', () => repo.commit(`studio: new project ${pid}`, (s) => {
      if (s.has(M.paths.project(pid))) throw new Error(`Project "${pid}" already exists.`);
      return [
        { path: M.paths.project(pid), json: { id: pid, title, description: data.get('description').trim(), created_at: M.nowIso(), default_skills: skills.filter((n) => n === 'chandas-check') } },
        { path: M.paths.kavya(pid), json: M.emptyKavya(title) },
        { path: M.paths.projectInstructions(pid), text: `# ${title}: project instructions\n\nRules for this project only (characters, narrative plan, preferred metres, tone).\n` },
      ];
    }).then((sha) => { navigateAfter(link('p', pid)); return sha; }));
  },

  async generate(form, data) {
    const parent = data.get('parent');
    const base = {
      type: 'compose',
      title: data.get('title').trim(),
      brief: data.get('brief').trim(),
      chandas: data.get('chandas').trim(),
      count: Number(data.get('count')) || 1,
      instructions: data.get('instructions').trim(),
      skills: data.getAll('skill'),
      context: { sarga: data.get('sarga'), include_kavya: data.get('include_kavya') === 'on' },
      parent: parent ? { instance: parent, candidates: [] } : null,
    };
    const variants = Number(data.get('variants')) || 1;
    await act('Sending to Claude', async () => {
      const { sha, ids } = await createJobs(ctx.pid, base, variants);
      navigateAfter(ids.length === 1 ? link('p', ctx.pid, 'i', ids[0]) : link('p', ctx.pid, 'instances'));
      return sha;
    });
  },

  async review(form, data, submitter) {
    const op = submitter?.value;
    const ids = selectedCandidates(form);
    if (!ids.length) return toast('Select at least one candidate first.');
    const { pid, iid } = ctx;
    const at = M.nowIso();
    const reviewPath = M.paths.file(pid, iid, 'review.json');
    if (op === 'approve') {
      const sargaId = data.get('sarga');
      await act(`Approving ${ids.length} verse(s)`, () => repo.commit(`studio: approve ${ids.join(', ')} from ${iid} into the kavya`, async (s) => {
        const [kavya, review, cands] = await Promise.all([
          s.json(M.paths.kavya(pid)), s.json(reviewPath, {}), s.json(M.paths.file(pid, iid, 'candidates.json')),
        ]);
        const chosen = cands.candidates.filter((c) => ids.includes(c.id));
        const out = M.approve(kavya, review, { instance: iid, candidates: chosen, sargaId, by: me(), at });
        return [{ path: M.paths.kavya(pid), json: out.kavya }, { path: reviewPath, json: out.review }];
      }));
    } else if (op === 'reject') {
      await act('Rejecting', () => repo.commit(`studio: reject ${ids.join(', ')} in ${iid}`, async (s) =>
        [{ path: reviewPath, json: M.reject(await s.json(reviewPath, {}), ids, { by: me(), at }) }]));
    } else if (op === 'reset') {
      await act('Clearing decision', () => repo.commit(`studio: clear decision on ${ids.join(', ')} in ${iid}`, async (s) => {
        const review = await s.json(reviewPath, {});
        const approved = ids.filter((id) => review[id]?.state === 'approved');
        if (approved.length) throw new Error(`Approved verses (${approved.join(', ')}) are in the kavya; use "Send back to staging" on the verse there.`);
        return [{ path: reviewPath, json: M.resetReview(review, ids) }];
      }));
    }
  },

  async revise(form, data) {
    const ids = data.get('ids').split(',').filter(Boolean);
    const inst = await loadInstance(ctx.pid, ctx.iid);
    const r = inst.request;
    const base = {
      type: 'revise',
      title: `${r.title || ctx.iid}: revision`,
      brief: r.brief || '',
      chandas: data.get('chandas').trim() || r.chandas || '',
      count: ids.length,
      instructions: r.instructions || '',
      feedback: data.get('feedback').trim(),
      skills: r.skills || [],
      context: r.context || {},
      parent: { instance: ctx.iid, candidates: ids },
    };
    await act('Sending revision to Claude', async () => {
      const { sha, ids: created } = await createJobs(ctx.pid, base, 1);
      navigateAfter(link('p', ctx.pid, 'i', created[0]));
      return sha;
    });
  },

  async upload(form) {
    const files = [...form.querySelector('input[type=file]').files];
    const tooBig = files.filter((f) => f.size > MAX_UPLOAD);
    if (tooBig.length) return toast(`Too large for upload (limit 90 MB): ${tooBig.map((f) => f.name).join(', ')}`, 'error');
    const changes = [];
    for (const f of files) {
      changes.push({ path: `${M.paths.sources(ctx.pid)}/${M.safeFileName(f.name)}`, base64: bytesToBase64(new Uint8Array(await f.arrayBuffer())) });
    }
    await act(`Uploading ${files.length} file(s)`, () => repo.commit(`studio: add source ${files.map((f) => f.name).join(', ')}`, () => changes));
  },

  async skills(form, data) {
    const chosen = data.getAll('skill');
    await act('Saving skill defaults', () => repo.commit(`studio: default skills for ${ctx.pid}: ${chosen.join(', ') || 'none'}`, async (s) => {
      const project = await s.json(M.paths.project(ctx.pid));
      return [{ path: M.paths.project(ctx.pid), json: { ...project, default_skills: chosen } }];
    }));
  },

  async instructions(form, data) {
    const path = data.get('path');
    const text = data.get('text').replace(/\r\n/g, '\n');
    await act('Saving instructions', () => repo.commit(`studio: update ${path}`, () => [{ path, text: text.endsWith('\n') ? text : text + '\n' }]));
  },

  async 'edit-verse'(form, data) {
    const id = data.get('verse');
    const text = data.get('text').replace(/\r\n/g, '\n').trim();
    await act('Saving verse', () => repo.commit(`studio: edit verse ${id}`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.editVerse(await s.json(M.paths.kavya(ctx.pid)), id, text, { by: me(), at: M.nowIso() }) }]));
  },

  async 'move-to-sarga'(form, data) {
    const id = data.get('verse');
    await act('Moving verse', () => repo.commit(`studio: move verse ${id}`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.moveVerseToSarga(await s.json(M.paths.kavya(ctx.pid)), id, data.get('sarga')) }]));
  },

  async ingest(form, data) {
    const path = data.get('path');
    const pages = data.get('pages').trim();
    const base = {
      type: 'ingest', title: `Transcribe ${path.split('/').pop()}${pages ? ` pp. ${pages}` : ''}`,
      source: path, pages, instructions: data.get('instructions').trim(), skills: [], context: {}, parent: null,
    };
    await act('Sending to Claude', async () => {
      const { sha, ids } = await createJobs(ctx.pid, base, 1);
      navigateAfter(link('p', ctx.pid, 'i', ids[0]));
      return sha;
    });
  },
};

const actions = {
  forget() {
    cfg.token = '';
    localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
    connect();
    render();
  },
  'close-dialog': () => closeDialog(),
  'verse-menu': (el) => { const r = el.getBoundingClientRect(); showMenu(el.dataset.verse, r.left, r.bottom); },
  origin: (el) => { hideMenu(); showOrigin(el.dataset.verse); },

  async 'edit-verse'(el) {
    hideMenu();
    const kavya = await snap.json(M.paths.kavya(ctx.pid));
    const f = M.findVerse(kavya, el.dataset.verse);
    openDialog(html`<h2>Edit verse ${f.sargaIndex + 1}.${f.verseIndex + 1}</h2>
      <form data-form="edit-verse" class="stack"><input type="hidden" name="verse" value="${f.verse.id}">
        <textarea name="text" rows="5" class="dev">${f.verse.text}</textarea>
        <p class="muted">The previous text is kept in the verse's history.</p>
        <div class="row"><button class="primary">Save</button><button type="button" data-action="close-dialog">Cancel</button></div></form>`);
  },

  'move-verse': async (el) => {
    hideMenu();
    const id = el.dataset.verse;
    const delta = Number(el.dataset.delta);
    await act('Moving verse', () => repo.commit(`studio: move verse ${id} ${delta < 0 ? 'up' : 'down'}`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.moveVerse(await s.json(M.paths.kavya(ctx.pid)), id, delta) }]));
  },

  async 'move-to-sarga'(el) {
    hideMenu();
    const kavya = await snap.json(M.paths.kavya(ctx.pid));
    openDialog(html`<h2>Move verse to sarga</h2>
      <form data-form="move-to-sarga" class="stack"><input type="hidden" name="verse" value="${el.dataset.verse}">
        <select name="sarga">${kavya.sargas.map((s) => html`<option value="${s.id}">${s.title}</option>`)}</select>
        <div class="row"><button class="primary">Move (to the end)</button><button type="button" data-action="close-dialog">Cancel</button></div></form>`);
  },

  async unapprove(el) {
    hideMenu();
    const id = el.dataset.verse;
    if (!confirm('Remove this verse from the mahākāvya? Its candidate goes back to "pending" in its instance. (You can Undo this in History.)')) return;
    await act('Sending verse back to staging', () => repo.commit(`studio: send verse ${id} back to staging`, async (s) => {
      const { kavya, verse } = M.removeVerse(await s.json(M.paths.kavya(ctx.pid)), id);
      const changes = [{ path: M.paths.kavya(ctx.pid), json: kavya }];
      const o = verse.origin;
      const reviewPath = o?.instance && M.paths.file(ctx.pid, o.instance, 'review.json');
      if (reviewPath && s.has(reviewPath)) {
        changes.push({ path: reviewPath, json: M.resetReview(await s.json(reviewPath, {}), [o.candidate]) });
      }
      return changes;
    }));
  },

  async 'add-sarga'() {
    const title = prompt('Title of the new sarga (e.g. द्वितीयः सर्गः):');
    if (!title?.trim()) return;
    await act('Adding sarga', () => repo.commit(`studio: add sarga "${title.trim()}"`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.addSarga(await s.json(M.paths.kavya(ctx.pid)), title.trim()) }]));
  },

  async 'rename-sarga'(el) {
    const kavya = await snap.json(M.paths.kavya(ctx.pid));
    const s0 = kavya.sargas.find((s) => s.id === el.dataset.sarga);
    const title = prompt('New title for this sarga:', s0?.title || '');
    if (!title?.trim()) return;
    await act('Renaming sarga', () => repo.commit(`studio: rename sarga to "${title.trim()}"`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.renameSarga(await s.json(M.paths.kavya(ctx.pid)), el.dataset.sarga, title.trim()) }]));
  },

  'select-all': () => {
    document.querySelectorAll('.candidate.pending input[name=cand]').forEach((i) => { i.checked = true; });
  },

  async 'revise-dialog'() {
    const ids = selectedCandidates($('form[data-form=review]'));
    if (!ids.length) return toast('Select the candidates to revise first.');
    const inst = await loadInstance(ctx.pid, ctx.iid);
    openDialog(html`<h2>Revise ${ids.join(', ')}</h2>
      <form data-form="revise" class="stack"><input type="hidden" name="ids" value="${ids.join(',')}">
        <label>What should change?<textarea name="feedback" rows="5" required class="dev" placeholder="e.g. the second half is weak; use a richer upamā; keep the metre"></textarea></label>
        <label>Metre${metreOptions(inst.request.chandas || '')}</label>
        <div class="row"><button class="primary">Send to Claude</button><button type="button" data-action="close-dialog">Cancel</button></div></form>`);
  },

  async ring(el) {
    const iid = el.dataset.iid;
    const r = (await loadInstance(ctx.pid, iid)).request;
    await act('Asking Claude again', async () => {
      const sha = await repo.commit(`studio: re-queue ${iid}`, () => [
        { path: M.paths.file(ctx.pid, iid, 'status.json'), json: { state: 'queued', updated_at: M.nowIso(), message: 're-queued' } }]);
      await ringDoorbell(ctx.pid, r);
      return sha;
    });
  },

  ingest(el) {
    openDialog(html`<h2>Transcribe with Claude</h2>
      <p>${el.dataset.path}</p>
      <form data-form="ingest" class="stack"><input type="hidden" name="path" value="${el.dataset.path}">
        <label>Pages <small>(e.g. 1-20; large books work best in chunks of 20-40 pages)</small><input name="pages" placeholder="all"></label>
        <label>Notes for Claude<textarea name="instructions" rows="2" placeholder="e.g. skip the Hindi commentary"></textarea></label>
        <div class="row"><button class="primary">Send to Claude</button><button type="button" data-action="close-dialog">Cancel</button></div></form>`);
  },

  async undo(el) {
    const sha = el.dataset.sha;
    if (!confirm('Undo this step? The files it changed go back to how they were before it.')) return;
    await act('Undoing', async () => {
      try {
        return await repo.revert(sha);
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e;
        if (!confirm(`These files were changed again after that step:\n\n${e.paths.join('\n')}\n\nUndo anyway? The later changes to these files will be lost too.`)) throw new Error('Undo cancelled.');
        return repo.revert(sha, { force: true });
      }
    });
  },
};

// ---------------------------------------------------------------- events
document.addEventListener('click', (e) => {
  const menu = $('#menu');
  if (!menu.hidden && !menu.contains(e.target)) hideMenu();
  const el = e.target.closest('[data-action]');
  if (!el || !actions[el.dataset.action]) return;
  if (el.tagName !== 'A') e.preventDefault();
  Promise.resolve(actions[el.dataset.action](el, e)).catch((err) => toast(explain(err), 'error', 9000));
});

document.addEventListener('contextmenu', (e) => {
  const verse = e.target.closest('.verse');
  if (!verse) return;
  e.preventDefault();
  const x = e.clientX || verse.getBoundingClientRect().left;
  const y = e.clientY || verse.getBoundingClientRect().bottom;
  showMenu(verse.dataset.verse, x, y);
});

document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideMenu(); });

document.addEventListener('submit', (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form || !forms[form.dataset.form]) return;
  e.preventDefault();
  delete form.dataset.dirty;
  Promise.resolve(forms[form.dataset.form](form, new FormData(form), e.submitter)).catch((err) => toast(explain(err), 'error', 9000));
});

document.addEventListener('input', (e) => { const f = e.target.closest('form'); if (f) f.dataset.dirty = '1'; });

window.addEventListener('hashchange', render);

$('#banner-refresh').addEventListener('click', async () => { snap = await repo.latest(); render(); });

// Poll for changes (Claude finishing, other people's edits). Never re-render under someone's typing.
function isEditing() {
  return $('#dialog').open || !$('#menu').hidden || busy || !!document.querySelector('form[data-dirty]');
}
setInterval(async () => {
  if (!repo || !snap || document.hidden || busy) return;
  try {
    const sha = await repo.headSha();
    if (sha === snap.sha) { $('#sync').textContent = `Synced ${new Date().toLocaleTimeString()}`; return; }
    issuesCache = null;
    if (isEditing()) { $('#banner').hidden = false; return; }
    snap = await repo.snapshot(sha);
    await render();
  } catch { $('#sync').textContent = 'Offline?'; }
}, POLL_MS);

render();
