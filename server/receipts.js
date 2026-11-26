// Reads receipt photos. By default this runs Tesseract OCR on our own server (free, no
// account needed) and parses the text with the rules below. If ANTHROPIC_API_KEY is set,
// Claude reads the photo instead, which copes better with crumpled or faded receipts.
// Either way a person reviews the result before it's saved.

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export const CATEGORIES = [
  'Oil & fluids', 'Filters', 'Tires', 'Brakes', 'Battery & electrical', 'Parts', 'Labor & service',
  'Fuel', 'Car wash', 'Registration & inspection', 'Taxes & fees', 'Discounts', 'Other',
];

// Checked in order: the first match wins ("oil filter" is a filter, not oil).
const CATEGORY_RULES = [
  ['Discounts', /discount|coupon|savings|promo|rebate|\boff\b/],
  ['Taxes & fees', /\btax|\bfee|disposal|environmental|shop suppl|surcharge|hazmat/],
  ['Filters', /filter/],
  ['Oil & fluids', /\boil\b|lube|fluid|coolant|antifreeze|\batf\b|synthetic/],
  ['Tires', /\btires?\b|tyre|rotat|balanc|align|wheel|tpms|valve stem/],
  ['Brakes', /brake|\bpads?\b|rotor|caliper/],
  ['Battery & electrical', /batter|alternator|starter|bulb|fuse|headlight|headlamp/],
  ['Fuel', /\bfuel|\bgas\b|unleaded|diesel|gallons?|\bgal\b|premium|regular/],
  ['Car wash', /\bwash\b|car ?wash|detail|\bwax/],
  ['Registration & inspection', /registration|inspect|emission|smog|\bdmv\b|license|\btitle\b/],
  ['Labor & service', /labor|labour|service|diagnos|install|mount|\bshop\b/],
  ['Parts', /wiper|blade|spark|plug|belt|hose|sensor|\bpart|gasket|mirror|cap\b/],
];

export function categorize(description) {
  const d = description.toLowerCase();
  return CATEGORY_RULES.find(([, re]) => re.test(d))?.[0] ?? 'Other';
}

// Which tracked car service a receipt mentions, from the service's name.
const SERVICE_HINTS = [
  [/oil/, /\boil\b|lube|synthetic/],
  [/rotat/, /rotat/],
  [/align/, /align/],
  [/cabin/, /cabin/],
  [/air filter|engine filter/, /engine air|engine filter|air filter/],
  [/wiper/, /wiper|blade/],
  [/brake/, /brake|\bpads?\b|rotor/],
  [/batter/, /batter/],
  [/coolant|antifreeze/, /coolant|antifreeze/],
  [/transmission/, /transmission|\batf\b/],
  [/spark/, /spark/],
  [/inspect|emission|smog/, /inspect|emission|smog/],
  [/regist/, /regist/],
  [/\btires?\b/, /\btires?\b/],
];

export function matchServices(text, services) {
  const t = text.toLowerCase();
  return services.filter((s) => {
    const name = s.name.toLowerCase();
    const hint = SERVICE_HINTS.find(([nameRe]) => nameRe.test(name));
    if (hint) return hint[1].test(t);
    const words = name.split(/\W+/).filter((w) => w.length >= 4 && !['change', 'replacement', 'service', 'check'].includes(w));
    return words.length > 0 && words.some((w) => t.includes(w.slice(0, 5)));
  }).map((s) => s.id);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n) => String(n).padStart(2, '0');

function findDate(text) {
  let m = text.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = text.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b/);
  if (m && Number(m[1]) <= 12 && Number(m[2]) <= 31) {
    const year = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${year}-${pad(m[1])}-${pad(m[2])}`;
  }
  m = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(20\d{2})\b/i);
  if (m) return `${m[3]}-${pad(MONTHS.indexOf(m[1].toLowerCase()) + 1)}-${pad(m[2])}`;
  return null;
}

function findOdometer(text) {
  const m = text.match(/(?:odometer|odo\b|mileage|miles\s*(?:in|out)?|\bmi\b)\D{0,12}(\d{1,3}(?:,\d{3})+|\d{4,6})/i);
  return m ? Number(m[1].replace(/,/g, '')) : null;
}

// Lines that carry an amount but aren't something that was bought.
const NOT_AN_ITEM = /sub ?total|\btotal\b|amount due|balance|change due|^change\b|\bcash\b|tender|visa|master ?card|\bamex|discover|debit|credit|card ?#|approved|auth|payment|paid/i;
const PAYMENT_LINE = /visa|master ?card|\bamex|discover|debit|credit|\bcash\b|tender|payment|paid/i;
const TOTAL_LINE = /(?<!sub ?)\btotal\b|amount due|balance due/i;
const AMOUNT_AT_END = /(-)?\s*\$?\s*(\d{1,5}(?:,\d{3})*\.\d{2})\s*(-)?\s*[A-Z*]{0,2}\s*$/;

/** Turn OCR text into merchant, date, odometer, line items and total. */
export function parseReceiptText(rawText, services = []) {
  // OCR often reads a capital O as zero ("0il").
  const text = rawText.replace(/\b0(?=[a-z]{2})/gi, 'O');
  const lines = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const items = [];
  const totals = [];
  const payments = [];
  for (const line of lines) {
    const m = line.match(AMOUNT_AT_END);
    if (!m) continue;
    let cents = Math.round(Number(m[2].replace(/,/g, '')) * 100);
    if (TOTAL_LINE.test(line)) { totals.push(cents); continue; }
    if (NOT_AN_ITEM.test(line)) {
      if (PAYMENT_LINE.test(line)) payments.push(cents);
      continue;
    }
    let description = line.slice(0, m.index).replace(/^[\d\s#*.x@-]+(?=[A-Za-z])/, '').replace(/[\s.:@-]+$/, '').trim();
    description = description.charAt(0).toUpperCase() + description.slice(1);
    if ((description.match(/[A-Za-z]/g) ?? []).length < 2) continue;
    const category = categorize(description);
    if (m[1] || m[3] || category === 'Discounts') cents = -Math.abs(cents);
    items.push({ description, category, amount_cents: cents });
  }
  const merchant = lines.slice(0, 5).find((l) => {
    const letters = (l.match(/[A-Za-z]/g) ?? []).length;
    return letters >= 3 && letters / l.length > 0.6 && !findDate(l);
  }) ?? null;
  // OCR misreads digits, so cross-check: a total that matches the items or the card charge wins.
  const sum = items.length ? items.reduce((acc, i) => acc + i.amount_cents, 0) : null;
  const candidates = [...totals.slice().reverse(), ...payments];
  const total = candidates.find((c) => c === sum)
    ?? candidates.find((c, i) => candidates.indexOf(c) !== i)
    ?? (payments.length && totals.length && !payments.includes(totals.at(-1)) ? payments.at(-1) : null)
    ?? totals.at(-1) ?? payments.at(-1) ?? sum;
  return {
    merchant,
    date: findDate(text),
    odometer: findOdometer(text),
    items,
    total_cents: total,
    services: matchServices(text, services),
  };
}

// ---------- readers ----------

function createOcrReader() {
  const require = createRequire(import.meta.url);
  const langPath = join(dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int');
  let worker = null;
  let idleTimer;

  // One worker at a time, released after a few idle minutes to give memory back.
  async function getWorker() {
    clearTimeout(idleTimer);
    if (!worker) {
      const { createWorker } = await import('tesseract.js');
      worker = createWorker('eng', 1, { langPath, gzip: true, cacheMethod: 'none' });
    }
    return worker;
  }
  let queue = Promise.resolve();

  return async function readWithOcr(imagePath, { services }) {
    const job = queue.then(async () => {
      const w = await getWorker();
      const { data } = await w.recognize(imagePath);
      return data.text;
    });
    queue = job.catch(() => {});
    try {
      const text = await job;
      return { reader: 'ocr', text, ...parseReceiptText(text, services) };
    } finally {
      idleTimer = setTimeout(async () => {
        const w = worker;
        worker = null;
        (await w)?.terminate();
      }, 5 * 60_000);
      idleTimer.unref();
    }
  };
}

function createClaudeReader(apiKey) {
  let ready;
  async function setup() {
    const [{ default: Anthropic }, { z }, { betaZodOutputFormat }] = await Promise.all([
      import('@anthropic-ai/sdk'), import('zod'), import('@anthropic-ai/sdk/helpers/beta/zod'),
    ]);
    const schema = z.object({
      merchant: z.string().nullable(),
      date: z.string().nullable().describe('Purchase date as YYYY-MM-DD'),
      odometer_miles: z.number().int().nullable().describe('Vehicle mileage printed on the receipt, if any'),
      items: z.array(z.object({
        description: z.string(),
        category: z.enum(CATEGORIES),
        amount: z.number().describe('Dollars; negative for discounts'),
      })),
      total: z.number().nullable().describe('Final total paid, in dollars'),
      service_ids: z.array(z.string()).describe('Ids of the tracked services this receipt shows were done'),
    });
    return { client: new Anthropic({ apiKey }), format: betaZodOutputFormat(schema) };
  }

  return async function readWithClaude(imagePath, { services }) {
    ready ??= setup();
    const { client, format } = await ready;
    const image = (await readFile(imagePath)).toString('base64');
    const response = await client.beta.messages.parse({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format },
      system: 'You read receipts for a household app that tracks car maintenance spending. '
        + 'List every purchased line, including tax and fees as their own lines, so the items add up to the total. '
        + 'Use null for anything you cannot read.',
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
          { type: 'text', text: `Tracked services (id: name): ${services.map((s) => `${s.id}: ${s.name}`).join('; ') || 'none'}` },
        ],
      }],
    });
    const out = response.parsed_output;
    if (response.stop_reason === 'refusal' || !out) throw new Error('Could not read this receipt');
    const ids = new Set(services.map((s) => s.id));
    return {
      reader: 'claude',
      merchant: out.merchant,
      date: /^\d{4}-\d{2}-\d{2}$/.test(out.date ?? '') ? out.date : null,
      odometer: out.odometer_miles,
      items: out.items.map((i) => ({ description: i.description, category: i.category, amount_cents: Math.round(i.amount * 100) })),
      total_cents: out.total == null ? null : Math.round(out.total * 100),
      services: out.service_ids.filter((id) => ids.has(id)),
    };
  };
}

export function createReceiptReader({ apiKey = process.env.ANTHROPIC_API_KEY } = {}) {
  return apiKey ? createClaudeReader(apiKey) : createOcrReader();
}
