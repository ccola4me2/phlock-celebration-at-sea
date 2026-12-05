// Cabin assignment manifest — admin-only CRM (source of truth, replaces the
// Google Doc). List/save/delete plus a bulk paste-import.

import { requireAdmin } from './auth.js';
import { ensureSchema, listSignupEvents, insertCabin, listCabins, listCabinNumbers, updateCabin, updateCabinsByNumber, deleteCabin, setStatusForUnnamed, renameCabinType, listAllCabinFiles, listShopOrders, getCabin, ensureReferralLink } from './db.js';
import { json } from './util.js';
import { removeCabinFiles } from './cabinpay.js';

function clip(s, n) {
  return String(s == null ? '' : s).trim().slice(0, n);
}

function normDrifter(v) {
  const s = String(v || '').toLowerCase();
  if (s.startsWith('new')) return 'New';
  if (s.startsWith('current')) return 'Current';
  return clip(v, 20);
}

// 'available' = open inventory we can sell; anything else is 'booked'.
function normStatus(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s.startsWith('avail') || s === 'open' ? 'available' : 'booked';
}

function truthy(v) {
  if (v === true || v === 1) return 1;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === '1' || s === 'x' || s === 'y' || s === 'yes' || s === 'true' || s === 'tc' ? 1 : 0;
}

// Defaults for a brand-new cabin row.
const CABIN_DEFAULTS = { name: '', email: '', res_number: '', cabin_type: '', cabin_number: '', drifter: '', notes: '', tc: 0, status: 'booked' };

// partial=true: only fields present in the body are returned, so an update
// that sends {id, status} leaves name/notes/etc. alone instead of blanking them.
// One or more addresses separated by commas, semicolons or spaces. Returns them lowercased and joined by
// ", ", or null when any one of them is not a plausible address (so the save can refuse instead of
// silently dropping what was typed).
function cleanEmails(v) {
  const parts = String(v == null ? '' : v).split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return '';
  for (const p of parts) if (p.length > 120 || !/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(p)) return null;
  return [...new Set(parts)].slice(0, 4).join(', ');
}

/** Dollars as typed ("2,182.80") to cents: null when blank, NaN when it is not an amount. */
function moneyCents(v) {
  const s = String(v == null ? '' : v).replace(/[$,\s]/g, '');
  if (s === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return NaN;
  return Math.min(Math.round(Number(s) * 100), 100000000);
}

const todayEt = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

/** Finishes the payment fields of a save: refuses a bad amount, and "paid in full" fills in the paid amount from the total. */
async function finishPay(env, id, body, f) {
  if (f.total_cents !== undefined && Number.isNaN(f.total_cents)) return 'Please type the cabin total as dollars, like 2,182.80.';
  if (f.paid_cents !== undefined && Number.isNaN(f.paid_cents)) return 'Please type what has been paid as dollars, like 400.00.';
  if (body.total === undefined && body.paid === undefined && body.paid_full === undefined) return null;
  let total = f.total_cents;
  if (total === undefined && id) {
    const row = await env.DB.prepare('SELECT total_cents FROM cabins WHERE id = ?').bind(id).first();
    total = row ? row.total_cents : null;
  }
  if (f.paid_full && total) f.paid_cents = total;
  f.paid_as_of = todayEt();
  return null;
}

function cabinFromBody(b, partial = false) {
  const has = (k) => !partial || b[k] !== undefined;
  const f = {};
  if (has('name')) f.name = clip(b.name, 200);
  if (has('email')) f.email = cleanEmails(b.email);
  if (has('res_number')) f.res_number = clip(b.res_number, 40);
  if (has('cabin_type')) f.cabin_type = clip(b.cabin_type, 60);
  if (has('cabin_number')) f.cabin_number = clip(b.cabin_number, 20);
  if (has('drifter')) f.drifter = normDrifter(b.drifter);
  if (has('notes')) f.notes = clip(b.notes, 2000);
  if (has('tc')) f.tc = truthy(b.tc);
  if (b.referred_by !== undefined) f.referred_by = clip(b.referred_by, 60);
  if (b.total !== undefined) f.total_cents = moneyCents(b.total);
  if (b.paid !== undefined) f.paid_cents = moneyCents(b.paid);
  if (b.paid_full !== undefined) f.paid_full = truthy(b.paid_full);
  // Status only when the caller sent one (never reset it by accident).
  if (b.status !== undefined) f.status = normStatus(b.status);
  return f;
}

export async function handleListCabins(request, env, url) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  const q = url.searchParams;
  const cabins = await listCabins(env.DB, {
    drifter: q.get('drifter') || undefined,
    cabin_type: q.get('cabin_type') || undefined,
    status: q.get('status') || undefined,
    q: q.get('q') ? clip(q.get('q'), 80) : undefined,
  });
  // Event sign-ups (Dive Bar posts with a sign-up button) ride along on each cabin, so the manifest
  // shows who has said yes. A failure here never hides the cabin list.
  let events = [];
  try {
    const su = await listSignupEvents(env.DB);
    events = su.events.map((e) => ({ id: e.id, title: e.title, label: e.signup_label, options: !!String(e.signup_options || '').trim() }));
    const by = new Map();
    const detail = new Map();
    for (const r of su.signups) {
      if (!by.has(r.cabin_id)) by.set(r.cabin_id, {});
      by.get(r.cabin_id)[r.post_id] = r.guests;
      // A choices sign-up (Black Friday add-ons) also carries what was asked for, as short text.
      const txt = choicesText(r.choices);
      if (txt) {
        if (!detail.has(r.cabin_id)) detail.set(r.cabin_id, {});
        detail.get(r.cabin_id)[r.post_id] = txt;
      }
    }
    for (const c of cabins) {
      c.signups = by.get(c.id) || {};
      c.signupItems = detail.get(c.id) || {};
    }
  } catch {
    events = [];
  }
  if (q.get('format') === 'csv') {
    const dollars = (c) => (c == null ? '' : (c / 100).toFixed(2));
    for (const c of cabins) {
      c.total = dollars(c.total_cents);
      c.paid = dollars(c.paid_cents);
      c.balance = c.total_cents != null && c.paid_cents != null ? dollars(Math.max(0, c.total_cents - c.paid_cents)) : '';
      c.paid_in_full = c.paid_full || (c.total_cents > 0 && c.paid_cents >= c.total_cents) ? 'yes' : '';
    }
    const cols = ['cabin_number', 'cabin_type', 'status', 'name', 'email', 'res_number', 'drifter', 'total', 'paid', 'balance', 'paid_in_full', 'notes'];
    const esc = (v) => {
      const s = String(v == null ? '' : v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    // One extra column per sign-up event, holding the guest count (blank when not signed up).
    const lines = [cols.concat(events.map((e) => 'signup: ' + e.label)).map(esc).join(',')];
    for (const c of cabins) {
      lines.push(cols.map((k) => esc(c[k])).concat(events.map((e) => esc((c.signupItems || {})[e.id] || (c.signups || {})[e.id] || ''))).join(','));
    }
    return new Response(lines.join('\n'), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="cabins.csv"',
        'Cache-Control': 'no-store',
      },
    });
  }
  // The PDFs kept with each cabin (names and dates only; the files open through their own admin route).
  try {
    const files = await listAllCabinFiles(env.DB);
    const by = new Map();
    for (const f of files) {
      if (!by.has(f.cabin_id)) by.set(f.cabin_id, []);
      by.get(f.cabin_id).push({ id: f.id, filename: f.filename, uploaded_at: f.uploaded_at, uploaded_by: f.uploaded_by, total_cents: f.total_cents, paid_cents: f.paid_cents });
    }
    for (const c of cabins) c.files = by.get(c.id) || [];
  } catch {
    for (const c of cabins) c.files = [];
  }
  // Shop orders to pick up on the ship (reserved or paid, not canceled): a check on the cabin, and what is waiting for them.
  try {
    const orders = (await listShopOrders(env.DB, { active: true })).filter((o) => o.delivery === 'pickup');
    const by = new Map();
    for (const o of orders) {
      if (!by.has(o.cabin_id)) by.set(o.cabin_id, { orders: 0, handed: 0, items: [] });
      const g = by.get(o.cabin_id);
      g.orders += 1;
      if (o.handed_out_at) g.handed += 1;
      try { for (const l of JSON.parse(o.items || '[]')) g.items.push(`${l.qty} x ${l.name}`); } catch { /* an unreadable order still counts */ }
    }
    for (const c of cabins) c.shop_pickup = by.get(c.id) || null;
  } catch {
    for (const c of cabins) c.shop_pickup = null;
  }
  return json({ cabins, events });
}

// Bring a Friend: the cabin named as having brought this booking in must exist and cannot be the booking itself.
// It also gets its share link made now, so it shows on the board even if nobody there has opened the Dive Bar.
async function checkReferrer(env, selfId, f) {
  if (!f.referred_by) { if (f.referred_by !== undefined) f.referred_by = ''; return null; }
  if (f.referred_by === selfId) return 'A cabin cannot be credited with bringing itself.';
  const ref = await getCabin(env.DB, f.referred_by);
  if (!ref) return 'The cabin chosen under Brought in by is not on the list.';
  try { await ensureReferralLink(env.DB, ref, Date.now()); } catch { /* the credit still counts */ }
  return null;
}

export async function handleSaveCabin(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  const id = clip(body.id, 60);
  if (body.email !== undefined && cleanEmails(body.email) === null) return json({ error: 'That email address does not look right.' }, 400);
  if (id) {
    const f = cabinFromBody(body, true);
    const bad = await finishPay(env, id, body, f);
    if (bad) return json({ error: bad }, 400);
    const refBad = await checkReferrer(env, id, f);
    if (refBad) return json({ error: refBad }, 400);
    await updateCabin(env.DB, id, f);
    return json({ ok: true, id });
  }
  const newId = crypto.randomUUID();
  const nf = cabinFromBody(body);
  const nbad = await finishPay(env, null, body, nf);
  if (nbad) return json({ error: nbad }, 400);
  const nrefBad = await checkReferrer(env, newId, nf);
  if (nrefBad) return json({ error: nrefBad }, 400);
  await insertCabin(
    env.DB,
    Object.assign({ id: newId, created_at: Date.now() }, CABIN_DEFAULTS, nf)
  );
  const pay = {};
  for (const k of ['total_cents', 'paid_cents', 'paid_as_of', 'paid_full', 'referred_by']) if (nf[k] !== undefined) pay[k] = nf[k];
  if (Object.keys(pay).length) await updateCabin(env.DB, newId, pay);
  return json({ ok: true, id: newId });
}

export async function handleDeleteCabin(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  const id = clip(body.id, 60);
  if (!id) return json({ error: 'missing_id' }, 400);
  await removeCabinFiles(env, id).catch(() => {});
  await deleteCabin(env.DB, id);
  return json({ ok: true });
}

// Bulk repair: { status: 'available'|'booked', only: 'unnamed' }
// Marks every cabin with no guests (blank name). Booked cabins with names are
// never touched, so this is safe to run after an import done with the wrong status.
export async function handleBulkCabinStatus(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  if (body.only !== 'unnamed') return json({ error: 'bad_scope' }, 400);
  const updated = await setStatusForUnnamed(env.DB, normStatus(body.status));
  return json({ ok: true, updated });
}

// Bulk update by cabin number:
//   { cabin_numbers: ['7368', ...], cabin_type?, status?, notes?, drifter? }
// Only the fields sent are changed. Names, reservation numbers, cabin numbers
// and the TC flag are deliberately not editable here.
export async function handleBulkUpdateCabins(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  const nums = Array.isArray(body.cabin_numbers)
    ? [...new Set(body.cabin_numbers.map((n) => clip(n, 20)).filter(Boolean))]
    : [];
  if (!nums.length) return json({ error: 'no_numbers' }, 400);
  if (nums.length > 500) return json({ error: 'too_many' }, 400);
  const f = cabinFromBody(body, true);
  delete f.name;
  delete f.email;
  delete f.res_number;
  delete f.cabin_number;
  delete f.tc;
  delete f.total_cents;
  delete f.paid_cents;
  delete f.paid_as_of;
  delete f.paid_full;
  if (!Object.keys(f).length) return json({ error: 'no_fields' }, 400);
  const r = await updateCabinsByNumber(env.DB, nums, f);
  return json({ ok: true, updated: r.updated, not_found: r.notFound });
}

// Rename a cabin type everywhere: { from: 'Grand Suite / Master Navigator', to: 'Grand Terrace Suite' }
export async function handleRenameCabinType(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  const from = clip(body.from, 60);
  const to = clip(body.to, 60);
  if (!from || !to) return json({ error: 'missing_fields' }, 400);
  if (from === to) return json({ ok: true, updated: 0 });
  const updated = await renameCabinType(env.DB, from, to);
  return json({ ok: true, updated });
}

export async function handleClearCabins(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  await env.DB.prepare('DELETE FROM cabins').run();
  return json({ ok: true });
}

// Bulk import: { rows: [{name,res_number,cabin_type,cabin_number,drifter,notes}],
//   replace?: bool          wipe the list first
//   status?: 'booked'|'available'   applied to every imported row (default booked)
//   skipExisting?: bool     skip rows whose cabin # is already on the list, so
//                           loading open inventory never overwrites a booking
export async function handleImportCabins(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) return json({ error: 'no_rows' }, 400);
  if (rows.length > 500) return json({ error: 'too_many' }, 400);
  if (body.replace) {
    await env.DB.prepare('DELETE FROM cabins').run();
  }
  const status = normStatus(body.status);
  const existing = new Set(body.skipExisting && !body.replace ? await listCabinNumbers(env.DB) : []);
  let added = 0;
  let skipped = 0;
  for (const r of rows) {
    const f = cabinFromBody(r);
    if (!f.name && !f.cabin_number && !f.res_number) continue; // skip blank rows
    if (f.cabin_number && existing.has(f.cabin_number)) {
      skipped++;
      continue;
    }
    f.status = status;
    await insertCabin(env.DB, Object.assign({ id: crypto.randomUUID(), created_at: Date.now() }, CABIN_DEFAULTS, f));
    if (f.cabin_number) existing.add(f.cabin_number);
    added++;
  }
  return json({ ok: true, added, skipped });
}

// A saved choices sign-up (JSON [{label, qty}]) as one line of text: "2 x Spa; 1 x Photo package".
function choicesText(raw) {
  try {
    const a = JSON.parse(raw || '[]');
    return Array.isArray(a) ? a.filter((x) => x && x.qty > 0).map((x) => x.qty + ' x ' + x.label).join('; ') : '';
  } catch {
    return '';
  }
}
