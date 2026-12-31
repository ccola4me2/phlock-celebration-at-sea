import {
  handleLogin,
  handleLogout,
  handleMe,
  handleClaim,
  getCurrentUser,
  isAdmin,
} from './auth.js';
import { handleAdminApi, handleConversion } from './admin.js';
import {
  handleCreateLead,
  handleListLeads,
  handleUpdateLead,
  handleDeleteLead,
  handleImportLeads,
  handleAdminCreateLead,
  handleMergeLeads,
} from './leads.js';
import {
  handleListCabins,
  handleSaveCabin,
  handleDeleteCabin,
  handleImportCabins,
  handleClearCabins,
  handleBulkCabinStatus,
  handleBulkUpdateCabins,
  handleRenameCabinType,
} from './cabins.js';
import { handleUnsubscribe, handleDripAdmin, runDrip } from './drip.js';
import { handleConfirmationRead, handleConfirmationApply, handleCabinFile, handleCabinFileDelete } from './cabinpay.js';
import { handleShortLink, handleLinksApi } from './links.js';
import { handleLounge, handleLoungeAdmin } from './lounge.js';
import { handleDonateApi, handleStripeWebhook, handleDonationsAdmin } from './stripe.js';
import { handleShopAdmin, shopOrderPaid } from './shop.js';
import { ensureSchema, insertVisit } from './db.js';
import { parseCookies } from './util.js';

const MAIN_HOST = 'parrotheadscruise.com';
const COOKIE_NAME = 'original_domain';
const ATTR_COOKIE = 'phc_attr';

// Admin pages that require a signed-in admin (everything under /admin except
// the login page).
function isAdminArea(path) {
  if (path === '/admin/login' || path === '/admin/login.html') return false;
  return path === '/admin' || path === '/admin.html' || path.startsWith('/admin/');
}

function clip(s, n) {
  return String(s || '').slice(0, n);
}

function referrerHost(request) {
  const ref = request.headers.get('Referer') || '';
  try {
    const h = new URL(ref).hostname.toLowerCase();
    if (h && h !== MAIN_HOST && h !== `www.${MAIN_HOST}`) return h;
  } catch {
    /* no/!bad referrer */
  }
  return '';
}

async function logVisit(env, attr) {
  try {
    await ensureSchema(env.DB);
    await insertVisit(env.DB, { id: crypto.randomUUID(), created_at: Date.now(), ...attr });
  } catch {
    /* tracking must never break page serving */
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();
    const path = url.pathname;

    // Alias domains redirect to the main site, carrying their hostname as ?src=.
    if (host !== MAIN_HOST && host !== `www.${MAIN_HOST}` && !host.endsWith('.workers.dev')) {
      const dest = new URL(url.pathname + url.search, `https://${MAIN_HOST}`);
      if (!dest.searchParams.has('src')) dest.searchParams.set('src', host);
      return Response.redirect(dest.toString(), 302);
    }

    // Canonicalize www to the apex domain.
    if (host === `www.${MAIN_HOST}`) {
      return Response.redirect(`https://${MAIN_HOST}${url.pathname}${url.search}`, 301);
    }

    // Google Search Console verification (200, no redirect).
    if (path === '/google705e17e34b2526c5.html') {
      return new Response('google-site-verification: google705e17e34b2526c5.html', {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    // Short links from the Link Builder: /go/<code> -> full UTM-tagged URL.
    if (path.startsWith('/go/')) return handleShortLink(request, env, ctx, url);

    // The Drifters Lounge (private page for booked guests).
    // /divebar is the Dive Bar's front door for link previews. robots.txt keeps search engines out of /drifters, and
    // Facebook remembers robots.txt for a day, so a link to /drifters can show a blank card. This serves the same page
    // from an address robots.txt does not mention, with its own address in the preview tags.
    if (path === '/divebar' || path === '/divebar/') {
      const res = await handleLounge(request, env, new URL('/drifters' + url.search, url.origin));
      const type = res.headers.get('Content-Type') || '';
      if (!type.includes('text/html')) return res;
      const text = (await res.text()).replace('<meta property="og:url" content="https://parrotheadscruise.com/drifters">', '<meta property="og:url" content="https://parrotheadscruise.com/divebar">');
      return new Response(text, { status: res.status, headers: res.headers });
    }
    if (path === '/drifters' || path.startsWith('/drifters/')) return handleLounge(request, env, url);

    // Gifts to Cruising for Change and Stripe's payment notices.
    if (path === '/api/donate/config' || path === '/api/donate/checkout') return handleDonateApi(request, env, url);
    if (path === '/api/stripe/webhook') return handleStripeWebhook(request, env, { shop: shopOrderPaid });
    if (path === '/api/admin/donations') return handleDonationsAdmin(request, env, url);
    if (path === '/api/admin/shop' || path.startsWith('/api/admin/shop/')) return handleShopAdmin(request, env, url);

    // ---- Auth + admin API ----
    if (path === '/api/auth/login' && request.method === 'POST') return handleLogin(request, env);
    if (path === '/api/auth/logout' && request.method === 'POST') return handleLogout(request, env);
    if (path === '/api/auth/claim' && request.method === 'POST') return handleClaim(request, env);
    if (path === '/api/auth/me' && request.method === 'GET') return handleMe(request, env);
    if (path === '/api/track/conversion' && request.method === 'POST')
      return handleConversion(request, env);
    if (path === '/api/lead' && request.method === 'POST')
      return handleCreateLead(request, env, ctx);
    if (path === '/api/admin/leads' && request.method === 'GET')
      return handleListLeads(request, env, url);
    if (path === '/api/admin/leads/update' && request.method === 'POST')
      return handleUpdateLead(request, env);
    if (path === '/api/admin/leads/delete' && request.method === 'POST')
      return handleDeleteLead(request, env);
    if (path === '/api/admin/leads/merge' && request.method === 'POST')
      return handleMergeLeads(request, env);
    if (path === '/api/admin/leads/import' && request.method === 'POST')
      return handleImportLeads(request, env);
    if (path === '/api/admin/leads/create' && request.method === 'POST')
      return handleAdminCreateLead(request, env);
    if (path === '/api/admin/cabins' && request.method === 'GET')
      return handleListCabins(request, env, url);
    if (path === '/api/admin/cabins/save' && request.method === 'POST')
      return handleSaveCabin(request, env);
    if (path === '/api/admin/cabins/delete' && request.method === 'POST')
      return handleDeleteCabin(request, env);
    if (path === '/api/admin/cabins/import' && request.method === 'POST')
      return handleImportCabins(request, env);
    if (path === '/api/admin/cabins/clear' && request.method === 'POST')
      return handleClearCabins(request, env);
    if (path === '/api/admin/cabins/bulk-status' && request.method === 'POST')
      return handleBulkCabinStatus(request, env);
    if (path === '/api/admin/cabins/bulk-update' && request.method === 'POST')
      return handleBulkUpdateCabins(request, env);
    if (path === '/api/admin/cabins/rename-type' && request.method === 'POST')
      return handleRenameCabinType(request, env);
    // Confirmation PDFs: read, apply, open, delete (src/cabinpay.js).
    if (path === '/api/admin/cabins/confirmation/read' && request.method === 'POST')
      return handleConfirmationRead(request, env);
    if (path === '/api/admin/cabins/confirmation/apply' && request.method === 'POST')
      return handleConfirmationApply(request, env, url);
    if (path === '/api/admin/cabins/file' && request.method === 'GET')
      return handleCabinFile(request, env, url);
    if (path === '/api/admin/cabins/file/delete' && request.method === 'POST')
      return handleCabinFileDelete(request, env);
    // Drip campaign: public unsubscribe + admin preview/test/run/start-stop.
    if (path === '/unsubscribe') return handleUnsubscribe(request, env, url);
    if (path === '/api/admin/leads/drip' || path.startsWith('/api/admin/drip/'))
      return handleDripAdmin(request, env, url);
    if (path === '/api/admin/links' || path === '/api/admin/links/delete')
      return handleLinksApi(request, env, url);
    if (path === '/api/admin/lounge' || path.startsWith('/api/admin/lounge/'))
      return handleLoungeAdmin(request, env, url);
    if (path.startsWith('/api/admin/')) return handleAdminApi(request, env, url);

    // ---- Admin page gate ----
    if (isAdminArea(path)) {
      const user = await getCurrentUser(request, env);
      if (!isAdmin(user, env)) {
        return Response.redirect(
          `https://${MAIN_HOST}/admin/login?next=${encodeURIComponent(path)}`,
          302
        );
      }
    }

    // ---- Serve static asset ----
    let response = await env.ASSETS.fetch(request);
    const setCookies = [];

    // Admin console pages change often and sit behind a login: never let the
    // browser or the edge serve a stale copy.
    if (isAdminArea(path) || path === '/admin/login' || path === '/admin/login.html') {
      const h = new Headers(response.headers);
      h.set('Cache-Control', 'no-store, private');
      response = new Response(response.body, { status: response.status, headers: h });
    }

    // First-touch domain/source attribution cookie (used by the GHL form).
    const src = url.searchParams.get('src') || url.searchParams.get('utm_source');
    const hasOrig = (request.headers.get('Cookie') || '').includes(`${COOKIE_NAME}=`);
    if (src && !hasOrig && /^[\w.-]{1,100}$/.test(src)) {
      setCookies.push(
        `${COOKIE_NAME}=${encodeURIComponent(src)}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`
      );
    }

    // First-touch visit logging: one row per new visitor on an HTML pageview.
    const ct = response.headers.get('Content-Type') || '';
    const cookies = parseCookies(request);
    if (
      ct.includes('text/html') &&
      env.DB &&
      !cookies[ATTR_COOKIE] &&
      !path.startsWith('/admin')
    ) {
      const q = url.searchParams;
      const attr = {
        advisor: clip(q.get('utm_content') || q.get('adv'), 60),
        source: clip(q.get('utm_source') || q.get('src'), 60),
        medium: clip(q.get('utm_medium'), 60),
        campaign: clip(q.get('utm_campaign'), 60),
        content: clip(q.get('utm_content'), 60),
        landing: clip(path, 120),
        referrer: clip(referrerHost(request), 120),
      };
      // Store the attribution values (first-touch) so a later conversion on the
      // thank-you page can be attributed to the same advisor/source. HttpOnly:
      // only the Worker reads it.
      const cookieVal = encodeURIComponent(JSON.stringify(attr));
      setCookies.push(
        `${ATTR_COOKIE}=${cookieVal}; Path=/; Max-Age=7776000; SameSite=Lax; Secure; HttpOnly`
      );
      ctx.waitUntil(logVisit(env, attr));
    }

    if (setCookies.length) {
      const headers = new Headers(response.headers);
      for (const c of setCookies) headers.append('Set-Cookie', c);
      return new Response(response.body, { status: response.status, headers });
    }
    return response;
  },

  // Daily cron (wrangler.jsonc "triggers"): send the next drip email to each
  // lead that is due. Sends nothing unless DRIP_ENABLED is "true".
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDrip(env));
  },
};
