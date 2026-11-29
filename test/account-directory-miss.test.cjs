// A free public broker eventually drops retained topics. Losing a profile *card*
// must never lock a real player out of their own room; a card that disagrees with
// the signed-in account must still stop the join.
const test = require('node:test');
const assert = require('node:assert/strict');
const {launch, inspect, live, mockTime, flush, settle, waitUntil, publication, publications} = require('../test-support/war-room.cjs');
const RULES = 'mastery-1';
const address = 'war-006357a41110';
const page = room => 'https://example.test/game/?room=' + room + '&rules=' + RULES + '&via=mqtt&relay=emqx';
const toastText = tab => tab.$('#toasts').children.map(c => c.textContent).join(' | ');

// A device that signed in before: the session record this browser keeps.
async function session(name, password, salt) {
  const g = launch({
    script: inspect(['profileKey', 'accountId', 'profileTopic']),
    url: 'https://example.test/',
    timers: {setTimeout() {}, setInterval() {}}
  }).game;
  const key = await g.profileKey(name, password, salt);
  return {
    name,
    key,
    salt,
    id: await g.accountId(name, key, salt),
    topic: await g.profileTopic(name),
    storage: new Map([['session', [['eot-creating', address]]]])
  };
}
function signedIn(who) {
  who.storage.set('eot-profile:v1', JSON.stringify({name: who.name, key: who.key, salt: who.salt, id: who.id}));
  return launch({storage: who.storage, url: page(address), script: live(['mode', 'startingMap', 'account', 'S', 'busy'])});
}
// The restored sign-in settles asynchronously, before the room's first answer.
const settled = tab => waitUntil(() => tab.game.account, 'the saved sign-in to restore');
// The relay answers, echoes our request and holds no save: a confirmed empty room.
async function emptyRoom(tab, t) {
  await flush();
  const socket = tab.sockets[0];
  socket.subscribe();
  const req = publications(socket).find(p => p.data.type === 'req');
  socket.message('sync', req.data);
  for (let i = 0; i < 40 && !tab.game.startingMap; i++) {
    t.mock.timers.tick(50);
    await flush();
  }
  return socket;
}
// The profile socket is answered like the real broker; `card` is whatever it retains.
async function answerDirectory(tab, who, t, card) {
  const prefix = 'lands-eot/profiles/v1/' + who.topic + '/',
    readOn = socket => publications(socket).find(p => p.topic === prefix + 'read');
  // The lookup opens its own socket once the join leaves the room write lease, and it
  // publishes `read` only after the broker's CONNACK and SUBACK. Wait for that publish
  // itself: matching the topic prefix would also match the CONNECT packet's client id.
  let dir = null, read = null;
  for (let i = 0; i < 60 && !read; i++) {
    // The harness never opens a socket by itself: answer the CONNACK handshake on the
    // lookup's own socket (the room's socket is `tab.sockets[0]`). The join reaches the
    // lookup after its own lease and awaits, so allow real time as well as promise turns.
    for (const socket of tab.sockets.slice(1)) if (socket.readyState === 0) socket.subscribe();
    dir = tab.sockets.at(-1);
    read = readOn(dir);
    if (!read) { await settle(1); t.mock.timers.tick(75); }
  }
  assert.ok(read, 'the join asked the directory for its card');
  dir.receive(publication(prefix + 'read', read.data));
  if (card) dir.receive(publication(prefix + 'profile', card));
  for (let i = 0; i < 80 && tab.game.busy; i++) {
    t.mock.timers.tick(100);
    await flush();
  }
  return dir;
}

test('a saved session still creates a fresh room when the public directory has lost its card', async t => {
  mockTime(t);
  const who = await session('UTSAB7', 'correct horse battery', 'c'.repeat(32));
  const tab = signedIn(who);
  await settled(tab);
  await emptyRoom(tab, t);
  assert.equal(tab.game.startingMap, true, 'a confirmed empty room is ready to be created');
  assert.equal(tab.game.account.name, 'UTSAB7', 'the saved sign-in was restored');

  tab.click('membership', {team: 'dawn'});
  await flush();
  await answerDirectory(tab, who, t);

  // The refusal that used to block the player here.
  assert.doesNotMatch(toastText(tab), /No account with that username/);
  assert.doesNotMatch(tab.$('#panel').innerHTML, /Order failed/);
  assert.equal(tab.game.S.owner, 'UTSAB7', 'the room is created for the signed-in player');
  assert.equal(tab.game.S.players.UTSAB7.team, 'dawn');
  assert.equal(tab.game.S.players.UTSAB7.account, who.id, 'the post keeps the restored account id');
  assert.match(toastText(tab), /Room created/);
});

test('a directory card for a different account still blocks the join', async t => {
  mockTime(t);
  const who = await session('UTSAB7', 'correct horse battery', 'd'.repeat(32));
  const tab = signedIn(who);
  await settled(tab);
  await emptyRoom(tab, t);
  tab.click('membership', {team: 'dawn'});
  await flush();
  // Somebody registered this name on another device with another password.
  await answerDirectory(tab, who, t, {name: who.name, salt: 'e'.repeat(32), id: 'f'.repeat(64)});
  assert.equal(tab.game.S.owner, undefined, 'a disagreeing card is a real conflict');
  // The refusal names the real problem instead of blaming the player's memory.
  assert.match(toastText(tab), /Order failed: This account changed\. Sign in again\./);
  assert.doesNotMatch(toastText(tab), /No account with that username/);
});

test('an unreachable directory does not strand a signed-in player who wants to play', async t => {
  mockTime(t);
  const who = await session('UTSAB7', 'correct horse battery', 'a'.repeat(32));
  const tab = signedIn(who);
  await settled(tab);
  await emptyRoom(tab, t);
  tab.click('membership', {team: 'dawn'});
  await flush();
  // The directory broker is down: its socket never even answers CONNECT.
  for (const socket of tab.sockets.slice(1)) socket.close();
  for (let i = 0; i < 80 && tab.game.busy; i++) {
    t.mock.timers.tick(100);
    await flush();
    for (const socket of tab.sockets.slice(1)) if (socket.readyState === 0) socket.close();
  }
  assert.equal(tab.game.busy, false, 'the join settles instead of hanging on the directory');
  assert.doesNotMatch(toastText(tab), /No account with that username/);
  assert.equal(tab.game.S.owner, 'UTSAB7', 'a free directory outage is not proof the name is unknown');
});
