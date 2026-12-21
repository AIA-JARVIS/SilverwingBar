// End-to-end test of booking and enquiries in TEST MODE (pretend calendar, payments and email)
// Run: MOCK=1 PORT=3456 SITE_URL=http://localhost:3456 node server.js   then   node test.js
import { chromium } from 'playwright';
const B = 'http://localhost:3456';
const log = (...a) => console.log(...a);
const get = async p => (await fetch(B + p)).json();
const events = () => get('/mock/events');
const emails = () => get('/mock/emails');
let failures = 0;
const check = (ok, msg) => { log(ok ? 'PASS' : 'FAIL', msg); if (!ok) failures++; };

const b = await chromium.launch();
const pg = await b.newPage({ viewport: { width: 1200, height: 1000 } });
const errs = []; pg.on('pageerror', e => errs.push(e.message));
let visit = 0;
const openBooking = async () => { await pg.goto(`${B}/?v=${++visit}#kids-parties`); await pg.waitForSelector('#kGrid .day7.ok'); }; // new address each time so the page really reloads
const fillKids = async (first, last, age = '6') => {
  await pg.fill('#k-first', first); await pg.fill('#k-last', last); await pg.fill('#k-email', `${first.toLowerCase()}@example.com`);
  await pg.fill('#k-mobile', '07700 900123'); await pg.fill('#k-child', 'Ava'); await pg.selectOption('#k-age', age); await pg.fill('#k-guests', '20');
};

// 1. Warning notice and choice are shown
await openBooking();
check((await pg.textContent('.warn')).includes('up to the 12th birthday'), 'Warning notice about 12th birthdays is shown');
check(!(await pg.isVisible('#kForm')) && !(await pg.isVisible('#eForm')), 'Forms stay hidden until a date and time are picked');
const dates = await pg.$$eval('#kGrid .day7.ok', els => els.map(e => e.dataset.d));
const [d1, d2, d3, d4] = dates;
log('Free dates:', dates.slice(0, 4).join(', '));

// 2. Book and pay
await pg.click(`[data-d="${d1}"]`); await pg.click('#kStarts [data-s="13"]'); await pg.click('#kHours [data-h="3"]');
await fillKids('Sarah', 'smith');
await pg.click('#kPay'); await pg.waitForTimeout(300);
check((await pg.textContent('#kErr')).includes('tick the box'), 'Cannot pay without ticking the kids party box');
await pg.check('#k-confirm'); await pg.click('#kPay'); await pg.waitForURL(/mock-checkout/);
check((await events()).some(e => e.summary === 'HOLD - Smith Kids party - awaiting deposit'), 'Date held as "HOLD - Smith Kids party - awaiting deposit"');
await pg.click('#pay'); await pg.waitForURL(/booking-confirmed/); await pg.waitForSelector('#sum:not([hidden])');
check((await events()).some(e => e.summary === 'Smith Kids party - DEPOSIT PAID'), 'Calendar shows "Smith Kids party - DEPOSIT PAID"');
const mail = (await emails()).find(m => m.subject.startsWith('Kids party booked'));
check(mail && mail.to.includes('Lisa.coleman1973@yahoo.co.uk') && mail.to.includes('Silverwingbar@tiscali.co.uk'), 'Confirmation email sent to Lisa and the bar');
check(mail && /Mobile: 07700 900123/.test(mail.text) && /Email: sarah@example.com/.test(mail.text) && /turning 6/.test(mail.text), 'Email includes mobile, email and age');
log('   Email subject:', mail?.subject);

// 3. That whole day is now blocked
await openBooking();
check(!(await pg.$(`[data-d="${d1}"]`)), 'Booked day is blocked');

// 4. Any other event in the calendar blocks the whole day (timed and all-day)
await fetch(B + '/mock/other', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ start: `${d2}T19:00:00Z`, end: `${d2}T22:00:00Z` }) });
const next = new Date(d3 + 'T12:00:00Z'); next.setUTCDate(next.getUTCDate() + 1);
await fetch(B + '/mock/other', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ start: d3, end: next.toISOString().slice(0, 10), allDay: true }) });
await openBooking();
check(!(await pg.$(`[data-d="${d2}"]`)), 'An evening event blocks the whole day');
check(!(await pg.$(`[data-d="${d3}"]`)), 'An all-day event blocks the day');
check(!!(await pg.$(`[data-d="${d4}"]`)), 'Other days stay free');

// 5. Abandoned payment frees the date
await pg.click(`[data-d="${d4}"]`); await pg.click('#kStarts [data-s="12"]'); await pg.click('#kHours [data-h="2"]');
await fillKids('Leah', 'Jones'); await pg.check('#k-confirm'); await pg.click('#kPay'); await pg.waitForURL(/mock-checkout/);
await pg.click('#back'); await pg.waitForURL(/#kids-parties/);
check(!(await events()).some(e => e.summary.includes('Jones')), 'Going back from payment frees the date');

// 6. Server rules
const post = (p, body) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const ok = { date: d4, start: 14, hours: 2, firstName: 'A', lastName: 'B', email: 'a@b.co', mobile: '07700900123', age: 8, guests: 5, confirm: true };
let r = await post('/api/book', { ...ok, age: 13 });
check(r.status === 400 && (await r.json()).error.includes('12th'), 'Age 13 is refused');
r = await post('/api/book', { ...ok, lastName: '' });
check(r.status === 400, 'Missing last name is refused');
const both = await Promise.all([post('/api/book', ok), post('/api/book', ok)]);
check(both.map(x => x.status).sort().join() === '200,409', 'Two people booking the same day at once: only one gets it');

// 7. "Something else" sends an enquiry instead of taking a deposit
await openBooking();
await pg.click('#cOther');
check(await pg.isVisible('#eForm') && !(await pg.isVisible('#kLive')), '"Something else" swaps the calendar for an enquiry form');
await pg.fill('#e-first', 'Tom'); await pg.fill('#e-last', 'Brown'); await pg.fill('#e-email', 'tom@example.com'); await pg.fill('#e-mobile', '07700 900999');
await pg.fill('#e-type', '40th birthday'); await pg.fill('#e-guests', '60'); await pg.click('#eSend'); await pg.waitForTimeout(500);
check((await pg.textContent('#eErr')).includes('has been sent'), 'Enquiry shows as sent');
const enq = (await emails()).find(m => m.subject.startsWith('Booking enquiry'));
check(enq && enq.to.join() === 'Silverwingbar@tiscali.co.uk' && enq.replyTo === 'tom@example.com' && /40th birthday/.test(enq.text), 'Enquiry emailed to the bar, reply goes to the customer');
r = await post('/api/enquiry', { firstName: 'Bot', email: 'x@y.z', website: 'spam' });
check(r.ok && (await emails()).filter(m => m.subject.includes('Bot')).length === 0, 'Robot spam is quietly ignored');

// 8. Function suite enquiry form now emails the bar
await pg.fill('#f-name', 'Jo Bloggs'); await pg.fill('#f-phone', '07700 900555'); await pg.fill('#f-date', '2027-05-01');
await pg.click('#enq button[type=submit]'); await pg.waitForTimeout(500);
check((await pg.textContent('#done')).includes('has been sent'), 'Function suite enquiry shows as sent');
check((await emails()).some(m => m.subject.startsWith('Function suite enquiry: Jo Bloggs')), 'Function suite enquiry emailed to the bar');

// 9. Phone layout
await pg.setViewportSize({ width: 390, height: 900 }); await openBooking();
await pg.locator('#kbox').screenshot({ path: '/tmp/k-phone.png' });
await pg.setViewportSize({ width: 1200, height: 1000 }); await openBooking();
await pg.locator('#kbox').screenshot({ path: '/tmp/k-desk.png' });
check(errs.length === 0, 'No page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
