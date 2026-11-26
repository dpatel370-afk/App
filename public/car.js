// Car: maintenance by miles and/or time, a log of what was done, and receipts with spending.

import { $, api, app, closeSheet, esc, nameOf, openProgrammer, openSheet, refresh, render, state, toast, TOKEN_KEY } from './app.js';

const CATEGORIES = [
  'Oil & fluids', 'Filters', 'Tires', 'Brakes', 'Battery & electrical', 'Parts', 'Labor & service',
  'Fuel', 'Car wash', 'Registration & inspection', 'Taxes & fees', 'Discounts', 'Other',
];

// Starting points for a new car; miles, months, or both (whichever comes first).
const DEFAULT_SERVICES = [
  ['Oil change', 5000, 6],
  ['Tire rotation', 6000, null],
  ['Engine air filter', 15000, 12],
  ['Cabin air filter', 15000, 12],
  ['Wiper blades', null, 12],
  ['Brake inspection', 12000, 12],
  ['Battery check', null, 12],
  ['Registration renewal', null, 12],
];

let carId = null;

const miles = (n) => `${Number(n).toLocaleString()} mi`;
const money = (cents) => (cents / 100).toLocaleString(undefined, { style: 'currency', currency: 'USD' });
const shortDate = (ts) => new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric', year: new Date(ts).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
const isoDay = (iso) => shortDate(Date.parse(`${iso}T12:00:00`));
const todayIso = () => new Date().toLocaleDateString('en-CA');
const currentCar = () => state.vehicles.find((v) => v.id === carId) ?? state.vehicles[0];

export function selectCar(id) { carId = id; }

function intervalText(s) {
  const parts = [s.every_miles && `${Number(s.every_miles).toLocaleString()} mi`, s.every_months && `${s.every_months} month${s.every_months === 1 ? '' : 's'}`].filter(Boolean);
  return parts.length ? `Every ${parts.join(' or ')}` : 'No schedule';
}

function serviceLine(s) {
  const st = s.status;
  if (st.state === 'unknown') return { pill: '<span class="pill plain">Not logged yet</span>', detail: 'Log it once to start tracking' };
  const next = [
    st.nextMiles != null && `${miles(st.nextMiles)}${st.milesLeft != null ? ` (${st.milesLeft <= 0 ? `${miles(-st.milesLeft)} over` : `${miles(st.milesLeft)} to go`})` : ''}`,
    st.nextAt != null && `${st.nextMiles != null ? 'or by ' : 'by '}${shortDate(st.nextAt)}`,
  ].filter(Boolean).join(' ');
  const last = `Last ${st.last.miles != null ? `at ${miles(st.last.miles)}, ` : ''}${shortDate(st.last.done_at)}`;
  const pill = { overdue: '<span class="pill danger">Overdue</span>', due: '<span class="pill warn">Due soon</span>', ok: '<span class="pill ok">OK</span>' }[st.state];
  return { pill, detail: `${last}${next ? ` · Next ${next}` : ''}` };
}

/** Short alerts for the home screen. */
export function carAlerts() {
  const out = [];
  for (const v of state.vehicles) {
    for (const s of v.services) {
      if (s.status.state !== 'overdue' && s.status.state !== 'due') continue;
      const st = s.status;
      const when = st.state === 'overdue' ? 'overdue'
        : st.milesLeft != null && st.milesLeft <= Math.max(500, (s.every_miles ?? 0) * 0.1) ? `due in ${miles(st.milesLeft)}`
          : `due by ${shortDate(st.nextAt)}`;
      out.push({ vehicle: v, text: `${s.name} ${when}`, overdue: st.state === 'overdue' });
    }
  }
  const toCheck = state.receipts.filter((r) => r.status === 'review').length;
  return { services: out, toCheck };
}

export function renderCar() {
  const car = currentCar();
  if (car) carId = car.id;
  const reviewing = state.receipts.filter((r) => r.status !== 'saved');
  app.innerHTML = `
    <div class="row"><h1 class="grow">Car</h1>${car ? '<button class="sm secondary" id="car-add">＋ Car</button>' : ''}</div>
    ${state.vehicles.length > 1 ? `<div class="chips" style="margin-bottom:12px">${state.vehicles.map((v) => `
      <button class="chip" data-pick-car="${esc(v.id)}" aria-pressed="${v.id === car.id}">${esc(v.icon)} ${esc(v.name)}</button>`).join('')}</div>` : ''}
    ${!car ? `
      <div class="card empty">
        <p style="font-size:2.4rem;margin:0">🚗</p>
        <p><b>Keep up with the car without remembering mileage.</b> Log an oil change at 45,000 miles and you'll see
        it's due again at 50,000. Wipers and registration go by the calendar instead. Snap receipts to track what it all costs.</p>
        <button id="car-add-empty">Add a car</button>
      </div>` : carBody(car, reviewing)}
    <input type="file" id="receipt-file" accept="image/*" hidden>`;

  $('#car-add')?.addEventListener('click', () => openCarEditor());
  $('#car-add-empty')?.addEventListener('click', () => openCarEditor());
  app.querySelectorAll('[data-pick-car]').forEach((b) => { b.onclick = () => { carId = b.dataset.pickCar; render(); }; });
  if (!car) return;
  $('#car-log').onclick = () => openLogSheet(car.id);
  $('#car-miles').onclick = () => openLogSheet(car.id, { milesOnly: true });
  $('#car-scan').onclick = () => startReceipt(car.id);
  $('#car-edit').onclick = () => openCarEditor(car);
  $('#car-tag').onclick = () => writeCarTag(car);
  app.querySelectorAll('[data-receipt]').forEach((b) => { b.onclick = () => openReceipt(b.dataset.receipt); });
  app.querySelectorAll('[data-del-log]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('Delete this entry?')) return;
      try { await api(`/api/vehicle-logs/${b.dataset.delLog}`, { method: 'DELETE' }); await refresh(); render(); } catch (err) { toast(err.message); }
    };
  });
}

function carBody(car, reviewing) {
  const receipts = state.receipts.filter((r) => r.vehicle_id === car.id);
  const saved = receipts.filter((r) => r.status === 'saved');
  const year = String(new Date().getFullYear());
  const thisYear = saved.filter((r) => (r.purchased_on ?? new Date(r.created_at).toLocaleDateString('en-CA')).startsWith(year));
  const byCategory = new Map();
  for (const r of thisYear) for (const i of r.items) byCategory.set(i.category, (byCategory.get(i.category) ?? 0) + i.amount_cents);
  const yearTotal = thisYear.reduce((sum, r) => sum + (r.total_cents ?? 0), 0);
  const allTotal = saved.reduce((sum, r) => sum + (r.total_cents ?? 0), 0);
  const maxCat = Math.max(1, ...[...byCategory.values()]);
  const pending = reviewing.filter((r) => !r.vehicle_id || r.vehicle_id === car.id);
  const services = [...car.services].sort((a, b) => ({ overdue: 0, due: 1, unknown: 3, ok: 2 }[a.status.state] - { overdue: 0, due: 1, unknown: 3, ok: 2 }[b.status.state]));

  return `
    <div class="card">
      <div class="row">
        <div style="font-size:2.2rem">${esc(car.icon)}</div>
        <div class="grow"><div class="title" style="font-weight:700;font-size:1.15rem">${esc(car.name)}</div>
          <div class="small muted">${car.odometer ? `${miles(car.odometer.miles)} · as of ${shortDate(car.odometer.at)}` : 'Mileage not logged yet'}</div></div>
        <button class="ghost sm" id="car-miles">Update miles</button>
      </div>
      <div class="row" style="margin-top:12px">
        <button class="grow" id="car-log">🔧 Log maintenance</button>
        <button class="secondary grow" id="car-scan">🧾 Scan receipt</button>
      </div>
    </div>

    ${pending.length ? `<h2>Receipts to check</h2><div class="card">${pending.map((r) => `
      <button class="item receipt-row" data-receipt="${esc(r.id)}">
        <span style="font-size:1.4rem">🧾</span>
        <span class="grow" style="text-align:left">${r.status === 'reading' ? 'Reading receipt…' : `<b>${esc(r.merchant ?? 'Receipt')}</b>`}
          <span class="small muted" style="display:block">${r.status === 'reading' ? 'This takes a few seconds' : 'Tap to check and save'}</span></span>
        <span class="pill ${r.status === 'reading' ? 'plain' : 'warn'}">${r.status === 'reading' ? '…' : 'Check'}</span>
      </button>`).join('')}</div>` : ''}

    <h2>Maintenance</h2>
    <div class="card">${services.length ? services.map((s) => {
      const line = serviceLine(s);
      return `<div class="item"><div class="grow"><div><b>${esc(s.name)}</b> <span class="small muted">· ${esc(intervalText(s))}</span></div>
        <div class="small muted">${esc(line.detail)}</div></div>${line.pill}</div>`;
    }).join('') : '<p class="empty">Nothing tracked yet. Edit the car to add oil changes, tire rotations and so on.</p>'}</div>

    <h2>Spending</h2>
    <div class="card">
      <div class="row"><div class="grow"><div class="small muted">${year}</div><div style="font-size:1.5rem;font-weight:700">${money(yearTotal)}</div></div>
        <div style="text-align:right"><div class="small muted">All time</div><b>${money(allTotal)}</b></div></div>
      ${byCategory.size ? `<div class="bars">${[...byCategory].sort((a, b) => b[1] - a[1]).map(([cat, cents]) => `
        <div class="bar-row"><span class="small">${esc(cat)}</span>
          <span class="bar"><span style="width:${Math.max(2, Math.round((Math.max(0, cents) / maxCat) * 100))}%"></span></span>
          <span class="small" style="text-align:right">${money(cents)}</span></div>`).join('')}</div>`
        : '<p class="hint">Scan a receipt or add a cost when you log maintenance, and it shows up here by category.</p>'}
      ${saved.length ? `<div style="margin-top:8px">${saved.slice(0, 20).map((r) => `
        <button class="item receipt-row" data-receipt="${esc(r.id)}">
          <span class="grow" style="text-align:left"><b>${esc(r.merchant ?? r.items[0]?.description ?? 'Receipt')}</b>
            <span class="small muted" style="display:block">${r.purchased_on ? isoDay(r.purchased_on) : shortDate(r.created_at)}${r.image ? ' · 📷' : ''}</span></span>
          <b>${money(r.total_cents ?? 0)}</b>
        </button>`).join('')}</div>` : ''}
    </div>

    <h2>History</h2>
    <div class="card">${car.logs.length ? car.logs.map((l) => `
      <div class="item"><div class="grow"><div><b>${esc(l.title)}</b></div>
        <div class="small muted">${shortDate(l.done_at)}${l.miles != null ? ` · ${miles(l.miles)}` : ''} · ${esc(nameOf(l.member_id))}${l.receipt_id ? ' · 🧾' : ''}</div></div>
        <button class="ghost sm" data-del-log="${esc(l.id)}" aria-label="Delete">✕</button></div>`).join('')
      : '<p class="empty">Nothing logged yet.</p>'}</div>

    <div class="row wrap" style="margin-top:20px">
      <button class="secondary sm" id="car-tag">🏷️ Car NFC tag</button>
      <button class="ghost sm" id="car-edit">Edit car &amp; what to track</button>
    </div>`;
}

// ---------- add / edit car ----------

function openCarEditor(existing) {
  let services = existing
    ? existing.services.map((s) => ({ id: s.id, name: s.name, every_miles: s.every_miles, every_months: s.every_months }))
    : DEFAULT_SERVICES.map(([name, every_miles, every_months]) => ({ name, every_miles, every_months }));
  let name = existing?.name ?? '';
  let icon = existing?.icon ?? '🚗';
  let startMiles = '';

  const capture = () => {
    name = $('#c-name').value;
    startMiles = $('#c-miles')?.value ?? '';
    services = [...$('#sheet-body').querySelectorAll('.svc-row')].map((row, i) => ({
      id: services[i]?.id, name: row.querySelector('.svc-name').value,
      every_miles: row.querySelector('.svc-miles').value || null, every_months: row.querySelector('.svc-months').value || null,
    }));
  };

  const draw = () => {
    openSheet(`
      <div class="sheet-head"><h2>${existing ? 'Edit car' : 'Add a car'}</h2><button class="ghost" data-close>Close</button></div>
      <form id="car-form">
        <label for="c-name">Name</label>
        <input id="c-name" value="${esc(name)}" maxlength="40" required placeholder="e.g. Honda CR-V">
        <div class="chips" style="margin-top:10px">${['🚗', '🚙', '🛻', '🚐', '🏍️'].map((i) => `
          <button type="button" class="chip" data-icon="${i}" aria-pressed="${i === icon}">${i}</button>`).join('')}</div>
        ${existing ? '' : `<label for="c-miles">Current mileage (optional)</label>
          <input id="c-miles" type="number" inputmode="numeric" min="0" value="${esc(startMiles)}" placeholder="e.g. 45000">`}
        <label>What to keep track of</label>
        <p class="hint" style="margin-top:0">Fill in miles, months, or both. Whichever comes first makes it due.</p>
        <div class="stack">${services.map((s, i) => `
          <div class="svc-row card" style="padding:10px">
            <div class="row"><input class="svc-name grow" value="${esc(s.name)}" maxlength="40" placeholder="e.g. Oil change" aria-label="Name">
              <button type="button" class="ghost sm" data-del-svc="${i}" aria-label="Remove">✕</button></div>
            <div class="row" style="margin-top:6px">
              <span class="small muted">Every</span>
              <input class="svc-miles" type="number" inputmode="numeric" min="100" value="${esc(s.every_miles ?? '')}" placeholder="miles" aria-label="Miles">
              <span class="small muted">mi or</span>
              <input class="svc-months" type="number" inputmode="numeric" min="1" max="120" value="${esc(s.every_months ?? '')}" placeholder="months" aria-label="Months">
              <span class="small muted">mo</span>
            </div>
          </div>`).join('')}</div>
        <button type="button" class="ghost sm" id="svc-add">＋ Add something to track</button>
        <div class="error" id="c-error"></div>
        <div class="stack" style="margin-top:16px">
          <button class="block">${existing ? 'Save changes' : 'Add car'}</button>
          ${existing ? '<button type="button" class="danger block" id="c-delete">Delete car</button>' : ''}
        </div>
      </form>`);

    $('#sheet-body').querySelectorAll('[data-icon]').forEach((b) => { b.onclick = () => { capture(); icon = b.dataset.icon; draw(); }; });
    $('#sheet-body').querySelectorAll('[data-del-svc]').forEach((b) => { b.onclick = () => { capture(); services.splice(Number(b.dataset.delSvc), 1); draw(); }; });
    $('#svc-add').onclick = () => { capture(); services.push({ name: '', every_miles: null, every_months: null }); draw(); };
    $('#c-delete')?.addEventListener('click', async () => {
      if (!confirm(`Delete ${existing.name} and all its history? Receipts are kept.`)) return;
      await api(`/api/vehicles/${existing.id}`, { method: 'DELETE' });
      carId = null; closeSheet(); await refresh(); render();
    });
    $('#car-form').onsubmit = async (e) => {
      e.preventDefault();
      capture();
      const body = { name, icon, services: services.filter((s) => s.name.trim()) };
      try {
        if (existing) await api(`/api/vehicles/${existing.id}`, { method: 'PATCH', body });
        else carId = (await api('/api/vehicles', { body: { ...body, miles: startMiles || null } })).id;
        closeSheet(); await refresh(); render();
      } catch (err) { $('#c-error').textContent = err.message; }
    };
  };
  draw();
}

async function writeCarTag(car) {
  try {
    let tag = state.tags.find((t) => t.type === 'vehicle' && t.config.vehicleId === car.id);
    if (!tag) {
      const { id } = await api('/api/tags', { body: { type: 'vehicle', name: car.name, icon: car.icon, config: { vehicleId: car.id }, notify: false } });
      await refresh();
      tag = { id };
    }
    openProgrammer(tag.id);
  } catch (err) { toast(err.message); }
}

// ---------- logging maintenance ----------

/** The form a car tag opens: what was done, mileage, date, cost, optional receipt. */
export function openLogSheet(vehicleId, { milesOnly = false, prefill = {} } = {}) {
  const car = state.vehicles.find((v) => v.id === vehicleId);
  if (!car) return toast('That car was deleted');
  carId = car.id;
  const picked = new Set(prefill.services ?? []);
  openSheet(`
    <div class="sheet-head"><h2>${esc(car.icon)} ${milesOnly ? 'Update mileage' : `Log for ${esc(car.name)}`}</h2><button class="ghost" data-close>Close</button></div>
    <form id="log-form">
      ${milesOnly ? '' : `
        <label>What did you do?</label>
        <div class="chips wrap-chips">${car.services.map((s) => `
          <button type="button" class="chip" data-svc="${esc(s.id)}" aria-pressed="${picked.has(s.id)}">${esc(s.name)}</button>`).join('')}</div>
        <input id="l-other" maxlength="60" placeholder="Something else? e.g. New headlight bulb" style="margin-top:8px">`}
      <label for="l-miles">Odometer</label>
      <input id="l-miles" type="number" inputmode="numeric" min="0" value="${esc(prefill.miles ?? '')}"
        placeholder="${car.odometer ? `Last: ${Number(car.odometer.miles).toLocaleString()}` : 'e.g. 45210'}" ${milesOnly ? 'required' : ''}>
      ${milesOnly ? '' : `
        <div class="row">
          <div class="grow"><label for="l-date">Date</label><input id="l-date" type="date" value="${esc(prefill.date ?? todayIso())}" max="${todayIso()}"></div>
          ${prefill.receiptId ? '' : '<div class="grow"><label for="l-cost">Cost (optional)</label><input id="l-cost" type="number" inputmode="decimal" step="0.01" min="0" placeholder="$"></div>'}
        </div>
        ${prefill.receiptId ? '<p class="hint">🧾 Linked to the receipt you just saved.</p>' : '<button type="button" class="ghost sm" id="l-receipt">🧾 Scan the receipt instead</button>'}`}
      <div class="error" id="l-error"></div>
      <button class="block" style="margin-top:16px">Save</button>
    </form>`);

  $('#sheet-body').querySelectorAll('[data-svc]').forEach((b) => {
    b.onclick = () => b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
  });
  $('#l-receipt')?.addEventListener('click', () => startReceipt(car.id));
  $('#log-form').onsubmit = async (e) => {
    e.preventDefault();
    const services = [...$('#sheet-body').querySelectorAll('[data-svc][aria-pressed="true"]')].map((b) => b.dataset.svc);
    try {
      await api(`/api/vehicles/${car.id}/logs`, {
        body: {
          services, other: $('#l-other')?.value, miles: $('#l-miles').value || null,
          date: $('#l-date')?.value, cost: $('#l-cost')?.value || null, receiptId: prefill.receiptId,
        },
      });
      closeSheet();
      await refresh();
      location.hash = '#car';
      render();
      toast('Saved');
    } catch (err) { $('#l-error').textContent = err.message; }
  };
}

// ---------- receipts ----------

/** Shrink the photo before upload: receipts read fine at ~2000px and it keeps uploads quick. */
async function photoToJpeg(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.85);
}

export function startReceipt(vehicleId) {
  let input = $('#receipt-file');
  if (!input) {
    input = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', hidden: true, id: 'receipt-file' });
    document.body.append(input);
  }
  input.value = '';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    openSheet(`<div class="tap-result" style="padding:24px 0"><div class="status-ring ring-done">🧾</div>
      <h1>Reading your receipt…</h1><p class="muted">Usually takes a few seconds.</p></div>`);
    try {
      const { id } = await api('/api/receipts', { body: { image: await photoToJpeg(file), vehicleId } });
      for (let i = 0; i < 60; i++) {
        await refresh();
        const r = state.receipts.find((x) => x.id === id);
        if (r && r.status !== 'reading') break;
        await new Promise((res) => setTimeout(res, 1500));
      }
      render();
      openReceipt(id);
    } catch (err) {
      closeSheet();
      toast(err.message);
    }
  };
  input.click();
}

function openReceipt(id) {
  const r = state.receipts.find((x) => x.id === id);
  if (!r) return;
  if (r.status === 'reading') return toast('Still reading this receipt. Try again in a moment.');
  let items = r.items.map((i) => ({ ...i, amount: (i.amount_cents / 100).toFixed(2) }));
  if (!items.length) items = [{ description: '', category: 'Other', amount: '' }];
  let vehicleId = r.vehicle_id ?? carId ?? state.vehicles[0]?.id ?? '';
  const detected = new Set(r.extracted.services ?? []);
  const token = localStorage.getItem(TOKEN_KEY);
  const fresh = r.status === 'review';
  const readNote = r.reader === 'failed' || (fresh && !r.items.length)
    ? '<p class="pill warn">Couldn\'t read this one automatically. Fill it in below.</p>'
    : fresh ? '<p class="pill ok">Read automatically. Give it a quick check.</p>' : '';

  const capture = () => {
    items = [...$('#sheet-body').querySelectorAll('.ri-row')].map((row) => ({
      description: row.querySelector('.ri-desc').value, category: row.querySelector('.ri-cat').value, amount: row.querySelector('.ri-amt').value,
    }));
    vehicleId = $('#r-car')?.value ?? vehicleId;
  };
  const sum = () => items.reduce((acc, i) => acc + Math.round((Number(i.amount) || 0) * 100), 0);

  const draw = (keep = {}) => {
    const car = state.vehicles.find((v) => v.id === vehicleId);
    openSheet(`
      <div class="sheet-head"><h2>🧾 ${fresh ? 'Check receipt' : 'Receipt'}</h2><button class="ghost" data-close>Close</button></div>
      ${readNote}
      ${r.image ? `<a href="/api/receipts/${esc(r.id)}/image?token=${encodeURIComponent(token)}" target="_blank" rel="noopener">
        <img class="receipt-thumb" src="/api/receipts/${esc(r.id)}/image?token=${encodeURIComponent(token)}" alt="Receipt photo"></a>` : ''}
      <form id="r-form">
        <div class="row">
          <div class="grow"><label for="r-merchant">Store</label><input id="r-merchant" maxlength="80" value="${esc(keep.merchant ?? r.merchant ?? '')}"></div>
          <div style="width:10.5rem"><label for="r-date">Date</label><input id="r-date" type="date" value="${esc(keep.date ?? r.purchased_on ?? todayIso())}"></div>
        </div>
        <label>Items</label>
        <div class="stack">${items.map((i, n) => `
          <div class="ri-row card" style="padding:8px">
            <div class="row"><input class="ri-desc grow" maxlength="80" value="${esc(i.description)}" placeholder="Item" aria-label="Item">
              <button type="button" class="ghost sm" data-del-ri="${n}" aria-label="Remove">✕</button></div>
            <div class="row" style="margin-top:6px">
              <select class="ri-cat grow" aria-label="Category">${CATEGORIES.map((c) => `<option ${c === i.category ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
              <input class="ri-amt" type="number" inputmode="decimal" step="0.01" value="${esc(i.amount)}" placeholder="0.00" style="width:6.5rem" aria-label="Amount">
            </div>
          </div>`).join('')}</div>
        <button type="button" class="ghost sm" id="ri-add">＋ Add a line</button>
        <div class="row" style="margin-top:8px">
          <div class="grow small muted" id="r-sum">Items add up to ${money(sum())}</div>
          <div style="width:8rem"><label for="r-total" style="margin-top:0">Total</label>
            <input id="r-total" type="number" inputmode="decimal" step="0.01" value="${esc(keep.total ?? (r.total_cents != null ? (r.total_cents / 100).toFixed(2) : ''))}"></div>
        </div>
        ${state.vehicles.length ? `
          <label for="r-car">Car</label>
          <select id="r-car"><option value="">Not for a car</option>${state.vehicles.map((v) => `<option value="${esc(v.id)}" ${v.id === vehicleId ? 'selected' : ''}>${esc(v.icon)} ${esc(v.name)}</option>`).join('')}</select>` : ''}
        ${fresh && car ? `
          <label>Also log this maintenance</label>
          <div class="chips wrap-chips">${car.services.map((s) => `
            <button type="button" class="chip" data-rsvc="${esc(s.id)}" aria-pressed="${detected.has(s.id)}">${esc(s.name)}</button>`).join('')}</div>
          <label for="r-miles">Odometer</label>
          <input id="r-miles" type="number" inputmode="numeric" min="0" value="${esc(keep.miles ?? r.extracted.odometer ?? '')}" placeholder="From the receipt, if shown">` : ''}
        <div class="error" id="r-error"></div>
        <div class="stack" style="margin-top:16px">
          <button class="block">${fresh ? 'Save receipt' : 'Save changes'}</button>
          <button type="button" class="danger block" id="r-delete">Delete receipt</button>
        </div>
      </form>`);

    const body = $('#sheet-body');
    const keepFields = () => ({ merchant: $('#r-merchant').value, date: $('#r-date').value, total: $('#r-total').value, miles: $('#r-miles')?.value });
    body.querySelectorAll('[data-del-ri]').forEach((b) => { b.onclick = () => { const k = keepFields(); capture(); items.splice(Number(b.dataset.delRi), 1); draw(k); }; });
    $('#ri-add').onclick = () => { const k = keepFields(); capture(); items.push({ description: '', category: 'Other', amount: '' }); draw(k); };
    $('#r-car')?.addEventListener('change', () => { const k = keepFields(); capture(); draw(k); });
    body.querySelectorAll('.ri-amt').forEach((input) => { input.oninput = () => { capture(); $('#r-sum').textContent = `Items add up to ${money(sum())}`; }; });
    body.querySelectorAll('[data-rsvc]').forEach((b) => {
      b.onclick = () => {
        b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
        if (b.getAttribute('aria-pressed') === 'true') detected.add(b.dataset.rsvc); else detected.delete(b.dataset.rsvc);
      };
    });
    $('#r-delete').onclick = async () => {
      if (!confirm('Delete this receipt?')) return;
      try { await api(`/api/receipts/${r.id}`, { method: 'DELETE' }); closeSheet(); await refresh(); render(); } catch (err) { toast(err.message); }
    };
    $('#r-form').onsubmit = async (e) => {
      e.preventDefault();
      capture();
      const lines = items.filter((i) => i.description.trim() || i.amount);
      try {
        await api(`/api/receipts/${r.id}`, {
          method: 'PATCH',
          body: {
            merchant: $('#r-merchant').value, date: $('#r-date').value, total: $('#r-total').value || null,
            vehicleId: vehicleId || null,
            items: lines.map((i) => ({ description: i.description.trim() || 'Item', category: i.category, amount: Number(i.amount) || 0 })),
          },
        });
        const services = [...body.querySelectorAll('[data-rsvc][aria-pressed="true"]')].map((b) => b.dataset.rsvc);
        const odo = $('#r-miles')?.value;
        if (fresh && vehicleId && (services.length || odo)) {
          await api(`/api/vehicles/${vehicleId}/logs`, { body: { services, miles: odo || null, date: $('#r-date').value, receiptId: r.id } });
        }
        closeSheet();
        await refresh();
        render();
        toast(services.length ? 'Receipt saved and maintenance logged' : 'Receipt saved');
      } catch (err) { $('#r-error').textContent = err.message; }
    };
  };
  draw();
}
