// A public relay can drop a room's retained save. That is not the player's fault and
// must not be a dead end: say what this device still holds, keep asking, and let the
// player put their own confirmed copy back into the room they own.
const test = require('node:test');
const assert = require('node:assert/strict');
const {launch, live, RULES, now, mockTime, settle, publications} = require('../test-support/war-room.cjs');

const home = 'https://example.test/game/',
  room = 'war-bf307835e1ca',
  link = home + '?room=' + room + '&rules=' + RULES + '&via=mqtt&relay=emqx&rev=69',
  cacheKey = 'eot-live-state:' + room + ':' + RULES + '|mqtt|emqx';
const text = el => String(typeof el === 'string' ? el : (el?.innerHTML ?? ''))
  .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
// The v8 campaign this device confirmed at revision 69.
const make = launch({url: home, timers: {setTimeout() {}, setInterval() {}}}).game;
function board(rev = 69) {
  const s = make.newGame(now);
  s.rev = rev; s.t = now; s.phase = 'active'; s.owner = 'Solo';
  s.players = {
    Solo: {team: 'dawn', role: 'leader', account: 'a'.repeat(64), salt: '5'.repeat(32), cp: 20, cd: 0, title: ''},
    Rival: {team: 'reich', role: 'leader', account: 'b'.repeat(64), salt: 'e'.repeat(32), cp: 20, cd: 0, title: ''}
  };
  return s;
}
function returning() {
  return new Map([
    ['eot-last-room:v1:/game', new URL(link).search],
    [cacheKey, JSON.stringify(board(69))]
  ]);
}
// Answer every probe the way a reachable broker does: CONNACK, SUBACK, echo our own
// sync request. A forgetful broker then says nothing; a holding one returns its save.
function relay(rev = null) {
  const asked = new Set();
  return async (tab, rounds = 1) => {
    for (let r = 0; r < rounds; r++) {
      for (const s of tab.sockets) {
        if (s.readyState === 0) s.subscribe();
        const req = publications(s).find(p => p.data.type === 'req');
        if (req && !asked.has(s)) {
          asked.add(s);
          s.message('sync', req.data);
          if (rev) s.message('state', board(rev));
        }
      }
      await settle(2);
    }
  };
}
const forgetting = () => relay(null);
const button = html => html.match(/data-act="republish"[^>]*>/)?.[0] ?? '';

test('an empty relay is reported as a missing save, with the copy this device still holds', async t => {
  mockTime(t);
  const tab = launch({storage: returning(), url: link, script: live(['mode'])});
  const answer = forgetting();
  for (let i = 0; i < 30; i++) { await answer(tab); t.mock.timers.tick(300); }

  const banner = text(tab.$('#panel'));
  assert.match(banner, /save is no longer stored on the relay/i, 'the room is named as the problem');
  assert.match(banner, /still holds revision #69/i, 'the held revision is named');
  assert.match(banner, /nothing was lost/i, 'the player is told their progress survives');
  assert.doesNotMatch(banner, /Check your group’s Room invite/, 'a forgotten save is not blamed on the invite');
  assert.doesNotMatch(text(tab.$('#me')), /Syncing…/, 'the room pill does not promise a sync that cannot finish');
  assert.match(text(tab.$('#me')), /Save missing · #69 here/);
});

test('the waiting screen keeps asking on its own instead of freezing on one empty answer', async t => {
  mockTime(t);
  const tab = launch({storage: returning(), url: link, script: live(['mode'])});
  const answer = forgetting();
  for (let i = 0; i < 30; i++) { await answer(tab); t.mock.timers.tick(300); }
  assert.match(text(tab.$('#banner')), /save is no longer stored on the relay/i);
  const before = tab.sockets.length;

  // No user action: the widening re-read dials again by itself.
  t.mock.timers.tick(1600);
  await settle(3);
  assert.ok(tab.sockets.length > before, 'the paused room re-reads the relay on a timer');

  // A peer republishes the room meanwhile; the retry picks it up without a reload.
  const holding = relay(70);
  for (let i = 0; i < 30 && tab.game.mode !== 'live'; i++) { await holding(tab, 3); t.mock.timers.tick(300); }
  assert.equal(tab.game.mode, 'live', 'a save that comes back is adopted automatically');
  assert.match(text(tab.$('#me')), /Live/);
});

test('the device can publish its confirmed copy back into the empty room and play again', async t => {
  mockTime(t);
  const storage = returning();
  const tab = launch({storage, url: link, script: live(['mode'])});
  const answer = forgetting();
  for (let i = 0; i < 30; i++) { await answer(tab); t.mock.timers.tick(300); }

  const html = tab.$('#panel').innerHTML;
  assert.doesNotMatch(button(html), /disabled/, 'the one useful action is offered, not hidden');
  assert.match(text(html.match(/id="republish-note"[\s\S]*?<\/p>/)?.[0]), /publishing your copy is safe/i);

  tab.click('republish');
  await settle(6);
  // The copy is sent as the room's own next revision, not as a stale replay.
  const sent = tab.sockets.flatMap(s => publications(s).filter(p => p.data?.owner === 'Solo')).map(p => p.data);
  assert.ok(sent.length > 0, 'the held copy is written to the relay');
  assert.equal(Math.max(...sent.map(s => s.rev)), 70, 'the room advances past the lost revision');
  assert.equal(sent.at(-1).created, board(69).created, 'it is the same campaign');

  // And once the relay holds it again, the room is usable without a reload.
  const holding = relay(70);
  for (let i = 0; i < 40 && tab.game.mode !== 'live'; i++) { await holding(tab, 3); t.mock.timers.tick(300); }
  assert.equal(tab.game.mode, 'live', 'the room is live again after publishing');
});

test('publishing is never offered over a room that still has a save, and says why', async t => {
  mockTime(t);
  const tab = launch({storage: returning(), url: link, script: live(['mode', 'db'])});
  // This relay still holds an earlier save: the room is not empty, so nothing may be written.
  const socket = tab.sockets.at(-1);
  socket.subscribe();
  socket.message('state', board(66));
  await settle(3);
  const html = tab.$('#panel').innerHTML;
  assert.match(button(html), /disabled/, 'the control is present but refused');
  assert.match(button(html), /title="[^"]+"/, 'the refusal carries its reason');
  assert.equal(tab.game.db.allowsRepublish(board(70)), false, 'the room refuses a publish over an existing save');

  // Pressing it writes nothing at all.
  const before = tab.sockets.flatMap(s => publications(s)).filter(p => p.data?.owner === 'Solo').length;
  tab.click('republish');
  await settle(4);
  const after = tab.sockets.flatMap(s => publications(s)).filter(p => p.data?.owner === 'Solo').length;
  assert.equal(after, before, 'a refused publish must not write');
});
