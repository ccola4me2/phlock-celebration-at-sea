// D1 access + lazy schema bootstrap.
// The schema is created on demand (CREATE TABLE IF NOT EXISTS) the first time
// the DB is touched in an isolate, so there is no separate migration step to
// run. Public/static requests never call this, so a DB hiccup can't take the
// marketing site down.

let schemaReady = false;

export async function ensureSchema(db) {
  if (schemaReady) return;
  const statements = [
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT,
      name TEXT,
      role TEXT NOT NULL DEFAULT 'admin',
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      last_login_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
    `CREATE TABLE IF NOT EXISTS visits (
      id TEXT PRIMARY KEY,
      advisor TEXT,
      source TEXT,
      medium TEXT,
      campaign TEXT,
      content TEXT,
      landing TEXT,
      referrer TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_visits_created ON visits(created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_visits_advisor ON visits(advisor)`,
    `CREATE TABLE IF NOT EXISTS conversions (
      id TEXT PRIMARY KEY,
      advisor TEXT,
      source TEXT,
      medium TEXT,
      campaign TEXT,
      content TEXT,
      landing TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_conversions_created ON conversions(created_at)`,
    `CREATE TABLE IF NOT EXISTS leads (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER,
      first_name TEXT,
      last_name TEXT,
      email TEXT,
      phone TEXT,
      state TEXT,
      cabin TEXT,
      heard TEXT,
      message TEXT,
      advisor TEXT,
      source TEXT,
      medium TEXT,
      campaign TEXT,
      referrer TEXT,
      landing TEXT,
      status TEXT NOT NULL DEFAULT 'new',
      assigned_to TEXT,
      notes TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status)`,
    `CREATE TABLE IF NOT EXISTS cabins (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER,
      name TEXT,
      res_number TEXT,
      cabin_type TEXT,
      cabin_number TEXT,
      drifter TEXT,
      notes TEXT,
      tc INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS short_links (
      code TEXT PRIMARY KEY,
      target TEXT NOT NULL,
      page TEXT,
      advisor TEXT,
      source TEXT,
      medium TEXT,
      campaign TEXT,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      clicks INTEGER NOT NULL DEFAULT 0,
      last_click_at INTEGER
    )`,
    // Drifters Lounge: private content for booked guests (see lounge.js).
    `CREATE TABLE IF NOT EXISTS lounge_posts (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER,
      title TEXT NOT NULL,
      body TEXT,
      post_date TEXT,
      published INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS lounge_events (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER,
      day TEXT NOT NULL,
      start_time TEXT,
      title TEXT NOT NULL,
      detail TEXT,
      day_label TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS lounge_dates (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER,
      due_date TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS lounge_links (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER,
      title TEXT NOT NULL,
      note TEXT,
      url TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS lounge_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS lounge_subscribers (
      id TEXT PRIMARY KEY,
      cabin_id TEXT NOT NULL,
      email TEXT NOT NULL,
      token TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_lounge_subs_cabin_email ON lounge_subscribers(cabin_id, email)`,
    `CREATE INDEX IF NOT EXISTS idx_lounge_subs_token ON lounge_subscribers(token)`,
    // Addresses that clicked unsubscribe: never added back from the cabin list, only by their own sign-up.
    // Gifts to Cruising for Change taken through Stripe Checkout. One row per checkout; the webhook marks it paid.
    `CREATE TABLE IF NOT EXISTS donations (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      session_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      amount_cents INTEGER NOT NULL,
      fee_cents INTEGER NOT NULL DEFAULT 0,
      paid_cents INTEGER,
      name TEXT,
      email TEXT,
      note TEXT,
      mode TEXT,
      paid_at INTEGER
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_donations_session ON donations(session_id)`,
    // A short memory of who asked for a payment page and when, so one visitor (or one bot) cannot start them in bulk.
    `CREATE TABLE IF NOT EXISTS rate_hits (
      key TEXT NOT NULL,
      at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_rate_hits_key ON rate_hits(key, at)`,
    // The Drifters Shop: a catalog of items, and one order per checkout (paid through Stripe).
    `CREATE TABLE IF NOT EXISTS shop_items (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER,
      name TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      image_url TEXT,
      blurb TEXT,
      maker TEXT,
      charity_cents INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS shop_orders (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      cabin_id TEXT,
      res_number TEXT,
      name TEXT,
      email TEXT,
      items TEXT NOT NULL,
      items_cents INTEGER NOT NULL,
      shipping_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL,
      charity_cents INTEGER NOT NULL DEFAULT 0,
      delivery TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      session_id TEXT,
      paid_at INTEGER,
      paid_cents INTEGER,
      mode TEXT,
      ship_to TEXT,
      note TEXT,
      handed_out_at INTEGER,
      shipped_at INTEGER,
      tracking TEXT
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_orders_session ON shop_orders(session_id)`,
    // The result of a prize drawing: who won, when, and how many were in the pool. One row per draw.
    `CREATE TABLE IF NOT EXISTS lounge_draws (
      id TEXT PRIMARY KEY,
      post_id TEXT NOT NULL,
      drawn_at INTEGER NOT NULL,
      drawn_by TEXT,
      winner_cabin_id TEXT,
      winner_label TEXT,
      winner_name TEXT,
      entries INTEGER NOT NULL DEFAULT 0,
      excluded INTEGER NOT NULL DEFAULT 0,
      fingerprint TEXT
    )`,
    // Every confirmation PDF kept with a cabin. The file itself is in private storage under r2_key.
    `CREATE TABLE IF NOT EXISTS cabin_files (
      id TEXT PRIMARY KEY,
      cabin_id TEXT NOT NULL,
      booking_id TEXT,
      r2_key TEXT NOT NULL,
      filename TEXT,
      size INTEGER,
      uploaded_by TEXT,
      uploaded_at INTEGER NOT NULL,
      total_cents INTEGER,
      paid_cents INTEGER,
      due_cents INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS idx_cabin_files_cabin ON cabin_files(cabin_id)`,
    `CREATE TABLE IF NOT EXISTS lounge_optouts (
      email TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS lounge_pirates (
      id TEXT PRIMARY KEY,
      cabin_id TEXT NOT NULL,
      first_name TEXT NOT NULL,
      first_lower TEXT NOT NULL,
      pirate_name TEXT NOT NULL,
      duty TEXT,
      parts TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_lounge_pirates_cabin_name ON lounge_pirates(cabin_id, first_lower)`,
    // Event sign-ups: one row per cabin per Dive Bar post that carries a sign-up button.
    `CREATE TABLE IF NOT EXISTS lounge_signups (
      id TEXT PRIMARY KEY,
      post_id TEXT NOT NULL,
      cabin_id TEXT NOT NULL,
      guests INTEGER NOT NULL,
      note TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_lounge_signups_post_cabin ON lounge_signups(post_id, cabin_id)`,
    `CREATE TABLE IF NOT EXISTS lounge_signins (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      name_entered TEXT,
      res_entered TEXT,
      ua TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS drifter_sessions (
      id TEXT PRIMARY KEY,
      cabin_id TEXT NOT NULL,
      guest_name TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
  ];
  for (const sql of statements) await db.prepare(sql).run();
  // Additive migrations for tables that may already exist (ADD COLUMN fails
  // harmlessly if the column is already there).
  const migrations = [
    'ALTER TABLE cabins ADD COLUMN tc INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE cabins ADD COLUMN email TEXT',
    // Drip campaign state on leads (see drip.js).
    'ALTER TABLE leads ADD COLUMN drip_status TEXT',
    'ALTER TABLE leads ADD COLUMN drip_stage INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE leads ADD COLUMN drip_next_at INTEGER',
    'ALTER TABLE leads ADD COLUMN drip_started_at INTEGER',
    'ALTER TABLE leads ADD COLUMN drip_last_sent_at INTEGER',
    'ALTER TABLE leads ADD COLUMN unsub_token TEXT',
    'ALTER TABLE leads ADD COLUMN unsubscribed_at INTEGER',
    // Indexes on columns added above must run after the ALTERs.
    'CREATE INDEX IF NOT EXISTS idx_leads_drip ON leads(drip_status, drip_next_at)',
    'CREATE INDEX IF NOT EXISTS idx_leads_unsub ON leads(unsub_token)',
    // Cabin availability: 'booked' (has guests) or 'available' (open to sell).
    "ALTER TABLE cabins ADD COLUMN status TEXT NOT NULL DEFAULT 'booked'",
    // Dive Bar posts remember when they were emailed to subscribers.
    'ALTER TABLE lounge_posts ADD COLUMN emailed_at INTEGER',
    'ALTER TABLE lounge_posts ADD COLUMN image_url TEXT',
    'ALTER TABLE lounge_posts ADD COLUMN signup_label TEXT',
    // A sign-up post can offer choices (one per line: Label | Price | Detail | Picture); the guest picks a quantity of each.
    'ALTER TABLE lounge_posts ADD COLUMN signup_options TEXT',
    'ALTER TABLE lounge_signups ADD COLUMN choices TEXT',
    // A sign-up post can carry a release the guest must agree to (text), and a minimum per choice (a tour needs N to run).
    'ALTER TABLE lounge_posts ADD COLUMN signup_release TEXT',
    'ALTER TABLE lounge_posts ADD COLUMN signup_min INTEGER',
    'ALTER TABLE lounge_signups ADD COLUMN agreed_at INTEGER',
    // What a post's picture says in words, shown where an email program blocks the picture.
    'ALTER TABLE lounge_posts ADD COLUMN image_alt TEXT',
    // 'drawing' turns a sign-up post into a one-tap prize drawing (one entry per cabin, one winner).
    'ALTER TABLE lounge_posts ADD COLUMN signup_mode TEXT',
    // What a cabin's booking costs and what has been paid (admin only): read from the cruise line's confirmation,
    // or typed. paid_full is the by-hand "paid in full" tick for a cabin with no amounts.
    'ALTER TABLE cabins ADD COLUMN total_cents INTEGER',
    'ALTER TABLE cabins ADD COLUMN paid_cents INTEGER',
    'ALTER TABLE cabins ADD COLUMN paid_as_of TEXT',
    'ALTER TABLE cabins ADD COLUMN paid_full INTEGER NOT NULL DEFAULT 0',
    // A schedule entry can carry a button (e.g. Sign up) that links to a Dive Bar post or a page.
    'ALTER TABLE lounge_events ADD COLUMN link_label TEXT',
    'ALTER TABLE lounge_events ADD COLUMN link_url TEXT',
    'ALTER TABLE lounge_pirates ADD COLUMN parts TEXT',
    // A shop item can come in choices (sizes): a comma separated list, one quantity per choice.
    'ALTER TABLE shop_items ADD COLUMN options TEXT',
    // A post can carry a button that links to a Dive Bar page (for example the shop).
    'ALTER TABLE lounge_posts ADD COLUMN link_label TEXT',
    'ALTER TABLE lounge_posts ADD COLUMN link_url TEXT',
    // Sales tax added to a shop order, in cents (worked out on the server from the rates set in Admin).
    'ALTER TABLE shop_orders ADD COLUMN tax_cents INTEGER NOT NULL DEFAULT 0',
    // Bring a Friend: the id of the cabin that brought this booking in (set by an admin on the booking).
    'ALTER TABLE cabins ADD COLUMN referred_by TEXT',
    // When a guest session was last used (written at most every half hour), for the Dive Bar Activity panel.
    'ALTER TABLE drifter_sessions ADD COLUMN last_seen INTEGER',
    // Refunds made in Stripe: the amount refunded so far, when, and the PaymentIntent that links a refund back to its row.
    'ALTER TABLE donations ADD COLUMN payment_intent TEXT',
    'ALTER TABLE donations ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE donations ADD COLUMN refunded_at INTEGER',
    'ALTER TABLE shop_orders ADD COLUMN payment_intent TEXT',
    'ALTER TABLE shop_orders ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE shop_orders ADD COLUMN refunded_at INTEGER',
    // When an invoice (a pay link) was last emailed for a pre-order.
    'ALTER TABLE shop_orders ADD COLUMN invoiced_at INTEGER',
  ];
  for (const sql of migrations) {
    try {
      await db.prepare(sql).run();
    } catch (e) {
      /* column already exists */
    }
  }
  schemaReady = true;
}

// ---- users ----
export function getUserByEmail(db, email) {
  return db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
}

export function getUserById(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
}

export function insertUser(db, u) {
  return db
    .prepare(
      'INSERT INTO users (id, email, password_hash, name, role, status, created_at) VALUES (?,?,?,?,?,?,?)'
    )
    .bind(u.id, u.email, u.password_hash, u.name, u.role || 'admin', u.status || 'active', u.created_at)
    .run();
}

export function setUserPassword(db, userId, hash) {
  return db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(hash, userId).run();
}

export function setLastLogin(db, userId, ts) {
  return db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(ts, userId).run();
}

// ---- sessions ----
export function createSession(db, s) {
  return db
    .prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?,?,?,?)')
    .bind(s.id, s.user_id, s.created_at, s.expires_at)
    .run();
}

export function getSession(db, id) {
  return db.prepare('SELECT * FROM sessions WHERE id = ?').bind(id).first();
}

export function deleteSession(db, id) {
  return db.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run();
}

export function deleteUserSessions(db, userId) {
  return db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
}

// ---- tracking ----
export function insertVisit(db, v) {
  return db
    .prepare(
      'INSERT INTO visits (id, advisor, source, medium, campaign, content, landing, referrer, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
    )
    .bind(v.id, v.advisor, v.source, v.medium, v.campaign, v.content, v.landing, v.referrer, v.created_at)
    .run();
}

export function insertConversion(db, c) {
  return db
    .prepare(
      'INSERT INTO conversions (id, advisor, source, medium, campaign, content, landing, created_at) VALUES (?,?,?,?,?,?,?,?)'
    )
    .bind(c.id, c.advisor, c.source, c.medium, c.campaign, c.content, c.landing, c.created_at)
    .run();
}

// ---- leads ----
export function insertLead(db, l) {
  return db
    .prepare(
      `INSERT INTO leads
       (id, created_at, first_name, last_name, email, phone, state, cabin, heard, message,
        advisor, source, medium, campaign, referrer, landing, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .bind(
      l.id, l.created_at, l.first_name, l.last_name, l.email, l.phone, l.state, l.cabin, l.heard,
      l.message, l.advisor, l.source, l.medium, l.campaign, l.referrer, l.landing, l.status || 'new'
    )
    .run();
}

export function getLead(db, id) {
  return db.prepare('SELECT * FROM leads WHERE id = ?').bind(id).first();
}

export async function listLeads(db, opts = {}) {
  const where = [];
  const args = [];
  if (opts.status) { where.push('status = ?'); args.push(opts.status); }
  if (opts.advisor) { where.push('advisor = ?'); args.push(opts.advisor); }
  if (opts.from != null) { where.push('created_at >= ?'); args.push(opts.from); }
  if (opts.to != null) { where.push('created_at <= ?'); args.push(opts.to); }
  if (opts.q) {
    where.push('(first_name LIKE ? OR last_name LIKE ? OR email LIKE ? OR phone LIKE ?)');
    const like = '%' + opts.q + '%';
    args.push(like, like, like, like);
  }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const limit = Math.min(opts.limit || 1000, 5000);
  const rows = await db
    .prepare(`SELECT leads.*,
        (SELECT COALESCE(c.cabin_number || ' · ', '') || COALESCE(c.name, '') FROM cabins c WHERE leads.campaign = 'ref-' || c.id) AS referred_by
      FROM leads ${clause} ORDER BY created_at DESC LIMIT ${limit}`)
    .bind(...args)
    .all();
  return rows.results || [];
}

const MERGE_COLS = ['first_name', 'last_name', 'email', 'phone', 'state', 'cabin', 'message', 'status', 'assigned_to', 'notes', 'drip_status', 'drip_next_at', 'unsubscribed_at', 'unsub_token'];

/**
 * Merges repeat leads: the kept lead takes the combined details and the others are deleted, in one batch so it all happens
 * or none of it does. Nothing else in the database points at a lead id.
 */
export function mergeLeads(db, targetId, f, deleteIds) {
  const cols = [];
  const args = [];
  for (const k of MERGE_COLS) if (f[k] !== undefined) { cols.push(`${k} = ?`); args.push(f[k]); }
  cols.push('updated_at = ?');
  args.push(Date.now(), targetId);
  const stmts = [db.prepare(`UPDATE leads SET ${cols.join(', ')} WHERE id = ?`).bind(...args)];
  for (const id of deleteIds) stmts.push(db.prepare('DELETE FROM leads WHERE id = ? AND id <> ?').bind(id, targetId));
  return db.batch(stmts);
}

export function deleteLead(db, id) {
  return db.prepare('DELETE FROM leads WHERE id = ?').bind(id).run();
}

// ---- leads: drip campaign state ----
const DRIP_FIELDS = [
  'drip_status',
  'drip_stage',
  'drip_next_at',
  'drip_started_at',
  'drip_last_sent_at',
  'unsub_token',
  'unsubscribed_at',
];

export function updateDrip(db, id, fields) {
  const cols = [];
  const args = [];
  for (const k of DRIP_FIELDS) {
    if (fields[k] !== undefined) { cols.push(`${k} = ?`); args.push(fields[k]); }
  }
  if (!cols.length) return null;
  args.push(id);
  return db.prepare(`UPDATE leads SET ${cols.join(', ')} WHERE id = ?`).bind(...args).run();
}

export function getLeadByUnsubToken(db, token) {
  return db.prepare('SELECT * FROM leads WHERE unsub_token = ?').bind(token).first();
}

// Contacted/Quoted leads with an email that have never entered the sequence.
export async function listDripEnrollable(db) {
  const rows = await db
    .prepare(
      `SELECT * FROM leads
       WHERE status IN ('contacted', 'quoted') AND drip_status IS NULL
         AND email IS NOT NULL AND email <> '' LIMIT 500`
    )
    .all();
  return rows.results || [];
}

export async function listDripDue(db, now, limit = 50) {
  const rows = await db
    .prepare(
      `SELECT * FROM leads
       WHERE drip_status = 'active' AND drip_next_at IS NOT NULL AND drip_next_at <= ?
       ORDER BY drip_next_at ASC LIMIT ?`
    )
    .bind(now, limit)
    .all();
  return rows.results || [];
}

// ---- cabins ----
const CABIN_FIELDS = ['name', 'email', 'res_number', 'cabin_type', 'cabin_number', 'drifter', 'notes', 'tc', 'status', 'total_cents', 'paid_cents', 'paid_as_of', 'paid_full', 'referred_by'];

export function insertCabin(db, c) {
  return db
    .prepare(
      `INSERT INTO cabins (id, created_at, name, email, res_number, cabin_type, cabin_number, drifter, notes, tc, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    )
    .bind(c.id, c.created_at, c.name, c.email || '', c.res_number, c.cabin_type, c.cabin_number, c.drifter, c.notes, c.tc || 0, c.status || 'booked')
    .run();
}

export async function listCabins(db, opts = {}) {
  const where = [];
  const args = [];
  if (opts.drifter) { where.push('drifter = ?'); args.push(opts.drifter); }
  if (opts.cabin_type) { where.push('cabin_type = ?'); args.push(opts.cabin_type); }
  if (opts.status) { where.push('status = ?'); args.push(opts.status); }
  if (opts.q) {
    where.push('(name LIKE ? OR res_number LIKE ? OR cabin_number LIKE ? OR notes LIKE ? OR email LIKE ?)');
    const like = '%' + opts.q + '%';
    args.push(like, like, like, like, like);
  }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = await db
    .prepare(
      `SELECT * FROM cabins ${clause}
       ORDER BY (cabin_number IS NULL OR cabin_number = '') ASC, cabin_number ASC LIMIT 2000`
    )
    .bind(...args)
    .all();
  return rows.results || [];
}

export function updateCabin(db, id, fields) {
  const cols = [];
  const args = [];
  for (const k of CABIN_FIELDS) {
    if (fields[k] !== undefined) { cols.push(`${k} = ?`); args.push(fields[k]); }
  }
  if (!cols.length) return null;
  cols.push('updated_at = ?');
  args.push(Date.now(), id);
  return db.prepare(`UPDATE cabins SET ${cols.join(', ')} WHERE id = ?`).bind(...args).run();
}

// Apply the same field changes to every cabin whose number is in `numbers`.
// Returns how many rows changed and which numbers matched nothing.
export async function updateCabinsByNumber(db, numbers, fields) {
  const cols = [];
  const args = [];
  for (const k of CABIN_FIELDS) {
    if (fields[k] !== undefined) { cols.push(`${k} = ?`); args.push(fields[k]); }
  }
  if (!cols.length) return { updated: 0, notFound: numbers };
  cols.push('updated_at = ?');
  args.push(Date.now());
  const stmt = db.prepare(`UPDATE cabins SET ${cols.join(', ')} WHERE TRIM(cabin_number) = ?`);
  let updated = 0;
  const notFound = [];
  for (const n of numbers) {
    const r = await stmt.bind(...args, n).run();
    const changed = (r.meta && r.meta.changes) || 0;
    if (changed) updated += changed;
    else notFound.push(n);
  }
  return { updated, notFound };
}

// Rename a cabin type across the whole manifest. Returns rows changed.
export async function renameCabinType(db, from, to) {
  const r = await db
    .prepare('UPDATE cabins SET cabin_type = ?, updated_at = ? WHERE cabin_type = ?')
    .bind(to, Date.now(), from)
    .run();
  return (r.meta && r.meta.changes) || 0;
}

// Flip every cabin that has no guests (blank name) to the given status.
// Returns how many rows changed. Cabins with a name are never touched.
export async function setStatusForUnnamed(db, status) {
  const r = await db
    .prepare(
      `UPDATE cabins SET status = ?, updated_at = ?
       WHERE (name IS NULL OR TRIM(name) = '') AND status <> ?`
    )
    .bind(status, Date.now(), status)
    .run();
  return (r.meta && r.meta.changes) || 0;
}

// Cabin numbers already on the manifest (used by import to skip duplicates).
export async function listCabinNumbers(db) {
  const rows = await db
    .prepare(`SELECT cabin_number FROM cabins WHERE cabin_number IS NOT NULL AND cabin_number <> ''`)
    .all();
  return (rows.results || []).map((r) => String(r.cabin_number).trim());
}

export function deleteCabin(db, id) {
  return db.prepare('DELETE FROM cabins WHERE id = ?').bind(id).run();
}

export function updateLead(db, id, fields) {
  const cols = [];
  const args = [];
  for (const k of ['status', 'assigned_to', 'notes']) {
    if (fields[k] !== undefined) { cols.push(`${k} = ?`); args.push(fields[k]); }
  }
  if (!cols.length) return null;
  cols.push('updated_at = ?');
  args.push(Date.now(), id);
  return db.prepare(`UPDATE leads SET ${cols.join(', ')} WHERE id = ?`).bind(...args).run();
}

// ---- short links (parrotheadscruise.com/go/<code>) ----
export function getShortLink(db, code) {
  return db.prepare('SELECT * FROM short_links WHERE code = ?').bind(code).first();
}

export function insertShortLink(db, l) {
  return db
    .prepare(
      `INSERT INTO short_links (code, target, page, advisor, source, medium, campaign, created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    )
    .bind(l.code, l.target, l.page, l.advisor, l.source, l.medium, l.campaign, l.created_by, l.created_at)
    .run();
}

export async function listShortLinks(db) {
  const rows = await db.prepare('SELECT * FROM short_links ORDER BY created_at DESC LIMIT 500').all();
  return rows.results || [];
}

// ---- pirate names (Parrots & Pirates) ----
/** The name already saved for this first name in this cabin, if there is one. */
export function getPirate(db, cabinId, firstLower) {
  return db.prepare('SELECT * FROM lounge_pirates WHERE cabin_id = ? AND first_lower = ?').bind(cabinId, firstLower).first();
}

/** Save a christening. A second save for the same first name in the same cabin is ignored: the first name given stands. */
export function insertPirate(db, p) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO lounge_pirates (id, cabin_id, first_name, first_lower, pirate_name, duty, parts, created_at)
       VALUES (?,?,?,?,?,?,?,?)`
    )
    .bind(p.id, p.cabin_id, p.first_name, p.first_lower, p.pirate_name, p.duty || '', p.parts || null, p.created_at)
    .run();
}

/** Every christening whose cabin still exists: what has been handed out, for giving out what has not. */
export async function listPirateParts(db) {
  const rows = await db
    .prepare(
      `SELECT p.first_name, p.pirate_name, p.duty, p.parts
       FROM lounge_pirates p JOIN cabins c ON c.id = p.cabin_id LIMIT 2000`
    )
    .all();
  return rows.results || [];
}

/** The most recently christened, with their cabin numbers. */
export async function listPirates(db, limit = 8) {
  const rows = await db
    .prepare(
      `SELECT p.pirate_name, p.duty, p.created_at, c.cabin_number
       FROM lounge_pirates p JOIN cabins c ON c.id = p.cabin_id
       ORDER BY p.created_at DESC LIMIT ?`
    )
    .bind(Math.max(1, Math.min(50, limit)))
    .all();
  return rows.results || [];
}

export async function countPirates(db) {
  // Only names whose cabin still exists, the same rows the Dive Bar shows.
  const r = await db.prepare('SELECT COUNT(*) AS n FROM lounge_pirates p JOIN cabins c ON c.id = p.cabin_id').first();
  return (r && r.n) || 0;
}

// ---- event sign-ups (a Dive Bar post with a sign-up button) ----
/** This cabin's sign-up for a post, if it has one. */
export function getSignup(db, postId, cabinId) {
  return db.prepare('SELECT * FROM lounge_signups WHERE post_id = ? AND cabin_id = ?').bind(postId, cabinId).first();
}

/** Save or change a cabin's sign-up: one row per cabin, the latest headcount and note stand. */
export function saveSignup(db, s) {
  return db
    .prepare(
      `INSERT INTO lounge_signups (id, post_id, cabin_id, guests, note, choices, agreed_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(post_id, cabin_id) DO UPDATE SET guests = excluded.guests, note = excluded.note, choices = excluded.choices, agreed_at = excluded.agreed_at, updated_at = excluded.updated_at`
    )
    .bind(s.id, s.post_id, s.cabin_id, s.guests, s.note || '', s.choices || '', s.agreed_at || null, s.now, s.now)
    .run();
}

export function deleteSignup(db, postId, cabinId) {
  return db.prepare('DELETE FROM lounge_signups WHERE post_id = ? AND cabin_id = ?').bind(postId, cabinId).run();
}

/** Everyone signed up for a post, joined to the cabin so the list is the reservation list. */
export async function listSignups(db, postId) {
  const rows = await db
    .prepare(
      `SELECT g.guests, g.note, g.choices, g.agreed_at, g.created_at, g.updated_at, c.id AS cabin_id, c.name, c.res_number, c.cabin_number, c.cabin_type
       FROM lounge_signups g JOIN cabins c ON c.id = g.cabin_id
       WHERE g.post_id = ?
       ORDER BY g.created_at ASC LIMIT 1000`
    )
    .bind(postId)
    .all();
  return rows.results || [];
}

/** Every published post with a sign-up button, newest first, and every sign-up on them: the Cabins page columns. */
export async function listSignupEvents(db) {
  const posts = await db
    .prepare("SELECT id, title, signup_label, signup_options FROM lounge_posts WHERE signup_label IS NOT NULL AND signup_label <> '' AND published = 1 ORDER BY post_date DESC, created_at DESC LIMIT 20")
    .all();
  const rows = await db.prepare('SELECT post_id, cabin_id, guests, choices FROM lounge_signups LIMIT 5000').all();
  return { events: posts.results || [], signups: rows.results || [] };
}

/** The posts this cabin has signed up for, as { postId: guests }, for the check mark on the card. */
export async function cabinSignups(db, cabinId) {
  const rows = await db.prepare('SELECT post_id, guests FROM lounge_signups WHERE cabin_id = ?').bind(cabinId).all();
  const out = {};
  for (const r of rows.results || []) out[r.post_id] = r.guests;
  return out;
}

/** Cabins and guests signed up per post, for the admin posts table. */
export async function signupTotals(db) {
  const rows = await db
    .prepare(
      `SELECT g.post_id, COUNT(*) AS cabins, SUM(g.guests) AS guests
       FROM lounge_signups g JOIN cabins c ON c.id = g.cabin_id GROUP BY g.post_id`
    )
    .all();
  const out = {};
  for (const r of rows.results || []) out[r.post_id] = { cabins: r.cabins, guests: r.guests };
  return out;
}

// ---- cabin referral links (Bring a friend) ----
// Every booked cabin gets one short link, parrotheadscruise.com/go/<lastname>-<cabin>, whose
// target tags the visit utm_source=drifters, utm_medium=referral, utm_campaign=ref-<cabin id>.
// A lead that arrives through it carries that campaign, which is how the board counts it.
export function referralCampaign(cabinId) {
  return 'ref-' + String(cabinId || '');
}

function referralCodeFor(cabin) {
  const words = String(cabin.name || '').replace(/\(.*?\)/g, ' ').split(/[^A-Za-z]+/).filter((w) => w.length > 1 && !/^(and|tbd|cabin|nd|rd|th|st)$/i.test(w));
  const last = (words[words.length - 1] || 'drifter').toLowerCase();
  const no = String(cabin.cabin_number || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  return (last + '-' + (no || String(cabin.id || '').slice(0, 4))).slice(0, 40);
}

export async function getReferralLink(db, cabinId) {
  return db.prepare("SELECT * FROM short_links WHERE medium = 'referral' AND campaign = ?").bind(referralCampaign(cabinId)).first();
}

/** The cabin's referral link, made on first sight. The code steps to -2, -3 if another cabin already holds it. */
export async function ensureReferralLink(db, cabin, now) {
  const found = await getReferralLink(db, cabin.id);
  if (found) return found;
  const campaign = referralCampaign(cabin.id);
  const target = '/?utm_source=drifters&utm_medium=referral&utm_campaign=' + encodeURIComponent(campaign);
  const base = referralCodeFor(cabin);
  for (let n = 1; n <= 9; n++) {
    const code = n === 1 ? base : `${base.slice(0, 37)}-${n}`;
    try {
      await insertShortLink(db, { code, target, page: '/', advisor: '', source: 'drifters', medium: 'referral', campaign, created_by: 'dive-bar', created_at: now || Date.now() });
      return getShortLink(db, code);
    } catch {
      /* code taken: try the next */
    }
  }
  return null;
}

/** Every cabin with a referral link, with its clicks and the leads that came through it. */
export async function listReferralBoard(db) {
  const rows = await db
    .prepare(
      `SELECT c.id AS cabin_id, c.name, c.cabin_number, s.code, s.clicks, s.created_at,
              (SELECT COUNT(*) FROM leads l WHERE l.campaign = s.campaign) + (SELECT COUNT(*) FROM cabins b WHERE b.referred_by = c.id AND b.status <> 'available') AS signups,
              (SELECT COUNT(*) FROM leads l WHERE l.campaign = s.campaign AND l.status = 'booked') + (SELECT COUNT(*) FROM cabins b WHERE b.referred_by = c.id AND b.status <> 'available') AS booked
       FROM short_links s JOIN cabins c ON s.campaign = 'ref-' || c.id
       WHERE s.medium = 'referral'
       ORDER BY booked DESC, signups DESC, s.clicks DESC, c.name ASC
       LIMIT 500`
    )
    .all();
  return rows.results || [];
}

export function deleteShortLink(db, code) {
  return db.prepare('DELETE FROM short_links WHERE code = ?').bind(code).run();
}

export function bumpShortLink(db, code, ts) {
  return db
    .prepare('UPDATE short_links SET clicks = clicks + 1, last_click_at = ? WHERE code = ?')
    .bind(ts, code)
    .run();
}

// ---- Drifters Lounge content (one generic CRUD over four small tables) ----
export const LOUNGE_TYPES = {
  posts: { table: 'lounge_posts', cols: ['title', 'body', 'post_date', 'published', 'image_url', 'signup_label', 'signup_options', 'signup_release', 'signup_min', 'image_alt', 'signup_mode', 'link_label', 'link_url'], order: 'post_date DESC, created_at DESC' },
  events: { table: 'lounge_events', cols: ['day', 'start_time', 'title', 'detail', 'day_label', 'link_label', 'link_url'], order: 'day ASC, start_time ASC, created_at ASC' },
  dates: { table: 'lounge_dates', cols: ['due_date', 'title', 'detail'], order: 'due_date ASC, created_at ASC' },
  links: { table: 'lounge_links', cols: ['title', 'note', 'url', 'sort_order'], order: 'sort_order ASC, created_at ASC' },
};

export async function listLounge(db, type) {
  const t = LOUNGE_TYPES[type];
  const rows = await db.prepare(`SELECT * FROM ${t.table} ORDER BY ${t.order} LIMIT 500`).all();
  return rows.results || [];
}

export function getLoungeRow(db, type, id) {
  const t = LOUNGE_TYPES[type];
  return db.prepare(`SELECT * FROM ${t.table} WHERE id = ?`).bind(id).first();
}

// row.id present = update (only the columns sent); absent = insert.
export async function saveLounge(db, type, row) {
  const t = LOUNGE_TYPES[type];
  const now = Date.now();
  if (row.id) {
    const cols = [];
    const args = [];
    for (const k of t.cols) {
      if (row[k] !== undefined) { cols.push(`${k} = ?`); args.push(row[k]); }
    }
    if (!cols.length) return row.id;
    cols.push('updated_at = ?');
    args.push(now, row.id);
    await db.prepare(`UPDATE ${t.table} SET ${cols.join(', ')} WHERE id = ?`).bind(...args).run();
    return row.id;
  }
  const id = crypto.randomUUID();
  const cols = ['id', 'created_at'].concat(t.cols.filter((k) => row[k] !== undefined));
  const vals = [id, now].concat(t.cols.filter((k) => row[k] !== undefined).map((k) => row[k]));
  await db
    .prepare(`INSERT INTO ${t.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(',')})`)
    .bind(...vals)
    .run();
  return id;
}

export function deleteLounge(db, type, id) {
  const t = LOUNGE_TYPES[type];
  return db.prepare(`DELETE FROM ${t.table} WHERE id = ?`).bind(id).run();
}

export async function getLoungeSettings(db) {
  const rows = await db.prepare('SELECT key, value FROM lounge_settings').all();
  const out = {};
  for (const r of rows.results || []) out[r.key] = r.value;
  return out;
}

export function setLoungeSetting(db, key, value) {
  return db.prepare('INSERT OR REPLACE INTO lounge_settings (key, value) VALUES (?, ?)').bind(key, value).run();
}

// ---- Drifter (guest) sessions ----
export function createDrifterSession(db, s) {
  return db
    .prepare('INSERT INTO drifter_sessions (id, cabin_id, guest_name, created_at, expires_at) VALUES (?,?,?,?,?)')
    .bind(s.id, s.cabin_id, s.guest_name, s.created_at, s.expires_at)
    .run();
}

export function getDrifterSession(db, id) {
  return db.prepare('SELECT * FROM drifter_sessions WHERE id = ?').bind(id).first();
}

export function touchDrifterSession(db, id, now) {
  return db.prepare('UPDATE drifter_sessions SET last_seen = ? WHERE id = ?').bind(now, id).run();
}

export function deleteDrifterSession(db, id) {
  return db.prepare('DELETE FROM drifter_sessions WHERE id = ?').bind(id).run();
}

// A booked cabin whose reservation number matches and whose name contains the
// last name (case-insensitive). Available (unsold) cabins never match.
export function findCabinForSignIn(db, resNumber, lastNameLower) {
  return db
    .prepare(
      // Letters only on both sides: "O' Neill", "O'Neill", "ONeill" and "Sullivan-Dunn" all match
      // however the guest types them, and a reservation number stored with a space still matches.
      `SELECT * FROM cabins
       WHERE REPLACE(REPLACE(TRIM(res_number), ' ', ''), '-', '') = ? AND status <> 'available'
         AND REPLACE(REPLACE(REPLACE(lower(name), '''', ''), '-', ''), ' ', '') LIKE '%' || ? || '%' LIMIT 1`
    )
    .bind(resNumber, lastNameLower)
    .first();
}

// ---- Dive Bar sign-in attempts (for diagnosing "it won't let me in") ----
export function insertLoungeSignin(db, s) {
  return db
    .prepare('INSERT INTO lounge_signins (id, created_at, outcome, name_entered, res_entered, ua) VALUES (?,?,?,?,?,?)')
    .bind(s.id, s.created_at, s.outcome, s.name_entered, s.res_entered, s.ua)
    .run();
}

export async function listLoungeSignins(db, limit = 100) {
  const rows = await db.prepare('SELECT * FROM lounge_signins ORDER BY created_at DESC LIMIT ?').bind(limit).all();
  return rows.results || [];
}

// Who has been in the Dive Bar. A sign-in writes two session rows with the same timestamp (the
// cookie and the one-time link pass), so a sign-in is a distinct created_at. Test cabins (res 999...)
// are left out. A guest who stays signed in and comes back later does not make a new sign-in, but
// it does move last_seen (the cookie session is stamped when used), which is what "seen" counts.
export async function loungeActivity(db, now = Date.now()) {
  const DAY = 86400000;
  const cut = (d) => now - d * DAY;
  const [cabins, sess] = await Promise.all([
    db
      .prepare("SELECT id, cabin_number, name FROM cabins WHERE status <> 'available' AND COALESCE(res_number, '') NOT LIKE '999%' ORDER BY cabin_number ASC")
      .all(),
    db
      .prepare(
        `SELECT cabin_id, COUNT(DISTINCT created_at) AS total, MAX(created_at) AS last_at,
           COUNT(DISTINCT CASE WHEN created_at >= ? THEN created_at END) AS d1,
           COUNT(DISTINCT CASE WHEN created_at >= ? THEN created_at END) AS d2,
           COUNT(DISTINCT CASE WHEN created_at >= ? THEN created_at END) AS d7,
           MAX(COALESCE(last_seen, created_at)) AS seen_at
         FROM drifter_sessions GROUP BY cabin_id`
      )
      .bind(cut(1), cut(2), cut(7))
      .all(),
  ]);
  const by = new Map((sess.results || []).map((r) => [r.cabin_id, r]));
  const rows = (cabins.results || []).map((c) => {
    const r = by.get(c.id) || {};
    return { cabin_number: c.cabin_number || '', name: c.name || '', total: r.total || 0, d1: r.d1 || 0, d2: r.d2 || 0, d7: r.d7 || 0, last_at: r.last_at || 0, seen_at: r.seen_at || 0 };
  });
  const count = (k) => rows.filter((r) => r[k] > 0).length;
  const seen = (d) => rows.filter((r) => r.seen_at >= cut(d)).length;
  return {
    booked: rows.length,
    cabins: { d1: count('d1'), d2: count('d2'), d7: count('d7'), ever: count('total') },
    seen: { d1: seen(1), d2: seen(2), d7: seen(7) },
    signins: { d1: rows.reduce((a, r) => a + r.d1, 0), d2: rows.reduce((a, r) => a + r.d2, 0), d7: rows.reduce((a, r) => a + r.d7, 0) },
    rows,
  };
}

export function getCabin(db, id) {
  return db.prepare('SELECT * FROM cabins WHERE id = ?').bind(id).first();
}

// ---- Dive Bar email subscribers (opt-in, per cabin) ----
export function insertSubscriber(db, s) {
  return db
    .prepare('INSERT OR IGNORE INTO lounge_subscribers (id, cabin_id, email, token, created_at) VALUES (?,?,?,?,?)')
    .bind(s.id, s.cabin_id, s.email, s.token, s.created_at)
    .run();
}

export async function listSubscribersForCabin(db, cabinId) {
  const rows = await db.prepare('SELECT * FROM lounge_subscribers WHERE cabin_id = ? ORDER BY created_at ASC').bind(cabinId).all();
  return rows.results || [];
}

export async function listSubscribers(db) {
  const rows = await db
    .prepare(
      `SELECT s.*, c.name AS cabin_name, c.cabin_number
       FROM lounge_subscribers s LEFT JOIN cabins c ON c.id = s.cabin_id
       ORDER BY s.created_at DESC LIMIT 2000`
    )
    .all();
  return rows.results || [];
}

export function deleteSubscriberByToken(db, token) {
  return db.prepare('DELETE FROM lounge_subscribers WHERE token = ?').bind(token).run();
}

/** Unsubscribe by the link's token: remembers the address as opted out and removes it from every cabin's list. */
export async function unsubscribeByToken(db, token) {
  const row = await db.prepare('SELECT email FROM lounge_subscribers WHERE token = ?').bind(token).first();
  if (!row || !row.email) return null;
  const email = String(row.email).trim().toLowerCase();
  await db.prepare('INSERT OR IGNORE INTO lounge_optouts (email, created_at) VALUES (?, ?)').bind(email, Date.now()).run();
  await db.prepare('DELETE FROM lounge_subscribers WHERE LOWER(email) = ?').bind(email).run();
  return email;
}

/** A guest who signs up for updates themselves is no longer opted out. */
export function removeOptOut(db, email) {
  return db.prepare('DELETE FROM lounge_optouts WHERE email = ?').bind(String(email || '').trim().toLowerCase()).run();
}

/**
 * Email addresses on booked cabins (the Email box on the Cabins page) that are not yet on the Dive Bar list and
 * have not opted out. One entry per address. Test cabins (reservation numbers starting 999) are left out.
 */
export async function pendingCabinEmails(db) {
  const cabins = await db
    .prepare("SELECT id, email FROM cabins WHERE status <> 'available' AND TRIM(COALESCE(email, '')) <> '' AND COALESCE(res_number, '') NOT LIKE '999%' ORDER BY cabin_number ASC")
    .all();
  const have = new Set(((await db.prepare('SELECT email FROM lounge_subscribers').all()).results || []).map((r) => String(r.email).trim().toLowerCase()));
  const out = new Set(((await db.prepare('SELECT email FROM lounge_optouts').all()).results || []).map((r) => String(r.email).trim().toLowerCase()));
  const add = [];
  for (const c of cabins.results || []) {
    for (const raw of String(c.email).split(/[\s,;]+/)) {
      const email = raw.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || have.has(email) || out.has(email)) continue;
      have.add(email);
      add.push({ cabin_id: c.id, email });
    }
  }
  return add;
}

export function setPostEmailed(db, id, ts) {
  return db.prepare('UPDATE lounge_posts SET emailed_at = ? WHERE id = ?').bind(ts, id).run();
}

// ---- donations (Stripe Checkout) ----
export function insertDonation(db, d) {
  return db
    .prepare('INSERT INTO donations (id, created_at, status, amount_cents, fee_cents, name, email, note) VALUES (?,?,?,?,?,?,?,?)')
    .bind(d.id, d.created_at, 'pending', d.amount_cents, d.fee_cents || 0, d.name || '', d.email || '', d.note || '')
    .run();
}

export function setDonationSession(db, id, sessionId) {
  return db.prepare('UPDATE donations SET session_id = ? WHERE id = ?').bind(sessionId, id).run();
}

/** Marks a pending gift paid. Returns true only the first time (so the thank-you goes out once, even if Stripe resends the event). */
export async function markDonationPaid(db, id, f) {
  const r = await db
    .prepare(
      `UPDATE donations SET status = 'paid', paid_at = ?, paid_cents = ?, mode = ?,
         name = CASE WHEN COALESCE(name, '') <> '' THEN name WHEN ? <> '' THEN ? ELSE name END,
         email = CASE WHEN ? <> '' THEN ? ELSE email END,
         session_id = COALESCE(session_id, ?),
         payment_intent = COALESCE(payment_intent, ?)
       WHERE id = ? AND status = 'pending'`
    )
    .bind(f.paid_at, f.paid_cents, f.mode, f.name || '', f.name || '', f.email || '', f.email || '', f.session_id || null, f.payment_intent || null, id)
    .run();
  return !!(r.meta && r.meta.changes);
}

export function getDonation(db, id) {
  return db.prepare('SELECT * FROM donations WHERE id = ?').bind(id).first();
}

export async function listDonations(db, limit = 500) {
  const rows = await db.prepare('SELECT * FROM donations ORDER BY created_at DESC LIMIT ?').bind(limit).all();
  return rows.results || [];
}

/**
 * Stripe says a payment was refunded (all of it or part). `table` is 'donations' or 'shop_orders'; the row is found by its own id
 * (carried in the payment's metadata) or, failing that, by the PaymentIntent saved when it was paid. `refunded_cents` is the total
 * refunded so far, so a resent notice changes nothing. Returns null when no paid row matches, else { row, changed }.
 */
export async function applyRefund(db, table, ref, f) {
  if (table !== 'donations' && table !== 'shop_orders') throw new Error('bad_table');
  let row = ref && ref.id ? await db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(ref.id).first() : null;
  if (!row && ref && ref.payment_intent) row = await db.prepare(`SELECT * FROM ${table} WHERE payment_intent = ?`).bind(ref.payment_intent).first();
  if (!row || (row.status !== 'paid' && row.status !== 'refunded')) return null;
  const cents = Math.max(0, Math.round(Number(f.refunded_cents)) || 0);
  const status = f.full ? 'refunded' : row.status;
  if (cents === (row.refunded_cents || 0) && status === row.status) return { row, changed: false };
  await db.prepare(`UPDATE ${table} SET refunded_cents = ?, refunded_at = ?, status = ? WHERE id = ?`).bind(cents, f.at, status, row.id).run();
  return { row: Object.assign({}, row, { refunded_cents: cents, refunded_at: f.at, status }), changed: true };
}

/**
 * True when `key` has already asked `limit` times in the last `windowMs`; otherwise records this ask and returns false.
 * Old entries are cleared on the way, so the table stays small.
 */
export async function rateLimited(db, key, limit, windowMs, now) {
  const t = now === undefined ? Date.now() : now;
  await db.prepare('DELETE FROM rate_hits WHERE at < ?').bind(t - 24 * 3600 * 1000).run();
  const r = await db.prepare('SELECT COUNT(*) AS n FROM rate_hits WHERE key = ? AND at > ?').bind(key, t - windowMs).first();
  if (r && Number(r.n) >= limit) return true;
  await db.prepare('INSERT INTO rate_hits (key, at) VALUES (?, ?)').bind(key, t).run();
  return false;
}

// ---- the Drifters Shop ----
const SHOP_ITEM_COLS = ['name', 'price_cents', 'image_url', 'blurb', 'maker', 'charity_cents', 'sort_order', 'active', 'options'];

export async function listShopItems(db, onlyActive) {
  const rows = await db.prepare(`SELECT * FROM shop_items ${onlyActive ? 'WHERE active = 1' : ''} ORDER BY sort_order ASC, created_at ASC LIMIT 200`).all();
  return rows.results || [];
}

export function getShopItem(db, id) {
  return db.prepare('SELECT * FROM shop_items WHERE id = ?').bind(id).first();
}

/** row.id present = update the columns sent; absent = insert. */
export async function saveShopItem(db, row) {
  const now = Date.now();
  if (row.id) {
    const cols = [];
    const args = [];
    for (const k of SHOP_ITEM_COLS) if (row[k] !== undefined) { cols.push(`${k} = ?`); args.push(row[k]); }
    if (!cols.length) return row.id;
    cols.push('updated_at = ?');
    args.push(now, row.id);
    await db.prepare(`UPDATE shop_items SET ${cols.join(', ')} WHERE id = ?`).bind(...args).run();
    return row.id;
  }
  const id = crypto.randomUUID();
  const ks = SHOP_ITEM_COLS.filter((k) => row[k] !== undefined);
  await db
    .prepare(`INSERT INTO shop_items (id, created_at, ${ks.join(', ')}) VALUES (?, ?, ${ks.map(() => '?').join(', ')})`)
    .bind(id, now, ...ks.map((k) => row[k]))
    .run();
  return id;
}

export function deleteShopItem(db, id) {
  return db.prepare('DELETE FROM shop_items WHERE id = ?').bind(id).run();
}

export function insertShopOrder(db, o) {
  return db
    .prepare(
      `INSERT INTO shop_orders (id, created_at, cabin_id, res_number, name, email, items, items_cents, shipping_cents, total_cents, charity_cents, delivery, note, status, mode, ship_to, tax_cents)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .bind(o.id, o.created_at, o.cabin_id, o.res_number || '', o.name || '', o.email || '', o.items, o.items_cents, o.shipping_cents, o.total_cents, o.charity_cents, o.delivery, o.note || '', o.status || 'pending', o.mode || null, o.ship_to || null, o.tax_cents || 0)
    .run();
}

export function setShopOrderSession(db, id, sessionId) {
  return db.prepare('UPDATE shop_orders SET session_id = ? WHERE id = ?').bind(sessionId, id).run();
}

export function getShopOrder(db, id) {
  return db.prepare('SELECT * FROM shop_orders WHERE id = ?').bind(id).first();
}

/** Marks a pending order paid. True only the first time, so the emails go out once even if Stripe resends the event. */
export async function markShopOrderPaid(db, id, f) {
  const r = await db
    .prepare(
      `UPDATE shop_orders SET status = 'paid', paid_at = ?, paid_cents = ?, mode = ?,
         email = CASE WHEN ? <> '' THEN ? ELSE email END,
         ship_to = CASE WHEN ? <> '' THEN ? ELSE ship_to END,
         session_id = COALESCE(session_id, ?),
         payment_intent = COALESCE(payment_intent, ?)
       WHERE id = ? AND status IN ('pending', 'reserved')`
    )
    .bind(f.paid_at, f.paid_cents, f.mode, f.email || '', f.email || '', f.ship_to || '', f.ship_to || '', f.session_id || null, f.payment_intent || null, id)
    .run();
  return !!(r.meta && r.meta.changes);
}

/** An invoice (a pay link) went out for a pre-order that is still unpaid. */
export function markShopOrderInvoiced(db, id, when) {
  return db.prepare("UPDATE shop_orders SET invoiced_at = ? WHERE id = ? AND status = 'reserved' AND paid_at IS NULL").bind(when, id).run();
}

/**
 * Combines unpaid pre-orders: the kept order takes the new lines, totals, delivery, note and address, and every other order is
 * canceled with a note saying where it went. One batch, so it all happens or none of it does. Each statement only touches an
 * order that is still reserved and unpaid, so an order paid a moment ago is left alone.
 */
export async function combineShopOrders(db, targetId, f, cancelIds) {
  const stmts = [
    db
      .prepare(
        `UPDATE shop_orders SET items = ?, items_cents = ?, shipping_cents = ?, tax_cents = ?, total_cents = ?, charity_cents = ?,
           delivery = ?, note = ?, ship_to = ? WHERE id = ? AND status = 'reserved' AND paid_at IS NULL`
      )
      .bind(f.items, f.items_cents, f.shipping_cents, f.tax_cents, f.total_cents, f.charity_cents, f.delivery, f.note, f.ship_to || null, targetId),
  ];
  for (const id of cancelIds) {
    stmts.push(
      db
        .prepare(`UPDATE shop_orders SET status = 'canceled', note = ? WHERE id = ? AND status = 'reserved' AND paid_at IS NULL`)
        .bind('Combined into order ' + targetId.slice(0, 8) + '. Nothing was charged.', id)
    );
  }
  return db.batch(stmts);
}

export async function listShopOrders(db, opts) {
  const o = opts || {};
  const where = [];
  const args = [];
  if (o.cabinId) { where.push('cabin_id = ?'); args.push(o.cabinId); }
  if (o.paidOnly) where.push("status = 'paid'");
  // Paid or reserved (a pre-order): what a guest sees as theirs and what has to be made. Canceled and unfinished checkouts are left out.
  if (o.active) where.push("status IN ('paid','reserved')");
  const rows = await db.prepare(`SELECT * FROM shop_orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ?`).bind(...args, o.limit || 1000).all();
  return rows.results || [];
}

/** Pre-orders are marked paid (money collected another way), un-marked, or canceled by hand. */
export function updateShopOrderStatus(db, id, f) {
  const cols = [];
  const args = [];
  for (const k of ['status', 'paid_at', 'paid_cents', 'shipping_cents', 'total_cents', 'tax_cents']) if (f[k] !== undefined) { cols.push(`${k} = ?`); args.push(f[k]); }
  if (!cols.length) return null;
  return db.prepare(`UPDATE shop_orders SET ${cols.join(', ')} WHERE id = ?`).bind(...args, id).run();
}

export function updateShopOrderFulfilment(db, id, f) {
  const cols = [];
  const args = [];
  for (const k of ['handed_out_at', 'shipped_at', 'tracking']) if (f[k] !== undefined) { cols.push(`${k} = ?`); args.push(f[k]); }
  if (!cols.length) return null;
  return db.prepare(`UPDATE shop_orders SET ${cols.join(', ')} WHERE id = ?`).bind(...args, id).run();
}

// ---- prize drawings ----
/** The latest drawing for a post, or null if none has been done. */
export function getDraw(db, postId) {
  return db.prepare('SELECT * FROM lounge_draws WHERE post_id = ? ORDER BY drawn_at DESC LIMIT 1').bind(postId).first();
}

export function insertDraw(db, d) {
  return db
    .prepare('INSERT INTO lounge_draws (id, post_id, drawn_at, drawn_by, winner_cabin_id, winner_label, winner_name, entries, excluded, fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(d.id, d.post_id, d.drawn_at, d.drawn_by || '', d.winner_cabin_id, d.winner_label, d.winner_name || '', d.entries, d.excluded || 0, d.fingerprint || '')
    .run();
}

// ---- confirmation PDFs kept with a cabin ----
export function insertCabinFile(db, f) {
  return db
    .prepare('INSERT INTO cabin_files (id, cabin_id, booking_id, r2_key, filename, size, uploaded_by, uploaded_at, total_cents, paid_cents, due_cents) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .bind(f.id, f.cabin_id, f.booking_id || '', f.r2_key, f.filename || '', f.size || 0, f.uploaded_by || '', f.uploaded_at, f.total_cents == null ? null : f.total_cents, f.paid_cents == null ? null : f.paid_cents, f.due_cents == null ? null : f.due_cents)
    .run();
}

export async function listAllCabinFiles(db) {
  const rows = await db.prepare('SELECT * FROM cabin_files ORDER BY uploaded_at DESC LIMIT 3000').all();
  return rows.results || [];
}

export async function listFilesForCabin(db, cabinId) {
  const rows = await db.prepare('SELECT * FROM cabin_files WHERE cabin_id = ? ORDER BY uploaded_at DESC').bind(cabinId).all();
  return rows.results || [];
}

export function getCabinFile(db, id) {
  return db.prepare('SELECT * FROM cabin_files WHERE id = ?').bind(id).first();
}

export function deleteCabinFile(db, id) {
  return db.prepare('DELETE FROM cabin_files WHERE id = ?').bind(id).run();
}

/** How many cabin rows still point at this stored file. */
export async function countFilesWithKey(db, key) {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM cabin_files WHERE r2_key = ?').bind(key).first();
  return (r && r.n) || 0;
}
