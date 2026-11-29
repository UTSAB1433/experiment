// A faction leader must be able to raise troops, and every post must be able to see
// what it cannot do — with the reason — rather than finding the control missing.
const test = require('node:test');
const assert = require('node:assert/strict');
const {launch, live, mockTime, flush, now} = require('../test-support/war-room.cjs');
const RULES = 'mastery-1';
const ceiling = {man: 10000, gold: 10000, steel: 10000, oil: 10000};
const team = st => Object.values(st.players)[0].team;
const unit = t => (t === 'reich' ? 'inf' : 'bd_init');
const hq = t => (t === 'reich' ? 'BER' : 'NIG');
const engine = () => launch({url: 'https://example.test/', timers: {setTimeout() {}, setInterval() {}}}).game;
// A real portable sign-in, so the UI treats the viewer as the post it is measuring.
async function signIn(name, password, salt) {
  const g = launch({script: (() => {
    const {inspect} = require('../test-support/war-room.cjs');
    return inspect(['profileKey', 'accountId']);
  })(), url: 'https://example.test/', timers: {setTimeout() {}, setInterval() {}}}).game;
  const key = await g.profileKey(name, password, salt);
  return {name, key, salt, id: await g.accountId(name, key, salt)};
}

// A real v8 room: the engine's own opening map, one signed-in post, and enough
// resources that only the post's authority decides whether a unit is raised.
const SYNTH = {id: 'a'.repeat(64), salt: '5'.repeat(32)};
function room(role, t = 'dawn', session = SYNTH) {
  const s = engine().newGame(now);
  s.rev = 9; s.phase = 'active';
  // A v8 room's owner always holds the leader's post, so a rank-and-file fixture is
  // owned by the rival side.
  s.owner = role === 'leader' ? 'Solo' : 'Rival';
  // A started v8 campaign needs a post on each side; the rival post is passive here.
  const rival = t === 'dawn' ? 'reich' : 'dawn';
  s.players = {
    Solo: {team: t, role, account: session.id, salt: session.salt, cp: 20, cd: 0, title: ''},
    Rival: {team: rival, role: 'leader', account: 'b'.repeat(64), salt: 'e'.repeat(32), cp: 20, cd: 0, title: ''}
  };
  for (const r of ['man', 'gold', 'steel', 'oil']) s.teams[t].res[r] = 9000;
  s.teams.dawn.tech = {inf: 4, art: 4, arm: 4, air: 4, nav: 4, intel: 4, ind: 4};
  s.teams.reich.tech = {...s.teams.dawn.tech};
  return s;
}
const ctx = (s, name = 'Solo') => ({name, now, account: s.players[name].account, salt: s.players[name].salt,
  team: s.players[name].team, role: s.players[name].role});

test('a leader and a chief both raise troops, for either faction', () => {
  const g = engine();
  for (const t of ['dawn', 'reich']) for (const role of ['leader', 'chief']) {
    const s = room(role, t), before = s.terr[hq(t)].u[unit(t)] || 0;
    const res = g.A.recruit(s, ctx(s), {tid: hq(t), unit: unit(t), n: 1, quote: ceiling});
    assert.ok(res.ok, `${t}/${role}: ${res.err}`);
    assert.equal(s.terr[hq(t)].u[unit(t)], before + 1, 'the unit was actually raised');
  }
});

test('a soldier, diplomat or attack seat holder still cannot raise troops', () => {
  const g = engine();
  for (const t of ['dawn', 'reich']) for (const role of ['soldier', 'diplomat']) {
    const s = room(role, t);
    if (role === 'soldier') s.players.Solo.attackSeat = true; // an attack seat is not a commission
    const before = s.terr[hq(t)].u[unit(t)] || 0;
    const res = g.A.recruit(s, ctx(s), {tid: hq(t), unit: unit(t), n: 1, quote: ceiling});
    assert.match(res.err, /leader or chief/, `${t}/${role}`);
    assert.equal(s.terr[hq(t)].u[unit(t)] || 0, before, 'nothing was raised');
  }
});

// --- the interface: controls stay on screen, disabled, and say why -----------------
const link = 'https://example.test/game/?room=solo-room&rules=' + RULES + '&via=mqtt&relay=emqx';
// Wait for a condition the engine reaches on its own schedule (PBKDF2 restore and the
// broker's first answer take a different number of microtask turns per Node build).
async function until(cond, label) {
  for (let i = 0; i < 200 && !cond(); i++) await flush();
  assert.ok(cond(), `timed out waiting for ${label}`);
}
async function open(t, role, team = 'dawn') {
  const session = await signIn('Solo', 'a game password', 'c'.repeat(32));
  const storage = new Map([['eot-profile:v1', JSON.stringify(session)]]);
  const tab = launch({storage, url: link, script: live(['S', 'me', 'account', 'busy'])});
  await until(() => tab.game.account, 'the saved sign-in to restore');
  const socket = tab.sockets[0];
  socket.subscribe();
  await flush();
  socket.message('state', room(role, team, session));
  await until(() => tab.game.S, 'the confirmed room');
  return tab;
}
const panel = tab => tab.$('#panel').innerHTML;

test('a leader sees working recruit buttons in the province card and the roster', async t => {
  mockTime(t);
  const tab = await open(t, 'leader');
  tab.click('sel', {id: 'NIG'});
  await flush();
  assert.match(panel(tab), /data-act="recruitlist" aria-controls="order-recruits" aria-expanded="false" >/, 'Recruit here is live for a leader');
  assert.doesNotMatch(panel(tab), /cannot raise troops/);
  tab.click('tab', {k: 'troops'});
  await flush();
  assert.match(panel(tab), /Recruiting in Nigeria/, 'the roster says where recruiting happens');
  assert.doesNotMatch(panel(tab), /Recruiting in [^<]*<\/span>[\s\S]*data-act="recruit"[^>]*disabled/, 'a leader is not blocked');
});

test('a soldier sees every command disabled with the reason, never a missing control', async t => {
  mockTime(t);
  const tab = await open(t, 'soldier');
  tab.click('sel', {id: 'NIG'});
  await flush();
  const h = panel(tab);
  // The province card keeps all four commands and the recruit disclosure.
  assert.match(h, /Move units/);
  assert.match(h, /Attack from here/);
  assert.match(h, /Fortify/);
  assert.match(h, /Defensive posture/);
  assert.match(h, /data-act="recruitlist"[^>]*disabled/, 'Recruit here is present but disabled');
  assert.match(h, /Soldier cannot raise troops\./, 'the reason is written out');
  assert.match(h, /Soldier cannot move units\./);
  // The roster lists every formation with disabled options and a single explanation.
  tab.click('tab', {k: 'troops'});
  await flush();
  const roster = panel(tab);
  assert.match(roster, /Soldier cannot raise troops\./);
  const buttons = (roster.match(/data-act="recruit"/g) || []).length;
  assert.ok(buttons > 10, `every formation still offers its options (got ${buttons})`);
  assert.equal((roster.match(/data-act="recruit" data-u="[^"]+" data-n="\d+" title="[^"]*" aria-label="[^"]*" disabled/g) || []).length, buttons,
    'all of them are disabled');
});

test('a diplomat sees diplomacy live and command work disabled; a soldier sees the inverse', async t => {
  mockTime(t);
  const dip = await open(t, 'diplomat');
  dip.click('tab', {k: 'dip'});
  await flush();
  const d = panel(dip);
  assert.ok(!/data-act="propose" data-type="ceasefire"[^>]*disabled/.test(d), 'a diplomat can propose');
  assert.doesNotMatch(d, /Diplomat cannot negotiate/);
  dip.click('tab', {k: 'troops'});
  await flush();
  assert.match(panel(dip), /Diplomat cannot raise troops\./);

  const soldier = await open(t, 'soldier');
  soldier.click('tab', {k: 'dip'});
  await flush();
  const s = panel(soldier);
  assert.match(s, /Soldier cannot negotiate\./);
  assert.match(s, /data-act="propose" data-type="ceasefire"[^>]*disabled/, 'the ceasefire buttons stay, disabled');
  assert.match(s, /id="trade-submit"[^>]*disabled/, 'the trade form stays, disabled');
});

test('pressing a disabled control explains itself and sends nothing', async t => {
  mockTime(t);
  const tab = await open(t, 'soldier');
  tab.click('sel', {id: 'NIG'});
  await flush();
  const before = JSON.stringify(tab.game.S);
  // A disabled element still reaches the delegated handler in some browsers.
  tab.dispatch('click', {target: {closest: () => ({dataset: {act: 'recruit', u: 'bd_init', n: '1'},
    disabled: true, getAttribute: () => 'Soldier cannot raise troops.'})}});
  await flush();
  assert.match(tab.$('#toasts').children.map(c => c.textContent).join(' | '), /Soldier cannot raise troops\./);
  assert.equal(JSON.stringify(tab.game.S), before, 'no order was written');
});
