// TapHouse client: a dependency-free single-page app.

import { captureUpkeep, openIdeas, renderUpkeep, scheduleText, upkeepConfig, upkeepFields, upkeepRow, upkeepTags } from './upkeep.js';
import { carAlerts, openLogSheet, renderCar, selectCar } from './car.js';

const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');
const tabs = $('#tabs');
const sheet = $('#sheet');
const sheetBody = $('#sheet-body');
const TOKEN_KEY = 'taphouse.token';
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const SLOT_GRACE_MINUTES = 60;

let state = null;        // last /api/state payload
let tapResult = null;    // result of the tag tap that opened this page
let listId = null;       // selected list on the Lists tab

const TEMPLATES = [
  { icon: '🥛', name: 'Out of milk', type: 'list', item: 'Milk', notify: false },
  { icon: '🥚', name: 'Out of eggs', type: 'list', item: 'Eggs', notify: false },
  { icon: '☕', name: 'Out of coffee', type: 'list', item: 'Coffee', notify: false },
  { icon: '💊', name: 'Dog meds', type: 'task', guardMinutes: 120, slots: [{ name: 'Morning', time: '08:00' }, { name: 'Evening', time: '20:00' }] },
  { icon: '🐕', name: 'Fed the dog', type: 'task', guardMinutes: 120, slots: [{ name: 'Breakfast', time: '07:30' }, { name: 'Dinner', time: '18:00' }] },
  { icon: '🚶', name: 'Walked the dog', type: 'task', intervalHours: 8, guardMinutes: 30 },
  { icon: '🗑️', name: 'Trash out', type: 'task', intervalHours: 168, guardMinutes: 60 },
  { icon: '🪴', name: 'Watered plants', type: 'task', intervalHours: 72, guardMinutes: 60 },
  { icon: '👕', name: 'Laundry', type: 'status', states: ['Washing', 'In the dryer', 'Ready to fold', 'Put away'] },
  { icon: '🍽️', name: 'Dishwasher', type: 'status', states: ['Dirty', 'Running', 'Clean — unload me'] },
  { icon: '🧹', name: 'Upkeep chore', type: 'upkeep', everyDays: 30, notify: false },
  { icon: '✨', name: 'Custom tag', type: 'task', intervalHours: 0, guardMinutes: 30 },
];

// ---------- utilities ----------

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function timeAgo(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

function duration(ms) {
  const m = Math.round(Math.abs(ms) / 60000);
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hr`;
  return `${Math.round(h / 24)} days`;
}

const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const slotMinutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const slotClock = (time) => new Date(2000, 0, 1, ...time.split(':').map(Number)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const localDate = () => new Date().toLocaleDateString('en-CA');
const memberById = (id) => state?.members.find((m) => m.id === id);
const nameOf = (id) => (id === state?.me.id ? 'You' : memberById(id)?.name ?? 'Someone');
const tagUrl = (id) => `${location.origin}/t/${id}`;

function avatar(id) {
  const m = memberById(id);
  return `<span class="avatar" style="background:${esc(m?.color ?? '#a8a29e')}">${esc((m?.name ?? '?')[0].toUpperCase())}</span>`;
}

function toast(message, action) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(message)}</span>${action ? `<button>${esc(action.label)}</button>` : ''}`;
  el.hidden = false;
  if (action) el.querySelector('button').onclick = () => { el.hidden = true; action.run(); };
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, action ? 6000 : 3000);
}

async function api(path, { method, body } = {}) {
  const token = localStorage.getItem(TOKEN_KEY);
  const res = await fetch(path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && token) {
    localStorage.removeItem(TOKEN_KEY);
    state = null;
    route();
  }
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

let loadedVersion = null;

async function refresh() {
  state = await api(`/api/state?tz=${encodeURIComponent(TZ)}`);
  // A new deploy: reload to pick up the new app, unless someone is mid-way through a form.
  if (loadedVersion && state.version !== loadedVersion && !sheet.open) location.reload();
  loadedVersion ??= state.version;
  return state;
}

// Debounced refresh + re-render for live updates.
let refreshTimer;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    try { await refresh(); render(); } catch { /* offline; next event will retry */ }
  }, 150);
}

let source;
function connectLive() {
  source?.close();
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) return;
  source = new EventSource(`/api/live?token=${encodeURIComponent(token)}`);
  source.addEventListener('changed', scheduleRefresh);
  source.addEventListener('open', scheduleRefresh); // catch up after reconnects
}

// Keep due/overdue badges current even when nothing else changes.
setInterval(() => {
  if (document.visibilityState === 'visible' && state && currentTab() === 'home' && !tapResult && !sheet.open) scheduleRefresh();
}, 60_000);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state) scheduleRefresh();
});

// ---------- routing ----------

const tagIdFromPath = () => location.pathname.match(/^\/t\/([\w-]+)/)?.[1];
const currentTab = () => (location.hash.slice(1) || 'home');

async function route() {
  const tagId = tagIdFromPath();
  if (!localStorage.getItem(TOKEN_KEY)) return renderOnboarding(tagId);
  if (!state) {
    app.innerHTML = '<p class="muted">Loading…</p>';
    try { await refresh(); } catch (err) { return renderError(err); }
    connectLive();
  }
  if (tagId) {
    // Leave the /t/ URL right away so a refresh can't repeat the tap.
    history.replaceState(null, '', '/#home');
    await performTap(tagId);
  }
  render();
}

window.addEventListener('hashchange', () => { tapResult = null; render(); });

function render() {
  if (!state) return;
  document.title = `TapHouse · ${state.household.name}`;
  if (tapResult) return renderTapResult();

  tabs.hidden = false;
  document.body.classList.remove('no-tabs');
  const tab = currentTab();
  for (const a of tabs.querySelectorAll('a')) a.classList.toggle('active', a.dataset.tab === tab);

  // Preserve focus/caret across live re-renders.
  const active = document.activeElement;
  const keep = active?.id && app.contains(active) ? { id: active.id, value: active.value, pos: active.selectionStart } : null;

  ({ home: renderHome, lists: renderLists, upkeep: renderUpkeep, car: renderCar, activity: renderActivity, setup: renderSetup }[tab] ?? renderHome)();

  if (keep) {
    const el = document.getElementById(keep.id);
    if (el) { el.value = keep.value; el.focus(); try { el.setSelectionRange(keep.pos, keep.pos); } catch { /* not a text input */ } }
  }
}

function renderError(err) {
  tabs.hidden = true;
  app.innerHTML = `<div class="tap-result"><div class="status-ring ring-error">⚠️</div>
    <h1>Couldn't connect</h1><p class="muted">${esc(err.message)}</p>
    <div class="actions"><button onclick="location.reload()">Try again</button></div></div>`;
}

// ---------- onboarding ----------

function renderOnboarding(pendingTag) {
  tabs.hidden = true;
  document.body.classList.add('no-tabs');
  app.innerHTML = `
    <div class="hero">
      <div class="logo">🏡</div>
      <h1>TapHouse</h1>
      <p class="muted">Stick NFC tags around the house. Tap one and everyone in the household knows right away.</p>
      ${pendingTag ? '<p class="pill warn">Sign in once on this browser and your tap will be saved.</p>' : ''}
    </div>
    <div class="stack">
      <form class="card" id="join-form">
        <h2 style="margin-top:0">Join your household</h2>
        <label for="invite">Invite code</label>
        <input id="invite" autocomplete="off" autocapitalize="characters" placeholder="e.g. K7MX2Q" required>
        <div id="join-step2"></div>
        <div class="error" id="join-error"></div>
        <button class="block" style="margin-top:12px" id="join-btn">Continue</button>
      </form>
      <form class="card" id="create-form">
        <h2 style="margin-top:0">…or start a new one</h2>
        <label for="c-name">Your name</label>
        <input id="c-name" required maxlength="40" placeholder="e.g. Sam">
        <label for="c-house">Household name</label>
        <input id="c-house" maxlength="60" placeholder="e.g. The Patel House">
        <div class="error" id="create-error"></div>
        <button class="block secondary" style="margin-top:12px">Create household</button>
      </form>
    </div>`;

  const signedIn = async (token) => {
    localStorage.setItem(TOKEN_KEY, token);
    state = null;
    await route();
  };

  $('#create-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const { token } = await api('/api/households', { body: { memberName: $('#c-name').value, householdName: $('#c-house').value } });
      await signedIn(token);
    } catch (err) { $('#create-error').textContent = err.message; }
  };

  let lookup = null;
  $('#join-form').onsubmit = async (e) => {
    e.preventDefault();
    const err = $('#join-error');
    err.textContent = '';
    try {
      const inviteCode = $('#invite').value;
      if (!lookup) {
        lookup = await api('/api/join/lookup', { body: { inviteCode } });
        $('#invite').readOnly = true;
        $('#join-step2').innerHTML = `
          <p style="margin-top:14px">Joining <b>${esc(lookup.householdName)}</b>. Who are you?</p>
          <div class="stack">
            ${lookup.members.map((m) => `<label class="check card"><input type="radio" name="who" value="${esc(m.id)}"> ${esc(m.name)} <span class="muted small">(already a member)</span></label>`).join('')}
            <label class="check card"><input type="radio" name="who" value="" checked> I'm new here</label>
          </div>
          <div id="new-name"><label for="j-name">Your name</label><input id="j-name" maxlength="40" placeholder="e.g. Alex"></div>`;
        $('#join-step2').onchange = () => { $('#new-name').hidden = !!$('input[name=who]:checked').value; };
        $('#join-btn').textContent = 'Join';
        return;
      }
      const memberId = $('input[name=who]:checked').value;
      const { token } = await api('/api/join', { body: { inviteCode, memberId: memberId || undefined, memberName: $('#j-name')?.value } });
      await signedIn(token);
    } catch (e2) { err.textContent = e2.message; }
  };
}

// ---------- tapping ----------

async function performTap(tagId, { force = false, fromApp = false } = {}) {
  try {
    const res = await api(`/api/tags/${tagId}/tap`, { body: { force, via: fromApp ? 'app' : 'tag', tz: TZ } });
    await refresh();
    if (res.outcome === 'vehicle') {
      // A car tag opens that car's log form rather than recording anything itself.
      selectCar(res.vehicleId);
      if (location.hash !== '#car') history.replaceState(null, '', '/#car');
      render();
      openLogSheet(res.vehicleId);
      return;
    }
    // In-app taps that succeed just toast; anything needing attention gets the full screen.
    if (fromApp && res.outcome === 'done') toast(res.message, { label: 'Undo', run: () => undo(res.event.id) });
    else tapResult = { ...res, tagId };
  } catch (err) {
    tapResult = { outcome: 'error', message: err.message, tagId };
  }
  render();
}

async function undo(eventId) {
  try {
    await api(`/api/events/${eventId}/undo`, { body: {} });
    await refresh();
    tapResult = null;
    render();
    toast('Undone');
  } catch (err) { toast(err.message); }
}

function renderTapResult() {
  tabs.hidden = true;
  document.body.classList.add('no-tabs');
  const r = tapResult;
  const tag = r.tag;
  const ring = { done: ['ring-done', '✓'], already: ['ring-warn', '👍'], duplicate: ['ring-warn', '⚠️'], error: ['ring-error', '✕'] }[r.outcome];
  let sub = '';
  if (r.outcome === 'done') sub = `Saved at ${clock(r.event.created_at)}${tag?.notify ? ' · the household has been notified' : ''}`;
  if (r.outcome === 'already' || r.outcome === 'duplicate') sub = `${r.detail} · ${timeAgo(r.since)} (${clock(r.since)})`;

  app.innerHTML = `
    <div class="tap-result">
      <div class="status-ring ${ring[0]}">${r.outcome === 'done' && tag ? esc(tag.icon) : ring[1]}</div>
      <h1>${esc(r.message)}</h1>
      <p class="muted">${esc(sub)}</p>
      ${r.outcome === 'duplicate' ? '<p class="pill warn">Double-check before doing it again</p>' : ''}
      <div class="actions">
        ${r.outcome === 'duplicate' ? '<button class="secondary" id="force">Log it again anyway</button>' : ''}
        <button id="done">Done</button>
        ${r.outcome === 'done' ? '<button class="ghost" id="undo">Undo</button>' : ''}
      </div>
    </div>`;
  $('#done').onclick = () => { tapResult = null; location.hash = '#home'; render(); };
  $('#undo')?.addEventListener('click', () => undo(r.event.id));
  $('#force')?.addEventListener('click', () => { tapResult = null; performTap(r.tagId, { force: true }); });
}

// ---------- home board ----------

/** Today's slots for a task with daily times, each marked done / missed / upcoming. */
function slotsNow(tag) {
  const fresh = tag.today?.date === localDate();
  const d = new Date();
  const nowMin = d.getHours() * 60 + d.getMinutes();
  return tag.config.slots.map((slot) => {
    const done = fresh ? tag.today.slots.find((x) => x.name === slot.name)?.done : null;
    const min = slotMinutes(slot.time);
    return { ...slot, done, missed: !done && nowMin > min + SLOT_GRACE_MINUTES, dueSoon: !done && nowMin >= min - SLOT_GRACE_MINUTES && nowMin <= min + SLOT_GRACE_MINUTES };
  });
}

function slotStatus(tag) {
  const slots = slotsNow(tag);
  const chips = slots.map((sl) => (sl.done
    ? `<span class="pill ok">✓ ${esc(sl.name)} · ${esc(nameOf(sl.done.member_id))} ${clock(sl.done.created_at)}</span>`
    : `<span class="pill ${sl.missed ? 'danger' : sl.dueSoon ? 'warn' : 'plain'}">${esc(sl.name)} · ${sl.missed ? 'missed' : slotClock(sl.time)}</span>`)).join(' ');
  const missed = slots.filter((sl) => sl.missed);
  if (missed.length) return { rank: 0, cls: 'overdue', chips, summary: `${missed.map((sl) => sl.name).join(' & ')} not done yet` };
  if (slots.some((sl) => sl.dueSoon)) return { rank: 1, cls: 'due-soon', chips, summary: 'Due now' };
  const done = slots.filter((sl) => sl.done).length;
  return { rank: done === slots.length ? 3 : 2, chips, summary: done === slots.length ? 'All done for today' : `${done} of ${slots.length} done today` };
}

function taskStatus(tag) {
  if (tag.config.slots?.length) return slotStatus(tag);
  const last = tag.lastEvent;
  const interval = tag.config.intervalHours * 3600_000;
  if (!interval) return { rank: 3, pill: last ? '' : '<span class="pill plain">Not done yet</span>' };
  if (!last) return { rank: 1, pill: '<span class="pill warn">Not done yet</span>' };
  const dueIn = last.created_at + interval - Date.now();
  if (dueIn < 0) return { rank: 0, cls: 'overdue', pill: `<span class="pill danger">Overdue by ${duration(dueIn)}</span>` };
  if (dueIn < interval * 0.15) return { rank: 1, cls: 'due-soon', pill: `<span class="pill warn">Due in ${duration(dueIn)}</span>` };
  return { rank: 2, pill: `<span class="pill ok">Next in ${duration(dueIn)}</span>` };
}

function renderHome() {
  const tasks = state.tags.filter((t) => t.type === 'task').map((t) => ({ t, s: taskStatus(t) }))
    .sort((a, b) => a.s.rank - b.s.rank || (a.t.lastEvent?.created_at ?? 0) - (b.t.lastEvent?.created_at ?? 0));
  const statuses = state.tags.filter((t) => t.type === 'status');
  const openByList = state.lists.map((l) => ({ l, n: state.items.filter((i) => i.list_id === l.id && !i.done_at).length }));
  const upkeepDue = upkeepTags().filter((t) => t.upkeep.state === 'overdue' || t.upkeep.state === 'due');
  const cars = carAlerts();
  const overdue = tasks.filter((x) => x.s.rank === 0).length + upkeepDue.filter((t) => t.upkeep.state === 'overdue').length;

  app.innerHTML = `
    <div class="row"><h1 class="grow">${esc(state.household.name)}</h1>
      ${state.tags.length ? '<button class="sm secondary" id="add-tag" aria-label="Add a tag">＋ Add</button>' : ''}</div>
    ${overdue ? `<p class="pill danger">${overdue} overdue</p>` : ''}
    ${state.tags.length === 0 ? `
      <div class="card empty">
        <p style="font-size:2.4rem;margin:0">🏷️</p>
        <p><b>No tags yet.</b> Set up your first one: “Out of milk” on the fridge, or “Dog meds” by the pill bottle.</p>
        <button id="first-tag">Set up a tag</button>
      </div>` : ''}

    ${tasks.length ? `<h2>Tasks</h2><div class="cards two">${tasks.map(({ t, s }) => `
      <div class="card tile ${s.cls ?? ''}">
        <div class="row">
          <div class="icon">${esc(t.icon)}</div>
          <div class="grow">
            <div class="title">${esc(t.name)}</div>
            ${s.chips ? `
            <div class="small muted">${esc(s.summary)}</div>
            <div class="slots">${s.chips}</div>` : `
            <div class="small muted">${t.lastEvent ? `${esc(nameOf(t.lastEvent.member_id))} · ${timeAgo(t.lastEvent.created_at)} (${clock(t.lastEvent.created_at)})` : 'Never logged'}</div>
            <div style="margin-top:6px">${s.pill}</div>`}
          </div>
          <button class="sm" data-tap="${esc(t.id)}" aria-label="Mark ${esc(t.name)} done">Done</button>
        </div>
      </div>`).join('')}</div>` : ''}

    ${statuses.length ? `<h2>Status</h2><div class="cards two">${statuses.map((t) => {
      const states = t.config.states;
      return `
      <div class="card tile">
        <div class="row">
          <div class="icon">${esc(t.icon)}</div>
          <div class="grow">
            <div class="title">${esc(t.name)}</div>
            <div style="margin:4px 0"><span class="pill">${esc(states[t.state])}</span></div>
            <div class="small muted">${t.lastEvent ? `${esc(nameOf(t.lastEvent.member_id))} · ${timeAgo(t.lastEvent.created_at)}` : 'Not updated yet'}</div>
          </div>
          <button class="sm secondary" data-tap="${esc(t.id)}" aria-label="Set ${esc(t.name)} to ${esc(states[(t.state + 1) % states.length])}">→ ${esc(states[(t.state + 1) % states.length])}</button>
        </div>
      </div>`;
    }).join('')}</div>` : ''}

    ${upkeepDue.length ? `<div class="row"><h2 class="grow">Upkeep due</h2><a class="small" href="#upkeep">See all →</a></div>
      <div class="card">${upkeepDue.slice(0, 5).map(upkeepRow).join('')}</div>` : ''}

    ${cars.services.length || cars.toCheck ? `<div class="row"><h2 class="grow">Car</h2><a class="small" href="#car">Open →</a></div>
      <a class="card tile" href="#car" style="display:block;text-decoration:none;color:inherit">
        ${cars.services.map((a) => `<div class="row" style="margin:2px 0"><span>${esc(a.vehicle.icon)}</span>
          <span class="grow">${state.vehicles.length > 1 ? `<b>${esc(a.vehicle.name)}</b> · ` : ''}${esc(a.text)}</span>
          <span class="pill ${a.overdue ? 'danger' : 'warn'}">${a.overdue ? 'Overdue' : 'Soon'}</span></div>`).join('')}
        ${cars.toCheck ? `<div class="row" style="margin:2px 0"><span>🧾</span><span class="grow">${cars.toCheck} receipt${cars.toCheck === 1 ? '' : 's'} to check</span></div>` : ''}
      </a>` : ''}

    <h2>Lists</h2>
    <div class="cards two">${openByList.map(({ l, n }) => `
      <a class="card tile row" href="#lists" data-list="${esc(l.id)}" style="text-decoration:none;color:inherit">
        <div class="icon">${esc(l.icon)}</div>
        <div class="grow"><div class="title">${esc(l.name)}</div>
        <div class="small muted">${n ? `${n} item${n === 1 ? '' : 's'} to get` : 'All stocked up'}</div></div>
        ${n ? `<span class="badge">${n}</span>` : ''}
      </a>`).join('')}</div>

    ${state.events.length ? `<div class="row"><h2 class="grow">Latest</h2><a class="small" href="#activity">All activity →</a></div><div class="card feed">${state.events.slice(0, 4).map(eventRow).join('')}</div>` : ''}`;

  $('#first-tag')?.addEventListener('click', () => openTagEditor());
  $('#add-tag')?.addEventListener('click', () => openTagEditor());
}

// ---------- lists ----------

function renderLists() {
  if (!state.lists.some((l) => l.id === listId)) listId = state.lists[0]?.id;
  const list = state.lists.find((l) => l.id === listId);
  const items = state.items.filter((i) => i.list_id === listId);
  const open = items.filter((i) => !i.done_at);
  const done = items.filter((i) => i.done_at);

  app.innerHTML = `
    <h1>Lists</h1>
    <div class="chips">
      ${state.lists.map((l) => `<button class="chip" data-pick-list="${esc(l.id)}" aria-pressed="${l.id === listId}">${esc(l.icon)} ${esc(l.name)}</button>`).join('')}
      <button class="chip" id="new-list">＋ New list</button>
    </div>
    ${list ? `
      <form class="row" id="add-item" style="margin:14px 0">
        <input id="item-text" placeholder="Add to ${esc(list.name)}…" maxlength="80" autocomplete="off" enterkeyhint="done">
        <button aria-label="Add">Add</button>
      </form>
      <div class="card">
        ${open.length ? open.map(itemRow).join('') : '<p class="empty">Nothing on this list. Tap a tag or add something above.</p>'}
      </div>
      ${done.length ? `<h2>Got it (last 24 hours)</h2><div class="card">${done.map(itemRow).join('')}</div>` : ''}
      <p style="margin-top:20px"><button class="ghost" id="delete-list">Delete “${esc(list.name)}” list</button></p>
    ` : '<p class="empty">No lists yet.</p>'}`;

  $('#add-item')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#item-text');
    if (!input.value.trim()) return;
    try {
      const res = await api(`/api/lists/${listId}/items`, { body: { text: input.value } });
      if (res.already) toast('Already on the list');
      input.value = '';
      await refresh();
      render();
    } catch (err) { toast(err.message); }
  });
  $('#new-list').onclick = async () => {
    const name = prompt('List name (e.g. Costco, Target, Pharmacy)');
    if (!name?.trim()) return;
    try { const { id } = await api('/api/lists', { body: { name } }); listId = id; await refresh(); render(); } catch (err) { toast(err.message); }
  };
  $('#delete-list')?.addEventListener('click', async () => {
    if (!confirm(`Delete the ${list.name} list and everything on it?`)) return;
    try { await api(`/api/lists/${listId}`, { method: 'DELETE' }); await refresh(); render(); } catch (err) { toast(err.message); }
  });
}

function itemRow(i) {
  const who = i.done_at ? `Got by ${nameOf(i.done_by)} · ${timeAgo(i.done_at)}` : `${nameOf(i.added_by)} · ${timeAgo(i.added_at)}`;
  return `<div class="item ${i.done_at ? 'done' : ''}">
    <input type="checkbox" data-item="${esc(i.id)}" ${i.done_at ? 'checked' : ''} aria-label="${esc(i.text)}">
    <div class="grow"><div class="text">${esc(i.text)}</div><div class="small muted">${esc(who)}</div></div>
    <button class="ghost sm" data-del-item="${esc(i.id)}" aria-label="Remove ${esc(i.text)}">✕</button>
  </div>`;
}

// ---------- activity ----------

const UNDOABLE = new Set(['list_add', 'task_done', 'status_set', 'upkeep_done']);

function eventRow(e) {
  const tag = e.tag_id && state.tags.find((t) => t.id === e.tag_id);
  const canUndo = UNDOABLE.has(e.kind) && Date.now() - e.created_at < 3600_000;
  return `<div class="event">
    ${avatar(e.member_id)}
    <div class="grow">
      <div><b>${esc(nameOf(e.member_id))}</b> ${esc(e.message)}</div>
      <div class="small muted">${timeAgo(e.created_at)} · ${clock(e.created_at)}${tag && e.meta.via !== 'app' ? ' · 🏷️ tag tap' : ''}</div>
    </div>
    ${canUndo ? `<button class="ghost sm" data-undo="${esc(e.id)}">Undo</button>` : ''}
  </div>`;
}

function renderActivity() {
  let lastDay = '';
  const rows = state.events.map((e) => {
    const day = new Date(e.created_at).toDateString();
    const label = day === new Date().toDateString() ? 'Today'
      : day === new Date(Date.now() - 864e5).toDateString() ? 'Yesterday'
        : new Date(e.created_at).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
    const head = day !== lastDay ? `<div class="day">${esc(label)}</div>` : '';
    lastDay = day;
    return head + eventRow(e);
  }).join('');
  app.innerHTML = `<h1>Activity</h1>${rows ? `<div class="card feed">${rows}</div>` : '<p class="empty">Nothing yet. Taps show up here as they happen.</p>'}`;
}

// ---------- setup ----------

const TYPE_LABEL = { list: 'Adds to a list', task: 'Logs a task', status: 'Cycles a status', upkeep: 'Upkeep chore', vehicle: 'Opens a car log' };

function describeTag(t) {
  if (t.type === 'list') return `Adds “${t.config.item}” to ${state.lists.find((l) => l.id === t.config.listId)?.name ?? 'a deleted list'}`;
  if (t.type === 'task' && t.config.slots?.length) return `Daily at ${t.config.slots.map((sl) => `${slotClock(sl.time)} (${sl.name})`).join(', ')}`;
  if (t.type === 'upkeep') return `Upkeep · ${scheduleText(t.config)}`;
  if (t.type === 'vehicle') return `Opens the log for the ${state.vehicles.find((v) => v.id === t.config.vehicleId)?.name ?? 'deleted car'}`;
  if (t.type === 'task') return t.config.intervalHours ? `Logs a task · repeats every ${duration(t.config.intervalHours * 3600_000)}` : 'Logs a task';
  return t.config.states.join(' → ');
}

function renderSetup() {
  const pushState = pushSupport();
  app.innerHTML = `
    <h1>Setup</h1>
    <div class="row"><h2 class="grow" style="margin:8px 0">NFC tags</h2><button class="sm" id="new-tag">＋ New tag</button></div>
    <div class="card">
      ${state.tags.length ? state.tags.map((t) => `
        <div class="item">
          <div class="icon" style="font-size:1.5rem;width:2rem;text-align:center">${esc(t.icon)}</div>
          <div class="grow"><div><b>${esc(t.name)}</b></div><div class="small muted">${esc(describeTag(t))}${t.notify ? ' · 🔔' : ''}</div></div>
          <button class="sm secondary" data-program="${esc(t.id)}">Write</button>
          <button class="ghost sm" data-edit-tag="${esc(t.id)}">Edit</button>
        </div>`).join('') : '<p class="empty">No tags yet.</p>'}
    </div>

    <h2>Notifications on this device</h2>
    <div class="card stack">
      <p class="small muted" style="margin:0">${esc(pushState.text)}</p>
      ${pushState.can ? `<button id="push-toggle" class="${pushState.on ? 'secondary' : ''}">${pushState.on ? 'Turn off notifications' : 'Turn on notifications'}</button>` : ''}
    </div>

    <h2>Household</h2>
    <div class="card stack">
      <div class="row"><div class="grow"><div class="small muted">Name</div><b>${esc(state.household.name)}</b></div><button class="ghost sm" id="rename-house">Rename</button></div>
      <div class="row"><div class="grow"><div class="small muted">Invite code</div><b style="font-size:1.4rem;letter-spacing:.15em">${esc(state.household.inviteCode)}</b></div>
        <button class="sm" id="share-invite">Share</button></div>
      <p class="hint" style="margin:0">Anyone with this code can join or sign in. Use it on each phone and browser you want to tap tags from.</p>
      <button class="ghost sm" id="rotate-invite" style="justify-self:start">Make a new code</button>
    </div>

    <h2>Members</h2>
    <div class="card">${state.members.map((m) => `
      <div class="item">${avatar(m.id)}<div class="grow"><b>${esc(m.name)}</b>${m.id === state.me.id ? ' <span class="muted small">(you)</span>' : ''}</div>
      ${m.id === state.me.id ? '<button class="ghost sm" id="rename-me">Rename</button>' : `<button class="ghost sm" data-remove-member="${esc(m.id)}">Remove</button>`}</div>`).join('')}
    </div>

    <p style="margin-top:24px"><button class="secondary block" id="logout">Sign out of this device</button></p>`;

  $('#new-tag').onclick = () => openTagEditor();
  $('#push-toggle')?.addEventListener('click', togglePush);
  $('#rename-house').onclick = () => promptAndSave('Household name', state.household.name, (name) => api('/api/household', { method: 'PATCH', body: { name } }));
  $('#rename-me').onclick = () => promptAndSave('Your name', state.me.name, (name) => api('/api/me', { method: 'PATCH', body: { name } }));
  $('#share-invite').onclick = async () => {
    const text = `Join our household on TapHouse: open ${location.origin} and enter code ${state.household.inviteCode}`;
    if (navigator.share) { try { await navigator.share({ text }); } catch { /* cancelled */ } } else { await navigator.clipboard.writeText(text); toast('Invite copied'); }
  };
  $('#rotate-invite').onclick = async () => {
    if (!confirm('Make a new invite code? The old one stops working; people already signed in stay signed in.')) return;
    await api('/api/household/invite-code', { body: {} }); await refresh(); render();
  };
  $('#logout').onclick = async () => {
    if (!confirm('Sign out of TapHouse on this device?')) return;
    try { await api('/api/logout', { body: {} }); } catch { /* already gone */ }
    localStorage.removeItem(TOKEN_KEY);
    source?.close();
    state = null;
    route();
  };
}

async function promptAndSave(label, current, save) {
  const value = prompt(label, current);
  if (!value?.trim() || value === current) return;
  try { await save(value); await refresh(); render(); } catch (err) { toast(err.message); }
}

// ---------- tag editor ----------

function openSheet(html) {
  sheetBody.innerHTML = html;
  if (!sheet.open) sheet.showModal();
}
const closeSheet = () => sheet.close();
sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(); });

const DRAFT_DEFAULTS = {
  notify: true, item: '', intervalHours: 0, guardMinutes: 30, states: ['Started', 'Done'], slots: [],
  everyDays: 30, month: null, day: 1, lastDone: 'unsure',
};

function openTagEditor(existing, preset = null) {
  const editing = !!existing;
  let draft = existing
    ? { ...DRAFT_DEFAULTS, lastDone: null, ...existing, ...existing.config }
    : preset ? { ...DRAFT_DEFAULTS, icon: '🧹', name: '', listId: state.lists[0]?.id, notify: preset.type !== 'upkeep', ...preset } : null;
  if (draft) draft.useSlots = draft.slots.length > 0;

  const draw = () => {
    if (!draft) {
      openSheet(`
        <div class="sheet-head"><h2>New tag</h2><button class="ghost" data-close>Close</button></div>
        <p class="muted small">Pick a starting point. You can change everything on the next screen.</p>
        <div class="templates">${TEMPLATES.map((t, i) => `<button data-template="${i}">${esc(t.icon)} ${esc(t.name)}</button>`).join('')}</div>`);
      sheetBody.querySelectorAll('[data-template]').forEach((b) => {
        b.onclick = () => {
          const t = TEMPLATES[b.dataset.template];
          draft = { ...DRAFT_DEFAULTS, listId: state.lists[0]?.id, ...t };
          draft.slots = draft.slots.map((sl) => ({ ...sl }));
          draft.useSlots = draft.slots.length > 0;
          if (t.name === 'Custom tag' || t.name === 'Upkeep chore') draft.name = '';
          draw();
        };
      });
      return;
    }

    openSheet(`
      <div class="sheet-head"><h2>${editing ? 'Edit tag' : 'New tag'}</h2><button class="ghost" data-close>Close</button></div>
      <form id="tag-form">
        <div class="row">
          <div style="width:72px"><label for="t-icon">Icon</label><input id="t-icon" value="${esc(draft.icon)}" maxlength="8" style="text-align:center;font-size:1.3rem"></div>
          <div class="grow"><label for="t-name">Name</label><input id="t-name" value="${esc(draft.name)}" maxlength="40" required placeholder="e.g. Dog meds"></div>
        </div>
        <label>When someone taps it</label>
        <div class="segmented" role="group">
          ${(draft.type === 'vehicle' ? ['vehicle'] : ['list', 'task', 'status', 'upkeep']).map((ty) => `<button type="button" data-type="${ty}" aria-pressed="${draft.type === ty}" ${editing ? 'disabled' : ''}>${TYPE_LABEL[ty]}</button>`).join('')}
        </div>
        ${draft.type === 'list' ? `
          <label for="t-item">Item to add</label><input id="t-item" value="${esc(draft.item)}" maxlength="80" required placeholder="e.g. Milk">
          <label for="t-list">To list</label>
          <select id="t-list">${state.lists.map((l) => `<option value="${esc(l.id)}" ${l.id === draft.listId ? 'selected' : ''}>${esc(l.icon)} ${esc(l.name)}</option>`).join('')}</select>
          <p class="hint">If it's already on the list, tapping again won't add a duplicate.</p>` : ''}
        ${draft.type === 'task' ? `
          <label for="t-interval">Repeats</label>
          <select id="t-interval">${[['times', 'At set times each day']].concat([[0, 'No schedule'], [4, 'Every 4 hours'], [8, 'Every 8 hours'], [12, 'Twice a day'], [24, 'Daily'], [48, 'Every 2 days'], [72, 'Every 3 days'], [168, 'Weekly'], [336, 'Every 2 weeks'], [720, 'Monthly']])
            .map(([v, l]) => `<option value="${v}" ${draft.useSlots ? (v === 'times' ? 'selected' : '') : Number(draft.intervalHours) === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
          ${draft.useSlots ? `
            <div class="stack" id="t-slots" style="margin-top:10px">${draft.slots.map((sl, i) => `
              <div class="row slot-row">
                <input class="slot-name grow" value="${esc(sl.name)}" maxlength="20" placeholder="e.g. Morning" aria-label="Name">
                <input class="slot-time" type="time" value="${esc(sl.time)}" style="width:8.5rem" aria-label="Time">
                <button type="button" class="ghost sm" data-del-slot="${i}" aria-label="Remove">✕</button>
              </div>`).join('')}
            </div>
            <button type="button" class="ghost sm" id="t-add-slot">＋ Add a time</button>
            <p class="hint">Each tap checks off the time closest to now, like the morning or evening dose. Home shows what's done today and flags anything missed.</p>`
          : `<p class="hint">Shows when it's due or overdue on the home screen.</p>`}
          <label for="t-guard">Warn if someone already did it within</label>
          <select id="t-guard">${[[0, 'Never warn'], [5, '5 minutes'], [30, '30 minutes'], [60, '1 hour'], [120, '2 hours'], [240, '4 hours'], [480, '8 hours']]
            .map(([v, l]) => `<option value="${v}" ${Number(draft.guardMinutes) === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <p class="hint">Stops double doses: a second tap inside this window asks before logging it again.</p>` : ''}
        ${draft.type === 'upkeep' ? upkeepFields(draft, editing) : ''}
        ${draft.type === 'vehicle' ? '<p class="hint">Tapping it opens the maintenance log for this car. Manage the car itself from the Car tab.</p>' : ''}
        ${draft.type === 'status' ? `
          <label for="t-states">States, one per line (each tap moves to the next)</label>
          <textarea id="t-states">${esc(draft.states.join('\n'))}</textarea>` : ''}
        <label class="check" style="margin-top:16px"><input type="checkbox" id="t-notify" ${draft.notify ? 'checked' : ''}> Send a notification to the others when tapped</label>
        <div class="error" id="t-error"></div>
        <div class="stack" style="margin-top:16px">
          <button class="block">${editing ? 'Save changes' : draft.type === 'upkeep' ? 'Add to Upkeep' : 'Save and write to a tag'}</button>
          ${editing ? '<button type="button" class="danger block" id="t-delete">Delete tag</button>' : ''}
        </div>
      </form>`);

    const capture = () => {
      draft.icon = $('#t-icon').value;
      draft.name = $('#t-name').value;
      draft.notify = $('#t-notify').checked;
      if ($('#t-item')) { draft.item = $('#t-item').value; draft.listId = $('#t-list').value; }
      if ($('#t-interval')) {
        draft.useSlots = $('#t-interval').value === 'times';
        if (!draft.useSlots) draft.intervalHours = Number($('#t-interval').value);
        draft.guardMinutes = Number($('#t-guard').value);
        if ($('#t-slots')) {
          draft.slots = [...sheetBody.querySelectorAll('.slot-row')].map((row) => ({ name: row.querySelector('.slot-name').value.trim(), time: row.querySelector('.slot-time').value }));
        }
      }
      if ($('#t-states')) draft.states = $('#t-states').value.split('\n').map((s) => s.trim()).filter(Boolean);
      if ($('#u-every')) captureUpkeep(draft);
    };
    $('#u-every')?.addEventListener('change', () => { capture(); draw(); });
    sheetBody.querySelectorAll('[data-type]').forEach((b) => { b.onclick = () => { capture(); draft.type = b.dataset.type; draw(); }; });
    $('#t-interval')?.addEventListener('change', () => {
      capture();
      if (draft.useSlots && !draft.slots.length) draft.slots = [{ name: 'Morning', time: '08:00' }, { name: 'Evening', time: '20:00' }];
      draw();
    });
    $('#t-add-slot')?.addEventListener('click', () => { capture(); draft.slots.push({ name: '', time: '12:00' }); draw(); });
    sheetBody.querySelectorAll('[data-del-slot]').forEach((b) => {
      b.onclick = () => { capture(); draft.slots.splice(Number(b.dataset.delSlot), 1); draw(); };
    });
    $('#t-delete')?.addEventListener('click', async () => {
      if (!confirm(`Delete “${existing.name}”? Its history stays in the activity feed.`)) return;
      await api(`/api/tags/${existing.id}`, { method: 'DELETE' });
      closeSheet(); await refresh(); render();
    });
    $('#tag-form').onsubmit = async (e) => {
      e.preventDefault();
      capture();
      const config = draft.type === 'list' ? { listId: draft.listId, item: draft.item }
        : draft.type === 'task' ? (draft.useSlots
          ? { guardMinutes: draft.guardMinutes, slots: draft.slots.filter((sl) => sl.name || sl.time) }
          : { intervalHours: draft.intervalHours, guardMinutes: draft.guardMinutes })
          : draft.type === 'upkeep' ? upkeepConfig(draft)
            : draft.type === 'vehicle' ? { vehicleId: draft.vehicleId }
              : { states: draft.states };
      const body = { name: draft.name, icon: draft.icon, type: draft.type, config, notify: draft.notify };
      try {
        if (editing) {
          await api(`/api/tags/${existing.id}`, { method: 'PATCH', body });
          closeSheet();
        } else if (draft.type === 'upkeep') {
          // Upkeep chores don't need a sticker; one can be written later from Setup.
          await api('/api/tags', { body });
          closeSheet();
          toast(`Added to Upkeep: ${draft.name}`);
        } else {
          const { id } = await api('/api/tags', { body });
          await refresh();
          openProgrammer(id);
        }
        await refresh(); render();
      } catch (err) { $('#t-error').textContent = err.message; }
    };
  };
  draw();
}

// ---------- writing the NFC tag ----------

function openProgrammer(tagId) {
  const tag = state.tags.find((t) => t.id === tagId);
  const url = tagUrl(tagId);
  const webNfc = 'NDEFReader' in window;
  openSheet(`
    <div class="sheet-head"><h2>${esc(tag?.icon ?? '🏷️')} Write “${esc(tag?.name ?? 'tag')}”</h2><button class="ghost" data-close>Done</button></div>
    <p class="muted small">Each tag just holds this link. Tapping it opens TapHouse and runs the action, on iPhone and Android.</p>
    <div class="url-box">${esc(url)}</div>
    <div class="row" style="margin:10px 0"><button class="secondary grow" id="copy-url">Copy link</button>
    ${webNfc ? '<button class="grow" id="write-nfc">Write to NFC tag</button>' : ''}</div>
    <div id="nfc-status" class="small"></div>
    ${webNfc ? '<p class="hint">Tap “Write to NFC tag”, then hold a blank tag against the back of your phone.</p>' : `
    <div class="card small">
      <b>On iPhone</b> (Apple doesn't let websites write tags):
      <ol class="steps">
        <li>Install the free <b>NFC Tools</b> app.</li>
        <li>Write → Add a record → <b>URL / URI</b> → paste the link above.</li>
        <li>Tap <b>Write</b> and hold the tag near the top of your phone.</li>
      </ol>
      <b>On Android</b>: open this page in Chrome to write tags directly from here.
    </div>`}
    <h2>No NFC tag? Print a QR code</h2>
    <img class="qr" src="/api/tags/${encodeURIComponent(tagId)}/qr.svg" alt="QR code for ${esc(tag?.name ?? 'tag')}">
    <p class="hint" style="text-align:center">Scanning it with the phone camera does the same thing as tapping.</p>`);

  $('#copy-url').onclick = async () => {
    try { await navigator.clipboard.writeText(url); toast('Link copied'); } catch { prompt('Copy this link', url); }
  };
  $('#write-nfc')?.addEventListener('click', async () => {
    const status = $('#nfc-status');
    status.textContent = 'Hold a tag against your phone…';
    try {
      await new window.NDEFReader().write({ records: [{ recordType: 'url', data: url }] });
      status.innerHTML = '<span class="pill ok">✓ Tag written. Stick it somewhere handy!</span>';
    } catch (err) {
      status.innerHTML = `<span class="pill danger">${esc(err.message || 'Could not write the tag')}</span>`;
    }
  });
}

// ---------- push notifications ----------

let pushSub = null;

function pushSupport() {
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent);
  if (!state?.vapidPublicKey) return { can: false, text: 'Notifications are not configured on the server.' };
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    return { can: false, text: ios && !standalone
      ? 'On iPhone, tap Share → “Add to Home Screen”, open TapHouse from there, then turn notifications on.'
      : 'This browser does not support notifications.' };
  }
  if (Notification.permission === 'denied') return { can: false, text: 'Notifications are blocked. Allow them for this site in your browser settings.' };
  return { can: true, on: !!pushSub, text: pushSub ? 'This device gets a ping when someone else taps a tag.' : 'Get a ping when someone else taps a tag (like when the dog gets his meds).' };
}

function base64ToBytes(b64) {
  const raw = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function togglePush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    if (pushSub) {
      await api('/api/push/unsubscribe', { body: { endpoint: pushSub.endpoint } });
      await pushSub.unsubscribe();
      pushSub = null;
    } else {
      if (await Notification.requestPermission() !== 'granted') throw new Error('Notifications were not allowed');
      pushSub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64ToBytes(state.vapidPublicKey) });
      await api('/api/push/subscribe', { body: { subscription: pushSub.toJSON() } });
      toast('Notifications on');
    }
  } catch (err) { toast(err.message); }
  render();
}

async function initServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js');
    pushSub = await reg.pushManager?.getSubscription();
    // Re-register the subscription in case the server forgot it.
    if (pushSub && localStorage.getItem(TOKEN_KEY)) api('/api/push/subscribe', { body: { subscription: pushSub.toJSON() } }).catch(() => {});
  } catch (err) { console.warn('service worker failed', err); }
}

// ---------- global event delegation ----------

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-tap],[data-undo],[data-item],[data-del-item],[data-pick-list],[data-list],[data-program],[data-edit-tag],[data-remove-member],[data-close]');
  if (!el) return;
  const d = el.dataset;
  try {
    if (d.close !== undefined) closeSheet();
    else if (d.tap) { el.disabled = true; await performTap(d.tap, { fromApp: true }); }
    else if (d.undo) await undo(d.undo);
    else if (d.item) {
      await api(`/api/items/${d.item}`, { method: 'PATCH', body: { done: el.checked } });
      await refresh(); render();
    } else if (d.delItem) {
      await api(`/api/items/${d.delItem}`, { method: 'DELETE' }); await refresh(); render();
    } else if (d.pickList) { listId = d.pickList; render(); }
    else if (d.list) { listId = d.list; }
    else if (d.program) openProgrammer(d.program);
    else if (d.editTag) openTagEditor(state.tags.find((t) => t.id === d.editTag));
    else if (d.removeMember) {
      const m = memberById(d.removeMember);
      if (!confirm(`Remove ${m.name} from the household? They'll be signed out on all devices.`)) return;
      await api(`/api/members/${m.id}`, { method: 'DELETE' }); await refresh(); render();
    }
  } catch (err) { toast(err.message); }
});

initServiceWorker();
route();

export { $, app, state, api, refresh, render, toast, openSheet, closeSheet, esc, timeAgo, nameOf, openProgrammer, openTagEditor, openIdeas, TOKEN_KEY };
