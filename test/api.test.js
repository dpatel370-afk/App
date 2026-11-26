import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createLiveHub } from '../server/live.js';

const pushes = [];
let server, base;

before(async () => {
  const db = openDb(':memory:');
  const push = { publicKey: null, notifyOthers: async (...args) => pushes.push(args) };
  server = createApp({ db, live: createLiveHub(), push }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function api(path, { token, method, body } = {}) {
  const res = await fetch(base + path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function household() {
  const { body: { token: me } } = await api('/api/households', { body: { householdName: 'Home', memberName: 'Sam' } });
  const { body: state } = await api('/api/state', { token: me });
  const { body: { token: partner } } = await api('/api/join', { body: { inviteCode: state.household.inviteCode, memberName: 'Alex' } });
  return { me, partner, state };
}

test('creating a household seeds a Groceries list and a partner can join', async () => {
  const { me, partner } = await household();
  const { body } = await api('/api/state', { token: partner });
  assert.deepEqual(body.members.map((m) => m.name), ['Sam', 'Alex']);
  assert.equal(body.lists[0].name, 'Groceries');
  assert.equal((await api('/api/state', { token: me })).body.household.id, body.household.id);
});

test('requests without a session are rejected', async () => {
  assert.equal((await api('/api/state')).status, 401);
  assert.equal((await api('/api/state', { token: 'nope' })).status, 401);
});

test('list tag adds the item once and reports when it is already there', async () => {
  const { me, partner, state } = await household();
  const { body: tag } = await api('/api/tags', {
    token: me, body: { name: 'Out of milk', icon: '🥛', type: 'list', config: { listId: state.lists[0].id, item: 'Milk' } },
  });
  assert.match(tag.url, /\/t\/[\w-]+$/);

  const first = await api(`/api/tags/${tag.id}/tap`, { token: me, body: {} });
  assert.equal(first.body.outcome, 'done');
  const second = await api(`/api/tags/${tag.id}/tap`, { token: partner, body: {} });
  assert.equal(second.body.outcome, 'already');
  assert.equal(second.body.detail, 'Added by Sam');

  const items = (await api('/api/state', { token: partner })).body.items;
  assert.deepEqual(items.map((i) => i.text), ['Milk']);

  // Once bought, tapping again re-adds it.
  await api(`/api/items/${items[0].id}`, { token: partner, method: 'PATCH', body: { done: true } });
  assert.equal((await api(`/api/tags/${tag.id}/tap`, { token: me, body: {} })).body.outcome, 'done');
});

test('task tag guards against double-doing and notifies the other person', async () => {
  const { me, partner } = await household();
  const { body: tag } = await api('/api/tags', {
    token: me, body: { name: 'Dog meds', icon: '💊', type: 'task', config: { intervalHours: 12, guardMinutes: 60 } },
  });
  pushes.length = 0;
  assert.equal((await api(`/api/tags/${tag.id}/tap`, { token: me, body: {} })).body.outcome, 'done');
  assert.equal(pushes.length, 1);
  assert.match(pushes[0][2].title, /Dog meds/);

  const dup = await api(`/api/tags/${tag.id}/tap`, { token: partner, body: {} });
  assert.equal(dup.body.outcome, 'duplicate');
  assert.equal(dup.body.detail, 'by Sam');

  const forced = await api(`/api/tags/${tag.id}/tap`, { token: partner, body: { force: true } });
  assert.equal(forced.body.outcome, 'done');
});

test('status tag cycles through states and undo restores the previous one', async () => {
  const { me } = await household();
  const { body: tag } = await api('/api/tags', {
    token: me, body: { name: 'Laundry', icon: '👕', type: 'status', config: { states: ['Washing', 'In dryer', 'Ready to fold'] } },
  });
  const tap = () => api(`/api/tags/${tag.id}/tap`, { token: me, body: {} });
  assert.equal((await tap()).body.message, 'Laundry: In dryer');
  const t2 = await tap();
  assert.equal(t2.body.message, 'Laundry: Ready to fold');

  await api(`/api/events/${t2.body.event.id}/undo`, { token: me, body: {} });
  const tags = (await api('/api/state', { token: me })).body.tags;
  assert.equal(tags.find((t) => t.id === tag.id).state, 1);
  assert.equal((await tap()).body.message, 'Laundry: Ready to fold');
  assert.equal((await tap()).body.message, 'Laundry: Washing');
});

test('households cannot see or tap each other\'s tags', async () => {
  const a = await household();
  const b = await household();
  const { body: tag } = await api('/api/tags', { token: a.me, body: { name: 'Trash', type: 'task', config: {} } });
  assert.equal((await api(`/api/tags/${tag.id}/tap`, { token: b.me, body: {} })).status, 404);
  assert.equal((await api(`/api/tags/${tag.id}`, { token: b.me, method: 'DELETE' })).status, 404);
});

test('signing in on a second device as an existing member reuses that member', async () => {
  const { state } = await household();
  const lookup = await api('/api/join/lookup', { body: { inviteCode: state.household.inviteCode.toLowerCase() } });
  assert.deepEqual(lookup.body.members.map((m) => m.name), ['Sam', 'Alex']);
  const sam = lookup.body.members[0];
  const { body: { token } } = await api('/api/join', { body: { inviteCode: state.household.inviteCode, memberId: sam.id } });
  const me = (await api('/api/state', { token })).body;
  assert.equal(me.me.id, sam.id);
  assert.equal(me.members.length, 2);
});

test('tag validation rejects bad configs', async () => {
  const { me } = await household();
  assert.equal((await api('/api/tags', { token: me, body: { name: 'X', type: 'status', config: { states: ['one'] } } })).status, 400);
  assert.equal((await api('/api/tags', { token: me, body: { name: 'X', type: 'list', config: { listId: 'nope', item: 'Milk' } } })).status, 400);
  assert.equal((await api('/api/tags', { token: me, body: { name: 'X', type: 'bogus' } })).status, 400);
});

test('QR endpoint returns an SVG encoding the tag URL', async () => {
  const res = await fetch(`${base}/api/tags/abc123/qr.svg`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /svg/);
  assert.match(await res.text(), /<svg/);
});

test('task with daily times fills the nearest slot and warns before a double dose', async () => {
  let fakeNow = Date.parse('2026-11-26T13:05:00Z'); // 8:05am in New York
  const db = openDb(':memory:');
  const srv = createApp({ db, live: createLiveHub(), push: { publicKey: null, notifyOthers: async () => {} }, clock: () => fakeNow }).listen(0);
  await new Promise((r) => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const call = async (path, token, body) => {
    const res = await fetch(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: body && JSON.stringify(body),
    });
    return res.json();
  };
  try {
    const { token } = await call('/api/households', null, { memberName: 'Sam' });
    const { id } = await call('/api/tags', token, {
      name: 'Dog meds', type: 'task',
      config: { guardMinutes: 0, slots: [{ name: 'Evening', time: '20:00' }, { name: 'Morning', time: '08:00' }] },
    });
    const tz = 'America/New_York';
    const tap = (extra = {}) => call(`/api/tags/${id}/tap`, token, { tz, ...extra });

    const morning = await tap();
    assert.equal(morning.outcome, 'done');
    assert.equal(morning.message, 'Dog meds: Morning ✓');

    fakeNow += 30 * 60_000; // 8:35am: tapping again is a likely double dose
    const dup = await tap();
    assert.equal(dup.outcome, 'duplicate');
    assert.equal(dup.detail, 'Morning by you');

    fakeNow = Date.parse('2026-11-27T01:10:00Z'); // 8:10pm
    const state = await call(`/api/state?tz=${encodeURIComponent(tz)}`, token);
    const today = state.tags[0].today;
    assert.deepEqual(today.slots.map((sl) => [sl.name, !!sl.done]), [['Morning', true], ['Evening', false]]);

    assert.equal((await tap()).message, 'Dog meds: Evening ✓');
    const allDone = await tap();
    assert.equal(allDone.outcome, 'duplicate');
    assert.equal(allDone.message, "All of today's Dog meds is done");
    assert.equal((await tap({ force: true })).message, 'Dog meds: extra ✓');

    fakeNow = Date.parse('2026-11-27T13:00:00Z'); // next morning: a fresh day
    assert.equal((await tap()).message, 'Dog meds: Morning ✓');
  } finally {
    srv.close();
  }
});

test('daily times are validated', async () => {
  const { me } = await household();
  const bad = (slots) => api('/api/tags', { token: me, body: { name: 'X', type: 'task', config: { slots } } });
  assert.equal((await bad([{ name: 'Morning', time: '8am' }])).status, 400);
  assert.equal((await bad([{ name: 'A', time: '08:00' }, { name: 'a', time: '09:00' }])).status, 400);
});
