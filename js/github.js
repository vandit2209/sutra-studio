// Minimal GitHub REST client for Sutra Studio.
// Reads go through one recursive tree per commit plus content-addressed blobs (cached forever).
// Writes are atomic multi-file commits with optimistic concurrency: if main moved, rebuild and retry.

const DEFAULT_API = 'https://api.github.com';

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class ConflictError extends Error {
  constructor(paths) {
    super(`Changed again since then: ${paths.join(', ')}`);
    this.paths = paths;
  }
}

function base64ToBytes(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function toJsonText(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

export class Snapshot {
  constructor(repo, sha, treeSha, files) {
    this.repo = repo;
    this.sha = sha;
    this.treeSha = treeSha;
    this.files = files; // Map path -> blob sha
  }
  has(path) { return this.files.has(path); }
  blobSha(path) { return this.files.get(path) ?? null; }
  /** Paths under a directory prefix (recursive). */
  list(prefix) {
    const p = prefix.endsWith('/') ? prefix : prefix + '/';
    return [...this.files.keys()].filter((k) => k.startsWith(p));
  }
  /** Names of immediate subdirectories of a directory. */
  dirs(prefix) {
    const p = prefix.endsWith('/') ? prefix : prefix + '/';
    const out = new Set();
    for (const k of this.files.keys()) {
      if (k.startsWith(p)) {
        const rest = k.slice(p.length);
        const slash = rest.indexOf('/');
        if (slash > 0) out.add(rest.slice(0, slash));
      }
    }
    return [...out].sort();
  }
  async text(path) {
    const sha = this.files.get(path);
    if (!sha) return null;
    return new TextDecoder('utf-8').decode(await this.repo.blobBytes(sha));
  }
  async json(path, fallback = null) {
    const t = await this.text(path);
    if (t == null) return fallback;
    try { return JSON.parse(t); } catch { return fallback; }
  }
}

export class Repo {
  constructor({ owner, repo, token, branch = 'main', fetchImpl, apiBase = DEFAULT_API }) {
    this.api = apiBase;
    this.owner = owner;
    this.name = repo;
    this.token = token;
    this.branch = branch;
    this.fetch = fetchImpl || globalThis.fetch.bind(globalThis);
    this.blobs = new Map(); // sha -> Promise<Uint8Array>
    this.trees = new Map(); // commit sha -> Promise<Snapshot>
  }

  get fullName() { return `${this.owner}/${this.name}`; }

  async request(method, path, body) {
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.fetch(`${this.api}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new GitHubError(res.status, data?.message || `HTTP ${res.status}`);
    return data;
  }

  r(path) { return `/repos/${this.owner}/${this.name}${path}`; }

  async headSha() {
    const ref = await this.request('GET', this.r(`/git/ref/heads/${this.branch}`));
    return ref.object.sha;
  }

  snapshot(commitSha) {
    if (!this.trees.has(commitSha)) {
      const p = (async () => {
        const commit = await this.request('GET', this.r(`/git/commits/${commitSha}`));
        const tree = await this.request('GET', this.r(`/git/trees/${commit.tree.sha}?recursive=1`));
        // GitHub lists at most 100,000 files at once; a cut list would make jobs and files look lost.
        if (tree.truncated) throw new Error('The repository has grown too large for GitHub to list in one go; the site needs updating before it can show it all.');
        const files = new Map(tree.tree.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha]));
        return new Snapshot(this, commitSha, commit.tree.sha, files);
      })();
      p.catch(() => this.trees.delete(commitSha));
      this.trees.set(commitSha, p);
    }
    return this.trees.get(commitSha);
  }

  async latest() { return this.snapshot(await this.headSha()); }

  blobBytes(sha) {
    if (!this.blobs.has(sha)) {
      const p = this.request('GET', this.r(`/git/blobs/${sha}`)).then((b) => base64ToBytes(b.content));
      p.catch(() => this.blobs.delete(sha));
      this.blobs.set(sha, p);
    }
    return this.blobs.get(sha);
  }

  /**
   * Make one commit on the branch. `build(snapshot)` returns the changes, computed from the
   * latest state: [{path, text} | {path, json} | {path, base64} | {path, sha} | {path, delete: true}].
   * If the branch moved meanwhile, build runs again on the new state (so edits merge, not clobber).
   */
  async commit(message, build, { attempts = 5 } = {}) {
    for (let attempt = 1; ; attempt++) {
      const snap = await this.latest();
      const changes = await build(snap);
      if (!changes || changes.length === 0) return null;
      const tree = [];
      for (const c of changes) {
        const entry = { path: c.path, mode: '100644', type: 'blob' };
        if (c.delete) {
          if (snap.has(c.path)) tree.push({ ...entry, sha: null });
        } else if (c.sha !== undefined) {
          if (snap.blobSha(c.path) !== c.sha) tree.push({ ...entry, sha: c.sha });
        } else if (c.base64 !== undefined) {
          const blob = await this.request('POST', this.r('/git/blobs'), { content: c.base64, encoding: 'base64' });
          tree.push({ ...entry, sha: blob.sha });
        } else {
          tree.push({ ...entry, content: c.json !== undefined ? toJsonText(c.json) : c.text });
        }
      }
      if (tree.length === 0) return null;
      const newTree = await this.request('POST', this.r('/git/trees'), { base_tree: snap.treeSha, tree });
      const commit = await this.request('POST', this.r('/git/commits'), {
        message, tree: newTree.sha, parents: [snap.sha],
      });
      try {
        await this.request('PATCH', this.r(`/git/refs/heads/${this.branch}`), { sha: commit.sha, force: false });
        return commit.sha;
      } catch (e) {
        if (e instanceof GitHubError && (e.status === 422 || e.status === 409) && attempt < attempts) {
          await new Promise((r) => setTimeout(r, 300 * attempt));
          continue;
        }
        throw e;
      }
    }
  }

  /** Commits on the branch that changed one file, newest first: the file's saved versions. */
  async fileCommits(path, count = 50) {
    return this.request('GET', this.r(`/commits?sha=${this.branch}&path=${encodeURIComponent(path)}&per_page=${count}`));
  }

  /** The latest `count` commits on the branch, newest first (GitHub gives at most 100 per page). */
  async recentCommits(count = 30) {
    const per = Math.min(100, count);
    const out = [];
    for (let page = 1; out.length < count; page++) {
      const batch = await this.request('GET', this.r(`/commits?sha=${this.branch}&per_page=${per}${page > 1 ? `&page=${page}` : ''}`));
      out.push(...batch);
      if (batch.length < per) break;
    }
    return out.slice(0, count);
  }

  /**
   * Undo one commit by restoring every file it touched to its state before the commit.
   * Throws ConflictError if any of those files changed again later, unless force is set.
   */
  async revert(sha, { force = false } = {}) {
    const info = await this.request('GET', this.r(`/commits/${sha}`));
    if (info.parents.length !== 1) throw new Error('Merge commits cannot be undone here.');
    const [before, after] = await Promise.all([this.snapshot(info.parents[0].sha), this.snapshot(sha)]);
    const first = info.commit.message.split('\n')[0];
    return this.commit(`studio: undo "${first}" (${sha.slice(0, 7)})`, (current) => {
      const { changes, conflicts } = planRevert(info.files || [], before.files, after.files, current.files);
      if (conflicts.length && !force) throw new ConflictError(conflicts);
      return changes;
    });
  }

  async ensureLabel(name, color = '8a5a00') {
    if (this.labelReady === name) return;
    const labels = await this.request('GET', this.r('/labels?per_page=100'));
    if (!labels.some((l) => l.name === name)) {
      // 422 means someone created it meanwhile.
      await this.request('POST', this.r('/labels'), { name, color, description: 'Sutra Studio job (opened by the website)' })
        .catch((err) => { if (!(err instanceof GitHubError) || err.status !== 422) throw err; });
    }
    this.labelReady = name;
  }

  async createIssue(title, body, labels) {
    return this.request('POST', this.r('/issues'), { title, body, labels });
  }

  async studioIssues(label) {
    return this.request('GET', this.r(`/issues?labels=${encodeURIComponent(label)}&state=all&per_page=100`));
  }
}

/** Pure: which tree entries restore the files a commit touched, and which were changed since. */
export function planRevert(commitFiles, beforeFiles, afterFiles, currentFiles) {
  const paths = new Set();
  for (const f of commitFiles) {
    paths.add(f.filename);
    if (f.previous_filename) paths.add(f.previous_filename);
  }
  const changes = [];
  const conflicts = [];
  for (const path of paths) {
    if ((currentFiles.get(path) ?? null) !== (afterFiles.get(path) ?? null)) conflicts.push(path);
    const old = beforeFiles.get(path);
    changes.push(old ? { path, sha: old } : { path, delete: true });
  }
  return { changes, conflicts };
}
