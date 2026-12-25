'use strict';
// Small web server for the game. No packages to install: `node server.js`.
// Games live in memory, so restarting the server ends any game in progress.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomInt } = require('crypto');
const { Room, GameError } = require('./game');

const PAGE = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const FONT = fs.readFileSync(path.join(__dirname, 'public', 'nunito.woff2'));
const IDLE_MS = 6 * 60 * 60 * 1000;
const MAX_ROOMS = 500;

function createServer() {
  const rooms = new Map();

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      if (now - room.usedAt > IDLE_MS) rooms.delete(code);
      // If every phone is asleep, wait for people to come back.
      else if (room.players.some(p => now - p.seen < 15000)) room.tick(now);
    }
  }, 500);
  timer.unref();

  function newRoom() {
    if (rooms.size >= MAX_ROOMS) throw new GameError('Too many games are running. Please try later.');
    let code;
    do code = String(randomInt(1000, 10000)); while (rooms.has(code));
    return new Room(code);
  }

  function find(code) {
    const room = rooms.get(String(code));
    if (!room) throw new GameError('We could not find that game. Please check the number.');
    return room;
  }

  function handle(route, b) {
    if (route === '/api/new') {
      const room = newRoom();
      const p = room.join(b.name);
      rooms.set(room.code, room);
      return { id: p.id, state: room.view(p.id) };
    }
    const room = find(b.code);
    if (route === '/api/join') {
      const p = room.join(b.name);
      return { id: p.id, state: room.view(p.id) };
    }
    if (route === '/api/act') room.act(b.id, b);
    else if (route !== '/api/state') return null;
    return { state: room.view(b.id) };
  }

  const server = http.createServer((req, res) => {
    const send = (status, type, body) => {
      res.writeHead(status, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
    };
    const json = (status, o) => send(status, 'application/json', JSON.stringify(o));
    const route = req.url.split('?')[0];

    if (req.method === 'GET') {
      if (route === '/') return send(200, 'text/html; charset=utf-8', PAGE);
      if (route === '/nunito.woff2') {
        res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'public, max-age=31536000' });
        return res.end(FONT);
      }
      if (route === '/healthz') return send(200, 'text/plain', 'ok');
      return send(404, 'text/plain', 'Not found');
    }
    if (req.method !== 'POST') return send(405, 'text/plain', 'Not allowed');

    let body = '';
    req.on('data', d => {
      body += d;
      if (body.length > 2000) req.destroy();
    });
    req.on('end', () => {
      try {
        const b = JSON.parse(body);
        const out = b && typeof b === 'object' ? handle(route, b) : null;
        if (out) json(200, out);
        else json(404, { error: 'Not found' });
      } catch (e) {
        if (e instanceof GameError) return json(400, { error: e.message, gone: !rooms.has(String(safeCode(body))) });
        if (e instanceof SyntaxError) return json(400, { error: 'Bad request' });
        console.error(e);
        json(500, { error: 'Something went wrong. Please try again.' });
      }
    });
  });
  server.on('close', () => clearInterval(timer));
  return server;
}

function safeCode(body) {
  try { return JSON.parse(body).code; } catch { return ''; }
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  createServer().listen(port, () => {
    console.log(`Bingo is ready: http://localhost:${port}`);
    for (const list of Object.values(require('os').networkInterfaces())) {
      for (const a of list) {
        if (a.family === 'IPv4' && !a.internal) console.log(`Others on your Wi-Fi: http://${a.address}:${port}`);
      }
    }
  });
}

module.exports = { createServer };
