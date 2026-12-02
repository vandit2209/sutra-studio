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

/** Verse number label like "2.14" (sarga.verse, both 1-based). */
export function verseNumber(kavya, verseId) {
  const f = findVerse(kavya, verseId);
  return f ? `${f.sargaIndex + 1}.${f.verseIndex + 1}` : '';
}

export function addSarga(kavya, title) {
  const k = clone(kavya);
  k.sargas.push({ id: `s-${randomTag(4)}`, title, verses: [] });
  return k;
}

export function renameSarga(kavya, sargaId, title) {
  const k = clone(kavya);
  const s = k.sargas.find((x) => x.id === sargaId);
  if (!s) throw new Error('Sarga not found');
  s.title = title;
  return k;
}

/**
 * Approve candidates into a sarga (appended, or inserted after `afterVerseId`).
 * Returns new {kavya, review}. Already-approved candidates are skipped.
 */
export function approve(kavya, review, { instance, candidates, sargaId, afterVerseId = null, by, at, makeId = newVerseId }) {
  const k = clone(kavya);
  const r = clone(review || {});
  const sarga = k.sargas.find((s) => s.id === sargaId);
  if (!sarga) throw new Error('Choose a sarga to add the verses to.');
  let insertAt = afterVerseId ? sarga.verses.findIndex((v) => v.id === afterVerseId) + 1 : sarga.verses.length;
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

/** Remove a verse from the kavya; returns {kavya, verse} so the caller can reset its review entry. */
export function removeVerse(kavya, verseId) {
  const k = clone(kavya);
  const f = findVerse(k, verseId);
  if (!f) throw new Error('Verse not found (it may have been changed by someone else).');
  f.sarga.verses.splice(f.verseIndex, 1);
  return { kavya: k, verse: f.verse };
}

/** Move a verse up (-1) or down (+1); crosses into the neighbouring sarga at the edges. */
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

export function moveVerseToSarga(kavya, verseId, sargaId) {
  const k = clone(kavya);
  const f = findVerse(k, verseId);
  const target = k.sargas.find((s) => s.id === sargaId);
  if (!f || !target) throw new Error('Verse or sarga not found.');
  f.sarga.verses.splice(f.verseIndex, 1);
  target.verses.push(f.verse);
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
