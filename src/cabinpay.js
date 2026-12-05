// What has been paid on each cabin, read from the cruise line's own booking confirmation.
//
// The agent copy of a Margaritaville at Sea booking says what the booking costs and what has been paid. An admin drops
// the PDF on the Cabins page; it is read here (src/pdftext.js and src/masconfirmation.js are the same readers the CTT
// portal uses), matched to our cabins by cabin number, shown for review, and only then applied. Applying saves three
// numbers on the cabin (total, paid, as of when) and keeps the PDF itself, privately, with that cabin. Every upload is
// kept, so a cabin has a small payment history.
//
//   POST /api/admin/cabins/confirmation/read     body = the PDF. Reads and compares. Saves nothing.
//   POST /api/admin/cabins/confirmation/apply    body = the PDF, ?rooms=7326,7327 &name=file.pdf. Saves and files it.
//   GET  /api/admin/cabins/file?id=              opens a kept PDF (admins only)
//   POST /api/admin/cabins/file/delete           { id }
//
// Besides the money, applying also puts the booking id on the cabin as its reservation number, and the email printed in
// the top left corner of the PDF in the cabin's email when that cabin has none (an email already there is never replaced).
//
// The PDF also holds guests' dates of birth, phone numbers and the agent's commission. None of that is
// copied anywhere by this code; it only lives inside the file, which is private and opens only for a signed-in admin.

import { json } from './util.js';
import { requireAdmin } from './auth.js';
import { pdfRead } from './pdftext.js';
import { parseMasAgentCopy } from './masconfirmation.js';
import { ensureSchema, listCabins, updateCabin, insertCabinFile, getCabinFile, deleteCabinFile, countFilesWithKey, listFilesForCabin } from './db.js';

const MAX_BYTES = 10 * 1024 * 1024;
// This site is for one sailing. A confirmation for another date is almost certainly the wrong file.
const SAIL_DATE = '2027-06-26';

const clip = (s, n) => String(s == null ? '' : s).trim().slice(0, n);
const norm = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

/**
 * The email printed in the top left corner of the confirmation, above "AGENCY COPY" and the booking id, next to the lead
 * guest's name and phone. Returns it lowercased, or '' when there is none. Only that corner is searched, so the cruise
 * line's own address further down the page can never be picked up.
 */
export function leadEmailOf(text) {
  const t = String(text || '');
  const at = t.search(/BOOKING ID:/i);
  const top = t.slice(0, at >= 0 ? Math.min(at, 600) : 400);
  const m = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(top);
  return m ? m[0].toLowerCase() : '';
}

/** The uploaded PDF, read. Returns { error, status } or { buf, read }. */
/** "Rachael Lemos", "Arnesto Lemos", "Savanna Lemos" as "Rachael, Arnesto & Savanna Lemos"; guests with different last names are joined as they are. */
export function nameFromGuests(guests) {
  const g = (guests || []).map((x) => String(x || '').trim()).filter((x) => x && !/^Guest \d+$/i.test(x));
  if (!g.length) return '';
  const lasts = g.map((x) => x.split(/\s+/).slice(-1)[0].toLowerCase());
  if (g.length > 1 && lasts.every((l) => l === lasts[0])) {
    const firsts = g.map((x) => x.split(/\s+/).slice(0, -1).join(' '));
    const last = g[0].split(/\s+/).slice(-1)[0];
    return (firsts.length > 2 ? firsts.slice(0, -1).join(', ') + ' & ' + firsts[firsts.length - 1] : firsts.join(' & ')) + ' ' + last;
  }
  return g.join(' & ');
}

/** The booking number in an uploaded file's name, "AGENT_54576136_Plotts.paid.pdf" as 54576136, or ''. */
export function bookingIdFromName(name) {
  const n = String(name || '');
  const m = /AGENT[_ -]*(\d{5,})/i.exec(n) || /(\d{7,})/.exec(n);
  return m ? m[1] : '';
}

/** For a copy with only the last pages: the one cabin on our list with this booking's reservation number, as a room. */
export function partialRooms(read, cabins) {
  const hits = cabins.filter((c) => norm(c.res_number) === norm(read.bookingId) && String(c.cabin_number || '').trim());
  if (hits.length !== 1) return null;
  return [{ category: hits[0].cabin_type || '', cabin: String(hits[0].cabin_number).trim(), guests: [], subtotalCents: null }];
}

async function readUpload(request, db, url) {
  const buf = await request.arrayBuffer().catch(() => null);
  if (!buf || !buf.byteLength) return { error: 'No file arrived.', status: 400 };
  if (buf.byteLength > MAX_BYTES) return { error: 'That file is larger than 10MB, which is bigger than any confirmation.', status: 400 };
  const file = await pdfRead(buf);
  if (file.encryption === 'password' || file.encryption === 'unsupported') {
    return { error: 'That PDF is locked, so it cannot be read. Download it again from the booking system.', status: 400 };
  }
  if ((file.text || '').trim().length < 40) {
    return { error: file.images > 0 ? 'That PDF is only a picture of a page, such as a scan, so there is no text to read. Download the confirmation itself.' : 'Nothing could be read from that file.', status: 400 };
  }
  const fromName = bookingIdFromName(url && url.searchParams.get('name'));
  const read = parseMasAgentCopy(file.text, { fileBookingId: fromName });
  if (!read.ok) return { error: read.reason, status: 400 };
  read.leadEmail = leadEmailOf(file.text);
  if (read.partial) {
    // Only the last pages. The cabin comes from our own list, by the reservation number in the file's name, and only when one cabin has it.
    const rooms = partialRooms(read, await listCabins(db, {}));
    if (!rooms) return { error: `This is only the last pages of the confirmation, and reservation ${read.bookingId} (from the file name) is not on exactly one cabin in our list. Download the whole confirmation, starting at page 1.`, status: 400 };
    read.rooms = rooms;
    read.warnings = [...(read.warnings || []), 'Only the last pages of the confirmation were uploaded. The cabin was matched by the reservation number in the file name, and the guests and the sailing date could not be checked. Make sure it is the right cabin before applying.'];
  }
  if (!read.rooms.length) return { error: 'No stateroom could be found in that confirmation.', status: 400 };
  return { buf, read };
}

/**
 * Lines up each stateroom in the confirmation with one of our cabins and says what would change.
 * With one stateroom the booking's money is the cabin's. With several, the booking's total and payments are shared out
 * by each stateroom's price, because the cruise line takes the payments for the whole booking.
 */
export function planRooms(read, cabins) {
  const subs = read.rooms.map((r) => (Number(r.subtotalCents) > 0 ? Number(r.subtotalCents) : 0));
  const subSum = subs.reduce((a, b) => a + b, 0);
  const multi = read.rooms.length > 1;
  const shared = multi && read.totalCents !== null;
  const share = (i) => (subSum > 0 ? subs[i] / subSum : 1 / read.rooms.length);
  return read.rooms.map((room, i) => {
    const cabin = cabins.find((c) => String(c.cabin_number || '').trim() === String(room.cabin).trim()) || null;
    const total = !multi ? read.totalCents : shared ? Math.round(read.totalCents * share(i)) : room.subtotalCents;
    const paid = !multi ? read.paidCents : shared && read.paidCents !== null ? Math.round(read.paidCents * share(i)) : null;
    const warn = [];
    let state = 'ok';
    // The booking id goes on the cabin as its reservation number; the email from the corner goes in when the cabin has none.
    let resAction = 'fill';
    let emailAction = read.leadEmail ? 'fill' : 'none';
    if (read.cancelled) { state = 'cancelled'; warn.push('This booking says it is cancelled. Nothing is changed for a cancelled booking; check the cabin yourself.'); }
    else if (!cabin) { state = 'not_found'; warn.push(`Cabin ${room.cabin} is not on our cabin list.`); }
    else {
      if (cabin.status === 'available') warn.push('Our list shows this cabin as Available, but the cruise line has a booking on it. Applying marks it Booked' + (String(cabin.name || '').trim() ? '.' : ' and adds the guests\' names, so they can sign in to the Dive Bar.'));
      if (cabin.res_number && norm(cabin.res_number) !== norm(read.bookingId)) { state = 'res_mismatch'; resAction = 'replace'; warn.push(`Our list has reservation ${cabin.res_number} on this cabin, and this confirmation is booking ${read.bookingId}. Applying it will replace our number with the booking id.`); }
      else if (cabin.res_number) resAction = 'same';
      const have = String(cabin.email || '').split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
      if (read.leadEmail && have.length) {
        if (have.includes(read.leadEmail)) emailAction = 'same';
        else { emailAction = 'keep'; warn.push(`This cabin already has the email ${have.join(', ')}, so the confirmation's ${read.leadEmail} was not added. Change it on the cabin if it should be replaced.`); }
      }
    }
    if (multi && shared) warn.push('This booking has more than one cabin, so its money is shared out by cabin price.');
    if (total === null || total === undefined) warn.push('A total could not be found for this cabin.');
    return {
      cabin_number: room.cabin, category: room.category, guests: room.guests, state, warn,
      cabin_id: cabin ? cabin.id : null, cabin_name: cabin ? cabin.name : '',
      current: cabin ? { drifter: cabin.drifter === 'Current' || cabin.drifter === 'New' ? cabin.drifter : '', total_cents: cabin.total_cents == null ? null : cabin.total_cents, paid_cents: cabin.paid_cents == null ? null : cabin.paid_cents, paid_full: cabin.paid_full ? 1 : 0, as_of: cabin.paid_as_of || '' } : null,
      next: { total_cents: total === undefined ? null : total, paid_cents: paid === undefined ? null : paid, due_cents: total != null && paid != null ? Math.max(0, total - paid) : null },
      res: { current: cabin ? String(cabin.res_number || '') : '', next: String(read.bookingId), action: resAction },
      email: { current: cabin ? String(cabin.email || '') : '', next: read.leadEmail || '', action: emailAction },
    };
  });
}

function bookingSummary(read) {
  return {
    bookingId: read.bookingId, leadEmail: read.leadEmail || '', bookingDate: read.bookingDate, bookedBy: read.bookedBy, itinerary: read.itinerary, ship: read.ship,
    departDate: read.departDate, returnDate: read.returnDate, cancelled: read.cancelled, guestsTotal: read.guestsTotal,
    totalCents: read.totalCents, paidCents: read.paidCents, dueCents: read.dueCents,
    enhancements: (read.enhancements || []).map((e) => ({ name: e.name, qty: e.qty, totalCents: e.totalCents })), warnings: read.warnings || [],
  };
}

export async function handleConfirmationRead(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  const url = new URL(request.url);
  const got = await readUpload(request, env.DB, url);
  if (got.error) return json({ error: got.error }, got.status);
  const cabins = await listCabins(env.DB, {});
  const warnings = [];
  if (got.read.departDate && got.read.departDate !== SAIL_DATE) warnings.push(`This confirmation is for a sailing on ${got.read.departDate}, not ${SAIL_DATE}. It is probably the wrong file.`);
  return json({ ok: true, booking: bookingSummary(got.read), rooms: planRooms(got.read, cabins), warnings, storage: !!env.DOCS });
}

export async function handleConfirmationApply(request, env, url) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  const got = await readUpload(request, env.DB, url);
  if (got.error) return json({ error: got.error }, got.status);
  const read = got.read;
  if (read.departDate && read.departDate !== SAIL_DATE) return json({ error: `This confirmation is for a sailing on ${read.departDate}, not ${SAIL_DATE}.` }, 400);
  const want = new Set(String(url.searchParams.get('rooms') || '').split(',').map((s) => s.trim()).filter(Boolean));
  if (!want.size) return json({ error: 'No cabin was chosen.' }, 400);
  const cabins = await listCabins(env.DB, {});
  const plan = planRooms(read, cabins);
  // "7326:Current,7327:New": whether each cabin's guests are current Drifters or new ones. Anything else is ignored.
  const drifters = {};
  for (const pair of String(url.searchParams.get('drifters') || '').split(',')) {
    const [num, val] = pair.split(':').map((x) => (x || '').trim());
    if (num && (val === 'Current' || val === 'New')) drifters[num] = val;
  }
  // {"7326":"Paid the deposit by phone"}: a note for each cabin, added under whatever notes the cabin already has.
  let notes = {};
  try { const n = JSON.parse(url.searchParams.get('notes') || '{}'); if (n && typeof n === 'object') notes = n; } catch { notes = {}; }
  const doing = plan.filter((p) => want.has(String(p.cabin_number)) && p.cabin_id && p.state !== 'cancelled' && p.state !== 'not_found');
  if (!doing.length) return json({ error: 'None of the chosen cabins can be updated.' }, 400);
  // Keep the PDF first, so a cabin never says "paid" with no document behind it when storage is on.
  let key = '';
  if (env.DOCS) {
    key = `confirmations/${read.bookingId}/${Date.now()}-${crypto.randomUUID()}.pdf`;
    try {
      await env.DOCS.put(key, got.buf, { httpMetadata: { contentType: 'application/pdf' }, customMetadata: { booking: String(read.bookingId), by: admin.email } });
    } catch (e) {
      console.error('confirmation put failed', String((e && e.message) || e));
      return json({ error: 'The PDF could not be stored, so nothing was changed. Please try again.' }, 502);
    }
  }
  const filename = clip(url.searchParams.get('name'), 150) || `${read.bookingId}.pdf`;
  const now = Date.now();
  const applied = [];
  for (const p of doing) {
    const fields = { total_cents: p.next.total_cents, paid_cents: p.next.paid_cents, paid_as_of: today(), paid_full: 0, res_number: p.res.next };
    if (p.email.action === 'fill') fields.email = p.email.next;
    // A cabin still listed as Available, or booked with no name, is brought in: it is marked Booked and named from the confirmation,
    // because the Dive Bar only lets in a booked cabin whose name has the guest's last name.
    const row = cabins.find((c) => c.id === p.cabin_id);
    if (row && row.status === 'available') fields.status = 'booked';
    if (row && !String(row.name || '').trim() && p.guests && p.guests.length) { const nm = nameFromGuests(p.guests); if (nm) fields.name = nm; }
    if (drifters[String(p.cabin_number)]) fields.drifter = drifters[String(p.cabin_number)];
    const note = clip(notes[String(p.cabin_number)], 500);
    if (note) {
      const cab = cabins.find((c) => c.id === p.cabin_id);
      const have = String((cab && cab.notes) || '').trim();
      fields.notes = clip(have ? `${have}\n${note}` : note, 2000);
    }
    await updateCabin(env.DB, p.cabin_id, fields);
    if (key) await insertCabinFile(env.DB, { id: crypto.randomUUID(), cabin_id: p.cabin_id, booking_id: String(read.bookingId), r2_key: key, filename, size: got.buf.byteLength, uploaded_by: admin.email, uploaded_at: now, total_cents: p.next.total_cents, paid_cents: p.next.paid_cents, due_cents: p.next.due_cents });
    applied.push(String(p.cabin_number));
  }
  return json({ ok: true, applied, stored: !!key });
}

export async function handleCabinFile(request, env, url) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  const row = await getCabinFile(env.DB, clip(url.searchParams.get('id'), 60));
  if (!row) return json({ error: 'not_found' }, 404);
  if (!env.DOCS) return json({ error: 'File storage is not connected.' }, 503);
  const obj = await env.DOCS.get(row.r2_key);
  if (!obj) return json({ error: 'That file is no longer in storage.' }, 404);
  const safe = String(row.filename || 'confirmation.pdf').replace(/[^A-Za-z0-9._ -]/g, '_');
  return new Response(obj.body, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${safe}"`, 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' } });
}

export async function handleCabinFileDelete(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'unauthorized' }, 401);
  await ensureSchema(env.DB);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad_request' }, 400); }
  const row = await getCabinFile(env.DB, clip(body.id, 60));
  if (!row) return json({ error: 'not_found' }, 404);
  await deleteCabinFile(env.DB, row.id);
  // The same PDF can sit on two cabins (one booking, two staterooms), so it is only removed when nobody points at it.
  if (env.DOCS && !(await countFilesWithKey(env.DB, row.r2_key))) await env.DOCS.delete(row.r2_key).catch(() => {});
  return json({ ok: true });
}

/** When a cabin is deleted from the list, its PDFs go with it. */
export async function removeCabinFiles(env, cabinId) {
  const rows = await listFilesForCabin(env.DB, cabinId);
  for (const r of rows) {
    await deleteCabinFile(env.DB, r.id);
    if (env.DOCS && !(await countFilesWithKey(env.DB, r.r2_key))) await env.DOCS.delete(r.r2_key).catch(() => {});
  }
}
