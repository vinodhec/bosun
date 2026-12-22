/**
 * The internal upload screen (GET /publish-admin). One static page, no build step: the operator
 * pastes the admin key (kept in sessionStorage only), connects the three accounts, and publishes
 * one item through the SAME public API the CMS uses. Google's YouTube API audit asks for a
 * screencast of exactly this flow: connect → upload → see the result.
 */

export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderResultPage({ title, message, ok }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{font:16px system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 16px;color:#1b1f24}
.card{border:1px solid #d8dde3;border-radius:10px;padding:24px}.ok{color:#137333}.bad{color:#b3261e}a{color:#0b57d0}</style></head>
<body><div class="card"><h1 class="${ok ? 'ok' : 'bad'}">${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
<p><a href="/publish-admin">Back to the upload screen</a></p></div></body></html>`;
}

export function renderAdminPage() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Bosun Publisher</title>
<style>
body{font:15px system-ui,sans-serif;max-width:860px;margin:24px auto;padding:0 16px;color:#1b1f24;background:#f7f8fb}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:0 0 12px}
section{background:#fff;border:1px solid #d8dde3;border-radius:10px;padding:18px;margin:14px 0}
label{display:block;font-weight:600;margin:12px 0 4px}
input[type=text],input[type=password],input[type=url],input[type=datetime-local],textarea,select{width:100%;box-sizing:border-box;padding:8px;border:1px solid #bfc6cf;border-radius:6px;font:inherit}
textarea{min-height:70px}.row{display:flex;gap:12px}.row>*{flex:1}
.muted{color:#5f6b7a;font-size:13px}.count{float:right;font-weight:400;color:#5f6b7a}.over{color:#b3261e}
button{background:#0b57d0;color:#fff;border:0;border-radius:6px;padding:9px 16px;font:inherit;cursor:pointer}
button.secondary{background:#e8eef9;color:#0b57d0}button:disabled{opacity:.5}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px;border-bottom:1px solid #eef0f3;vertical-align:top}
.pill{display:inline-block;padding:1px 8px;border-radius:10px;background:#eef0f3;font-size:13px}
.published,.scheduled,.succeeded{background:#e6f4ea;color:#137333}.failed,.partially_failed{background:#fce8e6;color:#b3261e}
.skipped{background:#f1f3f4;color:#5f6b7a}.retrying,.processing,.in_progress,.waiting,.queued{background:#fef7e0;color:#8a5a00}
pre{white-space:pre-wrap;background:#f1f3f4;padding:10px;border-radius:6px;font-size:13px}
</style></head>
<body>
<h1>Bosun Publisher</h1>
<p class="muted">Publish one news item to an organisation's own X, Instagram and YouTube accounts. Internal tool.</p>

<section>
  <h2>1. Admin key</h2>
  <div class="row"><input type="password" id="adminKey" autocomplete="off" placeholder="Admin key">
  <button class="secondary" id="saveKey" type="button" style="flex:0 0 auto">Use key</button></div>
  <p class="muted">Kept in this browser tab only (sessionStorage).</p>
</section>

<section>
  <h2>2. Organisation</h2>
  <select id="org"></select>
  <p class="muted" id="orgState"></p>
</section>

<section>
  <h2>3. Connected accounts</h2>
  <table><thead><tr><th>Platform</th><th>Status</th><th></th></tr></thead><tbody id="accounts"></tbody></table>
</section>

<section>
  <h2>4. Publish</h2>
  <form id="form">
    <div class="row">
      <div><label for="mediaUrl">Media file URL (https)</label><input type="url" id="mediaUrl" placeholder="https://…/clip.mp4"></div>
      <div style="flex:0 0 140px"><label for="mediaType">Type</label><select id="mediaType"><option value="video">Video</option><option value="image">Image</option></select></div>
    </div>
    <label for="moreImages">More image URLs <span class="muted">(images only, one per line — X takes 4, Instagram 10)</span></label>
    <textarea id="moreImages"></textarea>
    <label for="thumb">YouTube thumbnail URL <span class="muted">(optional, video only)</span></label>
    <input type="url" id="thumb">
    <label for="text">X post text <span class="count" id="c-text"></span></label>
    <textarea id="text"></textarea>
    <label for="caption">Instagram caption <span class="count" id="c-caption"></span></label>
    <textarea id="caption"></textarea>
    <label for="title">YouTube title <span class="count" id="c-title"></span></label>
    <input type="text" id="title">
    <label for="description">YouTube description <span class="count" id="c-description"></span></label>
    <textarea id="description"></textarea>
    <label for="tags">YouTube tags <span class="muted">(comma separated)</span></label>
    <input type="text" id="tags">
    <label>Publish to</label>
    <label style="display:inline;font-weight:400"><input type="checkbox" name="t" value="x" checked> X</label>&nbsp;&nbsp;
    <label style="display:inline;font-weight:400"><input type="checkbox" name="t" value="instagram" checked> Instagram</label>&nbsp;&nbsp;
    <label style="display:inline;font-weight:400"><input type="checkbox" name="t" value="youtube" checked> YouTube</label>
    <label for="when">Schedule <span class="muted">(optional, your local time; empty = publish now)</span></label>
    <input type="datetime-local" id="when">
    <p><button type="submit" id="go">Publish</button></p>
  </form>
  <div id="result"></div>
</section>

<section>
  <h2>Recent posts</h2>
  <button class="secondary" id="refresh" type="button">Refresh</button>
  <table><thead><tr><th>When</th><th>Status</th><th>Platforms</th></tr></thead><tbody id="recent"></tbody></table>
</section>

<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const KEY = 'bosunPublishAdminKey';
  const ORG = 'bosunPublishOrg';
  const org = () => sessionStorage.getItem(ORG) || '';
  const withOrg = (path) => path + (path.includes('?') ? '&' : '?') + 'org_id=' + encodeURIComponent(org());
  const key = () => sessionStorage.getItem(KEY) || '';
  $('adminKey').value = key();
  $('saveKey').onclick = () => { sessionStorage.setItem(KEY, $('adminKey').value.trim()); loadOrgs(); };
  $('org').onchange = () => { sessionStorage.setItem(ORG, $('org').value); loadAccounts(); loadRecent(); };

  async function api(method, path, body) {
    const res = await fetch(path, { method, headers: { 'X-Admin-Key': key(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error((data.error && data.error.message) || ('HTTP ' + res.status)), { data });
    return data;
  }
  const el = (tag, text, cls) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; };
  const pill = (s) => el('span', s, 'pill ' + s);
  const NAMES = { x: 'X', instagram: 'Instagram', youtube: 'YouTube', facebook: 'Facebook Page' };

  async function loadOrgs() {
    const sel = $('org'); sel.textContent = '';
    if (!key()) return;
    try {
      const { orgs } = await api('GET', '/api/publish/v1/admin/orgs');
      for (const o of orgs) { const op = el('option', o.name + (o.publish_enabled ? '' : ' (publishing off)')); op.value = o.org_id; sel.appendChild(op); }
      if (!orgs.some((o) => o.org_id === org()) && orgs.length) sessionStorage.setItem(ORG, orgs[0].org_id);
      sel.value = org();
    } catch (e) { $('orgState').textContent = e.message; }
    loadAccounts(); loadRecent();
  }

  async function loadAccounts() {
    const tb = $('accounts'); tb.textContent = '';
    if (!key() || !org()) { const tr = el('tr'); tr.appendChild(el('td', 'Enter the admin key and pick an organisation first.')); tb.appendChild(tr); return; }
    try {
      const o = await api('GET', '/api/publish/v1/admin/orgs/' + encodeURIComponent(org()));
      $('orgState').textContent = 'Publishing is ' + (o.publish_enabled ? 'ON' : 'OFF') + ' for ' + o.name + '.';
      const accounts = o.accounts;
      for (const p of ['x', 'instagram', 'youtube', 'facebook']) {
        const a = accounts[p] || {};
        const tr = el('tr'); tr.appendChild(el('td', NAMES[p]));
        const st = el('td');
        if (!o.apps[p].configured) st.appendChild(pill('app not set'));
        else if (!a.connected) st.appendChild(pill('not connected'));
        else if (a.needs_reconnect) { st.appendChild(pill('failed')); st.appendChild(el('div', 'Reconnect needed. ' + (a.last_error || ''), 'muted')); }
        else { st.appendChild(pill('published')).textContent = 'connected'; st.appendChild(el('div', (a.username ? '@' + a.username + ' · ' : '') + 'token valid until ' + new Date(a.access_expires_at).toLocaleString(), 'muted')); }
        tr.appendChild(st);
        const td = el('td'); const b = el('button', a.connected ? 'Reconnect' : 'Connect', 'secondary'); b.type = 'button';
        b.onclick = async () => { try { const r = await api('POST', withOrg('/oauth/' + p + '/start')); location.href = r.authorize_url; } catch (e) { alert(e.message); } };
        td.appendChild(b); tr.appendChild(td); tb.appendChild(tr);
      }
    } catch (e) { const tr = el('tr'); tr.appendChild(el('td', e.message)); tb.appendChild(tr); }
  }

  // Counters (approximate; the server validates exactly).
  const limits = { text: [280, 'chars'], caption: [2200, 'chars'], title: [100, 'chars'], description: [5000, 'bytes'] };
  for (const [id, [max, unit]] of Object.entries(limits)) {
    const upd = () => { const v = $(id).value; const n = unit === 'bytes' ? new TextEncoder().encode(v).length : [...v].length; const c = $('c-' + id); c.textContent = n + ' / ' + max + ' ' + unit; c.className = 'count' + (n > max ? ' over' : ''); };
    $(id).addEventListener('input', upd); upd();
  }

  $('form').onsubmit = async (ev) => {
    ev.preventDefault();
    const out = $('result'); out.textContent = '';
    const type = $('mediaType').value;
    const media = [];
    if ($('mediaUrl').value.trim()) media.push({ url: $('mediaUrl').value.trim(), type });
    if (type === 'image') for (const u of $('moreImages').value.split(/\\s+/).map((s) => s.trim()).filter(Boolean)) media.push({ url: u, type: 'image' });
    const body = {
      idempotency_key: 'admin-' + Date.now(),
      text: $('text').value, caption: $('caption').value, title: $('title').value, description: $('description').value,
      tags: $('tags').value.split(',').map((s) => s.trim()).filter(Boolean),
      media, targets: [...document.querySelectorAll('input[name=t]:checked')].map((c) => c.value),
    };
    if ($('thumb').value.trim()) body.thumbnail_url = $('thumb').value.trim();
    if ($('when').value) body.publish_at = new Date($('when').value).toISOString();
    $('go').disabled = true;
    try {
      const r = await api('POST', withOrg('/api/publish/v1/posts'), body);
      out.appendChild(el('p', 'Accepted: ' + r.id));
      poll(r.id, 0);
    } catch (e) {
      out.appendChild(el('p', e.message, 'over'));
      if (e.data && e.data.error && e.data.error.details) out.appendChild(el('pre', e.data.error.details.map((d) => d.field + ': ' + d.message).join('\\n')));
    } finally { $('go').disabled = false; }
  };

  function renderPost(p) {
    const box = el('div');
    box.appendChild(el('p')).appendChild(pill(p.status));
    for (const [name, s] of Object.entries(p.platforms)) {
      const line = el('div'); line.appendChild(el('strong', NAMES[name] + ': ')); line.appendChild(pill(s.status));
      if (s.url) { const a = el('a', ' ' + s.url); a.href = s.url; a.target = '_blank'; a.rel = 'noopener'; line.appendChild(a); }
      if (s.reason) line.appendChild(el('span', ' ' + s.reason, 'muted'));
      if (s.error) line.appendChild(el('div', s.error, 'over'));
      if (s.warning) line.appendChild(el('div', s.warning, 'muted'));
      box.appendChild(line);
    }
    return box;
  }

  async function poll(id, n) {
    try {
      const p = await api('GET', withOrg('/api/publish/v1/posts/' + encodeURIComponent(id)));
      const out = $('result'); out.textContent = ''; out.appendChild(el('p', 'Post ' + id)); out.appendChild(renderPost(p));
      if (p.status === 'in_progress' && n < 120) setTimeout(() => poll(id, n + 1), 5000); else loadRecent();
    } catch (e) { $('result').appendChild(el('p', e.message, 'over')); }
  }

  async function loadRecent() {
    const tb = $('recent'); tb.textContent = '';
    if (!key() || !org()) return;
    try {
      const { posts } = await api('GET', withOrg('/api/publish/v1/posts?limit=10'));
      for (const p of posts) {
        const tr = el('tr'); tr.appendChild(el('td', new Date(p.created_at).toLocaleString()));
        const s = el('td'); s.appendChild(pill(p.status)); tr.appendChild(s);
        const td = el('td'); td.appendChild(renderPost(p)); tr.appendChild(td); tb.appendChild(tr);
      }
    } catch (e) { const tr = el('tr'); tr.appendChild(el('td', e.message)); tb.appendChild(tr); }
  }
  $('refresh').onclick = loadRecent;
  loadOrgs();
})();
</script>
</body></html>`;
}
