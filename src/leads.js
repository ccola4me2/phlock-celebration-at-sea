// Native lead capture + in-house CRM endpoints (replaces the GHL form).
// Public: POST /api/lead (save + attribute + email alert).
// Admin: GET /api/admin/leads (list/CSV), POST /api/admin/leads/update.

import { requireAdmin } from './auth.js';
import { ensureSchema, insertLead, getLead, listLeads, updateLead, deleteLead, insertConversion, getCabin, mergeLeads } from './db.js';
import { syncDripForStatus } from './drip.js';
import { json, parseCookies } from './util.js';

const ATTR_COOKIE = 'phc_attr';
const VALID_STATUS = ['new', 'contacted', 'quoted', 'booked', 'lost'];

function clip(s, n) {
  return String(s == null ? '' : s).trim().slice(0, n);
}

function readAttr(request) {
  try {
    return JSON.parse(parseCookies(request)[ATTR_COOKIE] || '{}');
  } catch {
    return {};
  }
}

// ---- public: capture a lead ----
export async function handleCreateLead(request, env, ctx) {
  if (!env.DB) return json({ error: 'unavailable' }, 503);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }

  // Honeypot: bots fill hidden fields. Pretend success, save nothing.
  if (clip(body.company, 100) || clip(body.website, 100)) return json({ ok: true });

  const email = clip(body.email, 160);
  const phone = clip(body.phone, 40);
  const first = clip(body.first_name, 80);
  if (!first || (!email && !phone)) {
    return json({ error: 'missing_fields' }, 400);
  }
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ error: 'bad_email' }, 400);
  }

  await ensureSchema(env.DB);
  const attr = readAttr(request);
  const id = crypto.randomUUID();
  const now = Date.now();
  const lead = {
    id,
    created_at: now,
    first_name: first,
    last_name: clip(body.last_name, 80),
    email,
    phone,
    state: clip(body.state, 60),
    cabin: clip(body.cabin, 120),
    heard: clip(body.heard, 160),
    message: clip(body.message, 4000),
    advisor: clip(attr.advisor, 60),
    source: clip(attr.source, 60),
    medium: clip(attr.medium, 60),
    campaign: clip(attr.campaign, 60),
    referrer: clip(attr.referrer, 120),
    landing: clip(attr.landing, 120),
    status: 'new',
  };

  try {
    await insertLead(env.DB, lead);
    // The lead IS the conversion — record it for reporting.
    await insertConversion(env.DB, {
      id: crypto.randomUUID(),
      advisor: lead.advisor,
      source: lead.source,
      medium: lead.medium,
      campaign: lead.campaign,
      content: lead.advisor,
      landing: lead.landing,
      created_at: now,
    });
  } catch {
    return json({ error: 'save_failed' }, 500);
  }

  // Fire the email alert without blocking the response.
  if (ctx && ctx.waitUntil) ctx.waitUntil(sendLeadEmail(env, lead).catch(() => {}));

  // Clear the attribution cookie so a later separate inquiry isn't mis-attributed.
  return json({ ok: true }, 200, {
    'Set-Cookie': `${ATTR_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure; HttpOnly`,
  });
}

async function sendLeadEmail(env, lead) {
  const key = env.RESEND_API_KEY;
  if (!key) return;
  const to = String(env.LEAD_NOTIFY_EMAILS || env.ADMIN_EMAILS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!to.length) return;
  const from = env.MAIL_FROM || 'Parrothead Cruise <onboarding@resend.dev>';
  const name = `${lead.first_name} ${lead.last_name}`.trim() || '(no name)';
  const origin = lead.advisor
    ? `Advisor tag: ${lead.advisor}`
    : lead.source
      ? `Source: ${lead.source}`
      : lead.referrer
        ? `Referrer: ${lead.referrer}`
        : 'Direct';
  // A lead that came through a Drifter's Bring-a-friend link: name the cabin rather than show ref-<id>.
  let referredBy = '';
  if (/^ref-/.test(lead.campaign || '') && env.DB) {
    try {
      const c = await getCabin(env.DB, lead.campaign.slice(4));
      if (c) referredBy = `${c.cabin_number ? c.cabin_number + ' · ' : ''}${c.name || ''} (Dive Bar link)`;
    } catch { /* the alert still goes */ }
  }
  const esc = (s) => String(s || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const row = (k, v) => (v ? `<tr><td style="padding:4px 10px;color:#667;">${k}</td><td style="padding:4px 10px;"><b>${esc(v)}</b></td></tr>` : '');
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px;">
      <h2 style="color:#0c2038;">New cruise inquiry</h2>
      <table style="border-collapse:collapse;font-size:14px;">
        ${row('Name', name)}
        ${row('Email', lead.email)}
        ${row('Phone', lead.phone)}
        ${row('State', lead.state)}
        ${row('Cabin interest', lead.cabin)}
        ${row('Heard about us', lead.heard)}
        ${row('Message', lead.message)}
        ${row('Came from', origin)}
        ${row(referredBy ? 'Referred by' : 'Campaign', referredBy || lead.campaign)}
      </table>
      <p style="margin-top:16px;"><a href="https://parrotheadscruise.com/admin/leads" style="background:#c9a545;color:#081627;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:bold;">Open in Admin</a></p>
    </div>`;
  const payload = { from, to, subject: `New cruise inquiry: ${name}`, html };
  if (lead.email) payload.reply_to = lead.email;
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

// ---- admin: list + update ----
export async function handleListLeads(request, env, url) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  const q = url.searchParams;
  const opts = {
    status: VALID_STATUS.includes(q.get('status')) ? q.get('status') : undefined,
    advisor: q.get('advisor') || undefined,
    q: q.get('q') ? clip(q.get('q'), 80) : undefined,
  };
  const leads = await listLeads(env.DB, opts);
  if (q.get('format') === 'csv') {
    const cols = ['created_at', 'first_name', 'last_name', 'email', 'phone', 'state', 'cabin', 'heard', 'advisor', 'source', 'campaign', 'status', 'assigned_to', 'drip_status', 'message', 'notes'];
    const escCsv = (v) => {
      const s = String(v == null ? '' : v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [cols.join(',')];
    for (const l of leads) {
      lines.push(cols.map((c) => (c === 'created_at' ? new Date(l[c]).toISOString() : escCsv(l[c]))).join(','));
    }
    return new Response(lines.join('\n'), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="leads.csv"',
        'Cache-Control': 'no-store',
      },
    });
  }
  return json({ leads });
}

export async function handleUpdateLead(request, env) {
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
  const fields = {};
  if (body.status !== undefined) {
    if (!VALID_STATUS.includes(body.status)) return json({ error: 'bad_status' }, 400);
    fields.status = body.status;
  }
  if (body.assigned_to !== undefined) fields.assigned_to = clip(body.assigned_to, 60);
  if (body.notes !== undefined) fields.notes = clip(body.notes, 8000);
  const before = fields.status !== undefined ? await getLead(env.DB, id) : null;
  await updateLead(env.DB, id, fields);
  // Contacted/Quoted enters the drip sequence; Booked/Lost leaves it.
  if (before) await syncDripForStatus(env.DB, before, fields.status);
  return json({ ok: true });
}

// Bulk import existing leads (e.g. from GoHighLevel). Admin-only; does NOT send
// email alerts (these are historical), and lets you set source/status per row.
export async function handleImportLeads(request, env) {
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
  if (rows.length > 1000) return json({ error: 'too_many' }, 400);
  const STATUS = ['new', 'contacted', 'quoted', 'booked', 'lost'];
  let added = 0;
  for (const r of rows) {
    const first = clip(r.first_name, 80);
    const email = clip(r.email, 160);
    const phone = clip(r.phone, 40);
    if (!first && !email && !phone) continue;
    let created = Date.now();
    if (r.created_at) {
      const t = Date.parse(r.created_at);
      if (!Number.isNaN(t)) created = t;
    }
    await insertLead(env.DB, {
      id: crypto.randomUUID(),
      created_at: created,
      first_name: first,
      last_name: clip(r.last_name, 80),
      email,
      phone,
      state: clip(r.state, 60),
      cabin: clip(r.cabin, 120),
      heard: clip(r.heard, 160),
      message: clip(r.message, 4000),
      advisor: clip(r.advisor, 60),
      source: clip(r.source, 60),
      medium: clip(r.medium, 60),
      campaign: clip(r.campaign, 60),
      referrer: '',
      landing: '',
      status: STATUS.includes(r.status) ? r.status : 'new',
    });
    added++;
  }
  return json({ ok: true, added });
}

// Admin adds a lead by hand (a phone call, a referral). No alert email: the
// person entering it already knows. Tagged source 'admin' so Reports can tell.
export async function handleAdminCreateLead(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  const first = clip(body.first_name, 80);
  const email = clip(body.email, 160);
  const phone = clip(body.phone, 40);
  if (!first) return json({ error: 'missing_first_name' }, 400);
  if (!email && !phone) return json({ error: 'missing_contact' }, 400);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'bad_email' }, 400);
  const id = crypto.randomUUID();
  await insertLead(env.DB, {
    id,
    created_at: Date.now(),
    first_name: first,
    last_name: clip(body.last_name, 80),
    email,
    phone,
    state: clip(body.state, 60),
    cabin: clip(body.cabin, 120),
    heard: clip(body.heard, 160),
    message: clip(body.message, 4000),
    advisor: '',
    source: 'admin',
    medium: 'manual',
    campaign: '',
    referrer: '',
    landing: '',
    status: VALID_STATUS.includes(body.status) ? body.status : 'new',
  });
  const extra = {};
  if (clip(body.assigned_to, 60)) extra.assigned_to = clip(body.assigned_to, 60);
  if (clip(body.notes, 8000)) extra.notes = clip(body.notes, 8000);
  if (Object.keys(extra).length) await updateLead(env.DB, id, extra);
  return json({ ok: true, id });
}

/**
 * Works out what merging repeat entries of one person would produce, without touching anything. `leads` are the rows picked.
 * The oldest lead is kept (so the first contact, and where they first came from, stay as they were) and takes the details the
 * others add: the newest phone, state, cabin and assignee, every message and note in date order, and a status (the newest
 * lead's, unless that is only "new"). Drip emails are never started by a merge: the kept lead's drip state stays, unless
 * someone unsubscribed, which always wins. Returns { error } or { target_id, delete_ids, fields, drip_note, lines }.
 */
export function mergePlan(leads, opts) {
  const o = opts || {};
  if (!Array.isArray(leads) || leads.length < 2) return { error: 'Pick at least two leads to merge.' };
  const emails = new Set(leads.map((l) => String(l.email || '').trim().toLowerCase()));
  const phones = new Set(leads.map((l) => String(l.phone || '').replace(/\D/g, '').slice(-10)));
  const sameEmail = emails.size === 1 && !emails.has('');
  const samePhone = phones.size === 1 && [...phones][0].length >= 7;
  if (!sameEmail && !samePhone) return { error: 'These do not look like the same person: they have different emails and phone numbers. Only merge repeat entries of one person.' };

  const sorted = leads.slice().sort((a, b) => a.created_at - b.created_at);
  const target = sorted[0];
  const newestFirst = sorted.slice().reverse();
  const newest = (k) => { const hit = newestFirst.find((l) => String(l[k] || '').trim()); return hit ? String(hit[k]).trim() : ''; };
  const oldest = (k) => { const hit = sorted.find((l) => String(l[k] || '').trim()); return hit ? String(hit[k]).trim() : ''; };
  // Dated the way the admin page shows them (Eastern time), so a note says 12/29 when the lead list says 12/29.
  const day = (l) => new Date(l.created_at).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const many = sorted.length > 1;

  const msgs = sorted.filter((l) => String(l.message || '').trim());
  const message = msgs.length > 1 ? msgs.map((l) => day(l) + ': ' + String(l.message).trim()).join('\n\n') : msgs.length ? String(msgs[0].message).trim() : '';

  const notes = [];
  for (const l of sorted) { const t = String(l.notes || '').trim(); if (t) notes.push(many ? day(l) + ': ' + t : t); }
  const came = (l) => [l.source, l.campaign].filter(Boolean).join(', ') || 'direct';
  for (const l of sorted.slice(1)) notes.push('Merged with the lead of ' + day(l) + ' (came from: ' + came(l) + ').');

  let status = newestFirst[0].status;
  if (status === 'new') { const better = newestFirst.find((l) => l.status && l.status !== 'new'); if (better) status = better.status; }
  if (o.status !== undefined) { if (!VALID_STATUS.includes(o.status)) return { error: 'That status is not one of the choices.' }; status = o.status; }

  const unsub = sorted.find((l) => l.drip_status === 'unsubscribed');
  let drip = {};
  let dripNote = 'Drip emails stay as they are on the kept lead.';
  if (unsub) { drip = { drip_status: 'unsubscribed', drip_next_at: null, unsubscribed_at: unsub.unsubscribed_at, unsub_token: target.unsub_token || unsub.unsub_token }; dripNote = 'This person unsubscribed from drip emails, so none will be sent.'; }
  else if (!target.drip_status && sorted.some((l) => l.drip_status)) { drip = { drip_status: 'stopped', drip_next_at: null }; dripNote = 'Drip emails stay stopped: the merge never starts a new sequence.'; }
  const dripAfter = drip.drip_status !== undefined ? drip.drip_status : target.drip_status;
  if (dripAfter === 'active' && !['contacted', 'quoted'].includes(status)) { drip = Object.assign({}, drip, { drip_status: 'stopped', drip_next_at: null }); dripNote = 'Drip emails stop, because the status is no longer Contacted or Quoted.'; }
  else if (dripAfter === 'stopped' || dripAfter === 'done') dripNote = dripAfter === 'done' ? 'The drip sequence already finished and does not restart.' : 'Drip emails stay stopped.';
  else if (dripAfter === 'active') dripNote = 'The drip sequence on the kept lead carries on as it was.';
  else if (!dripAfter) dripNote = 'No drip emails are started by this merge.';

  return {
    target_id: target.id,
    delete_ids: sorted.slice(1).map((l) => l.id),
    drip_note: dripNote,
    lines: sorted.map((l) => ({ id: l.id, created_at: l.created_at, status: l.status, came_from: came(l), kept: l.id === target.id })),
    fields: Object.assign(
      {
        first_name: oldest('first_name'),
        last_name: oldest('last_name'),
        email: oldest('email'),
        phone: newest('phone'),
        state: newest('state'),
        cabin: newest('cabin'),
        message: clip(message, 4000),
        status,
        assigned_to: newest('assigned_to'),
        notes: clip(notes.join('\n'), 8000),
      },
      drip
    ),
  };
}

export async function handleMergeLeads(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map((i) => clip(i, 60)).filter(Boolean))].slice(0, 8) : [];
  const rows = [];
  for (const i of ids) { const r = await getLead(env.DB, i); if (r) rows.push(r); }
  if (rows.length !== ids.length) return json({ error: 'One of those leads could not be found. Reload the page and try again.' }, 404);
  const plan = mergePlan(rows, { status: body.status || undefined });
  if (plan.error) return json({ error: plan.error }, 400);
  if (body.preview) return json({ ok: true, preview: true, fields: plan.fields, lines: plan.lines, drip_note: plan.drip_note, target_id: plan.target_id });
  await mergeLeads(env.DB, plan.target_id, plan.fields, plan.delete_ids);
  return json({ ok: true, target_id: plan.target_id, merged: plan.delete_ids.length });
}

export async function handleDeleteLead(request, env) {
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
  await deleteLead(env.DB, id);
  return json({ ok: true });
}
