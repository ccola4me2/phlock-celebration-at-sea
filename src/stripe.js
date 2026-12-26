// Stripe, without the SDK: Checkout Sessions over fetch, and webhook signature checks with Web Crypto.
//
//   GET  /api/donate/config      is online giving switched on? (public)
//   POST /api/donate/checkout    start a gift: returns the Stripe-hosted payment page address (public)
//   POST /api/stripe/webhook     Stripe tells us a payment went through, or was refunded (signature checked)
//   GET  /api/admin/donations    the gifts list for the admin page (admin only)
//
// Two secrets are set in the Cloudflare dashboard, never in this repo:
//   STRIPE_SECRET_KEY      sk_test_... while testing, sk_live_... when real
//   STRIPE_WEBHOOK_SECRET  whsec_... from the webhook endpoint pointed at /api/stripe/webhook
// Without STRIPE_SECRET_KEY the Donate page says online giving is coming soon and nothing can be charged.
// In the webhook endpoint also tick charge.refunded, so a refund made in Stripe shows up on the Gifts list and the shop orders.

import { json, sha256Hex } from './util.js';
import { requireAdmin } from './auth.js';
import { ensureSchema, insertDonation, setDonationSession, markDonationPaid, getDonation, listDonations, applyRefund, rateLimited } from './db.js';

const SITE = 'https://parrotheadscruise.com';

// cruisingforchange.org/donate is the charity's own Donate page. It uses this same API from the visitor's browser (not through
// its Worker, so the per-visitor limit still sees each visitor), and Stripe sends its donors back there.
const DONATE_ORIGINS = ['https://cruisingforchange.org', 'https://www.cruisingforchange.org'];

// Florida requires the registration number and this statement, in capital letters, on every solicitation, written
// confirmation, receipt or reminder of a contribution (Chapter 496, Florida Statutes). SOC Small Charity, issued 12/15/2026,
// expires 12/15/2027: renew the registration and update the number here if it changes.
export const FL_REG_NUMBER = 'CH150149';
export const FL_STATE_NOTICE = 'A COPY OF THE OFFICIAL REGISTRATION AND FINANCIAL INFORMATION MAY BE OBTAINED FROM THE DIVISION OF CONSUMER SERVICES BY CALLING TOLL-FREE (800-435-7352) WITHIN THE STATE. REGISTRATION DOES NOT IMPLY ENDORSEMENT, APPROVAL, OR RECOMMENDATION BY THE STATE.';
const API = 'https://api.stripe.com/v1';

export function clip(s, n) {
  return String(s == null ? '' : s).trim().slice(0, n);
}

export function money(cents) {
  const n = Math.round(Number(cents) || 0);
  const whole = Math.floor(Math.abs(n) / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (n < 0 ? '-' : '') + '$' + whole + '.' + String(Math.abs(n) % 100).padStart(2, '0');
}

// ---- talking to Stripe ----
function addParams(out, value, prefix) {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) value.forEach((v, i) => addParams(out, v, `${prefix}[${i}]`));
  else if (typeof value === 'object') for (const [k, v] of Object.entries(value)) addParams(out, v, prefix ? `${prefix}[${k}]` : k);
  else out.append(prefix, String(value));
}

/** Stripe wants nested form fields: { line_items: [{ quantity: 1 }] } becomes line_items[0][quantity]=1. */
export function encodeForm(obj) {
  const out = new URLSearchParams();
  addParams(out, obj, '');
  return out;
}

export function stripeMode(env) {
  return /^(sk|rk)_live_/.test(String(env.STRIPE_SECRET_KEY || '')) ? 'live' : 'test';
}

export async function createCheckoutSession(env, params, idempotencyKey) {
  const headers = { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const r = await fetch(`${API}/checkout/sessions`, { method: 'POST', headers, body: encodeForm(params) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.url) throw new Error((data.error && data.error.message) || `stripe_${r.status}`);
  return data;
}

// ---- webhook signature (Stripe-Signature: t=<time>,v1=<hex hmac of "<time>.<raw body>">) ----
export async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export function parseSignatureHeader(header) {
  const out = { t: '', v1: [] };
  for (const part of String(header || '').split(',')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') out.t = v;
    else if (k === 'v1') out.v1.push(v);
  }
  return out;
}

/** True only for a body Stripe signed with this secret, recently (5 minutes) so an old capture cannot be replayed. */
export async function verifyStripeSignature(rawBody, header, secret, opts) {
  const o = opts || {};
  if (!secret) return false;
  const { t, v1 } = parseSignatureHeader(header);
  if (!/^\d+$/.test(t) || !v1.length) return false;
  const now = o.now !== undefined ? o.now : Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(t)) > (o.tolerance !== undefined ? o.tolerance : 300)) return false;
  const expected = await (o.hmac || hmacSha256Hex)(secret, `${t}.${rawBody}`);
  return v1.some((sig) => safeEqual(sig, expected));
}

// ---- gifts ----
/** The extra a donor adds so the charity still receives the whole gift after Stripe's card fee (standard US rate unless overridden). */
export function coverFeeCents(netCents, env) {
  const pct = Number((env && env.STRIPE_FEE_PERCENT) || 2.9) / 100;
  const fixed = Number((env && env.STRIPE_FEE_FIXED_CENTS) || 30);
  return Math.max(0, Math.ceil((netCents + fixed) / (1 - pct)) - netCents);
}

// Starting a gift is open to anyone, and each start writes a row, so it is rationed: a few tries per visitor, and a ceiling for
// everyone together (card testing bots start hundreds of payment pages to find live card numbers).
export const DONATE_LIMIT_IP = 5;
export const DONATE_LIMIT_ALL = 100;
export const DONATE_WINDOW_MS = 10 * 60 * 1000;

const MIN_GIFT = 100; // $1.00
const MAX_GIFT = 1000000; // $10,000.00 (a larger gift can be arranged by phone)

export async function handleDonateApi(request, env, url) {
  const origin = request.headers.get('Origin') || '';
  const partner = DONATE_ORIGINS.includes(origin) ? origin : '';
  if (request.method === 'OPTIONS') {
    if (!partner) return new Response(null, { status: 403 });
    return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': partner, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' } });
  }
  const res = await donateApi(request, env, url, partner || SITE);
  if (partner) {
    res.headers.set('Access-Control-Allow-Origin', partner);
    res.headers.set('Vary', 'Origin');
  }
  return res;
}

// `site` is where the donor came from, and where Stripe sends them back to. Only ever SITE or one of DONATE_ORIGINS.
async function donateApi(request, env, url, site) {
  const configured = !!env.STRIPE_SECRET_KEY;
  if (url.pathname === '/api/donate/config' && request.method === 'GET') {
    return json({
      configured,
      mode: configured ? stripeMode(env) : '',
      pct: Number(env.STRIPE_FEE_PERCENT || 2.9),
      fixed: Number(env.STRIPE_FEE_FIXED_CENTS || 30),
      min: MIN_GIFT,
      max: MAX_GIFT,
    }, 200, { 'Cache-Control': 'no-store' });
  }
  if (url.pathname !== '/api/donate/checkout' || request.method !== 'POST') return json({ error: 'not_found' }, 404);
  if (!configured) return json({ error: 'not_configured' }, 503);
  let b;
  try {
    b = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  const dollars = Number(String(b.amount == null ? '' : b.amount).replace(/[$,\s]/g, ''));
  const gift = Math.round(dollars * 100);
  if (!Number.isFinite(dollars) || !(gift >= MIN_GIFT && gift <= MAX_GIFT)) return json({ error: 'bad_amount' }, 400);
  const email = clip(b.email, 160).toLowerCase();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'bad_email' }, 400);
  const fee = b.cover_fee === true ? coverFeeCents(gift, env) : 0;
  const name = clip(b.name, 120);
  const note = clip(b.note, 300);
  await ensureSchema(env.DB);
  const who = (await sha256Hex('donate|' + (request.headers.get('CF-Connecting-IP') || 'unknown'))).slice(0, 24);
  if ((await rateLimited(env.DB, 'donate:ip:' + who, DONATE_LIMIT_IP, DONATE_WINDOW_MS)) || (await rateLimited(env.DB, 'donate:all', DONATE_LIMIT_ALL, DONATE_WINDOW_MS))) {
    return json({ error: 'too_many' }, 429, { 'Retry-After': '600' });
  }
  const id = crypto.randomUUID();
  await insertDonation(env.DB, { id, created_at: Date.now(), amount_cents: gift, fee_cents: fee, name, email, note });
  const lines = [{ quantity: 1, price_data: { currency: 'usd', unit_amount: gift, product_data: { name: 'Gift to Cruising for Change' } } }];
  if (fee) lines.push({ quantity: 1, price_data: { currency: 'usd', unit_amount: fee, product_data: { name: 'Card processing fee (so the full gift reaches the charity)' } } });
  try {
    const session = await createCheckoutSession(
      env,
      {
        mode: 'payment',
        submit_type: 'donate',
        line_items: lines,
        success_url: `${site}/donate?thanks=1`,
        cancel_url: `${site}/donate?canceled=1`,
        client_reference_id: id,
        customer_email: email || undefined,
        metadata: { kind: 'donation', donation_id: id },
        payment_intent_data: { description: 'Gift to Cruising for Change', metadata: { kind: 'donation', donation_id: id } },
      },
      'donation-' + id
    );
    await setDonationSession(env.DB, id, session.id);
    return json({ ok: true, url: session.url });
  } catch (e) {
    console.error('stripe checkout failed', String((e && e.message) || e));
    return json({ error: 'could_not_start' }, 502);
  }
}

// ---- Stripe tells us a payment went through ----
// `handlers` maps a payment's metadata.kind to a function(env, session, metadata), so other parts of the site
// (the shop) take their own payments without this file importing them.
export async function handleStripeWebhook(request, env, handlers) {
  if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
  const raw = await request.text();
  if (!(await verifyStripeSignature(raw, request.headers.get('Stripe-Signature'), env.STRIPE_WEBHOOK_SECRET))) {
    return json({ error: 'bad_signature' }, 400);
  }
  let ev;
  try {
    ev = JSON.parse(raw);
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  await ensureSchema(env.DB);
  const obj = (ev && ev.data && ev.data.object) || {};
  if ((ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') && obj.payment_status === 'paid') {
    const meta = obj.metadata || {};
    if (meta.kind === 'donation' && meta.donation_id) await donationPaid(env, obj, meta.donation_id);
    else if (meta.kind && handlers && handlers[meta.kind]) await handlers[meta.kind](env, obj, meta);
  }
  // A refund made in Stripe (the whole payment or part of it) is copied onto the gift or order it belongs to.
  if (ev.type === 'charge.refunded') await chargeRefunded(env, obj);
  // Every other event is acknowledged and ignored, so Stripe does not keep retrying it.
  return json({ received: true });
}

// The PaymentIntent a Checkout Session was paid with (an id on a webhook, an object when expanded).
export function paymentIntentId(session) {
  const pi = session && session.payment_intent;
  return typeof pi === 'string' ? pi : pi && pi.id ? pi.id : '';
}

const REFUND_TARGETS = { donation: ['donations', 'donation_id'], shop: ['shop_orders', 'order_id'] };

/** charge.refunded: `amount_refunded` is the running total, `refunded` is true only when the whole charge is back. */
export async function chargeRefunded(env, charge) {
  const meta = charge.metadata || {};
  const pi = typeof charge.payment_intent === 'string' ? charge.payment_intent : '';
  // The payment's own metadata says which kind it is; without it, try both tables by PaymentIntent.
  const kinds = REFUND_TARGETS[meta.kind] ? [meta.kind] : Object.keys(REFUND_TARGETS);
  for (const kind of kinds) {
    const [table, idKey] = REFUND_TARGETS[kind];
    const hit = await applyRefund(env.DB, table, { id: meta[idKey] || '', payment_intent: pi }, { refunded_cents: charge.amount_refunded, full: charge.refunded === true, at: Date.now() });
    if (!hit) continue;
    if (hit.changed) await refundAlert(env, kind, hit.row);
    return true;
  }
  return false;
}

async function refundAlert(env, kind, row) {
  const to = list(env.LEAD_NOTIFY_EMAILS || env.ADMIN_EMAILS);
  const test = row.mode === 'test';
  const what = kind === 'donation' ? 'gift' : 'shop order';
  const whole = row.status === 'refunded';
  const who = String(row.name || '').trim() || row.email || (kind === 'shop' ? 'reservation ' + (row.res_number || '') : 'a donor');
  const subject = `${test ? '[Test] ' : ''}${whole ? 'Refunded' : 'Part refunded'}: ${what} from ${who}, ${money(row.refunded_cents)}`;
  const link = kind === 'donation' ? `${SITE}/admin/donations` : `${SITE}/admin/shop`;
  const text = `${subject}\n\nStripe refunded ${money(row.refunded_cents)} of this ${what}${whole ? ' (all of it)' : ''}. The ${kind === 'donation' ? 'Gifts list' : 'Shop orders'} page has been updated.${kind === 'shop' ? ' Check whether the items still need to be made or handed out.' : ''}\n\n${link}`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1b2430;"><h2 style="margin:0 0 10px;color:#081627;">${esc(subject)}</h2><p style="margin:0 0 10px;">Stripe refunded <b>${esc(money(row.refunded_cents))}</b> of this ${what}${whole ? ' (all of it)' : ''}. The ${kind === 'donation' ? 'Gifts list' : 'Shop orders'} page has been updated.${kind === 'shop' ? ' Check whether the items still need to be made or handed out.' : ''}</p><p style="margin:16px 0;"><a href="${link}" style="background:#c9a545;color:#081627;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:bold;">Open it</a></p></div>`;
  return sendMail(env, { to, subject, html, text });
}

async function donationPaid(env, session, donationId) {
  const d = await getDonation(env.DB, donationId);
  if (!d) return;
  const details = session.customer_details || {};
  const first = await markDonationPaid(env.DB, d.id, {
    paid_at: Date.now(),
    paid_cents: Number(session.amount_total) || d.amount_cents + d.fee_cents,
    mode: session.livemode ? 'live' : 'test',
    name: clip(details.name, 120),
    email: clip(details.email || session.customer_email, 160).toLowerCase(),
    session_id: session.id,
    payment_intent: paymentIntentId(session),
  });
  if (!first) return; // Stripe resent the event: the thank-you already went out
  const row = await getDonation(env.DB, d.id);
  await thankDonor(env, row);
  await alertTeam(env, row);
}

export async function sendMail(env, msg) {
  try {
    if (!env.RESEND_API_KEY || !msg.to || !msg.to.length) return false;
    const body = { from: env.MAIL_FROM || 'Parrothead Day Cruise <noreply@parrotheadscruise.com>', to: msg.to, subject: msg.subject, html: msg.html, text: msg.text };
    if (msg.replyTo && msg.replyTo.length) body.reply_to = msg.replyTo;
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return r.ok;
  } catch {
    return false;
  }
}

export const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
export const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function thankYouMessage(env, d) {
  const test = d.mode === 'test';
  const first = String(d.name || '').trim().split(/\s+/)[0];
  const gift = money(d.amount_cents);
  const coveredFee = d.fee_cents > 0;
  const lead = `Your gift of ${gift} to Cruising for Change went through.${coveredFee ? ' Thank you for covering the card fee too, so the whole gift goes where it is meant to.' : ''}`;
  const para2 = 'Stripe also emails you a receipt for your records. All proceeds from Cruising for Change go to Singing for Change, which puts them straight into small community grants.';
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1b2430;">
  <p style="margin:0 0 4px;font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#8a6d1f;">Cruising for Change</p>
  <h2 style="margin:0 0 12px;color:#081627;">Thank you${first ? ', ' + esc(first) : ''}!</h2>
  <p style="margin:0 0 12px;font-size:16px;">${esc(lead)}</p>
  <p style="margin:0 0 12px;font-size:15px;color:#33404d;">${esc(para2)}</p>
  <p style="margin:18px 0 0;font-size:16px;">Fins up, bubbles up!<br>Lori, Dawn and Brent</p>
  <p style="margin:22px 0 0;font-size:11px;line-height:1.5;color:#667;">Florida registration number ${FL_REG_NUMBER}. ${FL_STATE_NOTICE}</p>
</div>`;
  const text = `Thank you${first ? ', ' + first : ''}!\n\n${lead}\n\n${para2}\n\nFins up, bubbles up!\nLori, Dawn and Brent\n\nFlorida registration number ${FL_REG_NUMBER}. ${FL_STATE_NOTICE}`;
  return { subject: `${test ? '[Test] ' : ''}Thank you from Cruising for Change`, html, text };
}

async function thankDonor(env, d) {
  if (!d.email) return false;
  const m = thankYouMessage(env, d);
  return sendMail(env, { to: [d.email], subject: m.subject, html: m.html, text: m.text, replyTo: list(env.DRIP_REPLY_TO || env.LEAD_NOTIFY_EMAILS) });
}

async function alertTeam(env, d) {
  const to = list(env.LEAD_NOTIFY_EMAILS || env.ADMIN_EMAILS);
  const test = d.mode === 'test';
  const who = String(d.name || '').trim() || d.email || 'a donor';
  const subject = `${test ? '[Test] ' : ''}New gift: ${money(d.amount_cents)} from ${who}`;
  const rows = [['Gift', money(d.amount_cents)], d.fee_cents ? ['Also covered the card fee', money(d.fee_cents)] : null, ['Name', d.name || '(not given)'], ['Email', d.email || '(not given)'], d.note ? ['Note', d.note] : null].filter(Boolean);
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1b2430;">
  <p style="margin:0 0 4px;font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#8a6d1f;">${test ? 'Test gift' : 'New gift'} &middot; Cruising for Change</p>
  <h2 style="margin:0 0 10px;color:#081627;">${esc(money(d.amount_cents))} from ${esc(who)}</h2>
  ${rows.map(([k, v]) => `<p style="margin:0 0 6px;"><b>${esc(k)}:</b> ${esc(v)}</p>`).join('')}
  <p style="margin:16px 0;"><a href="${SITE}/admin/donations" style="background:#c9a545;color:#081627;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:bold;">Open the gifts list</a></p>
</div>`;
  const text = `${subject}\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${SITE}/admin/donations`;
  return sendMail(env, { to, subject, html, text });
}

// ---- admin ----
export async function handleDonationsAdmin(request, env, url) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  const rows = await listDonations(env.DB);
  if (url.searchParams.get('format') === 'csv') {
    const escCsv = (v) => { let s = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = ['date,status,mode,gift,card_fee_covered,paid_total,name,email,note'].concat(
      rows.map((r) => [new Date(r.created_at).toISOString(), r.status, r.mode || '', (r.amount_cents / 100).toFixed(2), (r.fee_cents / 100).toFixed(2), r.paid_cents != null ? (r.paid_cents / 100).toFixed(2) : '', r.name, r.email, r.note].map(escCsv).join(','))
    );
    return new Response(lines.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="gifts.csv"', 'Cache-Control': 'no-store' } });
  }
  const live = rows.filter((r) => r.status === 'paid' && r.mode === 'live');
  const test = rows.filter((r) => r.status === 'paid' && r.mode === 'test');
  const sum = (a, k) => a.reduce((n, r) => n + (r[k] || 0), 0);
  return json({
    donations: rows,
    totals: { live_count: live.length, live_cents: Math.max(0, sum(live, 'amount_cents') - sum(live, 'refunded_cents')), live_refunded_cents: sum(rows.filter((r) => r.mode === 'live'), 'refunded_cents'), live_fee_cents: sum(live, 'fee_cents'), test_count: test.length, test_cents: sum(test, 'amount_cents'), pending: rows.filter((r) => r.status === 'pending').length },
    stripe: { configured: !!env.STRIPE_SECRET_KEY, webhook: !!env.STRIPE_WEBHOOK_SECRET, mode: env.STRIPE_SECRET_KEY ? stripeMode(env) : '' },
  });
}
