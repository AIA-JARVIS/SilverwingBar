// The Silverwing Bar: website + kids party booking
// - Serves the website from /public
// - Reads the bar's Google Calendar to show which weekend dates are free
// - Holds a date while the customer pays a deposit with Stripe Checkout
// - Confirms the booking in the calendar once the deposit is paid
//
// Settings come from environment variables (see README.md).
// MOCK=1 runs with a pretend calendar and pretend payments, for testing only.

import express from 'express';
import Stripe from 'stripe';
import { GoogleAuth } from 'google-auth-library';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const MOCK = env.MOCK === '1';
const PORT = Number(env.PORT || 3000);
const SITE_URL = (env.SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const TZ = 'Europe/London';

// ---- Booking rules (change these to suit the bar) ----
export const RULES = {
  days: (env.PARTY_DAYS || '6,0').split(',').map(Number), // 6 = Saturday, 0 = Sunday
  starts: (env.PARTY_STARTS || '12,13,14,15,16').split(',').map(Number), // start hours
  minHours: Number(env.PARTY_MIN_HOURS || 2),
  maxHours: Number(env.PARTY_MAX_HOURS || 4),
  latestFinish: Number(env.PARTY_LATEST_FINISH || 18), // must be finished by 6pm
  perHour: Number(env.PARTY_PRICE_PER_HOUR || 35), // £ per hour
  deposit: Number(env.PARTY_DEPOSIT || 50), // £ deposit paid online
  minDaysAhead: Number(env.PARTY_MIN_DAYS_AHEAD || 7),
  maxDaysAhead: Number(env.PARTY_MAX_DAYS_AHEAD || 180),
  maxGuests: Number(env.PARTY_MAX_GUESTS || 120),
  holdMinutes: 30, // how long a date is held while the customer pays (Stripe minimum is 30)
};

// ---- Time helpers (all times are UK time) ----
function londonOffset(dateStr, hour) {
  // Returns "+00:00" or "+01:00" for that local time in London
  const guess = new Date(`${dateStr}T${String(hour).padStart(2, '0')}:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, timeZoneName: 'shortOffset' }).formatToParts(guess);
  const tz = parts.find(p => p.type === 'timeZoneName').value; // e.g. GMT or GMT+1
  const m = tz.match(/GMT([+-]\d+)?/);
  const h = m && m[1] ? Number(m[1]) : 0;
  return `${h < 0 ? '-' : '+'}${String(Math.abs(h)).padStart(2, '0')}:00`;
}
const iso = (dateStr, hour) => `${dateStr}T${String(hour).padStart(2, '0')}:00:00${londonOffset(dateStr, hour)}`;
function todayLondon() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const weekday = dateStr => new Date(dateStr + 'T12:00:00Z').getUTCDay();
const fmtHour = h => (h === 12 ? '12pm' : h > 12 ? `${h - 12}pm` : `${h}am`);
const fmtDate = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

function bookable(dateStr) {
  const t = todayLondon();
  return RULES.days.includes(weekday(dateStr)) && dateStr >= addDays(t, RULES.minDaysAhead) && dateStr <= addDays(t, RULES.maxDaysAhead);
}

// ---- Calendar: Google or in-memory mock ----
const calendar = MOCK ? mockCalendar() : googleCalendar();

function googleCalendar() {
  const calId = env.GOOGLE_CALENDAR_ID;
  let auth = null;
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON && calId) {
    auth = new GoogleAuth({
      credentials: JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON),
      scopes: ['https://www.googleapis.com/auth/calendar'],
    });
  }
  const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId || '')}`;
  async function call(method, url, body) {
    const client = await auth.getClient();
    const res = await client.request({ method, url, data: body });
    return res.data;
  }
  return {
    ready: () => !!auth,
    // All busy times (any event on the calendar blocks the time)
    async busy(fromIso, toIso) {
      const data = await call('POST', 'https://www.googleapis.com/calendar/v3/freeBusy', {
        timeMin: fromIso, timeMax: toIso, timeZone: TZ, items: [{ id: calId }],
      });
      const c = data.calendars[calId];
      if (c.errors) throw new Error('Calendar error: ' + JSON.stringify(c.errors));
      return c.busy.map(b => ({ start: b.start, end: b.end }));
    },
    // Kids party events we created (to allow one kids party per day)
    async parties(fromIso, toIso) {
      const q = new URLSearchParams({ timeMin: fromIso, timeMax: toIso, singleEvents: 'true', privateExtendedProperty: 'type=kidsparty', maxResults: '250' });
      const data = await call('GET', `${base}/events?${q}`);
      return (data.items || []).map(e => ({ id: e.id, start: e.start.dateTime, end: e.end.dateTime, state: e.extendedProperties?.private?.state, created: e.created }));
    },
    insert: ev => call('POST', `${base}/events`, ev),
    patch: (id, ev) => call('PATCH', `${base}/events/${encodeURIComponent(id)}`, ev),
    remove: id => call('DELETE', `${base}/events/${encodeURIComponent(id)}`).catch(e => { if (e.response?.status !== 410 && e.response?.status !== 404) throw e; }),
  };
}

function mockCalendar() {
  const events = new Map();
  const overlaps = (a, b) => new Date(a.start) < new Date(b.end) && new Date(b.start) < new Date(a.end);
  return {
    ready: () => true,
    events,
    async busy(from, to) {
      return [...events.values()].filter(e => overlaps(e, { start: from, end: to })).map(e => ({ start: e.start, end: e.end }));
    },
    async parties(from, to) {
      return [...events.values()].filter(e => e.type === 'kidsparty' && overlaps(e, { start: from, end: to }));
    },
    async insert(ev) {
      const id = crypto.randomUUID();
      events.set(id, { id, start: ev.start.dateTime, end: ev.end.dateTime, summary: ev.summary, description: ev.description, type: ev.extendedProperties?.private?.type, state: ev.extendedProperties?.private?.state, created: new Date().toISOString() });
      return { id };
    },
    async patch(id, ev) {
      const e = events.get(id);
      if (e) Object.assign(e, { summary: ev.summary ?? e.summary, description: ev.description ?? e.description, state: ev.extendedProperties?.private?.state ?? e.state });
      return e;
    },
    async remove(id) { events.delete(id); },
  };
}

// ---- Payments: Stripe or mock ----
const stripe = !MOCK && env.STRIPE_SECRET_KEY ? new Stripe(env.STRIPE_SECRET_KEY) : null;
const mockSessions = new Map();
const paymentsReady = () => MOCK || !!(stripe && env.STRIPE_WEBHOOK_SECRET);

// ---- Availability ----
const isStale = p => p.state === 'hold' && Date.now() - new Date(p.created).getTime() > (RULES.holdMinutes + 5) * 60000;

async function availability(fromDate, toDate) {
  const fromIso = iso(fromDate, 0), toIso = iso(addDays(toDate, 1), 0);
  const [busy, parties] = await Promise.all([calendar.busy(fromIso, toIso), calendar.parties(fromIso, toIso)]);
  // Holds older than the payment window are abandoned: tidy them up and ignore them
  const stale = parties.filter(isStale);
  for (const p of stale) await calendar.remove(p.id).catch(() => {});
  const busyLive = stale.length ? await calendar.busy(fromIso, toIso) : busy;
  const partyDays = new Set(parties.filter(p => !isStale(p)).map(p => p.start.slice(0, 10)));

  const out = {};
  for (let d = fromDate; d <= toDate; d = addDays(d, 1)) {
    if (!bookable(d)) continue;
    const starts = {};
    if (!partyDays.has(d)) {
      for (const s of RULES.starts) {
        let best = 0;
        for (let h = RULES.minHours; h <= RULES.maxHours && s + h <= RULES.latestFinish; h++) {
          const a = new Date(iso(d, s)), b = new Date(iso(d, s + h));
          const clash = busyLive.some(x => new Date(x.start) < b && a < new Date(x.end));
          if (clash) break;
          best = h;
        }
        if (best >= RULES.minHours) starts[s] = best; // longest booking that fits from this start time
      }
    }
    out[d] = starts;
  }
  return out;
}

// ---- App ----
const app = express();
app.disable('x-powered-by');

// Stripe webhook needs the raw body, so it is registered before the JSON parser
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], env.STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    return res.status(400).send('Bad signature');
  }
  try {
    await handlePaymentEvent(event.type, event.data.object);
    res.json({ received: true });
  } catch (e) {
    console.error('Webhook error', e);
    res.status(500).send('Error');
  }
});

app.use(express.json({ limit: '20kb' }));

app.get('/api/config', (req, res) => {
  res.json({
    enabled: calendar.ready() && paymentsReady(),
    mock: MOCK,
    rules: { days: RULES.days, starts: RULES.starts, minHours: RULES.minHours, maxHours: RULES.maxHours, latestFinish: RULES.latestFinish, deposit: RULES.deposit, minDaysAhead: RULES.minDaysAhead, maxDaysAhead: RULES.maxDaysAhead, maxGuests: RULES.maxGuests },
    today: todayLondon(),
  });
});

app.get('/api/availability', async (req, res) => {
  if (!calendar.ready()) return res.status(503).json({ error: 'Online booking is not switched on yet.' });
  const ym = String(req.query.month || '').match(/^(\d{4})-(\d{2})$/);
  if (!ym) return res.status(400).json({ error: 'Month should look like 2027-03' });
  const from = `${ym[1]}-${ym[2]}-01`;
  const last = new Date(Date.UTC(+ym[1], +ym[2], 0)).getUTCDate();
  const to = `${ym[1]}-${ym[2]}-${String(last).padStart(2, '0')}`;
  try {
    res.json({ month: req.query.month, dates: await availability(from, to) });
  } catch (e) {
    console.error('Availability error', e.message);
    res.status(502).json({ error: 'Could not check the calendar. Please call us on 0131 443 3599.' });
  }
});

// Surname = last word of the name the customer typed ("Lisa Coleman" -> "Coleman")
const surname = n => { const w = String(n || '').trim().split(/\s+/).filter(Boolean); return w.length ? w[w.length - 1].replace(/^./, c => c.toUpperCase()) : 'Online'; };

const clean = (v, n = 200) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

app.post('/api/book', async (req, res) => {
  if (!calendar.ready() || !paymentsReady()) return res.status(503).json({ error: 'Online booking is not switched on yet. Please call us on 0131 443 3599.' });
  const b = req.body || {};
  const date = clean(b.date, 10), start = Number(b.start), hours = Number(b.hours);
  const name = clean(b.name, 80), email = clean(b.email, 120), phone = clean(b.phone, 30);
  const child = clean(b.child, 80), age = clean(b.age, 10), guests = Number(b.guests), notes = clean(b.notes, 600);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !bookable(date)) return res.status(400).json({ error: 'That date cannot be booked online.' });
  if (!RULES.starts.includes(start) || !Number.isInteger(hours) || hours < RULES.minHours || hours > RULES.maxHours || start + hours > RULES.latestFinish)
    return res.status(400).json({ error: 'Please choose a valid start time and length.' });
  if (!name || !phone || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Please fill in your name, phone number and a valid email.' });
  if (!Number.isInteger(guests) || guests < 1 || guests > RULES.maxGuests) return res.status(400).json({ error: `Please enter the number of guests (1 to ${RULES.maxGuests}).` });
  if (b.confirm !== true) return res.status(400).json({ error: 'Please tick the box to confirm this is a kids party.' });

  try {
    // Check again that the slot is still free right now
    const avail = await availability(date, date);
    if (!avail[date] || !(avail[date][start] >= hours)) return res.status(409).json({ error: 'Sorry, that time has just been taken. Please pick another.' });

    const total = hours * RULES.perHour;
    const balance = Math.max(total - RULES.deposit, 0);
    const details = [
      `Kids party booked online`,
      `Customer: ${name}`, `Phone: ${phone}`, `Email: ${email}`,
      `Child: ${child || '-'}${age ? ` (turning ${age})` : ''}`, `Guests: ${guests}`,
      `Time: ${fmtHour(start)} to ${fmtHour(start + hours)} (${hours} hours)`,
      `Hire: £${total} (${hours} x £${RULES.perHour})`, `Deposit: £${RULES.deposit}`, `Balance due: £${balance}`,
      `Notes: ${notes || '-'}`,
    ].join('\n');

    // Hold the slot while they pay
    const ev = await calendar.insert({
      summary: `HOLD - ${surname(name)} Kids party - awaiting deposit`,
      description: details + `\n\nStatus: waiting for £${RULES.deposit} deposit. This hold is removed automatically if not paid within ${RULES.holdMinutes} minutes.`,
      start: { dateTime: iso(date, start), timeZone: TZ },
      end: { dateTime: iso(date, start + hours), timeZone: TZ },
      status: 'tentative',
      extendedProperties: { private: { type: 'kidsparty', state: 'hold' } },
    });

    // Double booking guard: if two people held the same slot at the same moment, the later one gives way
    const parties = await calendar.parties(iso(date, 0), iso(addDays(date, 1), 0));
    const live = parties.filter(p => !isStale(p)).sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
    if (live.length > 1 && live[0].id !== ev.id) {
      await calendar.remove(ev.id);
      return res.status(409).json({ error: 'Sorry, that date has just been taken. Please pick another.' });
    }

    const meta = { eventId: ev.id, date, start: String(start), hours: String(hours), name, phone, child, guests: String(guests), total: String(total), balance: String(balance) };
    let url;
    if (MOCK) {
      const id = 'mock_' + crypto.randomUUID();
      mockSessions.set(id, { id, metadata: meta, customer_email: email, status: 'open' });
      url = `${SITE_URL}/mock-checkout?session=${id}`;
    } else {
      let session;
      try {
      session = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer_email: email,
        line_items: [{
          quantity: 1,
          price_data: {
            currency: 'gbp',
            unit_amount: Math.round(RULES.deposit * 100),
            product_data: {
              name: 'Kids party deposit - The Silverwing Bar',
              description: `${fmtDate(date)}, ${fmtHour(start)} to ${fmtHour(start + hours)}. The rest is paid on the day.`,
            },
          },
        }],
        metadata: meta,
        payment_intent_data: { metadata: meta, description: `Kids party deposit ${date}` },
        expires_at: Math.floor(Date.now() / 1000) + RULES.holdMinutes * 60 + 60,
        success_url: `${SITE_URL}/booking-confirmed.html?session={CHECKOUT_SESSION_ID}`,
        cancel_url: `${SITE_URL}/api/book/cancel?session={CHECKOUT_SESSION_ID}`,
      });
      } catch (e) {
        // Stripe refused: free the date straight away instead of leaving the hold in the calendar
        await calendar.remove(ev.id).catch(() => {});
        throw e;
      }
      await calendar.patch(ev.id, { extendedProperties: { private: { type: 'kidsparty', state: 'hold', session: session.id } } });
      url = session.url;
    }
    res.json({ url });
  } catch (e) {
    console.error('Booking error', e.message);
    res.status(502).json({ error: 'Something went wrong. Please call us on 0131 443 3599.' });
  }
});

// Customer pressed back on the payment page: free the date straight away
app.get('/api/book/cancel', async (req, res) => {
  const id = clean(req.query.session, 300);
  try {
    if (MOCK) {
      const s = mockSessions.get(id);
      if (s && s.status === 'open') { s.status = 'expired'; await handlePaymentEvent('checkout.session.expired', s); }
    } else if (id.startsWith('cs_')) {
      const s = await stripe.checkout.sessions.retrieve(id);
      if (s.status === 'open') await stripe.checkout.sessions.expire(id); // Stripe then sends "expired", which removes the hold
    }
  } catch (e) { console.error('Cancel error', e.message); }
  res.redirect('/#kids-parties');
});

async function handlePaymentEvent(type, session) {
  const m = session.metadata || {};
  if (!m.eventId) return;
  if (type === 'checkout.session.completed' && session.payment_status === 'paid') {
    const start = Number(m.start), hours = Number(m.hours);
    await calendar.patch(m.eventId, {
      summary: `${surname(m.name)} Kids party - DEPOSIT PAID`,
      description: [
        `Kids party booked online - deposit PAID`,
        `Customer: ${m.name}`, `Phone: ${m.phone}`, `Email: ${session.customer_email || session.customer_details?.email || '-'}`,
        `Child: ${m.child || '-'}`, `Guests: ${m.guests}`,
        `Time: ${fmtHour(start)} to ${fmtHour(start + hours)} (${hours} hours)`,
        `Hire: £${m.total}`, `Deposit paid: £${RULES.deposit}`, `Balance due on the day: £${m.balance}`,
        `Payment reference: ${session.payment_intent || session.id}`,
      ].join('\n'),
      status: 'confirmed',
      extendedProperties: { private: { type: 'kidsparty', state: 'paid', session: session.id } },
    });
  } else if (type === 'checkout.session.expired') {
    await calendar.remove(m.eventId);
  }
}

// ---- Mock checkout page (test mode only) ----
if (MOCK) {
  app.get('/mock-checkout', (req, res) => {
    const s = mockSessions.get(String(req.query.session));
    if (!s) return res.status(404).send('Unknown session');
    res.type('html').send(`<!DOCTYPE html><meta name=viewport content="width=device-width"><title>Test payment</title>
<body style="font:16px system-ui;max-width:480px;margin:40px auto;padding:0 16px">
<h1>Test payment page</h1><p>This stands in for the Stripe card payment page. No money moves.</p>
<p><b>£${RULES.deposit} deposit</b> for ${fmtDate(s.metadata.date)}</p>
<form method=post action="/mock-checkout/pay?session=${s.id}"><button id=pay style="font-size:18px;padding:12px 20px">Pay £${RULES.deposit}</button></form>
<p><a id=back href="/api/book/cancel?session=${s.id}">Back to the website</a></p></body>`);
  });
  app.post('/mock-checkout/pay', async (req, res) => {
    const s = mockSessions.get(String(req.query.session));
    if (!s || s.status !== 'open') return res.status(400).send('Session not open');
    s.status = 'complete'; s.payment_status = 'paid'; s.payment_intent = 'pi_mock_' + s.id.slice(5, 13);
    await handlePaymentEvent('checkout.session.completed', s);
    res.redirect(`/booking-confirmed.html?session=${s.id}`);
  });
  app.post('/mock-checkout/expire', async (req, res) => {
    const s = mockSessions.get(String(req.query.session));
    if (s && s.status === 'open') { s.status = 'expired'; await handlePaymentEvent('checkout.session.expired', s); }
    res.json({ ok: true });
  });
  app.get('/mock/events', (req, res) => res.json([...calendar.events.values()]));
}

// Booking details for the confirmation page
app.get('/api/booking', async (req, res) => {
  const id = clean(req.query.session, 300);
  try {
    let s;
    if (MOCK) s = mockSessions.get(id);
    else if (id.startsWith('cs_')) s = await stripe.checkout.sessions.retrieve(id);
    if (!s || s.payment_status !== 'paid') return res.status(404).json({ error: 'Booking not found' });
    const m = s.metadata, start = Number(m.start), hours = Number(m.hours);
    res.json({ date: fmtDate(m.date), time: `${fmtHour(start)} to ${fmtHour(start + hours)}`, child: m.child, guests: m.guests, deposit: RULES.deposit, email: s.customer_email || s.customer_details?.email });
  } catch (e) { res.status(404).json({ error: 'Booking not found' }); }
});

app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  maxAge: '1h',
  // Pages are always re-checked so updates show straight away; photos can be cached for an hour
  setHeaders: (res, file) => { if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); },
}));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  app.listen(PORT, () => console.log(`Silverwing site on ${SITE_URL}${MOCK ? ' (TEST MODE: pretend calendar and payments)' : ''}`));
}
export { app, availability, calendar, iso, addDays, todayLondon };
