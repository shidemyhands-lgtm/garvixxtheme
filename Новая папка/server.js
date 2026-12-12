// PEPEUPZ Battle — игровой сервер (без внешних зависимостей). Запуск: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8787;
const HTML_FILE = path.join(__dirname, 'index.html');
const ROUND_MS = 5500;          // длительность одного раунда (прокрутка + пауза)
const LEAD_MS = 7000;           // время до первого раунда после входа соперника
const REVEAL_AHEAD_MS = 8000;   // клиенту результат отдаётся заранее, чтобы успеть подготовиться
const lobbies = new Map();

const newId = () => crypto.randomBytes(6).toString('hex');
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = () => { let s = ''; for (let i = 0; i < 6; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)]; return s; };
const randomUnit = () => crypto.randomInt(1e9) / 1e9;

function pickIndex(items) {
  const total = items.reduce((s, it) => s + it.p, 0);
  let r = randomUnit() * total;
  for (let i = 0; i < items.length; i++) { r -= items[i].p; if (r <= 0) return i; }
  return items.length - 1;
}
const clean = (str, max) => String(str || '').replace(/[<>]/g, '').trim().slice(0, max);

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 3e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
  });
}
const getLobby = id => lobbies.get(String(id || '')) || null;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') return sendJson(res, 204, {});
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(HTML_FILE).pipe(res);
    }

    if (req.method === 'GET' && url.pathname === '/api/lobbies') {
      const list = [...lobbies.values()]
        .filter(l => l.visibility === 'public' && l.status === 'waiting')
        .sort((a, b) => b.created - a.created).slice(0, 50)
        .map(l => ({ id: l.id, nick: l.players[0].nick, cases: l.cases.map(c => c.t), cost: l.cost, created: l.created }));
      return sendJson(res, 200, { lobbies: list });
    }

    if (req.method === 'POST' && url.pathname === '/api/create') {
      const b = await readBody(req);
      const cases = Array.isArray(b.cases) ? b.cases.slice(0, 10).map(c => ({
        t: clean(c.t, 80), p: Math.max(0, Math.floor(Number(c.p) || 0)),
        items: (Array.isArray(c.items) ? c.items.slice(0, 500) : []).map(it => ({
          n: clean(it.n, 80), v: Number(it.v) || 0, p: Math.max(0, Number(it.p) || 0) }))
      })) : [];
      if (!cases.length || cases.some(c => !c.items.length || c.items.reduce((s, it) => s + it.p, 0) <= 0)) {
        return sendJson(res, 400, { error: 'Некорректные кейсы' });
      }
      const visibility = b.visibility === 'private' ? 'private' : 'public';
      const pid = newId();
      const lobby = {
        id: newId(), visibility, code: visibility === 'private' ? newCode() : null,
        cases, cost: cases.reduce((s, c) => s + c.p, 0), status: 'waiting',
        players: [{ pid, nick: clean(b.nick, 20) || 'Игрок' }], created: Date.now(), rolls: [], start: 0
      };
      lobbies.set(lobby.id, lobby);
      return sendJson(res, 200, { lobbyId: lobby.id, pid, code: lobby.code, cost: lobby.cost });
    }

    if (req.method === 'POST' && url.pathname === '/api/join') {
      const b = await readBody(req);
      let lobby = null;
      if (b.code) {
        const code = String(b.code).trim().toUpperCase();
        lobby = [...lobbies.values()].find(l => l.visibility === 'private' && l.code === code && l.status === 'waiting');
        if (!lobby) return sendJson(res, 404, { error: 'Комната с таким кодом не найдена' });
      } else {
        lobby = getLobby(b.id);
        if (!lobby || lobby.visibility !== 'public') return sendJson(res, 404, { error: 'Комната не найдена' });
      }
      if (lobby.status !== 'waiting' || lobby.players.length >= 2) return sendJson(res, 409, { error: 'Комната уже занята' });
      if (b.dry) return sendJson(res, 200, { lobbyId: lobby.id, cost: lobby.cost });
      const pid = newId();
      lobby.players.push({ pid, nick: clean(b.nick, 20) || 'Игрок' });
      lobby.status = 'playing';
      lobby.start = Date.now() + LEAD_MS;
      // Результаты всех раундов определяются сервером заранее — клиент их не может подменить
      lobby.cases.forEach((c, r) => {
        lobby.rolls.push({ idx: [pickIndex(c.items), pickIndex(c.items)], seed: crypto.randomInt(2 ** 31),
          startAt: lobby.start + r * ROUND_MS });
      });
      return sendJson(res, 200, { lobbyId: lobby.id, pid, cost: lobby.cost });
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      const lobby = getLobby(url.searchParams.get('id'));
      const pid = url.searchParams.get('pid');
      if (!lobby) return sendJson(res, 404, { error: 'Комната закрыта' });
      const you = lobby.players.findIndex(p => p.pid === pid);
      if (you < 0) return sendJson(res, 403, { error: 'Нет доступа' });
      const now = Date.now();
      const revealed = lobby.rolls
        .map((r, round) => ({ round, idx: r.idx, seed: r.seed, startAt: r.startAt }))
        .filter(r => now >= r.startAt - REVEAL_AHEAD_MS);
      if (lobby.status === 'playing' && now > lobby.start + lobby.cases.length * ROUND_MS + 2000) lobby.status = 'done';
      return sendJson(res, 200, {
        now, status: lobby.status, you, visibility: lobby.visibility,
        code: you === 0 ? lobby.code : null, cost: lobby.cost,
        cases: lobby.cases.map(c => ({ t: c.t, p: c.p, items: c.items })),
        players: [0, 1].map(i => (lobby.players[i] ? lobby.players[i].nick : null)),
        revealed
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/cancel') {
      const b = await readBody(req);
      const lobby = getLobby(b.id);
      if (lobby && lobby.status === 'waiting' && lobby.players[0].pid === b.pid) lobbies.delete(lobby.id);
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    sendJson(res, 400, { error: 'Ошибка запроса' });
  }
});

setInterval(() => {
  const now = Date.now();
  for (const [id, l] of lobbies) {
    const age = now - l.created;
    if ((l.status === 'waiting' && age > 2 * 3600e3) || (l.status !== 'waiting' && age > 2 * 3600e3)) lobbies.delete(id);
  }
}, 60e3).unref();

if (require.main === module) server.listen(PORT, () => console.log(`PEPEUPZ Battle: http://localhost:${PORT}`));
module.exports = { server, lobbies };
