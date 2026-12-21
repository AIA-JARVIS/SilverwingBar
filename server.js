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
  days: (env.PARTY_DAYS || '0,1,2,3,4,5,6').split(',').map(Number), // 0 = Sunday ... 6 = Saturday
  earliestStart: Number(env.PARTY_EARLIEST_START || 9), // Monday to Saturday: from 9am
  sundayEarliestStart: Number(env.PARTY_SUNDAY_EARLIEST_START || 11), // Sunday: from 11am
  minHours: Number(env.PARTY_MIN_HOURS || 2),
  maxHours: Number(env.PARTY_MAX_HOURS || 4),
  latestFinish: Number(env.PARTY_LATEST_FINISH || 18), // must be finished by 6pm, every day
  gapHours: Number(env.PARTY_GAP_HOURS || 2), // gap between one party finishing and the next starting
  perHour: Number(env.PARTY_PRICE_PER_HOUR || 35), // £ per hour
  deposit: Number(env.PARTY_DEPOSIT || 50), // £ deposit paid online
  minDaysAhead: Number(env.PARTY_MIN_DAYS_AHEAD || 7),
  maxDaysAhead: Number(env.PARTY_MAX_DAYS_AHEAD || 180),
  maxGuests: Number(env.PARTY_MAX_GUESTS || 120),
  holdMinutes: 30, // how long a date is held while the customer pays (Stripe minimum is 30)
};
// Start times for a weekday (0 = Sunday): on the hour, from the earliest start until there's just room for the shortest party
const firstStart = wd => (wd === 0 ? RULES.sundayEarliestStart : RULES.earliestStart);
const startsForWeekday = wd => { const out = []; for (let h = firstStart(wd); h + RULES.minHours <= RULES.latestFinish; h++) out.push(h); return out; };
RULES.starts = startsForWeekday(1).concat(startsForWeekday(0)).filter((h, i, a) => a.indexOf(h) === i).sort((a, b) => a - b);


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
    // Every event in the range (timed and all-day)
    async events(fromIso, toIso) {
      const out = [];
      let pageToken = '';
      do {
        const q = new URLSearchParams({ timeMin: fromIso, timeMax: toIso, singleEvents: 'true', maxResults: '2500' });
        if (pageToken) q.set('pageToken', pageToken);
        const data = await call('GET', `${base}/events?${q}`);
        for (const e of data.items || []) {
          if (e.status === 'cancelled') continue;
          out.push({
            id: e.id,
            start: e.start?.dateTime || e.start?.date, end: e.end?.dateTime || e.end?.date,
            allDay: !e.start?.dateTime, summary: e.summary || '',
            type: e.extendedProperties?.private?.type, state: e.extendedProperties?.private?.state, created: e.created,
          });
        }
        pageToken = data.nextPageToken || '';
      } while (pageToken);
      return out;
    },
    async get(id) {
      try {
        const e = await call('GET', `${base}/events/${encodeURIComponent(id)}`);
        if (e.status === 'cancelled') return null;
        return { id: e.id, state: e.extendedProperties?.private?.state };
      } catch (err) { if (err.response?.status === 404 || err.response?.status === 410) return null; throw err; }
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
    store: events,
    async events(from, to) {
      return [...events.values()].filter(e => overlaps(e, { start: from, end: to }));
    },
    async get(id) { return events.get(id) || null; },
    // Test helper: add an ordinary event (not a kids party), e.g. a function or an all-day entry
    addOther(start, end, allDay = false, summary = 'Other event') { const id = crypto.randomUUID(); events.set(id, { id, start, end, allDay, summary, created: new Date().toISOString() }); return id; },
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

// ---- Email: Resend, or captured in test mode ----
const EMAIL_FROM = env.EMAIL_FROM || 'The Silverwing Bar <bookings@silverwingbar.co.uk>';
const BOOKING_NOTIFY_TO = (env.BOOKING_NOTIFY_TO || 'Lisa.coleman1973@yahoo.co.uk,Silverwingbar@tiscali.co.uk').split(',').map(x => x.trim()).filter(Boolean);
const ENQUIRY_TO = (env.ENQUIRY_TO || 'Silverwingbar@tiscali.co.uk').split(',').map(x => x.trim()).filter(Boolean);
const emailReady = () => MOCK || !!env.RESEND_API_KEY;
const mockEmails = [];
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// rows: [[label, value], ...]  -> plain text and a simple table
async function sendEmail({ to, subject, intro, rows, replyTo }) {
  const text = [intro, '', ...rows.map(([k, v]) => `${k}: ${v || '-'}`)].join('\n');
  const html = `<div style="font:15px/1.5 Arial,sans-serif;color:#18211c"><p>${escHtml(intro)}</p><table cellpadding="6" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="background:#f2f4f1;font-weight:bold;vertical-align:top">${escHtml(k)}</td><td style="white-space:pre-wrap">${escHtml(v || '-')}</td></tr>`).join('')}</table><p style="color:#666;font-size:13px">Sent automatically by silverwingbar.co.uk</p></div>`;
  if (MOCK) { mockEmails.push({ to, subject, text, replyTo }); return; }
  if (!env.RESEND_API_KEY) { console.warn('Email not sent (RESEND_API_KEY not set):', subject); return; }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: EMAIL_FROM, to, subject, text, html, ...(replyTo ? { reply_to: replyTo } : {}) }),
  });
  if (!r.ok) throw new Error(`Email failed (${r.status}): ${(await r.text()).slice(0, 300)}`);
}

// ---- Availability ----
const isStale = p => p.state === 'hold' && Date.now() - new Date(p.created).getTime() > (RULES.holdMinutes + 5) * 60000;

const londonDate = d => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
// The UK dates an event touches. All-day events end the day after their last day; a timed event ending exactly at midnight doesn't touch the next day.
function daysCovered(e) {
  const days = [];
  if (e.allDay) {
    for (let d = e.start.slice(0, 10); d < e.end.slice(0, 10); d = addDays(d, 1)) days.push(d);
    return days;
  }
  const first = londonDate(new Date(e.start));
  const last = londonDate(new Date(new Date(e.end).getTime() - 1000));
  for (let d = first; d <= last; d = addDays(d, 1)) days.push(d);
  return days;
}

// Liveness: drop abandoned holds (and tidy them out of the calendar)
async function liveEvents(fromIso, toIso) {
  const all = await calendar.events(fromIso, toIso);
  const stale = all.filter(e => e.type === 'kidsparty' && isStale(e));
  for (const e of stale) await calendar.remove(e.id).catch(() => {});
  return all.filter(e => !stale.includes(e));
}

// Kids parties are booked by the hour, several a day, with a gap (2 hours) between one finishing and the next starting.
// A kids party = one booked on the website, or any timed entry with "kids party" in its title (e.g. added by hand).
// Anything else in the calendar (a function, an all-day entry) blocks that whole day.
// Customers only ever see free times, never what is booked.
const isKidsParty = e => !e.allDay && (e.type === 'kidsparty' || /kids'?\s*party/i.test(e.summary || ''));

// Minutes after midnight (UK time) on date d; before that day = -Infinity, after = +Infinity
function minutesOn(d, when) {
  const t = new Date(when), day = londonDate(t);
  if (day < d) return -Infinity;
  if (day > d) return Infinity;
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t);
  return Number(p.find(x => x.type === 'hour').value) * 60 + Number(p.find(x => x.type === 'minute').value);
}

// The stretch of date d that event e keeps clear (kids parties: their time plus the gap either side), or null
function clearZone(e, d) {
  if (!daysCovered(e).includes(d) && !isKidsParty(e)) return null;
  if (!isKidsParty(e)) return [-Infinity, Infinity];
  const gap = RULES.gapHours * 60;
  const a = minutesOn(d, e.start) - gap, b = minutesOn(d, e.end) + gap;
  return b > 0 && a < 24 * 60 ? [a, b] : null;
}

function startsFor(d, events) {
  const zones = events.map(e => clearZone(e, d)).filter(Boolean);
  const starts = {};
  for (const st of startsForWeekday(weekday(d))) {
    let longest = 0;
    for (let h = RULES.minHours; h <= Math.min(RULES.maxHours, RULES.latestFinish - st); h++) {
      const a = st * 60, b = (st + h) * 60;
      if (zones.some(([za, zb]) => a < zb && b > za)) break;
      longest = h;
    }
    if (longest >= RULES.minHours) starts[st] = longest; // longest booking that fits from this start time
  }
  return starts;
}

async function availability(fromDate, toDate) {
  const events = await liveEvents(iso(addDays(fromDate, -1), 0), iso(addDays(toDate, 2), 0));
  const out = {};
  for (let d = fromDate; d <= toDate; d = addDays(d, 1)) {
    if (!bookable(d)) continue;
    out[d] = startsFor(d, events);
  }
  return out;
}

// ---- App ----
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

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
    enquiries: emailReady(),
    mock: MOCK,
    rules: { days: RULES.days, starts: RULES.starts, earliestStart: RULES.earliestStart, sundayEarliestStart: RULES.sundayEarliestStart, minHours: RULES.minHours, maxHours: RULES.maxHours, latestFinish: RULES.latestFinish, deposit: RULES.deposit, minDaysAhead: RULES.minDaysAhead, maxDaysAhead: RULES.maxDaysAhead, maxGuests: RULES.maxGuests },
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
  const firstName = clean(b.firstName, 40), lastName = clean(b.lastName, 40), email = clean(b.email, 120), phone = clean(b.mobile, 30);
  const name = `${firstName} ${lastName}`.trim();
  const child = clean(b.child, 60), age = Number(b.age), guests = Number(b.guests), notes = clean(b.notes, 450);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !bookable(date)) return res.status(400).json({ error: 'That date cannot be booked online.' });
  if (!startsForWeekday(weekday(date)).includes(start) || !Number.isInteger(hours) || hours < RULES.minHours || hours > RULES.maxHours || start + hours > RULES.latestFinish)
    return res.status(400).json({ error: 'Please choose a valid start time and length.' });
  if (!firstName || !lastName) return res.status(400).json({ error: 'Please enter your first and last name.' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (!/^[+\d][\d\s()-]{8,}$/.test(phone)) return res.status(400).json({ error: 'Please enter a valid mobile number.' });
  if (!Number.isInteger(age) || age < 1 || age > 12) return res.status(400).json({ error: 'Kids parties are for birthdays up to the 12th birthday only.' });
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
      `Child: ${child || '-'} (turning ${age})`, `Guests: ${guests}`,
      `Time: ${fmtHour(start)} to ${fmtHour(start + hours)} (${hours} hours)`,
      `Hire: £${total} (${hours} x £${RULES.perHour})`, `Deposit: £${RULES.deposit}`, `Balance due: £${balance}`,
      `Notes: ${notes || '-'}`,
    ].join('\n');

    // Hold the slot while they pay
    const ev = await calendar.insert({
      summary: `HOLD - ${surname(lastName)} Kids party - awaiting deposit`,
      description: details + `\n\nStatus: waiting for £${RULES.deposit} deposit. This hold is removed automatically if not paid within ${RULES.holdMinutes} minutes.`,
      start: { dateTime: iso(date, start), timeZone: TZ },
      end: { dateTime: iso(date, start + hours), timeZone: TZ },
      status: 'tentative',
      extendedProperties: { private: { type: 'kidsparty', state: 'hold' } },
    });

    // Double booking guard: if two people held the same slot at the same moment, the later one gives way
    const sameDay = (await liveEvents(iso(addDays(date, -1), 0), iso(addDays(date, 2), 0))).filter(e => daysCovered(e).includes(date));
    const others = sameDay.filter(e => e.id !== ev.id);
    const mine = sameDay.find(e => e.id === ev.id) || { created: new Date().toISOString(), id: ev.id };
    // Only entries that clash with this party's time (including the gap) matter
    const a = start * 60, b = (start + hours) * 60;
    const clashes = others.filter(e => { const z = clearZone(e, date); return z && a < z[1] && b > z[0]; });
    const beaten = clashes.some(e => !isKidsParty(e) || e.created < mine.created || (e.created === mine.created && e.id < mine.id));
    if (beaten) {
      await calendar.remove(ev.id);
      return res.status(409).json({ error: 'Sorry, that time has just been taken. Please pick another.' });
    }

    const meta = { eventId: ev.id, date, start: String(start), hours: String(hours), firstName, lastName, name, phone, email, child, age: String(age), guests: String(guests), notes, total: String(total), balance: String(balance) };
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

// Enquiries go straight to the bar's email. Simple limit: 5 per visitor per 10 minutes.
const recent = new Map();
app.post('/api/enquiry', async (req, res) => {
  if (!emailReady()) return res.status(503).json({ error: 'Enquiries by email are not switched on yet.' });
  const b = req.body || {};
  if (clean(b.website, 50)) return res.json({ ok: true }); // hidden field only robots fill in
  const ip = req.ip || 'x', now = Date.now();
  const times = (recent.get(ip) || []).filter(t => now - t < 600000);
  if (times.length >= 5) return res.status(429).json({ error: 'Too many enquiries. Please call us on 0131 443 3599.' });
  const f = k => clean(b[k], k === 'message' ? 1500 : 120);
  const name = `${f('firstName')} ${f('lastName')}`.trim() || f('name');
  const email = f('email'), phone = f('mobile') || f('phone');
  if (!name) return res.status(400).json({ error: 'Please enter your name.' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && !phone) return res.status(400).json({ error: 'Please enter an email address or phone number so we can reply.' });
  const kind = b.kind === 'function' ? 'Function suite enquiry' : 'Booking enquiry (not a kids party)';
  const rows = [['Name', name], ['Mobile / phone', phone], ['Email', email], ['Date wanted', f('date')], ['Type of event', f('eventType')],
    ['Guests', f('guests')], ['Suite', f('suite')], ['Catering', f('catering')], ['Message', f('message')]].filter(([, v]) => v);
  try {
    await sendEmail({ to: ENQUIRY_TO, subject: `${kind}: ${name}${f('date') ? ' - ' + f('date') : ''}`, intro: `New ${kind.toLowerCase()} from silverwingbar.co.uk. Reply to this email to answer the customer.`, rows, replyTo: /@/.test(email) ? email : undefined });
    times.push(now); recent.set(ip, times);
    res.json({ ok: true });
  } catch (e) {
    console.error('Enquiry email error', e.message);
    res.status(502).json({ error: 'Sorry, that did not send. Please call us on 0131 443 3599.' });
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
    const current = await calendar.get(m.eventId);
    if (current && current.state === 'paid') return; // Stripe can send the same message twice: only act once
    const start = Number(m.start), hours = Number(m.hours);
    const email = m.email || session.customer_email || session.customer_details?.email || '';
    const ref = session.payment_intent || session.id;
    const rows = [
      ['Name', m.name], ['Mobile', m.phone], ['Email', email],
      ['Date', fmtDate(m.date)], ['Time', `${fmtHour(start)} to ${fmtHour(start + hours)} (${hours} hours)`],
      ['Child', `${m.child || '-'}${m.age ? ` (turning ${m.age})` : ''}`], ['Guests', m.guests],
      ['Hire', `£${m.total}`], ['Deposit paid', `£${RULES.deposit}`], ['Balance due on the day', `£${m.balance}`],
      ['Notes', m.notes], ['Payment reference', ref],
    ];
    const event = {
      summary: `${surname(m.lastName || m.name)} Kids party - DEPOSIT PAID`,
      description: ['Kids party booked online - deposit PAID', ...rows.map(([k, v]) => `${k}: ${v || '-'}`)].join('\n'),
      status: 'confirmed',
      extendedProperties: { private: { type: 'kidsparty', state: 'paid', session: session.id } },
    };
    if (current) await calendar.patch(m.eventId, event);
    else await calendar.insert({ ...event, start: { dateTime: iso(m.date, start), timeZone: TZ }, end: { dateTime: iso(m.date, start + hours), timeZone: TZ } }); // hold was tidied away: put the booking back
    try {
      await sendEmail({
        to: BOOKING_NOTIFY_TO,
        subject: `Kids party booked: ${surname(m.lastName || m.name)} - ${fmtDate(m.date)}`,
        intro: 'A kids party has been booked online and the deposit has been paid.',
        rows, replyTo: email || undefined,
      });
    } catch (e) { console.error('Booking email error', e.message); } // the booking still stands if the email fails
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
  app.get('/mock/events', (req, res) => res.json([...calendar.store.values()]));
  app.get('/mock/emails', (req, res) => res.json(mockEmails));
  app.post('/mock/other', express.json(), (req, res) => res.json({ id: calendar.addOther(req.body.start, req.body.end, !!req.body.allDay, req.body.summary) }));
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
