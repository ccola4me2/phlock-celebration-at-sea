// The Drifters Shop: shirts, koozies and keycard holders (the koozies and keycard holders are custom ordered), more to come, that a signed-in cabin orders and
// pays for through Stripe Checkout, picked up on the ship at registration or shipped.
//
//   page            GET  /drifters/shop             (drawn in lounge.js)
//   guest checkout  POST /drifters/shop/checkout    (routed in lounge.js, priced and created here)
//   Stripe notice   metadata.kind === 'shop'        (worker.js passes shopOrderPaid to the webhook)
//   admin           /api/admin/shop...              items, settings, orders, handed out / shipped
//
// Prices, shipping and the charity amount are all worked out HERE from the database. A browser only says
// "this many of these items"; it can never set a price.

import { json } from './util.js';
import { requireAdmin } from './auth.js';
import { createCheckoutSession, money, sendMail, list, esc, clip, stripeMode, paymentIntentId } from './stripe.js';
import {
  ensureSchema,
  getLoungeSettings,
  setLoungeSetting,
  listShopItems,
  getShopItem,
  saveShopItem,
  deleteShopItem,
  insertShopOrder,
  setShopOrderSession,
  getShopOrder,
  markShopOrderPaid,
  markShopOrderInvoiced,
  listShopOrders,
  updateShopOrderFulfilment,
  updateShopOrderStatus,
  combineShopOrders,
} from './db.js';

const SITE = 'https://parrotheadscruise.com';
export const MAX_QTY = 20; // of one item in one order

// ---- shipping: "up to N items | price", one per line, set in Admin ----
export function parseShipping(text) {
  const tiers = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(\d{1,3})\s*[|:,]\s*\$?\s*(\d{1,4}(?:\.\d{1,2})?)\s*$/.exec(line);
    if (!m) continue;
    const upto = Number(m[1]);
    if (upto > 0) tiers.push({ upto, cents: Math.round(parseFloat(m[2]) * 100) });
  }
  return tiers.sort((a, b) => a.upto - b.upto);
}

/** The shipping price for an order of `count` items, or null when no tier covers that many. */
export function shippingCents(tiers, count) {
  for (const t of tiers) if (count <= t.upto) return t.cents;
  return null;
}

// ---- sales tax ----
// Rates are set in Admin (never in code) because they depend on the county and on the accountant's advice. One rate for an
// order picked up on the ship, one for an order shipped to a Florida address; an order shipped anywhere else has none. A rate
// left blank means no tax. The same arithmetic runs in the shop page, so the total a guest sees is the total that is saved.
export function taxRates(settings) {
  const n = (v) => {
    const x = parseFloat(String(v == null ? '' : v).replace(/[%\s]/g, ''));
    return Number.isFinite(x) && x > 0 && x <= 15 ? x : 0;
  };
  return { pickup: n(settings && settings.shop_tax_pickup), ship: n(settings && settings.shop_tax_ship), onShipping: !!(settings && settings.shop_tax_on_shipping === '1') };
}

// The states (and DC) a shipped order can go to. The shop page offers these in a list, and the server checks against them,
// so a typo in the state can never decide whether sales tax is charged.
export const US_STATES = [['AL', 'Alabama'], ['AK', 'Alaska'], ['AZ', 'Arizona'], ['AR', 'Arkansas'], ['CA', 'California'], ['CO', 'Colorado'], ['CT', 'Connecticut'], ['DE', 'Delaware'], ['DC', 'District of Columbia'], ['FL', 'Florida'], ['GA', 'Georgia'], ['HI', 'Hawaii'], ['ID', 'Idaho'], ['IL', 'Illinois'], ['IN', 'Indiana'], ['IA', 'Iowa'], ['KS', 'Kansas'], ['KY', 'Kentucky'], ['LA', 'Louisiana'], ['ME', 'Maine'], ['MD', 'Maryland'], ['MA', 'Massachusetts'], ['MI', 'Michigan'], ['MN', 'Minnesota'], ['MS', 'Mississippi'], ['MO', 'Missouri'], ['MT', 'Montana'], ['NE', 'Nebraska'], ['NV', 'Nevada'], ['NH', 'New Hampshire'], ['NJ', 'New Jersey'], ['NM', 'New Mexico'], ['NY', 'New York'], ['NC', 'North Carolina'], ['ND', 'North Dakota'], ['OH', 'Ohio'], ['OK', 'Oklahoma'], ['OR', 'Oregon'], ['PA', 'Pennsylvania'], ['RI', 'Rhode Island'], ['SC', 'South Carolina'], ['SD', 'South Dakota'], ['TN', 'Tennessee'], ['TX', 'Texas'], ['UT', 'Utah'], ['VT', 'Vermont'], ['VA', 'Virginia'], ['WA', 'Washington'], ['WV', 'West Virginia'], ['WI', 'Wisconsin'], ['WY', 'Wyoming']];

/** A state as typed or chosen ("fl", "Florida") to its two letter code, or '' when it is not one of ours. */
export function stateCode(v) {
  const t = String(v || '').trim().toLowerCase();
  const hit = US_STATES.find(([c, n]) => c.toLowerCase() === t || n.toLowerCase() === t);
  return hit ? hit[0] : '';
}

export const isFlorida = (state) => /^(fl|fla\.?|florida)$/i.test(String(state || '').trim());

/** Sales tax in cents on an order: the items, plus the shipping and handling when that is switched on. */
export function salesTaxCents(settings, delivery, state, itemsCents, shippingCents) {
  const r = taxRates(settings);
  const rate = delivery === 'ship' ? (isFlorida(state) ? r.ship : 0) : r.pickup;
  if (!rate) return 0;
  const base = itemsCents + (r.onShipping && delivery === 'ship' ? shippingCents : 0);
  return Math.round((base * rate) / 100);
}

// ---- pricing ----
/** The choices an item comes in ("Men's S, Men's M"), as a clean list. An item with none has no choices to make. */
export function optionList(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').split(/[,\n]/)) {
    const o = raw.trim().replace(/\s+/g, ' ').slice(0, 30);
    if (o && !seen.has(o.toLowerCase())) { seen.add(o.toLowerCase()); out.push(o); }
  }
  return out.slice(0, 40);
}

/** qtys is { itemId: quantity } or, for an item with choices, { "itemId|Men's L": quantity }. Returns { error } or the priced order. */
export function priceOrder(items, qtys, delivery, tiers) {
  if (!qtys || typeof qtys !== 'object' || Array.isArray(qtys)) return { error: 'bad_request' };
  const byId = new Map(items.map((i) => [i.id, i]));
  const lines = [];
  let count = 0;
  let itemsCents = 0;
  let charity = 0;
  for (const [key, raw] of Object.entries(qtys)) {
    const cut = key.indexOf('|');
    const id = cut < 0 ? key : key.slice(0, cut);
    const size = cut < 0 ? '' : key.slice(cut + 1);
    const it = byId.get(id);
    if (!it) return { error: 'bad_item' };
    const opts = optionList(it.options);
    // An item with choices takes one of its own choices; an item without takes none.
    if (opts.length ? !opts.includes(size) : size) return { error: 'bad_item' };
    const q = typeof raw === 'number' ? (Number.isInteger(raw) ? raw : NaN) : typeof raw === 'string' && /^\d{1,2}$/.test(raw.trim()) ? Number(raw) : NaN;
    if (!(q >= 0 && q <= MAX_QTY)) return { error: 'bad_qty' };
    if (q === 0) continue;
    // The choice rides in the name, so every email, list and tally already says "Drifters shirt (Men's L)".
    lines.push({ id, name: size ? `${it.name} (${size})` : it.name, size, price_cents: it.price_cents, qty: q, charity_cents: it.charity_cents || 0 });
    count += q;
    itemsCents += q * it.price_cents;
    charity += q * (it.charity_cents || 0);
  }
  if (!count) return { error: 'empty' };
  let shipping = 0;
  if (delivery === 'ship') {
    shipping = shippingCents(tiers, count);
    if (shipping === null) return { error: 'no_shipping' };
  } else if (delivery !== 'pickup') {
    return { error: 'bad_delivery' };
  }
  return { lines, count, items_cents: itemsCents, shipping_cents: shipping, total_cents: itemsCents + shipping, charity_cents: charity };
}

// ---- pre-orders: reserve now, pay later, no Stripe ----
// Until the shop takes payments, a guest only reserves. The order is kept, the guest and the team are emailed, and the
// money is collected another way (the admin ticks "Paid" when it is). Pick up on the ship is the only choice.
export const shopMode = (settings) => (settings && settings.shop_mode === 'pay' ? 'pay' : 'preorder');

/** A shipping address as typed, cleaned up, or null when something needed is missing (United States only). */
export function cleanAddress(a) {
  const x = a || {};
  const addr = { name: clip(x.name, 80), line1: clip(x.line1, 100), line2: clip(x.line2, 100), city: clip(x.city, 60), state: stateCode(x.state), postal_code: clip(x.postal_code, 12), country: 'US' };
  if (!addr.name || !addr.line1 || !addr.city || !addr.state || !/^\d{5}(-\d{4})?$/.test(addr.postal_code)) return null;
  return addr;
}

export async function shopReserve(env, cabin, body) {
  await ensureSchema(env.DB);
  const settings = await getLoungeSettings(env.DB);
  // A test cabin (reservation 999...) can reserve while the shop is closed, so a launch can be tested before guests see anything.
  if (settings.shop_open !== '1' && !String(cabin.res_number || '').startsWith('999')) return { status: 404, body: { error: 'closed' } };
  if (shopMode(settings) !== 'preorder') return { status: 404, body: { error: 'closed' } };
  const items = await listShopItems(env.DB, true);
  const priced = priceOrder(items, body && body.items, 'pickup', []);
  if (priced.error) return { status: 400, body: { error: priced.error } };
  // The listed prices are for pick up on the ship. Shipping is extra: priced from the shipping lines in Admin when they cover
  // this many items, otherwise left at $0.00 for the team to quote (the guest is told it is extra and will be confirmed).
  const delivery = body && body.delivery === 'ship' ? 'ship' : 'pickup';
  let shipping = 0;
  let shipTo = null;
  if (delivery === 'ship') {
    const addr = cleanAddress(body && body.address);
    if (!addr) return { status: 400, body: { error: 'bad_address' } };
    shipTo = JSON.stringify(addr);
    const c = shippingCents(parseShipping(settings.shop_shipping), priced.count);
    if (c !== null) shipping = c;
  }
  const id = crypto.randomUUID();
  const email = list(String(cabin.email || '').replace(/[;\s]+/g, ',')).find((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) || '';
  const tax = salesTaxCents(settings, delivery, shipTo ? JSON.parse(shipTo).state : '', priced.items_cents, shipping);
  await insertShopOrder(env.DB, {
    id,
    created_at: Date.now(),
    cabin_id: cabin.id,
    res_number: cabin.res_number,
    name: cabin.name,
    email,
    items: JSON.stringify(priced.lines),
    items_cents: priced.items_cents,
    shipping_cents: shipping,
    tax_cents: tax,
    total_cents: priced.total_cents + shipping + tax,
    charity_cents: priced.charity_cents,
    delivery,
    note: clip(body.note, 300),
    status: 'reserved',
    mode: 'preorder',
    ship_to: shipTo,
  });
  const row = await getShopOrder(env.DB, id);
  await orderConfirmation(env, row, settings);
  await orderAlert(env, row);
  return { status: 200, body: { ok: true, reserved: true } };
}

/** A guest cancels their own reservation, until it has been handed over. */
export async function shopCancel(env, cabin, id) {
  await ensureSchema(env.DB);
  const o = await getShopOrder(env.DB, clip(id, 60));
  if (!o || o.cabin_id !== cabin.id || o.mode !== 'preorder') return { status: 404, body: { error: 'not_found' } };
  if (o.status !== 'reserved' || o.handed_out_at) return { status: 400, body: { error: 'cannot_cancel' } };
  await updateShopOrderStatus(env.DB, o.id, { status: 'canceled' });
  return { status: 200, body: { ok: true } };
}

// ---- guest checkout ----
export async function shopCheckout(env, cabin, body, pass) {
  if (!env.STRIPE_SECRET_KEY) return { status: 503, body: { error: 'not_configured' } };
  await ensureSchema(env.DB);
  const settings = await getLoungeSettings(env.DB);
  // A test cabin (reservation 999...) can pay while the shop is closed, so payments can be tried before guests see them.
  if (settings.shop_open !== '1' && !String(cabin.res_number || '').startsWith('999')) return { status: 404, body: { error: 'closed' } };
  const items = await listShopItems(env.DB, true);
  const priced = priceOrder(items, body && body.items, body && body.delivery, parseShipping(settings.shop_shipping));
  if (priced.error) return { status: 400, body: { error: priced.error } };
  // A shipped order carries its address from our own form (not Stripe's), so the state is known here and the sales tax can be
  // worked out on the server, the same way a pre-order does it, before the guest is sent to pay.
  let shipTo = null;
  if (body.delivery === 'ship') {
    const addr = cleanAddress(body.address);
    if (!addr) return { status: 400, body: { error: 'bad_address' } };
    shipTo = JSON.stringify(addr);
  }
  const tax = salesTaxCents(settings, body.delivery, shipTo ? JSON.parse(shipTo).state : '', priced.items_cents, priced.shipping_cents);
  const id = crypto.randomUUID();
  const email = list(String(cabin.email || '').replace(/[;\s]+/g, ',')).find((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) || '';
  await insertShopOrder(env.DB, {
    id,
    created_at: Date.now(),
    cabin_id: cabin.id,
    res_number: cabin.res_number,
    name: cabin.name,
    email,
    items: JSON.stringify(priced.lines),
    items_cents: priced.items_cents,
    shipping_cents: priced.shipping_cents,
    tax_cents: tax,
    total_cents: priced.total_cents + tax,
    charity_cents: priced.charity_cents,
    delivery: body.delivery,
    note: clip(body.note, 300),
    ship_to: shipTo,
  });
  const lines = priced.lines.map((l) => ({ quantity: l.qty, price_data: { currency: 'usd', unit_amount: l.price_cents, product_data: { name: l.name } } }));
  if (priced.shipping_cents) lines.push({ quantity: 1, price_data: { currency: 'usd', unit_amount: priced.shipping_cents, product_data: { name: 'Shipping' } } });
  if (tax) lines.push({ quantity: 1, price_data: { currency: 'usd', unit_amount: tax, product_data: { name: 'Sales tax' } } });
  const tail = pass ? `&s=${encodeURIComponent(pass)}` : '';
  const params = {
    mode: 'payment',
    line_items: lines,
    success_url: `${SITE}/drifters/shop?paid=1${tail}`,
    cancel_url: `${SITE}/drifters/shop?canceled=1${tail}`,
    client_reference_id: id,
    customer_email: email || undefined,
    metadata: { kind: 'shop', order_id: id, res: String(cabin.res_number || '') },
    payment_intent_data: { description: 'Drifters Shop order', metadata: { kind: 'shop', order_id: id }, receipt_email: email || undefined },
  };
  try {
    const session = await createCheckoutSession(env, params, 'shop-' + id);
    await setShopOrderSession(env.DB, id, session.id);
    return { status: 200, body: { ok: true, url: session.url } };
  } catch (e) {
    console.error('shop checkout failed', String((e && e.message) || e));
    return { status: 502, body: { error: 'could_not_start' } };
  }
}

// ---- Stripe says an order was paid ----
export async function shopOrderPaid(env, session, meta) {
  const o = await getShopOrder(env.DB, meta.order_id);
  if (!o) return;
  const ci = session.collected_information || {};
  const sd = ci.shipping_details || session.shipping_details || null;
  const shipTo = sd ? JSON.stringify(Object.assign({ name: sd.name || '' }, sd.address || {})) : '';
  const details = session.customer_details || {};
  const first = await markShopOrderPaid(env.DB, o.id, {
    paid_at: Date.now(),
    paid_cents: Number(session.amount_total) || o.total_cents,
    mode: session.livemode ? 'live' : 'test',
    email: clip(details.email || session.customer_email, 160).toLowerCase(),
    ship_to: shipTo,
    session_id: session.id,
    payment_intent: paymentIntentId(session),
  });
  if (!first) {
    // Stripe resent the same notice (nothing to do), or a second payment arrived for an order that was already paid or was
    // canceled. That is real money with no order to hold it, so tell the team to look at it in Stripe.
    const pi = paymentIntentId(session);
    if ((o.status === 'paid' || o.status === 'canceled') && pi && o.payment_intent !== pi) await paymentProblemAlert(env, o, session, pi);
    return;
  }
  const row = await getShopOrder(env.DB, o.id);
  await orderConfirmation(env, row);
  await orderAlert(env, row);
}

// ---- invoices for pre-orders ----
// A pre-order collected no money. An invoice is an email with a private pay link, /drifters/pay/<order id>. The order id is a
// random UUID, so the link is the guest's own and needs no sign-in. Opening it builds a Stripe Checkout page for exactly the
// order as saved (lines, shipping, tax), and paying marks that order paid through the same webhook as any other shop order.

export const payUrl = (row) => `${SITE}/drifters/pay/${row.id}`;

/** Why an unpaid pre-order cannot be invoiced or paid yet, or '' when it is ready. */
export function invoiceProblem(row, needEmail) {
  if (!row || row.status !== 'reserved' || row.paid_at) return 'Not an unpaid reservation';
  if (needEmail && !row.email) return 'No email address on the order';
  const lines = itemsOf(row);
  if (!lines.length) return 'The order has no items';
  const sum = lines.reduce((n, l) => n + l.qty * l.price_cents, 0) + (row.shipping_cents || 0) + (row.tax_cents || 0);
  if (sum !== row.total_cents) return 'The lines do not add up to the total. Open the order and check it';
  if (row.delivery === 'ship' && !row.shipping_cents) return 'Shipping is not priced yet. Enter it on the order first';
  return '';
}

export function invoiceMessage(row, settings) {
  const first = String(row.name || '').trim().split(/\s+/)[0];
  const ship = row.delivery === 'ship';
  const reserved = new Date(row.created_at).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric' });
  const rows = itemsOf(row).map((l) => [`${l.qty} x ${l.name}`, money(l.qty * l.price_cents)]);
  if (ship) rows.push(['Shipping and handling', money(row.shipping_cents)]);
  if (row.tax_cents) rows.push(['Sales tax', money(row.tax_cents)]);
  const how = ship ? `We will ship it to:\n${addressLines(row).join('\n')}` : 'Pick it up on the ship at registration. There is nothing more to pay.';
  const by = 'Please settle your invoice at your earliest convenience.';
  // An order that was invoiced before and is being sent again has been corrected: say so, and say this one replaces the first.
  const fixed = !!row.invoiced_at;
  const lead = fixed
    ? 'We corrected your order, and this invoice replaces the one we sent earlier. Please use the Pay button below. Nothing has been charged yet.'
    : `Thank you for pre-ordering. You reserved this on ${reserved}, and nothing has been charged yet.`;
  const link = payUrl(row);
  const total = money(row.total_cents);
  const cell = 'padding:7px 0;border-bottom:1px solid #e3d9b8;font-size:15px;';
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1b2430;">
  <p style="margin:0 0 4px;font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#8a6d1f;">The Drifters Shop &middot; Invoice</p>
  <h2 style="margin:0 0 10px;color:#081627;">${first ? esc(first) + ', your' : 'Your'} ${fixed ? 'corrected ' : ''}Drifters Shop ${fixed ? 'invoice' : 'order'} is ready to pay</h2>
  <p style="margin:0 0 12px;font-size:15px;">${esc(lead)} ${esc(by)}</p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 6px;border-top:1px solid #e3d9b8;">
    ${rows.map((r) => `<tr><td style="${cell}">${esc(r[0])}</td><td align="right" style="${cell}">${esc(r[1])}</td></tr>`).join('')}
    <tr><td style="padding:9px 0;font-size:16px;font-weight:bold;">Total due</td><td align="right" style="padding:9px 0;font-size:16px;font-weight:bold;">${esc(total)}</td></tr>
  </table>
  <p style="margin:16px 0;"><a href="${esc(link)}" style="background:#c9a545;color:#081627;padding:12px 20px;border-radius:6px;text-decoration:none;font-weight:bold;display:inline-block;">Pay ${esc(total)} now</a></p>
  <p style="margin:0 0 12px;font-size:14px;color:#445;">You pay by card on a secure page run by Stripe. We never see your card number, and Stripe emails you a receipt.</p>
  <p style="margin:0 0 12px;font-size:15px;">${esc(how).replace(/\n/g, '<br>')}</p>
  <p style="margin:0 0 12px;font-size:14px;color:#445;">All proceeds go to Cruising for Change. Need to change your order, or have a question? Just reply to this email.</p>
  <p style="margin:18px 0 0;font-size:16px;">Fins up!<br>Lori, Dawn and Brent</p>
</div>`;
  const text = `${first ? first + ', your' : 'Your'} ${fixed ? 'corrected ' : ''}Drifters Shop ${fixed ? 'invoice' : 'order'} is ready to pay\n\n${lead} ${by}\n\n${rows.map((r) => r[0] + '  ' + r[1]).join('\n')}\nTotal due  ${total}\n\nPay ${total} now: ${link}\n\nYou pay by card on a secure page run by Stripe. We never see your card number, and Stripe emails you a receipt.\n\n${how}\n\nAll proceeds go to Cruising for Change. Need to change your order, or have a question? Just reply to this email.\n\nFins up!\nLori, Dawn and Brent`;
  return { subject: `${fixed ? 'Corrected: your' : 'Your'} Drifters Shop invoice: ${total} due`, html, text };
}

/**
 * The guest opened their pay link. Returns { state: 'go', url } to send them to Stripe, or a state the page explains:
 * paid, closed (canceled), soon (pay mode is not on yet), review (something about the order needs a person), missing.
 */
export async function shopPayLink(env, id) {
  await ensureSchema(env.DB);
  const o = id && /^[0-9a-f-]{36}$/i.test(id) ? await getShopOrder(env.DB, id) : null;
  if (!o) return { state: 'missing' };
  if (o.status === 'paid') return { state: 'paid' };
  if (o.status !== 'reserved') return { state: 'closed' };
  const settings = await getLoungeSettings(env.DB);
  if (!env.STRIPE_SECRET_KEY || shopMode(settings) !== 'pay') return { state: 'soon' };
  if (invoiceProblem(o, false)) return { state: 'review' };
  const lines = itemsOf(o).map((l) => ({ quantity: l.qty, price_data: { currency: 'usd', unit_amount: l.price_cents, product_data: { name: l.name } } }));
  if (o.shipping_cents) lines.push({ quantity: 1, price_data: { currency: 'usd', unit_amount: o.shipping_cents, product_data: { name: 'Shipping and handling' } } });
  if (o.tax_cents) lines.push({ quantity: 1, price_data: { currency: 'usd', unit_amount: o.tax_cents, product_data: { name: 'Sales tax' } } });
  const email = list(String(o.email || '').replace(/[;\s]+/g, ',')).find((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) || '';
  const params = {
    mode: 'payment',
    line_items: lines,
    success_url: `${SITE}/drifters/pay/${o.id}?paid=1`,
    cancel_url: `${SITE}/drifters/pay/${o.id}?canceled=1`,
    client_reference_id: o.id,
    customer_email: email || undefined,
    metadata: { kind: 'shop', order_id: o.id, res: String(o.res_number || '') },
    payment_intent_data: { description: 'Drifters Shop order', metadata: { kind: 'shop', order_id: o.id }, receipt_email: email || undefined },
  };
  try {
    const session = await createCheckoutSession(env, params);
    await setShopOrderSession(env.DB, o.id, session.id);
    return { state: 'go', url: session.url };
  } catch (e) {
    console.error('shop pay link failed', String((e && e.message) || e));
    return { state: 'error' };
  }
}

/** Every unpaid pre-order with whether it can be invoiced now, for the Admin invoices card. */
export async function invoiceRows(env, settings) {
  const orders = (await listShopOrders(env.DB, { paidOnly: false })).filter((o) => o.mode === 'preorder' && o.status === 'reserved' && !o.paid_at);
  const perRes = {};
  for (const o of orders) perRes[o.res_number] = (perRes[o.res_number] || 0) + 1;
  return Promise.all(orders.map(async (o) => {
    return {
      id: o.id,
      created_at: o.created_at,
      res_number: o.res_number,
      name: o.name,
      email: o.email,
      delivery: o.delivery,
      total_cents: o.total_cents,
      invoiced_at: o.invoiced_at || null,
      problem: invoiceProblem(o, true),
      others: perRes[o.res_number] > 1,
    };
  }));
}

/** Sends the invoice email for each picked order that is ready. Nothing is sent for one that has a problem. */
export async function sendInvoices(env, ids, settings) {
  const orders = (await listShopOrders(env.DB, { paidOnly: false })).filter((o) => ids.includes(o.id));
  const sent = [];
  const skipped = [];
  for (const o of orders) {
    const problem = o.mode !== 'preorder' ? 'Not a pre-order' : invoiceProblem(o, true);
    if (problem) { skipped.push({ id: o.id, name: o.name, reason: problem }); continue; }
    const m = invoiceMessage(o, settings);
    const ok = await sendMail(env, { to: [o.email], subject: m.subject, html: m.html, text: m.text, replyTo: list(env.DRIP_REPLY_TO || env.LEAD_NOTIFY_EMAILS) });
    if (!ok) { skipped.push({ id: o.id, name: o.name, reason: 'The email could not be sent' }); continue; }
    await markShopOrderInvoiced(env.DB, o.id, Date.now());
    sent.push({ id: o.id, name: o.name });
  }
  return { sent, skipped };
}

async function paymentProblemAlert(env, row, session, pi) {
  const to = list(env.LEAD_NOTIFY_EMAILS || env.ADMIN_EMAILS);
  const amount = money(Number(session.amount_total) || 0);
  const why = row.status === 'canceled' ? 'the order had been canceled' : 'the order was already paid';
  const subject = `Shop payment needs a look: Res ${row.res_number || 'not on file'}, ${row.name || '(no name)'}, ${amount}`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1b2430;">
  <h2 style="margin:0 0 8px;color:#a02a1c;">A shop payment arrived that has no order to hold it</h2>
  <p style="margin:0 0 10px;font-size:15px;">${esc(amount)} was paid for ${esc(row.name || '')} (reservation ${esc(row.res_number || 'not on file')}), but ${esc(why)}. It is in Stripe as ${esc(pi)}. Look at it in Stripe and refund it if it should not stand.</p>
  <p style="margin:16px 0;"><a href="${SITE}/admin/shop" style="background:#c9a545;color:#081627;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:bold;">Open the orders</a></p></div>`;
  return sendMail(env, { to, subject, html, text: `${subject}\n\n${amount} was paid, but ${why}. Stripe: ${pi}. Refund it in Stripe if it should not stand.\n\n${SITE}/admin/shop` });
}

function itemsOf(row) {
  try {
    return JSON.parse(row.items || '[]');
  } catch {
    return [];
  }
}

/**
 * Works out what combining several unpaid pre-orders from one reservation would produce, without touching anything.
 * `orders` are the rows picked; `opts.qtys` is { "itemId|size": qty } to lower a line (a repeat that was really a duplicate);
 * `opts.delivery` is 'pickup' or 'ship'. Quantities can only be lowered, never raised, and the prices stay as they were
 * when each order was placed. Returns { error } or { target_id, cancel_ids, lines, fields } where `fields` is the new
 * state of the kept order (the oldest). The address is always kept, even when the order is picked up on the ship.
 */
export function combinePlan(orders, opts, settings) {
  const o = opts || {};
  if (!Array.isArray(orders) || orders.length < 2) return { error: 'Pick at least two orders to combine.' };
  const res = String(orders[0].res_number || '').trim();
  if (!res || orders.some((x) => String(x.res_number || '').trim() !== res)) return { error: 'Only orders with the same reservation number can be combined.' };
  if (orders.some((x) => x.mode !== 'preorder' || x.status !== 'reserved' || x.paid_at || x.payment_intent)) return { error: 'Only unpaid pre-orders can be combined. Leave out any order that is paid or canceled.' };
  const sorted = orders.slice().sort((a, b) => a.created_at - b.created_at);
  const target = sorted[0];

  const merged = new Map();
  for (const x of sorted) {
    for (const l of itemsOf(x)) {
      const key = l.id + '|' + (l.size || '');
      const q = Number(l.qty) || 0;
      const m = merged.get(key);
      if (m) { m.have += q; m.orders.add(x.id); }
      else merged.set(key, { key, id: l.id, name: l.name, size: l.size || '', price_cents: l.price_cents, charity_cents: l.charity_cents || 0, have: q, orders: new Set([x.id]) });
    }
  }
  const lines = [];
  for (const m of merged.values()) {
    const want = o.qtys && o.qtys[m.key] !== undefined ? Math.floor(Number(o.qtys[m.key])) : m.have;
    if (!(want >= 0 && want <= m.have)) return { error: 'A quantity can be lowered but not raised.' };
    lines.push({ key: m.key, id: m.id, name: m.name, size: m.size, price_cents: m.price_cents, charity_cents: m.charity_cents, have: m.have, repeat: m.orders.size > 1, qty: want });
  }
  const kept = lines.filter((l) => l.qty > 0);
  if (!kept.length) return { error: 'The combined order would be empty.' };

  const delivery = o.delivery === 'ship' || o.delivery === 'pickup' ? o.delivery : target.delivery;
  const withAddress = sorted.find((x) => x.ship_to);
  const shipTo = target.ship_to || (withAddress ? withAddress.ship_to : null);
  if (delivery === 'ship' && !shipTo) return { error: 'None of these orders has an address, so the combined order cannot be shipped.' };
  const itemsCents = kept.reduce((n, l) => n + l.qty * l.price_cents, 0);
  const charity = kept.reduce((n, l) => n + l.qty * l.charity_cents, 0);
  const state = addressState({ ship_to: shipTo });
  // Shipping and handling is quoted by hand afterwards (as for any shipped pre-order), so it starts at zero here.
  const tax = salesTaxCents(settings, delivery, state, itemsCents, 0);

  const day = (x) => new Date(x.created_at).toISOString().slice(0, 10);
  const notes = [];
  for (const x of sorted) { const t = String(x.note || '').trim(); if (t && !notes.includes(t)) notes.push(t); }
  notes.push('Combined from the orders of ' + sorted.map(day).join(', ') + '.');
  if (delivery === 'pickup' && shipTo) notes.push('Address on file in case we need to ship: ' + addressLines({ ship_to: shipTo }).join(', ') + '.');
  return {
    target_id: target.id,
    cancel_ids: sorted.slice(1).map((x) => x.id),
    lines: lines.map(({ key, name, size, price_cents, qty, have, repeat }) => ({ key, name, size, price_cents, qty, have, repeat })),
    fields: {
      items: JSON.stringify(kept.map((l) => ({ id: l.id, name: l.name, size: l.size, price_cents: l.price_cents, qty: l.qty, charity_cents: l.charity_cents }))),
      items_cents: itemsCents,
      shipping_cents: 0,
      tax_cents: tax,
      total_cents: itemsCents + tax,
      charity_cents: charity,
      delivery,
      note: clip(notes.join(' '), 1000),
      ship_to: shipTo,
    },
  };
}

/**
 * What has to be made, grouped by product with the sizes together: [{ id, name, total, sizes: [{ size, qty }] }].
 * `orders` are the paid and reserved orders; `items` is the shop's item list (its order and its size lists set the order here).
 * A product with no sizes (a koozie) has one entry with an empty size.
 */
export function makeList(orders, items) {
  const known = new Map((items || []).map((it, i) => [it.id, { it, i }]));
  const products = new Map();
  for (const o of orders || []) {
    for (const l of itemsOf(o)) {
      const hit = known.get(l.id);
      const name = hit ? hit.it.name : String(l.name || 'Item').replace(/\s*\([^)]*\)\s*$/, '') || 'Item';
      const key = hit ? l.id : 'x:' + name;
      let p = products.get(key);
      if (!p) { p = { id: key, name, order: hit ? hit.i : 9999, opts: hit ? optionList(hit.it.options) : [], sizes: new Map(), total: 0 }; products.set(key, p); }
      const size = String(l.size || '').trim();
      const qty = Number(l.qty) || 0;
      if (qty <= 0) continue;
      p.sizes.set(size, (p.sizes.get(size) || 0) + qty);
      p.total += qty;
    }
  }
  return [...products.values()]
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    .map((p) => {
      const at = (s) => { const i = p.opts.indexOf(s); return i < 0 ? 9999 : i; };
      const sizes = [...p.sizes.entries()].sort((a, b) => at(a[0]) - at(b[0]) || a[0].localeCompare(b[0])).map(([size, qty]) => ({ size, qty }));
      return { id: p.id, name: p.name, total: p.total, sizes };
    });
}

function addressState(row) {
  try {
    return JSON.parse(row.ship_to || '{}').state || '';
  } catch {
    return '';
  }
}

function addressLines(row) {
  try {
    const a = JSON.parse(row.ship_to || '{}');
    return [a.name, a.line1, a.line2, [a.city, a.state, a.postal_code].filter(Boolean).join(', '), a.country].filter(Boolean);
  } catch {
    return [];
  }
}

export function reservationMessage(row, settings) {
  const items = itemsOf(row);
  const first = String(row.name || '').trim().split(/\s+/)[0];
  const pay = clip((settings && settings.shop_paynote) || '', 300) || 'We will email you how to pay before the cruise.';
  const rows = items.map((l) => `${l.qty} x ${l.name}  ${money(l.qty * l.price_cents)}`);
  const ship = row.delivery === 'ship';
  if (ship) rows.push(row.shipping_cents ? `Shipping and handling  ${money(row.shipping_cents)}` : 'Shipping and handling  to be confirmed');
  if (row.tax_cents) rows.push(`Sales tax  ${money(row.tax_cents)}`);
  rows.push(`Total  ${money(row.total_cents)}${ship && !row.shipping_cents ? ' plus shipping and handling' : ''}`);
  const how = ship
    ? `We will ship it to:\n${addressLines(row).join('\n')}\n\nThe prices above are the pick up prices, so shipping and handling is extra.${row.shipping_cents ? '' : ' We will email you the cost before you pay.'}`
    : 'Pick it up on the ship at registration.';
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1b2430;">
  <p style="margin:0 0 4px;font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#8a6d1f;">The Drifters Shop</p>
  <h2 style="margin:0 0 10px;color:#081627;">Thank you${first ? ', ' + esc(first) : ''}! Your pre-order is reserved.</h2>
  <ul style="margin:0 0 12px;padding-left:20px;font-size:15px;line-height:1.7;">${rows.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
  <p style="margin:0 0 12px;font-size:15px;"><b>Nothing has been charged.</b> ${esc(pay)}</p>
  <p style="margin:0 0 12px;font-size:15px;">${esc(how).replace(/\n/g, '<br>')} Need to change it? Open the shop and cancel the reservation, then reserve again.</p>
  <p style="margin:0 0 12px;font-size:14px;color:#445;">Sold to benefit Cruising for Change.</p>
  <p style="margin:16px 0;"><a href="${SITE}/drifters/shop" style="background:#c9a545;color:#081627;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:bold;">Open the shop</a></p>
  <p style="margin:18px 0 0;font-size:16px;">Fins up!<br>Lori, Dawn and Brent</p>
</div>`;
  const text = `Thank you${first ? ', ' + first : ''}! Your pre-order is reserved.\n\n${rows.join('\n')}\n\nNothing has been charged. ${pay}\n\n${how} Need to change it? Open the shop and cancel the reservation, then reserve again.\n\nSold to benefit Cruising for Change.\n\n${SITE}/drifters/shop\n\nFins up!\nLori, Dawn and Brent`;
  return { subject: 'Your Drifters Shop pre-order is reserved', html, text };
}

export function orderConfirmMessage(row) {
  const test = row.mode === 'test';
  const items = itemsOf(row);
  const first = String(row.name || '').trim().split(/\s+/)[0];
  const how = row.delivery === 'ship' ? 'We will ship it to the address you gave and email you the tracking number.' : 'Pick it up on the ship at registration. Nothing more to pay.';
  const rows = items.map((l) => `${l.qty} x ${l.name}  ${money(l.qty * l.price_cents)}`);
  if (row.shipping_cents) rows.push(`Shipping  ${money(row.shipping_cents)}`);
  rows.push(`Total  ${money(row.paid_cents != null ? row.paid_cents : row.total_cents)}`);
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1b2430;">
  <p style="margin:0 0 4px;font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#8a6d1f;">The Drifters Shop</p>
  <h2 style="margin:0 0 10px;color:#081627;">Thank you${first ? ', ' + esc(first) : ''}! Your order is in.</h2>
  <ul style="margin:0 0 12px;padding-left:20px;font-size:15px;line-height:1.7;">${rows.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
  <p style="margin:0 0 12px;font-size:15px;">${esc(how)}</p>
  ${row.delivery === 'ship' && addressLines(row).length ? `<p style="margin:0 0 12px;font-size:14px;color:#445;"><b>Shipping to:</b><br>${addressLines(row).map(esc).join('<br>')}</p>` : ''}
  <p style="margin:0 0 12px;font-size:14px;color:#445;">All proceeds go to Cruising for Change. Stripe also emails you a receipt.</p>
  <p style="margin:16px 0;"><a href="${SITE}/drifters/shop" style="background:#c9a545;color:#081627;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:bold;">Open the shop</a></p>
  <p style="margin:18px 0 0;font-size:16px;">Fins up!<br>Lori, Dawn and Brent</p>
</div>`;
  const text = `Thank you${first ? ', ' + first : ''}! Your order is in.\n\n${rows.join('\n')}\n\n${how}${row.delivery === 'ship' && addressLines(row).length ? '\n\nShipping to:\n' + addressLines(row).join('\n') : ''}\n\nAll proceeds go to Cruising for Change. Stripe also emails you a receipt.\n\n${SITE}/drifters/shop\n\nFins up!\nLori, Dawn and Brent`;
  return { subject: `${test ? '[Test] ' : ''}Your Drifters Shop order`, html, text };
}

async function orderConfirmation(env, row, settings) {
  if (!row.email) return false;
  const m = row.status === 'reserved' ? reservationMessage(row, settings) : orderConfirmMessage(row);
  return sendMail(env, { to: [row.email], subject: m.subject, html: m.html, text: m.text, replyTo: list(env.DRIP_REPLY_TO || env.LEAD_NOTIFY_EMAILS) });
}

async function orderAlert(env, row) {
  // An order from a test cabin (reservation 999...) alerts only the test inbox, never the whole team.
  const testInbox = String(env.TEST_EMAIL_REDIRECTS || '').split(',').map((p) => (p.split('=')[1] || '').trim()).filter(Boolean);
  const to = String(row.res_number || '').startsWith('999') && testInbox.length ? testInbox : list(env.LEAD_NOTIFY_EMAILS || env.ADMIN_EMAILS);
  const reserved = row.status === 'reserved';
  const test = row.mode === 'test';
  const items = itemsOf(row).map((l) => `${l.qty} x ${l.name}`);
  const ship = row.delivery === 'ship';
  const subject = `${test ? '[Test] ' : ''}${reserved ? 'Shop pre-order' : 'Shop order'}: Res ${row.res_number || 'not on file'}, ${row.name || '(no name)'}, ${money(row.paid_cents != null ? row.paid_cents : row.total_cents)}`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1b2430;">
  <p style="margin:0 0 4px;font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#8a6d1f;">${test ? 'Test order' : reserved ? 'New pre-order' : 'New order'} &middot; Drifters Shop</p>
  <h2 style="margin:0 0 4px;color:#081627;">Reservation ${esc(row.res_number || 'not on file')}</h2>
  <p style="margin:0 0 12px;font-size:16px;">${esc(row.name || '')}</p>
  <ul style="margin:0 0 12px;padding-left:20px;font-size:15px;line-height:1.6;">${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>
  <p style="margin:0 0 6px;"><b>${ship ? 'Ship it' : 'Pick up on the ship at registration'}</b>${ship ? ' (shipping ' + money(row.shipping_cents) + ')' : ''}</p>
  ${ship && addressLines(row).length ? `<p style="margin:0 0 10px;">${addressLines(row).map(esc).join('<br>')}</p>` : ''}
  ${row.note ? `<p style="margin:0 0 10px;"><b>Note:</b> ${esc(row.note)}</p>` : ''}
  ${reserved ? `<p style="margin:0 0 10px;"><b>Reserved, not paid:</b> ${esc(money(row.total_cents))} to collect${ship && !row.shipping_cents ? ', plus shipping to quote' : ''}.</p>` : `<p style="margin:0 0 10px;"><b>Paid:</b> ${esc(money(row.paid_cents != null ? row.paid_cents : row.total_cents))}.</p>`}
  <p style="margin:16px 0;"><a href="${SITE}/admin/shop" style="background:#c9a545;color:#081627;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:bold;">Open the orders</a></p>
</div>`;
  const text = `${subject}${reserved ? ' (reserved, not paid)' : ''}\n\n${items.join('\n')}\n${ship ? 'Ship it (shipping ' + money(row.shipping_cents) + ')\n' + addressLines(row).join('\n') : 'Pick up on the ship at registration'}${row.note ? '\nNote: ' + row.note : ''}\n\n${SITE}/admin/shop`;
  return sendMail(env, { to, subject, html, text });
}

async function shippingQuoteEmail(env, row) {
  if (!row || !row.email) return false;
  const first = String(row.name || '').trim().split(/\s+/)[0];
  const subject = 'Shipping for your Drifters Shop pre-order';
  const body = `Shipping and handling for your pre-order is ${money(row.shipping_cents)}, so your new total is ${money(row.total_cents)}. Nothing has been charged yet.`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1b2430;"><h2 style="margin:0 0 10px;color:#081627;">Shipping for your pre-order${first ? ', ' + esc(first) : ''}</h2><p style="margin:0 0 12px;font-size:15px;">${esc(body)}</p><p style="margin:0 0 12px;font-size:15px;">If you would rather pick it up on the ship at registration, open the shop, cancel the reservation and reserve again with pick up.</p><p style="margin:18px 0 0;">Fins up!<br>Lori, Dawn and Brent</p></div>`;
  return sendMail(env, { to: [row.email], subject, html, text: `${body}\n\nIf you would rather pick it up on the ship at registration, open the shop, cancel the reservation and reserve again with pick up.\n\nFins up!\nLori, Dawn and Brent`, replyTo: list(env.DRIP_REPLY_TO || env.LEAD_NOTIFY_EMAILS) });
}

async function shippedEmail(env, row) {
  if (!row.email || !row.tracking) return false;
  const first = String(row.name || '').trim().split(/\s+/)[0];
  const subject = `${row.mode === 'test' ? '[Test] ' : ''}Your Drifters Shop order has shipped`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1b2430;"><h2 style="margin:0 0 10px;color:#081627;">Good news${first ? ', ' + esc(first) : ''}: it shipped!</h2><p style="margin:0 0 12px;font-size:15px;">Tracking: <b>${esc(row.tracking)}</b></p><p style="margin:18px 0 0;">Fins up!<br>Lori, Dawn and Brent</p></div>`;
  return sendMail(env, { to: [row.email], subject, html, text: `Good news${first ? ', ' + first : ''}: it shipped!\n\nTracking: ${row.tracking}\n\nFins up!\nLori, Dawn and Brent`, replyTo: list(env.DRIP_REPLY_TO || env.LEAD_NOTIFY_EMAILS) });
}

// ---- admin ----
function cleanItem(b) {
  const row = {};
  if (b.id) row.id = clip(b.id, 60);
  if (b.name !== undefined) row.name = clip(b.name, 120);
  if (b.price !== undefined) {
    const c = Math.round(Number(String(b.price).replace(/[$,\s]/g, '')) * 100);
    row.price_cents = c >= 50 && c <= 100000 ? c : NaN;
  }
  if (b.image_url !== undefined) {
    const u = clip(b.image_url, 500);
    row.image_url = /^(\/[^\s]*|https:\/\/[^\s]+)$/.test(u) ? u : '';
  }
  if (b.blurb !== undefined) row.blurb = clip(b.blurb, 300);
  if (b.maker !== undefined) row.maker = clip(b.maker, 80);
  if (b.charity !== undefined) {
    const c = Math.round(Number(String(b.charity || 0).replace(/[$,\s]/g, '')) * 100);
    row.charity_cents = c >= 0 && c <= 100000 ? c : NaN;
  }
  if (b.options !== undefined) row.options = optionList(b.options).join(', ');
  if (b.sort_order !== undefined) row.sort_order = Math.max(0, Math.min(999, parseInt(b.sort_order, 10) || 0));
  if (b.active !== undefined) row.active = b.active ? 1 : 0;
  return row;
}

export async function handleShopAdmin(request, env, url) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  const path = url.pathname;

  if (path === '/api/admin/shop' && request.method === 'GET') {
    const [items, orders, settings] = await Promise.all([listShopItems(env.DB, false), listShopOrders(env.DB, { paidOnly: false }), getLoungeSettings(env.DB)]);
    const paid = orders.filter((o) => o.status === 'paid');
    if (url.searchParams.get('format') === 'csv') {
      const escCsv = (v) => { let s = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
      const lines = ['date,status,mode,reservation,name,email,items,delivery,shipping,tax,total,ship_to,note,handed_out,shipped,tracking'].concat(
        orders.map((o) => [new Date(o.created_at).toISOString(), o.status, o.mode || '', o.res_number, o.name, o.email, itemsOf(o).map((l) => l.qty + ' x ' + l.name).join('; '), o.delivery, (o.shipping_cents / 100).toFixed(2), ((o.tax_cents || 0) / 100).toFixed(2), (o.total_cents / 100).toFixed(2), addressLines(o).join(' / '), o.note, o.handed_out_at ? new Date(o.handed_out_at).toISOString() : '', o.shipped_at ? new Date(o.shipped_at).toISOString() : '', o.tracking].map(escCsv).join(','))
      );
      return new Response(lines.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="shop-orders.csv"', 'Cache-Control': 'no-store' } });
    }
    const live = paid.filter((o) => o.mode !== 'test');
    const reserved = orders.filter((o) => o.status === 'reserved');
    // A list for the printer or the shirt maker: one row per product and size, paid and reserved orders (not test or canceled).
    if (url.searchParams.get('format') === 'make-csv') {
      const csvCell = (v) => { const t = String(v == null ? '' : v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
      const rows = ['product,size,quantity'];
      for (const p of makeList(live.concat(reserved), items)) for (const s of p.sizes) rows.push([p.name, s.size || 'One size', s.qty].map(csvCell).join(','));
      return new Response(rows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="what-to-make.csv"', 'Cache-Control': 'no-store' } });
    }
    // What has to be made: every real order that is paid or reserved. Test orders and canceled ones are left out.
    const toMake = {};
    for (const o of live.concat(reserved)) for (const l of itemsOf(o)) toMake[l.name] = (toMake[l.name] || 0) + l.qty;
    return json({
      items,
      orders: orders.map((o) => Object.assign({}, o, { lines: itemsOf(o), address: addressLines(o) })),
      settings: { open: settings.shop_open === '1', orderby: settings.shop_orderby || '', shipping: settings.shop_shipping || '', mode: shopMode(settings), paynote: settings.shop_paynote || '', book: { on: settings.shop_book_on === '1', title: settings.shop_book_title || '', author: settings.shop_book_author || '', blurb: settings.shop_book_blurb || '', badge: settings.shop_book_badge || '', image: settings.shop_book_image || '', url: settings.shop_book_url || '', fine: settings.shop_book_fine || '' }, tax_pickup: settings.shop_tax_pickup || '', tax_ship: settings.shop_tax_ship || '', tax_on_shipping: settings.shop_tax_on_shipping === '1' },
      totals: { live_orders: live.length, live_cents: live.reduce((n, o) => n + (o.paid_cents || 0), 0), charity_cents: live.reduce((n, o) => n + (o.charity_cents || 0), 0), test_orders: paid.length - live.length, reserved_orders: reserved.length, reserved_cents: reserved.reduce((n, o) => n + (o.total_cents || 0), 0) },
      to_make: Object.entries(toMake).map(([name, qty]) => ({ name, qty })),
      make: makeList(live.concat(reserved), items),
      stripe: { configured: !!env.STRIPE_SECRET_KEY, webhook: !!env.STRIPE_WEBHOOK_SECRET, mode: env.STRIPE_SECRET_KEY ? stripeMode(env) : '' },
    });
  }

  if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }

  if (path === '/api/admin/shop/item') {
    const row = cleanItem(body);
    if (Number.isNaN(row.price_cents)) return json({ error: 'The price must be between $0.50 and $1,000.00.' }, 400);
    if (Number.isNaN(row.charity_cents)) return json({ error: 'The charity amount must be between $0.00 and $1,000.00.' }, 400);
    if (!row.id && (!row.name || row.price_cents === undefined)) return json({ error: 'An item needs a name and a price.' }, 400);
    if (row.id && !(await getShopItem(env.DB, row.id))) return json({ error: 'not_found' }, 404);
    if (row.price_cents !== undefined && row.charity_cents !== undefined && row.charity_cents > row.price_cents) return json({ error: 'The charity amount cannot be more than the price.' }, 400);
    const id = await saveShopItem(env.DB, row);
    return json({ ok: true, id });
  }
  if (path === '/api/admin/shop/item/delete') {
    const id = clip(body.id, 60);
    if (!id) return json({ error: 'missing_id' }, 400);
    await deleteShopItem(env.DB, id);
    return json({ ok: true });
  }
  if (path === '/api/admin/shop/settings') {
    if (body.open !== undefined) await setLoungeSetting(env.DB, 'shop_open', body.open ? '1' : '0');
    if (body.orderby !== undefined) await setLoungeSetting(env.DB, 'shop_orderby', clip(body.orderby, 80));
    if (body.shipping !== undefined) await setLoungeSetting(env.DB, 'shop_shipping', clip(body.shipping, 600));
    if (body.mode !== undefined) await setLoungeSetting(env.DB, 'shop_mode', body.mode === 'pay' ? 'pay' : 'preorder');
    if (body.paynote !== undefined) await setLoungeSetting(env.DB, 'shop_paynote', clip(body.paynote, 300));
    for (const [key, set] of [['tax_pickup', 'shop_tax_pickup'], ['tax_ship', 'shop_tax_ship']]) {
      if (body[key] === undefined) continue;
      const raw = String(body[key]).replace(/[%\s]/g, '');
      if (raw !== '' && !(/^\d{1,2}(\.\d{1,3})?$/.test(raw) && parseFloat(raw) <= 15)) return json({ error: 'A tax rate is a percent between 0 and 15, like 7 or 7.5.' }, 400);
      await setLoungeSetting(env.DB, set, raw);
    }
    if (body.book && typeof body.book === 'object') {
      const bk = body.book;
      const url = clip(bk.url, 500);
      if (url && !/^https:\/\/[^\s"<>]+$/.test(url)) return json({ error: 'The book link must start with https://' }, 400);
      const img = clip(bk.image, 300);
      if (img && !/^(\/[^\s"<>]*|https:\/\/[^\s"<>]+)$/.test(img)) return json({ error: 'The cover image must be a path like /assets/img/shop/book.jpg or an https link.' }, 400);
      if (bk.on && (!url || !clip(bk.title, 120))) return json({ error: 'To show the book, add its title and its link first.' }, 400);
      await setLoungeSetting(env.DB, 'shop_book_on', bk.on ? '1' : '0');
      await setLoungeSetting(env.DB, 'shop_book_title', clip(bk.title, 120));
      await setLoungeSetting(env.DB, 'shop_book_author', clip(bk.author, 120));
      await setLoungeSetting(env.DB, 'shop_book_blurb', clip(bk.blurb, 400));
      await setLoungeSetting(env.DB, 'shop_book_badge', clip(bk.badge, 120));
      await setLoungeSetting(env.DB, 'shop_book_fine', clip(bk.fine, 200));
      await setLoungeSetting(env.DB, 'shop_book_image', img);
      await setLoungeSetting(env.DB, 'shop_book_url', url);
    }
    if (body.tax_on_shipping !== undefined) await setLoungeSetting(env.DB, 'shop_tax_on_shipping', body.tax_on_shipping ? '1' : '0');
    return json({ ok: true });
  }
  // Invoices for pre-orders: list what can be sent, preview one email, or send. Nothing goes out unless { send: true, ids }.
  if (path === '/api/admin/shop/invoices') {
    const st = await getLoungeSettings(env.DB);
    const ready = shopMode(st) === 'pay' && !!env.STRIPE_SECRET_KEY;
    if (body.preview_id) {
      const o = await getShopOrder(env.DB, clip(body.preview_id, 60));
      if (!o || o.status !== 'reserved') return json({ error: 'not_found' }, 404);
      const m = invoiceMessage(o, st);
      return json({ ok: true, to: o.email, subject: m.subject, html: m.html, text: m.text, link: payUrl(o) });
    }
    if (body.send) {
      if (!ready) return json({ error: 'Turn on "Pay by card with Stripe" in the shop settings first, so the pay links work.' }, 400);
      const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map((i) => clip(i, 60)).filter(Boolean))].slice(0, 100) : [];
      if (!ids.length) return json({ error: 'Tick the orders to invoice first.' }, 400);
      const r = await sendInvoices(env, ids, st);
      return json({ ok: true, sent: r.sent.length, skipped: r.skipped });
    }
    return json({ ok: true, ready, rows: await invoiceRows(env, st) });
  }
  // Combine several unpaid pre-orders from one reservation into the oldest one; the rest are canceled (kept for the record).
  // With preview: true nothing is saved, the page just gets the combined lines and totals to show before the team confirms.
  if (path === '/api/admin/shop/combine') {
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map((i) => clip(i, 60)).filter(Boolean))].slice(0, 12) : [];
    const rows = [];
    for (const i of ids) { const r = await getShopOrder(env.DB, i); if (r) rows.push(r); }
    if (rows.length !== ids.length) return json({ error: 'One of those orders could not be found. Reload the page and try again.' }, 404);
    const st = await getLoungeSettings(env.DB);
    const plan = combinePlan(rows, { qtys: body.qtys && typeof body.qtys === 'object' ? body.qtys : null, delivery: body.delivery }, st);
    if (plan.error) return json({ error: plan.error }, 400);
    if (body.preview) return json({ ok: true, preview: true, lines: plan.lines, fields: Object.assign({}, plan.fields, { items: undefined }), target_id: plan.target_id, cancel_ids: plan.cancel_ids });
    await combineShopOrders(env.DB, plan.target_id, plan.fields, plan.cancel_ids);
    return json({ ok: true, target_id: plan.target_id, canceled: plan.cancel_ids.length });
  }
  if (path === '/api/admin/shop/order') {
    const id = clip(body.id, 60);
    const o = id && (await getShopOrder(env.DB, id));
    if (!o) return json({ error: 'not_found' }, 404);
    const f = {};
    if (body.handed_out !== undefined) f.handed_out_at = body.handed_out ? o.handed_out_at || Date.now() : null;
    if (body.shipped !== undefined) f.shipped_at = body.shipped ? o.shipped_at || Date.now() : null;
    if (body.tracking !== undefined) f.tracking = clip(body.tracking, 120);
    await updateShopOrderFulfilment(env.DB, id, f);
    // A pre-order is paid some other way, so the team ticks it paid here (or unticks it), or cancels it.
    if (o.mode === 'preorder') {
      // The shipping and handling for a shipped pre-order, set (or changed) by hand until it is paid.
      if (body.shipping !== undefined && o.delivery === 'ship' && o.status === 'reserved') {
        const c = Math.round(Number(String(body.shipping).replace(/[$,\s]/g, '')) * 100);
        if (!(c >= 0 && c <= 50000)) return json({ error: 'The shipping must be between $0.00 and $500.00.' }, 400);
        const st = await getLoungeSettings(env.DB);
        const tax = salesTaxCents(st, 'ship', addressState(o), o.items_cents, c);
        await updateShopOrderStatus(env.DB, id, { shipping_cents: c, tax_cents: tax, total_cents: o.items_cents + c + tax });
        if (c > 0 && c !== o.shipping_cents) await shippingQuoteEmail(env, await getShopOrder(env.DB, id));
      }
      if (body.paid !== undefined && (o.status === 'reserved' || o.status === 'paid')) {
        await updateShopOrderStatus(env.DB, id, body.paid ? { status: 'paid', paid_at: o.paid_at || Date.now(), paid_cents: o.total_cents } : { status: 'reserved', paid_at: null, paid_cents: null });
      }
      if (body.canceled !== undefined) {
        if (body.canceled && (o.status === 'reserved' || o.status === 'paid')) await updateShopOrderStatus(env.DB, id, { status: 'canceled' });
        else if (!body.canceled && o.status === 'canceled') await updateShopOrderStatus(env.DB, id, o.paid_at ? { status: 'paid' } : { status: 'reserved' });
      }
    }
    // The guest is told when an order is shipped AND has a tracking number: whichever of the two is done last sends it,
    // and a changed tracking number on a shipped order sends the new one.
    const after = await getShopOrder(env.DB, id);
    let emailed = false;
    const newlyShipped = !o.shipped_at && !!after.shipped_at;
    const newTracking = !!after.tracking && after.tracking !== o.tracking;
    if (after.shipped_at && after.tracking && (newlyShipped || newTracking)) emailed = await shippedEmail(env, after);
    return json({ ok: true, emailed });
  }
  return json({ error: 'not_found' }, 404);
}
