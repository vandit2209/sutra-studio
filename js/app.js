// Sutra Studio: the website. Reads and writes the private content repository through the GitHub API.
import { Repo, ConflictError, GitHubError, bytesToBase64 } from './github.js';
import * as M from './model.js';
import { renderMarkdown } from './md.js';
import { t, getLang, setLang, LANG_NAMES } from './i18n.js';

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

const POLL_MS = (window.STUDIO_DEFAULTS || {}).pollMs || 15000;
const MAX_UPLOAD = 90 * 1024 * 1024;
const SMALL_SCREEN = '(max-width: 640px), (pointer: coarse)';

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
/** A translation that contains markup (from our own dictionary); its variables are escaped. */
const th = (key, vars = {}) => raw(t(key, Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, fmt(v)]))));
const locale = () => (getLang() === 'gu' ? 'gu-IN' : undefined);
const when = (d) => (d ? new Date(d).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' }) : '');
const $ = (sel, root = document) => root.querySelector(sel);
/** Translate a value from a fixed set (state, type); unknown values are shown as they are. */
const tv = (prefix, value) => { if (!value) return ''; const s = t(`${prefix}.${value}`); return s === `${prefix}.${value}` ? value : s; };
const typeName = (type) => tv('type', type);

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

// ---------------------------------------------------------------- page chrome (header, banner) in the current language
function paintChrome() {
  const lang = getLang();
  document.documentElement.lang = lang;
  $('#nav-settings').textContent = t('nav.settings');
  $('#banner-text').textContent = t('banner.text');
  $('#banner-refresh').textContent = t('banner.refresh');
  const other = lang === 'gu' ? 'en' : 'gu';
  const toggle = $('#lang-toggle');
  toggle.textContent = LANG_NAMES[other];
  toggle.lang = other;
  toggle.dataset.lang = other;
}
// ---------------------------------------------------------------- a newer site published while this page is open
// The publish script writes version.json (the fingerprint of site/). A page loaded from an older
// version offers a reload, so nobody keeps creating requests from outdated code.
let siteVersion = null;
async function checkSiteVersion() {
  try {
    const res = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const { version } = await res.json();
    if (!version) return;
    if (siteVersion === null) siteVersion = version;
    else if (version !== siteVersion) {
      $('#update-text').textContent = t('update.text');
      $('#update-reload').textContent = t('update.reload');
      $('#update-banner').hidden = false;
    }
  } catch { /* offline, or no version.json when run locally */ }
}
$('#update-reload').addEventListener('click', () => location.reload());

const synced = () => { $('#sync').textContent = t('sync.synced', { time: new Date().toLocaleTimeString(locale(), { timeStyle: 'short' }) }); };

// ---------------------------------------------------------------- feedback UI
function toast(message, kind = 'info', ms = 4000) {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  box.appendChild(el);
  while (box.children.length > 3) box.firstElementChild.remove(); // keep the newest few
  if (ms) setTimeout(() => el.remove(), ms);
  return el;
}

function explain(e) {
  if (e instanceof GitHubError) {
    if (e.status === 401) return t('err.token');
    if (e.status === 403 || e.status === 404) return t('err.access', { msg: e.message, repo: repo?.fullName || '' });
    return t('err.github', { status: e.status, msg: e.message });
  }
  return e?.message || String(e);
}

let busy = false;
let pendingNav = null;
/** Ask act() to go to this page once the write has finished. */
const navigateAfter = (hash) => { pendingNav = hash; };
/**
 * Run a write, show progress, then reload the repository state and re-render. With `stay`, the page
 * is not re-rendered (so nothing typed into it is lost): `stay` runs instead, to update what it must.
 */
async function act(label, fn, { stay = null } = {}) {
  if (busy) { toast(t('act.wait')); return; }
  busy = true;
  document.body.classList.add('busy');
  const tst = toast(`${label}…`, 'info', 0);
  try {
    const sha = await fn();
    snap = sha ? await repo.snapshot(sha) : await repo.latest();
    tst.remove();
    toast(t('act.done', { label }), 'ok', 2500);
    if (stay) { await stay(); return; }
    closeDialog();
    const nav = pendingNav;
    pendingNav = null;
    if (nav && nav !== location.hash) location.hash = nav; // hashchange renders
    else await render();
  } catch (e) {
    tst.remove();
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
let scrolledFor = null;
const RETURN_KEY = 'sutra-studio-return';
/** A link that opens the mahākāvya scrolled to a chapter, section, subsection or verse. */
const shareUrl = (id) => `${location.origin}${location.pathname}${link('p', ctx.pid, 'kavya')}?at=${encodeURIComponent(id)}`;
async function render() {
  const seq = ++renderSeq;
  const { parts, query } = parseRoute();
  ctx = { query };
  const app = $('#app');
  paintChrome();
  hideMenu();
  $('#who').textContent = cfg.name ? `${cfg.name} · ${repo?.fullName || ''}` : '';
  if (!repo && parts[0] !== 'settings' && location.hash.length > 2) sessionStorage.setItem(RETURN_KEY, location.hash);
  if (!repo || parts[0] === 'settings') { app.innerHTML = fmt(viewSettings()); paintPdf(); return; }
  try {
    if (!snap) {
      app.innerHTML = fmt(html`<p class="muted">${t('loading')}</p>`);
      snap = await repo.latest();
    }
    let view;
    if (parts[0] === 'p' && parts[1]) {
      ctx.pid = parts[1];
      if (!snap.has(M.paths.project(ctx.pid))) view = html`<p>${t('err.notFound')} <a href="#/">${t('err.allProjects')}</a></p>`;
      else if (parts[2] === 'i' && parts[3]) { ctx.iid = parts[3]; view = await viewInstance(); }
      else if (parts[2] === 'kavis' && parts[3]) { ctx.tab = 'kavis'; ctx.kavi = parts[3]; view = await viewProject(); }
      else { ctx.tab = parts[2] || 'kavya'; view = await viewProject(); }
    } else {
      view = await viewHome();
    }
    if (seq !== renderSeq) return; // a newer render started meanwhile
    hideMenu();
    app.innerHTML = fmt(view);
    document.body.classList.remove('has-bulkbar');
    paintPdf();
    synced();
    $('#banner').hidden = true;
    // Scroll to a candidate (?c=) or a chapter/section/verse (?at=) once per address, not on every refresh.
    if (location.hash !== scrolledFor) {
      scrolledFor = location.hash;
      const c = query.get('c');
      const at = query.get('at');
      const el = (c && document.getElementById(`cand-${c}`)) || (at && (document.getElementById(`verse-${at}`) || document.getElementById(`sarga-${at}`)));
      if (el) { el.scrollIntoView({ block: c ? 'center' : 'start' }); el.classList.add('flash'); }
    }
    updateContents();
  } catch (e) {
    if (seq !== renderSeq) return;
    app.innerHTML = fmt(html`<div class="panel error"><h2>${t('err.load')}</h2><p>${explain(e)}</p>
      <p><a href="#/settings">${t('err.openSettings')}</a></p></div>`);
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
  // An automatic study says in choice.json which poet and passage Claude picked.
  const choice = request.type === 'study' && !request.kavi ? await snap.json(f('choice.json'), null) : null;
  const named = Boolean(request.title?.trim() || candidates?.title?.trim() || choice?.title?.trim());
  return {
    iid, request, status, candidates, review, notes, choice, kavi: request.kavi || choice?.kavi || '',
    state: M.displayState(status), title: M.jobTitle(request, candidates || choice), named, progress: M.progress(candidates),
  };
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
    <h1>${t('settings.title')}</h1>
    <p>${t('settings.intro')}</p>
    <form data-form="settings" class="stack">
      <label>${t('settings.name')} <small>${t('settings.nameHint')}</small><input name="name" required value="${cfg.name}" autocomplete="name"></label>
      <label>${t('settings.owner')}<input name="owner" required value="${cfg.owner}" placeholder="github-user" autocapitalize="off"></label>
      <label>${t('settings.repo')}<input name="repo" required value="${cfg.repo}" placeholder="sanskrit-sutra-generation" autocapitalize="off"></label>
      <label>${t('settings.token')}<input name="token" type="password" required value="${cfg.token}" autocomplete="off" placeholder="github_pat_…"></label>
      <div class="row"><button class="primary">${t('settings.save')}</button>
        ${repo ? html`<button type="button" data-action="forget">${t('settings.forget')}</button>` : ''}</div>
    </form>
    <details class="help"><summary>${t('settings.how')}</summary>
      <ol>
        <li>${th('settings.step1')}</li>
        <li>${th('settings.step2', { repo: cfg.repo || 'sanskrit-sutra-generation' })}</li>
        <li>${th('settings.step3')}</li>
        <li>${t('settings.step4')}</li>
      </ol>
      <p>${th('settings.warn')}</p>
    </details>
  </section>`;
}

async function viewHome() {
  const pids = snap.dirs('projects').filter((pid) => snap.has(M.paths.project(pid)));
  const cards = await Promise.all(pids.map(async (pid) => {
    const { project, kavya } = await loadProject(pid);
    const instances = await loadInstances(pid);
    const verses = M.verseCount(kavya);
    const active = instances.filter((i) => i.state === 'queued' || i.state === 'running').length;
    const toReview = instances.filter((i) => i.state === 'done' && M.reviewCounts(i.candidates, i.review).pending > 0).length;
    return html`<a class="card" href="${link('p', pid)}">
      <h2 class="dev">${project.title}</h2>
      <p class="muted">${project.description || ''}</p>
      <p>${t('home.stats', { n: verses, s: kavya.sargas.length })}</p>
      <p>${active ? html`<span class="badge running">${t('home.generating', { n: active })}</span>` : ''}
         ${toReview ? html`<span class="badge done">${t('home.toReview', { n: toReview })}</span>` : ''}</p>
    </a>`;
  }));
  return html`<section>
    <h1>${t('home.title')}</h1>
    <div class="cards">${cards.length ? cards : html`<p class="muted">${t('home.empty')}</p>`}</div>
  </section>
  <section class="panel narrow">
    <h2>${t('home.new')}</h2>
    <form data-form="new-project" class="stack">
      <label>${t('home.titleField')} <small>${t('home.titleHint')}</small><input name="title" required placeholder="e.g. गुरुगुणमहाकाव्यम्"></label>
      <label>${t('home.id')} <small>${t('home.idHint')}</small><input name="id" pattern="([a-z0-9]|-)*" placeholder="guru-guna-mahakavya" autocapitalize="off"></label>
      <label>${t('home.description')}<textarea name="description" rows="2"></textarea></label>
      <button class="primary">${t('home.create')}</button>
    </form>
  </section>`;
}

const TABS = ['kavya', 'generate', 'instances', 'sources', 'kavis', 'skills', 'instructions', 'history'];

function projectHeader(project, active) {
  return html`<header class="project-head">
    <p class="crumbs"><a href="#/">${t('home.title')}</a> /</p>
    <h1 class="dev">${project.title}</h1>
    <nav class="tabs">${TABS.map((k) => html`<a href="${link('p', project.id || ctx.pid, k)}" class="${k === active ? 'active' : ''}">${t(`tab.${k}`)}</a>`)}</nav>
  </header>`;
}

async function viewProject() {
  const page = ctx;
  const { project, kavya } = await loadProject(ctx.pid);
  if (page.tab === 'kavya') Object.assign(page, { project, kavya });
  const body = {
    kavya: () => tabKavya(kavya),
    generate: () => tabGenerate(project, kavya),
    instances: () => tabInstances(),
    sources: () => tabSources(),
    kavis: () => (ctx.kavi ? viewKavi(ctx.kavi) : tabKavis()),
    skills: () => tabSkills(project),
    instructions: () => tabInstructions(),
    history: () => tabHistory(),
  }[ctx.tab];
  if (!body) return html`<p>${t('unknown.tab')}</p>`;
  return html`${projectHeader({ ...project, id: ctx.pid }, ctx.tab)}${await body()}`;
}

function headingRow(h, num) {
  const more = html`<button class="icon more" title="${t('kavya.options')}" aria-label="${t('kavya.options')}" data-action="heading-menu" data-heading="${h.id}">⋯</button>`;
  const title = h.kind === 'section' ? html`<h3 class="dev">${h.title}</h3>` : html`<h4 class="dev">${h.title}</h4>`;
  return html`<div class="heading ${h.kind}" id="verse-${h.id}" tabindex="0" data-heading="${h.id}">
    <div class="num">${num}</div>${title}${more}</div>`;
}

function tabKavya(kavya) {
  const contents = [];
  const sargas = kavya.sargas.map((s, si) => {
    const nums = M.numberSarga(s, si);
    const entry = (item, kind, number) => html`<a class="dev ${kind}" href="${shareUrl(item.id)}"
      data-target="${kind === 'chapter' ? 'sarga' : 'verse'}-${item.id}"><span>${number}</span>${item.title}</a>`;
    contents.push(entry(s, 'chapter', si + 1));
    for (const h of s.verses.filter(M.isHeading)) contents.push(entry(h, h.kind, nums.get(h.id)));
    const hasVerses = s.verses.some((v) => !M.isHeading(v));
    return html`<section class="sarga" id="sarga-${s.id}" tabindex="-1">
    <h2 class="dev">${s.title}
      <button class="icon" title="${t('kavya.rename')}" aria-label="${t('kavya.rename')}" data-action="rename-sarga" data-sarga="${s.id}">✎</button>
      <button class="icon" title="${t('share.copy')}" aria-label="${t('share.copy')}" data-action="copy-link" data-at="${s.id}">🔗</button>
      ${hasVerses ? html`<button class="icon" title="${t('pdf.of')}" aria-label="${t('pdf.of')}" data-action="pdf-of" data-at="${s.id}">📄</button>` : ''}
      <button class="icon" title="${t('sarga.remove')}" aria-label="${t('sarga.remove')}" data-action="remove-sarga" data-sarga="${s.id}">🗑</button></h2>
    ${s.verses.map((v) => (M.isHeading(v) ? headingRow(v, nums.get(v.id)) : html`<article class="verse" id="verse-${v.id}" tabindex="0" data-verse="${v.id}" data-origin="${v.origin?.instance || ''}">
        <div class="num">${nums.get(v.id)}</div>
        <div class="text dev">${v.text}</div>
        <button class="icon more" title="${t('kavya.options')}" aria-label="${t('kavya.options')}" data-action="verse-menu" data-verse="${v.id}">⋯</button>
      </article>`))}
    ${hasVerses ? '' : html`<p class="muted">${t('kavya.empty')}</p>`}
    <p class="sarga-tools">
      <button data-action="add-heading" data-kind="section" data-sarga="${s.id}">${t('kavya.addSection')}</button>
      <button data-action="add-heading" data-kind="subsection" data-sarga="${s.id}">${t('kavya.addSubsection')}</button>
    </p>
  </section>`;
  });
  return html`<div class="kavya-layout">
    ${contents.length ? html`<aside class="contents">
      <button type="button" aria-expanded="false" aria-controls="contents-list">${t('kavya.contents')}</button>
      <nav id="contents-list" aria-label="${t('kavya.contents')}">
        <strong>${t('kavya.contents')}</strong>${contents}
      </nav>
    </aside>` : ''}
    <div class="kavya-text">
      <p class="muted hint">${t('kavya.hint')}</p>
      ${sargas}
      <p><button data-action="add-sarga">${t('kavya.addSarga')}</button></p>
    </div>
  </div>`;
}

// Follow the last heading to reach the reading area, keeping it visible in the sidebar.
function updateContents() {
  const list = $('#contents-list');
  if (!list) return;
  const top = parseFloat(getComputedStyle($('.sarga')).scrollMarginTop) + 1;
  let current = $('a', list);
  for (const item of list.querySelectorAll('a')) {
    if (document.getElementById(item.dataset.target).getBoundingClientRect().top > top) break;
    current = item;
  }
  const previous = $('[aria-current]', list);
  if (previous === current) return;
  previous?.removeAttribute('aria-current');
  current.setAttribute('aria-current', 'location');
  const bounds = list.getBoundingClientRect();
  const row = current.getBoundingClientRect();
  if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
  if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
}

window.addEventListener('scroll', updateContents, { passive: true });

function closeContents() {
  $('.contents button[aria-expanded="true"]')?.setAttribute('aria-expanded', 'false');
}

// ---------------------------------------------------------------- PDF / copy of a range of verses
/**
 * The range being chosen: { from, to, awaitingEnd, small }, or null when the panel is closed. The panel
 * is not a dialog: the verses stay readable and scrollable behind it, and tapping them sets the range.
 */
let pick = null;

/** Show the floating button or the panel for the page now on screen, and mark the range in the text. */
function paintPdf() {
  const kavya = ctx.kavya;
  clearPrint();
  if (!kavya) pick = null;
  const all = kavya ? M.flatVerses(kavya) : [];
  if (pick) { // a refresh may have removed a chosen verse
    const has = (id) => all.some((v) => v.id === id);
    if (!has(pick.from) || !has(pick.to)) pick = null;
  }
  const fab = $('#pdf-fab');
  fab.hidden = !all.length || !!pick;
  fab.title = t('pdf.open');
  fab.setAttribute('aria-label', t('pdf.open'));
  document.body.classList.toggle('picking', !!pick);
  const panel = $('#pdf-panel');
  panel.hidden = !pick;
  const a = pick ? all.findIndex((v) => v.id === pick.from) : -1;
  const b = pick ? all.findIndex((v) => v.id === pick.to) : -1;
  all.forEach((v, i) => {
    const el = document.getElementById(`verse-${v.id}`);
    el?.classList.toggle('in-range', !!pick && i >= a && i <= b);
    el?.classList.toggle('range-start', !!pick && i === a);
    el?.classList.toggle('range-end', !!pick && i === b);
  });
  if (!pick) { panel.innerHTML = ''; return; }
  document.body.style.setProperty('--range-start', JSON.stringify(t('pdf.start')));
  document.body.style.setProperty('--range-end', JSON.stringify(t('pdf.end')));
  const focused = panel.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  panel.setAttribute('aria-label', t('pdf.title'));
  panel.classList.toggle('small', !!pick.small);
  panel.innerHTML = fmt(pdfPanel(kavya, all, a, b));
  if (focused) panel.querySelector(`[data-key="${focused}"]`)?.focus();
  document.body.style.setProperty('--panel-h', `${panel.offsetHeight}px`);
}

function pdfPanel(kavya, all, a, b) {
  const n = b - a + 1;
  const same = (r) => r && r.from === pick.from && r.to === pick.to;
  // Chapters, sections and subsections that hold verses, and the one the range equals now (if any).
  const groups = [{ id: '', label: t('pdf.whole') }];
  kavya.sargas.forEach((s, si) => {
    const nums = M.numberSarga(s, si);
    groups.push({ id: s.id, label: `${si + 1}. ${s.title}` });
    for (const h of s.verses.filter(M.isHeading)) {
      groups.push({ id: h.id, label: `${'\u00a0'.repeat(h.kind === 'subsection' ? 8 : 4)}${nums.get(h.id)} ${h.title}` });
    }
  });
  const usable = groups.map((g) => ({ ...g, range: M.groupRange(kavya, g.id) })).filter((g) => g.range);
  const chosen = usable.find((g) => g.id === pick.group && same(g.range)) || usable.find((g) => same(g.range));
  const verseSelect = (key, selected) => html`<select data-pdf="${key}" data-key="${key}">${M.rangeContent(kavya, all[0].id, all[all.length - 1].id).map((s) => html`<optgroup label="${s.title}">${s.items.map((v) => (v.kind === 'verse'
    ? html`<option value="${v.id}" ${v.id === selected ? 'selected' : ''}>${v.number}  ${v.text.split('\n')[0]}</option>`
    : ''))}</optgroup>`)}</select>`;
  const icon = (action, key, label, sign, extra = '') => html`<button type="button" class="icon" data-action="${action}" data-key="${key}" ${extra} title="${label}" aria-label="${label}">${sign}</button>`;
  return html`<div class="pdf-head">
      <p class="pdf-status" aria-live="polite"><b>${n === 1 ? all[a].number : t('pdf.range', { from: all[a].number, to: all[b].number })}</b> · ${t('pdf.count', { n })}</p>
      ${icon('pdf-size', 'size', t(pick.small ? 'pdf.more' : 'pdf.less'), pick.small ? '▴' : '▾')}
      ${icon('pdf-close', 'close', t('pdf.close'), '✕')}
    </div>
    <p class="pdf-hint">${t(pick.awaitingEnd ? 'pdf.hintEnd' : 'pdf.hintStart')}</p>
    <div class="pdf-fields">
      <label class="pdf-what">${t('pdf.what')}<select data-pdf="group" data-key="group">
        ${chosen ? '' : html`<option value="-" selected>${t('pdf.custom')}</option>`}
        ${usable.map((g) => html`<option value="${g.id}" ${g === chosen ? 'selected' : ''}>${g.label}</option>`)}</select></label>
      <label>${t('pdf.from')}<span class="with-new">${verseSelect('from', pick.from)}${icon('pdf-show', 'show-from', t('pdf.showFrom'), '👁', raw('data-end="from"'))}</span></label>
      <label>${t('pdf.to')}<span class="with-new">${verseSelect('to', pick.to)}${icon('pdf-show', 'show-to', t('pdf.showTo'), '👁', raw('data-end="to"'))}</span></label>
    </div>
    <div class="pdf-actions"><button type="button" data-action="pdf-copy" data-key="copy">${t('pdf.copy')}</button>
      <button type="button" class="primary" data-action="pdf-make" data-key="make">${t('pdf.make')}</button></div>`;
}

/** Take a whole chapter, section or subsection, a single verse, or ('') the whole work. */
function pickGroup(id) {
  const range = ctx.kavya && M.groupRange(ctx.kavya, id);
  if (!range) { toast(t('pdf.empty')); return; }
  if (!pick) document.fonts?.load('600 1em "Noto Serif Devanagari"', 'अ'); // the PDF's headings need it
  pick = { ...range, group: id, awaitingEnd: false, small: pick?.small };
  paintPdf();
}

/** A tap on a verse: the first sets a new start, the second the end (in either direction). */
function pickVerse(id) {
  const order = M.flatVerses(ctx.kavya).map((v) => v.id);
  if (pick.awaitingEnd) {
    const [from, to] = [pick.from, id].sort((x, y) => order.indexOf(x) - order.indexOf(y));
    Object.assign(pick, { from, to, group: null, awaitingEnd: false });
  } else Object.assign(pick, { from: id, to: id, group: null, awaitingEnd: true });
  paintPdf();
}

/** A choice in the panel's From / To lists. The other end follows if the range would be reversed. */
function pickEnd(end, id) {
  const order = M.flatVerses(ctx.kavya).map((v) => v.id);
  Object.assign(pick, { [end]: id, group: null, awaitingEnd: false });
  if (order.indexOf(pick.from) > order.indexOf(pick.to)) pick[end === 'from' ? 'to' : 'from'] = id;
  paintPdf();
  showVerse(id);
}
const showVerse = (id) => document.getElementById(`verse-${id}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });

/** The section (or else chapter) of the first verse now on screen: where the reader is. */
function groupOnScreen() {
  const top = $('.top').getBoundingClientRect().bottom;
  const verses = [...document.querySelectorAll('.verse')];
  const id = (verses.find((el) => el.getBoundingClientRect().bottom > top + 20) || verses[verses.length - 1])?.dataset.verse;
  const f = id && M.findVerse(ctx.kavya, id);
  return f ? M.sectionOf(f.sarga, id) || f.sarga.id : '';
}

const printDoc = (project, chapters) => html`<h1>${project.title}</h1>
  ${chapters.map((s) => html`<section><h2>${s.title}</h2>${s.items.map((v) => (v.kind === 'verse'
    ? html`<div class="p-verse"><div class="p-text">${v.text}</div><div class="p-num">${v.number}</div></div>`
    : v.kind === 'section' ? html`<h3>${v.number} ${v.title}</h3>` : html`<h4>${v.number} ${v.title}</h4>`))}</section>`)}`;
/** Forget the last printed range, so that the browser's own print command prints the page again. */
function clearPrint() {
  document.body.classList.remove('print-range');
  $('#print').innerHTML = '';
}

function metreOptions(selected = '') {
  return html`<datalist id="metres">${METRES.map(([k, n]) => html`<option value="${k}">${n}</option>`)}</datalist>
    <input name="chandas" list="metres" value="${selected}" placeholder="${t('gen.metreAny')}" autocapitalize="off">`;
}

/** Options for "where do the verses go": each chapter, then its sections and subsections. */
function targetOptions(kavya, selected) {
  return kavya.sargas.map((s, si) => {
    const nums = M.numberSarga(s, si);
    return html`<option value="${s.id}" ${selected === s.id ? 'selected' : ''}>${si + 1}. ${s.title}</option>
      ${s.verses.filter(M.isHeading).map((h) => {
        const value = `${s.id}|${h.id}`;
        const indent = h.kind === 'subsection' ? '\u00a0'.repeat(8) : '\u00a0'.repeat(4);
        return html`<option value="${value}" ${selected === value ? 'selected' : ''}>${indent}${nums.get(h.id)} ${h.title}</option>`;
      })}`;
  });
}
/** The "where do the verses go" chooser, with a button to create a new chapter, section or subsection. */
const placePicker = (kavya, selected) => html`<span class="with-new"><select name="target">${targetOptions(kavya, selected)}</select>
  <button type="button" class="new-place" data-action="new-place" title="${t('place.newHint')}">${t('place.new')}</button></span>`;

// ---------------------------------------------------------------- new chapter / section / subsection
/** The picker the open "new place" form was opened from, and the kavya it was opened on. */
let placeCtx = null;

function placeForm(kavya, sargaId, sectionId) {
  const kind = (k) => html`<label class="${k}"><input type="radio" name="kind" value="${k}" ${k === 'section' ? 'checked' : ''}> <span>${t(`place.${k}`)}</span></label>`;
  return html`<h2>${t('place.title')}</h2>
    <form data-form="new-place" class="stack">
      <fieldset class="kinds"><legend>${t('place.what')}</legend>${['chapter', 'section', 'subsection'].map(kind)}</fieldset>
      <label data-for="section subsection">${t('place.inChapter')}
        <select name="sarga">${kavya.sargas.map((s, si) => html`<option value="${s.id}" ${s.id === sargaId ? 'selected' : ''}>${si + 1}. ${s.title}</option>`)}</select></label>
      <label data-for="subsection" class="section-pick">${t('place.inSection')}<select name="section" data-selected="${sectionId || ''}"></select></label>
      <p class="note no-sections" hidden>${t('place.noSections')}</p>
      <label data-for="chapter">${t('place.chapterName')}<input name="chapterTitle" class="dev" autocomplete="off"></label>
      <label data-for="chapter section">${t('place.sectionName')}<input name="sectionTitle" class="dev" autocomplete="off"></label>
      <label data-for="chapter section subsection">${t('place.subsectionName')} <small data-for="chapter section">${t('place.optional')}</small>
        <input name="subsectionTitle" class="dev" autocomplete="off"></label>
      <p class="place-preview dev"></p>
      <div class="row dialog-actions"><button class="primary">${t('place.create')}</button><button type="button" data-action="close-place">${t('cancel')}</button></div>
    </form>`;
}

/** Show the fields the chosen kind needs, list the chosen chapter's sections, and preview the result. */
function syncPlaceForm(form) {
  const f = form.elements;
  const kind = f.kind.value;
  const kavya = placeCtx.kavya;
  const si = kavya.sargas.findIndex((s) => s.id === f.sarga.value);
  const sarga = kavya.sargas[si];
  const sectionSel = f.section;
  if (sarga && sectionSel.dataset.sarga !== sarga.id) {
    const nums = M.numberSarga(sarga, si);
    const keep = sectionSel.value || sectionSel.dataset.selected;
    sectionSel.innerHTML = fmt(sarga.verses.filter((h) => h.kind === 'section')
      .map((h) => html`<option value="${h.id}" ${h.id === keep ? 'selected' : ''}>${nums.get(h.id)} ${h.title}</option>`));
    sectionSel.dataset.sarga = sarga.id;
  }
  const noSections = kind === 'subsection' && !sectionSel.options.length;
  for (const el of form.querySelectorAll('[data-for]')) {
    const on = el.dataset.for.split(' ').includes(kind) && !(noSections && el.classList.contains('section-pick'));
    el.hidden = !on;
    for (const input of el.querySelectorAll('input, select')) input.disabled = !on;
  }
  f.chapterTitle.required = kind === 'chapter';
  f.sectionTitle.required = kind !== 'subsection';
  f.subsectionTitle.required = kind === 'subsection';
  form.querySelector('.no-sections').hidden = !noSections;
  form.querySelector('button.primary').disabled = noSections;
  // Preview: where the new place lands and the numbers it gets.
  const preview = form.querySelector('.place-preview');
  preview.textContent = '';
  if (noSections) return;
  try {
    const name = (input) => input.value.trim() || '…';
    const out = M.addPlace(kavya, {
      kind, sargaId: f.sarga.value, sectionId: sectionSel.value,
      chapterTitle: name(f.chapterTitle), sectionTitle: name(f.sectionTitle),
      subsectionTitle: kind === 'subsection' ? name(f.subsectionTitle) : f.subsectionTitle.value,
    });
    const ni = out.kavya.sargas.findIndex((s) => s.id === out.sargaId);
    const s = out.kavya.sargas[ni];
    const nums = M.numberSarga(s, ni);
    const sec = M.sectionOf(s, out.headingId);
    const path = [`${ni + 1}. ${s.title}`, ...[sec, out.headingId !== sec ? out.headingId : null].filter(Boolean)
      .map((id) => `${nums.get(id)} ${s.verses.find((x) => x.id === id).title}`)];
    preview.textContent = t('place.preview', { path: path.join('  ›  ') });
  } catch { /* incomplete form: no preview */ }
}

const parseTarget = (value = '') => {
  const [sargaId, headingId] = value.split('|');
  return { sargaId, headingId: headingId || null };
};
/** The chooser value for a request's context, if that place still exists; else the last chapter. */
function contextTarget(kavya, context) {
  const sarga = kavya.sargas.find((s) => s.id === context?.sarga);
  if (!sarga) return kavya.sargas[kavya.sargas.length - 1]?.id;
  return context.section && sarga.verses.some((h) => h.id === context.section && M.isHeading(h)) ? `${sarga.id}|${context.section}` : sarga.id;
}

async function tabGenerate(project, kavya) {
  const [skills, kavis] = await Promise.all([loadSkills(), loadKavis()]);
  const parentId = ctx.query.get('parent');
  const parent = parentId ? await loadInstance(ctx.pid, parentId) : null;
  const pr = parent?.request || {};
  const enabled = new Set(parent ? pr.skills || [] : project.default_skills || []);
  const targetSel = contextTarget(kavya, pr.context);
  const parentLink = html`<a href="${link('p', ctx.pid, 'i', parentId || '')}">${parent?.title || parentId}</a>`;
  return html`<section class="panel narrow">
    <h2>${t('gen.title')}</h2>
    ${parent ? html`<p class="note">${th('gen.continuing', { link: parentLink })}</p>` : ''}
    <form data-form="generate" class="stack">
      <input type="hidden" name="parent" value="${parentId || ''}">
      <label>${t('gen.shortTitle')} <small>${t('gen.titleHint')}</small><input name="title" value="${parent?.named ? `${parent.title} ${t('gen.continued')}` : ''}" placeholder="e.g. गुरुवन्दना"></label>
      <label>${t('gen.subject')}<textarea name="brief" rows="3" required>${pr.brief || ''}</textarea></label>
      <div class="grid2">
        <label>${t('gen.metre')}${metreOptions(pr.chandas || '')}</label>
        <label>${t('gen.count')} <small>${t('gen.countHint')}</small><input name="count" type="number" inputmode="numeric" min="0" step="1" value="${pr.count ?? 5}"></label>
      </div>
      <label>${t('gen.directions')}<textarea name="instructions" rows="3">${pr.instructions || ''}</textarea></label>
      <div class="grid2">
        <label>${t('gen.sarga')}${placePicker(kavya, targetSel)}</label>
        <label>${t('gen.extra')} <small>${t('gen.extraHint')}</small>
          <select name="extra"><option value="0" selected>0</option><option value="1">1</option><option value="2">2</option></select></label>
      </div>
      <label class="check"><input type="checkbox" name="include_kavya" ${pr.context?.include_kavya === false ? '' : 'checked'}> ${t('gen.includeKavya')}</label>
      ${kavis.length ? html`<fieldset class="kavi-pick"><legend>${t('gen.kavis')}</legend>
        <p class="muted small">${t('gen.kavisHint')}</p>
        ${kavis.map((k) => html`<label class="check"><input type="checkbox" name="kavi" value="${k.id}" ${(pr.kavis || []).includes(k.id) ? 'checked' : ''}>
          <span><span class="dev">${k.name}</span> <small class="muted">${k.name_en}${k.studied ? '' : ` · ${t('kavi.notStudiedShort')}`}</small></span></label>`)}
      </fieldset>` : ''}
      <fieldset><legend>${t('gen.skills')}</legend>
        ${skills.length ? skills.map((s) => html`<label class="check" title="${s.description}"><input type="checkbox" name="skill" value="${s.dir}" ${enabled.has(s.dir) ? 'checked' : ''}> <span>${s.name}
          <small class="muted">${s.description}</small></span></label>`) : html`<p class="muted">${t('gen.noSkills')}</p>`}
      </fieldset>
      <button class="primary">${t('gen.send')}</button>
      <p class="muted">${t('gen.background')}</p>
    </form>
  </section>`;
}

/** Status badge; a finished instructions change is already applied, so it says so. */
function stateBadge(state, type) {
  const label = state === 'done' && (type === 'instruct' || type === 'study') ? t('state.applied') : tv('state', state);
  return html`<span class="badge ${state}">${label}</span>`;
}

const countsText = (c) => t('inst.counts', { a: c.approved, r: c.rejected, p: c.pending });

/** A job's kind as a coloured tag (Verses, Poet studies, Instructions, Transcription). */
const categoryTag = (type) => { const c = M.jobCategory(type); return html`<span class="tag cat-${c}">${t(`cat.${c}`)}</span>`; };

async function tabInstances() {
  const all = await loadInstances(ctx.pid);
  if (!all.length) return html`<p class="muted">${t('inst.none')} <a href="${link('p', ctx.pid, 'generate')}">${t('inst.start')}</a>.</p>`;
  // ?kind= keeps the filter in the address, so a filtered list can be bookmarked or shared.
  const kind = ctx.query.get('kind') || 'all';
  const count = (c) => all.filter((i) => M.jobCategory(i.request.type) === c).length;
  const kinds = [...M.JOB_CATEGORIES, 'other'].filter((c) => count(c) > 0 || c === kind);
  const chip = (c, n) => html`<a class="chip ${c === kind ? 'active' : ''} ${c === 'all' ? '' : `cat-${c}`}" href="${link('p', ctx.pid, 'instances')}${c === 'all' ? '' : `?kind=${c}`}">${t(`cat.${c}`)} <b>${n}</b></a>`;
  const instances = kind === 'all' ? all : all.filter((i) => M.jobCategory(i.request.type) === kind);
  const cols = { title: t('inst.title'), created: t('inst.created'), type: t('f.type'), status: t('f.status'), review: t('inst.review') };
  const filters = html`<nav class="chips" aria-label="${t('inst.filter')}">${chip('all', all.length)}${kinds.map((c) => chip(c, count(c)))}</nav>`;
  if (!instances.length) return html`${filters}<p class="muted">${t('inst.noneOfKind')}</p>`;
  return html`${filters}<table class="list responsive">
    <thead><tr>${Object.values(cols).map((c) => html`<th>${c}</th>`)}</tr></thead>
    <tbody>${instances.map((i) => {
      const c = M.reviewCounts(i.candidates, i.review);
      return html`<tr>
        <td data-label="${cols.title}" class="title-cell"><a href="${link('p', ctx.pid, 'i', i.iid)}" class="dev ${i.named ? '' : 'unnamed'}">${i.title || i.iid}</a>
          ${!i.named && ['queued', 'running', 'stuck'].includes(i.state) ? html`<br><small class="muted">${t('inst.naming')}</small>` : ''}
          ${i.request.group ? html`<br><small class="muted">${t('inst.group', { g: i.request.group.slice(-4) })}</small>` : ''}</td>
        <td data-label="${cols.created}">${when(i.request.created_at)} <small class="muted">${i.request.created_by || ''}</small></td>
        <td data-label="${cols.type}">${categoryTag(i.request.type)} <small class="muted">${typeName(i.request.type || 'compose')}</small></td>
        <td data-label="${cols.status}">${stateBadge(i.state, i.request.type)}
          ${i.progress?.partial ? html` <small class="muted">${t('inst.progressShort', { n: i.progress.written, total: i.progress.total })}</small>` : ''}</td>
        <td data-label="${cols.review}">${c.total ? countsText(c) : ''}</td>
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
  return html`<dl class="fields">${entries.map(([k, v]) => html`<dt>${k}</dt><dd class="dev">${typeof v === 'string' ? v : JSON.stringify(v)}</dd>`)}</dl>`;
}

/** Everything about one candidate (word split, meaning, notes, metre check), opened by tapping it. */
async function showCandidate(cid) {
  const [{ kavya }, inst] = await Promise.all([loadProject(ctx.pid), loadInstance(ctx.pid, ctx.iid)]);
  const c = inst.candidates?.candidates?.find((x) => x.id === cid);
  if (!c) return;
  const rv = inst.review?.[c.id];
  const st = rv?.state || 'pending';
  const where = rv?.verse ? M.verseNumber(kavya, rv.verse) : '';
  const check = c.chandas_check;
  const [revInst, revCand] = (c.revises || '').split('/');
  openDialog(html`<h2>${t('cand.title', { id: c.id })}</h2>
    <p class="row">${checkBadge(check, c.chandas)} <span class="badge ${st}">${tv('rstate', st)}${where ? ` → ${where}` : ''}</span></p>
    <div class="text dev">${c.text}</div>
    ${check?.ok === false ? html`<p class="problems"><b>${t('cand.metreBad')}</b></p><ul class="problems">${(check.problems || []).map((p) => html`<li>${p}</li>`)}</ul>` : ''}
    ${check?.ok === true ? html`<p class="muted small">${t('cand.metreOk')}</p>` : ''}
    ${fieldsList(c.fields)}
    ${c.influences ? html`<h3>${t('cand.influences')}</h3><p class="dev">${c.influences}</p>` : ''}
    ${c.notes ? html`<h3>${t('origin.note')}</h3><p>${c.notes}</p>` : ''}
    ${c.revises ? html`<p class="muted">${th('rev.revises', { link: html`<a href="${link('p', ctx.pid, 'i', revInst)}?c=${revCand || ''}" data-action="close-dialog">${c.revises}</a>` })}</p>` : ''}
    ${decideButtons(c, st, where, rv?.verse)}
    <div class="row dialog-actions"><button data-action="close-dialog">${t('close')}</button></div>`);
}

/** Select mode: at least one candidate is ticked; a tap on a card then selects instead of opening it. */
function tapCandidate(card) {
  if (selectedCandidates().length) {
    const box = card.querySelector('input[name=cand]');
    if (box && !box.disabled) {
      box.checked = !box.checked;
      reviewForm().dataset.dirty = '1';
      updateBulkBar();
    }
  } else {
    showCandidate(card.dataset.cand).catch((err) => toast(explain(err), 'error', 9000));
  }
}

/** The buttons under one candidate: what can be decided depends on its current state. */
function decideButtons(c, st, where, verseId) {
  const revise = html`<button type="button" data-action="revise-dialog" data-cand="${c.id}">${t('rev.revise')}</button>`;
  if (st === 'approved') {
    return html`<footer class="decide">
      <span class="in-kavya">${where ? t('rev.inKavya', { n: where }) : t('rstate.approved')}</span>
      ${verseId ? html`<a class="button" href="${link('p', ctx.pid, 'kavya')}?at=${verseId}">${t('rev.viewKavya')}</a>` : ''}
      ${revise}</footer>`;
  }
  if (st === 'rejected') {
    return html`<footer class="decide">
      <button type="button" class="ok" data-action="decide" data-op="approve" data-cand="${c.id}">${t('rev.approveAnyway')}</button>
      <button type="button" data-action="decide" data-op="reset" data-cand="${c.id}">${t('rev.undoReject')}</button>
      ${revise}</footer>`;
  }
  return html`<footer class="decide">
    <button type="button" class="ok" data-action="decide" data-op="approve" data-cand="${c.id}">${t('rev.approve')}</button>
    <button type="button" class="danger" data-action="decide" data-op="reject" data-cand="${c.id}">${t('rev.reject')}</button>
    ${revise}</footer>`;
}

/** A long job written in batches: how far Claude has got, and a way to have it finish if it stopped. */
function progressNote(inst, stuck) {
  const p = inst.progress;
  if (!p?.partial) return '';
  const vars = { n: p.written, total: p.total };
  if (stuck || inst.state === 'done') {
    return html`<p class="note">${t('inst.stopped', vars)} <button class="primary" data-action="ring" data-iid="${inst.iid}">${t('inst.finish')}</button></p>`;
  }
  return html`<p class="note">${t(inst.state === 'running' ? 'inst.writing' : 'inst.resuming', vars)}</p>`;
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
  const target = contextTarget(kavya, r.context);
  const parentLink = r.parent ? html`<a href="${link('p', ctx.pid, 'i', r.parent.instance)}">${r.parent.instance}</a>` : '';
  const verseJob = !r.type || r.type === 'compose' || r.type === 'revise';
  let changes = '';
  if (r.type === 'instruct' && inst.state === 'done') {
    const f = (name) => M.paths.file(ctx.pid, ctx.iid, name);
    const [before, after, current] = await Promise.all([snap.text(f('instructions.before.md')), snap.text(f('instructions.after.md')), snap.text(r.target)]);
    if (after != null) changes = instructChanges(ctx.iid, before || '', after, current);
  }
  let kavi = null;
  if (r.type === 'study' && inst.kavi) {
    kavi = await snap.json(M.kaviPaths.meta(inst.kavi), { id: inst.kavi, name: inst.kavi });
    if (inst.state === 'done') {
      const f = (name) => M.paths.file(ctx.pid, ctx.iid, name);
      const [before, after, current] = await Promise.all([snap.text(f('profile.before.md')), snap.text(f('profile.after.md')), snap.text(M.kaviPaths.profile(inst.kavi))]);
      if (after != null) {
        changes = instructChanges(ctx.iid, before || '', after, current, {
          title: t('study.changes'), restore: 'restore-profile', more: link('p', ctx.pid, 'kavis', inst.kavi), moreLabel: t('study.open', { name: kavi.name }),
        });
      }
    }
  }
  const kaviNames = (ids) => Promise.all(ids.map(async (id) => (await snap.json(M.kaviPaths.meta(id), null))?.name || id));
  const styleModels = r.kavis?.length ? (await kaviNames(r.kavis)).join(', ') : '';

  const meta = html`<dl class="meta">
    <dt>${t('f.type')}</dt><dd>${categoryTag(r.type)} ${typeName(r.type || 'compose')}</dd>
    ${r.brief ? html`<dt>${t(r.type === 'instruct' ? 'f.request' : 'f.subject')}</dt><dd class="dev">${r.brief}</dd>` : ''}
    ${r.target ? html`<dt>${t('f.target')}</dt><dd>${fileLabel(r.target)} <small class="muted">${r.target}</small></dd>` : ''}
    ${r.chandas ? html`<dt>${t('f.metre')}</dt><dd>${metreName(r.chandas)}</dd>` : ''}
    ${r.type === 'compose' && r.count != null ? html`<dt>${t('f.verses')}</dt><dd>${r.count || t('f.countFree')}</dd>` : ''}
    ${r.instructions ? html`<dt>${t('f.directions')}</dt><dd class="dev">${r.instructions}</dd>` : ''}
    ${r.feedback ? html`<dt>${t('f.feedback')}</dt><dd class="dev">${r.feedback}</dd>` : ''}
    ${r.source ? html`<dt>${t('f.source')}</dt><dd>${r.source} ${r.pages ? t('f.pages', { p: r.pages }) : ''}</dd>` : ''}
    ${r.skills?.length ? html`<dt>${t('f.skills')}</dt><dd>${r.skills.join(', ')}</dd>` : ''}
    ${styleModels ? html`<dt>${t('gen.kavis')}</dt><dd class="dev">${styleModels}</dd>` : ''}
    ${kavi ? html`<dt>${t('f.kavi')}</dt><dd><a class="dev" href="${link('p', ctx.pid, 'kavis', kavi.id)}">${kavi.name}</a> <small class="muted">${kavi.name_en || ''}</small></dd>` : ''}
    ${r.work ? html`<dt>${t('f.work')}</dt><dd class="dev">${r.work}</dd>` : ''}
    ${r.type === 'study' && r.auto ? html`<dt>${t('auto.chosen')}</dt><dd>${inst.choice
    ? html`<span class="dev">${inst.choice.work || ''}${inst.choice.passage ? `, ${inst.choice.passage}` : ''}</span>
        ${(inst.choice.aspects || []).length ? html`<br><small>${(inst.choice.aspects || []).map((n) => t(`aspect.${n}`)).join(', ')}</small>` : ''}
        ${inst.choice.why ? html`<br><small class="muted">${inst.choice.why}</small>` : ''}
        ${(inst.choice.signals || []).length ? html`<ul class="signals">${inst.choice.signals.map((x) => html`<li class="dev">${x}</li>`)}</ul>` : ''}`
    : html`<span class="muted">${t('auto.choosing')}</span>`}</dd>` : ''}
    ${r.parent ? html`<dt>${t('f.context')}</dt><dd>${th('f.continues', { link: parentLink })}
       ${r.parent.candidates?.length ? t('f.candidates', { ids: r.parent.candidates.join(', ') }) : ''}</dd>` : ''}
    <dt>${t('f.requested')}</dt><dd>${t('f.byWhen', { when: when(r.created_at), who: r.created_by || '?' })}</dd>
    <dt>${t('f.status')}</dt><dd>${stateBadge(inst.state, r.type)} ${status.message || ''}
      ${issue ? html` · <a href="${issue.html_url}" target="_blank" rel="noopener">issue #${issue.number}</a>` : ''}</dd>
  </dl>`;

  const stuck = ['stuck', 'failed', 'unknown'].includes(inst.state) || (inst.state === 'queued' && !issue);
  const related = followUps.length || siblings.length ? html`<p>
    ${siblings.length ? html`${t('inst.variants')} ${siblings.map((i) => html`<a href="${link('p', ctx.pid, 'i', i.iid)}">${i.iid.slice(-4)}</a> `)}` : ''}
    ${followUps.length ? html`${t('inst.followUps')} ${followUps.map((i) => html`<a href="${link('p', ctx.pid, 'i', i.iid)}">${i.title || i.iid}</a> `)}` : ''}
  </p>` : '';

  const candidateCards = cands.map((c) => {
    const rv = review?.[c.id];
    const st = rv?.state || 'pending';
    const where = rv?.verse ? M.verseNumber(kavya, rv.verse) : '';
    const bad = c.chandas_check?.ok === false;
    const details = c.notes || c.influences || bad || c.revises || Object.keys(c.fields || {}).length;
    return html`<article class="candidate ${st} ${focus === c.id ? 'focus' : ''} ${bad ? 'metre-bad' : ''}" id="cand-${c.id}" data-cand="${c.id}" tabindex="0">
      <header>
        <label class="pick"><input type="checkbox" name="cand" value="${c.id}" ${st === 'approved' ? 'disabled' : ''}> <b>${c.id}</b></label>
        ${checkBadge(c.chandas_check, c.chandas)}
        <span class="badge ${st}">${tv('rstate', st)}${where ? ` → ${where}` : ''}</span>
        ${details ? html`<span class="info-hint" aria-hidden="true">ⓘ</span>` : ''}
      </header>
      <div class="text dev">${c.text}</div>
      ${decideButtons(c, st, where, rv?.verse)}
    </article>`;
  });

  const counts = M.reviewCounts(candidates, review);
  return html`${projectHeader({ ...project, id: ctx.pid }, 'instances')}
    <section class="panel">
      <h2 class="dev">${inst.title || ctx.iid}</h2>
      ${!inst.named && ['queued', 'running', 'stuck'].includes(inst.state) ? html`<p class="muted small">${t('inst.naming')}</p>` : ''}
      ${meta}
      ${progressNote(inst, stuck)}
      ${stuck && !inst.progress?.partial ? html`<p class="note">${t('inst.stuck')} <button data-action="ring" data-iid="${ctx.iid}">${t('inst.ring')}</button></p>` : ''}
      ${related}
      ${verseJob ? html`<p><a class="button" href="${link('p', ctx.pid, 'generate')}?parent=${ctx.iid}">${t('inst.continue')}</a></p>` : ''}
    </section>
    ${candidates?.summary ? html`<p class="summary">${candidates.summary}</p>` : ''}
    ${cands.length ? html`<form data-form="review" class="review">
        <div class="review-head">
          <label class="target">${t('rev.target')} ${placePicker(kavya, target)}</label>
          <span class="muted small">${countsText(counts)}</span>
          ${counts.pending ? html`<button type="button" data-action="select-all">${t('rev.selectAll')}</button>` : ''}
          ${counts.approved ? html`<button type="button" class="danger" data-action="retract-instance" data-iid="${ctx.iid}" data-n="${counts.approved}">${t('rev.retractAll', { n: counts.approved })}</button>` : ''}
        </div>
        <p class="muted small hint">${t('rev.tapHint')}</p>
        ${candidateCards}
        <div class="bulkbar" hidden>
          <span class="count"></span>
          <button class="ok" name="op" value="approve">${t('rev.approveSel')}</button>
          <button class="danger" name="op" value="reject">${t('rev.rejectSel')}</button>
          <button name="op" value="reset">${t('rev.resetSel')}</button>
          <button type="button" data-action="revise-dialog">${t('rev.reviseSel')}</button>
          <button type="button" class="ghost" data-action="clear-selection">${t('rev.clear')}</button>
        </div>
      </form>` : verseJob ? html`<p class="muted">${t('inst.noCands')}</p>` : ''}
    ${changes}
    ${inst.notes ? html`<details class="panel" ${cands.length ? '' : 'open'}><summary>${t('inst.notes')}</summary><pre class="notes dev">${inst.notes}</pre></details>` : ''}`;
}

/** Transcribe jobs still waiting or running, in every project (the shared library belongs to all). */
/** Every job of every project, each with its `pid` (the shared library and the poets belong to all). */
async function allInstances() {
  const pids = snap.dirs('projects').filter((pid) => snap.has(M.paths.project(pid)));
  return (await Promise.all(pids.map(async (pid) => (await loadInstances(pid)).map((i) => ({ ...i, pid }))))).flat();
}

async function activeIngests() {
  return (await allInstances()).filter((i) => i.request.type === 'ingest' && (i.state === 'queued' || i.state === 'running'));
}

/** How far a source book is transcribed, and which pages jobs in progress are working on. */
async function transcriptState(path, active) {
  const done = M.transcribedPages(snap.list(M.transcriptDir(path)), path);
  const info = await snap.json(M.transcriptInfo(path), null);
  const total = Number(info?.total_pages) > 0 ? Number(info.total_pages) : null;
  const firstPage = (i) => (M.parsePages(i.request.pages) || [])[0] ?? Infinity;
  const jobs = active.filter((i) => i.request.source === path).sort((a, b) => firstPage(a) - firstPage(b));
  const claimed = jobs.flatMap((i) => M.parsePages(i.request.pages) || []);
  const claimedAll = jobs.some((i) => !String(i.request.pages || '').trim());
  return { path, done, total, jobs, claimed, claimedAll };
}

function transcriptSummary(st) {
  const n = st.done.length;
  if (st.total && n >= st.total) return html`<span class="badge ok">${t('src.complete', { total: st.total })}</span>`;
  const text = st.total ? t('src.progress', { n, total: st.total }) : n ? t('src.progressN', { n }) : t('src.notYet');
  return html`<span class="tr-progress">${st.total ? html`<progress max="${st.total}" value="${n}"></progress>` : ''}
    <span class="${n ? '' : 'muted'}">${text}</span>${n ? html` <small class="muted">(${M.formatPages(st.done)})</small>` : ''}</span>`;
}

const jobPagesLabel = (i) => String(i.request.pages || '').trim() || t('ingest.restShort');

async function tabSources() {
  const own = snap.list(M.paths.sources(ctx.pid)).filter((p) => !M.isTranscriptFile(p) && !p.endsWith('.gitkeep'));
  const shared = snap.list('Sources/Books_PDFs').filter((p) => !M.isTranscriptFile(p));
  const texts = snap.list('Sources/Texts').filter((p) => p.endsWith('.txt'));
  const active = await activeIngests();
  const states = new Map(await Promise.all([...own, ...shared].map(async (p) => [p, await transcriptState(p, active)])));
  const row = (path) => {
    const st = states.get(path);
    return html`<li><div class="src-main"><span class="src-name">${path.split('/').pop()}</span>
        ${transcriptSummary(st)}
        ${st.jobs.map((i) => html`<a class="badge running" href="${link('p', i.pid, 'i', i.iid)}">${t('src.active', { pages: jobPagesLabel(i) })}</a>`)}</div>
      <button data-action="ingest" data-path="${path}">${t('src.transcribe')}</button></li>`;
  };
  return html`<section class="panel">
    <h2>${t('src.title')}</h2>
    ${own.length ? html`<ul class="files">${own.map(row)}</ul>` : html`<p class="muted">${t('src.none')}</p>`}
    <form data-form="upload" class="row">
      <input type="file" name="files" multiple required>
      <button class="primary">${t('src.upload')}</button>
    </form>
    <p class="muted">${t('src.hint')}</p>
  </section>
  ${texts.length ? html`<section class="panel">
    <h2>${t('src.texts')}</h2>
    <p class="muted small">${t('src.textsHint')}</p>
    <ul class="files">${texts.map((p) => html`<li><span>${p.split('/').pop()}</span> <span class="badge ok">${t('src.ready')}</span></li>`)}</ul>
  </section>` : ''}
  <section class="panel">
    <h2>${t('src.shared')}</h2>
    ${shared.length ? html`<ul class="files">${shared.map(row)}</ul>` : html`<p class="muted">${t('src.empty')}</p>`}
  </section>`;
}

// ---------------------------------------------------------------- kavis: style studies of the great poets
/** Every poet in kavis/, with its study list and whether its style guide has any content yet. */
async function loadKavis() {
  const ids = snap.dirs('kavis').filter((id) => snap.has(M.kaviPaths.meta(id)));
  const kavis = await Promise.all(ids.map(async (id) => {
    const [meta, studies, profile, availability] = await Promise.all([
      snap.json(M.kaviPaths.meta(id), {}), snap.json(M.kaviPaths.studies(id), []), snap.text(M.kaviPaths.profile(id)),
      snap.json(`kavis/${id}/availability.json`, null),
    ]);
    const studied = Boolean(profile) && /^## /m.test(profile) && profile.split(/^## /m).slice(1).some((sec) => !/Not studied yet/.test(sec));
    return { id, name: id, name_en: '', works: [], note: '', ...meta, studies: Array.isArray(studies) ? studies : [], studied, availability };
  }));
  // In the order the owner's instructions name them (kavi.json `order`); poets added later come last.
  return kavis.sort((a, b) => (Number(a.order) || 999) - (Number(b.order) || 999) || String(a.name_en).localeCompare(String(b.name_en)));
}

/** A little Markdown, enough for the style guides: headings, quotes, lists, paragraphs, _italic_ and **bold**. */
function mdLite(text) {
  return raw(renderMarkdown(text, { shift: 1 }));
}

const studyBadge = (st) => {
  if (st?.state === 'done') return html`<a class="badge done" href="${link('p', st.pid, 'i', st.iid)}">✓ ${t('study.done', { when: when(st.at) })}</a>`;
  if (st?.state === 'active') return html`<a class="badge running" href="${link('p', st.pid, 'i', st.iid)}">${t('study.active')}</a>`;
  return html`<span class="badge">${t('study.todo')}</span>`;
};

/** All study jobs (automatic and by hand) of every project, newest first. */
async function studyJobs() {
  return (await allInstances()).filter((i) => i.request.type === 'study').sort((a, b) => b.iid.localeCompare(a.iid));
}

/** One line of the study history: when, which poet, what, and how it went. */
function studyLine(i, kavis, { poet = true } = {}) {
  const k = kavis.find((x) => x.id === i.kavi);
  const aspects = (i.choice?.aspects || []).map((n) => t(`aspect.${n}`)).join(', ');
  const how = !i.request.auto ? t('auto.byHand', { who: i.request.created_by || '?' })
    : i.request.trigger === 'learn-now' ? t('auto.byLearnNow') : i.request.trigger === 'instructions' ? t('auto.byInstructions') : t('auto.bySchedule');
  return html`<li><div>
      <a href="${link('p', i.pid, 'i', i.iid)}" class="dev">${i.title || t('auto.pending')}</a>
      <br><small class="muted">${when(i.request.created_at)}${poet ? html` · ${k ? html`<span class="dev">${k.name}</span>` : t('auto.choosing')}` : ''}
        ${aspects ? ` · ${aspects}` : ''} · ${how}</small>
      ${i.status?.message ? html`<br><small>${i.status.message}</small>` : ''}</div>
    ${stateBadge(i.state, 'study')}</li>`;
}

/** "Times a day" and "Learn now" for one target: a poet's id, or '' for "any poet (Claude chooses)". */
function scheduleControl(target, settings, jobs) {
  const auto = M.normalizeAuto(settings);
  const n = target ? auto.poets[target] || 0 : auto.any;
  const counted = jobs.map((i) => ({ kavi: i.request.kavi || '', created_at: i.request.created_at, state: i.state }));
  const next = M.nextStudyAt(settings, target, counted);
  return html`<span class="sched">
    <label class="inline small">${t('auto.perDay')}
      <select data-auto-target="${target}">${M.AUTO_PER_DAY.map((k) => html`<option value="${k}" ${k === n ? 'selected' : ''}>${t(`auto.n.${k}`)}</option>`)}</select></label>
    <button type="button" class="learn" data-action="learn-now" data-kavi="${target}">${t('auto.learnNow')}</button>
    ${next ? html`<small class="muted">${t('auto.nextAt', { when: when(next) })}</small>` : ''}
  </span>`;
}

/** The studies grouped under each poet, with those still choosing a poet first. */
function studiesByPoet(jobs, kavis, settings) {
  const choosing = jobs.filter((i) => !i.kavi);
  const skipped = new Map(); // poet → the latest reason a study passed it over
  for (const i of jobs) for (const s of i.choice?.skipped || []) if (s?.kavi && !skipped.has(s.kavi)) skipped.set(s.kavi, { reason: s.reason, at: i.request.created_at });
  const group = (k) => {
    const mine = jobs.filter((i) => i.kavi === k.id);
    const sk = skipped.get(k.id);
    return html`<section class="kavi-jobs">
      <div class="kavi-jobs-head"><h3><a class="dev" href="${link('p', ctx.pid, 'kavis', k.id)}">${k.name}</a> <small class="muted">${k.name_en} · ${mine.length === 1 ? t('auto.count1') : t('auto.count', { n: mine.length })}</small></h3>
        ${scheduleControl(k.id, settings, jobs)}</div>
      ${mine.length ? html`<ul class="study-history">${mine.map((i) => studyLine(i, kavis, { poet: false }))}</ul>` : html`<p class="muted small">${t('auto.noneHere')}</p>`}
      ${k.availability?.has_text === false ? html`<p class="small skipped">${t('auto.noText', { reason: k.availability.reason || '' })}</p>`
    : sk ? html`<p class="small skipped">${t('auto.skipped', { when: when(sk.at), reason: sk.reason || '' })}</p>` : ''}
    </section>`;
  };
  return html`${choosing.length ? html`<section class="kavi-jobs"><h3>${t('auto.choosingGroup')}</h3>
      <ul class="study-history">${choosing.map((i) => studyLine(i, kavis, { poet: false }))}</ul></section>` : ''}
    ${kavis.map(group)}`;
}

/** Poets × the eight aspects: how many cited examples back each observation. */
function coverageGrid(kavis, coverage) {
  const cell = (k, a) => {
    const c = coverage.get(k.id)?.aspects?.[a] || { examples: 0, works: [], metres: [] };
    const level = c.examples === 0 ? 0 : c.examples < 3 ? 1 : c.examples < 6 ? 2 : 3;
    const tip = c.examples ? `${c.works.join(', ')}${c.metres.length ? ` · ${c.metres.join(', ')}` : ''}` : t('kavi.notStudiedShort');
    return html`<td class="cov l${level}" title="${tip}">${c.examples || '·'}</td>`;
  };
  const aspects = ['1', '2', '3', '4', '5', '6', '7', '8'];
  return html`<div class="cov-wrap"><table class="coverage">
    <thead><tr><th></th>${aspects.map((a) => html`<th title="${t(`aspect.${a}.long`)}"><span>${a}. ${t(`aspect.${a}`)}</span></th>`)}</tr></thead>
    <tbody>${kavis.map((k) => html`<tr><th><a class="dev" href="${link('p', ctx.pid, 'kavis', k.id)}">${k.name}</a><br><small class="muted">${k.name_en}</small></th>
      ${aspects.map((a) => cell(k, a))}</tr>`)}</tbody></table></div>
    <p class="muted small">${t('kavi.gridHint')}</p>`;
}

async function loadCoverage(kavis) {
  return new Map(await Promise.all(kavis.map(async (k) => [k.id, await snap.json(`kavis/${k.id}/coverage.json`, null)])));
}

async function tabKavis() {
  const [kavis, jobs, settings, compare, focus] = await Promise.all([
    loadKavis(), studyJobs(), snap.json('kavis/auto.json', {}), snap.text('kavis/COMPARE.md'), snap.text('kavis/FOCUS.md'),
  ]);
  const hasContent = (md) => Boolean(md) && md.split(/^## /m).slice(1).some((sec) => !/Not studied yet/.test(sec));
  const coverage = await loadCoverage(kavis);
  const active = jobs.filter((i) => i.state === 'queued' || i.state === 'running').reverse();
  const compared = hasContent(compare);
  return html`<section class="panel auto-panel">
      <h2>${t('auto.title')}</h2>
      <p class="small">${t('auto.rules')}</p>
      <div class="any-row"><b>${t('auto.anyRow')}</b> ${scheduleControl('', settings, jobs)}</div>
      ${active.length ? html`<p class="note">${t('auto.queue', { n: active.length })}
        ${active.map((i) => html`<br><a href="${link('p', i.pid, 'i', i.iid)}">${i.title || t('auto.pending')}</a> ${stateBadge(i.state, 'study')}`)}</p>` : ''}
      <p class="muted small">${t('auto.signal')} ${t('auto.explain')}</p>
    </section>
    <details class="panel focus" ${hasContent(focus) ? 'open' : ''}><summary>${t('kavi.focus')}</summary>
      <p class="muted small">${t('kavi.focusHint')}</p><div class="md">${mdLite(focus || '')}</div></details>
    <section class="panel">
      <h2>${t('kavi.grid')}</h2>
      ${coverageGrid(kavis, coverage)}
    </section>
    <section class="panel">
      <h2>${t('auto.byPoet')}</h2>
      ${jobs.length ? '' : html`<p class="muted">${t('auto.none')}</p>`}
      ${studiesByPoet(jobs, kavis, settings)}
    </section>
    <details class="panel" ${compared ? 'open' : ''}><summary>${t('kavi.compare')}</summary><div class="md">${mdLite(compare || '')}</div></details>
    <details class="panel"><summary>${t('kavi.add')}</summary>
      <form data-form="add-kavi" class="stack">
        <label>${t('kavi.name')} <small>${t('kavi.nameHint')}</small><input name="name" required class="dev" placeholder="e.g. हरिचन्द्रः"></label>
        <label>${t('kavi.nameEn')}<input name="name_en" required placeholder="e.g. Haricandra"></label>
        <label>${t('kavi.works')} <small>${t('kavi.worksHint')}</small><input name="works" class="dev" placeholder="e.g. धर्मशर्माभ्युदयम्"></label>
        <label>${t('kavi.tradition')}<select name="tradition"><option value="classical">${t('kavi.tradition.classical')}</option><option value="jain">${t('kavi.tradition.jain')}</option></select></label>
        <button class="primary">${t('kavi.addButton')}</button>
      </form></details>`;
}

async function viewKavi(id) {
  const kavis = await loadKavis();
  const k = kavis.find((x) => x.id === id);
  if (!k) return html`<p>${t('err.notFound')} <a href="${link('p', ctx.pid, 'kavis')}">${t('tab.kavis')}</a></p>`;
  const [jobs, profile, examples, sources, log, coverage, settings] = await Promise.all([
    studyJobs(), snap.text(M.kaviPaths.profile(id)), snap.text(M.kaviPaths.examples(id)), snap.text(M.kaviPaths.sources(id)),
    snap.text(M.kaviPaths.log(id)), snap.json(`kavis/${id}/coverage.json`, null), snap.json('kavis/auto.json', {}),
  ]);
  const status = M.studyStatus(id, k.studies, jobs);
  const mine = jobs.filter((i) => i.kavi === id);
  const rows = k.studies.map((s) => {
    const st = status.get(s.id);
    return html`<li class="study ${st.state}">
      <div><b class="dev">${s.work}</b><br><span>${s.theme}</span></div>
      <div class="study-side">${studyBadge(st)}
        ${st.state === 'active' ? '' : html`<button data-action="study" data-kavi="${id}" data-study="${s.id}">${t(st.state === 'done' ? 'study.again' : 'study.start')}</button>`}</div>
    </li>`;
  });
  return html`<p class="crumbs"><a href="${link('p', ctx.pid, 'kavis')}">${t('tab.kavis')}</a> /</p>
    <section class="panel">
      <h2 class="dev">${k.name} <small class="muted">${k.name_en}</small></h2>
      <p class="dev">${k.works.join(' · ')}</p>
      ${k.note ? html`<p class="note">${k.note}</p>` : ''}
      ${coverageGrid([k], new Map([[id, coverage]]))}
      <div class="any-row">${scheduleControl(id, settings, jobs)}</div>
    </section>
    <section class="panel style-guide">
      <h2>${t('kavi.profile')}</h2>
      <div class="md">${mdLite(profile || '')}</div>
    </section>
    <details class="panel"><summary>${t('kavi.examples')}</summary><div class="md">${mdLite(examples || '')}</div></details>
    <section class="panel">
      <h2>${t('auto.history')}</h2>
      ${mine.length ? html`<ul class="study-history">${mine.map((i) => studyLine(i, kavis, { poet: false }))}</ul>` : html`<p class="muted">${t('auto.noneHere')}</p>`}
    </section>
    <details class="panel"><summary>${t('study.suggested')}</summary>
      <p class="muted small">${t('study.suggestedHint')}</p>
      <ul class="studies">${rows}</ul>
      <details class="add-study"><summary>${t('study.add')}</summary>
        <form data-form="add-study" class="stack"><input type="hidden" name="kavi" value="${id}">
          <label>${t('study.work')} <small>${t('study.workHint')}</small><input name="work" required class="dev"></label>
          <label>${t('study.theme')} <small>${t('study.themeHint')}</small><textarea name="theme" rows="2" required></textarea></label>
          <button class="primary">${t('study.addButton')}</button>
        </form></details>
    </details>
    <details class="panel"><summary>${t('kavi.sources')}</summary><div class="md">${mdLite(sources || '')}</div></details>
    <details class="panel"><summary>${t('kavi.log')}</summary><div class="md">${mdLite(log || '')}</div></details>`;
}

/** The book the open transcribe dialog is about (from transcriptState). */
let ingestCtx = null;

/**
 * Which pages the transcribe dialog would ask for: {spec, count, overwrite} where spec is a page
 * list like "41-60" (empty = every page not yet transcribed, when the page count is unknown), or
 * {error} / {none: true}.
 */
function ingestPlan(form) {
  const f = form.elements;
  const st = ingestCtx;
  const mode = f.mode.value;
  if (st.claimedAll) return { none: true };
  if (mode === 'next') {
    const n = parseInt(f.count.value, 10);
    if (!(n > 0)) return { error: t('ingest.badCount') };
    const pages = M.nextPages({ done: st.done, claimed: st.claimed, count: n, total: st.total });
    return pages.length ? { spec: M.formatPages(pages), count: pages.length, overwrite: false } : { none: true };
  }
  if (mode === 'rest') {
    if (!st.total) return { spec: '', count: null, overwrite: false };
    const pages = M.nextPages({ done: st.done, claimed: st.claimed, count: Infinity, total: st.total });
    return pages.length ? { spec: M.formatPages(pages), count: pages.length, overwrite: false } : { none: true };
  }
  const asked = M.parsePages(f.pages.value, st.total || 100000);
  if (!asked || !asked.length) return { error: t(st.total ? 'ingest.badPagesMax' : 'ingest.badPages', { total: st.total }) };
  const overwrite = f.overwrite.checked;
  const skip = new Set([...st.claimed, ...(overwrite ? [] : st.done)]);
  const pages = asked.filter((p) => !skip.has(p));
  if (!pages.length) return { none: true };
  return { spec: M.formatPages(pages), count: pages.length, overwrite, left: asked.length - pages.length };
}

/** Show the fields for the chosen way of picking pages, and say which pages Claude will do. */
function syncIngestForm(form) {
  const mode = form.elements.mode.value;
  for (const el of form.querySelectorAll('[data-for]')) {
    const on = el.dataset.for === mode;
    el.hidden = !on;
    for (const input of el.querySelectorAll('input')) input.disabled = !on;
  }
  const plan = ingestPlan(form);
  const preview = form.querySelector('.ingest-preview');
  preview.className = `ingest-preview ${plan.error || plan.none ? 'problems' : ''}`;
  if (plan.error) preview.textContent = plan.error;
  else if (plan.none) preview.textContent = t('ingest.nothing');
  else if (!plan.spec) preview.textContent = t('ingest.previewAll');
  else preview.textContent = t('ingest.preview', { pages: plan.spec, n: plan.count }) + (plan.left ? ` ${t('ingest.skipped', { n: plan.left })}` : '');
  form.querySelector('button.primary').disabled = Boolean(plan.error || plan.none);
}

async function tabSkills(project) {
  const skills = await loadSkills();
  const enabled = new Set(project.default_skills || []);
  return html`<section class="panel narrow">
    <h2>${t('skills.title')}</h2>
    <p>${t('skills.intro')}</p>
    <form data-form="skills" class="stack">
      ${skills.map((s) => html`<label class="check"><input type="checkbox" name="skill" value="${s.dir}" ${enabled.has(s.dir) ? 'checked' : ''}>
        <span><b>${s.name}</b> <small class="muted">${s.description}</small></span></label>`)}
      <button class="primary">${t('skills.save')}</button>
    </form>
    <p class="muted">${th('skills.add', { path: html`<code>skills/&lt;name&gt;/SKILL.md</code>` })}</p>
  </section>`;
}

/** The instruction files an "instruct" job may change, for the current project. */
const instructionFiles = (pid) => [M.paths.projectInstructions(pid), 'instructions.md'];
const fileLabel = (path) => (path === 'instructions.md' ? t('ins.general') : t('ins.project'));
const normText = (s) => (s || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');

/** Which view (read or edit) each instructions file is shown in, kept across refreshes of the page. */
const mdViews = {};

async function tabInstructions() {
  const projPath = M.paths.projectInstructions(ctx.pid);
  const [root, proj, instances] = await Promise.all([snap.text('instructions.md'), snap.text(projPath), loadInstances(ctx.pid)]);
  const asks = instances.filter((i) => i.request.type === 'instruct');
  const working = (path) => asks.some((i) => i.request.target === path && (i.state === 'queued' || i.state === 'running'));
  // `base` remembers which version of the file this page shows, so a save never overwrites newer changes.
  // Read (formatted) by default; Edit shows the Markdown. Read while editing previews the unsaved text.
  const editor = (path, text, rows, saveLabel) => html`<form data-form="instructions" class="stack md-file mode-${mdViews[path] || 'read'}">
      <input type="hidden" name="path" value="${path}"><input type="hidden" name="base" value="${snap.blobSha(path) || ''}">
      ${working(path) ? html`<p class="note">${t('ins.busy')}</p>` : ''}
      <div class="view-switch" role="group" aria-label="${t('md.view')}">
        ${['read', 'edit'].map((v) => html`<button type="button" data-action="md-view" data-view="${v}" aria-pressed="${(mdViews[path] || 'read') === v}">${t(`md.${v}`)}</button>`)}
      </div>
      <p class="note unsaved">${t('md.unsaved')}</p>
      <div class="md md-read dev">${text?.trim() ? raw(renderMarkdown(text)) : html`<p class="muted">${t('md.empty')}</p>`}</div>
      <textarea name="text" rows="${rows}" class="dev">${text || ''}</textarea><button class="primary">${saveLabel}</button></form>`;
  return html`<section class="panel ask-claude">
    <h2>${t('ins.askTitle')}</h2>
    <p class="muted">${t('ins.askRule')}</p>
    <form data-form="instruct" class="stack">
      <label>${t('ins.askWhat')}<textarea name="brief" rows="4" required class="dev" placeholder="${t('ins.askPlaceholder')}"></textarea></label>
      <label>${t('ins.askTarget')}<select name="target">
        <option value="${projPath}">${t('ins.project')}</option>
        <option value="instructions.md">${t('ins.general')}</option></select></label>
      <button class="primary">${t('gen.send')}</button>
    </form>
    ${asks.length ? html`<h3>${t('ins.askRecent')}</h3><ul class="asks">${asks.slice(0, 5).map((i) => html`<li>
        <a href="${link('p', ctx.pid, 'i', i.iid)}" class="dev" title="${i.request.brief || ''}">${i.request.brief || i.iid}</a>
        <span>${stateBadge(i.state, 'instruct')} <small class="muted">${fileLabel(i.request.target)} · ${when(i.request.created_at)}</small></span></li>`)}</ul>` : ''}
  </section>
  <section class="panel">
    <div class="row spread"><h2>${t('ins.project')}</h2>${versionsButton(projPath)}</div>
    <p class="muted">${t('ins.projectHint')}</p>
    ${editor(projPath, proj, 12, t('ins.saveProject'))}
  </section>
  <section class="panel">
    <div class="row spread"><h2>${t('ins.general')}</h2>${versionsButton('instructions.md')}</div>
    ${editor('instructions.md', root, 16, t('ins.saveGeneral'))}
  </section>`;
}

/** Line-by-line comparison of two texts (unchanged stretches folded away), or a note that nothing changed. */
function diffView(before, after) {
  const diff = M.lineDiff(before, after);
  if (!diff.some((d) => d.op !== ' ')) return html`<p>${t('inst.noChange')}</p>`;
  const rows = M.collapseDiff(diff, 3).map((d) => (d.op === '…'
    ? html`<div class="d skip">${t('inst.unchanged', { n: d.count })}</div>`
    : html`<div class="d ${d.op === '+' ? 'add' : d.op === '-' ? 'del' : 'ctx'}"><span class="sign">${d.op}</span><span class="line">${d.text || ' '}</span></div>`));
  return html`<div class="diff dev">${rows}</div>`;
}

// ---------------------------------------------------------------- versions of an instructions file
const versionsButton = (path) => html`<button type="button" data-action="versions" data-path="${path}">${t('ins.versions')}</button>`;
/** The file whose versions dialog is open, and its commits (newest first) from GitHub. */
let versionsCtx = null;
const JOB_ID = /\b(\d{8}-\d{6}-[a-z0-9]{4})\b/;

function versionsList(path, commits) {
  const items = commits.map((c, i) => {
    const msg = (c.commit?.message || '').split('\n')[0].replace(/^studio:\s*/, '');
    const job = JOB_ID.exec(msg)?.[1];
    const jobLink = job && snap.has(M.paths.file(ctx.pid, job, 'request.json'))
      ? html` <a href="${link('p', ctx.pid, 'i', job)}" data-action="close-dialog">${t('ins.openJob')}</a>` : '';
    return html`<li>
      <div><b>${when(c.commit?.author?.date)}</b> <small class="muted">${c.commit?.author?.name || ''} · ${c.sha.slice(0, 7)}</small>
        ${i === 0 ? html`<span class="badge ok">${t('ins.current')}</span>` : ''}<br><span class="msg">${msg}</span>${jobLink}</div>
      <div class="row">
        <button type="button" data-action="version-show" data-mode="diff" data-i="${i}">${t('ins.showChanges')}</button>
        <button type="button" data-action="version-show" data-mode="text" data-i="${i}">${t('ins.fullText')}</button>
      </div>
      <div class="ver-body" id="ver-${i}"></div>
    </li>`;
  });
  return html`<h2>${t('ins.versionsTitle', { file: fileLabel(path) })}</h2>
    <p class="muted small">${path} · ${t('ins.versionsHint')}</p>
    ${commits.length ? html`<ol class="versions">${items}</ol>` : html`<p>${t('ins.noVersions')}</p>`}
    ${commits.length >= 50 ? html`<p class="muted small">${t('ins.versionsMore', { n: commits.length })}</p>` : ''}
    <div class="row dialog-actions"><button data-action="close-dialog">${t('close')}</button></div>`;
}

/** Before/after comparison of an instruct (or study) job, with a button to restore the earlier version. */
function instructChanges(iid, before, after, current, opts = {}) {
  const { title = t('inst.changes'), restore = 'restore-instructions', more = link('p', ctx.pid, 'instructions'), moreLabel = t('inst.moreChanges') } = opts;
  const changed = M.lineDiff(before, after).some((d) => d.op !== ' ');
  const restorable = changed && normText(current) !== normText(before);
  return html`<section class="panel">
    <h2>${title}</h2>
    ${diffView(before, after)}
    <div class="row">
      ${restorable ? html`<button data-action="${restore}" data-iid="${iid}">${t('inst.restore')}</button>` : ''}
      <a class="button" href="${more}">${moreLabel}</a>
    </div>
  </section>`;
}

/** Where a job lives and what type it is, for the jobs History steps name (any project). */
async function jobsByIid(iids) {
  const pids = snap.dirs('projects');
  const out = new Map();
  await Promise.all([...new Set(iids)].map(async (iid) => {
    const pid = pids.find((p) => snap.has(M.paths.file(p, iid, 'request.json')));
    if (pid) out.set(iid, { pid, type: (await snap.json(M.paths.file(pid, iid, 'request.json'), {})).type || 'compose' });
  }));
  return out;
}

async function tabHistory() {
  // ?n= how many steps to load (100 more with "Show older"); ?kind= the filter, as on Instances.
  const n = Math.max(100, Math.min(2000, Number(ctx.query.get('n')) || 100));
  const kind = ctx.query.get('kind') || 'all';
  const commits = await repo.recentCommits(n);
  const ids = commits.map((c) => /\b(\d{8}-\d{6}-[a-z0-9]{4})\b/.exec(c.commit.message)?.[1]).filter(Boolean);
  const jobs = await jobsByIid(ids);
  const steps = commits.map((c) => ({ c, ...M.historyCategory(c.commit.message, (iid) => jobs.get(iid)?.type ?? null) }));
  const count = (k) => steps.filter((s) => s.category === k).length;
  const kinds = M.HISTORY_CATEGORIES.filter((k) => count(k) > 0 || k === kind);
  const here = (q) => `${link('p', ctx.pid, 'history')}?${new URLSearchParams(q)}`;
  const params = (k, more = n) => ({ ...(k === 'all' ? {} : { kind: k }), ...(more > 100 ? { n: more } : {}) });
  const chip = (k, num) => html`<a class="chip ${k === kind ? 'active' : ''} ${k === 'all' ? '' : `cat-${k}`}" href="${here(params(k))}">${t(`hcat.${k}`)} <b>${num}</b></a>`;
  const shown = kind === 'all' ? steps : steps.filter((s) => s.category === kind);
  const row = ({ c, category, undo, job }) => {
    const j = job && jobs.get(job);
    return html`<li>
      <div><span class="tag cat-${category}">${t(`hcat.${category}`)}</span>${undo ? html` <span class="tag undo-tag">${t('hist.undoTag')}</span>` : ''}
        <b class="msg" title="${c.commit.message.split('\n')[0]}">${c.commit.message.split('\n')[0].replace(/^studio:\s*/, '')}</b><br>
        <small class="muted">${when(c.commit.author?.date)} · ${c.commit.author?.name || ''} · ${c.sha.slice(0, 7)}</small>
        ${j ? html` <a class="small" href="${link('p', j.pid, 'i', job)}">${t('hist.openJob')}</a>` : ''}</div>
      ${c.parents.length === 1 ? html`<button data-action="undo" data-sha="${c.sha}">${t('hist.undo')}</button>` : ''}
    </li>`;
  };
  return html`<section class="panel">
    <h2>${t('hist.title')}</h2>
    <p class="muted">${th('hist.intro')}</p>
    <nav class="chips" aria-label="${t('hist.filter')}">${chip('all', steps.length)}${kinds.map((k) => chip(k, count(k)))}</nav>
    ${shown.length ? html`<ul class="history">${shown.map(row)}</ul>` : html`<p class="muted">${t('hist.noneOfKind')}</p>`}
    ${commits.length >= n ? html`<p class="older"><a class="button" href="${here(params(kind, n + 100))}">${t('hist.older', { n: commits.length })}</a></p>` : ''}
  </section>`;
}

// ---------------------------------------------------------------- verse context menu and origin
const verseMenu = (id) => html`
    <button data-action="origin" data-verse="${id}">${t('menu.origin')}</button>
    <button data-action="edit-verse" data-verse="${id}">${t('menu.edit')}</button>
    <button data-action="move-verse" data-verse="${id}" data-delta="-1">${t('menu.up')}</button>
    <button data-action="move-verse" data-verse="${id}" data-delta="1">${t('menu.down')}</button>
    <button data-action="move-to-sarga" data-verse="${id}">${t('menu.toSarga')}</button>
    <button data-action="add-heading" data-kind="section" data-before="${id}">${t('menu.sectionHere')}</button>
    <button data-action="add-heading" data-kind="subsection" data-before="${id}">${t('menu.subsectionHere')}</button>
    <button data-action="copy-link" data-at="${id}">${t('share.copyVerse')}</button>
    <button data-action="pdf-of" data-at="${id}">${t('pdf.of')}</button>
    <button data-action="unapprove" data-verse="${id}" class="danger">${t('menu.unapprove')}</button>
    ${retractItem(id)}`;
/** "Retract all N verses from this request", when the verse came from a request that gave more than one. */
function retractItem(verseId) {
  const iid = document.getElementById(`verse-${verseId}`)?.dataset.origin;
  const n = iid ? document.querySelectorAll(`.verse[data-origin="${CSS.escape(iid)}"]`).length : 0;
  return n > 1 ? html`<button data-action="retract-instance" data-iid="${iid}" data-n="${n}" class="danger">${t('menu.retractInstance', { n })}</button>` : '';
}
const headingMenu = (id) => html`
    <button data-action="rename-heading" data-heading="${id}">${t('menu.renameHeading')}</button>
    <button data-action="copy-link" data-at="${id}">${t('share.copy')}</button>
    <button data-action="pdf-of" data-at="${id}">${t('pdf.of')}</button>
    <button data-action="move-verse" data-verse="${id}" data-delta="-1">${t('menu.up')}</button>
    <button data-action="move-verse" data-verse="${id}" data-delta="1">${t('menu.down')}</button>
    <button data-action="delete-heading" data-heading="${id}" class="danger">${t('menu.deleteHeading')}</button>`;

function showMenu(items, x, y) {
  const menu = $('#menu');
  const sheet = window.matchMedia(SMALL_SCREEN).matches;
  menu.innerHTML = fmt(html`${items}
    ${sheet ? html`<button data-action="hide-menu" class="sheet-cancel">${t('cancel')}</button>` : ''}`);
  menu.classList.toggle('sheet', sheet);
  menu.hidden = false;
  if (sheet) {
    menu.style.left = '';
    menu.style.top = '';
  } else {
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - r.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - r.height - 8))}px`;
    menu.querySelector('button').focus();
  }
}
function hideMenu() { const m = $('#menu'); if (m) m.hidden = true; }

async function showOrigin(verseId) {
  const kavya = await snap.json(M.paths.kavya(ctx.pid));
  const f = M.findVerse(kavya, verseId);
  if (!f) return toast(t('origin.notFound'), 'error');
  const o = f.verse.origin || {};
  const inst = o.instance && snap.has(M.paths.file(ctx.pid, o.instance, 'request.json'))
    ? await loadInstance(ctx.pid, o.instance) : null;
  const cand = inst?.candidates?.candidates?.find((c) => c.id === o.candidate);
  const parent = inst?.request.parent?.instance;
  openDialog(html`<h2>${t('origin.title', { n: M.verseNumber(kavya, verseId) })}</h2>
    ${inst ? html`<dl class="meta">
        <dt>${t('origin.instance')}</dt><dd class="dev">${inst.title || o.instance} <small class="muted">(${typeName(inst.request.type)})</small></dd>
        ${inst.request.brief ? html`<dt>${t('f.subject')}</dt><dd class="dev">${inst.request.brief}</dd>` : ''}
        ${inst.request.instructions ? html`<dt>${t('f.directions')}</dt><dd class="dev">${inst.request.instructions}</dd>` : ''}
        <dt>${t('origin.candidate')}</dt><dd>${o.candidate}${cand?.revises ? ` ${t('origin.revisionOf', { id: cand.revises })}` : ''}</dd>
        ${parent ? html`<dt>${t('origin.builtOn')}</dt><dd><a href="${link('p', ctx.pid, 'i', parent)}" data-action="close-dialog">${parent}</a></dd>` : ''}
        <dt>${t('f.requested')}</dt><dd>${t('f.byWhen', { when: when(inst.request.created_at), who: inst.request.created_by || '?' })}</dd>
        <dt>${t('origin.approved')}</dt><dd>${t('f.byWhen', { when: when(o.approved_at), who: o.approved_by || '?' })}</dd>
      </dl>` : html`<p class="muted">${t('origin.gone', { id: o.instance || '?' })}</p>`}
    ${cand && cand.text !== f.verse.text ? html`<h3>${t('origin.firstText')}</h3><div class="text dev">${cand.text}</div>` : ''}
    ${cand?.notes ? html`<h3>${t('origin.note')}</h3><p>${cand.notes}</p>` : ''}
    ${(f.verse.history || []).length ? html`<h3>${t('origin.edits')}</h3><ul>${f.verse.history.map((h) => html`<li>${t('f.byWhen', { when: when(h.at), who: h.by })}:
      <div class="text dev small">${h.text}</div></li>`)}</ul>` : ''}
    <div class="row dialog-actions">
      ${inst ? html`<a class="button primary" href="${link('p', ctx.pid, 'i', o.instance)}?c=${o.candidate}" data-action="close-dialog">${t('origin.open')}</a>` : ''}
      <button data-action="close-dialog">${t('close')}</button></div>`);
}

// ---------------------------------------------------------------- writes
async function createJobs(pid, base, variants = 1) {
  const at = M.nowIso();
  const reqs = Array.from({ length: variants }, () => ({
    schema: M.REQUEST_SCHEMA, ...base, id: M.newInstanceId(), project: pid, created_at: at, created_by: me(),
  }));
  if (variants > 1) reqs.forEach((r) => { r.group = reqs[0].id; });
  const label = `studio: request ${base.type}${variants > 1 ? ` ×${variants}` : ''} — ${base.title || M.jobTitle(base)}`;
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
      + `${r.title ? `**${r.title}**\n\n` : ''}${r.brief || r.feedback || r.source || ''}\n\n`
      + `_Opened by Sutra Studio for ${r.created_by}. The Claude routine picks this up automatically; `
      + 'it closes this issue when done._', [M.JOB_LABEL]);
    issuesCache = null;
  } catch (e) {
    toast(t('err.ring', { err: explain(e) }), 'error', 12000);
  }
}

const reviewForm = () => $('form[data-form=review]');
function selectedCandidates(form = reviewForm()) {
  return form ? [...form.querySelectorAll('input[name=cand]:checked')].map((i) => i.value) : [];
}
/** Show the selection bar while at least one candidate is ticked. */
function updateBulkBar() {
  const form = reviewForm();
  const bar = form?.querySelector('.bulkbar');
  if (!bar) return;
  const n = selectedCandidates(form).length;
  bar.hidden = n === 0;
  bar.querySelector('.count').textContent = t('rev.selected', { n });
  document.body.classList.toggle('has-bulkbar', n > 0);
}

/** Approve, reject or clear the decision on candidates of the open instance. */
async function decide(op, ids) {
  if (!ids.length) return toast(t('rev.needSelect'));
  const { pid, iid } = ctx;
  const at = M.nowIso();
  const reviewPath = M.paths.file(pid, iid, 'review.json');
  if (op === 'approve') {
    const failing = ids.filter((id) => document.getElementById(`cand-${id}`)?.classList.contains('metre-bad'));
    if (failing.length && !confirm(t('rev.metreConfirm', { ids: failing.join(', ') }))) return;
    const { sargaId, headingId } = parseTarget(reviewForm()?.querySelector('select[name=target]')?.value);
    await act(t('act.approve', { n: ids.length }), () => repo.commit(`studio: approve ${ids.join(', ')} from ${iid} into the kavya`, async (s) => {
      const [kavya, review, cands] = await Promise.all([
        s.json(M.paths.kavya(pid)), s.json(reviewPath, {}), s.json(M.paths.file(pid, iid, 'candidates.json')),
      ]);
      const chosen = cands.candidates.filter((c) => ids.includes(c.id));
      const out = M.approve(kavya, review, { instance: iid, candidates: chosen, sargaId, headingId, by: me(), at });
      return [{ path: M.paths.kavya(pid), json: out.kavya }, { path: reviewPath, json: out.review }];
    }));
  } else if (op === 'reject') {
    await act(t('act.reject'), () => repo.commit(`studio: reject ${ids.join(', ')} in ${iid}`, async (s) =>
      [{ path: reviewPath, json: M.reject(await s.json(reviewPath, {}), ids, { by: me(), at }) }]));
  } else if (op === 'reset') {
    await act(t('act.reset'), () => repo.commit(`studio: clear decision on ${ids.join(', ')} in ${iid}`, async (s) => {
      const review = await s.json(reviewPath, {});
      const approved = ids.filter((id) => review[id]?.state === 'approved');
      if (approved.length) throw new Error(t('rev.inKavyaError', { ids: approved.join(', ') }));
      return [{ path: reviewPath, json: M.resetReview(review, ids) }];
    }));
  }
}

/** Save how many studies a day one target gets ('' = any poet), keeping the rest of kavis/auto.json. */
async function saveAutoTarget(target, n) {
  await act(t('act.autoSettings'), () => repo.commit(`studio: ${target || 'any poet'}: ${n} studies a day`, async (s) => {
    const cur = M.normalizeAuto(await s.json('kavis/auto.json', {}));
    const next = { project: cur.project || ctx.pid, any: cur.any, poets: { ...cur.poets }, start_hour: cur.start_hour, updated_at: M.nowIso(), updated_by: me() };
    if (target) next.poets[target] = n; else next.any = n;
    return [{ path: 'kavis/auto.json', json: next }];
  }));
}

const forms = {
  async settings(form, data) {
    cfg = { name: data.get('name').trim(), owner: data.get('owner').trim(), repo: data.get('repo').trim(), token: data.get('token').trim() };
    localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
    connect();
    try {
      snap = await repo.latest();
      toast(t('settings.connected'), 'ok');
      location.hash = sessionStorage.getItem(RETURN_KEY) || '#/';
      sessionStorage.removeItem(RETURN_KEY);
      await render();
    } catch (e) {
      toast(explain(e), 'error', 9000);
    }
  },

  'new-project': async (form, data) => {
    const title = data.get('title').trim();
    const pid = (data.get('id').trim() || M.slugify(title) || `project-${M.randomTag(4)}`).replace(/[^a-z0-9-]/g, '-');
    if (snap.has(M.paths.project(pid))) return toast(t('home.exists', { id: pid }), 'error');
    const skills = snap.dirs('skills').filter((n) => snap.has(`skills/${n}/SKILL.md`));
    await act(t('act.createProject'), () => repo.commit(`studio: new project ${pid}`, (s) => {
      if (s.has(M.paths.project(pid))) throw new Error(t('home.exists', { id: pid }));
      return [
        { path: M.paths.project(pid), json: { id: pid, title, description: data.get('description').trim(), created_at: M.nowIso(), default_skills: skills.filter((n) => n === 'chandas-check') } },
        { path: M.paths.kavya(pid), json: M.emptyKavya(title) },
        { path: M.paths.projectInstructions(pid), text: `# ${title}: project instructions\n\nRules for this project only (characters, narrative plan, preferred metres, tone).\n` },
      ];
    }).then((sha) => { navigateAfter(link('p', pid)); return sha; }));
  },

  async generate(form, data) {
    const parent = data.get('parent');
    const target = parseTarget(data.get('target'));
    const base = {
      type: 'compose',
      title: data.get('title').trim(),
      brief: data.get('brief').trim(),
      chandas: data.get('chandas').trim(),
      count: Math.max(0, parseInt(data.get('count'), 10) || 0), // 0 = Claude decides how many; no upper limit
      instructions: data.get('instructions').trim(),
      skills: data.getAll('skill'),
      kavis: data.getAll('kavi'),
      context: { sarga: target.sargaId, section: target.headingId, include_kavya: data.get('include_kavya') === 'on' },
      parent: parent ? { instance: parent, candidates: [] } : null,
    };
    const variants = 1 + (Number(data.get('extra')) || 0); // extra parallel attempts on top of the one run
    await act(t('act.send'), async () => {
      const { sha, ids } = await createJobs(ctx.pid, base, variants);
      navigateAfter(ids.length === 1 ? link('p', ctx.pid, 'i', ids[0]) : link('p', ctx.pid, 'instances'));
      return sha;
    });
  },

  review: (form, data, submitter) => decide(submitter?.value, selectedCandidates(form)),

  async revise(form, data) {
    const ids = data.get('ids').split(',').filter(Boolean);
    const inst = await loadInstance(ctx.pid, ctx.iid);
    const r = inst.request;
    const base = {
      type: 'revise',
      title: `${inst.title || ctx.iid}: revision`,
      brief: r.brief || '',
      chandas: data.get('chandas').trim() || r.chandas || '',
      count: ids.length,
      instructions: r.instructions || '',
      feedback: data.get('feedback').trim(),
      skills: r.skills || [],
      context: r.context || {},
      parent: { instance: ctx.iid, candidates: ids },
    };
    await act(t('act.revise'), async () => {
      const { sha, ids: created } = await createJobs(ctx.pid, base, 1);
      navigateAfter(link('p', ctx.pid, 'i', created[0]));
      return sha;
    });
  },

  async upload(form) {
    const files = [...form.querySelector('input[type=file]').files];
    const tooBig = files.filter((f) => f.size > MAX_UPLOAD);
    if (tooBig.length) return toast(t('src.tooBig', { names: tooBig.map((f) => f.name).join(', ') }), 'error');
    const changes = [];
    for (const f of files) {
      changes.push({ path: `${M.paths.sources(ctx.pid)}/${M.safeFileName(f.name)}`, base64: bytesToBase64(new Uint8Array(await f.arrayBuffer())) });
    }
    await act(t('act.upload', { n: files.length }), () => repo.commit(`studio: add source ${files.map((f) => f.name).join(', ')}`, () => changes));
  },

  async skills(form, data) {
    const chosen = data.getAll('skill');
    await act(t('act.skills'), () => repo.commit(`studio: default skills for ${ctx.pid}: ${chosen.join(', ') || 'none'}`, async (s) => {
      const project = await s.json(M.paths.project(ctx.pid));
      return [{ path: M.paths.project(ctx.pid), json: { ...project, default_skills: chosen } }];
    }));
  },

  async instructions(form, data) {
    const path = data.get('path');
    const base = data.get('base') || '';
    const text = data.get('text').replace(/\r\n/g, '\n');
    await act(t('act.instructions'), () => repo.commit(`studio: update ${path}`, (s) => {
      // Claude or someone else changed the file after this page was opened: do not overwrite it.
      if ((s.blobSha(path) || '') !== base) throw new Error(t('ins.stale'));
      return [{ path, text: text.endsWith('\n') ? text : text + '\n' }];
    }).then((sha) => { mdViews[path] = 'read'; return sha; }));
  },

  async instruct(form, data) {
    const brief = data.get('brief').trim();
    const target = data.get('target');
    if (!instructionFiles(ctx.pid).includes(target)) throw new Error(`Unknown instructions file: ${target}`);
    const short = brief.replace(/\s+/g, ' ');
    const base = {
      type: 'instruct',
      title: `${t('type.instruct')}: ${short.length > 60 ? `${short.slice(0, 60)}…` : short}`,
      brief, target, instructions: '', skills: [], context: {}, parent: null,
    };
    await act(t('act.send'), async () => {
      const { sha, ids } = await createJobs(ctx.pid, base, 1);
      navigateAfter(link('p', ctx.pid, 'i', ids[0]));
      return sha;
    });
  },

  async 'new-place'(form, data) {
    const spec = {
      kind: data.get('kind'), sargaId: data.get('sarga'), sectionId: data.get('section'),
      chapterTitle: data.get('chapterTitle') || '', sectionTitle: data.get('sectionTitle') || '', subsectionTitle: data.get('subsectionTitle') || '',
    };
    const names = [spec.chapterTitle, spec.sectionTitle, spec.subsectionTitle].map((x) => x.trim()).filter(Boolean);
    const select = placeCtx?.select;
    let made = null;
    await act(t('act.addPlace'), () => repo.commit(`studio: add ${spec.kind} ${names.map((x) => `"${x}"`).join(' › ')}`, async (s) => {
      made = M.addPlace(await s.json(M.paths.kavya(ctx.pid)), spec);
      return [{ path: M.paths.kavya(ctx.pid), json: made.kavya }];
    }), {
      async stay() {
        $('#place-dialog').close();
        if (!select?.isConnected) { await render(); return; }
        // Refill the chooser it was opened from and select the new place; the rest of the page stays as typed.
        select.innerHTML = fmt(targetOptions(await snap.json(M.paths.kavya(ctx.pid)), `${made.sargaId}|${made.headingId}`));
        if (select.form) select.form.dataset.dirty = '1';
        select.focus();
      },
    });
  },

  async 'edit-verse'(form, data) {
    const id = data.get('verse');
    const text = data.get('text').replace(/\r\n/g, '\n').trim();
    await act(t('act.saveVerse'), () => repo.commit(`studio: edit verse ${id}`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.editVerse(await s.json(M.paths.kavya(ctx.pid)), id, text, { by: me(), at: M.nowIso() }) }]));
  },

  async 'remove-sarga'(form, data) {
    const s0 = (await snap.json(M.paths.kavya(ctx.pid))).sargas.find((s) => s.id === data.get('sarga'));
    if (!s0) throw new Error(t('sarga.gone'));
    await removeSarga(s0, data.get('fate') === 'move' ? data.get('to') : null);
  },

  async 'move-to-sarga'(form, data) {
    const id = data.get('verse');
    const { sargaId, headingId } = parseTarget(data.get('target'));
    await act(t('act.move'), () => repo.commit(`studio: move verse ${id}`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.moveVerseToSarga(await s.json(M.paths.kavya(ctx.pid)), id, sargaId, headingId) }]));
  },

  async study(form, data) {
    const kaviId = data.get('kavi');
    const studyId = data.get('study');
    const [meta, studies] = await Promise.all([snap.json(M.kaviPaths.meta(kaviId), { name: kaviId }), snap.json(M.kaviPaths.studies(kaviId), [])]);
    const s = studies.find((x) => x.id === studyId);
    if (!s) throw new Error(t('study.gone'));
    const theme = s.theme.length > 50 ? `${s.theme.slice(0, 50)}…` : s.theme;
    const base = {
      type: 'study', title: `${t('type.study')}: ${meta.name} — ${theme}`, kavi: kaviId, study: studyId, work: s.work, brief: s.theme,
      instructions: data.get('instructions').trim(), skills: [], context: {}, parent: null,
    };
    await act(t('act.send'), async () => {
      const { sha, ids } = await createJobs(ctx.pid, base, 1);
      navigateAfter(link('p', ctx.pid, 'i', ids[0]));
      return sha;
    });
  },

  async 'add-study'(form, data) {
    const kaviId = data.get('kavi');
    const work = data.get('work').trim();
    const theme = data.get('theme').trim();
    await act(t('act.addStudy'), () => repo.commit(`studio: add study for ${kaviId}: ${work}`, async (s) => {
      const studies = await s.json(M.kaviPaths.studies(kaviId), []);
      const base = M.slugify(`${work} ${theme}`) || 'study';
      let id = base;
      for (let n = 2; studies.some((x) => x.id === id); n++) id = `${base}-${n}`;
      return [{ path: M.kaviPaths.studies(kaviId), json: [...studies, { id, work, theme, added_by: me() }] }];
    }));
  },

  async 'add-kavi'(form, data) {
    const name = data.get('name').trim();
    const nameEn = data.get('name_en').trim();
    const id = M.slugify(nameEn) || `kavi-${M.randomTag(4)}`;
    if (snap.has(M.kaviPaths.meta(id))) return toast(t('kavi.exists', { id }), 'error');
    const works = data.get('works').split(/[,،;]/).map((w) => w.trim()).filter(Boolean);
    const order = Math.max(0, ...(await loadKavis()).map((k) => Number(k.order) || 0)) + 1;
    await act(t('act.addKavi'), () => repo.commit(`studio: add poet ${nameEn}`, (s) => {
      if (s.has(M.kaviPaths.meta(id))) throw new Error(t('kavi.exists', { id }));
      return M.newKaviFiles({ id, name, name_en: nameEn, tradition: data.get('tradition'), order, works });
    }).then((sha) => { navigateAfter(link('p', ctx.pid, 'kavis', id)); return sha; }));
  },

  async ingest(form, data) {
    const path = data.get('path');
    const plan = ingestPlan(form);
    if (plan.error || plan.none) return toast(plan.error || t('ingest.nothing'), 'error');
    const pages = plan.spec;
    const shown = pages.length > 40 ? `${pages.slice(0, 40)}…` : pages;
    const base = {
      type: 'ingest', title: `Transcribe ${path.split('/').pop()} pp. ${shown || 'all remaining'}`,
      source: path, pages, overwrite: plan.overwrite, instructions: data.get('instructions').trim(), skills: [], context: {}, parent: null,
    };
    await act(t('act.send'), async () => {
      const { sha, ids } = await createJobs(ctx.pid, base, 1);
      navigateAfter(link('p', ctx.pid, 'i', ids[0]));
      return sha;
    });
  },
};

/**
 * Remove chapter `s0`, moving its contents to chapter `moveTo`, or else sending its verses back to
 * review: their candidates become pending again in their own instances.
 */
async function removeSarga(s0, moveTo) {
  await act(t('act.removeSarga'), () => repo.commit(`studio: remove chapter "${s0.title}"`, async (s) => {
    const { kavya, verses } = M.removeSarga(await s.json(M.paths.kavya(ctx.pid)), s0.id, { moveTo });
    const changes = [{ path: M.paths.kavya(ctx.pid), json: kavya }];
    if (moveTo) return changes;
    const byInstance = new Map();
    for (const v of verses) {
      const o = v.origin;
      if (o?.instance && o.candidate) byInstance.set(o.instance, [...(byInstance.get(o.instance) || []), o.candidate]);
    }
    for (const [iid, cands] of byInstance) {
      const reviewPath = M.paths.file(ctx.pid, iid, 'review.json');
      if (s.has(reviewPath)) changes.push({ path: reviewPath, json: M.resetReview(await s.json(reviewPath, {}), cands) });
    }
    return changes;
  }));
}

const dialogButtons = (primary) => html`<div class="row dialog-actions"><button class="primary">${primary}</button><button type="button" data-action="close-dialog">${t('cancel')}</button></div>`;

const actions = {
  forget() {
    cfg.token = '';
    localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
    connect();
    render();
  },
  'close-dialog': () => closeDialog(),
  'close-place': () => $('#place-dialog').close(),

  async 'new-place'(el) {
    const select = el.closest('.with-new')?.querySelector('select');
    const kavya = await snap.json(M.paths.kavya(ctx.pid), M.emptyKavya(ctx.pid));
    placeCtx = { select, kavya };
    // Start from the place already chosen in the picker, so its chapter and section are preselected.
    const { sargaId, headingId } = parseTarget(select?.value);
    const sarga = kavya.sargas.find((s) => s.id === sargaId) || kavya.sargas[kavya.sargas.length - 1];
    const d = $('#place-dialog');
    d.innerHTML = fmt(placeForm(kavya, sarga?.id, sarga && headingId ? M.sectionOf(sarga, headingId) : null));
    d.showModal();
    syncPlaceForm(d.querySelector('form'));
    d.querySelector('input[name=kind]:checked').focus();
  },
  'hide-menu': () => hideMenu(),
  'verse-menu': (el) => { const r = el.getBoundingClientRect(); showMenu(verseMenu(el.dataset.verse), r.left, r.bottom); },
  'heading-menu': (el) => { const r = el.getBoundingClientRect(); showMenu(headingMenu(el.dataset.heading), r.left, r.bottom); },

  async 'add-heading'(el) {
    hideMenu();
    const { kind, before, sarga } = el.dataset;
    const title = prompt(t(kind === 'section' ? 'kavya.sectionPrompt' : 'kavya.subsectionPrompt'));
    if (!title?.trim()) return;
    await act(t('act.addHeading'), () => repo.commit(`studio: add ${kind} "${title.trim()}"`, async (s) => {
      const kavya = await s.json(M.paths.kavya(ctx.pid));
      const sargaId = sarga || M.findVerse(kavya, before)?.sarga.id;
      return [{ path: M.paths.kavya(ctx.pid), json: M.addHeading(kavya, sargaId, { kind, title: title.trim(), beforeId: before || null }).kavya }];
    }));
  },

  async 'rename-heading'(el) {
    hideMenu();
    const id = el.dataset.heading;
    const f = M.findVerse(await snap.json(M.paths.kavya(ctx.pid)), id);
    const title = prompt(t('kavya.headingRenamePrompt'), f?.verse.title || '');
    if (!title?.trim()) return;
    await act(t('act.renameHeading'), () => repo.commit(`studio: rename heading to "${title.trim()}"`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.renameHeading(await s.json(M.paths.kavya(ctx.pid)), id, title.trim()) }]));
  },

  async 'delete-heading'(el) {
    hideMenu();
    const id = el.dataset.heading;
    const f = M.findVerse(await snap.json(M.paths.kavya(ctx.pid)), id);
    if (!confirm(t('heading.deleteConfirm', { title: f?.verse.title || '' }))) return;
    await act(t('act.deleteHeading'), () => repo.commit(`studio: remove heading "${f?.verse.title || id}"`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.removeVerse(await s.json(M.paths.kavya(ctx.pid)), id).kavya }]));
  },
  origin: (el) => { hideMenu(); showOrigin(el.dataset.verse); },

  async 'edit-verse'(el) {
    hideMenu();
    const kavya = await snap.json(M.paths.kavya(ctx.pid));
    const f = M.findVerse(kavya, el.dataset.verse);
    openDialog(html`<h2>${t('edit.title', { n: M.verseNumber(kavya, f.verse.id) })}</h2>
      <form data-form="edit-verse" class="stack"><input type="hidden" name="verse" value="${f.verse.id}">
        <textarea name="text" rows="5" class="dev">${f.verse.text}</textarea>
        <p class="muted">${t('edit.keep')}</p>
        ${dialogButtons(t('save'))}</form>`);
  },

  'move-verse': async (el) => {
    hideMenu();
    const id = el.dataset.verse;
    const delta = Number(el.dataset.delta);
    await act(t('act.move'), () => repo.commit(`studio: move verse ${id} ${delta < 0 ? 'up' : 'down'}`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.moveVerse(await s.json(M.paths.kavya(ctx.pid)), id, delta) }]));
  },

  async 'move-to-sarga'(el) {
    hideMenu();
    const kavya = await snap.json(M.paths.kavya(ctx.pid));
    openDialog(html`<h2>${t('move.title')}</h2>
      <form data-form="move-to-sarga" class="stack"><input type="hidden" name="verse" value="${el.dataset.verse}">
        ${placePicker(kavya, '')}
        ${dialogButtons(t('move.go'))}</form>`);
  },

  async unapprove(el) {
    hideMenu();
    const id = el.dataset.verse;
    if (!confirm(t('unapprove.confirm'))) return;
    await act(t('act.unapprove'), () => repo.commit(`studio: send verse ${id} back to staging`, async (s) => {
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
    const title = prompt(t('kavya.newSargaPrompt'));
    if (!title?.trim()) return;
    await act(t('act.addSarga'), () => repo.commit(`studio: add sarga "${title.trim()}"`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.addSarga(await s.json(M.paths.kavya(ctx.pid)), title.trim()) }]));
  },

  async 'rename-sarga'(el) {
    const kavya = await snap.json(M.paths.kavya(ctx.pid));
    const s0 = kavya.sargas.find((s) => s.id === el.dataset.sarga);
    const title = prompt(t('kavya.renamePrompt'), s0?.title || '');
    if (!title?.trim()) return;
    await act(t('act.renameSarga'), () => repo.commit(`studio: rename sarga to "${title.trim()}"`, async (s) =>
      [{ path: M.paths.kavya(ctx.pid), json: M.renameSarga(await s.json(M.paths.kavya(ctx.pid)), el.dataset.sarga, title.trim()) }]));
  },

  /** Remove a chapter: an empty one after a confirmation; one with verses asks where they go. */
  async 'remove-sarga'(el) {
    const kavya = await snap.json(M.paths.kavya(ctx.pid));
    const s0 = kavya.sargas.find((s) => s.id === el.dataset.sarga);
    if (!s0) return;
    const n = s0.verses.filter((v) => !M.isHeading(v)).length;
    if (!n) {
      if (!confirm(t('sarga.removeEmpty', { title: s0.title }))) return;
      await removeSarga(s0, null);
      return;
    }
    const others = kavya.sargas.map((s, i) => ({ s, i })).filter(({ s }) => s.id !== s0.id);
    const choice = (value, label, checked, extra = '') => html`<label class="check choice"><input type="radio" name="fate" value="${value}" ${checked ? 'checked' : ''}> <span>${label}${extra}</span></label>`;
    openDialog(html`<h2 class="dev">${t('sarga.removeTitle', { title: s0.title })}</h2>
      <form data-form="remove-sarga" class="stack"><input type="hidden" name="sarga" value="${s0.id}">
        <p>${t('sarga.hasVerses', { n })}</p>
        ${others.length ? choice('move', t('sarga.moveTo'), true, html` <select name="to" class="dev">${others.map(({ s, i }) =>
          html`<option value="${s.id}" ${i === kavya.sargas.indexOf(s0) - 1 ? 'selected' : ''}>${i + 1}. ${s.title}</option>`)}</select>`) : ''}
        ${choice('review', t('sarga.toReview'), !others.length)}
        <p class="muted small">${t('sarga.undoHint')}</p>
        ${dialogButtons(t('sarga.removeGo'))}</form>`);
  },

  /** Switch an instructions file between the formatted text and the Markdown editor. */
  'md-view'(el) {
    const form = el.closest('form');
    const view = el.dataset.view;
    mdViews[form.querySelector('[name=path]').value] = view;
    form.classList.toggle('mode-read', view === 'read');
    form.classList.toggle('mode-edit', view === 'edit');
    form.querySelectorAll('[data-action=md-view]').forEach((b) => b.setAttribute('aria-pressed', String(b === el)));
    if (view === 'read') {
      const text = form.querySelector('textarea').value;
      form.querySelector('.md-read').innerHTML = text.trim() ? renderMarkdown(text, { shift: 1 }) : fmt(html`<p class="muted">${t('md.empty')}</p>`);
    } else form.querySelector('textarea').focus({ preventScroll: true });
  },

  'select-all': () => {
    document.querySelectorAll('.candidate.pending input[name=cand]').forEach((i) => { i.checked = true; });
    reviewForm().dataset.dirty = '1';
    updateBulkBar();
  },

  'clear-selection': () => {
    document.querySelectorAll('input[name=cand]').forEach((i) => { i.checked = false; });
    delete reviewForm().dataset.dirty;
    updateBulkBar();
  },

  decide: (el) => decide(el.dataset.op, [el.dataset.cand]),

  async 'revise-dialog'(el) {
    const ids = el.dataset.cand ? [el.dataset.cand] : selectedCandidates();
    if (!ids.length) return toast(t('rev.needSelect'));
    const inst = await loadInstance(ctx.pid, ctx.iid);
    openDialog(html`<h2>${t('revise.title', { ids: ids.join(', ') })}</h2>
      <form data-form="revise" class="stack"><input type="hidden" name="ids" value="${ids.join(',')}">
        <label>${t('revise.what')}<textarea name="feedback" rows="5" required class="dev" placeholder="${t('revise.placeholder')}"></textarea></label>
        <label>${t('f.metre')}${metreOptions(inst.request.chandas || '')}</label>
        ${dialogButtons(t('gen.send'))}</form>`);
  },

  'pdf-open': () => pickGroup(groupOnScreen()),
  'pdf-of': (el) => { hideMenu(); pickGroup(el.dataset.at); },
  'pdf-close': () => { pick = null; paintPdf(); },
  'pdf-size': () => { pick.small = !pick.small; paintPdf(); },
  'pdf-show': (el) => showVerse(pick[el.dataset.end]),
  async 'pdf-copy'() {
    const { from, to } = pick;
    const n = document.querySelectorAll('.verse.in-range').length;
    try {
      await navigator.clipboard.writeText(M.rangeText(ctx.kavya, from, to));
      toast(t('pdf.copied', { n }), 'ok');
    } catch { toast(t('pdf.copyFailed'), 'error'); }
  },
  /** The browser's print engine writes the PDF: it is the only one here that shapes Devanagari correctly. */
  'pdf-make'() {
    if (typeof window.print !== 'function') { toast(t('pdf.noPrint'), 'error'); return; }
    const chapters = M.rangeContent(ctx.kavya, pick.from, pick.to);
    const items = chapters.flatMap((s) => s.items).filter((v) => v.kind === 'verse');
    const [a, b] = [items[0].number, items[items.length - 1].number];
    $('#print').innerHTML = fmt(printDoc(ctx.project, chapters));
    document.body.classList.add('print-range');
    toast(t('pdf.saveHint'), 'info', 6000);
    const title = document.title;
    document.title = `${ctx.project.title} ${a === b ? a : `${a}-${b}`}`; // browsers offer this as the file name
    window.addEventListener('afterprint', () => { document.title = title; }, { once: true });
    window.print();
  },

  async 'copy-link'(el) {
    hideMenu();
    const url = shareUrl(el.dataset.at);
    try {
      await navigator.clipboard.writeText(url);
      toast(t('share.copied'), 'ok', 6000);
    } catch {
      prompt(t('share.prompt'), url);
    }
  },

  async 'retract-instance'(el) {
    hideMenu();
    const iid = el.dataset.iid;
    if (!confirm(t('retract.confirm', { n: el.dataset.n || '' }))) return;
    await act(t('act.retract'), () => repo.commit(`studio: retract all verses of ${iid} from the kavya`, async (s) => {
      const { kavya, verses } = M.removeInstanceVerses(await s.json(M.paths.kavya(ctx.pid)), iid);
      const reviewPath = M.paths.file(ctx.pid, iid, 'review.json');
      const review = await s.json(reviewPath, {});
      const approved = Object.keys(review).filter((cid) => review[cid]?.state === 'approved');
      if (!verses.length && !approved.length) throw new Error(t('retract.none'));
      const changes = [{ path: M.paths.kavya(ctx.pid), json: kavya }];
      if (s.has(reviewPath)) changes.push({ path: reviewPath, json: M.resetReview(review, [...new Set([...approved, ...verses.map((v) => v.origin.candidate)])]) });
      return changes;
    }));
  },

  /** One extra study now, for a poet or for "any poet"; it waits its turn if one is running. */
  async 'learn-now'(el) {
    const kavi = el.dataset.kavi || '';
    const base = {
      type: 'study', auto: true, trigger: 'learn-now', title: '', kavi, study: '', work: '',
      brief: kavi ? `Automatic study of ${kavi}: Claude chooses the aspect and passage from the gaps in kavis/${kavi}/coverage.json.`
        : 'Automatic study: Claude chooses the poet, aspect and passage from the gaps in kavis/*/coverage.json.',
      instructions: '', skills: [], context: {}, parent: null,
    };
    await act(t('act.learnNow'), async () => (await createJobs(ctx.pid, base, 1)).sha);
  },

  async study(el) {
    const kaviId = el.dataset.kavi;
    const [meta, studies] = await Promise.all([snap.json(M.kaviPaths.meta(kaviId), { name: kaviId }), snap.json(M.kaviPaths.studies(kaviId), [])]);
    const s = studies.find((x) => x.id === el.dataset.study);
    if (!s) return toast(t('study.gone'), 'error');
    openDialog(html`<h2>${t('study.title', { name: meta.name })}</h2>
      <p><b class="dev">${s.work}</b><br>${s.theme}</p>
      <p class="muted small">${t('study.explain')}</p>
      <form data-form="study" class="stack"><input type="hidden" name="kavi" value="${kaviId}"><input type="hidden" name="study" value="${s.id}">
        <label>${t('ingest.notes')}<textarea name="instructions" rows="2" placeholder="${t('study.notesPlaceholder')}"></textarea></label>
        ${dialogButtons(t('gen.send'))}</form>`);
  },

  async 'restore-profile'(el) {
    const iid = el.dataset.iid;
    const inst = await loadInstance(ctx.pid, iid);
    const path = M.kaviPaths.profile(inst.kavi);
    const f = (name) => M.paths.file(ctx.pid, iid, name);
    const [after, current] = await Promise.all([snap.text(f('profile.after.md')), snap.text(path)]);
    const later = normText(current) !== normText(after);
    if (!confirm(t(later ? 'study.restoreLater' : 'study.restoreConfirm'))) return;
    await act(t('act.restore'), () => repo.commit(`studio: restore ${path} to before ${iid}`, async (s) => {
      const before = await s.text(f('profile.before.md'));
      if (before == null) throw new Error(t('study.noBefore'));
      return [{ path, text: before }];
    }));
  },

  async versions(el) {
    const path = el.dataset.path;
    if (!instructionFiles(ctx.pid).includes(path)) throw new Error(`Unknown instructions file: ${path}`);
    openDialog(html`<h2>${t('ins.versionsTitle', { file: fileLabel(path) })}</h2><p class="muted">${t('loading')}</p>`);
    try {
      const commits = await repo.fileCommits(path, 50);
      versionsCtx = { path, commits };
      openDialog(versionsList(path, commits));
    } catch (e) {
      closeDialog();
      throw e;
    }
  },

  /** Show (or hide again) what one version changed, or the whole file as it was then. */
  async 'version-show'(el) {
    const { path, commits } = versionsCtx || {};
    const i = Number(el.dataset.i);
    const c = commits?.[i];
    const box = document.getElementById(`ver-${i}`);
    if (!c || !box) return;
    const mode = el.dataset.mode;
    if (box.dataset.mode === mode) { box.innerHTML = ''; delete box.dataset.mode; return; }
    box.dataset.mode = mode;
    box.innerHTML = fmt(html`<p class="muted small">${t('loading')}</p>`);
    const textAt = async (sha) => (sha ? (await repo.snapshot(sha)).text(path) : null);
    const after = await textAt(c.sha);
    let view;
    if (mode === 'text') {
      view = after == null ? html`<p class="muted">${t('ins.deleted')}</p>` : html`<div class="md dev ver-text">${raw(renderMarkdown(after, { shift: 1 }))}</div>`;
    } else {
      const before = await textAt(c.parents?.[0]?.sha);
      view = html`${before == null ? html`<p class="muted small">${t('ins.created')}</p>` : ''}${diffView(before || '', after || '')}`;
    }
    if (box.dataset.mode === mode) box.innerHTML = fmt(view); // not toggled off meanwhile
  },

  async 'restore-instructions'(el) {
    const iid = el.dataset.iid;
    const { request: r } = await loadInstance(ctx.pid, iid);
    if (!instructionFiles(ctx.pid).includes(r.target)) throw new Error(`Unknown instructions file: ${r.target}`);
    const f = (name) => M.paths.file(ctx.pid, iid, name);
    const [after, current] = await Promise.all([snap.text(f('instructions.after.md')), snap.text(r.target)]);
    const later = normText(current) !== normText(after);
    if (!confirm(t(later ? 'inst.restoreLater' : 'inst.restoreConfirm', { file: fileLabel(r.target) }))) return;
    await act(t('act.restore'), () => repo.commit(`studio: restore ${r.target} to before ${iid}`, async (s) => {
      const before = await s.text(f('instructions.before.md'));
      return [{ path: r.target, text: before || '' }];
    }));
  },

  async ring(el) {
    const iid = el.dataset.iid;
    const r = (await loadInstance(ctx.pid, iid)).request;
    await act(t('act.ring'), async () => {
      const sha = await repo.commit(`studio: re-queue ${iid}`, () => [
        { path: M.paths.file(ctx.pid, iid, 'status.json'), json: { state: 'queued', updated_at: M.nowIso(), message: 're-queued' } }]);
      await ringDoorbell(ctx.pid, r);
      return sha;
    });
  },

  async ingest(el) {
    const path = el.dataset.path;
    ingestCtx = await transcriptState(path, await activeIngests());
    const st = ingestCtx;
    const mode = (k) => html`<label><input type="radio" name="mode" value="${k}" ${k === 'next' ? 'checked' : ''}> <span>${t(`ingest.${k}`)}</span></label>`;
    const d = openDialog(html`<h2>${t('ingest.title')}</h2>
      <p class="path">${path.split('/').pop()}</p>
      <p>${transcriptSummary(st)}</p>
      ${st.jobs.length ? html`<p class="note">${t('ingest.busy', { pages: st.claimedAll ? t('ingest.restShort') : M.formatPages(st.claimed) })}</p>` : ''}
      <form data-form="ingest" class="stack"><input type="hidden" name="path" value="${path}">
        <fieldset class="kinds"><legend>${t('ingest.which')}</legend>${['next', 'range', 'rest'].map(mode)}</fieldset>
        <label data-for="next">${t('ingest.count')} <small>${t('ingest.countHint')}</small>
          <input name="count" type="number" inputmode="numeric" min="1" step="1" value="20"></label>
        <label data-for="range">${t('ingest.pages')} <small>${t('ingest.pagesHint')}</small><input name="pages" autocomplete="off"></label>
        <label class="check" data-for="range"><input type="checkbox" name="overwrite"> ${t('ingest.overwrite')}</label>
        <p class="ingest-preview"></p>
        <label>${t('ingest.notes')}<textarea name="instructions" rows="2" placeholder="${t('ingest.notesPlaceholder')}"></textarea></label>
        ${dialogButtons(t('gen.send'))}</form>`);
    syncIngestForm(d.querySelector('form'));
  },

  async undo(el) {
    const sha = el.dataset.sha;
    if (!confirm(t('hist.confirm'))) return;
    await act(t('act.undo'), async () => {
      try {
        return await repo.revert(sha);
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e;
        if (!confirm(t('hist.conflict', { paths: e.paths.join('\n') }))) throw new Error(t('hist.cancelled'));
        return repo.revert(sha, { force: true });
      }
    });
  },
};

// ---------------------------------------------------------------- events
document.addEventListener('click', (e) => {
  const toggle = e.target.closest('.contents button');
  if (toggle) {
    toggle.setAttribute('aria-expanded', toggle.getAttribute('aria-expanded') !== 'true');
    if (toggle.getAttribute('aria-expanded') === 'true') {
      $('#contents-list [aria-current]')?.scrollIntoView({ block: 'nearest' });
    }
    return;
  }
  closeContents();
  const entry = e.target.closest('#contents-list a');
  if (entry && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    const target = document.getElementById(entry.dataset.target);
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
    return;
  }
  const menu = $('#menu');
  if (!menu.hidden && !menu.contains(e.target) && !e.target.closest('[data-action=verse-menu], [data-action=heading-menu]')) hideMenu();
  if (pick && ctx.kavya && !e.target.closest('button, a')) {
    const item = e.target.closest('.verse, .heading, .sarga > h2');
    if (item) {
      if (!window.getSelection().isCollapsed) return; // selecting text by dragging, not a tap
      if (item.dataset.verse) pickVerse(item.dataset.verse);
      else pickGroup(item.dataset.heading || item.parentElement.id.replace('sarga-', ''));
      return;
    }
  }
  const card = e.target.closest('.candidate[data-cand]');
  if (card && !e.target.closest('button, a, input, label, select, summary') && !e.target.closest('dialog')) { tapCandidate(card); return; }
  const el = e.target.closest('[data-action]');
  if (!el || !actions[el.dataset.action]) return;
  if (el.tagName !== 'A') e.preventDefault();
  Promise.resolve(actions[el.dataset.action](el, e)).catch((err) => toast(explain(err), 'error', 9000));
});

document.addEventListener('contextmenu', (e) => {
  const item = e.target.closest('.verse, .heading');
  if (!item || pick) return;
  e.preventDefault();
  const x = e.clientX || item.getBoundingClientRect().left;
  const y = e.clientY || item.getBoundingClientRect().bottom;
  showMenu(item.dataset.heading ? headingMenu(item.dataset.heading) : verseMenu(item.dataset.verse), x, y);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('.contents button[aria-expanded="true"]')) {
    closeContents();
    $('.contents button').focus();
  }
  if (e.key === 'Escape') hideMenu();
  if (e.key === 'Enter' && pick && e.target.matches?.('.verse, .heading')) { e.preventDefault(); e.target.click(); }
  if (e.key === 'Enter' && e.target.matches?.('.candidate[data-cand]')) { e.preventDefault(); tapCandidate(e.target); }
});

document.addEventListener('submit', (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form || !forms[form.dataset.form]) return;
  e.preventDefault();
  delete form.dataset.dirty;
  Promise.resolve(forms[form.dataset.form](form, new FormData(form), e.submitter)).catch((err) => toast(explain(err), 'error', 9000));
});

document.addEventListener('input', (e) => {
  const f = e.target.closest('form');
  if (f) f.dataset.dirty = '1';
  if (f?.dataset.form === 'new-place') syncPlaceForm(f);
  if (f?.dataset.form === 'ingest') syncIngestForm(f);
});
document.addEventListener('change', (e) => {
  if (e.target.name === 'cand') updateBulkBar();
  if (e.target.matches?.('form[data-form=remove-sarga] select[name=to]')) e.target.form.querySelector('input[value=move]').checked = true;
  if (e.target.matches?.('select[data-auto-target]')) {
    saveAutoTarget(e.target.dataset.autoTarget, Number(e.target.value) || 0).catch((err) => toast(explain(err), 'error', 9000));
    return;
  }
  const { pdf } = e.target.dataset;
  if (pdf && pick && ctx.kavya) {
    if (pdf === 'group') { pickGroup(e.target.value); showVerse(pick.from); } else pickEnd(pdf, e.target.value);
  }
  const f = e.target.closest('form[data-form=new-place]');
  if (f) syncPlaceForm(f);
  const g = e.target.closest('form[data-form=ingest]');
  if (g) syncIngestForm(g);
});

$('#lang-toggle').addEventListener('click', (e) => {
  setLang(e.currentTarget.dataset.lang);
  render();
});

window.addEventListener('hashchange', render);

$('#banner-refresh').addEventListener('click', async () => { snap = await repo.latest(); render(); });

// Poll for changes (Claude finishing, other people's edits). Never re-render under someone's typing.
function isEditing() {
  return $('#dialog').open || $('#place-dialog').open || !$('#menu').hidden || busy || !!pick || !!document.querySelector('form[data-dirty]');
}
setInterval(async () => {
  checkSiteVersion();
  if (!repo || !snap || document.hidden || busy) return;
  const seen = snap;
  // A save that finishes while this check waits on GitHub has newer data than what the check fetched.
  const overtaken = () => busy || snap !== seen;
  try {
    const sha = await repo.headSha();
    if (overtaken()) return;
    if (sha === snap.sha) { synced(); return; }
    issuesCache = null;
    if (isEditing()) { $('#banner').hidden = false; return; }
    const next = await repo.snapshot(sha);
    if (overtaken()) return;
    snap = next;
    await render();
  } catch { $('#sync').textContent = t('sync.offline'); }
}, POLL_MS);

checkSiteVersion();
render();
