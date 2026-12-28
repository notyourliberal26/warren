'use strict';
const $ = (id) => document.getElementById(id);
// All text goes in as text nodes, so nothing another device sends can become markup.
const h = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && k !== 'list') e[k] = v; else e.setAttribute(k, v);
  }
  e.append(...kids.flat().filter((x) => x != null && x !== false));
  return e;
};
let state = null, ws = null, retry = 1000, view = 'burrows';

// ---- talking to the hub
async function call(path, body) {
  let r;
  try { r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'X-Warren': '1' }, body: JSON.stringify(body) }); }
  catch { throw new Error('The hub is not answering.'); }
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) showJoin();
  if (!r.ok) throw new Error(data.message || 'Something went wrong.');
  return data;
}
let toastTimer;
function toast(text, bad) {
  $('toast').replaceChildren(...(bad ? [h('img', { src: '/img/murmur-tangled.webp', alt: '', width: 58 })] : []), h('span', {}, text)); $('toast').className = 'toast on' + (bad ? ' bad' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').className = 'toast'; }, bad ? 6000 : 3000);
}
const attempt = async (fn) => { try { return await fn(); } catch (e) { toast(e.message, true); } };

function connect() {
  ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
  ws.onopen = () => { retry = 1000; hubState(true); };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'state') { const had = state && new Set(state.drops.map((d) => d.id)); state = m; render(); const fresh = had && m.drops.find((d) => d.to === m.me.id && !had.has(d.id)); if (fresh) toast(`${fresh.fromName} left something in Drops.`); }
    else if (m.type === 'status') { const d = state?.devices.find((x) => x.id === m.id); if (d) { d.status = m.status; showStatus(d); } }
    else if (m.type === 'tracked' && view === 'tracks') loadTracks();
  };
  ws.onclose = (e) => {
    if (e.code === 4001) return showJoin();
    hubState(false);
    setTimeout(() => call('/api/state').then(connect, () => { if (!$('app').hidden) { retry = Math.min(retry * 2, 15000); ws.onclose({}); } }), retry);
  };
}
function hubState(ok) { $('lost').hidden = ok; $('hub-state').className = 'hub-state' + (ok ? '' : ' lost'); $('hub-state').lastElementChild.textContent = ok ? 'Listening' : 'Hub has gone quiet'; }

// ---- small dialogs
const KIND = { pc: 'Desktop PC', server: 'Server or bot PC', laptop: 'Laptop', phone: 'Phone', controller: 'Controller', gadget: 'Gadget' };
const kindOf = (d) => KIND[d.kind] ? d.kind : 'pc';
function ask({ title, text = '', yes, label, value, kind }) {
  $('ask-kind').hidden = !kind;
  if (kind) { $('ask-select').replaceChildren(...Object.entries(KIND).map(([k, v]) => h('option', { value: k }, v))); $('ask-select').value = kind; }
  $('ask-title').textContent = title; $('ask-text').textContent = text; $('ask-yes').textContent = yes;
  $('ask-label').hidden = !label;
  if (label) { $('ask-label').firstElementChild.textContent = label; $('ask-input').value = value || ''; }
  $('ask-input').required = !!label;
  const d = $('ask'); d.returnValue = ''; d.showModal();
  return new Promise((r) => { d.onclose = () => r(d.returnValue === 'yes' ? (label ? $('ask-input').value : true) : null); });
}

// ---- time
const ago = (t) => {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};
const span = (s) => s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
const size = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`;

// ---- burrows
const cards = new Map(); // id -> { el, shape }
function renderBurrows() {
  const list = state.devices.filter((d) => d.role === 'device');
  // A card is only rebuilt when something real changed, so a slider in your hand stays put.
  for (const [id, c] of cards) if (!list.some((d) => d.id === id)) { c.el.remove(); cards.delete(id); }
  $('cards').querySelector('.empty')?.remove();
  if (!list.length) {
    $('cards').append(h('div', { className: 'empty' }, h('img', { src: '/img/murmur-alone.webp', alt: '', width: 150 }),
      h('div', {}, h('b', {}, 'It is just the two of us down here.'), 'Make a code, then type it into the Warren app on a PC.', state.me.role === 'owner' && h('div', {}, h('button', { className: 'btn', onclick: () => go('keys') }, 'Add a device')))));
  }
  for (const d of list) {
    const shape = JSON.stringify([d.name, d.kind, d.online, d.paused, d.actions, d.info, d.online ? 0 : ago(d.lastSeen)]);
    const old = cards.get(d.id);
    if (old?.shape !== shape) {
      const el = card(d);
      if (old) { keepTyped(old.el, el); old.el.replaceWith(el); } else $('cards').append(el);
      cards.set(d.id, { el, shape });
    }
    showStatus(d);
  }
}
// Half-written words and picked choices survive a rebuild.
function keepTyped(from, to) {
  for (const f of from.querySelectorAll('form[data-deed]')) {
    const g = [...to.querySelectorAll('form[data-deed]')].find((x) => x.dataset.deed === f.dataset.deed);
    if (!g) continue;
    for (const i of f.elements) {
      const j = i.name && i.type !== 'range' && g.elements[i.name];
      if (!j || (j.options && ![...j.options].some((o) => o.value === i.value))) continue;
      j.value = i.value;
      if (i === document.activeElement) setTimeout(() => { j.focus(); if (i.type !== 'select-one') try { j.setSelectionRange(i.selectionStart, i.selectionEnd); } catch { /* not for this kind of field */ } });
    }
  }
}
function card(d) {
  const usable = d.online && !d.paused;
  const groups = Map.groupBy ? Map.groupBy(d.actions, (a) => a.group) : d.actions.reduce((m, a) => m.set(a.group, [...(m.get(a.group) || []), a]), new Map());
  return h('article', { className: 'card stitched ' + (d.paused ? 'hiding' : d.online ? 'awake' : '') },
    h('div', { className: 'burrow-head' }, h('div', { className: 'hole', 'aria-hidden': 'true' }, h('img', { src: `/img/burrow-${d.paused ? 'hiding' : d.online ? 'awake' : 'empty'}.webp`, alt: '' }), d.online && !d.paused && h('img', { className: 'blink', src: '/img/burrow-blink.webp', alt: '' })),
      h('div', {}, h('h2', {}, d.name), h('p', { className: 'line' }, !d.online ? `Offline. Last seen ${ago(d.lastSeen)}` : d.paused ? 'Hiding. Remote control is paused there' : ['Online', d.info?.os].filter(Boolean).join(', '))),
      h('img', { className: 'kind', src: `/img/kind-${kindOf(d)}.webp`, alt: KIND[kindOf(d)] })),
    d.online && h('div', { className: 'meters' }),
    [...groups].map(([name, list]) => h('div', { className: 'group', 'data-group': name }, h('h3', {}, name), h('p', { className: 'note', hidden: true }), h('div', { className: 'deeds' }, list.map((a) => deed(d, a, usable))))));
}
function deed(d, a, usable) {
  if (a.owner && state.me.role !== 'owner') return h('p', { className: 'only' }, `${a.label}: only an owner device can do this.`);
  const run = async (btn, args) => {
    if (a.confirm && !(await ask({ title: !a.params.length && d.status?.['@' + a.group] ? `${a.label} ${a.group}?` : `${a.label}: ${d.name}?`, text: 'It will happen straight away.', yes: a.label }))) return;
    btn.classList.add('busy');
    await attempt(async () => { const r = await call('/api/run', { device: d.id, action: a.id, args }); toast(`${d.name}: ${r.message || (r.ok ? 'Done.' : 'That failed.')}`, !r.ok); });
    btn.classList.remove('busy');
  };
  if (!a.params.length) { const b = h('button', { className: 'deed', type: 'button', disabled: !usable, onclick: () => run(b) }, a.label); return b; }
  const only = a.params.length === 1 && a.params[0].type === 'range';
  const inputs = a.params.map((p) => {
    if (p.type === 'choice') return h('select', { name: p.name, 'aria-label': p.label, required: true, disabled: !usable }, p.options.map((o) => h('option', { value: o.value }, o.label)));
    if (p.type === 'long') return h('textarea', { name: p.name, rows: 4, placeholder: p.label, 'aria-label': p.label, required: true, disabled: !usable });
    if (p.type !== 'range') return h('input', { name: p.name, type: p.type === 'url' ? 'url' : 'text', placeholder: p.label, 'aria-label': p.label, required: true, disabled: !usable, autocomplete: 'off' });
    const out = h('output', {}, '');
    const i = h('input', { name: p.name, type: 'range', min: p.min, max: p.max, disabled: !usable, 'aria-label': p.label, 'data-live': a.id, oninput: () => { out.textContent = i.value; }, onchange: () => { if (only) run(f, { [p.name]: i.value }); } });
    return h('label', {}, p.label, i, out);
  });
  const f = h('form', { 'data-deed': a.id, className: 'deed-form' + (a.params.some((p) => p.type === 'long') ? ' tall' : ''), onsubmit: async (e) => { e.preventDefault(); await run(f, Object.fromEntries(new FormData(f))); } }, inputs, !only && h('button', { className: 'deed', disabled: !usable }, a.label));
  return f;
}
function showStatus(d) {
  const el = cards.get(d.id)?.el, box = el?.querySelector('.meters'), s = d.status;
  if (!box || !s) return;
  // A device can describe each of its groups: "@Name" is the words, "!Name" whether it is well.
  for (const g of el.querySelectorAll('[data-group]')) {
    const words = s['@' + g.dataset.group], p = g.querySelector('.note');
    p.hidden = !words;
    if (words) { p.textContent = words; p.className = 'note ' + (s['!' + g.dataset.group] ? 'well' : 'unwell'); }
  }
  const rows = [['cpu', 'CPU'], ['ram', 'Memory'], ['disk', 'Disk'], ['battery', 'Battery']].filter(([k]) => typeof s[k] === 'number');
  const kids = rows.map(([k, label]) => {
    const hot = k === 'battery' ? s[k] < 15 && !s.charging : s[k] >= 90;
    const bar = h('i'); bar.style.width = `${Math.min(100, Math.max(0, s[k]))}%`;
    return h('div', { className: 'meter' + (hot ? ' hot' : '') }, label, h('b', {}, `${s[k]}%`), h('span', {}, bar));
  });
  if (typeof s.uptime === 'number') kids.push(h('div', { className: 'meter' }, 'Awake for', h('b', {}, span(s.uptime))));
  box.replaceChildren(...kids);
  const vol = el.querySelector('[data-live=volume]');
  if (vol && typeof s.volume === 'number' && document.activeElement !== vol) { vol.value = s.volume; vol.nextSibling.textContent = s.muted ? 'mute' : s.volume; }
}

// ---- drops
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
let dropShape = '';
function renderDrops() {
  const sel = $('drop-to'), was = sel.value;
  sel.replaceChildren(h('option', { value: 'all' }, 'Every device'), ...state.devices.filter((d) => d.id !== state.me.id && d.info?.drops !== false).map((d) => h('option', { value: d.id }, d.name + (d.online ? '' : ' (offline, will wait)'))));
  if ([...sel.options].some((o) => o.value === was)) sel.value = was;
  const shape = JSON.stringify(state.drops);
  if (shape === dropShape) return;
  dropShape = shape;
  const devices = new Map(state.devices.map((d) => [d.id, d]));
  $('drop-list').replaceChildren(...(state.drops.length ? state.drops.map((d) => {
    const link = d.text && /^https?:\/\/\S+$/i.test(d.text.trim()) && d.text.trim();
    const waits = d.to !== 'all' && devices.get(d.to)?.role === 'device' && !d.delivered;
    const src = `/api/files/${d.id}`;
    return h('div', { className: 'item' },
      h('div', { className: 'what' },
        d.file ? h('div', {}, d.file.name) : link ? h('a', { href: link, target: '_blank', rel: 'noreferrer noopener' }, link) : h('div', { className: 'said' }, d.text),
        h('small', {}, `${d.fromName} to ${d.toName}, ${ago(d.at)}${d.file ? `, ${size(d.file.size)}` : ''}${waits ? ', waiting for it to wake' : ''}`),
        d.file && IMAGE.test(d.file.name) && h('a', { href: src + '?inline', target: '_blank' }, h('img', { src: src + '?inline', alt: d.file.name, loading: 'lazy' }))),
      h('div', { className: 'acts' },
        d.file ? h('a', { className: 'btn ghost small', href: src, download: d.file.name }, 'Save') : h('button', { className: 'btn ghost small', onclick: () => attempt(async () => { if (!navigator.clipboard) throw new Error('This browser only copies over https or localhost.'); await navigator.clipboard.writeText(d.text); toast('Copied.'); }) }, 'Copy'),
        (state.me.role === 'owner' || d.from === state.me.id || d.to === state.me.id) && h('button', { className: 'btn ghost small', onclick: () => attempt(() => call('/api/drop/remove', { id: d.id })) }, 'Bury')));
  }) : [h('div', { className: 'empty' }, h('img', { src: '/img/murmur-eaten.webp', alt: '', width: 150 }), h('div', {}, h('b', {}, 'Nothing here.'), 'There was. Murmur says it knows nothing about that.'))]));
}
$('drop-form').onsubmit = (e) => { e.preventDefault(); attempt(async () => { await call('/api/drop', { to: $('drop-to').value, text: $('drop-text').value }); $('drop-text').value = ''; toast('Sent.'); }); };
const upload = (file, to) => new Promise((resolve, reject) => {
  const x = new XMLHttpRequest();
  x.open('POST', `/api/file?to=${encodeURIComponent(to)}`);
  x.setRequestHeader('X-Warren', '1'); x.setRequestHeader('X-Warren-Name', encodeURIComponent(file.name));
  x.upload.onprogress = (e) => { if (e.lengthComputable) $('drop-progress').textContent = `${file.name}: ${Math.round(100 * e.loaded / e.total)}%`; };
  x.onload = () => { if (x.status === 200) return resolve(); let m; try { m = JSON.parse(x.responseText).message; } catch { /* not json */ } reject(new Error(m || 'That file did not make it.')); };
  x.onerror = () => reject(new Error('The hub stopped answering, or the file is too big.'));
  x.send(file);
});
$('drop-files').onchange = async (e) => {
  const files = [...e.target.files], to = $('drop-to').value;
  await attempt(async () => { for (const f of files) await upload(f, to); toast(files.length === 1 ? 'File sent.' : `${files.length} files sent.`); });
  $('drop-progress').textContent = ''; e.target.value = '';
};

// ---- tracks
async function loadTracks() {
  const list = await attempt(() => call('/api/tracks'));
  if (!list) return;
  $('track-list').replaceChildren(...(list.length ? list.map((t) => h('div', { className: 'item' }, h('div', { className: 'what' },
    h('div', {}, t.what === 'run' ? `${t.who} ran "${t.action}" on ${t.device}` : t.what === 'drop' ? `${t.who}: ${t.action.toLowerCase()} to ${t.device}` : t.what === 'joined' ? `${t.who} joined` : `${t.who} ${t.what} ${t.device}`),
    h('small', { className: t.ok ? '' : 'bad' }, [new Date(t.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }), !t.ok && 'Failed', t.message].filter(Boolean).join('. ')))))
    : [h('div', { className: 'empty' }, h('div', {}, h('b', {}, 'No tracks yet.'), 'Fresh snow. For now.'))]));
}

// ---- keys
const ROLE = { owner: 'Owner', remote: 'Can control others', device: 'Can be controlled' };
function renderKeys() {
  if (state.me.role !== 'owner') return;
  $('key-list').replaceChildren(...state.devices.map((d) => h('div', { className: 'item key' }, h('img', { className: 'kind', src: `/img/kind-${kindOf(d)}.webp`, alt: KIND[kindOf(d)] }),
    h('div', { className: 'what' }, h('div', {}, d.name, d.id === state.me.id ? ' (this one)' : ''), h('small', {}, `${ROLE[d.role]}. ${d.online ? 'Online' : `Last seen ${ago(d.lastSeen)}`}`)),
    h('div', { className: 'acts' },
      h('button', { className: 'btn ghost small', onclick: () => attempt(async () => { const name = await ask({ title: `Edit ${d.name}`, label: 'Name', value: d.name, kind: kindOf(d), yes: 'Save' }); if (name) await call('/api/device/rename', { id: d.id, name, kind: $('ask-select').value }); }) }, 'Edit'),
      h('button', { className: 'btn ghost small', onclick: () => attempt(async () => { if (await ask({ title: `Remove ${d.name}?`, text: 'Its key stops working at once. It needs a new code to come back.', yes: 'Remove' })) await call('/api/device/remove', { id: d.id }); }) }, 'Remove')))));
}
$('code-form').onsubmit = (e) => { e.preventDefault(); attempt(async () => {
  const r = await call('/api/code', { role: new FormData(e.target).get('role') });
  $('code-out').replaceChildren(h('b', {}, r.code), 'Works once, for 10 minutes.'); $('code-out').hidden = false;
}); };

// ---- pages
function render() {
  $('join').hidden = true; $('app').hidden = false;
  for (const e of document.querySelectorAll('[data-owner]')) e.hidden = state.me.role !== 'owner';
  renderBurrows(); renderDrops(); renderKeys();
}
function go(v) {
  view = v;
  for (const s of document.querySelectorAll('.view')) s.classList.toggle('on', s.id === v);
  for (const b of $('nav').children) { if (b.dataset.view === v) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
  scrollTo(0, 0);
  if (v === 'tracks') loadTracks();
}
$('nav').onclick = (e) => { const v = e.target.dataset.view; if (v) go(v); };

function showJoin() {
  $('app').hidden = true; $('join').hidden = false;
  if (!$('join-name').value) $('join-name').value = /Android/.test(navigator.userAgent) ? 'My phone' : 'This browser';
}
$('join-form').onsubmit = async (e) => {
  e.preventDefault(); $('join-error').textContent = '';
  try {
    await call('/api/pair', { code: $('join-code').value, name: $('join-name').value, kind: /Android|iPhone/.test(navigator.userAgent) ? 'phone' : 'browser', browser: true });
    $('join-code').value = ''; connect();
  } catch (err) { $('join-error').textContent = err.message; }
};
go('burrows');
// A code in the address is after the #, so it never reaches a server log.
const codeFromLink = () => { if (/^#[A-Z0-9-]{8,9}$/i.test(location.hash)) { $('join-code').value = location.hash.slice(1); history.replaceState(null, '', '/'); } };
codeFromLink(); addEventListener('hashchange', codeFromLink); // also when the link is opened in a tab that is already here
fetch('/api/state').then((r) => { if (r.ok) connect(); else showJoin(); }, showJoin);
setInterval(() => { if (state && !$('app').hidden && document.visibilityState === 'visible') renderBurrows(); }, 60000);
