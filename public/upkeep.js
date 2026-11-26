// Upkeep: chores that come around every few weeks or months, plus yearly seasonal ones.

import { $, api, app, esc, nameOf, openSheet, openTagEditor, refresh, render, state, timeAgo, toast } from './app.js';

const DAY = 86_400_000;

// Yearly dates are for the northern hemisphere; every one can be edited after adding.
export const IDEAS = [
  {
    title: 'Every month or few',
    items: [
      ['🧹', 'Sweep the stairs', { everyDays: 30 }],
      ['🛋️', 'Clean the couch', { everyDays: 60 }],
      ['🌀', 'Dust the ceiling fans', { everyDays: 60 }],
      ['🍽️', 'Clean the dishwasher filter', { everyDays: 30 }],
      ['🧺', 'Clean the washing machine', { everyDays: 30 }],
      ['🧊', 'Clean out the fridge', { everyDays: 30 }],
      ['☕', 'Descale the coffee maker', { everyDays: 60 }],
      ['🚿', 'Clean the shower head', { everyDays: 90 }],
      ['🧽', 'Wipe down the baseboards', { everyDays: 90 }],
      ['🍳', 'Clean the range hood filter', { everyDays: 90 }],
      ['🌬️', 'Replace the HVAC filter', { everyDays: 90 }],
      ['🛏️', 'Rotate the mattress', { everyDays: 182 }],
      ['🛌', 'Wash the pillows', { everyDays: 182 }],
      ['🚨', 'Test smoke & CO detectors', { everyDays: 182 }],
      ['👕', 'Clean the dryer vent', { everyDays: 365 }],
    ],
  },
  {
    title: 'Spring cleaning',
    items: [
      ['🚰', 'Uncover the outdoor spigots', { month: 4, day: 1 }],
      ['💦', 'Start up the sprinklers', { month: 4, day: 15 }],
      ['🪟', 'Wash the windows', { month: 4, day: 30 }],
      ['🍂', 'Clean the gutters (spring)', { month: 5, day: 1 }],
      ['🔥', 'Clean the grill', { month: 5, day: 1 }],
      ['❄️', 'Service the AC', { month: 5, day: 15 }],
      ['🧥', 'Swap out winter clothes', { month: 5, day: 1 }],
      ['🪵', 'Power wash the deck or patio', { month: 5, day: 31 }],
    ],
  },
  {
    title: 'Winter prep',
    items: [
      ['🚰', 'Cover the outdoor water spouts', { month: 11, day: 1 }],
      ['💦', 'Winterize the sprinklers', { month: 10, day: 31 }],
      ['🪴', 'Drain and store the garden hoses', { month: 10, day: 31 }],
      ['🍂', 'Clean the gutters (fall)', { month: 11, day: 15 }],
      ['🔥', 'Service the furnace', { month: 10, day: 15 }],
      ['🌀', 'Reverse the ceiling fans', { month: 11, day: 1 }],
      ['🚪', 'Check the weatherstripping', { month: 11, day: 1 }],
      ['🛞', 'Swap to winter tires', { month: 11, day: 15 }],
      ['🧂', 'Stock up on ice melt', { month: 11, day: 15 }],
    ],
  },
];

export const EVERY_OPTIONS = [[7, 'Every week'], [14, 'Every 2 weeks'], [30, 'Every month'], [60, 'Every 2 months'],
  [90, 'Every 3 months'], [182, 'Every 6 months'], [365, 'Every year']];

const yearlyDate = (ts) => new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
const MONTH_NAMES = Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleDateString([], { month: 'long' }));

export function scheduleText(config) {
  if (config.month) return `Yearly by ${yearlyDate(Date.UTC(2001, config.month - 1, config.day, 12))}`;
  return EVERY_OPTIONS.find(([d]) => d === config.everyDays)?.[1] ?? `Every ${config.everyDays} days`;
}

function inDays(ms) {
  const days = Math.round(ms / DAY);
  if (days <= 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days < 14) return `in ${days} days`;
  if (days < 60) return `in ${Math.round(days / 7)} weeks`;
  return `in ${Math.round(days / 30)} months`;
}

function statusPill(tag) {
  const { state: s, dueAt, yearly } = tag.upkeep;
  const left = dueAt - Date.now();
  if (s === 'overdue') {
    const days = Math.round(-left / DAY);
    return `<span class="pill danger">${yearly ? `Was due ${yearlyDate(dueAt)}` : days < 1 ? 'Due now' : `Overdue ${days}d`}</span>`;
  }
  if (s === 'due') return `<span class="pill warn">${yearly ? `Due by ${yearlyDate(dueAt)}` : `Due ${inDays(left)}`}</span>`;
  if (s === 'later') return `<span class="pill plain">${yearlyDate(dueAt)}</span>`;
  return `<span class="pill ok">Next ${inDays(left)}</span>`;
}

export function upkeepRow(t) {
  const last = t.lastEvent;
  return `<div class="item">
    <div class="icon" style="font-size:1.5rem;width:2rem;text-align:center">${esc(t.icon)}</div>
    <div class="grow">
      <div><b>${esc(t.name)}</b></div>
      <div class="small muted">${esc(scheduleText(t.config))} · ${last ? `${esc(nameOf(last.member_id))} ${timeAgo(last.created_at)}` : 'not logged yet'}</div>
      <div style="margin-top:4px">${statusPill(t)}</div>
    </div>
    <button class="sm ${t.upkeep.state === 'overdue' || t.upkeep.state === 'due' ? '' : 'secondary'}" data-tap="${esc(t.id)}" aria-label="Mark ${esc(t.name)} done">Done</button>
    <button class="ghost sm" data-edit-tag="${esc(t.id)}" aria-label="Edit ${esc(t.name)}">⋯</button>
  </div>`;
}

const RANK = { overdue: 0, due: 1, ok: 2, later: 3 };
export const upkeepTags = () => state.tags.filter((t) => t.type === 'upkeep')
  .sort((a, b) => RANK[a.upkeep.state] - RANK[b.upkeep.state] || a.upkeep.dueAt - b.upkeep.dueAt);

export function renderUpkeep() {
  const tags = upkeepTags();
  const groups = [
    ['Needs doing', tags.filter((t) => t.upkeep.state === 'overdue' || t.upkeep.state === 'due')],
    ['Coming up', tags.filter((t) => t.upkeep.state === 'ok')],
    ['Later this year', tags.filter((t) => t.upkeep.state === 'later')],
  ].filter(([, list]) => list.length);

  app.innerHTML = `
    <div class="row"><h1 class="grow">Upkeep</h1>
      <button class="sm secondary" id="upkeep-ideas">💡 Ideas</button>
      <button class="sm" id="upkeep-add">＋ Add</button></div>
    ${tags.length ? groups.map(([title, list]) => `<h2>${title}</h2><div class="card">${list.map(upkeepRow).join('')}</div>`).join('') : `
      <div class="card empty">
        <p style="font-size:2.4rem;margin:0">🧽</p>
        <p><b>The stuff that's easy to forget.</b> Sweeping the stairs every month, cleaning the couch every couple of months,
        covering the outdoor spigots before the first freeze. Add them here and you'll both get a reminder when they're due.</p>
        <button id="upkeep-ideas-empty">Browse ideas</button>
      </div>`}
    ${tags.length ? '<p class="hint" style="margin-top:16px">Reminders go out between 9am and 8pm to everyone with notifications on.</p>' : ''}`;

  $('#upkeep-add').onclick = () => openTagEditor(null, { type: 'upkeep' });
  $('#upkeep-ideas').onclick = openIdeas;
  $('#upkeep-ideas-empty')?.addEventListener('click', openIdeas);
}

export function openIdeas() {
  const have = new Set(state.tags.filter((t) => t.type === 'upkeep').map((t) => t.name.toLowerCase()));
  openSheet(`
    <div class="sheet-head"><h2>Upkeep ideas</h2><button class="ghost" data-close>Done</button></div>
    <p class="muted small">Tap Add for anything that applies. Yearly dates suit most of the US and can be changed after adding.</p>
    ${IDEAS.map((g, gi) => `
      <h2>${esc(g.title)}</h2>
      <div class="card">${g.items.map(([icon, name, config], ii) => `
        <div class="item">
          <div style="font-size:1.4rem;width:2rem;text-align:center">${icon}</div>
          <div class="grow"><div>${esc(name)}</div><div class="small muted">${esc(scheduleText(config))}</div></div>
          ${have.has(name.toLowerCase()) ? '<span class="pill ok">✓ Added</span>'
            : `<button class="sm secondary" data-add-idea="${gi}:${ii}">Add</button>`}
        </div>`).join('')}
      </div>`).join('')}`);

  $('#sheet-body').querySelectorAll('[data-add-idea]').forEach((b) => {
    b.onclick = async () => {
      const [gi, ii] = b.dataset.addIdea.split(':').map(Number);
      const [icon, name, config] = IDEAS[gi].items[ii];
      b.disabled = true;
      try {
        await api('/api/tags', { body: { type: 'upkeep', name, icon, config, notify: false } });
        b.outerHTML = '<span class="pill ok">✓ Added</span>';
        await refresh();
        render();
      } catch (err) {
        b.disabled = false;
        toast(err.message);
      }
    };
  });
}

/** Fields for the tag editor when the tag is an upkeep chore. */
export function upkeepFields(draft, editing) {
  const yearly = !!draft.month;
  return `
    <label for="u-every">How often</label>
    <select id="u-every">
      ${EVERY_OPTIONS.map(([d, l]) => `<option value="${d}" ${!yearly && Number(draft.everyDays) === d ? 'selected' : ''}>${l}</option>`).join('')}
      ${!yearly && !EVERY_OPTIONS.some(([d]) => d === Number(draft.everyDays)) ? `<option value="${draft.everyDays}" selected>Every ${draft.everyDays} days</option>` : ''}
      <option value="yearly" ${yearly ? 'selected' : ''}>Once a year, by a date</option>
    </select>
    ${yearly ? `
      <div class="row">
        <div class="grow"><label for="u-month">By</label>
          <select id="u-month">${MONTH_NAMES.map((m, i) => `<option value="${i + 1}" ${draft.month === i + 1 ? 'selected' : ''}>${m}</option>`).join('')}</select></div>
        <div style="width:6rem"><label for="u-day">Day</label><input id="u-day" type="number" min="1" max="31" value="${esc(draft.day)}"></div>
      </div>
      <p class="hint">It shows up a month ahead, and a reminder goes out then and again if the date passes.</p>`
    : editing ? '<p class="hint">A reminder goes out when it comes due, counted from the last time it was done.</p>' : `
      <label for="u-last">When was it last done?</label>
      <select id="u-last">
        <option value="unsure">Not sure. Start counting today</option>
        <option value="0">Today</option>
        <option value="7">About a week ago</option>
        <option value="30">About a month ago</option>
        <option value="due">A while ago. It's due now</option>
      </select>`}`;
}

export function captureUpkeep(draft) {
  const every = $('#u-every').value;
  if (every === 'yearly') {
    draft.month = Number($('#u-month')?.value ?? draft.month ?? 11);
    draft.day = Number($('#u-day')?.value ?? draft.day ?? 1);
  } else {
    draft.month = null;
    draft.everyDays = Number(every);
    if ($('#u-last')) draft.lastDone = $('#u-last').value;
  }
}

export function upkeepConfig(draft) {
  if (draft.month) return { month: draft.month, day: draft.day };
  const daysAgo = draft.lastDone === 'due' ? draft.everyDays : draft.lastDone === 'unsure' || draft.lastDone == null ? 0 : Number(draft.lastDone);
  return { everyDays: draft.everyDays, since: draft.since && draft.lastDone == null ? draft.since : Date.now() - daysAgo * DAY };
}
