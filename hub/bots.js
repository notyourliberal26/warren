'use strict';
// Warren's "Bots" burrow. Runs under PM2 next to the bots and lets Warren see, restart, stop and start them.
//   node bots.js --pair=CODE   joins the hub once and saves the key
//   node bots.js               runs (PM2 does this, as "warren-bots")
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const WebSocket = require('ws');

const HUB = process.env.WARREN_HUB || 'http://127.0.0.1:8420';
const DATA = process.env.WARREN_BOTS_DATA || path.join(__dirname, 'data');
const KEY_FILE = path.join(DATA, 'bots-key.json');
const PM2 = [process.env.WARREN_PM2, 'C:\\Bots\\_system\\pm2\\node_modules\\pm2', path.join(process.env.APPDATA || '', 'npm/node_modules/pm2')].find((p) => p && fs.existsSync(p));
const HIDDEN = ['warren-hub', 'warren-bots']; // Warren must not be able to cut off its own branch
const zzz = (ms) => new Promise((r) => setTimeout(r, ms));

const pretty = (name) => { const s = name.replace(/[-_]+/g, ' ').trim(); return (s[0].toUpperCase() + s.slice(1)).slice(0, 28); };
const span = (ms) => { const m = Math.floor(ms / 60000); return m < 1 ? 'under a minute' : m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} days`; };
const running = (b) => b.state === 'online';
const venv = (b) => path.join(b.cwd || '', '.venv', 'Scripts', 'python.exe');
const usesYouTube = (b) => !!b.cwd && fs.existsSync(path.join(b.cwd, '.venv', 'Lib', 'site-packages', 'yt_dlp')) && fs.existsSync(venv(b));
/** The end of a log file, without colour codes or anything shaped like a Discord token. */
function tail(file, lines = 30) {
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return ''; }
  try {
    const { size } = fs.fstatSync(fd), n = Math.min(size, 64 * 1024), buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    return buf.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '').replace(/[\w-]{23,28}\.[\w-]{6}\.[\w-]{27,}/g, '[token hidden]').trimEnd().split(/\r?\n/).slice(-lines).join('\n').slice(-7000);
  } finally { fs.closeSync(fd); }
}

function describe(b, now = Date.now()) {
  if (running(b)) return `Running for ${span(now - b.since)}. ${Math.round(b.memory / 1048576)} MB${b.crashes ? `. Crashed ${b.crashes} time${b.crashes === 1 ? '' : 's'}` : ''}`;
  if (b.state === 'stopped') return 'Stopped';
  if (b.state === 'errored') return 'Keeps crashing, so PM2 gave up on it';
  return `Busy (${b.state})`;
}
const actionsFor = (bots) => bots.flatMap((b) => {
  const group = pretty(b.name);
  const extra = [{ id: `log:${b.name}`, label: 'Send me its log', group }, ...(b.youtube ? [{ id: `youtube:${b.name}`, label: 'Update YouTube support', group, confirm: true }] : [])];
  return [...(running(b) || b.state === 'launching' || b.state === 'waiting restart'
    ? [{ id: `restart:${b.name}`, label: 'Restart', group }, { id: `stop:${b.name}`, label: 'Stop', group, confirm: true }]
    : [{ id: `start:${b.name}`, label: 'Start', group }]), ...extra];
});

module.exports = { pretty, describe, actionsFor };

async function pair(code) {
  const r = await fetch(HUB + '/api/pair', { method: 'POST', body: JSON.stringify({ code, name: 'Bots', kind: 'server', only: 'device' }) });
  const d = await r.json();
  if (!r.ok) throw new Error(d.message);
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(KEY_FILE, JSON.stringify({ key: d.key }));
  console.log('Joined the Warren.');
}

async function main() {
  const { key } = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
  if (!PM2) throw new Error('PM2 was not found.');
  const pm2 = require(PM2);
  const ask = (fn, ...args) => new Promise((ok, no) => pm2[fn](...args, (e, v) => (e ? no(e instanceof Error ? e : new Error(e.message || String(e))) : ok(v))));
  await ask('connect');

  // Listing is dear on Windows (PM2 looks up memory with a slow system query), so it is done rarely and never twice at once.
  let bots = [], listing = null;
  const refresh = () => (listing ||= ask('list').then((all) => {
    bots = all.filter((p) => !HIDDEN.includes(p.name)).map((p) => ({
      name: p.name, state: p.pm2_env.status, since: p.pm2_env.pm_uptime, crashes: p.pm2_env.unstable_restarts || 0, memory: p.monit?.memory || 0,
      cwd: p.pm2_env.pm_cwd, out: p.pm2_env.pm_out_log_path, err: p.pm2_env.pm_err_log_path,
    })).map((b) => ({ ...b, youtube: usesYouTube(b) })).sort((a, b) => a.name.localeCompare(b.name));
  }).finally(() => { listing = null; }));

  let ws = null, shape = '', watching = false, busy = false;
  const send = (m) => { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); };
  /** Sends what is already known. Costs nothing. */
  const report = (force) => {
    const actions = actionsFor(bots), now = JSON.stringify(actions);
    if (force || now !== shape) { shape = now; send({ type: 'hello', info: { drops: false }, actions }); }
    send({ type: 'status', status: Object.fromEntries(bots.flatMap((b) => [[`@${pretty(b.name)}`, describe(b)], [`!${pretty(b.name)}`, running(b)]])) });
  };
  const failed = (e) => { console.error('PM2 stopped answering:', e.message); process.exit(1); };
  const update = () => refresh().then(() => report(), failed);

  const tell = async (to, words) => {
    const r = await fetch(`${HUB}/api/drop`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify({ to, text: words }) });
    if (!r.ok) throw new Error('The hub would not pass that on.');
  };
  const py = (bot, args, timeout) => new Promise((ok, no) => execFile(venv(bot), args, { cwd: bot.cwd, timeout, windowsHide: true, maxBuffer: 8 << 20 }, (e, out, err) => (e ? no(new Error((err || e.message).trim().split('\n').pop().slice(0, 300))) : ok(out.trim()))));
  const version = (bot) => py(bot, ['-c', 'import yt_dlp.version as v; print(v.__version__)'], 60000);
  let updating = false;
  const youtube = async (bot, to) => {
    let said;
    try {
      const was = await version(bot);
      await py(bot, ['-m', 'pip', 'install', '--upgrade', '--disable-pip-version-check', 'yt-dlp[default]'], 10 * 60000);
      const now = await version(bot);
      if (was === now) said = `${pretty(bot.name)} already has the newest YouTube support (${now}).`;
      else if (!running(bots.find((b) => b.name === bot.name) || {})) said = `YouTube support went from ${was} to ${now}. ${pretty(bot.name)} is not running, so I left it that way.`;
      else said = `YouTube support went from ${was} to ${now}. ${await act(`restart:${bot.name}`)}`;
    } catch (e) { said = `Updating YouTube support for ${pretty(bot.name)} failed: ${e.message}`; }
    finally { updating = false; }
    console.log(`${new Date().toISOString()} ${said}`);
    await tell(to, said).catch((e) => console.error(e.message));
    update();
  };

  const act = async (id, from) => {
    const [, what, name] = /^(restart|stop|start|log|youtube):(.+)$/.exec(id) || [];
    const bot = bots.find((b) => b.name === name);
    if (!bot) throw new Error('That bot is not here any more.');
    if (what === 'log') {
      const parts = [['Errors', tail(bot.err)], ['Output', bot.out === bot.err ? '' : tail(bot.out)]].filter(([, t]) => t);
      await tell(from, `${pretty(name)} log\n\n${parts.map(([k, t]) => `${k}:\n${t}`).join('\n\n') || 'It is empty.'}`);
      return 'The log is in your drops.';
    }
    if (what === 'youtube') {
      if (updating) throw new Error('Already updating.');
      updating = true; youtube(bot, from);
      return 'Updating. The result will land in your drops.';
    }
    if (what === 'stop') {
      await ask('stop', name);
      bots = bots.map((b) => (b.name === name ? { ...b, state: 'stopped' } : b));
      return `${pretty(name)} is stopped.`;
    }
    await ask('restart', name); // also starts one that is stopped
    // "Running" only counts if it is still standing a few seconds later.
    await zzz(4500);
    if (listing) await listing;
    const checked = Date.now();
    await refresh();
    const after = bots.find((b) => b.name === name);
    if (!after || !running(after) || checked - after.since < 4000) throw new Error(`${pretty(name)} started, then fell over. Check its log.`);
    return `${pretty(name)} is running.`;
  };

  const connect = () => {
    ws = new WebSocket(HUB.replace(/^http/, 'ws') + '/ws', { headers: { Authorization: `Bearer ${key}` } });
    let seen = Date.now();
    const alive = setInterval(() => { if (Date.now() - seen > 60000) ws.terminate(); }, 15000);
    ws.on('open', () => report(true));
    ws.on('ping', () => { seen = Date.now(); });
    ws.on('error', () => {});
    ws.on('close', (code) => {
      clearInterval(alive); watching = false;
      if (code === 4001) { console.error('Removed from the Warren. Run setup again to come back.'); setInterval(() => {}, 1e9); return; }
      setTimeout(connect, 3000);
    });
    ws.on('message', async (raw) => {
      seen = Date.now();
      const m = JSON.parse(raw);
      if (m.type === 'watch') { watching = m.on; if (watching) { report(); update(); } }
      if (m.type === 'drop') send({ type: 'ack', id: m.drop.id }); // bots have no use for drops
      if (m.type !== 'run') return;
      let ok = false, message = 'Still busy with the last one. Try again in a moment.';
      if (!busy) {
        busy = true;
        try { message = await act(m.action, m.from); ok = true; } catch (e) { message = e.message; }
        busy = false;
        console.log(`${new Date().toISOString()} ${m.fromName}: ${m.action}: ${message}`);
      }
      send({ type: 'result', id: m.id, ok, message });
      report();
    });
  };
  await refresh();
  connect();
  // PM2 announces starts, stops and crashes itself. A crash loop is gathered up so it cannot flood us.
  let soon = null;
  (await ask('launchBus')).on('process:event', (e) => {
    if (HIDDEN.includes(e.process?.name) || soon) return;
    soon = setTimeout(() => { soon = null; if (!busy) update(); }, 1500);
  });
  let ticks = 0;
  setInterval(() => {
    ticks++;
    if (watching ? ticks % 3 === 0 : ticks % 30 === 0) update(); // memory: every 30 s when looked at, else every 5 min
  }, 10000);
}

if (require.main === module) {
  const code = process.argv.find((a) => a.startsWith('--pair='))?.slice(7);
  (code ? pair(code) : main()).catch((e) => { console.error(e.message); process.exit(1); });
}
