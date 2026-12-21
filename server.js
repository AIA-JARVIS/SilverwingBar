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
  perHour: Number(env.PARTY_PRICE_PER_HOUR || 40), // £ per hour, paid online in the week of the party
  deposit: Number(env.PARTY_DEPOSIT || 50), // £ returnable damage deposit paid online when booking
  balanceDeadlineHours: Number(env.PARTY_BALANCE_DEADLINE_HOURS || 48), // hire must be paid this long before the party
  refundAfterHours: Number(env.PARTY_REFUND_AFTER_HOURS || 24), // deposit returned this long after the party finishes
  minDaysAhead: Number(env.PARTY_MIN_DAYS_AHEAD || 7),
  maxDaysAhead: Number(env.PARTY_MAX_DAYS_AHEAD || 180),
  maxGuests: Number(env.PARTY_MAX_GUESTS || 120),
  holdMinutes: Number(env.PARTY_HOLD_MINUTES || 10), // a date is held this long while the customer pays, then goes live again (the Stripe page is cancelled)
  adultDeposit: Number(env.ADULT_DEPOSIT || 200), // adult parties (booked by staff): returnable deposit, none for funerals
  adultMinSpend: Number(env.ADULT_MIN_SPEND || 500), // minimum spend at the bar, unless we cater the buffet
  adultMaxDaysAhead: Number(env.ADULT_MAX_DAYS_AHEAD || 365),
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
const iso = (dateStr, hour) => `${dateStr}T${String(Math.floor(hour)).padStart(2, '0')}:${String(Math.round((hour % 1) * 60)).padStart(2, '0')}:00${londonOffset(dateStr, Math.floor(hour))}`; // hour can be 19.5 for 7:30pm
function todayLondon() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const weekday = dateStr => new Date(dateStr + 'T12:00:00Z').getUTCDay();
const fmtHour = h => { if (h === 24) return 'midnight'; const H = Math.floor(h), m = h % 1 ? ':' + String(Math.round((h % 1) * 60)).padStart(2, '0') : ''; return H === 12 ? `12${m}pm` : H > 12 ? `${H - 12}${m}pm` : `${H}${m}am`; };
const isoH = (dateStr, hour) => (hour >= 24 ? iso(addDays(dateStr, 1), hour - 24) : iso(dateStr, hour)); // hour 24 = midnight at the end of the day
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
            props: e.extendedProperties?.private || {},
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
        return { id: e.id, state: e.extendedProperties?.private?.state, props: e.extendedProperties?.private || {}, summary: e.summary || '', description: e.description || '', start: e.start?.dateTime, end: e.end?.dateTime };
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
      const props = { ...(ev.extendedProperties?.private || {}) };
      events.set(id, { id, start: ev.start.dateTime, end: ev.end.dateTime, summary: ev.summary, description: ev.description, type: props.type, state: props.state, props, created: new Date().toISOString() });
      return { id };
    },
    async patch(id, ev) {
      const e = events.get(id);
      if (e) {
        const props = { ...(e.props || {}), ...(ev.extendedProperties?.private || {}) };
        Object.assign(e, { summary: ev.summary ?? e.summary, description: ev.description ?? e.description, props, type: props.type, state: props.state });
      }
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
  // Links are clickable; a payment link becomes a big "Pay now" button
  const cell = (k, v) => escHtml(v || '-').replace(/https?:\/\/[^\s<]+/g, url => /pay/i.test(k)
    ? `<a href="${url}" style="display:inline-block;background:#c9a04a;color:#173a2b;font-weight:bold;text-decoration:none;padding:12px 22px;border-radius:8px;margin:4px 0">Pay now securely</a><br><a href="${url}" style="color:#173a2b;font-size:12px;word-break:break-all">${url}</a>`
    : `<a href="${url}" style="color:#173a2b">${url}</a>`);
  const html = `<div style="font:15px/1.5 Arial,sans-serif;color:#18211c"><p>${escHtml(intro)}</p><table cellpadding="6" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="background:#f2f4f1;font-weight:bold;vertical-align:top">${escHtml(k)}</td><td style="white-space:pre-wrap">${cell(k, v)}</td></tr>`).join('')}</table><p style="color:#666;font-size:13px">Sent automatically by silverwingbar.co.uk</p></div>`;
  if (MOCK) { mockEmails.push({ to, subject, text, html, replyTo }); return; }
  if (!env.RESEND_API_KEY) { console.warn('Email not sent (RESEND_API_KEY not set):', subject); return; }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: EMAIL_FROM, to, subject, text, html, ...(replyTo ? { reply_to: replyTo } : {}) }),
  });
  if (!r.ok) throw new Error(`Email failed (${r.status}): ${(await r.text()).slice(0, 300)}`);
}

// ---- Availability ----
// A hold is cleared by the sweep below as soon as it runs out; this is only a safety net if the sweep was delayed
const isStale = p => p.state === 'hold' && (p.props?.exp ? Date.now() > Number(p.props.exp) + 2 * 60000 : Date.now() - new Date(p.created).getTime() > (RULES.holdMinutes + 2) * 60000);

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
  const stale = all.filter(e => (e.type === 'kidsparty' || e.type === 'adultparty') && isStale(e));
  for (const e of stale) await calendar.remove(e.id).catch(() => {});
  return all.filter(e => !stale.includes(e));
}

// Kids parties are booked by the hour, several a day, with a gap (2 hours) between one finishing and the next starting.
// A kids party = one booked on the website, or any timed entry with "kids party" in its title (e.g. added by hand).
// Anything else in the calendar (a function, an all-day entry) blocks that whole day.
// Customers only ever see free times, never what is booked.
const isKidsParty = e => !e.allDay && (e.type === 'kidsparty' || (e.type !== 'adultparty' && /kids'?\s*party/i.test(e.summary || '')));
const isAdultParty = e => !e.allDay && e.type === 'adultparty';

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
  if (isAdultParty(e)) { // a kids party can come before an adult party (with the gap) but never after it
    if (!daysCovered(e).includes(d)) return null;
    const a = minutesOn(d, e.start) - RULES.gapHours * 60;
    return [a, Infinity];
  }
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
    const obj = event.data.object;
    if (obj.payment_link && !obj.metadata?.eventId) {
      const link = await stripe.paymentLinks.retrieve(obj.payment_link);
      obj.metadata = { ...(obj.metadata || {}), ...(link.metadata || {}) };
    }
    await handlePaymentEvent(event.type, obj);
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
    rules: { days: RULES.days, starts: RULES.starts, earliestStart: RULES.earliestStart, sundayEarliestStart: RULES.sundayEarliestStart, minHours: RULES.minHours, maxHours: RULES.maxHours, latestFinish: RULES.latestFinish, deposit: RULES.deposit, perHour: RULES.perHour, minDaysAhead: RULES.minDaysAhead, maxDaysAhead: RULES.maxDaysAhead, maxGuests: RULES.maxGuests },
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

// opts.phone: a booking taken over the phone from the staff dashboard (same rules; the slot is held for up to a day while the customer pays by link)
app.post('/api/book', (req, res) => bookHandler(req, res));
async function bookHandler(req, res, opts = {}) {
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
  if (b.confirm !== true && !opts.phone) return res.status(400).json({ error: 'Please tick the box to confirm this is a kids party.' });
  const payFull = b.payFull === true;

  try {
    // Check again that the slot is still free right now
    const avail = await availability(date, date);
    if (!avail[date] || !(avail[date][start] >= hours)) return res.status(409).json({ error: 'Sorry, that time has just been taken. Please pick another.' });

    const total = hours * RULES.perHour;
    const balance = total; // the deposit is separate and returned after the party
    const details = [
      opts.phone ? `Kids party booked ${viaText(opts.src)}${opts.by ? ' (taken by ' + opts.by + ')' : ''}` : `Kids party booked online`,
      `Customer: ${name}`, `Phone: ${phone}`, `Email: ${email}`,
      `Child: ${child || '-'} (turning ${age})`, `Guests: ${guests}`,
      `Time: ${fmtHour(start)} to ${fmtHour(start + hours)} (${hours} hours)`,
      `Hire: £${total} (${hours} x £${RULES.perHour}), paid online by ${fmtDeadline(date, start)}`, `Deposit: £${RULES.deposit} (returnable)`,
      `Notes: ${notes || '-'}`,
    ].join('\n');

    // Hold the slot while they pay
    const holdMs = RULES.holdMinutes * 60000;
    const exp = Date.now() + holdMs;
    const ev = await calendar.insert({
      summary: `HOLD - ${surname(lastName)} Kids party - ${opts.phone ? 'phone booking, awaiting payment' : 'awaiting deposit'}`,
      description: details + `\n\nStatus: waiting for payment. This hold is removed automatically if not paid within ${RULES.holdMinutes} minutes.`,
      start: { dateTime: iso(date, start), timeZone: TZ },
      end: { dateTime: iso(date, start + hours), timeZone: TZ },
      status: 'tentative',
      extendedProperties: { private: { type: 'kidsparty', state: 'hold', exp: String(exp), ...(opts.phone ? { src: opts.src || 'phone' } : {}) } },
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

    const meta = { ...(opts.phone ? { src: opts.src || 'phone' } : {}), full: payFull ? '1' : '0', eventId: ev.id, date, start: String(start), hours: String(hours), firstName, lastName, name, phone, email, child, age: String(age), guests: String(guests), notes, total: String(total), balance: String(balance) };
    let url;
    if (MOCK) {
      const id = 'mock_' + crypto.randomUUID();
      mockSessions.set(id, { id, metadata: meta, customer_email: email, status: 'open', amount_total: (RULES.deposit + (payFull ? total : 0)) * 100 });
      await calendar.patch(ev.id, { extendedProperties: { private: { type: 'kidsparty', state: 'hold', exp: String(exp), session: id, ...(opts.phone ? { src: opts.src || 'phone' } : {}) } } });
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
              name: 'Kids party deposit (returnable) - The Silverwing Bar',
              description: `${fmtDate(date)}, ${fmtHour(start)} to ${fmtHour(start + hours)}. Refunded ${RULES.refundAfterHours} hours after the party if there is no damage and the party did not have to be stopped.`,
            },
          },
        }, ...(payFull ? [{
          quantity: 1,
          price_data: { currency: 'gbp', unit_amount: Math.round(total * 100), product_data: { name: 'Kids party hire - The Silverwing Bar', description: `${hours} hours` } },
        }] : [])],
        metadata: meta,
        payment_intent_data: { metadata: meta, description: `Kids party ${payFull ? 'hire and deposit' : 'deposit'} ${date}` },
        expires_at: Math.floor(Date.now() / 1000) + 31 * 60, // Stripe's shortest; the website cancels the page itself after the hold runs out
        success_url: `${SITE_URL}/booking-confirmed.html?session={CHECKOUT_SESSION_ID}`,
        cancel_url: `${SITE_URL}/api/book/cancel?session={CHECKOUT_SESSION_ID}`,
      });
      } catch (e) {
        // Stripe refused: free the date straight away instead of leaving the hold in the calendar
        await calendar.remove(ev.id).catch(() => {});
        throw e;
      }
      await calendar.patch(ev.id, { extendedProperties: { private: { type: 'kidsparty', state: 'hold', exp: String(exp), session: session.id, ...(opts.phone ? { src: opts.src || 'phone' } : {}) } } });
      url = session.url;
    }
    if (opts.phone) {
      const amount = RULES.deposit + (payFull ? total : 0);
      let emailed = false;
      try {
        await sendEmail({ to: [email], subject: `Pay to secure your kids party - ${fmtDate(date)}`,
          intro: `Hi ${firstName}, thank you for booking your party at The Silverwing Bar${opts.src === 'aia' ? '' : ' over the phone'}. Please pay £${amount} using the secure Stripe link below to secure your date. Your date is held for ${RULES.holdMinutes} minutes: after that the link stops working and the date can be booked by someone else.`,
          rows: [['Date', fmtDate(date)], ['Time', `${fmtHour(start)} to ${fmtHour(start + hours)} (${hours} hours)`],
            ['To pay now', payFull ? `£${amount} (£${total} hire + £${RULES.deposit} returnable deposit)` : `£${RULES.deposit} returnable deposit (the £${total} hire is paid in the week of your party)`],
            ['Pay securely with Stripe', url]], replyTo: ENQUIRY_TO });
        emailed = true;
      } catch (e) { console.error('Phone booking email error', e.message); }
      return res.json({ url, amount, emailed, eventId: ev.id, holdMinutes: RULES.holdMinutes });
    }
    res.json({ url });
  } catch (e) {
    console.error('Booking error', e.message);
    res.status(502).json({ error: 'Something went wrong. Please call us on 0131 443 3599.' });
  }
}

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

// sample = { to, prefix }: send the booking emails to one address with made-up details, without touching the calendar
async function handlePaymentEvent(type, session, sample = null) {
  const m = session.metadata || {};
  if (!m.eventId) return;
  if (m.kind === 'adult') return adultPaymentEvent(type, session);
  if (m.kind === 'balance') {
    if (type === 'checkout.session.completed' && session.payment_status === 'paid') return balancePaid(m.eventId, session);
    return; // an unpaid balance page closing changes nothing
  }
  if (type === 'checkout.session.completed' && session.payment_status === 'paid') {
    const current = sample ? null : await calendar.get(m.eventId);
    if (current && current.state === 'paid') return; // Stripe can send the same message twice: only act once
    const start = Number(m.start), hours = Number(m.hours);
    const email = m.email || session.customer_email || session.customer_details?.email || '';
    const ref = session.payment_intent || session.id;
    const full = m.full === '1';
    const rows = [
      ['Name', m.name], ['Mobile', m.phone], ['Email', email],
      ['Date', fmtDate(m.date)], ['Time', `${fmtHour(start)} to ${fmtHour(start + hours)} (${hours} hours)`],
      ['Child', `${m.child || '-'}${m.age ? ` (turning ${m.age})` : ''}`], ['Guests', m.guests],
      ['Deposit paid', `£${RULES.deposit} (returnable)`],
      full ? ['Hire paid', `£${m.total} (paid in full when booking)`] : ['Hire to pay', `£${m.total}, online by ${fmtDeadline(m.date, start)}`],
      ['Notes', m.notes], ['Payment reference', ref],
    ];
    // Stripe payment link for the hire (deposit-only bookings), made once and sent in every email
    let plk = '', plu = '';
    if (!full && !sample) {
      try { ({ id: plk, url: plu } = await makeBalanceLink(m.eventId, Number(m.total), m.date, start, hours, email)); }
      catch (e) { console.error('Payment link error (falling back to the website page)', e.message); }
    }
    const props = { ...(plk ? { plk, plu } : {}), type: 'kidsparty', state: 'paid', session: session.id, bal: full ? 'paid' : 'due', full: full ? '1' : '0', pi: String(ref).slice(0, 100),
      email: email.slice(0, 120), fn: (m.firstName || '').slice(0, 40), ln: (m.lastName || m.name || '').slice(0, 40),
      date: m.date, start: String(start), hours: String(hours), total: String(m.total),
      mob: (m.phone || '').slice(0, 30), child: (m.child || '').slice(0, 60), age: m.age || '', guests: m.guests || '', notes: (m.notes || '').slice(0, 300), ...(m.src ? { src: m.src } : {}),
      ...(!full && Date.now() >= reminderMs(m.date, start) ? { rem: '1' } : {}) }; // booked inside the party week: the confirmation email is the first reminder
    const event = {
      summary: `${surname(m.lastName || m.name)} Kids party - ${full ? 'PAID IN FULL' : 'DEPOSIT PAID'}`,
      description: [full ? 'Kids party booked online - hire and deposit PAID IN FULL' : 'Kids party booked online - deposit PAID', ...rows.map(([k, v]) => `${k}: ${v || '-'}`)].join('\n'),
      status: 'confirmed',
      extendedProperties: { private: props },
    };
    let eventId = m.eventId;
    if (sample) { /* no calendar change */ }
    else if (current) await calendar.patch(eventId, event);
    else eventId = (await calendar.insert({ ...event, start: { dateTime: iso(m.date, start), timeZone: TZ }, end: { dateTime: iso(m.date, start + hours), timeZone: TZ } })).id; // hold was tidied away: put the booking back
    try {
      await sendEmail({
        to: sample ? [sample.to] : BOOKING_NOTIFY_TO,
        subject: `${sample ? sample.prefix + ' (what the bar receives) ' : ''}Kids party booked: ${surname(m.lastName || m.name)} - ${fmtDate(m.date)}`,
        intro: full ? 'A kids party has been booked online and paid in full (hire plus the returnable deposit).' : 'A kids party has been booked online and the deposit has been paid. The customer has been emailed a link to pay the hire online.',
        rows, replyTo: email || undefined,
      });
    } catch (e) { console.error('Booking email error', e.message); } // the booking still stands if the email fails
    if (email) {
      try {
        await sendEmail({
          to: sample ? [sample.to] : [email],
          subject: `${sample ? sample.prefix + ' (what the customer receives) ' : ''}Your kids party is booked - ${fmtDate(m.date)}`,
          intro: `Hi ${m.firstName || ''}, thank you for booking your party at The Silverwing Bar. ${full ? `Your party is paid in full: £${m.total} hire plus the £${RULES.deposit} returnable deposit.` : `Your £${RULES.deposit} deposit has been paid and your date is secured.`}`.replace('Hi ,', 'Hi,'),
          rows: [
            ['Date', fmtDate(m.date)], ['Time', `${fmtHour(start)} to ${fmtHour(start + hours)} (${hours} hours)`],
            ['Deposit paid', `£${RULES.deposit} (returnable)`],
            ...(full ? [['Hire paid', `£${m.total}`]] : [
              ['Hire to pay', `£${m.total}`],
              ['Pay your hire', `In the week of your party, pay securely with Stripe here:\n${plu || payLink(eventId)}`],
              ['Payment deadline', `${fmtDeadline(m.date, start)}. If the hire is not paid by then, the party is cancelled and the deposit is kept.`],
            ]),
            ['Your deposit', `Your £${RULES.deposit} deposit is refunded ${RULES.refundAfterHours} hours after the party finishes, as long as there is no damage and the party did not have to be stopped for any reason.`],
            ['Please remember', 'Kids parties are for birthdays up to the 12th birthday only. The function suite bar is not open for children\'s parties: drinks can be bought in the main bar and brought through in plastic cups.'],
          ],
          replyTo: ENQUIRY_TO,
        });
      } catch (e) { console.error('Customer email error', e.message); }
    }
  } else if (type === 'checkout.session.expired') {
    const current = await calendar.get(m.eventId);
    if (current && current.state === 'paid') return; // never remove a paid booking
    await calendar.remove(m.eventId);
  }
}

// ---- Hire balance: paid online in the week of the party, at least 48 hours before ----
const LINK_KEY = crypto.createHash('sha256').update('silverwing-balance:' + (env.LINK_SECRET || env.STRIPE_SECRET_KEY || 'mock')).digest();
const linkToken = id => crypto.createHmac('sha256', LINK_KEY).update(String(id)).digest('hex').slice(0, 32);
const payLink = id => `${SITE_URL}/pay-balance.html?b=${encodeURIComponent(id)}&t=${linkToken(id)}`;
const mockLinks = new Map();
async function makeBalanceLink(eventId, total, date, start, hours, email, name = 'Kids party hire', extra = '') {
  const meta = { kind: 'balance', eventId, date, total: String(total) };
  const desc = `${fmtDate(date)}, ${fmtHour(start)} to ${fmtHour(start + hours)}${extra ? '. ' + extra : ` (${hours} hours)`}`;
  if (MOCK) {
    const id = 'plink_' + crypto.randomUUID().slice(0, 8);
    mockLinks.set(id, { id, active: true, used: false, meta, total });
    return { id, url: `${SITE_URL}/mock-link?id=${id}` };
  }
  const price = await stripe.prices.create({ currency: 'gbp', unit_amount: Math.round(total * 100), product_data: { name: `${name} - ${desc}`.slice(0, 250) } });
  const link = await stripe.paymentLinks.create({
    line_items: [{ price: price.id, quantity: 1 }],
    metadata: meta,
    payment_intent_data: { metadata: meta, description: `${name} ${date}` },
    restrictions: { completed_sessions: { limit: 1 } },
    after_completion: { type: 'redirect', redirect: { url: payLink(eventId) + '&paid=1' } },
  });
  return { id: link.id, url: email ? `${link.url}?prefilled_email=${encodeURIComponent(email)}` : link.url };
}
async function closeBalanceLink(id) {
  if (!id) return;
  if (MOCK) { const l = mockLinks.get(id); if (l) l.active = false; return; }
  await stripe.paymentLinks.update(id, { active: false }).catch(e => console.error('Could not switch off payment link', e.message));
}
const tokenOk = (id, t) => typeof t === 'string' && t.length === 32 && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(linkToken(id)));
const partyStartMs = (date, start) => new Date(iso(date, start)).getTime();
const deadlineMs = (date, start) => partyStartMs(date, start) - RULES.balanceDeadlineHours * 3600000;
function fmtDeadline(date, start) { return fmtMs(deadlineMs(date, Number(start))); }
function fmtMs(ms) {
  const d = new Date(ms);
  const day = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: TZ });
  const t = d.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TZ }).replace(':00', '').replace(' ', '');
  return `${day} at ${t}`;
}
// Reminder goes out on the Monday of the party week (9am), or earlier if that leaves under 2 days before the deadline
function reminderMs(date, start) {
  const wd = weekday(date), monday = addDays(date, -((wd + 6) % 7));
  return Math.min(partyStartMs(monday, 9), deadlineMs(date, start) - 2 * 86400000);
}
async function partyFor(id) {
  const e = await calendar.get(id);
  if (!e || !['kidsparty', 'adultparty'].includes(e.props?.type) || e.props?.state !== 'paid') return null;
  return e;
}
// Works for kids parties (hire) and adult parties (buffet, DJ, door staff)
const isAdultP = p => p.type === 'adultparty';
const pEndH = p => (isAdultP(p) ? Number(p.end) : Number(p.start) + Number(p.hours));
const pDeadline = p => (p.dl ? Number(p.dl) : deadlineMs(p.date, Number(p.start)));
const pWhat = p => (isAdultP(p) ? 'balance for your booking' : 'party hire');
const pDep = p => (isAdultP(p) ? Number(p.dep) || 0 : RULES.deposit);
const pTime = p => `${fmtHour(Number(p.start))} to ${fmtHour(pEndH(p))}`;
const pReminder = p => { const wd = weekday(p.date), monday = addDays(p.date, -((wd + 6) % 7)); return Math.min(partyStartMs(monday, 9), pDeadline(p) - 2 * 86400000); };
const pDepositLine = p => (pDep(p) ? `Your £${pDep(p)} deposit is refunded ${RULES.refundAfterHours} hours after the party finishes, as long as there is no damage and the party did not have to be stopped for any reason.` : null);
let mockNow = null; // test mode only: pretend time set by /mock/tick
const nowMs = () => (MOCK && mockNow) || Date.now();
function balanceInfo(e) {
  const p = e.props, start = Number(p.start), hours = pEndH(p) - start;
  const status = p.bal === 'paid' ? 'paid' : p.bal !== 'due' ? 'paid' : nowMs() >= pDeadline(p) ? 'closed' : 'due';
  return { status, adult: isAdultP(p), what: isAdultP(p) ? (p.label || 'Booking') + ': ' + (p.items || 'extras') : 'Party hire', date: fmtDate(p.date), time: pTime(p), hours, total: Number(p.total), deposit: pDep(p), deadline: fmtMs(pDeadline(p)), refundAfterHours: RULES.refundAfterHours };
}

app.get('/api/balance', async (req, res) => {
  const id = clean(req.query.b, 200);
  if (!tokenOk(id, req.query.t)) return res.status(404).json({ error: 'Booking not found' });
  try {
    const e = await partyFor(id);
    if (!e) return res.status(404).json({ error: 'Booking not found' });
    res.json(balanceInfo(e));
  } catch (err) { res.status(502).json({ error: 'Could not load your booking. Please call us on 0131 443 3599.' }); }
});

app.post('/api/balance/pay', async (req, res) => {
  const id = clean(req.body?.b, 200);
  if (!tokenOk(id, req.body?.t)) return res.status(404).json({ error: 'Booking not found' });
  try {
    const e = await partyFor(id);
    if (!e) return res.status(404).json({ error: 'Booking not found' });
    const info = balanceInfo(e), p = e.props;
    if (info.status === 'paid') return res.status(409).json({ error: 'This has already been paid. Thank you!' });
    if (info.status === 'closed') return res.status(409).json({ error: 'The deadline to pay has passed. Please call us on 0131 443 3599.' });
    const meta = { kind: 'balance', eventId: id, date: p.date, total: String(info.total) };
    if (p.plk && p.plu && !MOCK) return res.json({ url: p.plu });
    const back = payLink(id);
    if (MOCK) {
      const sid = 'mock_' + crypto.randomUUID();
      mockSessions.set(sid, { id: sid, metadata: meta, customer_email: p.email, status: 'open', amount_total: info.total * 100, success: back + '&paid=1' });
      return res.json({ url: `${SITE_URL}/mock-checkout?session=${sid}` });
    }
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: p.email || undefined,
      line_items: [{ quantity: 1, price_data: { currency: 'gbp', unit_amount: Math.round(info.total * 100), product_data: { name: info.adult ? `${p.label} balance - The Silverwing Bar` : 'Kids party hire - The Silverwing Bar', description: `${info.date}, ${info.time}${info.adult ? '. ' + (p.items || '') : ` (${info.hours} hours)`}` } } }],
      metadata: meta,
      payment_intent_data: { metadata: meta, description: `${info.adult ? p.label + ' balance' : 'Kids party hire'} ${p.date}` },
      success_url: back + '&paid=1',
      cancel_url: back,
    });
    res.json({ url: session.url });
  } catch (err) {
    console.error('Balance pay error', err.message);
    res.status(502).json({ error: 'Something went wrong. Please call us on 0131 443 3599.' });
  }
});

async function balancePaid(id, session) {
  const e = await calendar.get(id);
  if (!e || e.props?.bal === 'paid') return;
  const p = e.props, name = surname(p.ln), ref = session.payment_intent || session.id, adult = isAdultP(p);
  await closeBalanceLink(p.plk);
  const amount = (session.amount_total || Number(p.total) * 100) / 100;
  await calendar.patch(id, {
    summary: adult ? adultTitle(adultFromProps(p), 'PAID IN FULL') : `${name} Kids party - PAID IN FULL`,
    description: `${e.description || ''}\n\n${adult ? 'Balance' : 'Hire'} PAID online: £${amount} (reference ${ref})`,
    extendedProperties: { private: { ...p, bal: 'paid', flag: '' } },
  });
  try {
    await sendEmail({ to: BOOKING_NOTIFY_TO, subject: adult ? `${p.label} balance paid: ${name} - ${fmtDate(p.date)}` : `Kids party hire paid: ${name} - ${fmtDate(p.date)}`,
      intro: adult ? `The £${amount} balance (${p.items}) for this booking has been paid online.` : 'The hire for this kids party has been paid online.',
      rows: [['Name', `${p.fn} ${p.ln}`], ['Date', fmtDate(p.date)], ['Time', pTime(p)], [adult ? 'Balance paid' : 'Hire paid', `£${amount}`], ['Payment reference', ref]], replyTo: p.email || undefined });
    if (p.email) await sendEmail({ to: [p.email], subject: `${adult ? 'Balance' : 'Party hire'} paid - ${fmtDate(p.date)}`, intro: `Thank you${p.fn ? ', ' + p.fn : ''}. Your ${pWhat(p)} has been paid in full. We look forward to seeing you!`,
      rows: [['Date', fmtDate(p.date)], ['Time', pTime(p)], [adult ? 'Paid' : 'Hire paid', `£${amount}${adult ? ' (' + p.items + ')' : ''}`], ...(pDep(p) ? [['Your deposit', pDepositLine(p)]] : [])], replyTo: ENQUIRY_TO });
  } catch (err) { console.error('Balance email error', err.message); }
}

// Every 30 seconds: holds that have run out are cancelled (the Stripe page stops working) and the date goes live again
let sweeping = false;
async function sweepHolds(now = nowMs()) {
  if (sweeping || !calendar.ready()) return;
  sweeping = true;
  try {
    const today = londonDate(new Date(now));
    const all = await calendar.events(iso(addDays(today, -1), 0), iso(addDays(today, RULES.adultMaxDaysAhead + 2), 0));
    for (const e of all) {
      const p = e.props || {};
      if (p.state !== 'hold' || !p.exp || now < Number(p.exp)) continue;
      try {
        if (p.session) {
          if (MOCK) { const sess = mockSessions.get(p.session); if (sess?.status === 'complete') continue; if (sess) sess.status = 'expired'; }
          else {
            const sess = await stripe.checkout.sessions.retrieve(p.session);
            if (sess.status === 'complete') continue;           // they paid just in time: the payment message will confirm it
            if (sess.status === 'open') await stripe.checkout.sessions.expire(p.session);
          }
        }
        const fresh = await calendar.get(e.id);
        if (fresh && fresh.props?.state === 'hold') await calendar.remove(e.id);
      } catch (err) { console.error('Hold sweep error', e.id, err.message); }
    }
  } catch (err) { console.error('Hold sweep error', err.message); }
  finally { sweeping = false; }
}

// Every 30 minutes: remind customers in the party week, flag unpaid parties at the deadline, and remind the bar to refund deposits
async function checkParties(now = Date.now()) {
  if (!calendar.ready()) return;
  const today = londonDate(new Date(now));
  const events = await calendar.events(iso(addDays(today, -4), 0), iso(addDays(today, 22), 0));
  for (const e of events) {
    const p = e.props || {};
    if (p.type === 'adultparty' && p.state === 'paid' && p.date) {
      const when = `${p.label}, ${fmtDate(p.date)}, ${pTime(p)}`, dl = pDeadline(p), name = surname(p.ln);
      try {
        if (p.bal === 'due' && p.email && now < dl) {
          if (!p.rem && now >= pReminder(p)) {
            const late = now >= dl - 24 * 3600000;
            await sendEmail({ to: [p.email], subject: `Please pay the balance for your booking by ${fmtMs(dl)}`,
              intro: `Hi${p.fn ? ' ' + p.fn : ''}, your ${String(p.label).toLowerCase()} at The Silverwing Bar is coming up. Please pay the ${money(Number(p.total))} balance online by ${fmtMs(dl)}. If it is not paid by then, the booking is cancelled${pDep(p) ? ' and the deposit is kept' : ''}.`,
              rows: [['Booking', when], ['To pay', `${money(Number(p.total))} (${p.items})`], ['Pay securely with Stripe', p.plu || payLink(e.id)]], replyTo: ENQUIRY_TO });
            await calendar.patch(e.id, { extendedProperties: { private: { ...p, rem: '1', ...(late ? { rem2: '1' } : {}) } } }); p.rem = '1'; if (late) p.rem2 = '1';
          }
          if (!p.rem2 && now >= dl - 24 * 3600000) {
            await sendEmail({ to: [p.email], subject: `Final reminder: balance due by ${fmtMs(dl)}`,
              intro: `Hi${p.fn ? ' ' + p.fn : ''}, this is a final reminder that the ${money(Number(p.total))} balance for your ${String(p.label).toLowerCase()} has not been paid yet. It must be paid by ${fmtMs(dl)}, or the booking is cancelled${pDep(p) ? ' and the deposit is kept' : ''}.`,
              rows: [['Booking', when], ['To pay', `${money(Number(p.total))} (${p.items})`], ['Pay securely with Stripe', p.plu || payLink(e.id)]], replyTo: ENQUIRY_TO });
            await calendar.patch(e.id, { extendedProperties: { private: { ...p, rem: '1', rem2: '1' } } }); p.rem = '1'; p.rem2 = '1';
          }
        }
        if (p.bal === 'due' && !p.flag && now >= dl) {
          await calendar.patch(e.id, { summary: adultTitle(adultFromProps(p), 'NOT PAID'), extendedProperties: { private: { ...p, flag: '1' } } }); p.flag = '1';
          await closeBalanceLink(p.plk);
          await sendEmail({ to: BOOKING_NOTIFY_TO, subject: `Balance NOT paid: ${name} ${String(p.label).toLowerCase()} - ${fmtDate(p.date)}`,
            intro: `The ${money(Number(p.total))} balance (${p.items}) was not paid by the deadline (${fmtMs(dl)}). Under the booking terms the booking is cancelled${pDep(p) ? ` and the £${pDep(p)} deposit is kept` : ''}. Please contact the customer, and delete it from the calendar if it is cancelled.`,
            rows: [['Name', `${p.fn} ${p.ln}`], ['Email', p.email], ['Mobile', p.mob], ['Booking', when]], replyTo: p.email || undefined });
        }
        const endAt = new Date(isoH(p.date, Number(p.end))).getTime() + RULES.refundAfterHours * 3600000;
        if (pDep(p) > 0 && !p.refrem && !p.refunded && p.bal !== 'due' && now >= endAt) {
          await sendEmail({ to: BOOKING_NOTIFY_TO, subject: `Deposit refund due: ${name} ${String(p.label).toLowerCase()} - ${fmtDate(p.date)}`,
            intro: `It is now ${RULES.refundAfterHours} hours since this party finished. If there was no damage and the party did not have to be stopped, refund the £${p.dep} deposit in Stripe: open Transactions, find the payment reference below, and click Refund.`,
            rows: [['Name', `${p.fn} ${p.ln}`], ['Party', when], ['Deposit payment reference', p.pi]], replyTo: p.email || undefined });
          await calendar.patch(e.id, { extendedProperties: { private: { ...p, refrem: '1' } } }); p.refrem = '1';
        }
      } catch (err) { console.error('Adult party check error', e.id, err.message); }
      continue;
    }
    if (p.type !== 'kidsparty' || p.state !== 'paid' || !p.date) continue;
    const start = Number(p.start), hours = Number(p.hours), name = surname(p.ln), when = `${fmtDate(p.date)}, ${fmtHour(start)} to ${fmtHour(start + hours)}`;
    try {
      if (p.bal === 'due' && !p.rem && now >= reminderMs(p.date, start) && now < deadlineMs(p.date, start) && p.email) {
        await sendEmail({ to: [p.email], subject: `Please pay your party hire by ${fmtDeadline(p.date, start)}`,
          intro: `Hi${p.fn ? ' ' + p.fn : ''}, your party at The Silverwing Bar is coming up. Please pay the £${p.total} hire online by ${fmtDeadline(p.date, start)}. If it is not paid by then, the party is cancelled and the £${RULES.deposit} deposit is kept.`,
          rows: [['Party', when], ['Hire to pay', `£${p.total}`], ['Pay securely with Stripe', p.plu || payLink(e.id)]], replyTo: ENQUIRY_TO });
        const late = now >= deadlineMs(p.date, start) - 24 * 3600000; // already inside the final day: this counts as the final reminder too
        await calendar.patch(e.id, { extendedProperties: { private: { ...p, rem: '1', ...(late ? { rem2: '1' } : {}) } } }); p.rem = '1'; if (late) p.rem2 = '1';
      }
      if (p.bal === 'due' && !p.rem2 && now >= deadlineMs(p.date, start) - 24 * 3600000 && now < deadlineMs(p.date, start) && p.email) {
        await sendEmail({ to: [p.email], subject: `Final reminder: party hire due by ${fmtDeadline(p.date, start)}`,
          intro: `Hi${p.fn ? ' ' + p.fn : ''}, this is a final reminder that the £${p.total} hire for your party at The Silverwing Bar has not been paid yet. It must be paid by ${fmtDeadline(p.date, start)}, or the party is cancelled and the £${RULES.deposit} deposit is kept.`,
          rows: [['Party', when], ['Hire to pay', `£${p.total}`], ['Pay securely with Stripe', p.plu || payLink(e.id)]], replyTo: ENQUIRY_TO });
        await calendar.patch(e.id, { extendedProperties: { private: { ...p, rem: '1', rem2: '1' } } }); p.rem = '1'; p.rem2 = '1';
      }
      if (p.bal === 'due' && !p.flag && now >= deadlineMs(p.date, start)) {
        await calendar.patch(e.id, { summary: `${name} Kids party - HIRE NOT PAID`, extendedProperties: { private: { ...p, flag: '1' } } }); p.flag = '1';
        await closeBalanceLink(p.plk); // the Stripe link stops working after the deadline
        await sendEmail({ to: BOOKING_NOTIFY_TO, subject: `Hire NOT paid: ${name} kids party - ${fmtDate(p.date)}`,
          intro: `The £${p.total} hire for this kids party was not paid by the deadline (${fmtDeadline(p.date, start)}). Under the booking terms the party is cancelled and the £${RULES.deposit} deposit is kept. Please contact the customer, and delete the party from the calendar if it is cancelled.`,
          rows: [['Name', `${p.fn} ${p.ln}`], ['Email', p.email], ['Party', when]], replyTo: p.email || undefined });
      }
      const refundAt = partyStartMs(p.date, start + hours) + RULES.refundAfterHours * 3600000;
      if (!p.refrem && !p.refunded && p.bal === 'paid' && now >= refundAt) {
        await sendEmail({ to: BOOKING_NOTIFY_TO, subject: `Deposit refund due: ${name} kids party - ${fmtDate(p.date)}`,
          intro: `It is now ${RULES.refundAfterHours} hours since this party finished. If there was no damage and the party did not have to be stopped, refund the £${RULES.deposit} deposit in Stripe: open Transactions, find the payment reference below, click Refund${p.full === '1' ? `, and change the amount to £${RULES.deposit} (this payment also included the hire)` : ''}.`,
          rows: [['Name', `${p.fn} ${p.ln}`], ['Party', when], ['Deposit payment reference', p.pi]], replyTo: p.email || undefined });
        await calendar.patch(e.id, { extendedProperties: { private: { ...p, refrem: '1' } } }); p.refrem = '1';
      }
    } catch (err) { console.error('Party check error', e.id, err.message); }
  }
}


// ---- Staff dashboard: bookings list, phone bookings and quick actions (password protected) ----
const ADMIN_PASSWORD = env.ADMIN_PASSWORD || (MOCK ? 'test' : '');
const ADMIN_KEY = crypto.createHash('sha256').update('silverwing-admin:' + ADMIN_PASSWORD + ':' + LINK_KEY.toString('hex')).digest();
const adminSign = exp => `${exp}.${crypto.createHmac('sha256', ADMIN_KEY).update(String(exp)).digest('hex').slice(0, 40)}`;
function isAdmin(req) {
  if (!ADMIN_PASSWORD) return false;
  const c = (req.headers.cookie || '').split(/;\s*/).find(x => x.startsWith('sw_admin='));
  if (!c) return false;
  const v = decodeURIComponent(c.slice(9)), exp = Number(v.split('.')[0]);
  return exp > Date.now() && v.length === adminSign(exp).length && crypto.timingSafeEqual(Buffer.from(v), Buffer.from(adminSign(exp)));
}
const needAdmin = (req, res, next) => isAdmin(req) ? next() : res.status(401).json({ error: 'Please log in' });
const loginTries = new Map();
app.post('/api/admin/login', (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'The dashboard password has not been set yet.' });
  const ip = req.ip || 'x', now = Date.now();
  const tries = (loginTries.get(ip) || []).filter(t => now - t < 15 * 60000);
  if (tries.length >= 8) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const given = String(req.body?.password || '');
  const ok = given.length === ADMIN_PASSWORD.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(ADMIN_PASSWORD));
  if (!ok) { tries.push(now); loginTries.set(ip, tries); return res.status(401).json({ error: 'Wrong password' }); }
  const exp = now + 60 * 86400000; // stay logged in for 60 days on that phone
  res.setHeader('Set-Cookie', `sw_admin=${encodeURIComponent(adminSign(exp))}; Path=/; Max-Age=${60 * 86400}; HttpOnly; SameSite=Strict${SITE_URL.startsWith('https') ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => { res.setHeader('Set-Cookie', 'sw_admin=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict'); res.json({ ok: true }); });
app.get('/api/admin/me', (req, res) => res.json({ loggedIn: isAdmin(req), passwordSet: !!ADMIN_PASSWORD }));

function bookingRow(e, now = nowMs()) {
  const p = e.props || {};
  if (p.type === 'adultparty') {
    const endMs = new Date(e.end).getTime(), dep = Number(p.dep) || 0;
    return { id: e.id, kind: 'adult', label: p.label, date: p.date, start: +p.start, hours: (+p.end) - (+p.start), time: `${fmtHour(+p.start)} to ${fmtHour(+p.end)}`, title: e.summary || '',
      name: `${p.fn || ''} ${p.ln || ''}`.trim(), email: p.email || '', mobile: p.mob || '', guests: p.guests || '', notes: p.notes || '',
      catering: p.cat !== 'none', cater: cateringLine(adultFromProps(p)), minSpend: p.cat === 'none' ? RULES.adultMinSpend : 0, deposit: dep,
      total: Number(p.total) || adultPrice(adultFromProps(p)).total, items: p.items || itemsText(adultPrice(adultFromProps(p)).items), dj: p.dj === '1', quote: p.cat === 'quote',
      deadline: p.dl ? fmtMs(Number(p.dl)) : '',
      status: p.state === 'hold' ? 'awaiting' : p.bal === 'due' ? (p.flag ? 'unpaid' : 'baldue') : p.bal === 'paid' ? 'paid' : 'booked', src: p.src || 'phone', by: p.by || '', past: endMs < now,
      refundDue: p.state === 'paid' && dep > 0 && p.bal !== 'due' && !p.refunded && endMs + RULES.refundAfterHours * 3600000 <= now,
      refunded: !!p.refunded, payRef: p.pi || '', holdUntil: p.exp ? Number(p.exp) : null };
  }
  const start = Number(p.start), hours = Number(p.hours);
  const fromDesc = k => ((e.description || '').match(new RegExp(`^${k}: (.*)$`, 'm')) || [])[1] || '';
  const date = p.date || londonDate(new Date(e.start));
  const startH = p.start ? start : Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date(e.start)));
  const hrs = p.hours ? hours : Math.round((new Date(e.end) - new Date(e.start)) / 3600000);
  const endMs = new Date(e.end).getTime();
  let status;
  if (p.state === 'hold') status = 'awaiting';
  else if (p.state !== 'paid') status = 'manual';
  else if (p.bal === 'paid') status = 'paid';
  else if (p.flag) status = 'unpaid';
  else status = 'deposit';
  return {
    id: e.id, date, start: startH, hours: hrs, time: `${fmtHour(startH)} to ${fmtHour(startH + hrs)}`, title: e.summary || '',
    name: p.fn || p.ln ? `${p.fn || ''} ${p.ln || ''}`.trim() : fromDesc('Customer') || fromDesc('Name'),
    email: p.email || fromDesc('Email'), mobile: p.mob || fromDesc('Phone') || fromDesc('Mobile'),
    child: p.child || '', age: p.age || '', guests: p.guests || fromDesc('Guests'), notes: p.notes || '',
    total: Number(p.total) || (hrs * RULES.perHour), deposit: RULES.deposit, status, full: p.full === '1', src: p.src || (p.state ? 'website' : 'calendar'),
    deadline: p.date ? fmtDeadline(p.date, start) : '', past: endMs < now,
    refundDue: p.state === 'paid' && !p.refunded && endMs + RULES.refundAfterHours * 3600000 <= now,
    refunded: !!p.refunded, payRef: p.pi || '', holdUntil: p.exp ? Number(p.exp) : null,
  };
}

app.get('/api/admin/bookings', needAdmin, async (req, res) => {
  try {
    const today = londonDate(new Date());
    const events = await liveEvents(iso(addDays(today, -60), 0), iso(addDays(today, RULES.maxDaysAhead + 7), 0));
    const rows = events.filter(e => isKidsParty(e) || isAdultParty(e)).map(e => bookingRow(e)).sort((a, b) => (a.date + String(a.start).padStart(2, '0')).localeCompare(b.date + String(b.start).padStart(2, '0')));
    res.json({ today, rules: { perHour: RULES.perHour, deposit: RULES.deposit }, bookings: rows });
  } catch (e) { console.error('Admin list error', e.message); res.status(502).json({ error: 'Could not read the calendar' }); }
});

app.post('/api/admin/book', needAdmin, (req, res) => bookHandler(req, res, { phone: true, by: clean(req.body?.takenBy, 40) }));

app.post('/api/admin/action', needAdmin, async (req, res) => {
  const id = clean(req.body?.id, 200), action = clean(req.body?.action, 30);
  try {
    const e = await calendar.get(id);
    if (!e || !['kidsparty', 'adultparty'].includes(e.props?.type)) return res.status(404).json({ error: 'Booking not found' });
    const p = e.props, name = surname(p.ln);
    const stamp = new Date().toLocaleString('en-GB', { timeZone: TZ, dateStyle: 'medium', timeStyle: 'short' });
    if (action === 'hirePaidAtBar') {
      if (p.state !== 'paid' || p.bal === 'paid') return res.status(409).json({ error: 'Nothing to mark' });
      await closeBalanceLink(p.plk);
      await calendar.patch(id, { summary: isAdultP(p) ? adultTitle(adultFromProps(p), 'PAID IN FULL') : `${name} Kids party - PAID IN FULL`, description: `${e.description || ''}\n\n${isAdultP(p) ? 'Balance' : 'Hire'} marked as paid at the bar (${stamp})`, extendedProperties: { private: { ...p, bal: 'paid', flag: '' } } });
    } else if (action === 'depositRefunded') {
      if (p.state !== 'paid') return res.status(409).json({ error: 'Nothing to mark' });
      await calendar.patch(id, { description: `${e.description || ''}\n\nDeposit marked as refunded (${stamp})`, extendedProperties: { private: { ...p, refunded: '1', refrem: '1' } } });
    } else if (action === 'resendLink') {
      if (p.state !== 'paid' || p.bal !== 'due' || !p.email) return res.status(409).json({ error: 'Nothing left to pay, or no email address' });
      if (nowMs() >= pDeadline(p)) return res.status(409).json({ error: 'The payment deadline has passed' });
      const adult = isAdultP(p), what = adult ? `${money(Number(p.total))} balance (${p.items})` : `£${p.total} hire`;
      await sendEmail({ to: [p.email], subject: `Pay your ${adult ? 'balance' : 'party hire'} by ${fmtMs(pDeadline(p))}`,
        intro: `Hi${p.fn ? ' ' + p.fn : ''}, here is the link to pay the ${what} for your ${adult ? String(p.label).toLowerCase() : 'party'} at The Silverwing Bar. It must be paid by ${fmtMs(pDeadline(p))}, or the booking is cancelled${pDep(p) ? ` and the £${pDep(p)} deposit is kept` : ''}.`,
        rows: [['Booking', `${fmtDate(p.date)}, ${pTime(p)}`], ['To pay', adult ? money(Number(p.total)) : `£${p.total}`], ['Pay securely with Stripe', p.plu || payLink(id)]], replyTo: ENQUIRY_TO });
    } else if (action === 'cancel') {
      await closeBalanceLink(p.plk);
      if (p.state === 'hold' && p.session && !MOCK && stripe) await stripe.checkout.sessions.expire(p.session).catch(() => {});
      await calendar.remove(id);
    } else return res.status(400).json({ error: 'Unknown action' });
    res.json({ ok: true });
  } catch (err) { console.error('Admin action error', err.message); res.status(502).json({ error: 'Something went wrong' }); }
});


// ---- Adult parties (booked by staff over the phone only) ----
// Any time the bar is open, finishing by closing time. An adult party can follow a kids party (with the gap),
// but nothing can be booked after an adult party starts. Another adult party on the same day needs the gap either side.
// £200 returnable deposit by Stripe link (no deposit for funerals: they go straight into the calendar).
// Buffet, DJ and door staff are paid online by Stripe link before the party (48 hours before, or the booking is cancelled).
// Minimum spend £500 at the bar unless we cater. Door staff (£160) is compulsory for adult parties, not funerals.
const viaText = src => (src === 'aia' ? 'through Facebook/Instagram messages (AIA)' : 'by phone');
const ADULT_TYPES = { birthday: 'Birthday party', wedding: 'Wedding', funeral: 'Funeral', christmas: 'Christmas party', work: 'Work party', other: 'Party' };
const PRICES = { cold: 8.5, hot: 9.5, basic: 7, soup: 1.5, dj: Number(env.DJ_PRICE || 200), door: Number(env.DOOR_STAFF_PRICE || 160) };
const CATER = { none: 'Not catering', cold: 'Cold finger buffet', hot: 'Hot finger buffet', basic: 'Basic buffet', quote: 'Something else (we will quote)' };
const money = n => `£${Number.isInteger(n) ? n : n.toFixed(2)}`;
const openHour = d => (weekday(d) === 0 ? 11 : 9);           // Sun 11am, Mon-Sat 9am
const closeHour = d => (weekday(d) === 6 ? 24 : 23);         // Sat midnight, Sun-Fri 11pm
const minsOf = (d, when) => { const m = minutesOn(d, when); return m === Infinity ? 24 * 60 : m; }; // an end at midnight counts as 24:00

// What the customer pays before the party, from the options chosen
function adultPrice(m) {
  const funeral = m.type === 'funeral', items = [];
  const bn = Number(m.bn) || 0;
  if (m.cat === 'cold' || m.cat === 'hot' || m.cat === 'basic') {
    const per = PRICES[m.cat] + (m.cat === 'basic' && m.soup === '1' ? PRICES.soup : 0);
    items.push([`${CATER[m.cat]}${m.cat === 'basic' && m.soup === '1' ? ' with soup and crusty bread' : ''} for ${bn} (${money(per)} per person)`, Math.round(per * bn * 100) / 100]);
  }
  if (m.dj === '1') items.push(['DJ', PRICES.dj]);
  if (!funeral) items.push(['Door staff', PRICES.door]);
  const total = Math.round(items.reduce((t, [, v]) => t + v, 0) * 100) / 100;
  return { items, total, minSpend: m.cat === 'none' ? RULES.adultMinSpend : 0 };
}
const itemsText = items => items.map(([k, v]) => `${k} ${money(v)}`).join(', ');

// Adult birthday parties: 21st birthdays and over, starting at 7:30pm and finishing by closing
const BIRTHDAY_START = 19.5, MIN_ADULT_BIRTHDAY = 21;
const ordinal = n => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
function adultStartsFor(d, events, skipId = null, type = '') {
  const gap = RULES.gapHours * 60, open = openHour(d), close = closeHour(d), out = {};
  const day = events.filter(e => e.id !== skipId && daysCovered(e).includes(d));
  if (day.some(e => !isKidsParty(e) && !isAdultParty(e))) return out; // a function or all-day entry blocks the day
  const kids = day.filter(isKidsParty).map(e => [minutesOn(d, e.start), minsOf(d, e.end)]);
  const adults = day.filter(isAdultParty).map(e => [minutesOn(d, e.start), minsOf(d, e.end)]);
  const candidates = [];
  if (type === 'birthday') candidates.push(BIRTHDAY_START); else for (let st = open; st < close; st++) candidates.push(st);
  for (const st of candidates) {
    const a = st * 60;
    if (kids.some(([, ke]) => ke + gap > a)) continue; // a kids party would end too late (or come after)
    let maxEnd = close * 60, ok = true;
    for (const [as, ae] of adults) {
      if (ae + gap <= a) continue;               // that adult party is finished well before
      if (as - gap >= a + 60) maxEnd = Math.min(maxEnd, as - gap); // ours must end before it (with the gap)
      else { ok = false; break; }
    }
    if (ok && maxEnd >= a + 60) out[st] = Math.floor(maxEnd / 60);
  }
  return out;
}

app.get('/api/admin/adult-availability', needAdmin, async (req, res) => {
  const d = clean(req.query.date, 10), today = londonDate(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d < today || d > addDays(today, RULES.adultMaxDaysAhead)) return res.status(400).json({ error: 'Choose a date from today up to a year ahead' });
  try {
    const events = await liveEvents(iso(addDays(d, -1), 0), iso(addDays(d, 2), 0));
    const type = clean(req.query.type, 20);
    res.json({ date: d, open: type === 'birthday' ? BIRTHDAY_START : openHour(d), close: closeHour(d), starts: adultStartsFor(d, events, null, type), minBirthday: MIN_ADULT_BIRTHDAY, deposit: RULES.adultDeposit, minSpend: RULES.adultMinSpend, prices: PRICES });
  } catch (e) { res.status(502).json({ error: 'Could not read the calendar' }); }
});
app.get('/api/admin/prices', needAdmin, (req, res) => res.json({ prices: PRICES, deposit: RULES.adultDeposit, minSpend: RULES.adultMinSpend }));

function cateringLine(m) {
  if (m.cat === 'none') return `Not catered: minimum spend £${RULES.adultMinSpend} at the bar`;
  if (m.cat === 'quote') return `Catering: something else, we will send a quote${m.qd ? ` (they would like: ${m.qd})` : ''}`;
  return `${CATER[m.cat]}${m.cat === 'basic' && m.soup === '1' ? ' with soup and crusty bread' : ''} for ${m.bn}`;
}
function adultDetails(m) {
  const pr = adultPrice(m);
  return [
    ['Event', m.label], ['Name', `${m.firstName} ${m.lastName}`], ['Mobile', m.phone], ['Email', m.email || '-'],
    ['Date', fmtDate(m.date)], ['Time', `${fmtHour(+m.start)} to ${fmtHour(+m.end)}`], ['Guests', m.guests],
    ['Buffet', cateringLine(m)], ['DJ', m.dj === '1' ? `Yes (${money(PRICES.dj)})` : 'No'],
    ...(m.type !== 'funeral' ? [['Door staff', `Yes (${money(PRICES.door)})`]] : []),
    ...(m.teen === '1' ? [['Age warning', 'A 13th to 20th birthday was mentioned first. The customer agreed that if the party turns out to be for a 13th to 20th birthday, we can cancel it at any point and keep all money paid, including deposits.']] : []),
    ['Deposit', Number(m.dep) ? `£${m.dep} (returnable)` : 'No deposit'],
    ['To pay before the party', pr.total ? `${money(pr.total)} (${itemsText(pr.items)})` : 'Nothing'],
    ['Notes', m.notes || '-'],
  ];
}
const adultTitle = (m, status) => `${surname(m.lastName)} ${m.type === 'other' ? 'Adult ' + m.label.toLowerCase() : m.type === 'birthday' ? m.label.replace(/^./, c => c.toUpperCase()) : m.label} - ${status}`;
const TEEN_TERM = 'If we find out the party is for a 13th to 20th birthday, we reserve the right to cancel the party at any point and keep any and all money paid, including deposits.';
const adultTerms = dep => dep ? `Your £${dep} deposit is refunded ${RULES.refundAfterHours} hours after the party finishes, as long as there is no damage and the party did not have to be stopped for any reason.` : null;
const adultFromProps = p => ({ type: p.atype, label: p.label, firstName: p.fn, lastName: p.ln, email: p.email, phone: p.mob, date: p.date, start: p.start, end: p.end, guests: p.guests,
  cat: p.cat, soup: p.soup, bn: p.bn, dj: p.dj, qd: p.qd, dep: p.dep, notes: p.notes, by: p.by, teen: p.teen, src: p.src });

// After the deposit (or straight away for a funeral): make the Stripe link for the balance and send the confirmations
async function adultConfirm(id, m, ref) {
  const pr = adultPrice(m), now = Date.now();
  const start = Number(m.start), startMs = new Date(isoH(m.date, start)).getTime();
  const dl = Math.min(startMs, Math.max(startMs - RULES.balanceDeadlineHours * 3600000, now + 24 * 3600000)); // 48 hours before, or a day to pay if booked late
  let plk = '', plu = '';
  if (pr.total > 0) {
    try { ({ id: plk, url: plu } = await makeBalanceLink(id, pr.total, m.date, start, Number(m.end) - start, m.email, `${m.label} balance`, itemsText(pr.items))); }
    catch (e) { console.error('Adult payment link error (falling back to the website page)', e.message); }
  }
  const extra = { total: String(pr.total), items: itemsText(pr.items).slice(0, 400), bal: pr.total > 0 ? 'due' : 'none', dl: String(dl), ...(plk ? { plk, plu } : {}) };
  const props0 = adultProps(m, 'paid', { ...(ref ? { pi: String(ref).slice(0, 100) } : {}), exp: '', ...extra });
  const pseudo = { ...props0, date: m.date, start: String(start) };
  if (pr.total > 0 && now >= pReminder(pseudo)) Object.assign(props0, { rem: '1' }, now >= dl - 24 * 3600000 ? { rem2: '1' } : {}); // booked late: the confirmation is the reminder
  const status = pr.total > 0 ? (m.type === 'funeral' ? 'BOOKED' : 'DEPOSIT PAID') : (m.type === 'funeral' ? 'BOOKED' : 'DEPOSIT PAID');
  await calendar.patch(id, {
    summary: adultTitle(m, status), status: 'confirmed',
    description: [`${m.label} booked ${viaText(m.src)}${m.by ? ` (taken by ${m.by})` : ''}${ref ? ' - deposit PAID' : ''}`, ...adultDetails(m).map(([k, v]) => `${k}: ${v}`), ...(pr.total ? [`Balance due by: ${fmtMs(dl)}`] : []), ...(ref ? [`Deposit payment reference: ${ref}`] : [])].join('\n'),
    extendedProperties: { private: props0 },
  });
  const link = plu || payLink(id);
  const payRows = pr.total > 0 ? [['To pay before the party', `${money(pr.total)}: ${itemsText(pr.items)}`], ['Pay securely with Stripe', link], ['Payment deadline', `${fmtMs(dl)}. If it is not paid by then, the booking is cancelled${Number(m.dep) ? ' and the deposit is kept' : ''}.`]] : [];
  try {
    await sendEmail({ to: BOOKING_NOTIFY_TO, subject: `${m.label} booked: ${surname(m.lastName)} - ${fmtDate(m.date)}`,
      intro: `${Number(m.dep) ? `An adult party has been booked ${viaText(m.src)}${m.by ? ` (taken by ${m.by})` : ''} and the £${m.dep} deposit has been paid.` : `A ${m.label.toLowerCase()} has been booked ${viaText(m.src)}${m.by ? ` (taken by ${m.by})` : ''}. No deposit is needed.`}${pr.total ? ` The customer has been emailed a link to pay the ${money(pr.total)} balance.` : ''}${m.cat === 'quote' ? ' They want a catering quote: please contact them.' : ''}`,
      rows: [...adultDetails(m), ...(pr.total ? [['Balance due by', fmtMs(dl)]] : []), ...(ref ? [['Deposit payment reference', ref]] : [])], replyTo: m.email || undefined });
  } catch (e) { console.error('Adult bar email error', e.message); }
  if (m.email) {
    try {
      await sendEmail({ to: [m.email], subject: `Your booking is confirmed - ${fmtDate(m.date)}`,
        intro: `Hi ${m.firstName}, thank you for booking with The Silverwing Bar. Your ${m.label.toLowerCase()} is confirmed${Number(m.dep) ? ` and your £${m.dep} deposit has been paid` : ''}.`,
        rows: [['Date', fmtDate(m.date)], ['Time', `${fmtHour(start)} to ${fmtHour(+m.end)}`], ['Guests', m.guests], ['Buffet', m.cat === 'none' ? `Minimum spend of £${RULES.adultMinSpend} at the bar` : m.cat === 'quote' ? 'We will be in touch with a quote for your catering' : cateringLine(m)],
          ...(m.dj === '1' ? [['DJ', 'Booked']] : []), ...(m.type !== 'funeral' ? [['Door staff', 'Included']] : []),
          ...payRows, ...(Number(m.dep) ? [['Your deposit', adultTerms(m.dep)]] : []), ...(m.teen === '1' ? [['Please note', TEEN_TERM]] : [])], replyTo: ENQUIRY_TO });
    } catch (e) { console.error('Adult customer email error', e.message); }
  }
}

function adultProps(m, state, extra = {}) {
  return { type: 'adultparty', state, atype: m.type, label: m.label.slice(0, 60), fn: m.firstName.slice(0, 40), ln: m.lastName.slice(0, 40), email: (m.email || '').slice(0, 120),
    mob: m.phone.slice(0, 30), date: m.date, start: String(m.start), end: String(m.end), guests: String(m.guests), cat: m.cat, soup: m.soup || '0', bn: String(m.bn || 0), dj: m.dj || '0',
    qd: (m.qd || '').slice(0, 300), dep: String(m.dep), ...(m.teen === '1' ? { teen: '1' } : {}), notes: (m.notes || '').slice(0, 300), src: m.src || 'phone', ...(m.by ? { by: m.by.slice(0, 40) } : {}), ...extra };
}

app.post('/api/admin/book-adult', needAdmin, (req, res) => bookAdultHandler(req, res));
async function bookAdultHandler(req, res, opts = {}) {
  if (!calendar.ready()) return res.status(503).json({ error: 'The calendar is not connected' });
  const b = req.body || {}, today = londonDate(new Date());
  const type = ADULT_TYPES[b.type] ? b.type : null;
  const funeral = type === 'funeral';
  const label = type === 'other' ? (clean(b.otherType, 40) || 'Party') : type === 'birthday' && Number.isInteger(Number(b.birthday)) && Number(b.birthday) >= MIN_ADULT_BIRTHDAY ? `${ordinal(Number(b.birthday))} birthday party` : ADULT_TYPES[type];
  const cat = clean(b.cater, 10);
  const m = { kind: 'adult', type, label, date: clean(b.date, 10), start: Number(b.start), end: Number(b.end), firstName: clean(b.firstName, 40), lastName: clean(b.lastName, 40),
    email: clean(b.email, 120), phone: clean(b.mobile, 30), guests: Number(b.guests), notes: clean(b.notes, 300), by: clean(b.takenBy, 40),
    bday: type === 'birthday' ? Number(b.birthday) : 0, teen: type === 'birthday' && b.teenWarned === true ? '1' : '0',
    cat, soup: funeral && cat === 'basic' && b.soup === true ? '1' : '0', bn: Number(b.buffetFor) || 0, dj: b.dj === true ? '1' : '0', qd: clean(b.quoteDetails, 300), src: opts.src || 'phone' };
  m.dep = funeral ? 0 : RULES.adultDeposit;
  if (!type) return res.status(400).json({ error: 'Choose the type of event' });
  if (type === 'birthday' && (!Number.isInteger(m.bday) || m.bday < MIN_ADULT_BIRTHDAY || m.bday > 120)) return res.status(400).json({ error: `We only take birthday parties for 21st birthdays and over` });
  const allowed = funeral ? ['none', 'basic', 'quote'] : ['none', 'cold', 'hot', 'quote'];
  if (!allowed.includes(cat)) return res.status(400).json({ error: 'Choose a buffet option' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(m.date) || m.date < today || m.date > addDays(today, RULES.adultMaxDaysAhead)) return res.status(400).json({ error: 'Choose a date from today up to a year ahead' });
  if (!m.firstName || !m.lastName) return res.status(400).json({ error: 'Enter the first and last name' });
  if (!/^[+\d][\d\s()-]{8,}$/.test(m.phone)) return res.status(400).json({ error: 'Enter a valid mobile number' });
  if (!Number.isInteger(m.guests) || m.guests < 1 || m.guests > RULES.maxGuests) return res.status(400).json({ error: `Enter the number of guests (1 to ${RULES.maxGuests})` });
  if (['cold', 'hot', 'basic'].includes(cat) && (!Number.isInteger(m.bn) || m.bn < 1 || m.bn > RULES.maxGuests)) return res.status(400).json({ error: 'Enter how many people the buffet is for' });
  if (cat === 'quote' && !m.qd) return res.status(400).json({ error: 'Describe the catering they would like, so we can quote' });
  const pr = adultPrice(m);
  if ((!funeral || m.email || pr.total > 0) && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m.email)) return res.status(400).json({ error: 'Enter an email address: the payment link is sent there' });
  try {
    const events = await liveEvents(iso(addDays(m.date, -1), 0), iso(addDays(m.date, 2), 0));
    const starts = adultStartsFor(m.date, events, null, type);
    if (!Number.isFinite(m.start) || !Number.isInteger(m.end) || !(starts[m.start] >= m.end) || m.end <= m.start) return res.status(409).json({ error: 'That time is not free. Pick another.' });
    const rows = adultDetails(m);
    const holdMs = RULES.holdMinutes * 60000, exp = Date.now() + holdMs;
    const ev = await calendar.insert({
      summary: funeral ? adultTitle(m, 'BOOKED') : `HOLD - ${adultTitle(m, 'awaiting deposit')}`,
      description: [`${m.label} booked ${viaText(m.src)}${m.by ? ` (taken by ${m.by})` : ''}`, ...rows.map(([k, v]) => `${k}: ${v}`), ...(funeral ? [] : ['', `Status: waiting for the £${m.dep} deposit. This hold is removed automatically if not paid within ${RULES.holdMinutes} minutes.`])].join('\n'),
      start: { dateTime: isoH(m.date, m.start), timeZone: TZ }, end: { dateTime: isoH(m.date, m.end), timeZone: TZ },
      status: funeral ? 'confirmed' : 'tentative',
      extendedProperties: { private: adultProps(m, funeral ? 'paid' : 'hold', funeral ? {} : { exp: String(exp) }) },
    });
    // Double booking guard: check again with this entry in place; the earlier entry wins
    const after = await liveEvents(iso(addDays(m.date, -1), 0), iso(addDays(m.date, 2), 0));
    const mine = after.find(e => e.id === ev.id);
    const rivals = after.filter(e => e.id !== ev.id && daysCovered(e).includes(m.date) && (!mine || e.created <= mine.created));
    if (!(adultStartsFor(m.date, rivals, null, type)[m.start] >= m.end)) { await calendar.remove(ev.id); return res.status(409).json({ error: 'That time has just been taken. Pick another.' }); }
    if (funeral) {
      await adultConfirm(ev.id, m, null);
      return res.json({ booked: true, emailed: !!m.email && emailReady(), balance: pr.total });
    }
    const meta = { kind: 'adult', eventId: ev.id, date: m.date };
    let url;
    if (MOCK) {
      const id = 'mock_' + crypto.randomUUID();
      mockSessions.set(id, { id, metadata: meta, customer_email: m.email, status: 'open', amount_total: m.dep * 100 });
      await calendar.patch(ev.id, { extendedProperties: { private: adultProps(m, 'hold', { exp: String(exp), session: id }) } });
      url = `${SITE_URL}/mock-checkout?session=${id}`;
    } else {
      try {
        const session = await stripe.checkout.sessions.create({
          mode: 'payment', customer_email: m.email,
          line_items: [{ quantity: 1, price_data: { currency: 'gbp', unit_amount: m.dep * 100, product_data: { name: `${m.label} deposit (returnable) - The Silverwing Bar`, description: `${fmtDate(m.date)}, ${fmtHour(m.start)} to ${fmtHour(m.end)}. ${adultTerms(m.dep)}` } } }],
          metadata: meta, payment_intent_data: { metadata: meta, description: `${m.label} deposit ${m.date}` },
          expires_at: Math.floor(Date.now() / 1000) + 31 * 60, // Stripe's shortest; the website cancels the page itself after the hold runs out
          success_url: `${SITE_URL}/booking-confirmed.html?session={CHECKOUT_SESSION_ID}`,
          cancel_url: `${SITE_URL}/`,
        });
        url = session.url;
        await calendar.patch(ev.id, { extendedProperties: { private: adultProps(m, 'hold', { exp: String(exp), session: session.id }) } });
      } catch (e) { await calendar.remove(ev.id).catch(() => {}); throw e; }
    }
    let emailed = false;
    try {
      await sendEmail({ to: [m.email], subject: `Pay your deposit to secure your booking - ${fmtDate(m.date)}`,
        intro: `Hi ${m.firstName}, thank you for booking your ${m.label.toLowerCase()} at The Silverwing Bar. Please pay the £${m.dep} deposit using the secure Stripe link below to secure your date. Your date is held for ${RULES.holdMinutes} minutes: after that the link stops working and the date can be booked by someone else.`,
        rows: [['Date', fmtDate(m.date)], ['Time', `${fmtHour(m.start)} to ${fmtHour(m.end)}`], ['Guests', m.guests],
          ['Buffet', m.cat === 'none' ? `Minimum spend of £${RULES.adultMinSpend} at the bar` : m.cat === 'quote' ? 'We will be in touch with a quote for your catering' : cateringLine(m)],
          ...(m.dj === '1' ? [['DJ', money(PRICES.dj)]] : []), ['Door staff', money(PRICES.door)],
          ...(pr.total ? [['Balance', `${money(pr.total)} (${itemsText(pr.items)}), paid online before the party. We will email you a link once your deposit is paid.`]] : []),
          ['Deposit to pay now', `£${m.dep} (returnable)`], ['Your deposit', adultTerms(m.dep)], ...(m.teen === '1' ? [['Please note', TEEN_TERM]] : []), ['Pay securely with Stripe', url]], replyTo: ENQUIRY_TO });
      emailed = true;
    } catch (e) { console.error('Adult link email error', e.message); }
    res.json({ url, amount: m.dep, emailed, balance: pr.total, eventId: ev.id, holdMinutes: RULES.holdMinutes });
  } catch (e) { console.error('Adult booking error', e.message); res.status(502).json({ error: 'Something went wrong' }); }
}

async function adultPaymentEvent(type, session) {
  const id = session.metadata?.eventId;
  const e = await calendar.get(id);
  if (type === 'checkout.session.expired') { if (e && e.props?.state !== 'paid') await calendar.remove(id); return; }
  if (type !== 'checkout.session.completed' || session.payment_status !== 'paid') return;
  if (!e || e.props?.state === 'paid') return; // already done
  await adultConfirm(id, adultFromProps(e.props), session.payment_intent || session.id);
}

// ---- Private booking connection for AIA (answers Facebook/Instagram messages and takes bookings) ----
// Every call needs the header  Authorization: Bearer <AGENT_API_KEY>.  Same rules, prices and holds as the website and phone form.
const AGENT_KEY = env.AGENT_API_KEY || (MOCK ? 'test-agent-key' : '');
const agentTries = new Map();
function needAgent(req, res, next) {
  if (!AGENT_KEY) return res.status(503).json({ error: 'AIA connection not switched on' });
  const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const ok = given.length === AGENT_KEY.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(AGENT_KEY));
  if (!ok) return res.status(401).json({ error: 'Not allowed' });
  const now = Date.now(), recent = (agentTries.get('k') || []).filter(t => now - t < 60000);
  if (recent.length >= 120) return res.status(429).json({ error: 'Too many requests, slow down' });
  recent.push(now); agentTries.set('k', recent);
  next();
}
const KIDS_TERMS = `Kids parties are for birthdays up to the 12th birthday only. If it turns out not to be a kids party, we will not open the venue, or you will be asked to leave the venue, and you will lose your deposit. The function suite bar is not open for children's parties: drinks can be bought in the main bar and brought through in plastic cups. The hire must be paid at least ${RULES.balanceDeadlineHours} hours before the party or the party is cancelled and the deposit kept. The £${RULES.deposit} deposit is refunded ${RULES.refundAfterHours} hours after the party if there is no damage and the party did not have to be stopped.`;

app.get('/api/agent/info', needAgent, (req, res) => res.json({
  business: { name: 'The Silverwing Bar', address: '2 Parkhead Gardens, Edinburgh EH11 4SQ', phone: '0131 443 3599', email: [].concat(ENQUIRY_TO)[0], website: SITE_URL },
  openingHours: { 'Monday-Friday': '9am to 11pm', Saturday: '9am to midnight', Sunday: '11am to 11pm' },
  holdMinutes: RULES.holdMinutes,
  eventTypes: { kids: 'Kids party (birthdays up to the 12th)', ...Object.fromEntries(Object.entries(ADULT_TYPES).map(([k, v]) => [k, v])) },
  kids: { maxAge: 12, perHour: RULES.perHour, deposit: RULES.deposit, minHours: RULES.minHours, maxHours: RULES.maxHours, latestFinish: '6pm', earliestStart: 'Mon-Sat 9am, Sun 11am',
    minDaysAhead: RULES.minDaysAhead, maxDaysAhead: RULES.maxDaysAhead, payOptions: { deposit: `£${RULES.deposit} now, hire paid online in the party week (at least ${RULES.balanceDeadlineHours} hours before)`, full: 'hire plus deposit all now' }, terms: KIDS_TERMS },
  adult: { deposit: RULES.adultDeposit, funeralDeposit: 0, minSpend: RULES.adultMinSpend, minSpendNote: `£${RULES.adultMinSpend} minimum spend at the bar unless we cater the buffet`,
    buffet: { cold: `Cold finger buffet £${PRICES.cold.toFixed(2)} per person`, hot: `Hot finger buffet £${PRICES.hot.toFixed(2)} per person`, basic: `Funerals only: basic buffet £${PRICES.basic} per person, add soup and crusty bread £${PRICES.soup.toFixed(2)} per person`, quote: 'Something else: we will quote' },
    dj: PRICES.dj, doorStaff: { price: PRICES.door, note: 'Compulsory for all adult parties except funerals' },
    birthday: { minBirthday: MIN_ADULT_BIRTHDAY, start: '7:30pm', finish: 'by closing (11pm, midnight on Saturdays)', teenTerm: TEEN_TERM },
    times: 'Any time the bar is open, finishing by closing (11pm, midnight on Saturdays)', balance: `Buffet, DJ and door staff paid online by link ${RULES.balanceDeadlineHours} hours before the party`, depositTerms: adultTerms(RULES.adultDeposit),
    booking: 'AIA does not book adult parties, funerals or functions: send an enquiry and tell the customer someone will contact them shortly' },
  sameDayRules: 'An adult party can follow a kids party (2 hour gap). No kids party can be booked after an adult party starts.',
}));

app.get('/api/agent/availability', needAgent, async (req, res) => {
  const type = clean(req.query.type, 20), date = clean(req.query.date, 10), month = clean(req.query.month, 7);
  try {
    if (type === 'kids') {
      if (/^\d{4}-\d{2}$/.test(month)) {
        const from = `${month}-01`, to = addDays(addDays(from, 32).slice(0, 8) + '01', -1);
        const av = await availability(from, to);
        return res.json({ type, month, dates: Object.fromEntries(Object.entries(av).map(([d, st]) => [d, Object.keys(st).length ? 'available' : 'booked'])) });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Give date=YYYY-MM-DD or month=YYYY-MM' });
      if (!bookable(date)) return res.json({ type, date, bookable: false, reason: `Kids parties must be booked ${RULES.minDaysAhead} to ${RULES.maxDaysAhead} days ahead` });
      const st = (await availability(date, date))[date] || {};
      return res.json({ type, date, bookable: true, startTimes: Object.entries(st).map(([h, max]) => ({ start: Number(h), label: fmtHour(Number(h)), maxHours: max })) });
    }
    if (!ADULT_TYPES[type]) return res.status(400).json({ error: 'Unknown type' });
    const today = londonDate(new Date());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today || date > addDays(today, RULES.adultMaxDaysAhead)) return res.status(400).json({ error: 'Choose a date from today up to a year ahead' });
    const events = await liveEvents(iso(addDays(date, -1), 0), iso(addDays(date, 2), 0));
    const st = adultStartsFor(date, events, null, type);
    res.json({ type, date, startTimes: Object.entries(st).map(([h, maxEnd]) => ({ start: Number(h), label: fmtHour(Number(h)), latestFinish: maxEnd, latestFinishLabel: fmtHour(maxEnd) })) });
  } catch (e) { res.status(502).json({ error: 'Could not read the calendar' }); }
});

function agentQuote(b) {
  if (b.type === 'kids') {
    const hours = Number(b.hours), hire = hours * RULES.perHour;
    return { description: `Kids party for ${b.child ? b.child + ', ' : ''}turning ${b.age}, ${fmtDate(b.date)}, ${fmtHour(+b.start)} to ${fmtHour(+b.start + hours)} (${hours} hours), ${b.guests} guests`,
      items: [[`Hire: ${hours} hours x £${RULES.perHour}`, hire]], total: hire, deposit: RULES.deposit, payNow: b.payFull ? hire + RULES.deposit : RULES.deposit, payLater: b.payFull ? 0 : hire };
  }
  const m = { type: b.type, cat: b.cater, soup: b.soup ? '1' : '0', bn: Number(b.buffetFor) || 0, dj: b.dj ? '1' : '0' };
  const pr = adultPrice(m);
  const label = b.type === 'birthday' && b.birthday ? `${ordinal(Number(b.birthday))} birthday party` : ADULT_TYPES[b.type] || 'Party';
  return { description: `${label}, ${b.date ? fmtDate(b.date) : ''}${b.start ? `, ${fmtHour(+b.start)} to ${fmtHour(+b.end)}` : ''}${b.guests ? `, ${b.guests} guests` : ''}. ${cateringLine({ ...m, qd: b.quoteDetails })}${b.dj ? ', DJ' : ''}${b.type !== 'funeral' ? ', door staff' : ''}.`,
    items: pr.items, total: pr.total, minSpend: pr.minSpend, deposit: b.type === 'funeral' ? 0 : RULES.adultDeposit, payNow: b.type === 'funeral' ? 0 : RULES.adultDeposit, payLater: pr.total, quoteNeeded: b.cater === 'quote' };
}
app.post('/api/agent/quote', needAgent, (req, res) => {
  const b = req.body || {};
  if (b.type !== 'kids' && !ADULT_TYPES[b.type]) return res.status(400).json({ error: 'Unknown type' });
  res.json(agentQuote(b));
});

app.post('/api/agent/book', needAgent, (req, res) => {
  const b = req.body || {};
  if (b.agreedTerms !== true) return res.status(400).json({ error: 'The customer must agree to the terms first (agreedTerms: true)' });
  // AIA only books kids parties. Anything else is sent to the bar team as an enquiry (POST /api/agent/enquiry) and the customer is told someone will contact them shortly.
  if (b.type !== 'kids') return res.status(409).json({ error: 'AIA only books kids parties. Send this as an enquiry (/api/agent/enquiry) and tell the customer someone will contact them shortly.' });
  return bookHandler({ ...req, body: { ...b, confirm: true } }, res, { phone: true, src: 'aia', by: 'AIA' });
});

// Anything AIA can't book (adult parties, funerals, functions, questions it can't answer): email the bar team to contact the customer
app.post('/api/agent/enquiry', needAgent, async (req, res) => {
  const b = req.body || {};
  const name = clean(b.name, 80), contact = clean(b.contact, 120), channel = clean(b.channel, 30) || 'Facebook/Instagram';
  if (!name || !contact) return res.status(400).json({ error: 'Give the customer name and a way to contact them (mobile, email or their Facebook/Instagram name)' });
  if (!emailReady()) return res.status(503).json({ error: 'Email not set up' });
  try {
    await sendEmail({ to: ENQUIRY_TO, subject: `Please contact: ${clean(b.what, 60) || 'enquiry'} from ${name} (${channel}, via AIA)`,
      intro: `AIA spoke to this customer on ${channel} and told them someone will contact them shortly. Please get in touch.`,
      rows: [['Name', name], ['Contact', contact], ['Mobile', clean(b.mobile, 30) || '-'], ['Email', clean(b.email, 120) || '-'], ['What they want', clean(b.what, 80) || '-'],
        ['Date', clean(b.date, 40) || '-'], ['Guests', clean(String(b.guests ?? ''), 10) || '-'], ['Details', clean(b.details, 1500) || '-']],
      replyTo: /@/.test(clean(b.email, 120)) ? clean(b.email, 120) : undefined });
    res.json({ ok: true, told: 'Tell the customer someone from The Silverwing Bar will contact them shortly.' });
  } catch (e) { console.error('Agent enquiry error', e.message); res.status(502).json({ error: 'Could not send' }); }
});

app.get('/api/agent/booking/:id', needAgent, async (req, res) => {
  try {
    const e = await calendar.get(clean(req.params.id, 200));
    if (!e || !['kidsparty', 'adultparty'].includes(e.props?.type)) return res.json({ status: 'not_found', note: 'Not paid in time (hold expired) or cancelled' });
    const p = e.props;
    res.json({ status: p.state === 'hold' ? 'awaiting_payment' : 'confirmed', holdUntil: p.exp && p.state === 'hold' ? new Date(Number(p.exp)).toISOString() : null,
      balance: p.bal === 'due' ? { amount: Number(p.total), dueBy: fmtMs(pDeadline(p)), link: p.plu || payLink(e.id) } : null, paidInFull: p.bal === 'paid' });
  } catch (err) { res.status(502).json({ error: 'Could not read the calendar' }); }
});

// ---- Mock checkout page (test mode only) ----
if (MOCK) {
  app.get('/mock-checkout', (req, res) => {
    const s = mockSessions.get(String(req.query.session));
    if (!s) return res.status(404).send('Unknown session');
    res.type('html').send(`<!DOCTYPE html><meta name=viewport content="width=device-width"><title>Test payment</title>
<body style="font:16px system-ui;max-width:480px;margin:40px auto;padding:0 16px">
<h1>Test payment page</h1><p>This stands in for the Stripe card payment page. No money moves.</p>
<p><b>£${s.amount_total / 100} ${s.metadata.kind === 'balance' ? 'hire' : 'deposit'}</b> for ${fmtDate(s.metadata.date)}</p>
<form method=post action="/mock-checkout/pay?session=${s.id}"><button id=pay style="font-size:18px;padding:12px 20px">Pay £${s.amount_total / 100}</button></form>
<p><a id=back href="/api/book/cancel?session=${s.id}">Back to the website</a></p></body>`);
  });
  app.post('/mock-checkout/pay', async (req, res) => {
    const s = mockSessions.get(String(req.query.session));
    if (!s || s.status !== 'open') return res.status(400).send('Session not open');
    s.status = 'complete'; s.payment_status = 'paid'; s.payment_intent = 'pi_mock_' + s.id.slice(5, 13);
    await handlePaymentEvent('checkout.session.completed', s);
    res.redirect(s.success || `/booking-confirmed.html?session=${s.id}`);
  });
  app.post('/mock-checkout/expire', async (req, res) => {
    const s = mockSessions.get(String(req.query.session));
    if (s && s.status === 'open') { s.status = 'expired'; await handlePaymentEvent('checkout.session.expired', s); }
    res.json({ ok: true });
  });
  app.get('/mock/events', (req, res) => res.json([...calendar.store.values()]));
  app.get('/mock/emails', (req, res) => res.json(mockEmails));
  app.post('/mock/tick', express.json(), async (req, res) => { mockNow = new Date(req.body.now).getTime(); await checkParties(mockNow); res.json({ ok: true }); });
  app.post('/mock/sweep', express.json(), async (req, res) => { await sweepHolds(new Date(req.body.now).getTime()); res.json({ ok: true }); });
  app.get('/mock-link', (req, res) => {
    const l = mockLinks.get(String(req.query.id));
    if (!l || !l.active || l.used) return res.status(410).send('<h1>This link is no longer active</h1>');
    res.type('html').send(`<!DOCTYPE html><title>Stripe payment link (test)</title><body style="font:16px system-ui;max-width:480px;margin:40px auto"><h1>Test Stripe payment link</h1><p><b>£${l.total} hire</b></p><form method=post action="/mock-link/pay?id=${l.id}"><button id=pay>Pay £${l.total}</button></form></body>`);
  });
  app.post('/mock-link/pay', async (req, res) => {
    const l = mockLinks.get(String(req.query.id));
    if (!l || !l.active || l.used) return res.status(410).send('Link no longer active');
    l.used = true;
    await handlePaymentEvent('checkout.session.completed', { id: 'cs_link_' + l.id, payment_status: 'paid', payment_intent: 'pi_link_' + l.id, amount_total: l.total * 100, metadata: l.meta });
    res.redirect(payLink(l.meta.eventId) + '&paid=1');
  });
  app.get('/mock/links', (req, res) => res.json([...mockLinks.values()]));
  app.get('/mock/paylink', (req, res) => res.json({ url: payLink(String(req.query.id)) }));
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
    if (s.metadata?.kind === 'adult') {
      const e = await calendar.get(s.metadata.eventId).catch(() => null), p = e?.props;
      if (!p) return res.status(404).json({ error: 'Booking not found' });
      return res.json({ adult: true, label: p.label, date: fmtDate(p.date), time: `${fmtHour(+p.start)} to ${fmtHour(+p.end)}`, guests: p.guests, deposit: Number(p.dep),
        buffet: p.cat === '1' ? 'Buffet catered by The Silverwing Bar' : `Minimum spend of £${RULES.adultMinSpend} at the bar`, refundAfterHours: RULES.refundAfterHours, email: p.email });
    }
    const m = s.metadata, start = Number(m.start), hours = Number(m.hours);
    const ev = m.eventId ? await calendar.get(m.eventId).catch(() => null) : null;
    res.json({ date: fmtDate(m.date), time: `${fmtHour(start)} to ${fmtHour(start + hours)}`, hours, child: m.child, guests: m.guests, deposit: RULES.deposit, total: Number(m.total), full: m.full === '1', deadline: fmtDeadline(m.date, start), refundAfterHours: RULES.refundAfterHours, payLink: ev ? (ev.props?.plu || payLink(m.eventId)) : null, email: s.customer_email || s.customer_details?.email });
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
  if (!MOCK) setInterval(() => sweepHolds().catch(() => {}), 30000);
  if (!MOCK) { setTimeout(() => checkParties().catch(e => console.error('Party check', e.message)), 60000); setInterval(() => checkParties().catch(e => console.error('Party check', e.message)), 30 * 60000); }
}
export { app, availability, calendar, iso, addDays, todayLondon };
