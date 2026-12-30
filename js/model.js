// Pure data operations on the studio's JSON files (see studio/SCHEMA.md). No DOM, no network.

export const JOB_LABEL = 'studio-job';

const RAND = 'abcdefghijklmnopqrstuvwxyz0123456789';
export function randomTag(n = 4, rnd = Math.random) {
  let s = '';
  for (let i = 0; i < n; i++) s += RAND[Math.floor(rnd() * RAND.length)];
  return s;
}

export function nowIso(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** YYYYMMDD-HHMMSS-xxxx in UTC: sorts by creation time, unique across parallel submissions. */
export function newInstanceId(date = new Date(), rnd = Math.random) {
  const iso = date.toISOString();
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}-${randomTag(4, rnd)}`;
}

export function newVerseId(date = new Date(), rnd = Math.random) {
  return `v-${date.toISOString().slice(0, 10).replace(/-/g, '')}-${randomTag(6, rnd)}`;
}

export function slugify(text) {
  return String(text).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

export const paths = {
  project: (pid) => `projects/${pid}/project.json`,
  kavya: (pid) => `projects/${pid}/kavya.json`,
  projectInstructions: (pid) => `projects/${pid}/instructions.md`,
  sources: (pid) => `projects/${pid}/sources`,
  instances: (pid) => `projects/${pid}/instances`,
  instance: (pid, iid) => `projects/${pid}/instances/${iid}`,
  file: (pid, iid, name) => `projects/${pid}/instances/${iid}/${name}`,
};

export function emptyKavya(title) {
  return { title, sargas: [{ id: `s-${randomTag(4)}`, title: 'प्रथमः सर्गः', verses: [] }] };
}

const clone = (x) => JSON.parse(JSON.stringify(x));

export function findVerse(kavya, verseId) {
  for (let s = 0; s < kavya.sargas.length; s++) {
    const v = kavya.sargas[s].verses.findIndex((x) => x.id === verseId);
    if (v >= 0) return { sargaIndex: s, verseIndex: v, sarga: kavya.sargas[s], verse: kavya.sargas[s].verses[v] };
  }
  return null;
}

// A sarga's `verses` list also holds section and subsection headings, placed before the verses
// they head: { id: "h-…", kind: "section" | "subsection", title }. A heading's group runs until the
// next heading of the same or a higher level.
export const HEADING_KINDS = ['section', 'subsection'];
export const isHeading = (item) => HEADING_KINDS.includes(item?.kind);
const level = (item) => (item.kind === 'section' ? 1 : item.kind === 'subsection' ? 2 : 3);

export function newHeadingId(rnd = Math.random) {
  return `h-${randomTag(6, rnd)}`;
}

/** Number of verses (headings excluded) in the whole kavya. */
export function verseCount(kavya) {
  return kavya.sargas.reduce((n, s) => n + s.verses.filter((x) => !isHeading(x)).length, 0);
}

/**
 * Numbers for every item of one sarga (sargaIndex is 0-based), as a Map id → label.
 * Sections are "c.s", subsections "c.s.ss", verses "c.v", "c.s.v" or "c.s.ss.v";
 * the verse count restarts under each heading. A subsection before any section gets s = 0.
 */
export function numberSarga(sarga, sargaIndex) {
  const out = new Map();
  const c = sargaIndex + 1;
  let sec = 0;
  let sub = 0;
  let v = 0;
  for (const item of sarga.verses) {
    if (item.kind === 'section') { sec++; sub = 0; v = 0; out.set(item.id, `${c}.${sec}`); }
    else if (item.kind === 'subsection') { sub++; v = 0; out.set(item.id, `${c}.${sec}.${sub}`); }
    else {
      v++;
      out.set(item.id, sub ? `${c}.${sec}.${sub}.${v}` : sec ? `${c}.${sec}.${v}` : `${c}.${v}`);
    }
  }
  return out;
}

/** Number label of a verse or heading, like "2.14" or "1.3.2.5". */
export function verseNumber(kavya, itemId) {
  const f = findVerse(kavya, itemId);
  return f ? numberSarga(f.sarga, f.sargaIndex).get(itemId) : '';
}

/** The section a heading belongs to: itself for a section, the nearest section above for a subsection. */
export function sectionOf(sarga, headingId) {
  const i = sarga.verses.findIndex((x) => x.id === headingId);
  for (let j = i; j >= 0; j--) if (sarga.verses[j].kind === 'section') return sarga.verses[j].id;
  return null;
}

/** Where to insert into a sarga so the item lands at the end of a heading's group (or of the sarga). */
function endOfGroup(sarga, headingId) {
  if (!headingId) return sarga.verses.length;
  const i = sarga.verses.findIndex((x) => x.id === headingId);
  if (i < 0 || !isHeading(sarga.verses[i])) throw new Error('That section no longer exists; choose another place.');
  const lv = level(sarga.verses[i]);
  let j = i + 1;
  while (j < sarga.verses.length && !(isHeading(sarga.verses[j]) && level(sarga.verses[j]) <= lv)) j++;
  return j;
}

// ---------------------------------------------------------------- ranges of verses (PDF and copy)
/** Every verse of the kavya in reading order (no headings): [{ id, number, text }]. */
export function flatVerses(kavya) {
  return kavya.sargas.flatMap((s, si) => {
    const nums = numberSarga(s, si);
    return s.verses.filter((v) => !isHeading(v)).map((v) => ({ id: v.id, number: nums.get(v.id), text: v.text }));
  });
}

/**
 * First and last verse of a chapter, section, subsection or single verse, as {from, to} verse ids;
 * without an id, of the whole kavya. Null when it no longer exists or holds no verses.
 */
export function groupRange(kavya, id = null) {
  let items;
  if (!id) items = kavya.sargas.flatMap((s) => s.verses);
  else {
    const sarga = kavya.sargas.find((s) => s.id === id);
    const f = sarga ? null : findVerse(kavya, id);
    if (sarga) items = sarga.verses;
    else if (!f) return null;
    else if (isHeading(f.verse)) items = f.sarga.verses.slice(f.verseIndex, endOfGroup(f.sarga, id));
    else items = [f.verse];
  }
  const verses = items.filter((v) => !isHeading(v));
  return verses.length ? { from: verses[0].id, to: verses[verses.length - 1].id } : null;
}

/**
 * What a range of verses contains, in order: [{ id, title, items: [{ kind, id, number, title | text }] }],
 * one entry per chapter. Chapters and headings appear when at least one of their verses is in the range.
 * The two ends may be given in either order; the result is empty if one of them no longer exists.
 */
export function rangeContent(kavya, from, to) {
  const order = flatVerses(kavya).map((v) => v.id);
  const [a, b] = [order.indexOf(from), order.indexOf(to)].sort((x, y) => x - y);
  if (a < 0) return [];
  const chosen = new Set(order.slice(a, b + 1));
  return kavya.sargas.map((s, si) => {
    const nums = numberSarga(s, si);
    const items = s.verses.filter((v, i) => (isHeading(v)
      ? s.verses.slice(i, endOfGroup(s, v.id)).some((x) => chosen.has(x.id))
      : chosen.has(v.id)));
    return {
      id: s.id, title: s.title,
      items: items.map((v) => (isHeading(v)
        ? { kind: v.kind, id: v.id, number: nums.get(v.id), title: v.title }
        : { kind: 'verse', id: v.id, number: nums.get(v.id), text: v.text })),
    };
  }).filter((s) => s.items.length);
}

/** A range as plain text for the clipboard: chapter and heading titles, then each verse with its number. */
export function rangeText(kavya, from, to) {
  return rangeContent(kavya, from, to)
    .flatMap((s) => [s.title, ...s.items.map((v) => (v.kind === 'verse' ? `${v.text}\n(${v.number})` : `${v.number} ${v.title}`))])
    .join('\n\n');
}

/** Add a section or subsection heading: before `beforeId` if given, otherwise at the end of the sarga. */
export function addHeading(kavya, sargaId, { kind, title, beforeId = null, makeId = newHeadingId }) {
  if (!HEADING_KINDS.includes(kind)) throw new Error(`Unknown heading kind: ${kind}`);
  const k = clone(kavya);
  const sarga = k.sargas.find((s) => s.id === sargaId);
  if (!sarga) throw new Error('Sarga not found');
  let at = sarga.verses.length;
  if (beforeId) {
    at = sarga.verses.findIndex((x) => x.id === beforeId);
    if (at < 0) throw new Error('Verse not found (it may have been moved by someone else).');
  }
  const heading = { id: makeId(), kind, title };
  sarga.verses.splice(at, 0, heading);
  return { kavya: k, heading };
}

export function renameHeading(kavya, headingId, title) {
  const k = clone(kavya);
  const f = findVerse(k, headingId);
  if (!f || !isHeading(f.verse)) throw new Error('Heading not found');
  f.verse.title = title;
  return k;
}

export function addSarga(kavya, title) {
  const k = clone(kavya);
  k.sargas.push({ id: `s-${randomTag(4)}`, title, verses: [] });
  return k;
}

/**
 * Create a new place for verses in one step, and return it as {kavya, sargaId, headingId} (the
 * innermost new item, so the caller can select it):
 * - kind "chapter": a new chapter at the end, with its first section (required) and optionally a
 *   subsection inside that section;
 * - kind "section": a section at the end of chapter `sargaId`, optionally with a subsection;
 * - kind "subsection": a subsection at the end of section `sectionId` of chapter `sargaId`.
 */
export function addPlace(kavya, {
  kind, sargaId = null, sectionId = null, chapterTitle = '', sectionTitle = '', subsectionTitle = '',
  makeSargaId = () => `s-${randomTag(4)}`, makeHeadingId = newHeadingId,
}) {
  const k = clone(kavya);
  const chapter = chapterTitle.trim();
  const section = sectionTitle.trim();
  const subsection = subsectionTitle.trim();
  const heading = (hk, title) => ({ id: makeHeadingId(), kind: hk, title });
  let sarga;
  let at;
  const items = [];
  if (kind === 'chapter' || kind === 'section') {
    if (kind === 'chapter' && !chapter) throw new Error('Give the new chapter a name.');
    if (!section) throw new Error('Give the section a name.');
    if (kind === 'chapter') {
      sarga = { id: makeSargaId(), title: chapter, verses: [] };
      k.sargas.push(sarga);
    } else {
      sarga = k.sargas.find((s) => s.id === sargaId);
      if (!sarga) throw new Error('That chapter no longer exists; choose another.');
    }
    at = sarga.verses.length;
    items.push(heading('section', section));
    if (subsection) items.push(heading('subsection', subsection));
  } else if (kind === 'subsection') {
    sarga = k.sargas.find((s) => s.id === sargaId);
    if (!sarga) throw new Error('That chapter no longer exists; choose another.');
    if (sarga.verses.find((x) => x.id === sectionId)?.kind !== 'section') throw new Error('Choose the section the subsection belongs to.');
    if (!subsection) throw new Error('Give the subsection a name.');
    at = endOfGroup(sarga, sectionId);
    items.push(heading('subsection', subsection));
  } else {
    throw new Error(`Unknown kind of place: ${kind}`);
  }
  sarga.verses.splice(at, 0, ...items);
  return { kavya: k, sargaId: sarga.id, headingId: items[items.length - 1].id };
}

export function renameSarga(kavya, sargaId, title) {
  const k = clone(kavya);
  const s = k.sargas.find((x) => x.id === sargaId);
  if (!s) throw new Error('Sarga not found');
  s.title = title;
  return k;
}

/**
 * Remove a chapter. With `moveTo` (another chapter's id) everything in it (verses, sections and
 * subsections, in order) is appended to the end of that chapter; without it the verses leave the
 * kavya. Returns {kavya, sarga, verses}: the removed chapter and the verses it held, so the caller can
 * send their candidates back to review.
 */
export function removeSarga(kavya, sargaId, { moveTo = null } = {}) {
  const k = clone(kavya);
  const i = k.sargas.findIndex((s) => s.id === sargaId);
  if (i < 0) throw new Error('That chapter no longer exists (it may have been changed by someone else).');
  const [sarga] = k.sargas.splice(i, 1);
  const verses = sarga.verses.filter((v) => !isHeading(v));
  if (moveTo) {
    const target = k.sargas.find((s) => s.id === moveTo);
    if (!target) throw new Error('The chapter to move the verses to no longer exists; choose another.');
    target.verses.push(...sarga.verses);
  }
  return { kavya: k, sarga, verses };
}

/**
 * Approve candidates into a sarga: appended at the end of the sarga, at the end of the section or
 * subsection `headingId`, or inserted after `afterVerseId`.
 * Returns new {kavya, review}. Already-approved candidates are skipped.
 */
export function approve(kavya, review, { instance, candidates, sargaId, headingId = null, afterVerseId = null, by, at, makeId = newVerseId }) {
  const k = clone(kavya);
  const r = clone(review || {});
  const sarga = k.sargas.find((s) => s.id === sargaId);
  if (!sarga) throw new Error('Choose a sarga to add the verses to.');
  let insertAt = afterVerseId ? sarga.verses.findIndex((v) => v.id === afterVerseId) + 1 : endOfGroup(sarga, headingId);
  if (insertAt <= 0 && afterVerseId) insertAt = sarga.verses.length;
  const added = [];
  for (const c of candidates) {
    if (r[c.id]?.state === 'approved') continue;
    const verse = {
      id: makeId(),
      text: c.text,
      chandas: c.chandas || '',
      fields: c.fields || {},
      origin: { instance, candidate: c.id, approved_at: at, approved_by: by },
      history: [],
    };
    sarga.verses.splice(insertAt++, 0, verse);
    r[c.id] = { state: 'approved', verse: verse.id, sarga: sargaId, at, by };
    added.push(verse);
  }
  return { kavya: k, review: r, added };
}

export function reject(review, candidateIds, { by, at }) {
  const r = clone(review || {});
  for (const id of candidateIds) if (r[id]?.state !== 'approved') r[id] = { state: 'rejected', at, by };
  return r;
}

export function resetReview(review, candidateIds) {
  const r = clone(review || {});
  for (const id of candidateIds) delete r[id];
  return r;
}

/**
 * Remove a verse or heading from the kavya; returns {kavya, verse} so the caller can reset the
 * verse's review entry. Removing a heading keeps its verses (they join the group before it).
 */
export function removeVerse(kavya, verseId) {
  const k = clone(kavya);
  const f = findVerse(k, verseId);
  if (!f) throw new Error('Verse not found (it may have been changed by someone else).');
  f.sarga.verses.splice(f.verseIndex, 1);
  return { kavya: k, verse: f.verse };
}

/**
 * Move a verse or heading up (-1) or down (+1) past one item; crosses into the neighbouring sarga
 * at the edges. Moving a verse past a heading moves it into the neighbouring section.
 */
export function moveVerse(kavya, verseId, delta) {
  const k = clone(kavya);
  const f = findVerse(k, verseId);
  if (!f) throw new Error('Verse not found.');
  const { sargaIndex: s, verseIndex: v } = f;
  const verses = k.sargas[s].verses;
  const target = v + delta;
  if (target >= 0 && target < verses.length) {
    [verses[v], verses[target]] = [verses[target], verses[v]];
  } else if (delta < 0 && s > 0) {
    verses.splice(v, 1);
    k.sargas[s - 1].verses.push(f.verse);
  } else if (delta > 0 && s < k.sargas.length - 1) {
    verses.splice(v, 1);
    k.sargas[s + 1].verses.unshift(f.verse);
  }
  return k;
}

/**
 * Take every verse that came from one instance out of the kavya (headings stay).
 * Returns {kavya, verses}; the caller resets those candidates' review entries.
 */
export function removeInstanceVerses(kavya, instance) {
  const k = clone(kavya);
  const verses = [];
  for (const s of k.sargas) {
    s.verses = s.verses.filter((v) => {
      if (isHeading(v) || v.origin?.instance !== instance) return true;
      verses.push(v);
      return false;
    });
  }
  return { kavya: k, verses };
}

/** Move a verse to the end of a sarga, or to the end of one of its sections (`headingId`). */
export function moveVerseToSarga(kavya, verseId, sargaId, headingId = null) {
  const k = clone(kavya);
  const f = findVerse(k, verseId);
  const target = k.sargas.find((s) => s.id === sargaId);
  if (!f || !target) throw new Error('Verse or sarga not found.');
  f.sarga.verses.splice(f.verseIndex, 1);
  target.verses.splice(endOfGroup(target, headingId), 0, f.verse);
  return k;
}

export function editVerse(kavya, verseId, text, { by, at }) {
  const k = clone(kavya);
  const f = findVerse(k, verseId);
  if (!f) throw new Error('Verse not found.');
  if (f.verse.text === text) return k;
  f.verse.history = [...(f.verse.history || []), { at, by, text: f.verse.text }];
  f.verse.text = text;
  return k;
}

/** Status shown in lists: the stored state, plus "stuck" for queued jobs nobody picked up. */
export function displayState(status, now = Date.now(), stuckAfterMs = 10 * 60 * 1000) {
  const state = status?.state || 'unknown';
  if (state === 'queued' || state === 'running') {
    const t = Date.parse(status.updated_at || '');
    const limit = state === 'queued' ? stuckAfterMs : 60 * 60 * 1000;
    if (Number.isFinite(t) && now - t > limit) return 'stuck';
  }
  return state;
}

/**
 * Title shown for a job: the one given when it was requested, else the one Claude gave it in
 * candidates.json, else the start of its subject (while Claude has not named it yet).
 */
export function jobTitle(request, candidates, max = 60) {
  const named = (request?.title || '').trim() || (candidates?.title || '').trim();
  if (named) return named;
  const brief = (request?.brief || '').replace(/\s+/g, ' ').trim();
  return brief.length > max ? `${brief.slice(0, max)}…` : brief;
}

/**
 * How far a long job has got: {written, total, partial} when Claude wrote a plan (it works in
 * batches), else null. `partial` means fewer verses are written than planned.
 */
export function progress(candidates) {
  const total = Number(candidates?.plan?.total);
  if (!Number.isFinite(total) || total <= 0) return null;
  const written = (candidates.candidates || []).length;
  return { written, total, partial: written < total };
}

/** The kinds of job, as the Instances tab groups and filters them. */
export const JOB_CATEGORIES = ['verses', 'studies', 'instructions', 'transcription'];

/** Which kind a job is: verses (compose, revise), studies, instructions or transcription. */
export function jobCategory(type) {
  if (!type || type === 'compose' || type === 'revise') return 'verses'; // a request without a type is a compose (schema 1)
  if (type === 'study') return 'studies';
  if (type === 'instruct') return 'instructions';
  if (type === 'ingest') return 'transcription';
  return 'other';
}

/** The kinds of change on the History tab: the kinds of job, plus the kāvya itself and the site. */
export const HISTORY_CATEGORIES = ['kavya', 'verses', 'studies', 'instructions', 'transcription', 'system'];
const JOB_ID_RE = /\b(\d{8}-\d{6}-[a-z0-9]{4})\b/;
const JOB_WORD = { compose: 'compose', revise: 'revise', ingest: 'ingest', study: 'study', instruct: 'instruct' };

/**
 * Which kind a History step is, from its commit message: {category, undo, job}. `jobType(iid)` gives
 * the type of a job (from its request.json) for steps that name a job but not its kind, such as
 * "studio: start <iid>". An undo is filed under what it undid.
 */
export function historyCategory(message, jobType = () => null) {
  const first = String(message || '').split('\n')[0].trim();
  const undone = /^studio: undo "(.*)" \([0-9a-f]{7,}\)$/.exec(first) || /^Revert "(.*)"$/.exec(first);
  if (undone) return { ...historyCategory(undone[1], jobType), undo: true };
  const job = JOB_ID_RE.exec(first)?.[1] || null;
  const out = (category) => ({ category, undo: false, job });
  if (!first.startsWith('studio:')) return out('system'); // changes to the site and tools themselves
  const m = first.slice('studio:'.length).trim();
  if (/^(approve|reject|clear decision|retract all|send verse|edit verse|move verse)\b/.test(m)
    || /^(add|rename|remove) (section|subsection|chapter|sarga|heading)\b/.test(m) || /^rename sarga\b/.test(m)) return out('kavya');
  let r = /^request (\w+)/.exec(m) || /^(compose|revise|ingest|study|instruct) \d{8}-/.exec(m);
  if (r && JOB_WORD[r[1]]) return out(jobCategory(r[1]));
  if (/^(update|restore) .*instructions\.md\b/.test(m)) return out('instructions');
  if (/^restore kavis\//.test(m) || /studies a day$/.test(m) || /^(automatic study|add poet|add study for)\b/.test(m)) return out('studies');
  if (/^add source\b/.test(m)) return out('transcription');
  if (/^watchdog\b/.test(m)) return out('system');
  if (job) {
    const type = jobType(job);
    if (type !== null && type !== undefined) return out(jobCategory(type));
  }
  return out('system');
}

export function reviewCounts(candidates, review) {
  const counts = { total: 0, approved: 0, rejected: 0, pending: 0 };
  for (const c of candidates?.candidates || []) {
    counts.total++;
    const st = review?.[c.id]?.state;
    if (st === 'approved') counts.approved++;
    else if (st === 'rejected') counts.rejected++;
    else counts.pending++;
  }
  return counts;
}

/** Parse YAML-ish frontmatter (name/description only) from a SKILL.md. */
export function parseSkill(text, fallbackName) {
  const m = /^---\s*\n([\s\S]*?)\n---/.exec(text || '');
  const meta = {};
  if (m) {
    for (const line of m[1].split('\n')) {
      const kv = /^(\w[\w-]*):\s*(.*)$/.exec(line);
      if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
    }
  }
  return { name: meta.name || fallbackName, description: meta.description || '' };
}

export function issueTitle(type, pid, iid) {
  return `[studio] ${type} · ${pid}/${iid}`;
}

export function safeFileName(name) {
  return name.normalize('NFC').replace(/[\\/:*?"<>|#%]+/g, '_').replace(/\s+/g, '_').replace(/^\.+/, '');
}

/**
 * Line diff of two texts: a list of {op: ' ' | '-' | '+', text}. Common lines at both ends are
 * matched directly; the changed middle uses a longest-common-subsequence table (bounded in size).
 */
export function lineDiff(before, after) {
  const a = (before || '').replace(/\r\n/g, '\n').split('\n');
  const b = (after || '').replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const head = a.slice(0, start).map((text) => ({ op: ' ', text }));
  const tail = a.slice(endA).map((text) => ({ op: ' ', text }));
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  let middle;
  if (x.length * y.length > 4_000_000) {
    middle = [...x.map((text) => ({ op: '-', text })), ...y.map((text) => ({ op: '+', text }))];
  } else {
    const n = x.length;
    const m = y.length;
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
    middle = [];
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && x[i] === y[j]) { middle.push({ op: ' ', text: x[i] }); i++; j++; }
      else if (i < n && (j === m || lcs[i + 1][j] >= lcs[i][j + 1])) { middle.push({ op: '-', text: x[i] }); i++; }
      else { middle.push({ op: '+', text: y[j] }); j++; }
    }
  }
  return [...head, ...middle, ...tail];
}

/** Keep `context` unchanged lines around each change; longer unchanged runs become {op: '…', count}. */
export function collapseDiff(diff, context = 3) {
  const changed = diff.map((d) => d.op !== ' ');
  const near = (i) => changed.slice(Math.max(0, i - context), i + context + 1).some(Boolean);
  const out = [];
  let skipped = 0;
  diff.forEach((d, i) => {
    if (d.op !== ' ' || near(i)) {
      if (skipped) { out.push({ op: '…', count: skipped }); skipped = 0; }
      out.push(d);
    } else skipped++;
  });
  if (skipped) out.push({ op: '…', count: skipped });
  return out;
}

// ---------------------------------------------------------------- transcripts of source books
// A source `<path>` is transcribed page by page into the folder `<path>.transcript/`: one file per
// page of the PDF (`p0001.md`, `p0002.md`, … numbered by PDF page, from 1), plus `info.json` with
// `total_pages`. Counting pages needs only the file list, and parallel jobs never edit the same file.
export const transcriptDir = (path) => `${path}.transcript`;
export const transcriptInfo = (path) => `${transcriptDir(path)}/info.json`;
export const isTranscriptFile = (path) => /\.transcript(\/|\.md$)/.test(path);

/** Page numbers already transcribed for a source, ascending, from the repository's file list. */
export function transcribedPages(files, source) {
  const prefix = `${transcriptDir(source)}/`;
  const out = [];
  for (const f of files) {
    if (!f.startsWith(prefix)) continue;
    const m = /^p0*(\d+)\.md$/.exec(f.slice(prefix.length));
    if (m && Number(m[1]) > 0) out.push(Number(m[1]));
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/** "1-20, 25, 30-32" → [1..20, 25, 30, 31, 32]. Returns null if the text is not a page list. */
export function parsePages(spec, max = 100000) {
  const text = String(spec || '').trim();
  if (!text) return [];
  const out = new Set();
  for (const part of text.split(/\s*,\s*/)) {
    const m = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(part);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (a < 1 || b < a || b > max) return null;
    for (let p = a; p <= b; p++) out.add(p);
  }
  return [...out].sort((x, y) => x - y);
}

/** [1, 2, 3, 5, 7, 8] → "1-3, 5, 7-8". */
export function formatPages(pages) {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const runs = [];
  for (const p of sorted) {
    const last = runs[runs.length - 1];
    if (last && p === last[1] + 1) last[1] = p; else runs.push([p, p]);
  }
  return runs.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ');
}

/**
 * The next `count` pages to transcribe: the lowest pages neither done nor already asked for by a
 * job still in progress (`claimed`), up to `total` when the page count is known.
 * `count` of Infinity means every remaining page (needs `total`).
 */
export function nextPages({ done = [], claimed = [], count, total = null }) {
  const skip = new Set([...done, ...claimed]);
  const out = [];
  const limit = total || (Number.isFinite(count) ? Number.MAX_SAFE_INTEGER : 0);
  for (let p = 1; p <= limit && out.length < count; p++) if (!skip.has(p)) out.push(p);
  return out;
}

// ---------------------------------------------------------------- kavi studies (style of the great poets)
// kavis/<id>/kavi.json (who), studies.json (the study list; website and owner only), and the files
// the worker writes in study jobs: profile.md (the style guide), examples.md, sources.md, log.md.
export const kaviPaths = {
  dir: (id) => `kavis/${id}`,
  meta: (id) => `kavis/${id}/kavi.json`,
  studies: (id) => `kavis/${id}/studies.json`,
  profile: (id) => `kavis/${id}/profile.md`,
  examples: (id) => `kavis/${id}/examples.md`,
  sources: (id) => `kavis/${id}/sources.md`,
  log: (id) => `kavis/${id}/log.md`,
};

/** The eight aspects of style every profile covers (headings of profile.md, Gujarati with English). */
export const STYLE_ASPECTS = [
  '૧. શબ્દો (Words: register, compounds, favourite words and epithets)',
  '૨. રીતિ અને ગુણ (Overall manner: rīti, prasāda / mādhurya / ojas)',
  '૩. દૃશ્યની રચના (Building a scene)',
  '૪. વિશિષ્ટ અલંકાર-યુક્તિઓ (Signature moves: alaṅkāras, arthāntaranyāsa, dhvani, śleṣa)',
  '૫. શ્લોકનો ઉઠાવ (How a verse lands)',
  '૬. ધ્વનિ-સૌંદર્ય (Sound: anuprāsa, yamaka)',
  '૭. રસ અને પાત્રો (Emotion and characters, above all the sage)',
  '૮. છંદ પ્રમાણે ફેરફાર (Adapting to the metre: short and long chhandas)',
];

/** Starter files for a new poet: [{path, json|text}]. */
export function newKaviFiles({ id, name, name_en = '', tradition = '', order = 999, works = [], note = '', studies = [] }) {
  const p = kaviPaths;
  const notYet = '_હજી અભ્યાસ થયો નથી. (Not studied yet.)_';
  return [
    { path: p.meta(id), json: { id, name, name_en, tradition, order, works, note } },
    { path: p.studies(id), json: studies },
    { path: p.profile(id), text: `# ${name}${name_en ? ` (${name_en})` : ''}: શૈલી-અભ્યાસ\n\n`
      + '> આ વર્ણન છે, નિયમ નથી. કવિ સામાન્ય રીતે શું કરે છે તે ઉદાહરણો સાથે બતાવે છે; રચના કરતી વખતે Claude શું લેવું, શું ભેળવવું કે કંઈ નવું કરવું તે મુક્તપણે નક્કી કરે.\n'
      + '> (A description, not rules: what this poet tends to do, with examples. Claude stays free to borrow, blend or do something new.)\n\n'
      + STYLE_ASPECTS.map((a) => `## ${a}\n\n${notYet}\n`).join('\n') },
    { path: p.examples(id), text: `# ${name}: ઉદાહરણ શ્લોકો (Example verses)\n\n`
      + 'Each example: the verse exactly as in the source, its reference (work, sarga.verse), metre, kind of scene, a short meaning, and what to learn from it.\n\n'
      + `${notYet}\n` },
    { path: p.sources(id), text: `# ${name}: સ્રોત (Sources of the texts studied)\n\n${notYet}\n` },
    { path: p.log(id), text: `# ${name}: અભ્યાસ-નોંધ (Study log)\n\n${notYet}\n` },
  ];
}

/**
 * Where each study of a poet stands, from the study jobs (instances, any project):
 * Map studyId → {state: 'todo' | 'active' | 'done', iid, pid, at}. A failed or stuck job leaves it todo.
 */
export function studyStatus(kaviId, studies, instances) {
  const out = new Map(studies.map((s) => [s.id, { state: 'todo' }]));
  const mine = instances.filter((i) => i.request?.type === 'study' && i.request.kavi === kaviId && out.has(i.request.study))
    .sort((a, b) => String(a.iid).localeCompare(String(b.iid)));
  for (const i of mine) {
    const cur = out.get(i.request.study);
    if (i.state === 'done') out.set(i.request.study, { state: 'done', iid: i.iid, pid: i.pid, at: i.status?.updated_at || i.request.created_at });
    else if ((i.state === 'queued' || i.state === 'running') && cur.state !== 'done') out.set(i.request.study, { state: 'active', iid: i.iid, pid: i.pid });
  }
  return out;
}

/** The first study not yet done nor in progress, or null. */
export function nextStudy(studies, status) {
  return studies.find((s) => status.get(s.id)?.state === 'todo') || null;
}

// ---------------------------------------------------------------- automatic studies
// Mirrors tools/auto_study.py (which actually starts them): kavis/auto.json says at least how many
// studies a day each poet gets, and how many where Claude chooses the poet ("any"). Days run in IST
// from start_hour; every study of a target that day counts (Learn now too); one runs at a time.
export const AUTO_PER_DAY = [0, 1, 2, 3, 4];
export const REQUEST_SCHEMA = 2;
const IST_OFFSET_MS = 5.5 * 3600e3;
const perDay = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(0, Math.min(4, n)) : 0; };

/** auto.json in today's form, also from the first form ({enabled, every_hours}). */
export function normalizeAuto(settings) {
  const s = settings || {};
  let any;
  if ('any' in s || 'poets' in s) any = perDay(s.any);
  else if (s.enabled) any = Number(s.every_hours || 24) <= 12 ? 2 : 1;
  else any = 0;
  const poets = Object.fromEntries(Object.entries(s.poets || {}).map(([k, v]) => [k, perDay(v)]));
  const start = Number.isInteger(s.start_hour) && s.start_hour >= 0 && s.start_hour <= 20 ? s.start_hour : 6;
  return { project: s.project || '', any, poets, start_hour: start };
}

/** IST midnight of the day `now` falls in, as a UTC time in ms. */
function istMidnight(now) {
  const local = now.getTime() + IST_OFFSET_MS;
  return local - (local % 86400e3) - IST_OFFSET_MS;
}

/**
 * When the next study of a target ('' = Claude chooses, else a poet id) is due, as a Date, or null
 * when it is off or has had its number today. `jobs`: [{kavi, created_at, state}] of study jobs.
 * The study itself starts at the first hourly check after that time, once no other study runs.
 */
export function nextStudyAt(settings, target, jobs, now = new Date()) {
  const s = normalizeAuto(settings);
  const n = target ? s.poets[target] || 0 : s.any;
  if (!n) return null;
  const midnight = istMidnight(now);
  const today = jobs.filter((j) => (j.kavi || '') === target && j.state !== 'failed' && Date.parse(j.created_at) >= midnight).length;
  if (today >= n) {
    const tomorrow = midnight + 86400e3 + s.start_hour * 3600e3;
    return new Date(tomorrow);
  }
  const start = midnight + s.start_hour * 3600e3;
  const slot = start + (today * (24 - s.start_hour) * 3600e3) / n;
  return new Date(Math.max(slot, now.getTime()));
}
