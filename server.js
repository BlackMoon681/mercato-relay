// Passes messages between the players of a room. Knows nothing about the game. No dependencies: node server.js
const http = require('http'), crypto = require('crypto');
const PORT = process.env.PORT || 8787, MAX = 1 << 20, KEEP_MS = 10 * 60 * 1000, MAX_ROOMS = 500;
const rooms = new Map();
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ';

function frame(op, data) {
  const n = data.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | op, n]);
  else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, data]);
}
const send = (seat, msg) => { if (seat && seat.sock) seat.sock.write(frame(1, Buffer.from(JSON.stringify(msg)))); };
const people = room => room.seats.map(s => ({ name: s.name, online: !!s.sock }));
const announce = room => room.seats.forEach(s => send(s, { t: 'people', people: people(room) }));

function handle(sock, m) {
  const fail = why => sock.write(frame(1, Buffer.from(JSON.stringify({ t: 'error', why }))));
  const enter = (room, seat) => {
    const s = room.seats[seat];
    if (s.sock && s.sock !== sock) s.sock.destroy();
    s.sock = sock; sock.room = room; sock.seat = seat; room.emptySince = 0;
    send(s, { t: 'room', code: room.code, seat, key: s.key, public: room.game !== null });
    announce(room);
  };
  const name = String(m.name || '').trim().slice(0, 18) || 'Club';
  const newSeat = () => ({ name, key: crypto.randomBytes(16).toString('hex'), sock: null });
  if (!sock.room) {
    if (m.t === 'quick') {
      // somebody of the same game waiting in an open room, else a new open room
      const open = [...rooms.values()].find(r => r.game === String(m.game || '') && !r.locked && r.seats.length < r.max && r.seats[0].sock);
      if (open) { open.seats.push(newSeat()); return enter(open, open.seats.length - 1); }
    }
    if (m.t === 'create' || m.t === 'quick') {
      if (rooms.size >= MAX_ROOMS) return fail('The server is full');
      let code;
      do code = Array.from({ length: 5 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join(''); while (rooms.has(code));
      const max = Math.min(12, Math.max(2, Number(m.max) || 4));
      const room = { code, seats: [newSeat()], locked: false, emptySince: 0, max, game: m.t === 'quick' ? String(m.game || '') : null };
      rooms.set(code, room);
      return enter(room, 0);
    }
    const room = rooms.get(String(m.code || '').toUpperCase());
    if (!room) return fail('No room with this code');
    if (m.t === 'join') {
      if (room.locked) return fail('This game has already started');
      if (room.seats.length >= room.max) return fail('This room is full');
      room.seats.push(newSeat());
      return enter(room, room.seats.length - 1);
    }
    if (m.t === 'resume') {
      const seat = room.seats.findIndex(s => s.key === m.key);
      return seat < 0 ? fail('This seat is not yours') : enter(room, seat);
    }
    return fail('Join a room first');
  }
  const { room, seat } = sock;
  if (m.t === 'lock' && seat === 0) room.locked = true;
  else if (m.t === 'to' && seat === 0) send(room.seats[m.seat], { t: 'data', data: m.data });
  else if (m.t === 'act') send(room.seats[0], { t: 'act', seat, data: m.data });
}

// Error and performance reports from the game (POST /report), and a small private page to read them (GET /reports?key=...).
const fs = require('fs'), path = require('path');
const REPORTS = process.env.REPORTS_FILE || path.join(__dirname, 'reports.jsonl');
const REPORTS_KEY = process.env.REPORTS_KEY || 'change-me';
const recent = new Map();  // ip -> [times], at most 30 reports a minute each
function allowed(ip) {
  const now = Date.now(), list = (recent.get(ip) || []).filter(t => now - t < 60000);
  list.push(now); recent.set(ip, list);
  return list.length <= 30;
}
function readReports(limit) {
  if (!fs.existsSync(REPORTS)) return [];
  const lines = fs.readFileSync(REPORTS, 'utf8').trim().split('\n').filter(Boolean);
  return lines.slice(-limit).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
}
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function page(list) {
  const errors = list.filter(r => r.kind === 'error'), perf = list.filter(r => r.kind === 'perf');
  const groups = {};
  for (const e of errors) { const k = (e.message || '') + ' @ ' + (e.where || ''); (groups[k] = groups[k] || { n: 0, last: e }).n++; }
  const fps = perf.map(p => p.fps_avg).filter(x => x > 0), slow = perf.reduce((a, p) => a + (p.slow_frames || 0), 0);
  const avg = fps.length ? (fps.reduce((a, b) => a + b, 0) / fps.length).toFixed(1) : '-';
  const rows = Object.entries(groups).sort((a, b) => b[1].n - a[1].n).map(([k, g]) =>
    `<tr><td>${g.n}</td><td>${esc(k)}</td><td>${esc(g.last.version)}</td><td>${esc(g.last.platform)}</td><td>${esc(g.last.at)}</td></tr>`).join('');
  const prow = perf.slice(0, 40).map(p => `<tr><td>${esc(p.at)}</td><td>${esc(p.version)}</td><td>${esc(p.platform)}</td><td>${p.fps_avg}</td><td>${p.fps_min}</td><td>${p.frame_ms_max}</td><td>${p.slow_frames}</td><td>${p.mem_mb}</td><td>${esc(p.screen)}</td></tr>`).join('');
  return `<!DOCTYPE html><meta charset=utf-8><title>Mercato reports</title><style>body{background:#0A0E17;color:#F4F7FF;font:14px system-ui;margin:24px}table{border-collapse:collapse;width:100%;margin:12px 0 28px}td,th{border-bottom:1px solid #2A3552;padding:6px 8px;text-align:left}th{color:#8D99B8}h1,h2{font-weight:700}b{color:#C8FF3D}</style>
<h1>Mercato reports</h1><p>Errors: <b>${errors.length}</b> in ${Object.keys(groups).length} kinds · Average FPS: <b>${avg}</b> · Slow frames: <b>${slow}</b> · Last ${list.length} reports</p>
<h2>Errors, most frequent first</h2><table><tr><th>Count</th><th>Error</th><th>Version</th><th>Platform</th><th>Last seen</th></tr>${rows || '<tr><td colspan=5>None</td></tr>'}</table>
<h2>Performance</h2><table><tr><th>When</th><th>Version</th><th>Platform</th><th>FPS avg</th><th>FPS min</th><th>Worst frame ms</th><th>Slow frames</th><th>Memory MB</th><th>Screen</th></tr>${prow}</table>`;
}
const server = http.createServer((q, r) => {
  const url = new URL(q.url, 'http://x');
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS' };
  if (q.method === 'OPTIONS') { r.writeHead(204, cors); return r.end(); }
  if (q.method === 'POST' && url.pathname === '/report') {
    let body = '';
    q.on('data', d => { body += d; if (body.length > 64 * 1024) q.destroy(); });
    q.on('end', () => {
      if (!allowed(q.socket.remoteAddress)) { r.writeHead(429, cors); return r.end(); }
      try {
        const list = [].concat(JSON.parse(body)).slice(0, 50);
        const at = new Date().toISOString();
        fs.appendFileSync(REPORTS, list.map(x => JSON.stringify({ ...x, at })).join('\n') + '\n');
        r.writeHead(204, cors); r.end();
      } catch { r.writeHead(400, cors); r.end(); }
    });
    return;
  }
  if (url.pathname === '/reports') {
    if (url.searchParams.get('key') !== REPORTS_KEY) { r.writeHead(403); return r.end('Forbidden'); }
    const list = readReports(2000);
    if (url.searchParams.get('format') === 'json') { r.writeHead(200, { 'Content-Type': 'application/json' }); return r.end(JSON.stringify(list)); }
    r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return r.end(page(list));
  }
  r.writeHead(200, cors); r.end('Mercato relay');
});
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) return sock.destroy();
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
    crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
  let buf = Buffer.alloc(0), parts = [], size = 0;
  sock.alive = true; sock.setNoDelay(true);
  const beat = setInterval(() => { if (!sock.alive) return sock.destroy(); sock.alive = false; sock.write(frame(9, Buffer.alloc(0))); }, 20000);
  sock.on('error', () => {});
  sock.on('close', () => {
    clearInterval(beat);
    const { room, seat } = sock;
    if (!room || room.seats[seat].sock !== sock) return;
    room.seats[seat].sock = null;
    if (room.seats.every(s => !s.sock)) room.emptySince = Date.now();
    announce(room);
  });
  sock.on('data', d => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const op = buf[0] & 15, fin = buf[0] & 128;
      let n = buf[1] & 127, at = 2;
      if (!(buf[1] & 128)) return sock.destroy();
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); at = 4; }
      else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); at = 10; }
      if (n + size > MAX) return sock.destroy();
      if (buf.length < at + 4 + n) return;
      const mask = buf.subarray(at, at + 4), body = Buffer.from(buf.subarray(at + 4, at + 4 + n));
      for (let i = 0; i < n; i++) body[i] ^= mask[i & 3];
      buf = buf.subarray(at + 4 + n);
      sock.alive = true;
      if (op === 8) { sock.end(frame(8, body.subarray(0, 2))); return; }
      if (op === 9) { sock.write(frame(10, body)); continue; }
      if (op > 2) continue;
      parts.push(body); size += n;
      if (!fin) continue;
      const text = Buffer.concat(parts).toString(); parts = []; size = 0;
      let m; try { m = JSON.parse(text); } catch { return sock.destroy(); }
      if (m && typeof m === 'object') handle(sock, m);
    }
  });
});
setInterval(() => { for (const [c, r] of rooms) if (r.emptySince && Date.now() - r.emptySince > KEEP_MS) rooms.delete(c); }, 60000);
server.listen(PORT, () => console.log('relay on ' + PORT));
