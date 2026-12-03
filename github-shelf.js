// ---- GitHub Shelf: a local mirror of every repo on your GitHub account(s) ----
//
// The Shelf asks GitHub which repos each account has, downloads each one as
// a .zip into github-mirror/<owner>/<repo>.zip, and keeps a small catalog
// (name, description, language, last change, size) next to them. A repo is
// only downloaded again when GitHub says it has changed since the last copy,
// so a re-sync after the first one is quick.
//
// Everything works offline once mirrored: the list, the README, the .zip
// download, and "Open" for repos that are web apps (an index.html), which
// are unzipped on first open and served from /github-mirror/<owner>/<repo>/.
//
// The mirror lives outside shared/ and data/ so a backup export doesn't
// swallow it and an update never touches it.

const path = require('path');
const fs = require('fs');
const AdmZip = require('adm-zip');

const NAME_OK = /^[A-Za-z0-9_.-]{1,100}$/;
const safeName = s => typeof s === 'string' && NAME_OK.test(s) && s !== '.' && s !== '..';
const SYNC_EVERY_MS = 6 * 60 * 60 * 1000;   // auto-sync every 6 hours
const PARALLEL = 3;

module.exports = function mountGithubShelf(app, deps) {
  const { appRoot, dataRoot, isLocalRequest, humanSize, describeFetchError } = deps;
  const GITHUB_API = deps.githubApi;
  const GITHUB_CODELOAD = deps.githubCodeload;

  const MIRROR_ROOT = path.join(appRoot, 'github-mirror');
  fs.mkdirSync(MIRROR_ROOT, { recursive: true });
  const SETTINGS_FILE = path.join(dataRoot, 'github-shelf.json');
  const CATALOG_FILE = path.join(dataRoot, 'github-shelf-catalog.json');

  // ---- settings & catalog ----
  function loadSettings() {
    const d = { accounts: ['hardwaremack-prog', 'CharlesPhillips3'], token: '', autoSync: true, maxRepoMB: 1024, includeForks: false };
    try { Object.assign(d, JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))); } catch { /* first run */ }
    d.accounts = (Array.isArray(d.accounts) ? d.accounts : []).filter(safeName);
    return d;
  }
  let settings = loadSettings();
  const saveSettings = () => fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));

  function loadCatalog() {
    try { const c = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8')); if (c && Array.isArray(c.repos)) return c; } catch { /* none yet */ }
    return { repos: [], lastSync: null, lastError: null };
  }
  let catalog = loadCatalog();
  const saveCatalog = () => fs.writeFileSync(CATALOG_FILE, JSON.stringify(catalog));

  const keyOf = (owner, name) => `${owner}/${name}`.toLowerCase();
  const zipPath = (owner, name) => path.join(MIRROR_ROOT, owner, `${name}.zip`);
  const siteDir = (owner, name) => path.join(MIRROR_ROOT, owner, '.sites', name);
  const thumbDir = owner => path.join(MIRROR_ROOT, owner, '.thumbs');
  const IMG_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif' };
  // A repo's picture lives at .thumbs/<repo>.<ext>; at most one at a time.
  function thumbFile(owner, name) {
    let names = [];
    try { names = fs.readdirSync(thumbDir(owner)); } catch { return null; }
    const f = names.find(n => path.basename(n, path.extname(n)) === name && IMG_TYPES[path.extname(n).toLowerCase()]);
    return f ? path.join(thumbDir(owner), f) : null;
  }
  function writeThumb(owner, name, ext, buf) {
    fs.mkdirSync(thumbDir(owner), { recursive: true });
    const old = thumbFile(owner, name);
    if (old) fs.rmSync(old, { force: true });
    fs.writeFileSync(path.join(thumbDir(owner), name + ext), buf);
  }

  let job = { running: false, phase: '', done: 0, total: 0, current: '', errors: [], startedAt: null };

  function ghHeaders(extra) {
    const h = { 'User-Agent': 'TheShelf', Accept: 'application/vnd.github+json', ...(extra || {}) };
    if (settings.token) h.Authorization = `Bearer ${settings.token}`;
    return h;
  }

  async function ghJson(url) {
    const r = await fetch(url, { headers: ghHeaders(), signal: AbortSignal.timeout(20000) });
    if (r.status === 403 || r.status === 429) {
      const reset = Number(r.headers.get('x-ratelimit-reset'));
      const when = reset ? ` Try again after ${new Date(reset * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.` : ' Try again in a little while.';
      throw new Error(`GitHub is limiting how often this network may ask.${when} Adding a GitHub token in the settings raises the limit.`);
    }
    if (r.status === 404) throw new Error('not found on GitHub');
    if (r.status === 401) throw new Error('GitHub turned down the token: check it in the settings');
    if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
    return r.json();
  }

  // Every repo of one account (100 per page).
  async function listAccount(account) {
    const out = [];
    for (let page = 1; page <= 20; page++) {
      const batch = await ghJson(`${GITHUB_API}/users/${encodeURIComponent(account)}/repos?per_page=100&page=${page}&sort=pushed&type=owner`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  // With a token, private repos of the token's own account come along too.
  async function listPrivate() {
    if (!settings.token) return [];
    const out = [];
    for (let page = 1; page <= 20; page++) {
      const batch = await ghJson(`${GITHUB_API}/user/repos?per_page=100&page=${page}&affiliation=owner&visibility=all`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  // Looks inside a zip for what the card needs: a README, and a page to open.
  function inspectZip(file) {
    const zip = new AdmZip(file);
    const names = zip.getEntries().filter(e => !e.isDirectory).map(e => e.entryName.split('/').slice(1).join('/')).filter(Boolean);
    const lower = new Map(names.map(n => [n.toLowerCase(), n]));
    const readme = names.find(n => /^readme(\.md|\.markdown|\.txt)?$/i.test(n)) || null;
    let entry = lower.get('index.html') || lower.get('docs/index.html') || lower.get('public/index.html') || null;
    if (!entry) {
      const rootHtml = names.filter(n => !n.includes('/') && /\.html?$/i.test(n));
      if (rootHtml.length === 1) entry = rootHtml[0];
      else if (rootHtml.length > 1) entry = rootHtml.find(n => !/^(test|demo)/i.test(n)) || rootHtml[0];
    }
    return { readme, entry, fileCount: names.length };
  }

  // Picks the picture that best shows what a repo is: a screenshot if it has one, then a
  // preview/banner/cover, then a logo or icon. SVGs are left out (they can carry script).
  function bestImage(zip) {
    let best = null;
    const entries = zip.getEntries();
    // The first picture the README shows is the one the repo itself leads with.
    const readmeE = entries.find(e => /^[^/]+\/readme(\.md|\.markdown)?$/i.test(e.entryName));
    if (readmeE) {
      const text = readmeE.getData().toString('utf8');
      const re = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?[^)]*\)|<img[^>]+src=["']([^"']+)["']/gi;
      let m;
      while ((m = re.exec(text))) {
        let ref = (m[1] || m[2] || '').split(/[?#]/)[0];
        if (!ref || /^(https?:|data:|\/\/)/i.test(ref)) continue;
        try { ref = decodeURIComponent(ref); } catch { /* as is */ }
        ref = path.posix.normalize(ref.replace(/^\.?\//, ''));
        const e = entries.find(x => !x.isDirectory && x.entryName.split('/').slice(1).join('/') === ref);
        const ext = path.extname(ref).toLowerCase();
        if (e && IMG_TYPES[ext] && e.header.size >= 3000 && e.header.size <= 8 * 1024 * 1024) return { e, ext, score: 1000 };
      }
    }
    for (const e of entries) {
      if (e.isDirectory) continue;
      const rel = e.entryName.split('/').slice(1).join('/');
      const ext = path.extname(rel).toLowerCase();
      if (!IMG_TYPES[ext]) continue;
      const size = e.header.size;
      if (size < 3000 || size > 8 * 1024 * 1024) continue;
      const low = rel.toLowerCase();
      if (/(^|\/)(node_modules|vendor|third_party|\.github|test|tests)\//.test(low)) continue;
      const base = path.basename(low);
      let score = 0;
      if (/screen ?shot|screenshot|screen[-_ ]?cap|capture/.test(base)) score += 60;
      else if (/preview|demo|hero|banner|cover|social|og[-_]?image|title|splash|showcase|promo/.test(base)) score += 45;
      else if (/^(logo|icon|app[-_]?icon)|[-_ ]logo|[-_ ]icon/.test(base)) score += 20;
      if (/favicon|sprite|texture|tile|button|arrow|cursor/.test(base)) score -= 40;
      if (/(^|\/)(screenshots?|docs|images?|img|assets|media|art)\//.test(low)) score += 10;
      score -= low.split('/').length * 3;                     // nearer the top is likelier to be the repo's own picture
      score += Math.min(10, size / 50000);                    // bigger pictures make better cards
      if (!best || score > best.score) best = { e, ext, score };
    }
    return best && best.score > -15 ? best : null;
  }

  // Gives a repo a picture, unless it already has one (or one you chose yourself).
  // From inside the repo when it has a good one; otherwise GitHub's own preview card for it.
  async function makeThumb(repo, fresh) {
    const has = thumbFile(repo.owner, repo.name);
    const src = repo.mirror && repo.mirror.thumb;
    if (has && (src === 'custom' || !fresh)) return;
    if (!has && src === 'none' && !fresh) return;
    try {
      const pick = bestImage(new AdmZip(zipPath(repo.owner, repo.name)));
      if (pick) { writeThumb(repo.owner, repo.name, pick.ext, pick.e.getData()); repo.mirror.thumb = 'repo'; return; }
    } catch { /* fall through to GitHub's card */ }
    if (has && src === 'github') return;
    try {
      const r = await fetch(`https://opengraph.githubassets.com/1/${repo.owner}/${repo.name}`, { headers: { 'User-Agent': 'TheShelf' }, signal: AbortSignal.timeout(20000) });
      const type = (r.headers.get('content-type') || '').toLowerCase();
      const ext = Object.keys(IMG_TYPES).find(k => IMG_TYPES[k] === type.split(';')[0]);
      if (r.ok && ext) { writeThumb(repo.owner, repo.name, ext, Buffer.from(await r.arrayBuffer())); repo.mirror.thumb = 'github'; return; }
    } catch { /* offline: try again next mirror */ return; }
    repo.mirror.thumb = 'none';
  }

  async function mirrorOne(repo) {
    const file = zipPath(repo.owner, repo.name);
    const fresh = repo.mirror && repo.mirror.pushedAt === repo.pushedAt && fs.existsSync(file);
    if (fresh) { await makeThumb(repo, false); return 'same'; }
    if (settings.maxRepoMB && repo.sizeKB > settings.maxRepoMB * 1024) {
      repo.mirror = { ...(repo.mirror || {}), skipped: `bigger than ${settings.maxRepoMB} MB` };
      return 'skipped';
    }
    const ref = encodeURIComponent(repo.branch || 'main');
    const url = repo.private
      ? `${GITHUB_API}/repos/${repo.owner}/${repo.name}/zipball/${ref}`
      : `${GITHUB_CODELOAD}/${repo.owner}/${repo.name}/zip/refs/heads/${ref}`;
    let r;
    try {
      r = await fetch(url, { headers: repo.private ? ghHeaders() : { 'User-Agent': 'TheShelf' }, signal: AbortSignal.timeout(15 * 60 * 1000) });
    } catch (err) { throw new Error(describeFetchError(err)); }
    if (r.status === 404) throw new Error('GitHub has no files for it yet (an empty repo?)');
    if (!r.ok) throw new Error(`download failed (GitHub answered ${r.status})`);
    const buf = Buffer.from(await r.arrayBuffer());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.part';
    fs.writeFileSync(tmp, buf);
    let info;
    try { info = inspectZip(tmp); } catch { fs.rmSync(tmp, { force: true }); throw new Error("the download wasn't a proper zip"); }
    fs.renameSync(tmp, file);
    fs.rmSync(siteDir(repo.owner, repo.name), { recursive: true, force: true }); // re-unzipped on next Open
    const thumb = repo.mirror && repo.mirror.thumb;
    repo.mirror = { pushedAt: repo.pushedAt, mirroredAt: Date.now(), bytes: buf.length, readme: info.readme, entry: info.entry, files: info.fileCount, thumb };
    await makeThumb(repo, true);
    return 'mirrored';
  }

  async function runSync() {
    if (job.running) return;
    job = { running: true, phase: 'Asking GitHub for your repos…', done: 0, total: 0, current: '', errors: [], startedAt: Date.now(), mirrored: 0 };
    try {
      const seen = new Map();
      const wanted = new Set(settings.accounts.map(a => a.toLowerCase()));
      const lists = [];
      for (const acct of settings.accounts) {
        try { lists.push(...await listAccount(acct)); }
        catch (err) { job.errors.push({ repo: acct, error: `couldn't list ${acct}: ${err.message}` }); }
      }
      try { lists.push(...(await listPrivate()).filter(r => r.owner && wanted.has(String(r.owner.login).toLowerCase()))); }
      catch (err) { job.errors.push({ repo: 'private repos', error: err.message }); }
      if (!lists.length && job.errors.length) throw new Error(job.errors[0].error);

      const old = new Map(catalog.repos.map(r => [keyOf(r.owner, r.name), r]));
      for (const g of lists) {
        if (!g || !g.owner || !safeName(g.owner.login) || !safeName(g.name)) continue;
        if (g.fork && !settings.includeForks) continue;
        const k = keyOf(g.owner.login, g.name);
        if (seen.has(k)) continue;
        const prev = old.get(k);
        seen.set(k, {
          owner: g.owner.login, name: g.name, description: g.description || '', language: g.language || '',
          private: !!g.private, fork: !!g.fork, archived: !!g.archived, branch: g.default_branch || 'main',
          pushedAt: g.pushed_at, createdAt: g.created_at, sizeKB: g.size || 0, stars: g.stargazers_count || 0,
          htmlUrl: g.html_url, homepage: g.homepage || (g.has_pages ? `https://${g.owner.login.toLowerCase()}.github.io/${g.name}/` : ''),
          topics: Array.isArray(g.topics) ? g.topics : [],
          mirror: prev ? prev.mirror : null
        });
      }
      // Repos that vanished from GitHub (deleted or renamed) stay on the shelf, marked, since the
      // whole point of a mirror is to keep a copy -- unless they were never mirrored.
      for (const [k, prev] of old) {
        if (seen.has(k) || !prev.mirror || !prev.mirror.mirroredAt) continue;
        if (!wanted.has(prev.owner.toLowerCase())) continue;
        seen.set(k, { ...prev, gone: true });
      }
      catalog.repos = [...seen.values()];
      saveCatalog();

      const todo = catalog.repos.filter(r => !r.gone);
      job.total = todo.length;
      job.phase = 'Mirroring';
      let i = 0;
      const worker = async () => {
        while (i < todo.length) {
          const repo = todo[i++];
          job.current = repo.name;
          try {
            const result = await mirrorOne(repo);
            if (result === 'mirrored') job.mirrored++;
            if (repo.mirror) delete repo.mirror.error;
          } catch (err) {
            repo.mirror = { ...(repo.mirror || {}), error: err.message };
            job.errors.push({ repo: `${repo.owner}/${repo.name}`, error: err.message });
          }
          job.done++;
          if (job.done % 5 === 0) saveCatalog();
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, worker));
      catalog.lastSync = Date.now();
      catalog.lastError = null;
    } catch (err) {
      catalog.lastError = err.message;
    } finally {
      saveCatalog();
      job.running = false;
      job.phase = '';
      job.current = '';
      job.finishedAt = Date.now();
    }
  }

  function mirrorBytes() {
    let total = 0;
    for (const r of catalog.repos) if (r.mirror && r.mirror.bytes && fs.existsSync(zipPath(r.owner, r.name))) total += r.mirror.bytes;
    return total;
  }

  function thumbUrlFor(r) {
    const f = thumbFile(r.owner, r.name);
    if (!f) return null;
    let v = 0; try { v = Math.round(fs.statSync(f).mtimeMs); } catch { /* gone */ }
    return `/api/github/thumb/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}?v=${v}`;
  }

  // ---- API ----
  app.get('/api/github', (req, res) => {
    const repos = catalog.repos.map(r => {
      const has = !!(r.mirror && r.mirror.mirroredAt && fs.existsSync(zipPath(r.owner, r.name)));
      return {
        owner: r.owner, name: r.name, description: r.description, language: r.language, private: r.private,
        archived: r.archived, fork: r.fork, gone: !!r.gone, pushedAt: r.pushedAt, sizeKB: r.sizeKB, stars: r.stars,
        htmlUrl: r.htmlUrl, homepage: r.homepage, topics: r.topics,
        mirrored: has,
        upToDate: has && r.mirror.pushedAt === r.pushedAt,
        mirroredAt: has ? r.mirror.mirroredAt : null,
        bytes: has ? r.mirror.bytes : 0, sizeLabel: has ? humanSize(r.mirror.bytes) : '',
        hasReadme: has && !!r.mirror.readme,
        thumbUrl: thumbUrlFor(r),
        thumbSource: r.mirror && r.mirror.thumb || null,
        openUrl: has && r.mirror.entry ? `/github-mirror/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}/${r.mirror.entry.split('/').map(encodeURIComponent).join('/')}` : null,
        zipUrl: has ? `/api/github/zip/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}` : null,
        error: r.mirror && r.mirror.error || null,
        skipped: r.mirror && r.mirror.skipped || null
      };
    });
    const local = isLocalRequest(req);
    const bytes = mirrorBytes();
    res.json({
      repos, lastSync: catalog.lastSync, lastError: catalog.lastError,
      totalBytes: bytes, totalLabel: humanSize(bytes),
      job: { running: job.running, phase: job.phase, done: job.done, total: job.total, current: job.current, mirrored: job.mirrored || 0, errors: job.errors.slice(-20), finishedAt: job.finishedAt || null },
      settings: { accounts: settings.accounts, autoSync: settings.autoSync, maxRepoMB: settings.maxRepoMB, includeForks: settings.includeForks, hasToken: !!settings.token },
      canChangeSettings: local
    });
  });

  // Starting a sync is a change like any other: the write-protection gate already
  // limits it to the host and write-access accounts.
  app.post('/api/github/sync', (req, res) => {
    if (job.running) return res.json({ ok: true, alreadyRunning: true });
    runSync();
    res.json({ ok: true });
  });

  // Which accounts, and the token, are host-only: the token is never sent back out.
  app.put('/api/github/settings', (req, res) => {
    if (!isLocalRequest(req)) return res.status(403).json({ error: 'GitHub Shelf settings can only be changed on the computer The Shelf runs on.' });
    const b = req.body || {};
    if (Array.isArray(b.accounts)) {
      const bad = b.accounts.map(a => String(a).trim()).filter(a => a && !safeName(a));
      if (bad.length) return res.status(400).json({ error: `"${bad[0]}" isn't a GitHub account name.` });
      settings.accounts = [...new Set(b.accounts.map(a => String(a).trim()).filter(Boolean))];
    }
    if (typeof b.token === 'string') settings.token = b.token.trim();
    if (b.clearToken) settings.token = '';
    if (typeof b.autoSync === 'boolean') settings.autoSync = b.autoSync;
    if (typeof b.includeForks === 'boolean') settings.includeForks = b.includeForks;
    if (b.maxRepoMB !== undefined) { const n = Number(b.maxRepoMB); if (Number.isFinite(n) && n >= 0) settings.maxRepoMB = Math.round(n); }
    saveSettings();
    res.json({ ok: true });
  });

  function findRepo(owner, name) {
    if (!safeName(owner) || !safeName(name)) return null;
    return catalog.repos.find(r => keyOf(r.owner, r.name) === keyOf(owner, name)) || null;
  }

  app.get('/api/github/thumb/:owner/:repo', (req, res) => {
    const r = findRepo(req.params.owner, req.params.repo);
    const f = r && thumbFile(r.owner, r.name);
    if (!f) return res.status(404).end();
    res.setHeader('Content-Type', IMG_TYPES[path.extname(f).toLowerCase()]);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');   // the ?v= changes when the picture does
    res.setHeader('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(f).pipe(res);
  });

  // Your own picture for a repo (drop one on its card). Sent as the raw image bytes.
  app.put('/api/github/thumb/:owner/:repo', require('express').raw({ type: 'image/*', limit: '15mb' }), (req, res) => {
    const r = findRepo(req.params.owner, req.params.repo);
    if (!r) return res.status(404).json({ error: 'No such repo on the GitHub Shelf.' });
    const type = String(req.headers['content-type'] || '').split(';')[0].toLowerCase();
    const ext = Object.keys(IMG_TYPES).find(k => IMG_TYPES[k] === type);
    if (!ext || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'That needs to be a PNG, JPG, GIF, WebP or AVIF picture.' });
    writeThumb(r.owner, r.name, ext, req.body);
    r.mirror = { ...(r.mirror || {}), thumb: 'custom' };
    saveCatalog();
    res.json({ ok: true, thumbUrl: thumbUrlFor(r) });
  });

  // Puts back the automatic picture.
  app.delete('/api/github/thumb/:owner/:repo', async (req, res) => {
    const r = findRepo(req.params.owner, req.params.repo);
    if (!r) return res.status(404).json({ error: 'No such repo on the GitHub Shelf.' });
    const f = thumbFile(r.owner, r.name);
    if (f) fs.rmSync(f, { force: true });
    r.mirror = { ...(r.mirror || {}), thumb: null };
    if (r.mirror.mirroredAt && fs.existsSync(zipPath(r.owner, r.name))) await makeThumb(r, true);
    saveCatalog();
    res.json({ ok: true, thumbUrl: thumbUrlFor(r) });
  });

  app.get('/api/github/zip/:owner/:repo', (req, res) => {
    const r = findRepo(req.params.owner, req.params.repo);
    const file = r && zipPath(r.owner, r.name);
    if (!file || !fs.existsSync(file)) return res.status(404).json({ error: 'Not mirrored yet.' });
    res.download(file, `${r.name}.zip`);
  });

  app.get('/api/github/readme/:owner/:repo', (req, res) => {
    const r = findRepo(req.params.owner, req.params.repo);
    const file = r && zipPath(r.owner, r.name);
    if (!file || !fs.existsSync(file) || !r.mirror || !r.mirror.readme) return res.status(404).json({ error: 'No README in this repo.' });
    try {
      const zip = new AdmZip(file);
      const e = zip.getEntries().find(x => x.entryName.split('/').slice(1).join('/') === r.mirror.readme);
      if (!e) return res.status(404).json({ error: 'No README in this repo.' });
      const text = e.getData().toString('utf8');
      res.json({ name: r.mirror.readme, text: text.length > 400000 ? text.slice(0, 400000) + '\n\n…(cut short)' : text });
    } catch { res.status(500).json({ error: "Couldn't read the mirrored copy." }); }
  });

  // Unzips a repo the first time someone opens it, then serves it like a website.
  function ensureSite(r) {
    const dir = siteDir(r.owner, r.name);
    const marker = path.join(dir, '.mirrored-at');
    try { if (fs.readFileSync(marker, 'utf8') === String(r.mirror.mirroredAt)) return dir; } catch { /* not yet */ }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const zip = new AdmZip(zipPath(r.owner, r.name));
    for (const e of zip.getEntries()) {
      const rel = e.entryName.split('/').slice(1).join('/');
      if (!rel || e.isDirectory) continue;
      const dest = path.join(dir, ...rel.split('/'));
      if (!dest.startsWith(dir + path.sep)) continue;   // never write outside the folder
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, e.getData());
    }
    fs.writeFileSync(marker, String(r.mirror.mirroredAt));
    return dir;
  }

  const statics = new Map();
  app.use('/github-mirror/:owner/:repo', (req, res, next) => {
    const r = findRepo(req.params.owner, req.params.repo);
    if (!r || !r.mirror || !r.mirror.mirroredAt || !fs.existsSync(zipPath(r.owner, r.name))) return res.status(404).send('Not mirrored yet.');
    let dir;
    try { dir = ensureSite(r); } catch { return res.status(500).send("Couldn't unzip the mirrored copy."); }
    if (!statics.has(dir)) statics.set(dir, require('express').static(dir, { dotfiles: 'deny' }));
    statics.get(dir)(req, res, () => res.status(404).send('That file isn’t in this repo.'));
  });

  // ---- auto-sync ----
  function maybeAutoSync() {
    if (!settings.autoSync || job.running || !settings.accounts.length) return;
    if (catalog.lastSync && Date.now() - catalog.lastSync < SYNC_EVERY_MS) return;
    runSync();
  }
  setTimeout(maybeAutoSync, 90 * 1000).unref();
  setInterval(maybeAutoSync, 30 * 60 * 1000).unref();

  return { MIRROR_ROOT };
};
