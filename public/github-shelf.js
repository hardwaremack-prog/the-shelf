// The Shelf - GitHub Shelf: every repo on your GitHub account(s), mirrored onto this Shelf so it's
// all here even with no internet. Cards show what each repo is, whether the local copy is up to
// date, and let you open web apps, read the README, or download the .zip -- all from the mirror.
// The server side is github-shelf.js.
(function () {
  let timer = null, data = null, wasRunning = false;
  const ui = { q: '', show: 'all', sort: 'pushed', account: '' };

  const viewing = () => typeof state !== 'undefined' && state.view === 'github';
  const esc = s => escapeHtml(String(s == null ? '' : s));
  const ago = t => {
    if (!t) return 'never';
    const s = Math.max(0, (Date.now() - new Date(t).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    if (s < 86400 * 30) return Math.floor(s / 86400) + ' days ago';
    return new Date(t).toLocaleDateString();
  };
  const LANG_COLORS = {
    JavaScript: '#F2B441', HTML: '#E2725B', Python: '#7AA8F2', 'C++': '#E091B3', C: '#B98FE8',
    Shell: '#6FCF97', PowerShell: '#3FB8A0', CSS: '#8E7CF0', TypeScript: '#7AA8F2', Rust: '#E2725B'
  };
  const langColor = l => LANG_COLORS[l] || '#9C8FB0';
  const prettyName = n => n.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  const initials = n => prettyName(n).split(' ').filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?';

  window.loadGithubView = async function () {
    setToolHeader('GitHub Shelf', 'Your GitHub repos, mirrored here', 'Mirror now', startSync);
    el('#content').innerHTML = '<div class="empty-state">Loading your repos&hellip;</div>';
    await refresh(true);
    clearInterval(timer);
    timer = setInterval(() => refresh(false), 2000);
  };

  async function startSync() {
    try {
      const r = await fetch('/api/github/sync', { method: 'POST' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { alert(j.error || 'Couldn\'t start mirroring.'); return; }
    } catch { alert('The Shelf didn\'t answer.'); return; }
    refresh(true);
  }

  async function refresh(force) {
    if (!viewing()) { clearInterval(timer); timer = null; return; }
    let d;
    try { d = await fetch('/api/github').then(r => r.json()); } catch { if (force) el('#content').innerHTML = '<div class="empty-state">Couldn\'t reach the server.</div>'; return; }
    if (!viewing()) return;
    const running = d.job && d.job.running;
    // While idle, only redraw when asked (typing in the search box would otherwise lose focus).
    if (!force && !running && !wasRunning) { data = d; return; }
    wasRunning = running;
    data = d;
    render();
  }

  function updateHeader() {
    const d = data; if (!d) return;
    const n = d.repos.length, m = d.repos.filter(r => r.mirrored).length;
    const parts = [`${n} repo${n === 1 ? '' : 's'}`, `${m} mirrored`];
    if (d.totalBytes) parts.push(d.totalLabel);
    parts.push(d.lastSync ? `last mirrored ${ago(d.lastSync)}` : 'not mirrored yet');
    el('#categorySub').textContent = parts.join(' · ');
    const btn = el('#toolActionBtn');
    btn.disabled = !!d.job.running;
    btn.textContent = d.job.running ? 'Mirroring…' : 'Mirror now';
  }

  function renderProgress() {
    const box = el('#ghProgress'); if (!box) return;
    const j = data.job;
    if (!j.running) { box.hidden = true; return; }
    box.hidden = false;
    const pct = j.total ? Math.round(j.done / j.total * 100) : 0;
    box.innerHTML = `
      <div class="gh-progress-text">${j.total ? `${esc(j.phase)} ${j.done} of ${j.total}${j.current ? ` — <strong>${esc(j.current)}</strong>` : ''}` : esc(j.phase)}</div>
      <div class="gh-progress-track"><div class="gh-progress-fill" style="width:${pct}%"></div></div>`;
  }

  function filtered() {
    const q = ui.q.trim().toLowerCase();
    let list = data.repos.filter(r => {
      if (ui.account && r.owner.toLowerCase() !== ui.account) return false;
      if (ui.show === 'apps' && !r.openUrl) return false;
      if (ui.show === 'stale' && r.upToDate) return false;
      if (ui.show === 'problems' && !r.error && !r.skipped && !r.gone) return false;
      if (!q) return true;
      return [r.name, prettyName(r.name), r.description, r.language, (r.topics || []).join(' ')].join(' ').toLowerCase().includes(q);
    });
    const by = {
      pushed: (a, b) => new Date(b.pushedAt) - new Date(a.pushedAt),
      name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
      size: (a, b) => (b.bytes || b.sizeKB * 1024) - (a.bytes || a.sizeKB * 1024)
    }[ui.sort];
    return list.sort(by);
  }

  function statusChip(r) {
    if (r.gone) return '<span class="gh-chip gh-chip-gone" title="This repo is no longer on GitHub; the mirrored copy is kept">Kept (gone from GitHub)</span>';
    if (r.error) return `<span class="gh-chip gh-chip-bad" title="${esc(r.error)}">Couldn’t mirror</span>`;
    if (r.skipped) return `<span class="gh-chip gh-chip-bad" title="Skipped: ${esc(r.skipped)}. Raise the size limit in the settings to include it.">Too big, skipped</span>`;
    if (!r.mirrored) return '<span class="gh-chip">Not mirrored yet</span>';
    if (!r.upToDate) return `<span class="gh-chip gh-chip-stale" title="GitHub has a newer version; the next mirror picks it up">Older copy</span>`;
    return `<span class="gh-chip gh-chip-ok" title="Mirrored ${esc(new Date(r.mirroredAt).toLocaleString())}">✓ Mirrored</span>`;
  }

  function cardHtml(r, i) {
    const owners = new Set(data.repos.map(x => x.owner.toLowerCase()));
    return `
      <div class="file-card gh-card" data-i="${i}">
        <div class="file-icon gh-icon${r.thumbUrl ? ' gh-has-thumb' : ''}" style="--cat-color:${langColor(r.language)}">
          ${r.thumbUrl ? `<img src="${esc(r.thumbUrl)}" alt="" loading="lazy">` : `<span>${esc(initials(r.name))}</span>`}
          ${r.language ? `<span class="gh-lang">${esc(r.language)}</span>` : ''}
          ${data.canEdit !== false ? `<button class="thumb-set-btn gh-thumb-btn" data-i="${i}" title="${r.thumbSource === 'custom' ? 'Change or reset this picture' : 'Choose a picture for this repo (or drop one on the card)'}">&#128444;</button>` : ''}
          <div class="thumb-drop-hint">Drop to use this picture</div>
        </div>
        <div class="file-name">${esc(r.name)}${r.private ? ' <span class="gh-tag">private</span>' : ''}${r.archived ? ' <span class="gh-tag">archived</span>' : ''}</div>
        ${r.description ? `<div class="gh-desc">${esc(r.description)}</div>` : ''}
        <div class="file-meta">${owners.size > 1 ? esc(r.owner) + ' · ' : ''}updated ${esc(ago(r.pushedAt))}${r.sizeLabel ? ' · ' + esc(r.sizeLabel) : ''}</div>
        <div>${statusChip(r)}</div>
        <div class="card-actions">
          ${r.openUrl ? `<a class="download-btn" href="${esc(r.openUrl)}" target="_blank" rel="noopener">Open</a>` : ''}
          ${r.hasReadme ? `<button class="delete-btn gh-readme" data-i="${i}">README</button>` : ''}
          ${r.zipUrl ? `<a class="delete-btn gh-link" href="${esc(r.zipUrl)}" download>.zip</a>` : ''}
          ${r.htmlUrl ? `<a class="delete-btn gh-link" href="${esc(r.htmlUrl)}" target="_blank" rel="noopener" title="Needs internet">GitHub ↗</a>` : ''}
          ${r.homepage && /^https?:\/\//i.test(r.homepage) ? `<a class="delete-btn gh-link" href="${esc(r.homepage)}" target="_blank" rel="noopener" title="The live site (needs internet)">Live ↗</a>` : ''}
        </div>
      </div>`;
  }

  function render() {
    if (!viewing() || !data) return;
    updateHeader();
    const d = data;
    const content = el('#content');
    const accounts = [...new Set(d.repos.map(r => r.owner))];
    const list = filtered();
    const focused = document.activeElement && document.activeElement.id === 'ghSearch';
    const caret = focused ? document.activeElement.selectionStart : null;

    let body;
    if (!d.repos.length) {
      body = `<div class="empty-state">${d.job.running ? 'Asking GitHub for your repos…'
        : d.lastError ? `Couldn’t reach GitHub: ${esc(d.lastError)}`
        : `Nothing mirrored yet. Click <strong>Mirror now</strong> to copy every repo from ${esc(d.settings.accounts.join(' and ') || 'your GitHub account')} onto this Shelf.`}</div>`;
    } else if (!list.length) {
      body = '<div class="empty-state">No repos match.</div>';
    } else {
      body = `<div class="file-cards gh-cards" id="ghCards">${list.map(r => cardHtml(r, d.repos.indexOf(r))).join('')}</div>`;
    }

    const problems = d.repos.filter(r => r.error || r.skipped).length;
    content.innerHTML = `
      <div class="gh-bar">
        <div class="search-box-wrap gh-search-wrap"><input type="search" id="ghSearch" placeholder="Find a repo&hellip;" value="${esc(ui.q)}"></div>
        <select id="ghShow">
          <option value="all">All repos</option>
          <option value="apps">Opens in the browser</option>
          <option value="stale">Not up to date</option>
          <option value="problems">Problems${problems ? ` (${problems})` : ''}</option>
        </select>
        <select id="ghSort">
          <option value="pushed">Recently updated</option>
          <option value="name">Name (A–Z)</option>
          <option value="size">Biggest first</option>
        </select>
        ${accounts.length > 1 ? `<select id="ghAccount"><option value="">All accounts</option>${accounts.map(a => `<option value="${esc(a.toLowerCase())}">${esc(a)}</option>`).join('')}</select>` : ''}
        <button class="tool-action-btn tool-action-btn-secondary" id="ghSettingsBtn" title="Which GitHub accounts to mirror, and how">&#9881; Settings</button>
      </div>
      <div class="gh-progress" id="ghProgress" hidden></div>
      ${d.lastError && d.repos.length ? `<div class="gh-note">Last mirror didn’t finish: ${esc(d.lastError)} The copies already here still work.</div>` : ''}
      ${body}`;
    renderProgress();

    el('#ghShow').value = ui.show;
    el('#ghSort').value = ui.sort;
    if (el('#ghAccount')) { el('#ghAccount').value = ui.account; el('#ghAccount').onchange = e => { ui.account = e.target.value; render(); }; }
    const search = el('#ghSearch');
    search.oninput = e => { ui.q = e.target.value; render(); };
    if (focused) { search.focus(); try { search.setSelectionRange(caret, caret); } catch {} }
    el('#ghShow').onchange = e => { ui.show = e.target.value; render(); };
    el('#ghSort').onchange = e => { ui.sort = e.target.value; render(); };
    el('#ghSettingsBtn').onclick = openSettings;
    content.querySelectorAll('.gh-readme').forEach(b => b.onclick = () => openReadme(data.repos[+b.dataset.i]));
    content.querySelectorAll('.gh-thumb-btn').forEach(b => b.onclick = e => { e.stopPropagation(); thumbMenu(data.repos[+b.dataset.i]); });
    content.querySelectorAll('.gh-card').forEach(card => {
      const repo = data.repos[+card.dataset.i];
      card.addEventListener('dragover', e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); card.classList.add('thumb-drop-over'); } });
      card.addEventListener('dragleave', e => { if (!card.contains(e.relatedTarget)) card.classList.remove('thumb-drop-over'); });
      card.addEventListener('drop', e => {
        card.classList.remove('thumb-drop-over');
        const f = [...e.dataTransfer.files].find(x => /^image\//.test(x.type));
        if (!f) return;
        e.preventDefault();
        setThumb(repo, f);
      });
    });
  }

  // ---- pictures ----
  async function setThumb(repo, file) {
    if (!/^image\/(png|jpeg|gif|webp|avif)$/.test(file.type)) { alert('Use a PNG, JPG, GIF, WebP or AVIF picture.'); return; }
    const res = await fetch(`/api/github/thumb/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`, { method: 'PUT', headers: { 'Content-Type': file.type }, body: file });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { alert(j.error || 'Couldn\u2019t save the picture.'); return; }
    refresh(true);
  }
  function pickThumb(repo) {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/png,image/jpeg,image/gif,image/webp,image/avif';
    input.onchange = () => { if (input.files[0]) setThumb(repo, input.files[0]); };
    input.click();
  }
  function thumbMenu(repo) {
    if (repo.thumbSource !== 'custom') { pickThumb(repo); return; }
    const back = modal(`
      <div class="modal-head"><h3>${esc(repo.name)} picture</h3><button class="icon-btn" data-close>&times;</button></div>
      <div class="export-choices">
        <button class="export-choice" data-act="pick"><span class="export-choice-title">Choose a different picture</span><span class="export-choice-sub">Or drop one straight onto the card</span></button>
        <button class="export-choice" data-act="reset"><span class="export-choice-title">Go back to the automatic one</span><span class="export-choice-sub">A screenshot from the repo, or GitHub\u2019s preview card</span></button>
      </div>`);
    back.querySelector('[data-act=pick]').onclick = () => { back.remove(); pickThumb(repo); };
    back.querySelector('[data-act=reset]').onclick = async () => {
      back.remove();
      const res = await fetch(`/api/github/thumb/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`, { method: 'DELETE' });
      if (!res.ok) { const j = await res.json().catch(() => ({})); alert(j.error || 'Couldn\u2019t reset it.'); }
      refresh(true);
    };
  }

  // ---- README viewer (a small, safe Markdown reader: text is escaped first) ----
  function mdToHtml(md) {
    const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
    let out = '', inCode = false, list = null, li = null, para = [], table = null;
    const inline = s => esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '<span class="gh-img-alt">[picture: $1]</span>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    const flushPara = () => { if (para.length) { out += `<p>${inline(para.join(' '))}</p>`; para = []; } };
    const flushLi = () => { if (li !== null) { out += `<li>${inline(li)}</li>`; li = null; } };
    const flushList = () => { flushLi(); if (list) { out += `</${list}>`; list = null; } };
    const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
    const flushTable = () => {
      if (!table) return;
      const rows = table.filter(r => !r.every(c => /^:?-{2,}:?$/.test(c) || c === ''));
      out += '<table>' + rows.map((r, i) => '<tr>' + r.map(c => i === 0 ? `<th>${inline(c)}</th>` : `<td>${inline(c)}</td>`).join('') + '</tr>').join('') + '</table>';
      table = null;
    };
    const flushAll = () => { flushPara(); flushList(); flushTable(); };
    for (const line of lines) {
      if (/^\s*```/.test(line)) { flushAll(); out += inCode ? '</code></pre>' : '<pre><code>'; inCode = !inCode; continue; }
      if (inCode) { out += esc(line) + '\n'; continue; }
      if (/^\s*\|.*\|\s*$/.test(line)) { flushPara(); flushList(); (table = table || []).push(cells(line)); continue; }
      flushTable();
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      const item = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/.exec(line);
      if (h) { flushAll(); const n = Math.min(6, h[1].length + 1); out += `<h${n}>${inline(h[2])}</h${n}>`; }
      else if (item) {
        flushPara(); flushLi();
        const kind = item[1] ? 'ol' : 'ul';
        if (list !== kind) { flushList(); out += `<${kind}>`; list = kind; }
        li = item[2];
      }
      else if (/^\s*$/.test(line)) flushAll();
      else if (/^\s*(---|\*\*\*)\s*$/.test(line)) { flushAll(); out += '<hr>'; }
      else if (/^\s*</.test(line)) { /* raw HTML in a README: skipped */ }
      else if (li !== null) li += ' ' + line.trim();          // a list item wrapped onto the next line
      else para.push(line.replace(/^>\s?/, ''));
    }
    if (inCode) out += '</code></pre>';
    flushAll();
    return out;
  }

  function modal(html, cls) {
    const back = document.createElement('div');
    back.className = 'modal-backdrop';
    back.innerHTML = `<div class="modal ${cls || ''}">${html}</div>`;
    back.addEventListener('click', e => { if (e.target === back) back.remove(); });
    document.body.appendChild(back);
    back.querySelector('[data-close]').onclick = () => back.remove();
    const onKey = e => { if (e.key === 'Escape') { back.remove(); document.removeEventListener('keydown', onKey); } };
    document.addEventListener('keydown', onKey);
    return back;
  }

  async function openReadme(r) {
    const back = modal(`<div class="modal-head"><h3>${esc(r.name)}</h3><button class="icon-btn" data-close>&times;</button></div><div class="gh-readme-body">Loading&hellip;</div>`, 'gh-readme-modal');
    try {
      const res = await fetch(`/api/github/readme/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}`);
      const j = await res.json();
      back.querySelector('.gh-readme-body').innerHTML = res.ok ? mdToHtml(j.text) : esc(j.error || 'No README.');
    } catch { back.querySelector('.gh-readme-body').textContent = 'Couldn’t load it.'; }
  }

  function openSettings() {
    const s = data.settings, can = data.canChangeSettings;
    const back = modal(`
      <div class="modal-head"><h3>GitHub Shelf settings</h3><button class="icon-btn" data-close>&times;</button></div>
      ${can ? '' : '<p class="gh-note">These can only be changed on the computer The Shelf runs on.</p>'}
      <label class="field-label" for="ghAccounts">GitHub accounts to mirror (one per line)</label>
      <textarea id="ghAccounts" class="gh-input" rows="3" ${can ? '' : 'disabled'}>${esc(s.accounts.join('\n'))}</textarea>
      <label class="field-label" for="ghToken" style="margin-top:14px">GitHub token (optional)</label>
      <input id="ghToken" class="gh-input" type="password" autocomplete="off" placeholder="${s.hasToken ? 'A token is saved — type a new one to replace it' : 'Only needed for private repos, or if GitHub says to slow down'}" ${can ? '' : 'disabled'}>
      ${s.hasToken && can ? '<label class="gh-check"><input type="checkbox" id="ghClearToken"> Forget the saved token</label>' : ''}
      <label class="field-label" for="ghMax" style="margin-top:14px">Skip repos bigger than (MB, 0 = no limit)</label>
      <input id="ghMax" class="gh-input" type="number" min="0" step="50" value="${esc(s.maxRepoMB)}" ${can ? '' : 'disabled'}>
      <label class="gh-check"><input type="checkbox" id="ghAuto" ${s.autoSync ? 'checked' : ''} ${can ? '' : 'disabled'}> Keep the mirror fresh on its own (checks every 6 hours)</label>
      <label class="gh-check"><input type="checkbox" id="ghForks" ${s.includeForks ? 'checked' : ''} ${can ? '' : 'disabled'}> Include forks of other people’s repos</label>
      <p class="gh-small">The token stays on this computer and is never shown to anyone browsing The Shelf. A read-only token is enough.</p>
      ${can ? '<div class="gh-modal-actions"><button class="tool-action-btn" id="ghSave">Save and mirror now</button></div>' : ''}`, 'gh-settings-modal');
    if (!can) return;
    back.querySelector('#ghSave').onclick = async () => {
      const body = {
        accounts: back.querySelector('#ghAccounts').value.split(/[\s,]+/).filter(Boolean),
        autoSync: back.querySelector('#ghAuto').checked,
        includeForks: back.querySelector('#ghForks').checked,
        maxRepoMB: Number(back.querySelector('#ghMax').value) || 0
      };
      const tok = back.querySelector('#ghToken').value.trim();
      if (tok) body.token = tok;
      const clr = back.querySelector('#ghClearToken');
      if (clr && clr.checked && !tok) body.clearToken = true;
      const res = await fetch('/api/github/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { alert(j.error || 'Couldn’t save.'); return; }
      back.remove();
      startSync();
    };
  }
})();
