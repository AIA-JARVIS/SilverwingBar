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
const [d1, d2, d3, d4] = dates; const d5 = dates[4] || '2027-01-20';
log('Free dates:', dates.slice(0, 4).join(', '));

const post = (p, body) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
// 2. Book and pay
await pg.click(`[data-d="${d1}"]`); await pg.click('#kStarts [data-s="12"]'); await pg.click('#kHours [data-h="2"]');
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

// 3. Same day stays open for another party, 2 hours after the first finishes (12-2pm party -> next from 4pm)
await openBooking();
check(!!(await pg.$(`[data-d="${d1}"]`)), 'Day with one party still has room for another');
await pg.click(`[data-d="${d1}"]`);
const s1 = await pg.$$eval('#kStarts [data-s]:not([disabled])', els => els.map(e => e.dataset.s));
check(s1.join() === '16', 'Only 4pm is offered after a 12-2pm party (2 hour gap)');
const sp = await post('/api/book', { date: d1, start: 15, hours: 2, firstName: 'A', lastName: 'Early', email: 'a@b.co', mobile: '07700900123', age: 8, guests: 5, confirm: true });
check(sp.status === 409, 'A party starting only 1 hour after another finishes is refused');
const sq = await post('/api/book', { date: d1, start: 16, hours: 2, firstName: 'A', lastName: 'Second', email: 'a@b.co', mobile: '07700900123', age: 8, guests: 5, confirm: true });
check(sq.status === 200, 'A second party at 4pm on the same day is accepted');
await openBooking();
check(!(await pg.$(`[data-d="${d1}"]`)), 'Once the day is full it shows as booked');

// 4. Other events block the whole day; a hand-added "kids party" only blocks its hours plus the gap
await fetch(B + '/mock/other', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ start: `${d2}T19:00:00Z`, end: `${d2}T22:00:00Z` }) });
const next = new Date(d3 + 'T12:00:00Z'); next.setUTCDate(next.getUTCDate() + 1);
await fetch(B + '/mock/other', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ start: d3, end: next.toISOString().slice(0, 10), allDay: true }) });
await fetch(B + '/mock/other', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ start: `${d4}T12:00:00Z`, end: `${d4}T14:00:00Z`, summary: 'Brown Kids Party' }) });
await openBooking();
check(!(await pg.$(`[data-d="${d2}"]`)), 'An evening event blocks the whole day');
check(!(await pg.$(`[data-d="${d3}"]`)), 'An all-day event blocks the day');
check(!!(await pg.$(`[data-d="${d4}"]`)), 'A hand-added kids party leaves the rest of the day free');
await pg.click(`[data-d="${d4}"]`);
check((await pg.$$eval('#kStarts [data-s]:not([disabled])', els => els.map(e => e.dataset.s))).join() === '16', 'Hand-added 12-2pm kids party leaves 4pm free');
await openBooking();

// 5. Abandoned payment frees the date
await pg.click(`[data-d="${d4}"]`); await pg.click('#kStarts [data-s="16"]'); await pg.click('#kHours [data-h="2"]');
await fillKids('Leah', 'Jones'); await pg.check('#k-confirm'); await pg.click('#kPay'); await pg.waitForURL(/mock-checkout/);
await pg.click('#back'); await pg.waitForURL(/#kids-parties/);
check(!(await events()).some(e => e.summary.includes('Jones')), 'Going back from payment frees the date');

// 6. Server rules
const ok = { date: d5, start: 12, hours: 2, firstName: 'A', lastName: 'B', email: 'a@b.co', mobile: '07700900123', age: 8, guests: 5, confirm: true };
let r = await post('/api/book', { ...ok, age: 13 });
check(r.status === 400 && (await r.json()).error.includes('12th'), 'Age 13 is refused');
r = await post('/api/book', { ...ok, lastName: '' });
check(r.status === 400, 'Missing last name is refused');
const both = await Promise.all([post('/api/book', ok), post('/api/book', ok)]);
check(both.map(x => x.status).sort().join() === '200,409', 'Two people booking the same time at once: only one gets it');
r = await post('/api/book', { ...ok, start: 14 });
check(r.status === 409, 'Starting right when another party finishes is refused (needs the 2 hour gap)');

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

// 10. Payments: customer confirmation, paying the hire, reminders, deadline and deposit refund reminder
const smith = (await events()).find(e => e.summary === 'Smith Kids party - DEPOSIT PAID');
const cust = (await emails()).find(m => m.subject.startsWith('Your kids party is booked') && m.to.includes('sarah@example.com'));
check(cust && /Hire to pay: £80/.test(cust.text) && /mock-link\?id=plink_/.test(cust.text) && /refunded 24 hours after/.test(cust.text) && /cancelled and the deposit is kept/.test(cust.text), 'Customer emailed: £80 hire for 2 hours, Stripe payment link, deadline and deposit terms');
const stripeLink = cust.text.match(/http\S*mock-link\?id=\S+/)[0];
const link = (await get('/mock/paylink?id=' + smith.id)).url;
await pg.goto(link); await pg.waitForSelector('#pay:visible');
check((await pg.textContent('#sum')).includes('£80') && (await pg.textContent('#msg')).includes('48') === false && (await pg.textContent('#msg')).includes('must be paid by'), 'Pay page shows £80 and the deadline');
r = await fetch(B + '/api/balance?b=' + smith.id + '&t=00000000000000000000000000000000');
check(r.status === 404, 'Pay page refuses a wrong link');
await pg.goto(stripeLink);
check((await pg.textContent('body')).includes('£80 hire'), 'Stripe payment link charges the £80 hire');
await pg.click('#pay'); await pg.waitForURL(/pay-balance/); await pg.waitForFunction(() => document.querySelector('#h').textContent.includes('Thank you'));
check((await events()).some(e => e.id === smith.id && e.summary === 'Smith Kids party - PAID IN FULL'), 'After paying the hire the calendar shows "Smith Kids party - PAID IN FULL"');
check((await emails()).some(m => m.subject.startsWith('Kids party hire paid: Smith')) && (await emails()).some(m => m.subject.startsWith('Party hire paid') && m.to.includes('sarah@example.com')), 'Hire paid: bar and customer both emailed');
check((await fetch(stripeLink)).status === 410, 'Stripe link stops working once paid');

// Pay in full from the start
await openBooking();
await pg.click(`[data-d="${d4}"]`); await pg.click('#kStarts [data-s="16"]'); await pg.click('#kHours [data-h="2"]');
check((await pg.textContent('#kPayFull')).includes('£130'), '"Pay in full now" button shows £130 (£80 hire + £50 deposit)');
await fillKids('Mia', 'Patel'); await pg.check('#k-confirm'); await pg.click('#kPayFull'); await pg.waitForURL(/mock-checkout/);
check((await pg.textContent('body')).includes('£130'), 'Stripe page charges £130');
await pg.click('#pay'); await pg.waitForURL(/booking-confirmed/); await pg.waitForSelector('#sum:not([hidden])');
check((await events()).some(e => e.summary === 'Patel Kids party - PAID IN FULL'), 'Paid in full booking shows "Patel Kids party - PAID IN FULL"');
check((await pg.textContent('#sum')).includes('Paid in full'), 'Confirmation page says paid in full');

// Deposit-only booking to test reminders
await openBooking();
const d6 = (await pg.$$eval('#kGrid .day7.ok', els => els.map(e => e.dataset.d))).find(x => ![d1, d4, d5].includes(x) && x > new Date(new Date(d1).getTime() + 8 * 86400000).toISOString().slice(0, 10));
await pg.click(`[data-d="${d6}"]`); await pg.click('#kStarts [data-s="14"]'); await pg.click('#kHours [data-h="3"]');
await fillKids('Zoe', 'Grant'); await pg.check('#k-confirm'); await pg.click('#kPay'); await pg.waitForURL(/mock-checkout/);
await pg.click('#pay'); await pg.waitForURL(/booking-confirmed/); await pg.waitForSelector('#terms:not([hidden])');
check((await pg.textContent('#sum')).includes('£120') && (await pg.textContent('#terms')).includes('must be paid by'), 'Confirmation page shows £120 hire for 3 hours and the deadline');
const tick = now => post('/mock/tick', { now });
const zoeMails = async () => (await emails()).filter(m => m.to.includes('zoe@example.com'));
const partyStart = new Date(`${d6}T14:00:00Z`).getTime(); // winter: UK time = UTC
const smithEnd = new Date(`${d1}T14:00:00Z`).getTime();
await tick(new Date(smithEnd + 20 * 3600000).toISOString());
check(!(await emails()).some(m => m.subject.startsWith('Deposit refund due: Smith')), 'No refund reminder before 24 hours');
await tick(new Date(smithEnd + 25 * 3600000).toISOString());
check((await emails()).some(m => m.subject.startsWith('Deposit refund due: Smith')), 'Bar reminded to refund the deposit 24 hours after the party');
await tick(new Date(partyStart - 10 * 86400000).toISOString());
check(!(await zoeMails()).some(m => /Please pay/.test(m.subject)), 'No reminder before the party week');
await tick(new Date(partyStart - 90 * 3600000).toISOString());
check((await zoeMails()).some(m => /^Please pay your party hire/.test(m.subject) && /£120/.test(m.text) && /mock-link\?id=/.test(m.text)), 'Reminder email with payment link sent in the party week');
await tick(new Date(partyStart - 90 * 3600000).toISOString());
check((await zoeMails()).filter(m => /^Please pay/.test(m.subject)).length === 1, 'Reminder is only sent once');
await tick(new Date(partyStart - 50 * 3600000).toISOString());
check((await zoeMails()).some(m => /^Final reminder/.test(m.subject)), 'Final reminder sent the day before the deadline');
await tick(new Date(partyStart - 47 * 3600000).toISOString());
check((await events()).some(e => e.summary === 'Grant Kids party - HIRE NOT PAID') && (await emails()).some(m => m.subject.startsWith('Hire NOT paid: Grant')), 'Unpaid at the deadline: calendar flagged and bar emailed');
const zoe = (await events()).find(e => e.summary.startsWith('Grant'));
const zl = (await get('/mock/paylink?id=' + zoe.id)).url;
r = await post('/api/balance/pay', { b: zoe.id, t: new URL(zl).searchParams.get('t') });
check(r.status === 409, 'Hire can no longer be paid after the deadline');
check((await get('/mock/links')).find(l => l.meta.eventId === zoe.id)?.active === false, 'Stripe link is switched off at the deadline');

// 9. Phone layout
await pg.setViewportSize({ width: 390, height: 900 }); await openBooking();
await pg.locator('#kbox').screenshot({ path: '/tmp/k-phone.png' });
await pg.setViewportSize({ width: 1200, height: 1000 }); await openBooking();
await pg.locator('#kbox').screenshot({ path: '/tmp/k-desk.png' });
check(errs.length === 0, 'No page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
