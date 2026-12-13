// End-to-end test of the kids party booking in TEST MODE (pretend calendar and payments)
import { chromium } from 'playwright';
const B = 'http://localhost:3456';
const log = (...a) => console.log(...a);
const events = async () => (await fetch(B + '/mock/events')).json();
const b = await chromium.launch();
const pg = await b.newPage({ viewport: { width: 1200, height: 1000 } });
const errs = []; pg.on('pageerror', e => errs.push(e.message));
await pg.goto(B + '/#kids-parties'); await pg.waitForSelector('#kGrid .day7.ok');
const first = await pg.$eval('#kGrid .day7.ok', e => e.dataset.d); log('First free date:', first);

// 1. Book and pay
await pg.click(`[data-d="${first}"]`); await pg.click('#kStarts [data-s="13"]'); await pg.click('#kHours [data-h="3"]');
log('Summary:', (await pg.textContent('#kSum')).replace(/\s+/g, ' '));
await pg.locator('#kbox').screenshot({ path: '/tmp/k1.png' });
await pg.fill('#k-name', 'Test Parent'); await pg.fill('#k-phone', '07700 900123'); await pg.fill('#k-email', 'test@example.com');
await pg.fill('#k-child', 'Ava'); await pg.fill('#k-age', '6'); await pg.fill('#k-guests', '20');
await pg.click('#kPay'); await pg.waitForTimeout(400);
log('Without tick box:', await pg.textContent('#kErr'));
await pg.check('#k-confirm'); await pg.click('#kPay'); await pg.waitForURL(/mock-checkout/);
log('Held in calendar:', (await events()).map(e => e.summary));
await pg.click('#pay'); await pg.waitForURL(/booking-confirmed/); await pg.waitForSelector('#sum:not([hidden])');
log('Confirmation:', (await pg.textContent('#sum')).replace(/\s+/g, ' '));
await pg.screenshot({ path: '/tmp/k2.png' });
log('After payment:', (await events()).map(e => e.summary));

// 2. Same date now shows as booked
await pg.goto(B + '/#kids-parties'); await pg.waitForSelector('#kGrid .day7.ok');
log('Date now bookable?', await pg.$(`[data-d="${first}"]`) !== null);

// 3. Abandon payment: date held then freed
const second = await pg.$eval('#kGrid .day7.ok', e => e.dataset.d);
await pg.click(`[data-d="${second}"]`); await pg.click('#kStarts [data-s="12"]'); await pg.click('#kHours [data-h="2"]');
await pg.fill('#k-name', 'Leaver'); await pg.fill('#k-phone', '07700 900456'); await pg.fill('#k-email', 'l@example.com'); await pg.fill('#k-guests', '10'); await pg.check('#k-confirm');
await pg.click('#kPay'); await pg.waitForURL(/mock-checkout/);
log('Second held:', (await events()).length, 'events');
await pg.click('#back'); await pg.waitForURL(/#kids-parties/);
log('After going back:', (await events()).map(e => e.summary));

// 4. Two people grab the same slot at the same moment
const body = d => JSON.stringify({ date: d, start: 14, hours: 2, name: 'R', phone: '1', email: 'r@x.co', guests: 5, confirm: true });
const rs = await Promise.all([1, 2].map(() => fetch(B + '/api/book', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body(second) })));
log('Simultaneous bookings:', rs.map(r => r.status), '-> holds on that day:', (await events()).filter(e => e.start.startsWith(second)).length);

// 5. Rules enforced on the server
const bad = await fetch(B + '/api/book', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: first.replace(/..$/, '01'), start: 17, hours: 4, name: 'x', phone: '1', email: 'a@b.co', guests: 5, confirm: true }) });
log('Bad booking rejected:', bad.status, (await bad.json()).error);

// 6. Phone layout
await pg.setViewportSize({ width: 390, height: 900 }); await pg.goto(B + '/#kids-parties'); await pg.waitForSelector('#kGrid .day7.ok');
const d3 = await pg.$eval('#kGrid .day7.ok', e => e.dataset.d); await pg.click(`[data-d="${d3}"]`); await pg.click('#kStarts [data-s="12"]'); await pg.click('#kHours [data-h="4"]');
await pg.locator('#kbox').screenshot({ path: '/tmp/k3.png' });
log('Page errors:', errs);
await b.close();
