'use strict';
// Everything the hub remembers: devices, drops (texts and files) and the activity log.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newId = () => crypto.randomBytes(9).toString('base64url');
const newKey = () => crypto.randomBytes(32).toString('base64url');

// No 0/O/1/I/L, so a code can be read off a screen and typed on a phone.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const newCode = () => {
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return s.slice(0, 4) + '-' + s.slice(4);
};
const cleanCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

const MAX_DROPS = 500;
const MAX_LOG_READ = 256 * 1024;

class Store {
  constructor(dir) {
    this.dir = dir;
    this.files = path.join(dir, 'files');
    this.stateFile = path.join(dir, 'state.json');
    this.logFile = path.join(dir, 'tracks.jsonl');
    this.ownerCodeFile = path.join(dir, 'owner-code.json');
    fs.mkdirSync(this.files, { recursive: true });
    // A damaged state file must stop the hub, not silently reset every device key.
    this.state = fs.existsSync(this.stateFile)
      ? JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      : { devices: [], drops: [] };
    this.timer = null;
  }

  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 200);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const tmp = this.stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1));
    fs.renameSync(tmp, this.stateFile);
  }

  // ---- devices
  device(id) { return this.state.devices.find((d) => d.id === id); }
  byKey(key) {
    if (!key) return undefined;
    const h = hash(key);
    return this.state.devices.find((d) => d.keyHash === h);
  }
  hasOwner() { return this.state.devices.some((d) => d.role === 'owner'); }
  addDevice({ name, kind, role }) {
    const key = newKey();
    const device = { id: newId(), name, kind, role, keyHash: hash(key), added: Date.now(), lastSeen: Date.now(), actions: [] };
    this.state.devices.push(device);
    this.flush();
    return { device, key };
  }
  removeDevice(id) {
    this.state.devices = this.state.devices.filter((d) => d.id !== id);
    this.flush();
  }

  // ---- the owner code, made by whoever can already read the hub's own folder
  makeOwnerCode(role = 'owner') {
    const code = newCode();
    fs.writeFileSync(this.ownerCodeFile, JSON.stringify({ role, hash: hash(cleanCode(code)), expires: Date.now() + 15 * 60e3 }));
    return code;
  }
  useOwnerCode(code, check = () => {}) {
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(this.ownerCodeFile, 'utf8'));
      if (saved.expires < Date.now() || saved.hash !== hash(cleanCode(code))) return false;
    } catch { return false; }
    const role = saved.role || 'owner';
    check(role); // may refuse, which leaves the code unused
    fs.unlinkSync(this.ownerCodeFile);
    return role;
  }

  // ---- drops
  addDrop(drop) {
    const d = { id: newId(), at: Date.now(), delivered: [], ...drop };
    this.state.drops.push(d);
    while (this.state.drops.length > MAX_DROPS) this.removeDrop(this.state.drops[0].id);
    this.save();
    return d;
  }
  drop(id) { return this.state.drops.find((d) => d.id === id); }
  removeDrop(id) {
    const d = this.drop(id);
    if (!d) return;
    this.state.drops = this.state.drops.filter((x) => x !== d);
    if (d.file) fs.rm(this.filePath(d.id), { force: true }, () => {});
    this.save();
  }
  filePath(id) { return path.join(this.files, id); }
  expireDrops(days) {
    const cutoff = Date.now() - days * 864e5;
    for (const d of [...this.state.drops]) if (d.at < cutoff) this.removeDrop(d.id);
  }

  // ---- tracks (activity log)
  track(entry) {
    fs.appendFile(this.logFile, JSON.stringify({ at: Date.now(), ...entry }) + '\n', () => {});
  }
  tracks(limit = 200) {
    let fd;
    try { fd = fs.openSync(this.logFile, 'r'); } catch { return []; }
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, MAX_LOG_READ);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8').split('\n').slice(size > len ? 1 : 0)
        .flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })
        .slice(-limit).reverse();
    } finally { fs.closeSync(fd); }
  }
}

module.exports = { Store, newId, newCode, cleanCode, hash };
