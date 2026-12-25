'use strict';
// Bingo rules. No networking in here, so it is easy to test.
const { randomInt, randomBytes } = require('crypto');

const FREE = 12; // middle square
const AWAY_MS = 20000;
const HOST_AWAY_MS = 30000;
const CHAT_MS = 5 * 60 * 1000; // messages vanish after this
const MAX_PLAYERS = 50;
const SPEEDS = [0, 3, 5, 10, 20, 30]; // seconds between numbers; 0 = the caller taps

const LINES = [];
for (let i = 0; i < 5; i++) {
  LINES.push([0, 1, 2, 3, 4].map(c => i * 5 + c));
  LINES.push([0, 1, 2, 3, 4].map(r => r * 5 + i));
}
LINES.push([0, 6, 12, 18, 24], [4, 8, 12, 16, 20]);

class GameError extends Error {}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const upTo = n => Array.from({ length: n }, (_, i) => i + 1);
const PICTURES = 45; // names and drawings are in public/index.html

// Pictures: any 24 of them. Numbers: 25 squares, row by row; columns hold 1-15, 16-30, 31-45, 46-60, 61-75.
function makeCard(game = 'numbers') {
  if (game === 'pictures') {
    const pics = shuffle(upTo(PICTURES)).slice(0, 25);
    pics[FREE] = 0;
    return pics;
  }
  const cols = [0, 1, 2, 3, 4].map(c =>
    shuffle(Array.from({ length: 15 }, (_, i) => c * 15 + i + 1)).slice(0, 5));
  const card = [];
  for (let r = 0; r < 5; r++) for (let c = 0; c < 5; c++) card.push(cols[c][r]);
  card[FREE] = 0;
  return card;
}

function hasWon(card, numbers, pattern) {
  const got = new Set(numbers);
  const ok = i => i === FREE || got.has(card[i]);
  if (pattern === 'full') return card.every((_, i) => ok(i));
  return LINES.some(l => l.every(ok));
}

// True when one more number would win.
function oneToGo(card, numbers, pattern) {
  const got = new Set(numbers);
  const missing = squares => squares.filter(i => i !== FREE && !got.has(card[i])).length;
  if (pattern === 'full') return missing(card.map((_, i) => i)) === 1;
  return !hasWon(card, numbers, pattern) && LINES.some(l => missing(l) === 1);
}

const FORFEITS = [
  'The winner chooses who makes the next cup of tea.',
  'Everyone else sings one line of Jingle Bells.',
  'The winner gets first pick of the chocolates.',
  'The person who won least tells a cracker joke.',
  'Everyone does their best Santa laugh. Ho ho ho!',
  'The winner chooses the next thing on TV.',
  'Everyone else gives the winner a round of applause.',
  'The caller does their best reindeer impression.',
  'Everyone says the best present they ever had.',
  'The winner chooses who does the washing up.',
  'Paper hats on, everyone!',
  'The winner makes a speech. Ten seconds at most!',
];

const cleanName = n => String(n == null ? '' : n).replace(/\s+/g, ' ').trim().slice(0, 16);

class Room {
  constructor(code, now = Date.now()) {
    Object.assign(this, {
      code, v: 1, round: 0, phase: 'lobby', game: 'numbers', pattern: 'line', chosen: 'line', speed: 0,
      called: [], bag: [], players: [], hostId: null, winners: [], nextAt: 0, usedAt: now,
      chat: [], chatId: 0, forfeit: '',
    });
  }

  player(id) {
    const p = this.players.find(x => x.id === id);
    if (!p) throw new GameError('Please join the game again.');
    return p;
  }

  join(name, now = Date.now()) {
    name = cleanName(name);
    if (!name) throw new GameError('Please type your name.');
    this.usedAt = now;
    const same = this.players.find(p => p.name.toLowerCase() === name.toLowerCase());
    if (same) {
      // Same name and that person has dropped off: give them their card back.
      if (now - same.seen > AWAY_MS) { same.seen = now; return same; }
      throw new GameError(`Someone called ${same.name} is already playing. Please add your last initial.`);
    }
    if (this.players.length >= MAX_PLAYERS) throw new GameError('This game is full.');
    const p = { id: randomBytes(12).toString('hex'), name, card: makeCard(this.game), marks: [], seen: now, wins: 0 };
    // Someone arriving late should not win the moment they sit down.
    for (let i = 0; i < 300 && hasWon(p.card, this.called, this.pattern); i++) p.card = makeCard(this.game);
    this.players.push(p);
    if (!this.hostId) this.hostId = p.id;
    this.v++;
    return p;
  }

  start(now) {
    this.round++;
    this.phase = 'playing';
    this.pattern = this.chosen; // undo "keep going for the whole card"
    this.called = [];
    this.winners = [];
    this.bag = shuffle(upTo(this.game === 'pictures' ? PICTURES : 75));
    for (const p of this.players) { p.card = makeCard(this.game); p.marks = []; }
    this.nextAt = now + 5000;
  }

  callNext(now) {
    if (this.phase !== 'playing' || !this.bag.length) return;
    this.called.push(this.bag.pop());
    this.nextAt = now + this.speed * 1000;
    this.v++;
  }

  tick(now = Date.now()) {
    if (this.phase === 'playing' && this.speed && now >= this.nextAt) this.callNext(now);
  }

  act(id, a, now = Date.now()) {
    const p = this.player(id);
    p.seen = this.usedAt = now;
    switch (a.type) {
      case 'mark':
        // "round" stops a slow tap from landing on the next game's card.
        if (a.round === this.round && p.card.includes(a.n) && this.called.includes(a.n) && !p.marks.includes(a.n)) {
          p.marks.push(a.n);
        }
        break;
      case 'say': {
        const text = String(a.text == null ? '' : a.text).replace(/\s+/g, ' ').trim().slice(0, 80);
        if (!text || now - (p.saidAt || -1e9) < 400) break;
        p.saidAt = now;
        this.chat = [...this.chat.slice(-29), { id: ++this.chatId, name: p.name, text, at: now }];
        break;
      }
      case 'bingo': {
        if (this.phase !== 'playing' || a.round !== this.round) break;
        if (!hasWon(p.card, p.marks, this.pattern)) throw new GameError('Not quite yet. Keep going!');
        // Anyone else who had it too shares the win, even if they were slower to tap.
        const others = this.players.filter(x => x !== p && hasWon(x.card, this.called, this.pattern));
        this.winners = [p, ...others].map(x => x.name);
        for (const x of [p, ...others]) x.wins++;
        this.forfeit = FORFEITS[randomInt(FORFEITS.length)];
        this.phase = 'won';
        break;
      }
      case 'takeover': {
        const host = this.players.find(x => x.id === this.hostId);
        if (host && now - host.seen <= HOST_AWAY_MS) throw new GameError(`${host.name} is still calling.`);
        this.hostId = p.id;
        break;
      }
      default:
        if (p.id !== this.hostId) throw new GameError('Only the caller can do that.');
        this.hostAct(a, now);
    }
    this.v++;
  }

  hostAct(a, now) {
    switch (a.type) {
      case 'start':
        if (a.round !== this.round) break;
        if (['numbers', 'pictures'].includes(a.game)) this.game = a.game;
        this.start(now);
        break;
      case 'next':
        // "count" makes a double tap call one number, not two.
        if (a.count === this.called.length) this.callNext(now);
        break;
      case 'continue':
        if (this.phase === 'won' && this.pattern === 'line') {
          this.pattern = 'full';
          this.phase = 'playing';
          this.winners = [];
          this.nextAt = now + 5000;
        }
        break;
      case 'game':
        if (this.phase !== 'lobby') throw new GameError('Please finish this game first.');
        if (['numbers', 'pictures'].includes(a.value)) this.game = a.value;
        break;
      case 'pattern':
        if (this.phase === 'playing') throw new GameError('Please finish this game first.');
        if (['line', 'full'].includes(a.value)) this.pattern = this.chosen = a.value;
        break;
      case 'speed':
        if (SPEEDS.includes(a.value)) { this.speed = a.value; this.nextAt = now + a.value * 1000; }
        break;
      default:
        throw new GameError('Unknown action.');
    }
  }

  view(id, now = Date.now()) {
    const me = this.player(id);
    me.seen = this.usedAt = now;
    const host = this.players.find(p => p.id === this.hostId);
    return {
      code: this.code, v: this.v, round: this.round, phase: this.phase, game: this.game, pattern: this.pattern,
      speed: this.speed, called: this.called, winners: this.winners, forfeit: this.forfeit,
      host: host.name, isHost: me === host, hostAway: now - host.seen > HOST_AWAY_MS,
      me: { name: me.name, card: me.card, marks: me.marks },
      chat: this.chat.filter(m => now - m.at < CHAT_MS).map(({ id, name, text }) => ({ id, name, text })),
      players: this.players.map(p => ({
        name: p.name,
        away: now - p.seen > AWAY_MS,
        wins: p.wins,
        close: this.phase === 'playing' && oneToGo(p.card, this.called, this.pattern),
        looking: this.called.some(n => p.card.includes(n) && !p.marks.includes(n)),
      })),
    };
  }
}

module.exports = { Room, GameError, makeCard, hasWon, oneToGo, FREE };
