import express from 'express';
import { randomBytes, randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import QRCode from 'qrcode';
import { tx } from './db.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const MEMBER_COLORS = ['#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed', '#0891b2'];
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_GUARD_MINUTES = 30;
const SLOT_GRACE_MINUTES = 60;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const now = () => Date.now();
const newId = (bytes = 9) => randomBytes(bytes).toString('base64url');
const inviteCode = () => Array.from({ length: 6 }, () => INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)]).join('');

function text(value, field, max = 80) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) throw new HttpError(400, `${field} is required`);
  if (s.length > max) throw new HttpError(400, `${field} must be at most ${max} characters`);
  return s;
}

function optionalText(value, fallback, max = 80) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : fallback;
}

function safeTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

/** Calendar date (YYYY-MM-DD) and minutes since midnight for ts in the given time zone. */
function localClock(ts, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ts)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

const slotMinutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** Tiny fixed-window rate limiter for unauthenticated endpoints. */
function rateLimit({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, _res, next) => {
    const n = (hits.get(req.ip) ?? 0) + 1;
    hits.set(req.ip, n);
    next(n > max ? new HttpError(429, 'Too many attempts, try again in a minute') : undefined);
  };
}

export function createApp({ db, live, push, publicUrl, clock = Date.now }) {
  const now = clock;
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '32kb' }));

  const q = {
    memberByToken: db.prepare('SELECT m.* FROM sessions s JOIN members m ON m.id = s.member_id WHERE s.token = ?'),
    household: db.prepare('SELECT * FROM households WHERE id = ?'),
    householdByInvite: db.prepare('SELECT * FROM households WHERE invite_code = ?'),
    members: db.prepare('SELECT id, name, color, created_at FROM members WHERE household_id = ? ORDER BY created_at'),
    member: db.prepare('SELECT * FROM members WHERE id = ? AND household_id = ?'),
    memberCount: db.prepare('SELECT COUNT(*) AS n FROM members WHERE household_id = ?'),
    lists: db.prepare('SELECT * FROM lists WHERE household_id = ? ORDER BY created_at'),
    list: db.prepare('SELECT * FROM lists WHERE id = ? AND household_id = ?'),
    items: db.prepare(`SELECT i.* FROM list_items i JOIN lists l ON l.id = i.list_id
                       WHERE l.household_id = ? AND (i.done_at IS NULL OR i.done_at > ?)
                       ORDER BY i.done_at IS NOT NULL, i.added_at DESC`),
    item: db.prepare(`SELECT i.*, l.name AS list_name FROM list_items i JOIN lists l ON l.id = i.list_id
                      WHERE i.id = ? AND l.household_id = ?`),
    openItemByText: db.prepare(`SELECT * FROM list_items WHERE list_id = ? AND done_at IS NULL
                                AND lower(text) = lower(?) LIMIT 1`),
    tags: db.prepare('SELECT * FROM tags WHERE household_id = ? ORDER BY created_at'),
    tag: db.prepare('SELECT * FROM tags WHERE id = ? AND household_id = ?'),
    lastTagEvent: db.prepare('SELECT * FROM events WHERE tag_id = ? ORDER BY created_at DESC LIMIT 1'),
    tagEventsSince: db.prepare('SELECT * FROM events WHERE tag_id = ? AND created_at > ? ORDER BY created_at'),
    events: db.prepare('SELECT * FROM events WHERE household_id = ? ORDER BY created_at DESC LIMIT ?'),
    event: db.prepare('SELECT * FROM events WHERE id = ? AND household_id = ?'),
    insertEvent: db.prepare(`INSERT INTO events (id, household_id, member_id, tag_id, kind, message, meta, created_at)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    insertItem: db.prepare(`INSERT INTO list_items (id, list_id, text, added_by, added_at) VALUES (?, ?, ?, ?, ?)`),
  };

  // ---------- helpers ----------

  function auth(req, _res, next) {
    const header = req.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : req.query.token;
    const member = token && q.memberByToken.get(String(token));
    if (!member) return next(new HttpError(401, 'Not signed in'));
    req.member = member;
    req.token = String(token);
    req.householdId = member.household_id;
    next();
  }

  function logEvent(member, { tagId = null, kind, message, meta = {} }) {
    const event = {
      id: newId(), household_id: member.household_id, member_id: member.id, tag_id: tagId,
      kind, message, meta: JSON.stringify(meta), created_at: now(),
    };
    q.insertEvent.run(event.id, event.household_id, event.member_id, event.tag_id, event.kind, event.message, event.meta, event.created_at);
    return { ...event, meta };
  }

  function serializeEvent(e) {
    return e && { ...e, meta: typeof e.meta === 'string' ? JSON.parse(e.meta) : e.meta };
  }

  function serializeTag(t, tz = 'UTC') {
    const config = JSON.parse(t.config);
    return {
      ...t, config, notify: !!t.notify, lastEvent: serializeEvent(q.lastTagEvent.get(t.id)),
      ...(config.slots?.length && { today: slotsToday(t.id, config, tz) }),
    };
  }

  /** For a task with daily times: which of today's slots are done, in the household's local time. */
  function slotsToday(tagId, config, tz) {
    const { date, minutes } = localClock(now(), tz);
    const events = q.tagEventsSince.all(tagId, now() - 36 * 3600_000).map(serializeEvent)
      .filter((e) => e.meta.date === date && e.meta.slot);
    return {
      date, minutes,
      slots: config.slots.map((slot) => ({ ...slot, done: events.find((e) => e.meta.slot === slot.name) ?? null })),
    };
  }

  function changed(householdId, reason) {
    live.publish(householdId, 'changed', { reason, at: now() });
  }

  function notify(member, tag, title, body) {
    if (tag && !tag.notify) return;
    push.notifyOthers(member.household_id, member.id, { title, body, tag: tag?.id, url: '/' })
      .catch((err) => console.warn('notify failed:', err.message));
  }

  function tagUrl(req, id) {
    const base = publicUrl ?? `${req.protocol}://${req.get('host')}`;
    return `${base.replace(/\/$/, '')}/t/${id}`;
  }

  function validateTagConfig(householdId, type, config = {}) {
    if (type === 'list') {
      const listId = text(config.listId, 'List');
      if (!q.list.get(listId, householdId)) throw new HttpError(400, 'Unknown list');
      return { listId, item: text(config.item, 'Item') };
    }
    if (type === 'task') {
      const intervalHours = Number(config.intervalHours) || 0;
      const guardMinutes = config.guardMinutes == null ? DEFAULT_GUARD_MINUTES : Number(config.guardMinutes);
      if (intervalHours < 0 || intervalHours > 24 * 90) throw new HttpError(400, 'Repeat interval is out of range');
      if (!(guardMinutes >= 0 && guardMinutes <= 24 * 60)) throw new HttpError(400, 'Double-tap guard is out of range');
      const slots = Array.isArray(config.slots) ? config.slots.map((slot) => ({
        name: text(slot?.name, 'Time name', 20),
        time: /^([01]\d|2[0-3]):[0-5]\d$/.test(slot?.time) ? slot.time : (() => { throw new HttpError(400, 'Times must look like 08:00'); })(),
      })) : [];
      if (slots.length > 8) throw new HttpError(400, 'A task can have at most 8 times a day');
      if (new Set(slots.map((sl) => sl.name.toLowerCase())).size !== slots.length) throw new HttpError(400, 'Each time needs a different name');
      slots.sort((a, b) => a.time.localeCompare(b.time));
      // Daily times replace the "every N hours" schedule.
      return slots.length ? { intervalHours: 0, guardMinutes, slots } : { intervalHours, guardMinutes };
    }
    if (type === 'status') {
      const states = Array.isArray(config.states) ? config.states.map((s) => optionalText(s, '', 40)).filter(Boolean) : [];
      if (states.length < 2) throw new HttpError(400, 'A status tag needs at least two states');
      if (states.length > 12) throw new HttpError(400, 'A status tag can have at most 12 states');
      return { states };
    }
    throw new HttpError(400, 'Tag type must be list, task or status');
  }

  function createMember(householdId, name) {
    const member = {
      id: newId(), household_id: householdId, name,
      color: MEMBER_COLORS[q.memberCount.get(householdId).n % MEMBER_COLORS.length],
      created_at: now(),
    };
    db.prepare('INSERT INTO members (id, household_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(member.id, member.household_id, member.name, member.color, member.created_at);
    return member;
  }

  function createSession(memberId) {
    const token = newId(24);
    db.prepare('INSERT INTO sessions (token, member_id, created_at) VALUES (?, ?, ?)').run(token, memberId, now());
    return token;
  }

  // ---------- onboarding ----------

  app.post('/api/households', (req, res) => {
    const householdName = optionalText(req.body.householdName, 'Our home', 60);
    const memberName = text(req.body.memberName, 'Your name', 40);
    const member = tx(db, () => {
      const id = newId();
      db.prepare('INSERT INTO households (id, name, invite_code, created_at) VALUES (?, ?, ?, ?)')
        .run(id, householdName, inviteCode(), now());
      db.prepare('INSERT INTO lists (id, household_id, name, icon, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(newId(), id, 'Groceries', '🛒', now());
      return createMember(id, memberName);
    });
    res.status(201).json({ token: createSession(member.id) });
  });

  const joinLimit = rateLimit({ windowMs: 60_000, max: 10 });

  function householdForInvite(value) {
    const code = text(value, 'Invite code', 12).toUpperCase().replace(/[^A-Z0-9]/g, '');
    const household = q.householdByInvite.get(code);
    if (!household) throw new HttpError(404, 'That invite code did not match a household');
    return household;
  }

  // Step 1 of joining: show who is already in the household, so someone signing in
  // on a second device/browser can pick themselves instead of becoming a new member.
  app.post('/api/join/lookup', joinLimit, (req, res) => {
    const household = householdForInvite(req.body.inviteCode);
    res.json({ householdName: household.name, members: q.members.all(household.id).map(({ id, name, color }) => ({ id, name, color })) });
  });

  app.post('/api/join', joinLimit, (req, res) => {
    const household = householdForInvite(req.body.inviteCode);
    let member;
    if (req.body.memberId) {
      member = q.member.get(String(req.body.memberId), household.id);
      if (!member) throw new HttpError(404, 'Member not found');
    } else {
      member = createMember(household.id, text(req.body.memberName, 'Your name', 40));
      logEvent(member, { kind: 'joined', message: `joined ${household.name}` });
      changed(household.id, 'member');
    }
    res.status(201).json({ token: createSession(member.id) });
  });

  app.post('/api/logout', auth, (req, res) => {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
    res.json({ ok: true });
  });

  // ---------- state ----------

  app.get('/api/state', auth, (req, res) => {
    const h = q.household.get(req.householdId);
    const recentlyDone = now() - 24 * 3600_000;
    res.json({
      household: { id: h.id, name: h.name, inviteCode: h.invite_code },
      me: { id: req.member.id, name: req.member.name, color: req.member.color },
      members: q.members.all(h.id),
      lists: q.lists.all(h.id),
      items: q.items.all(h.id, recentlyDone),
      tags: q.tags.all(h.id).map((t) => serializeTag(t, safeTimeZone(req.query.tz))),
      events: q.events.all(h.id, 100).map(serializeEvent),
      vapidPublicKey: push.publicKey,
    });
  });

  app.get('/api/live', auth, (req, res) => live.subscribe(req.householdId, res));

  app.patch('/api/me', auth, (req, res) => {
    const name = text(req.body.name, 'Name', 40);
    db.prepare('UPDATE members SET name = ? WHERE id = ?').run(name, req.member.id);
    changed(req.householdId, 'member');
    res.json({ ok: true });
  });

  app.patch('/api/household', auth, (req, res) => {
    db.prepare('UPDATE households SET name = ? WHERE id = ?').run(text(req.body.name, 'Household name', 60), req.householdId);
    changed(req.householdId, 'household');
    res.json({ ok: true });
  });

  app.post('/api/household/invite-code', auth, (req, res) => {
    const code = inviteCode();
    db.prepare('UPDATE households SET invite_code = ? WHERE id = ?').run(code, req.householdId);
    changed(req.householdId, 'household');
    res.json({ inviteCode: code });
  });

  app.delete('/api/members/:id', auth, (req, res) => {
    const target = q.member.get(req.params.id, req.householdId);
    if (!target) throw new HttpError(404, 'Member not found');
    db.prepare('DELETE FROM members WHERE id = ?').run(target.id);
    changed(req.householdId, 'member');
    res.json({ ok: true });
  });

  // ---------- lists ----------

  app.post('/api/lists', auth, (req, res) => {
    const id = newId();
    db.prepare('INSERT INTO lists (id, household_id, name, icon, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, req.householdId, text(req.body.name, 'List name', 40), optionalText(req.body.icon, '📝', 8), now());
    changed(req.householdId, 'list');
    res.status(201).json({ id });
  });

  app.delete('/api/lists/:id', auth, (req, res) => {
    const list = q.list.get(req.params.id, req.householdId);
    if (!list) throw new HttpError(404, 'List not found');
    const used = q.tags.all(req.householdId).some((t) => t.type === 'list' && JSON.parse(t.config).listId === list.id);
    if (used) throw new HttpError(409, 'Delete or change the tags that add to this list first');
    db.prepare('DELETE FROM lists WHERE id = ?').run(list.id);
    changed(req.householdId, 'list');
    res.json({ ok: true });
  });

  app.post('/api/lists/:id/items', auth, (req, res) => {
    const list = q.list.get(req.params.id, req.householdId);
    if (!list) throw new HttpError(404, 'List not found');
    const itemText = text(req.body.text, 'Item', 80);
    const existing = q.openItemByText.get(list.id, itemText);
    if (existing) return res.json({ id: existing.id, already: true });
    const id = newId();
    tx(db, () => {
      q.insertItem.run(id, list.id, itemText, req.member.id, now());
      logEvent(req.member, { kind: 'list_add', message: `added ${itemText} to ${list.name}`, meta: { itemId: id } });
    });
    changed(req.householdId, 'items');
    res.status(201).json({ id });
  });

  app.patch('/api/items/:id', auth, (req, res) => {
    const item = q.item.get(req.params.id, req.householdId);
    if (!item) throw new HttpError(404, 'Item not found');
    if (req.body.done) db.prepare('UPDATE list_items SET done_at = ?, done_by = ? WHERE id = ?').run(now(), req.member.id, item.id);
    else db.prepare('UPDATE list_items SET done_at = NULL, done_by = NULL WHERE id = ?').run(item.id);
    changed(req.householdId, 'items');
    res.json({ ok: true });
  });

  app.delete('/api/items/:id', auth, (req, res) => {
    const item = q.item.get(req.params.id, req.householdId);
    if (!item) throw new HttpError(404, 'Item not found');
    db.prepare('DELETE FROM list_items WHERE id = ?').run(item.id);
    changed(req.householdId, 'items');
    res.json({ ok: true });
  });

  // ---------- tags ----------

  app.post('/api/tags', auth, (req, res) => {
    const type = req.body.type;
    const config = validateTagConfig(req.householdId, type, req.body.config);
    const id = newId(7);
    db.prepare(`INSERT INTO tags (id, household_id, name, icon, type, config, notify, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, req.householdId, text(req.body.name, 'Tag name', 40), optionalText(req.body.icon, '🏷️', 8),
        type, JSON.stringify(config), req.body.notify === false ? 0 : 1, now());
    changed(req.householdId, 'tag');
    res.status(201).json({ id, url: tagUrl(req, id) });
  });

  app.patch('/api/tags/:id', auth, (req, res) => {
    const tag = q.tag.get(req.params.id, req.householdId);
    if (!tag) throw new HttpError(404, 'Tag not found');
    const config = req.body.config ? validateTagConfig(req.householdId, tag.type, req.body.config) : JSON.parse(tag.config);
    const state = tag.type === 'status' ? Math.min(tag.state, config.states.length - 1) : tag.state;
    db.prepare('UPDATE tags SET name = ?, icon = ?, config = ?, notify = ?, state = ? WHERE id = ?').run(
      req.body.name === undefined ? tag.name : text(req.body.name, 'Tag name', 40),
      optionalText(req.body.icon, tag.icon, 8),
      JSON.stringify(config),
      req.body.notify === undefined ? tag.notify : (req.body.notify ? 1 : 0),
      state, tag.id);
    changed(req.householdId, 'tag');
    res.json({ ok: true });
  });

  app.delete('/api/tags/:id', auth, (req, res) => {
    const tag = q.tag.get(req.params.id, req.householdId);
    if (!tag) throw new HttpError(404, 'Tag not found');
    db.prepare('DELETE FROM tags WHERE id = ?').run(tag.id);
    changed(req.householdId, 'tag');
    res.json({ ok: true });
  });

  // Public: the QR only encodes the tag URL, which the caller already has.
  app.get('/api/tags/:id/qr.svg', async (req, res, next) => {
    try {
      if (!/^[\w-]{1,20}$/.test(req.params.id)) throw new HttpError(400, 'Bad tag id');
      const svg = await QRCode.toString(tagUrl(req, req.params.id), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
      res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(svg);
    } catch (err) {
      next(err);
    }
  });

  /**
   * The heart of the app: someone tapped a tag (or pressed its button in the app).
   * Outcomes: 'done' (action recorded), 'already' (item already on the list),
   * 'duplicate' (task was done moments ago; resend with force=true to log anyway).
   */
  app.post('/api/tags/:id/tap', auth, (req, res) => {
    const tag = q.tag.get(req.params.id, req.householdId);
    if (!tag) throw new HttpError(404, 'This tag is not set up for your household');
    const config = JSON.parse(tag.config);
    const member = req.member;
    const via = req.body?.via === 'app' ? 'app' : 'tag';
    const tz = safeTimeZone(req.body?.tz);
    const memberName = (id) => q.member.get(id, req.householdId)?.name ?? 'Someone';

    if (tag.type === 'list') {
      const list = q.list.get(config.listId, req.householdId);
      if (!list) throw new HttpError(409, 'The list for this tag was deleted');
      const existing = q.openItemByText.get(list.id, config.item);
      if (existing) {
        return res.json({
          outcome: 'already', tag: serializeTag(tag),
          message: `${config.item} is already on ${list.name}`,
          detail: `Added by ${existing.added_by === member.id ? 'you' : memberName(existing.added_by)}`,
          since: existing.added_at,
        });
      }
      const itemId = newId();
      const event = tx(db, () => {
        q.insertItem.run(itemId, list.id, config.item, member.id, now());
        return logEvent(member, { tagId: tag.id, kind: 'list_add', message: `added ${config.item} to ${list.name}`, meta: { itemId, via } });
      });
      notify(member, tag, `${list.icon} ${config.item} → ${list.name}`, `Added by ${member.name}`);
      changed(req.householdId, 'tap');
      return res.json({ outcome: 'done', tag: serializeTag(tag), event, message: `Added ${config.item} to ${list.name}` });
    }

    if (tag.type === 'task') {
      const last = q.lastTagEvent.get(tag.id);
      const guardMs = (config.guardMinutes ?? DEFAULT_GUARD_MINUTES) * 60_000;
      if (!req.body?.force && last && now() - last.created_at < guardMs) {
        return res.json({
          outcome: 'duplicate', tag: serializeTag(tag),
          message: `${tag.name} was already done`,
          detail: `by ${last.member_id === member.id ? 'you' : memberName(last.member_id)}`,
          since: last.created_at,
        });
      }
      if (config.slots?.length) return tapSlot({ req, res, tag, config, member, via, tz, memberName });
      const event = logEvent(member, { tagId: tag.id, kind: 'task_done', message: `logged ${tag.name}`, meta: { via } });
      notify(member, tag, `${tag.icon} ${tag.name} — done`, `${member.name} just took care of it`);
      changed(req.householdId, 'tap');
      return res.json({ outcome: 'done', tag: serializeTag(tag), event, message: `${tag.name} logged` });
    }

    // status: advance to the next state, wrapping around.
    const prev = tag.state;
    const next = (prev + 1) % config.states.length;
    const event = tx(db, () => {
      db.prepare('UPDATE tags SET state = ? WHERE id = ?').run(next, tag.id);
      return logEvent(member, { tagId: tag.id, kind: 'status_set', message: `set ${tag.name} to ${config.states[next]}`, meta: { prev, next, via } });
    });
    notify(member, tag, `${tag.icon} ${tag.name}: ${config.states[next]}`, `Updated by ${member.name}`);
    changed(req.householdId, 'tap');
    res.json({ outcome: 'done', tag: serializeTag({ ...tag, state: next }), event, message: `${tag.name}: ${config.states[next]}` });
  });

  /**
   * A task with daily times (e.g. Morning 08:00 / Evening 20:00). A tap fills the slot nearest
   * to now. If that slot is already done, it's probably a double dose, so warn first;
   * "log anyway" then fills a missed slot, or records an extra one.
   */
  function tapSlot({ req, res, tag, config, member, via, tz, memberName }) {
    const today = slotsToday(tag.id, config, tz);
    const distance = (slot) => Math.abs(slotMinutes(slot.time) - today.minutes);
    const nearest = [...today.slots].sort((a, b) => distance(a) - distance(b))[0];
    const who = (e) => (e.member_id === member.id ? 'you' : memberName(e.member_id));

    if (nearest.done && !req.body?.force) {
      const allDone = today.slots.every((sl) => sl.done);
      return res.json({
        outcome: 'duplicate', tag: serializeTag(tag, tz),
        message: allDone ? `All of today's ${tag.name} is done` : `${tag.name} (${nearest.name}) was already done`,
        detail: `${nearest.name} by ${who(nearest.done)}`,
        since: nearest.done.created_at,
      });
    }
    const slot = nearest.done ? [...today.slots].filter((sl) => !sl.done).sort((a, b) => distance(a) - distance(b))[0] : nearest;
    const label = slot ? slot.name : 'extra';
    const event = logEvent(member, {
      tagId: tag.id, kind: 'task_done', message: `logged ${tag.name} (${label})`,
      meta: { via, ...(slot && { slot: slot.name, date: today.date }) },
    });
    const remaining = today.slots.filter((sl) => !sl.done && sl !== slot).map((sl) => sl.name);
    notify(member, tag, `${tag.icon} ${tag.name} (${label}) — done`,
      `${member.name} took care of it${remaining.length ? ` · still to do today: ${remaining.join(', ')}` : ' · all done for today'}`);
    changed(req.householdId, 'tap');
    return res.json({ outcome: 'done', tag: serializeTag(tag, tz), event, message: `${tag.name}: ${label} ✓` });
  }

  app.post('/api/events/:id/undo', auth, (req, res) => {
    const event = serializeEvent(q.event.get(req.params.id, req.householdId));
    if (!event) throw new HttpError(404, 'Nothing to undo');
    tx(db, () => {
      if (event.kind === 'list_add' && event.meta.itemId) {
        db.prepare('DELETE FROM list_items WHERE id = ? AND done_at IS NULL').run(event.meta.itemId);
      } else if (event.kind === 'status_set' && event.tag_id) {
        db.prepare('UPDATE tags SET state = ? WHERE id = ? AND state = ?').run(event.meta.prev, event.tag_id, event.meta.next);
      } else if (event.kind !== 'task_done') {
        throw new HttpError(400, 'This activity cannot be undone');
      }
      db.prepare('DELETE FROM events WHERE id = ?').run(event.id);
    });
    changed(req.householdId, 'undo');
    res.json({ ok: true });
  });

  // ---------- push ----------

  app.post('/api/push/subscribe', auth, (req, res) => {
    const sub = req.body.subscription;
    if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) throw new HttpError(400, 'Invalid subscription');
    db.prepare(`INSERT INTO push_subscriptions (endpoint, member_id, keys, created_at) VALUES (?, ?, ?, ?)
                ON CONFLICT(endpoint) DO UPDATE SET member_id = excluded.member_id, keys = excluded.keys`)
      .run(String(sub.endpoint), req.member.id, JSON.stringify(sub.keys), now());
    res.json({ ok: true });
  });

  app.post('/api/push/unsubscribe', auth, (req, res) => {
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND member_id = ?').run(String(req.body.endpoint ?? ''), req.member.id);
    res.json({ ok: true });
  });

  // ---------- static + SPA ----------

  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));
  app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));
  app.get(['/t/:id', '/app/*'], (_req, res) => res.sendFile(join(PUBLIC_DIR, 'index.html')));

  app.use((err, _req, res, _next) => {
    const status = err.status ?? err.statusCode ?? 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? 'Something went wrong' : err.message });
  });

  return app;
}
