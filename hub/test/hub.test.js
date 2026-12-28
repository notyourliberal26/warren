'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const WebSocket = require('ws');
const { createHub } = require('../server');

async function setup(t, opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warren-'));
  const hub = createHub({ port: 0, dataDir, runTimeout: 400, ...opts });
  const { port } = await hub.start();
  const base = `http://127.0.0.1:${port}`;
  const open = [];
  t.after(async () => { open.forEach((w) => w.terminate()); await hub.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const call = async (key, p, body, headers = {}) => {
    const r = await fetch(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
  };
  const owner = (await call(null, '/api/pair', { code: hub.store.makeOwnerCode(), name: 'Owner' })).body;
  const join = async (role, name) => {
    const { code } = (await call(owner.key, '/api/code', { role })).body;
    return (await call(null, '/api/pair', { code, name, kind: 'pc' })).body;
  };
  const agent = (key, hello = {}, onRun) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Authorization: `Bearer ${key}` } });
    open.push(ws); ws.seen = [];
    ws.on('message', (d) => { const m = JSON.parse(d); ws.seen.push(m); if (m.type === 'run') onRun?.(m, ws); if (m.type === 'watch') resolve(ws); });
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', actions: [
      { id: 'lock', label: 'Lock', params: [] },
      { id: 'volume', label: 'Volume', params: [{ name: 'level', label: 'Volume', type: 'range', min: 0, max: 100 }] },
      { id: 'open', label: 'Open link', params: [{ name: 'url', label: 'Link', type: 'url' }] },
    ], ...hello })));
    ws.on('error', reject);
  });
  return { hub, base, port, call, owner, join, agent, dataDir };
}
const until = async (f) => { for (let i = 0; i < 100; i++) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } assert.fail('timed out waiting'); };

test('codes work once, expire, and lock out guessing', async (t) => {
  const { call, owner, hub } = await setup(t);
  const { code } = (await call(owner.key, '/api/code', { role: 'device' })).body;
  assert.equal((await call(null, '/api/pair', { code: code.toLowerCase(), name: 'a' })).status, 200);
  assert.equal((await call(null, '/api/pair', { code, name: 'b' })).status, 403);
  hub.store.makeOwnerCode();
  const f = hub.store.ownerCodeFile; const saved = JSON.parse(fs.readFileSync(f)); const old = hub.store.makeOwnerCode();
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f)), expires: 1 }));
  assert.ok(saved); assert.equal((await call(null, '/api/pair', { code: old, name: 'c' })).status, 403);
  for (let i = 0; i < 8; i++) await call(null, '/api/pair', { code: 'nope', name: 'd' });
  assert.equal((await call(null, '/api/pair', { code: 'nope', name: 'd' })).status, 429);
});

test('a code in the wrong window is refused but not wasted', async (t) => {
  const { call, owner, hub } = await setup(t);
  const code = hub.store.makeOwnerCode();
  assert.equal((await call(null, '/api/pair', { code, name: 'agent', only: 'device' })).status, 409);
  assert.equal((await call(null, '/api/pair', { code, name: 'tab', browser: true })).status, 200);
  const dev = (await call(owner.key, '/api/code', { role: 'device' })).body.code;
  assert.equal((await call(null, '/api/pair', { code: dev, name: 'tab', browser: true })).status, 409);
  assert.equal((await call(null, '/api/pair', { code: dev, name: 'agent', only: 'device' })).body.role, 'device');
});

test('a device code made on the hub itself only makes a device', async (t) => {
  const { call, hub } = await setup(t);
  const code = hub.store.makeOwnerCode('device');
  assert.equal((await call(null, '/api/pair', { code, name: 'tab', browser: true })).status, 409);
  assert.equal((await call(null, '/api/pair', { code, name: 'Bots', only: 'device' })).body.role, 'device');
  assert.equal((await call(null, '/api/pair', { code, name: 'again' })).status, 403);
});

test('bots are described and offered the right buttons', () => {
  const { describe, actionsFor } = require('../bots');
  const b = { name: 'music-bot', state: 'online', since: 0, crashes: 1, memory: 88 * 1048576 };
  assert.equal(describe(b, 3 * 3600e3), 'Running for 3 h. 88 MB. Crashed 1 time');
  assert.deepEqual(actionsFor([b]).map((a) => a.id), ['restart:music-bot', 'stop:music-bot', 'log:music-bot']);
  assert.deepEqual(actionsFor([{ ...b, state: 'errored' }]).map((a) => a.id), ['start:music-bot', 'log:music-bot']);
  assert.equal(actionsFor([{ ...b, youtube: true }]).at(-1).id, 'youtube:music-bot');
});

test('strangers get nothing and keys are not stored in the clear', async (t) => {
  const { call, port, owner, hub } = await setup(t);
  for (const p of ['/api/state', '/api/tracks', '/api/files/x']) assert.equal((await call(null, p)).status, 401);
  assert.equal((await call('wrong', '/api/run', {})).status, 401);
  await assert.rejects(new Promise((ok, no) => { const w = new WebSocket(`ws://127.0.0.1:${port}/ws`); w.on('open', ok); w.on('error', no); }), /401/);
  hub.store.flush();
  assert.ok(!fs.readFileSync(hub.store.stateFile, 'utf8').includes(owner.key));
  assert.equal((await fetch(`http://127.0.0.1:${port}/..%2fserver.js`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/%5c..%5cserver.js`)).status, 404);
});

test('a browser cookie cannot be used from another site', async (t) => {
  const { base, port, hub } = await setup(t);
  const r = await fetch(base + '/api/pair', { method: 'POST', body: JSON.stringify({ code: hub.store.makeOwnerCode(), name: 'Tab', browser: true }) });
  const set = r.headers.get('set-cookie');
  assert.match(set, /HttpOnly; SameSite=Strict/);
  assert.equal((await r.json()).key, undefined);
  const Cookie = set.split(';')[0];
  const go = (h) => fetch(base + '/api/code', { method: 'POST', headers: { Cookie, ...h }, body: '{"role":"device"}' }).then((x) => x.status);
  assert.equal(await go({}), 403);
  assert.equal(await go({ 'X-Warren': '1', Origin: 'https://evil.example' }), 403);
  assert.equal(await go({ 'X-Warren': '1', Origin: base }), 200);
  const ws = (origin) => new Promise((ok) => { const w = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie, Origin: origin } }); w.on('open', () => { w.terminate(); ok(true); }); w.on('error', () => ok(false)); });
  assert.equal(await ws('https://evil.example'), false);
  assert.equal(await ws(base), true);
});

test('a plain device cannot control others or manage the Warren', async (t) => {
  const { call, join, agent, owner } = await setup(t);
  const a = await join('device', 'A'); const b = await join('device', 'B'); const r = await join('remote', 'Phone');
  await agent(b.key, {}, (m, ws) => ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, message: 'done' })));
  assert.equal((await call(a.key, '/api/run', { device: b.id, action: 'lock' })).status, 403);
  assert.equal((await call(a.key, '/api/tracks')).status, 403);
  assert.equal((await call(r.key, '/api/code', { role: 'owner' })).status, 403);
  assert.equal((await call(r.key, '/api/device/remove', { id: a.id })).status, 403);
  assert.deepEqual((await call(r.key, '/api/run', { device: b.id, action: 'lock' })).body, { ok: true, message: 'done' });
  const seen = (await call(a.key, '/api/state')).body.devices.find((d) => d.id === b.id);
  assert.equal(seen.actions, undefined);
  assert.equal((await call(owner.key, '/api/device/remove', { id: owner.id })).status, 409);
});

test('commands are checked, never queued, and time out', async (t) => {
  const { call, join, agent, owner } = await setup(t);
  const b = await join('device', 'B');
  const run = (action, args) => call(owner.key, '/api/run', { device: b.id, action, args });
  const runs = [];
  const ws = await agent(b.key, {}, (m, s) => { runs.push(m); if (m.action !== 'lock') s.send(JSON.stringify({ type: 'result', id: m.id, ok: true })); });
  assert.equal((await run('format-c', {})).status, 404);
  assert.equal((await run('volume', { level: 400 })).status, 400);
  assert.equal((await run('volume', {})).status, 400);
  assert.equal((await run('open', { url: 'file:///C:/Windows/System32/calc.exe' })).status, 400);
  assert.equal((await run('open', { url: 'https://example.com', extra: 'x' })).body.ok, true);
  assert.deepEqual(runs.at(-1).args, { url: 'https://example.com/' });
  assert.match((await run('lock')).body.message, /never answered/);
  ws.close(); await until(() => ws.readyState === 3); await new Promise((r) => setTimeout(r, 30));
  assert.equal((await run('lock')).status, 409);
  const again = await agent(b.key, { paused: true });
  assert.equal(again.seen.filter((m) => m.type === 'run').length, 0);
  assert.match((await run('lock')).body.message, /paused/);
});

test('removing a device cuts it off at once', async (t) => {
  const { call, join, agent, owner } = await setup(t);
  const b = await join('device', 'B'); const ws = await agent(b.key);
  await call(owner.key, '/api/device/remove', { id: b.id });
  await until(() => ws.readyState === 3);
  assert.equal((await call(b.key, '/api/state')).status, 401);
});

test('drops wait for offline devices and stay private', async (t) => {
  const { call, join, agent, owner, base } = await setup(t, { maxFileMB: 0.001 });
  const a = await join('device', 'A'); const b = await join('device', 'B');
  await call(owner.key, '/api/drop', { to: b.id, text: 'psst' });
  const up = await call(owner.key, `/api/file?to=${b.id}`, 'hello bunny', { 'X-Warren-Name': encodeURIComponent('..\\..\\évil "x".html') });
  assert.equal(up.status, 200);
  const ws = await agent(b.key);
  const got = await until(() => { const d = ws.seen.filter((m) => m.type === 'drop'); return d.length === 2 && d; });
  assert.equal(got[0].drop.text, 'psst'); assert.equal(got[1].drop.file.name, 'évil "x".html');
  const get = (key, q = '') => fetch(`${base}/api/files/${up.body.id}${q}`, { headers: { Authorization: `Bearer ${key}` } });
  assert.equal((await get(a.key)).status, 404);
  const r = await get(b.key, '?inline');
  assert.equal(await r.text(), 'hello bunny');
  assert.equal(r.headers.get('content-type'), 'application/octet-stream');
  assert.match(r.headers.get('content-disposition'), /^attachment/);
  for (const g of got) ws.send(JSON.stringify({ type: 'ack', id: g.drop.id }));
  await new Promise((r2) => setTimeout(r2, 50));
  const ws2 = await agent(b.key); await new Promise((r2) => setTimeout(r2, 50));
  assert.equal(ws2.seen.filter((m) => m.type === 'drop').length, 0);
  assert.equal((await call(owner.key, `/api/file?to=${b.id}`, 'x'.repeat(5000), { 'X-Warren-Name': 'big' })).status, 413);
});

test('everything survives a restart', async (t) => {
  const { hub, call, join, owner, dataDir } = await setup(t);
  await join('device', 'B'); await call(owner.key, '/api/drop', { to: 'all', text: 'remember' });
  hub.store.flush();
  const { Store } = require('../store'); const s = new Store(dataDir);
  assert.equal(s.byKey(owner.key).name, 'Owner'); assert.equal(s.state.drops[0].text, 'remember'); assert.equal(s.state.devices.length, 2);
});

test('choices are limited to the list, and owner actions to owners', async (t) => {
  const { call, join, agent, owner } = await setup(t);
  const b = await join('device', 'B'); const r = await join('remote', 'Phone'); const runs = [];
  await agent(b.key, { actions: [
    { id: 'claude', label: 'Ask', owner: true, params: [{ name: 'prompt', label: 'Prompt', type: 'long' }, { name: 'folder', label: 'Folder', type: 'choice', options: [{ value: 'C:\\ok', label: 'ok' }] }] },
    { id: 'empty', label: 'Empty', params: [{ name: 'x', label: 'X', type: 'choice' }] },
  ] }, (m, ws) => { runs.push(m); ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true })); });
  const run = (key, action, args) => call(key, '/api/run', { device: b.id, action, args });
  assert.equal((await run(r.key, 'claude', { prompt: 'hi', folder: 'C:\\ok' })).status, 403);
  assert.equal((await run(owner.key, 'claude', { prompt: 'hi', folder: 'C:\\Windows' })).status, 400);
  assert.equal((await run(owner.key, 'claude', { prompt: ' ', folder: 'C:\\ok' })).status, 400);
  assert.equal((await run(owner.key, 'empty', { x: 'a' })).status, 400);
  assert.equal(runs.length, 0);
  assert.equal((await run(owner.key, 'claude', { prompt: 'a\nb', folder: 'C:\\ok' })).status, 200);
  assert.deepEqual(runs[0].args, { prompt: 'a\nb', folder: 'C:\\ok' }); assert.equal(runs[0].role, 'owner');
});
