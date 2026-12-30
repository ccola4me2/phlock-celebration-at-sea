// Sticky header shadow on scroll
const header = document.getElementById('siteHeader');
if (header) {
  const onScroll = () => header.classList.toggle('is-scrolled', window.scrollY > 8);
  onScroll();
  window.addEventListener('scroll', onScroll, { passive: true });
}

// Mobile nav toggle
const navToggle = document.getElementById('navToggle');
const navLinks = document.getElementById('navLinks');
if (navToggle && navLinks) {
  navToggle.addEventListener('click', () => {
    const isOpen = navLinks.classList.toggle('is-open');
    navToggle.setAttribute('aria-expanded', String(isOpen));
  });
  navLinks.querySelectorAll('a').forEach((link) => {
    link.addEventListener('click', () => {
      navLinks.classList.remove('is-open');
      navToggle.setAttribute('aria-expanded', 'false');
    });
  });
}

// Nav dropdown groups: CSS opens them on hover; this handles click/tap, closes
// on an outside click, and lights up a group whose child is the current page.
const closeMenus = (except) => {
  document.querySelectorAll('.has-menu.is-open').forEach((item) => {
    if (item === except) return;
    item.classList.remove('is-open');
    const b = item.querySelector('.nav-menu-btn');
    if (b) b.setAttribute('aria-expanded', 'false');
  });
};
document.querySelectorAll('.has-menu').forEach((item) => {
  const btn = item.querySelector('.nav-menu-btn');
  if (!btn) return;
  if (item.querySelector('.nav-menu a[aria-current="page"]')) item.classList.add('is-active');
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = item.classList.toggle('is-open');
    btn.setAttribute('aria-expanded', String(open));
    closeMenus(item);
  });
});
document.addEventListener('click', () => closeMenus(null));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenus(null); });

// FAQ accordion
document.querySelectorAll('.faq-item').forEach((item) => {
  const question = item.querySelector('.faq-question');
  if (!question) return;
  question.addEventListener('click', () => {
    const isOpen = item.classList.contains('is-open');
    document.querySelectorAll('.faq-item.is-open').forEach((open) => {
      if (open !== item) {
        open.classList.remove('is-open');
        open.querySelector('.faq-question').setAttribute('aria-expanded', 'false');
      }
    });
    item.classList.toggle('is-open', !isOpen);
    question.setAttribute('aria-expanded', String(!isOpen));
  });
});

// Photo lightbox: click any gallery photo to enlarge
// (only photo-cards that actually contain an image; placeholder cards are skipped)
const photoCards = Array.from(document.querySelectorAll('.photo-card')).filter((c) => c.querySelector('img'));
if (photoCards.length) {
  const lightbox = document.createElement('div');
  lightbox.className = 'lightbox';
  lightbox.setAttribute('role', 'dialog');
  lightbox.setAttribute('aria-label', 'Enlarged photo');
  lightbox.innerHTML =
    '<button class="lightbox-btn lightbox-close" aria-label="Close">&times;</button>' +
    '<button class="lightbox-btn lightbox-prev" aria-label="Previous photo">&#8249;</button>' +
    '<button class="lightbox-btn lightbox-next" aria-label="Next photo">&#8250;</button>' +
    '<img alt="">' +
    '<div class="lightbox-caption"><strong></strong><span></span></div>';
  document.body.appendChild(lightbox);

  const lbImg = lightbox.querySelector('img');
  const lbTitle = lightbox.querySelector('.lightbox-caption strong');
  const lbSub = lightbox.querySelector('.lightbox-caption span');

  let group = [];
  let index = 0;

  const show = (i) => {
    index = (i + group.length) % group.length;
    const card = group[index];
    const img = card.querySelector('img');
    lbImg.src = img.src;
    lbImg.alt = img.alt;
    const title = card.querySelector('figcaption strong');
    const sub = card.querySelector('figcaption span');
    lbTitle.textContent = title ? title.textContent : '';
    lbSub.textContent = sub ? sub.textContent : '';
  };

  const open = (card) => {
    const grid = card.closest('.grid');
    group = grid ? Array.from(grid.querySelectorAll('.photo-card')).filter((c) => c.querySelector('img')) : [card];
    show(group.indexOf(card));
    lightbox.classList.add('is-open');
    document.body.style.overflow = 'hidden';
  };

  const close = () => {
    lightbox.classList.remove('is-open');
    document.body.style.overflow = '';
  };

  photoCards.forEach((card) => card.addEventListener('click', () => open(card)));
  lightbox.querySelector('.lightbox-close').addEventListener('click', close);
  lightbox.querySelector('.lightbox-prev').addEventListener('click', (e) => { e.stopPropagation(); show(index - 1); });
  lightbox.querySelector('.lightbox-next').addEventListener('click', (e) => { e.stopPropagation(); show(index + 1); });
  lightbox.addEventListener('click', (e) => { if (e.target === lightbox || e.target === lbImg) close(); });
  document.addEventListener('keydown', (e) => {
    if (!lightbox.classList.contains('is-open')) return;
    if (e.key === 'Escape') close();
    if (e.key === 'ArrowLeft') show(index - 1);
    if (e.key === 'ArrowRight') show(index + 1);
  });
}

// Cruising for Change logo: replay the parrot fly-in on hover or click
const cfcLogo = document.getElementById('cfcLogo');
if (cfcLogo) {
  let bob = document.getElementById('cfcParrotBob');
  const replayParrot = () => {
    const clone = bob.cloneNode(true);
    bob.parentNode.replaceChild(clone, bob);
    bob = clone;
  };
  cfcLogo.addEventListener('click', replayParrot);
  cfcLogo.addEventListener('mouseenter', replayParrot);
}

// Contact form is an embedded GoHighLevel form (see contact.html).
// Pass the first-touch attribution cookie (set by the Cloudflare Worker when
// a visitor arrives via an alias domain) into the form as utm_source so
// every lead records which domain it originally came from.
const ghlFrame = document.querySelector('iframe[data-form-id]');
if (ghlFrame) {
  const match = document.cookie.match(/(?:^|;\s*)original_domain=([^;]+)/);
  if (match) {
    try {
      const frameUrl = new URL(ghlFrame.src);
      if (!frameUrl.searchParams.has('utm_source')) {
        frameUrl.searchParams.set('utm_source', decodeURIComponent(match[1]));
        frameUrl.searchParams.set('utm_medium', 'domain-redirect');
        ghlFrame.src = frameUrl.toString();
      }
    } catch (e) { /* leave the form as-is */ }
  }
}

// Countdown to departure: June 26, 2027, 4:00 PM Eastern (EDT, UTC-4).
// The fixed -04:00 offset makes the target an absolute instant, so the clock
// is correct for every visitor regardless of their local timezone.
const cdClock = document.getElementById('countdownClock');
if (cdClock) {
  const target = new Date('2027-06-26T16:00:00-04:00').getTime();
  const numEls = {
    days: cdClock.querySelector('[data-days]'),
    hours: cdClock.querySelector('[data-hours]'),
    mins: cdClock.querySelector('[data-mins]'),
    secs: cdClock.querySelector('[data-secs]'),
  };
  const band = document.getElementById('countdown');
  const sailingMsg = band ? band.querySelector('.countdown-sailing') : null;
  const pad = (n, len) => String(n).padStart(len, '0');
  let timer;

  const tick = () => {
    let diff = Math.floor((target - Date.now()) / 1000);
    if (diff <= 0) {
      // Departure reached: swap the clock for a celebratory message.
      numEls.days.textContent = '000';
      numEls.hours.textContent = numEls.mins.textContent = numEls.secs.textContent = '00';
      if (sailingMsg && band && !band.classList.contains('is-sailing')) {
        band.classList.add('is-sailing');
        cdClock.setAttribute('hidden', '');
        sailingMsg.removeAttribute('hidden');
      }
      if (timer) clearInterval(timer);
      return;
    }
    numEls.days.textContent = pad(Math.floor(diff / 86400), 3);
    numEls.hours.textContent = pad(Math.floor((diff % 86400) / 3600), 2);
    numEls.mins.textContent = pad(Math.floor((diff % 3600) / 60), 2);
    numEls.secs.textContent = pad(diff % 60, 2);
  };

  tick();
  timer = setInterval(tick, 1000);
}

// Sticky mobile CTA: tuck it away once the footer is in view so it does not
// stack on top of the footer's own contact/CTA content.
const stickyCta = document.querySelector('.sticky-cta');
const siteFooter = document.querySelector('.site-footer');
if (stickyCta && siteFooter && 'IntersectionObserver' in window) {
  const io = new IntersectionObserver(
    (entries) => stickyCta.classList.toggle('is-hidden', entries[0].isIntersecting),
    { rootMargin: '0px' }
  );
  io.observe(siteFooter);
}

// Pricing tables: copy each column heading onto its cells so phones can show every row as a labelled card.
document.querySelectorAll('table.pricing-table').forEach((t) => {
  const heads = [...t.querySelectorAll('thead th')].map((h) => h.textContent.trim());
  t.querySelectorAll('tbody tr').forEach((r) => {
    [...r.children].forEach((c, i) => { if (heads[i]) c.setAttribute('data-label', heads[i]); });
  });
});

// Venues: phones show three, the button reveals the rest.
document.querySelectorAll('.venues-more').forEach((btn) => {
  btn.addEventListener('click', () => {
    const grid = btn.closest('.container').querySelector('.grid');
    const open = grid.classList.toggle('venues-open');
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.textContent = open ? btn.dataset.less : btn.dataset.more;
  });
});

// Ship video: a visible Pause / Play button (the video autoplays, muted, on a loop).
(function () {
  const frame = document.querySelector('.ship-video iframe');
  const btn = document.getElementById('shipVideoToggle');
  if (!frame || !btn) return;
  const ORIGIN = 'https://player.vimeo.com';
  const label = btn.querySelector('.vt-label');
  let paused = false;
  const send = (method, value) => {
    if (frame.contentWindow) frame.contentWindow.postMessage(JSON.stringify(value === undefined ? { method } : { method, value }), ORIGIN);
  };
  const show = (isPaused) => {
    paused = isPaused;
    btn.setAttribute('aria-pressed', isPaused ? 'true' : 'false');
    btn.setAttribute('aria-label', isPaused ? 'Play the ship video' : 'Pause the ship video');
    label.textContent = isPaused ? 'Play' : 'Pause';
  };
  window.addEventListener('message', (e) => {
    if (e.origin !== ORIGIN) return;
    let d = e.data;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (err) { return; } }
    if (!d || typeof d !== 'object') return;
    if (d.event === 'ready') { send('addEventListener', 'play'); send('addEventListener', 'pause'); btn.hidden = false; }
    else if (d.event === 'play') show(false);
    else if (d.event === 'pause') show(true);
  });
  btn.addEventListener('click', () => send(paused ? 'play' : 'pause'));
  const hello = () => { send('ping'); send('addEventListener', 'play'); send('addEventListener', 'pause'); };
  frame.addEventListener('load', () => {
    hello();
    // People who ask their device for less motion get a paused video.
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) { send('pause'); show(true); btn.hidden = false; }
  });
})();
