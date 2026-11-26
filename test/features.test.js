import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createLiveHub } from '../server/live.js';
import { createReminders } from '../server/reminders.js';
import { upkeepStatus } from '../server/upkeep.js';
import { parseReceiptText } from '../server/receipts.js';

const DAY = 86_400_000;

/** Spin up an app with a controllable clock and a fake receipt reader. */
async function setup({ readReceipt = null } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'taphouse-'));
  const db = openDb(':memory:');
  const pushes = [];
  const push = {
    publicKey: null,
    notifyOthers: async (...args) => pushes.push(args),
    notifyAll: async (householdId, payload) => pushes.push([householdId, null, payload]),
  };
  const clock = { now: Date.parse('2026-11-26T16:00:00Z') }; // 11am in New York
  const server = createApp({ db, live: createLiveHub(), push, dataDir, readReceipt, clock: () => clock.now }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, token, { method, body } = {}) => {
    const res = await fetch(base + path, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const { body: { token } } = await call('/api/households', null, { body: { memberName: 'Sam' } });
  await call(`/api/state?tz=${encodeURIComponent('America/New_York')}`, token);
  return {
    db, push, pushes, clock, call, token,
    state: async () => (await call('/api/state?tz=America%2FNew_York', token)).body,
    close: () => { server.close(); rmSync(dataDir, { recursive: true, force: true }); },
  };
}

test('upkeep: every-N-days chores come due after the interval', () => {
  const now = Date.parse('2026-11-26T12:00:00Z');
  const config = { everyDays: 30, since: now - 40 * DAY };
  assert.equal(upkeepStatus(config, null, now).state, 'overdue');
  assert.equal(upkeepStatus(config, now - 5 * DAY, now).state, 'ok');
  assert.equal(upkeepStatus(config, now - 29 * DAY, now).state, 'due');
});

test('upkeep: yearly chores are due by their date and reset once done', () => {
  const spigot = { month: 11, day: 1 };
  const at = (iso) => Date.parse(iso);
  assert.equal(upkeepStatus(spigot, null, at('2026-06-01T12:00:00Z')).state, 'later');
  assert.equal(upkeepStatus(spigot, null, at('2026-10-15T12:00:00Z')).state, 'due');
  assert.equal(upkeepStatus(spigot, null, at('2026-11-20T12:00:00Z')).state, 'overdue');
  const done = upkeepStatus(spigot, at('2026-10-20T12:00:00Z'), at('2026-11-20T12:00:00Z'));
  assert.equal(done.state, 'later');
  assert.equal(new Date(done.dueAt).toISOString().slice(0, 10), '2027-11-01');
  // Never done, but the season is long past: wait for next year instead of nagging.
  assert.equal(new Date(upkeepStatus(spigot, null, at('2027-04-01T12:00:00Z')).dueAt).getUTCFullYear(), 2027);
});

test('upkeep tags log completions, show status, and send one reminder per due date in waking hours', async () => {
  const t = await setup();
  try {
    const { body: tag } = await t.call('/api/tags', t.token, {
      body: { name: 'Sweep the stairs', icon: '🧹', type: 'upkeep', config: { everyDays: 30 } },
    });
    let s = (await t.state()).tags.find((x) => x.id === tag.id);
    assert.equal(s.upkeep.state, 'ok');

    const reminders = createReminders({ db: t.db, push: t.push, clock: () => t.clock.now });
    assert.deepEqual(await reminders.check(), []);

    t.clock.now += 31 * DAY; // still 11am New York
    const sent = await reminders.check();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, '🧹 Time for: Sweep the stairs');
    assert.deepEqual(await reminders.check(), [], 'the same due date is only announced once');

    const tap = await t.call(`/api/tags/${tag.id}/tap`, t.token, { body: {} });
    assert.equal(tap.body.outcome, 'done');
    assert.equal((await t.call(`/api/tags/${tag.id}/tap`, t.token, { body: {} })).body.outcome, 'duplicate');
    s = (await t.state()).tags.find((x) => x.id === tag.id);
    assert.equal(s.upkeep.state, 'ok');

    t.clock.now += 30 * DAY + 13 * 3600_000; // midnight in New York: quiet hours
    assert.deepEqual(await reminders.check(), []);
    t.clock.now += 10 * 3600_000; // 10am
    assert.equal((await reminders.check()).length, 1);
  } finally {
    t.close();
  }
});

test('cars track services by miles, by months, or both', async () => {
  const t = await setup();
  try {
    const { body: { id } } = await t.call('/api/vehicles', t.token, {
      body: {
        name: 'CR-V', miles: 45000,
        services: [
          { name: 'Oil change', every_miles: 5000, every_months: 6 },
          { name: 'Wiper blades', every_months: 12 },
        ],
      },
    });
    let car = (await t.state()).vehicles[0];
    const [oil, wipers] = car.services;
    assert.equal(car.odometer.miles, 45000);
    assert.equal(oil.status.state, 'unknown');

    const log = await t.call(`/api/vehicles/${id}/logs`, t.token, { body: { services: [oil.id, wipers.id], miles: 45210, cost: 89.5 } });
    assert.equal(log.status, 201);
    car = (await t.state()).vehicles[0];
    assert.equal(car.services[0].status.nextMiles, 50210);
    assert.equal(car.services[0].status.state, 'ok');
    assert.equal(car.services[1].status.nextMiles, null, 'wipers go by time only');

    // Driving 4,800 miles makes the oil change due soon, by miles.
    await t.call(`/api/vehicles/${id}/logs`, t.token, { body: { miles: 50010 } });
    car = (await t.state()).vehicles[0];
    assert.equal(car.services[0].status.state, 'due');
    assert.equal(car.services[0].status.milesLeft, 200);

    // 13 months later the wipers are overdue, by time.
    t.clock.now += 395 * DAY;
    car = (await t.state()).vehicles[0];
    assert.equal(car.services[1].status.state, 'overdue');

    const { receipts } = await t.state();
    assert.equal(receipts.length, 1, 'a typed-in cost is kept as a receipt without a photo');
    assert.equal(receipts[0].total_cents, 8950);
  } finally {
    t.close();
  }
});

test('a car tag opens that car instead of logging anything', async () => {
  const t = await setup();
  try {
    const { body: { id } } = await t.call('/api/vehicles', t.token, { body: { name: 'CR-V', services: [] } });
    const { body: tag } = await t.call('/api/tags', t.token, { body: { name: 'CR-V', icon: '🚗', type: 'vehicle', config: { vehicleId: id } } });
    const tap = await t.call(`/api/tags/${tag.id}/tap`, t.token, { body: {} });
    assert.equal(tap.body.outcome, 'vehicle');
    assert.equal(tap.body.vehicleId, id);
    await t.call(`/api/vehicles/${id}`, t.token, { method: 'DELETE' });
    assert.equal((await t.state()).tags.length, 0, 'deleting the car removes its tag');
  } finally {
    t.close();
  }
});

test('receipt photos are read in the background, then reviewed and saved', async () => {
  let finish;
  const readReceipt = (path, { services }) => new Promise((resolve) => {
    finish = () => resolve({
      reader: 'ocr', merchant: 'Quick Lube', date: '2026-11-26', odometer: 45210, total_cents: 7748,
      items: [{ description: 'Oil change', category: 'Oil & fluids', amount_cents: 7748 }],
      services: services.map((s) => s.id),
    });
  });
  const t = await setup({ readReceipt });
  try {
    const { body: { id: vehicleId } } = await t.call('/api/vehicles', t.token, { body: { name: 'CR-V', services: [{ name: 'Oil change', every_miles: 5000 }] } });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).toString('base64');
    const up = await t.call('/api/receipts', t.token, { body: { image: `data:image/jpeg;base64,${jpeg}`, vehicleId } });
    assert.equal(up.status, 201);
    assert.equal((await t.state()).receipts[0].status, 'reading');

    finish();
    await new Promise((r) => setTimeout(r, 50));
    const r = (await t.state()).receipts[0];
    assert.equal(r.status, 'review');
    assert.equal(r.merchant, 'Quick Lube');
    assert.equal(r.extracted.odometer, 45210);
    assert.equal(r.extracted.services.length, 1);

    const photo = await t.call(`/api/receipts/${r.id}/image?token=${t.token}`);
    assert.equal(photo.status, 200, 'the photo can be viewed by the household');
    const saved = await t.call(`/api/receipts/${r.id}`, t.token, {
      method: 'PATCH',
      body: { merchant: 'Quick Lube', date: '2026-11-26', items: [{ description: 'Oil change', category: 'Oil & fluids', amount: 77.48 }] },
    });
    assert.equal(saved.status, 200);
    assert.equal((await t.state()).receipts[0].status, 'saved');

    assert.equal((await t.call('/api/receipts', t.token, { body: { image: 'bm90IGFuIGltYWdl' } })).status, 400, 'non-images are rejected');
    assert.equal((await t.call(`/api/receipts/${r.id}`, t.token, { method: 'DELETE' })).status, 200);
  } finally {
    t.close();
  }
});

test('receipt text parsing finds items, categories, total, date and odometer', () => {
  const text = `QUICK LUBE EXPRESS
1420 Main St, Springfield
Date: 11/26/2026 10:42 AM
odometer: 45,210
Full Synthetic 0il Change 64.99
0il Filter 12.49
Tire Rotation 19.99
wiper Blades (pair) 29.98
shop Supplies Fee 4.50
Coupon - 0il Special -10.00
subtotal 121.95
sales Tax 7.32
TOTAL 120.27
VISA ****4421 129.27`;
  const r = parseReceiptText(text, [{ id: 'oil', name: 'Oil change' }, { id: 'rot', name: 'Tire rotation' }, { id: 'cab', name: 'Cabin air filter' }]);
  assert.equal(r.merchant, 'QUICK LUBE EXPRESS');
  assert.equal(r.date, '2026-11-26');
  assert.equal(r.odometer, 45210);
  assert.equal(r.total_cents, 12927, 'a misread total is corrected from the card line and the items');
  assert.deepEqual(r.items.map((i) => [i.description, i.category]), [
    ['Full Synthetic Oil Change', 'Oil & fluids'],
    ['Oil Filter', 'Filters'],
    ['Tire Rotation', 'Tires'],
    ['Wiper Blades (pair)', 'Parts'],
    ['Shop Supplies Fee', 'Taxes & fees'],
    ['Coupon - Oil Special', 'Discounts'],
    ['Sales Tax', 'Taxes & fees'],
  ]);
  assert.equal(r.items[5].amount_cents, -1000);
  assert.deepEqual(r.services, ['oil', 'rot']);
});

test('databases from the earlier version are upgraded without losing tags', () => {
  const dir = mkdtempSync(join(tmpdir(), 'taphouse-migrate-'));
  const file = join(dir, 'old.db');
  try {
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE households (id TEXT PRIMARY KEY, name TEXT NOT NULL, invite_code TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE tags (id TEXT PRIMARY KEY, household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        name TEXT NOT NULL, icon TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('list', 'task', 'status')),
        config TEXT NOT NULL DEFAULT '{}', state INTEGER NOT NULL DEFAULT 0, notify INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
      INSERT INTO households VALUES ('h1', 'Home', 'ABC123', 1);
      INSERT INTO tags VALUES ('t1', 'h1', 'Dog meds', '💊', 'task', '{}', 0, 1, 1);`);
    old.close();

    const db = openDb(file);
    assert.equal(db.prepare('SELECT name FROM tags WHERE id = ?').get('t1').name, 'Dog meds');
    db.prepare(`INSERT INTO tags (id, household_id, name, icon, type, created_at) VALUES ('t2', 'h1', 'Stairs', '🧹', 'upkeep', 2)`).run();
    assert.ok(db.prepare('PRAGMA table_info(households)').all().some((c) => c.name === 'timezone'));
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
