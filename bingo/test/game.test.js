'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Room, makeCard, hasWon, oneToGo } = require('../game');
const { createServer } = require('../server');

test('cards have the right numbers in each column', () => {
  for (let k = 0; k < 200; k++) {
    const card = makeCard();
    assert.equal(new Set(card).size, 25);
    card.forEach((n, i) => {
      if (i === 12) return assert.equal(n, 0);
      assert.equal(Math.floor((n - 1) / 15), i % 5);
    });
  }
});

test('lines, diagonals and full cards win', () => {
  const card = makeCard();
  assert.ok(!hasWon(card, [], 'line'));
  assert.ok(hasWon(card, card.slice(0, 5), 'line'));
  assert.ok(hasWon(card, [0, 6, 18, 24].map(i => card[i]), 'line'));
  assert.ok(!hasWon(card, card.slice(0, 4), 'line'));
  assert.ok(!hasWon(card, card.slice(0, 24), 'full'));
  assert.ok(hasWon(card, card, 'full'));
});

test('spots who needs one more number', () => {
  const card = makeCard();
  assert.ok(!oneToGo(card, card.slice(0, 3), 'line'));
  assert.ok(oneToGo(card, card.slice(0, 4), 'line'));
  assert.ok(!oneToGo(card, card.slice(0, 5), 'line'));
  assert.ok(oneToGo(card, card.slice(0, 24), 'full'));
  assert.ok(!oneToGo(card, card, 'full'));
});

test('picture bingo plays with 45 pictures, and can switch back', () => {
  const { r, a, b } = game();
  r.phase = 'won';
  r.act(a.id, { type: 'start', round: 1, game: 'pictures' }, 0);
  for (const p of [a, b, r.join('Late', 0)]) {
    assert.equal(new Set(p.card).size, 25);
    assert.equal(p.card[12], 0);
    assert.ok(p.card.every(n => n >= 0 && n <= 45));
  }
  for (let i = 0; i < 60; i++) r.act(a.id, { type: 'next', count: i }, 0);
  assert.equal(new Set(r.called).size, 45);
  assert.ok(hasWon(a.card, r.called, 'full'));
  r.act(a.id, { type: 'start', round: 2, game: 'numbers' }, 0);
  assert.equal(r.bag.length, 75);
});

function game() {
  const r = new Room('1234', 0);
  const a = r.join('Ann', 0), b = r.join('Bob', 0);
  r.act(a.id, { type: 'start', round: 0 }, 0);
  return { r, a, b };
}

test('a double tap calls one number, and only the caller can call', () => {
  const { r, a, b } = game();
  r.act(a.id, { type: 'next', count: 0 }, 0);
  r.act(a.id, { type: 'next', count: 0 }, 0);
  assert.equal(r.called.length, 1);
  assert.throws(() => r.act(b.id, { type: 'next', count: 1 }, 0), /caller/);
});

test('cannot mark uncalled numbers or claim early; ties are shared', () => {
  const { r, a, b } = game();
  b.card = a.card.slice();
  r.act(a.id, { type: 'mark', n: a.card[0], round: 1 }, 0);
  assert.equal(a.marks.length, 0);
  assert.throws(() => r.act(a.id, { type: 'bingo', round: 1 }, 0), /Not quite/);
  r.called = a.card.slice(0, 5);
  for (const n of r.called) r.act(a.id, { type: 'mark', n, round: 1 }, 0);
  r.act(a.id, { type: 'bingo', round: 1 }, 0);
  assert.deepEqual(r.winners, ['Ann', 'Bob']); // Bob had not tapped yet
  assert.deepEqual([a.wins, b.wins], [1, 1]);
  assert.ok(r.view(a.id, 0).forfeit);
  r.act(a.id, { type: 'continue' }, 0);
  assert.equal(r.phase, 'playing');
  assert.equal(r.pattern, 'full');
  r.act(a.id, { type: 'start', round: 1 }, 0);
  assert.equal(r.pattern, 'line');
});

test('numbers call themselves when a speed is set, and stop on a win', () => {
  const { r, a } = game();
  r.act(a.id, { type: 'speed', value: 10 }, 0);
  r.tick(9000); assert.equal(r.called.length, 0);
  r.tick(10000); r.tick(10500); assert.equal(r.called.length, 1);
  r.phase = 'won'; r.tick(99999); assert.equal(r.called.length, 1);
});

test('chat is trimmed, limited and vanishes', () => {
  const { r, a, b } = game();
  r.act(b.id, { type: 'say', text: '  hello   there ' + 'x'.repeat(200) }, 1000);
  r.act(b.id, { type: 'say', text: 'too fast' }, 1100);
  r.act(a.id, { type: 'say', text: '   ' }, 1000);
  const seen = r.view(a.id, 2000).chat;
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, 'Bob');
  assert.equal(seen[0].text.length, 80);
  assert.ok(seen[0].text.startsWith('hello there'));
  for (let i = 1; i < 50; i++) r.act(b.id, { type: 'say', text: 'm' + i }, 2000 + i * 500);
  assert.equal(r.chat.length, 30);
  assert.equal(r.view(a.id, 400000).chat.length, 0);
});

test('a dropped player gets their card back; the calling can be taken over', () => {
  const { r, a, b } = game();
  assert.throws(() => r.join('ann', 1000), /already playing/);
  assert.throws(() => r.act(b.id, { type: 'takeover' }, 1000), /still calling/);
  r.act(b.id, { type: 'takeover' }, 40000);
  assert.equal(r.hostId, b.id);
  assert.equal(r.join('ann', 40000), a);
});

test('the web server plays a game and never shows other players\' secrets', async () => {
  const server = createServer();
  await new Promise(r => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const post = async (p, b) => {
    const r = await fetch(url + p, { method: 'POST', body: JSON.stringify(b) });
    return { status: r.status, ...(await r.json()) };
  };
  try {
    const a = await post('/api/new', { name: 'Ann' });
    const b = await post('/api/join', { name: 'Bob', code: a.state.code });
    assert.ok(!JSON.stringify(b.state).includes(a.id));
    await post('/api/act', { type: 'start', round: 0, id: a.id, code: a.state.code });
    const n = await post('/api/act', { type: 'next', count: 0, id: a.id, code: a.state.code });
    const v = await post('/api/state', { id: b.id, code: a.state.code });
    assert.deepEqual(v.state.called, n.state.called);
    const gone = await post('/api/state', { id: 'x', code: '0000' });
    assert.equal(gone.status, 400); assert.equal(gone.gone, true);
    assert.equal((await post('/api/join', null)).status, 404);
  } finally { server.closeAllConnections(); server.close(); }
});
