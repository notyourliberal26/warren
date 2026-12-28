'use strict';
// Warren hub: knows every device, passes commands and drops between them, writes it all down.
//
// Roles
//   owner   everything, including adding and removing devices
//   remote  can see devices and run their actions
//   device  can only be controlled, and send or receive drops
const http = require('http');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const { WebSocketServer } = require('ws');
const { Store, newId, newCode, cleanCode } = require('./store');

const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
const PREVIEW = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const KINDS = ['pc', 'server', 'laptop', 'phone', 'controller', 'gadget', 'browser'];
const ROLES = ['owner', 'remote', 'device'];
const CODE_LIFE = 10 * 60e3;

class Oops extends Error { constructor(status, message) { super(message); this.status = status; } }
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);

function createHub(options = {}) {
  const cfg = { port: 8420, host: '127.0.0.1', dataDir: path.join(__dirname, 'data'), maxFileMB: 2048, keepDropsDays: 30, runTimeout: 30000, ...options };
  const store = new Store(cfg.dataDir);
  const sockets = new Map();   // device id -> Set of open sockets
  const status = new Map();    // device id -> latest live status
  const codes = new Map();     // clean code -> { role, expires }
  const pending = new Map();   // run id -> { device, finish }
  let pairFails = [];

  const online = (id) => (sockets.get(id)?.size || 0) > 0;
  const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const sendTo = (id, msg) => { for (const ws of sockets.get(id) || []) send(ws, msg); };
  const canControl = (d) => d.role === 'owner' || d.role === 'remote';

  // ---- what each device is allowed to see
  const canSeeDrop = (me, d) => me.role === 'owner' || d.from === me.id || d.to === me.id || d.to === 'all';
  const viewDevice = (d, me) => {
    const base = { id: d.id, name: d.name, kind: d.kind, role: d.role, online: online(d.id), lastSeen: d.lastSeen };
    return canControl(me) ? { ...base, added: d.added, actions: d.actions, info: d.info, paused: !!d.paused, status: status.get(d.id) || null } : base;
  };
  const viewDrop = (d) => ({ id: d.id, from: d.from, fromName: d.fromName, to: d.to, toName: d.toName, at: d.at, text: d.text, file: d.file, delivered: d.delivered.length });
  const stateFor = (me) => ({
    type: 'state', me: viewDevice(me, me),
    devices: store.state.devices.map((d) => viewDevice(d, me)),
    drops: store.state.drops.filter((d) => canSeeDrop(me, d)).slice(-100).reverse().map(viewDrop),
  });
  const viewers = () => store.state.devices.filter((d) => canControl(d) && online(d.id));

  let stateTimer = null;
  const changed = () => {
    if (stateTimer) return;
    stateTimer = setTimeout(() => { stateTimer = null; for (const v of viewers()) sendTo(v.id, stateFor(v)); }, 50);
  };
  // Agents only measure themselves while somebody is looking.
  let watching = false;
  const updateWatching = () => {
    const now = viewers().length > 0;
    if (now === watching) return;
    watching = now;
    for (const d of store.state.devices) if (d.role === 'device') sendTo(d.id, { type: 'watch', on: watching });
  };

  // ---- drops
  const deliver = (drop) => {
    for (const d of store.state.devices) {
      if (d.role === 'device' && d.id !== drop.from && (drop.to === d.id || drop.to === 'all') && !drop.delivered.includes(d.id)) sendTo(d.id, { type: 'drop', drop: viewDrop(drop) });
    }
    changed();
  };
  const target = (to) => {
    if (to === 'all') return { to, toName: 'Every device' };
    const d = store.device(to);
    if (!d) throw new Oops(404, 'That device is not in the Warren.');
    return { to: d.id, toName: d.name };
  };

  // ---- running an action
  const checkArgs = (action, args) => {
    const out = {};
    for (const p of action.params) {
      const v = args?.[p.name];
      if (p.type === 'range') {
        const n = Number(v);
        if (v === '' || v == null || !Number.isFinite(n) || n < p.min || n > p.max) throw new Oops(400, `${p.label} must be between ${p.min} and ${p.max}.`);
        out[p.name] = n;
      } else if (p.type === 'choice') {
        if (!p.options.some((o) => o.value === v)) throw new Oops(400, `${p.label}: that choice is not there any more.`);
        out[p.name] = v;
      } else {
        const s = String(v ?? '');
        if (!s.trim()) throw new Oops(400, `${p.label} is empty.`);
        if (s.length > 20000) throw new Oops(400, `${p.label} is too long.`);
        if (p.type === 'url') {
          let u; try { u = new URL(s); } catch { throw new Oops(400, 'That is not a full web link.'); }
          if (!['http:', 'https:'].includes(u.protocol)) throw new Oops(400, 'Only http and https links can be opened.');
          out[p.name] = u.href;
        } else out[p.name] = s;
      }
    }
    return out;
  };
  const run = async (me, body) => {
    const d = store.device(body.device);
    if (!d) throw new Oops(404, 'That device is not in the Warren.');
    const action = (d.actions || []).find((a) => a.id === body.action);
    if (!action) throw new Oops(404, `${d.name} cannot do that.`);
    if (action.owner && me.role !== 'owner') throw new Oops(403, 'Only an owner device can do that.');
    if (d.paused) throw new Oops(409, `${d.name} is hiding. Remote control is paused there.`);
    // Commands are never queued: a "sleep" from this morning must not fire tonight.
    if (!online(d.id)) throw new Oops(409, `${d.name} is offline, so nothing was sent.`);
    const args = checkArgs(action, body.args);
    const id = newId();
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => finish({ ok: false, message: `${d.name} never answered. It may still have done it.` }), cfg.runTimeout);
      const finish = (r) => { clearTimeout(timer); pending.delete(id); resolve(r); };
      pending.set(id, { device: d.id, finish });
      sendTo(d.id, { type: 'run', id, action: action.id, args, from: me.id, fromName: me.name, role: me.role });
    });
    const shown = Object.fromEntries(action.params.filter((p) => p.type === 'range').map((p) => [p.name, args[p.name]]));
    store.track({ who: me.name, what: 'run', device: d.name, action: action.label, args: shown, ok: result.ok, message: result.message });
    for (const v of viewers()) sendTo(v.id, { type: 'tracked' });
    return result;
  };

  // ---- pairing
  const pair = (body, secure, res) => {
    const now = Date.now();
    pairFails = pairFails.filter((t) => t > now - CODE_LIFE);
    if (pairFails.length >= 10) throw new Oops(429, 'Too many wrong codes. Wait ten minutes.');
    const name = text(body.name, 40);
    if (!name) throw new Oops(400, 'Give this device a name.');
    const kind = KINDS.includes(body.kind) ? body.kind : 'gadget';
    const code = cleanCode(body.code);
    const invite = codes.get(code);
    // A code typed into the wrong window is refused without being used up.
    const fits = (r) => {
      if (body.browser && r === 'device') throw new Oops(409, 'That code is for the small "Join the Warren" window, not this page. It still works there.');
      if (body.only === 'device' && r !== 'device') throw new Oops(409, 'That code is for the page in your browser, not this window. It still works there. This window needs a code from the Keys page.');
    };
    let role;
    if (invite && invite.expires > now) { fits(invite.role); role = invite.role; codes.delete(code); }
    else role = store.useOwnerCode(code, fits);
    if (!role) { pairFails.push(now); throw new Oops(403, 'That code is wrong or has expired.'); }
    const { device, key } = store.addDevice({ name, kind, role });
    store.track({ who: name, what: 'joined', ok: true, message: `Joined as ${role}` });
    changed();
    if (body.browser) {
      // The page's scripts never see the key.
      res.setHeader('Set-Cookie', `warren=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000${secure ? '; Secure' : ''}`);
      return { ok: true };
    }
    return { ok: true, id: device.id, key, name, role };
  };

  // ---- http
  const cookieKey = (req) => /(?:^|;\s*)warren=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
  const bearerKey = (req) => /^Bearer ([\w-]+)$/.exec(req.headers.authorization || '')?.[1];
  const sameOrigin = (req) => { try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; } };
  const readJson = async (req) => {
    let size = 0; const parts = [];
    for await (const c of req) { size += c.length; if (size > 256 * 1024) throw new Oops(413, 'That is too much text.'); parts.push(c); }
    let v;
    try { v = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'); } catch { throw new Oops(400, 'That was not valid JSON.'); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Oops(400, 'Expected a JSON object.');
    return v;
  };
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };

  const receiveFile = async (req, me) => {
    const where = target(new URL(req.url, 'http://x').searchParams.get('to'));
    let name;
    try { name = decodeURIComponent(req.headers['x-warren-name'] || ''); } catch { throw new Oops(400, 'Bad file name.'); }
    name = text(name.split(/[\\/]/).pop(), 180) || 'file';
    const max = cfg.maxFileMB * 1024 * 1024;
    const id = newId(); const tmp = store.filePath(id) + '.part';
    let size = 0;
    const meter = new Transform({ transform(chunk, _e, cb) { size += chunk.length; cb(size > max ? new Oops(413, `Files can be up to ${cfg.maxFileMB} MB.`) : null, chunk); } });
    try { await pipeline(req, meter, fs.createWriteStream(tmp)); fs.renameSync(tmp, store.filePath(id)); }
    catch (e) { fs.rm(tmp, { force: true }, () => {}); throw e; }
    const drop = store.addDrop({ id, from: me.id, fromName: me.name, ...where, file: { name, size } });
    store.track({ who: me.name, what: 'drop', device: where.toName, action: 'Sent a file', ok: true, message: name });
    deliver(drop);
    return { ok: true, id };
  };
  const sendFile = async (res, drop, inline) => {
    const ext = path.extname(drop.file.name).toLowerCase();
    const type = inline && PREVIEW[ext];
    const src = store.filePath(drop.id);
    let size;
    try { size = fs.statSync(src).size; } catch { throw new Oops(404, 'That file is gone.'); }
    res.writeHead(200, {
      'Content-Type': type || 'application/octet-stream', 'Content-Length': size, 'Cache-Control': 'private, no-store',
      'Content-Disposition': `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(drop.file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))}`,
    });
    await pipeline(fs.createReadStream(src), res).catch(() => {});
  };

  const api = async (req, res, url) => {
    const post = req.method === 'POST';
    const secure = req.headers['x-forwarded-proto'] === 'https';
    if (url.pathname === '/api/pair' && post) return json(res, 200, pair(await readJson(req), secure, res));

    const bearer = bearerKey(req);
    const me = store.byKey(bearer || cookieKey(req));
    if (!me) throw new Oops(401, 'This device is not in the Warren yet.');
    // A web page elsewhere must not be able to press buttons using this browser's cookie.
    if (post && !bearer && !(req.headers['x-warren'] === '1' && sameOrigin(req))) throw new Oops(403, 'Blocked: that request came from another site.');
    const need = (ok) => { if (!ok) throw new Oops(403, 'This device is not allowed to do that.'); };
    const p = url.pathname;

    if (!post) {
      if (p === '/api/state') return json(res, 200, stateFor(me));
      if (p === '/api/tracks') { need(canControl(me)); return json(res, 200, store.tracks()); }
      const m = /^\/api\/files\/([\w-]+)$/.exec(p);
      if (m) {
        const drop = store.drop(m[1]);
        if (!drop?.file || !canSeeDrop(me, drop)) throw new Oops(404, 'That file is gone.');
        return sendFile(res, drop, url.searchParams.has('inline'));
      }
      throw new Oops(404, 'Nothing down this tunnel.');
    }
    if (p === '/api/file') return json(res, 200, await receiveFile(req, me));

    const body = await readJson(req);
    if (p === '/api/run') { need(canControl(me)); return json(res, 200, await run(me, body)); }
    if (p === '/api/drop') {
      const words = String(body.text ?? '').slice(0, 20000);
      if (!words.trim()) throw new Oops(400, 'There is nothing to send.');
      const where = target(body.to);
      const drop = store.addDrop({ from: me.id, fromName: me.name, ...where, text: words });
      store.track({ who: me.name, what: 'drop', device: where.toName, action: 'Sent a message', ok: true });
      deliver(drop);
      return json(res, 200, { ok: true, id: drop.id });
    }
    if (p === '/api/drop/remove') {
      const drop = store.drop(body.id);
      if (!drop || !canSeeDrop(me, drop)) throw new Oops(404, 'That is already gone.');
      need(me.role === 'owner' || drop.from === me.id || drop.to === me.id);
      store.removeDrop(drop.id); changed();
      return json(res, 200, { ok: true });
    }
    need(me.role === 'owner');
    if (p === '/api/code') {
      if (!ROLES.includes(body.role)) throw new Oops(400, 'Pick what the new device may do.');
      const now = Date.now();
      for (const [c, v] of codes) if (v.expires < now) codes.delete(c);
      const code = newCode();
      codes.set(cleanCode(code), { role: body.role, expires: now + CODE_LIFE });
      return json(res, 200, { ok: true, code, expires: now + CODE_LIFE });
    }
    const d = store.device(body.id);
    if (!d) throw new Oops(404, 'That device is not in the Warren.');
    if (p === '/api/device/rename') {
      const name = text(body.name, 40);
      if (!name) throw new Oops(400, 'Give it a name.');
      if (name !== d.name) store.track({ who: me.name, what: 'renamed', device: name, ok: true, message: `Was ${d.name}` });
      d.name = name;
      if (KINDS.includes(body.kind)) d.kind = body.kind; store.save(); changed();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/device/remove') {
      if (d.role === 'owner' && store.state.devices.filter((x) => x.role === 'owner').length === 1) throw new Oops(409, 'This is the only owner. Add another owner first.');
      store.removeDevice(d.id);
      for (const ws of sockets.get(d.id) || []) ws.close(4001, 'removed');
      status.delete(d.id);
      store.track({ who: me.name, what: 'removed', device: d.name, ok: true });
      changed();
      return json(res, 200, { ok: true });
    }
    throw new Oops(404, 'Nothing down this tunnel.');
  };

  const page = async (req, res, url) => {
    let rel; try { rel = decodeURIComponent(url.pathname); } catch { throw new Oops(400, 'Bad address.'); }
    const file = path.normalize(path.join(PUBLIC, rel === '/' ? 'index.html' : rel));
    const type = TYPES[path.extname(file)];
    if (!file.startsWith(PUBLIC + path.sep) || !type) throw new Oops(404, 'Nothing down this tunnel.');
    let data; try { data = await fs.promises.readFile(file); } catch { throw new Oops(404, 'Nothing down this tunnel.'); }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(data);
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    try {
      const url = new URL(req.url, 'http://hub');
      if (url.pathname.startsWith('/api/')) await api(req, res, url);
      else await page(req, res, url);
    } catch (e) {
      if (!(e instanceof Oops) && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error(e);
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!req.complete) res.setHeader('Connection', 'close');
      json(res, e.status || 500, { ok: false, message: e instanceof Oops ? e.message : 'The hub tripped over something. Check its log.' });
    }
  });
  server.requestTimeout = 0; // big files over a slow phone connection

  // ---- live connections
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const bearer = bearerKey(req);
    const me = store.byKey(bearer || cookieKey(req));
    const ok = req.url === '/ws' && me && (bearer || sameOrigin(req));
    if (!ok) return socket.end(`HTTP/1.1 ${me ? '403 Forbidden' : '401 Unauthorized'}\r\nConnection: close\r\n\r\n`);
    wss.handleUpgrade(req, socket, head, (ws) => connected(ws, me.id));
  });

  const cleanActions = (list) => {
    const seen = new Set();
    return (Array.isArray(list) ? list : []).slice(0, 100).flatMap((a) => {
      const id = text(a?.id, 60), label = text(a?.label, 60);
      if (!id || !label || seen.has(id)) return [];
      seen.add(id);
      const params = (Array.isArray(a.params) ? a.params : []).slice(0, 5).map((p) => ({
        name: text(p?.name, 30), label: text(p?.label, 40) || text(p?.name, 30),
        type: ['range', 'url', 'text', 'long', 'choice'].includes(p?.type) ? p.type : 'text',
        ...(p?.type === 'choice' ? { options: (Array.isArray(p.options) ? p.options : []).slice(0, 200).map((o) => ({ value: text(o?.value, 200), label: text(o?.label, 90) || text(o?.value, 90) })).filter((o) => o.value) } : {}),
        ...(p?.type === 'range' ? { min: Number(p.min) || 0, max: Number(p.max) || 100 } : {}),
      })).filter((p) => p.name && p.name !== '__proto__');
      return [{ id, label, group: text(a.group, 30) || 'Other', confirm: !!a.confirm, ...(a.owner ? { owner: true } : {}), params }];
    });
  };
  const cleanStatus = (s) => {
    const out = {};
    for (const [k, v] of Object.entries(s && typeof s === 'object' ? s : {}).slice(0, 30)) {
      if (typeof v === 'number' || typeof v === 'boolean') out[text(k, 30)] = v;
      else if (typeof v === 'string') out[text(k, 30)] = text(v, 120);
    }
    return out;
  };

  function connected(ws, id) {
    const me = store.device(id);
    if (!me) return ws.close(4001, 'removed');
    // One live agent per key: a reconnect replaces the half-dead old socket.
    if (me.role === 'device') for (const old of sockets.get(id) || []) old.terminate();
    if (!sockets.has(id)) sockets.set(id, new Set());
    sockets.get(id).add(ws);
    me.lastSeen = Date.now(); store.save();
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (!m || !store.device(id)) return;
      if (me.role !== 'device') return;
      if (m.type === 'hello') {
        me.actions = cleanActions(m.actions); me.info = cleanStatus(m.info); me.paused = !!m.paused;
        store.save(); changed();
        send(ws, { type: 'watch', on: watching });
        for (const d of store.state.drops) if (d.from !== id && (d.to === id || (d.to === 'all' && d.at > me.added)) && !d.delivered.includes(id)) send(ws, { type: 'drop', drop: viewDrop(d) });
      } else if (m.type === 'status') {
        const s = cleanStatus(m.status); status.set(id, s);
        for (const v of viewers()) sendTo(v.id, { type: 'status', id, status: s });
      } else if (m.type === 'result') {
        const p = pending.get(m.id);
        if (p && p.device === id) p.finish({ ok: !!m.ok, message: text(m.message, 500) });
      } else if (m.type === 'ack') {
        const d = store.drop(m.id);
        if (d && (d.to === id || d.to === 'all') && !d.delivered.includes(id)) { d.delivered.push(id); store.save(); changed(); }
      }
    });
    ws.on('close', () => {
      sockets.get(id)?.delete(ws);
      if (!online(id)) {
        sockets.delete(id); status.delete(id); me.lastSeen = Date.now(); store.save();
        for (const p of [...pending.values()]) if (p.device === id) p.finish({ ok: false, message: `${me.name} dropped off before answering.` });
      }
      updateWatching(); changed();
    });
    if (canControl(me)) send(ws, stateFor(me));
    updateWatching(); changed();
  }

  const beat = setInterval(() => {
    for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
  }, 20000);
  const sweep = setInterval(() => store.expireDrops(cfg.keepDropsDays), 6 * 3600e3);
  store.expireDrops(cfg.keepDropsDays);

  return {
    store, server,
    start: () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(cfg.port, cfg.host, () => resolve(server.address())); }),
    stop: async () => {
      clearInterval(beat); clearInterval(sweep);
      const closed = new Promise((resolve) => server.close(resolve));
      // Closing a socket still updates "last seen", so the final save comes after all of them.
      await Promise.all([...wss.clients].map((ws) => new Promise((resolve) => { ws.once('close', () => setImmediate(resolve)); ws.terminate(); })));
      server.closeAllConnections?.();
      await closed;
      clearTimeout(stateTimer);
      store.flush();
    },
  };
}

module.exports = { createHub };

if (require.main === module) {
  const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  const file = path.join(__dirname, 'config.json');
  const options = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (arg('port')) options.port = Number(arg('port'));
  if (arg('data')) options.dataDir = path.resolve(arg('data'));
  const port = options.port || 8420;
  const invite = (store) => {
    const code = store.makeOwnerCode();
    console.log(`\n  Owner code (good for 15 minutes, works once): ${code}\n  Open http://localhost:${port}/#${code}\n`);
    // --open is used by Start Warren.bat, so the first run lands straight on the join page.
    if (process.argv.includes('--open') && process.platform === 'win32') require('child_process').spawn('rundll32.exe', ['url.dll,FileProtocolHandler', `http://localhost:${port}/#${code}`], { stdio: 'ignore' }).on('error', () => {});
  };
  if (process.argv.includes('--device-code')) console.log(new Store(options.dataDir || path.join(__dirname, 'data')).makeOwnerCode('device'));
  else if (process.argv.includes('--code')) invite(new Store(options.dataDir || path.join(__dirname, 'data')));
  else {
    const hub = createHub(options);
    // The window closes with the hub, so why it stopped has to be written down.
    const note = (line) => { try { fs.appendFileSync(path.join(hub.store.dir, 'hub.log'), `${new Date().toISOString()}  ${line}\n`); } catch { /* disk trouble */ } };
    process.on('uncaughtException', (e) => { note('Crashed: ' + (e.stack || e)); console.error(e); process.exit(1); });
    hub.start().then((a) => {
      note(`Started on port ${a.port}`);
      console.log(`Warren hub is listening on http://localhost:${a.port}`);
      if (!hub.store.hasOwner()) invite(hub.store);
    }, (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is taken. Is the hub already running?` : e); process.exit(1); });
    const bye = (why) => (note(`Stopped (${why})`), hub.stop()).then(() => process.exit(0));
    process.on('SIGINT', bye); process.on('SIGTERM', bye); process.on('SIGHUP', bye);
  }
}
