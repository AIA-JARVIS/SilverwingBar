// Staff dashboard test in TEST MODE. Run: MOCK=1 PORT=3457 SITE_URL=http://localhost:3457 node server.js   then   node test-admin.js
import { chromium } from 'playwright';
const B = 'http://localhost:3457';
let failures = 0;
const check = (ok, msg) => { console.log(ok ? 'PASS' : 'FAIL', msg); if (!ok) failures++; };
const get = async p => (await fetch(B + p)).json();
const events = () => get('/mock/events'), emails = () => get('/mock/emails');

let r = await fetch(B + '/api/admin/bookings');
check(r.status === 401, 'Bookings list is locked without logging in');
r = await fetch(B + '/api/admin/book', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
check(r.status === 401, 'Phone booking is locked without logging in');

const b = await chromium.launch();
const pg = await b.newPage({ viewport: { width: 390, height: 860 }, isMobile: true, hasTouch: true });
const errs = []; pg.on('pageerror', e => errs.push(e.message)); pg.on('dialog', d => d.accept());
await pg.goto(B + '/admin.html');
await pg.fill('#pw', 'wrong'); await pg.click('#loginForm button'); await pg.waitForSelector('#loginErr:not([hidden])');
check((await pg.textContent('#loginErr')).includes('Wrong'), 'Wrong password is refused');
await pg.fill('#pw', 'test'); await pg.click('#loginForm button'); await pg.waitForSelector('#app:not([hidden])');
check(true, 'Logs in with the password');
await pg.screenshot({ path: '/tmp/admin-empty.png' });

// Phone booking
await pg.click('#tabNew'); await pg.waitForFunction(() => document.querySelector('#nDate').min);
const min = await pg.$eval('#nDate', e => e.min);
// find a free date from the availability API
const month = min.slice(0, 7);
const av = (await get('/api/availability?month=' + month)).dates;
const day = Object.keys(av).find(d => d >= min && av[d][12] >= 3);
await pg.fill('#nDate', day); await pg.dispatchEvent('#nDate', 'change');
await pg.waitForSelector('#nStarts [data-s="12"]:not([disabled])');
await pg.click('#nStarts [data-s="12"]'); await pg.click('#nHours [data-h="3"]');
check((await pg.textContent('#nFull')).includes('£170'), 'Full payment button shows £170 for 3 hours (£120 + £50)');
await pg.fill('#n-first', 'Kelly'); await pg.fill('#n-last', 'Reid'); await pg.fill('#n-email', 'kelly@example.com'); await pg.fill('#n-mobile', '07700 900456');
await pg.fill('#n-child', 'Ruby'); await pg.selectOption('#n-age', '7'); await pg.fill('#n-guests', '25'); await pg.fill('#n-by', 'Lee'); await pg.fill('#n-notes', 'Nut allergy');
await pg.screenshot({ path: '/tmp/admin-form.png', fullPage: true });
await pg.click('#nDep'); await pg.waitForSelector('#nDone:not([hidden])');
check((await pg.textContent('#nDoneMsg')).includes('kelly@example.com'), 'Screen confirms the payment link was emailed');
check((await pg.getAttribute('#waLink', 'href')).startsWith('https://wa.me/447700900456'), 'WhatsApp button goes to the customer\'s number');
await pg.screenshot({ path: '/tmp/admin-done.png', fullPage: true });
let ev = (await events()).find(e => e.summary === 'HOLD - Reid Kids party - phone booking, awaiting payment');
check(!!ev, 'Calendar holds the time as "HOLD - Reid Kids party - phone booking, awaiting payment"');
const linkMail = (await emails()).find(m => m.subject.startsWith('Pay to secure your kids party') && m.to.includes('kelly@example.com'));
check(linkMail && /£50 returnable deposit/.test(linkMail.text) && /mock-checkout/.test(linkMail.text), 'Customer emailed a payment link for the £50 deposit');
check(/taken by Lee/.test(ev.description), 'Calendar notes who took the booking');
const avNow = (await get('/api/availability?month=' + month)).dates[day];
check(!(avNow[12] >= 2), 'Held time is no longer offered on the website');
// pay it
const sess = linkMail.text.match(/session=(mock_[\w-]+)/)[1];
await fetch(B + '/mock-checkout/pay?session=' + sess, { method: 'POST', redirect: 'manual' });
ev = (await events()).find(e => e.id === ev.id);
check(ev.summary === 'Reid Kids party - DEPOSIT PAID' && ev.props.src === 'phone', 'Once paid it becomes "Reid Kids party - DEPOSIT PAID" in the calendar');
check((await emails()).some(m => m.subject.startsWith('Your kids party is booked') && m.to.includes('kelly@example.com')), 'Customer gets the normal booking confirmation');

// Dashboard list
await pg.click('#tabList'); await pg.waitForSelector('.bk');
const cardText = await pg.textContent('#list');
check(/Kelly Reid/.test(cardText) && /Deposit paid/.test(cardText) && /Phone booking/.test(cardText) && /Ruby \(turning 7\)/.test(cardText) && /Nut allergy/.test(cardText), 'Dashboard lists the booking with status, child, notes and source');
check((await pg.textContent('#sDue')) === '£120', 'Dashboard shows £120 hire still to pay');
await pg.screenshot({ path: '/tmp/admin-list.png', fullPage: true });
await pg.click('[data-a="resendLink"]'); await pg.waitForTimeout(500);
check((await emails()).filter(m => /^Pay your party hire/.test(m.subject) && m.to.includes('kelly@example.com')).length === 1, 'Resend pay link emails the customer');
await pg.click('[data-a="hirePaidAtBar"]'); await pg.waitForFunction(() => /Paid in full/.test(document.querySelector('#list').textContent));
ev = (await events()).find(e => e.id === ev.id);
check(ev.summary === 'Reid Kids party - PAID IN FULL' && ev.props.bal === 'paid', '"Hire paid at the bar" marks it PAID IN FULL in the calendar');
check((await get('/mock/links')).find(l => l.meta.eventId === ev.id)?.active === false, 'Its Stripe link is switched off');

// After the party: refund due
const end = new Date(`${day}T15:00:00Z`).getTime() + 25 * 3600000;
await fetch(B + '/mock/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ now: new Date(end).toISOString() }) });
await pg.click('[data-f="action"]'); await pg.click('#refresh'); await pg.waitForSelector('[data-a="depositRefunded"]');
check(/Deposit refund due/.test(await pg.textContent('#list')), 'Needs action shows the deposit refund due');
await pg.click('[data-a="depositRefunded"]'); await pg.waitForFunction(() => !document.querySelector('[data-a="depositRefunded"]'));
check((await events()).find(e => e.id === ev.id).props.refunded === '1', 'Deposit marked as refunded');

// Cancel an awaiting phone booking
await fetch(B + '/mock/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ now: new Date().toISOString() }) });
await pg.click('#tabNew');
const day2 = Object.keys(av).find(d => d > day && av[d][14] >= 2);
await pg.fill('#nDate', day2); await pg.dispatchEvent('#nDate', 'change'); await pg.waitForSelector('#nStarts [data-s="14"]:not([disabled])');
await pg.click('#nStarts [data-s="14"]'); await pg.click('#nHours [data-h="2"]');
await pg.fill('#n-first', 'Dan'); await pg.fill('#n-last', 'Ford'); await pg.fill('#n-email', 'dan@example.com'); await pg.fill('#n-mobile', '07700 900789');
await pg.selectOption('#n-age', '4'); await pg.fill('#n-guests', '10');
await pg.click('#nFull'); await pg.waitForSelector('#nDone:not([hidden])');
check((await emails()).some(m => m.subject.startsWith('Pay to secure') && m.to.includes('dan@example.com') && /£130/.test(m.text)), 'Full payment phone booking emails a £130 link');
await pg.click('#tabList'); await pg.click('[data-f="awaiting"]'); await pg.waitForSelector('[data-a="cancel"]');
await pg.click('[data-a="cancel"]'); await pg.waitForTimeout(600);
check(!(await events()).some(e => (e.summary || '').includes('Ford')), 'Cancelling removes it from the calendar');

// ---- Adult parties ----
const post = (path, body) => pg.evaluate(async ([path, body]) => { const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json() }; }, [path, body]);
const aget = path => pg.evaluate(async path => (await fetch(path)).json(), path);
// Day with Kelly's kids party 12-3pm: adult can only start from 5pm (2 hour gap)
let aav = await aget('/api/admin/adult-availability?date=' + day);
check(Math.min(...Object.keys(aav.starts).map(Number)) === 17, 'After a 12-3pm kids party, an adult party can start from 5pm');
// Book an adult birthday through the screen
await pg.click('#tabNew'); await pg.click('[data-m="adult"]');
await pg.selectOption('#a-type', 'birthday');
await pg.fill('#a-date', day); await pg.dispatchEvent('#a-date', 'change'); await pg.waitForSelector('#aStarts [data-s="19"]:not([disabled])');
check(await pg.$eval('#aStarts [data-s="16"]', b => b.disabled), '4pm is not offered (too close to the kids party)');
await pg.click('#aStarts [data-s="19"]'); await pg.click('#aEnds [data-h="23"]');
await pg.fill('#a-first', 'Gary'); await pg.fill('#a-last', 'Taylor'); await pg.fill('#a-email', 'gary@example.com'); await pg.fill('#a-mobile', '07700 900321'); await pg.fill('#a-guests', '60'); await pg.fill('#a-by', 'Lisa');
check((await pg.textContent('#aSum')).includes('£500') && (await pg.textContent('#aBook')).includes('£200'), 'Summary shows £500 minimum spend and £200 deposit');
await pg.screenshot({ path: '/tmp/admin-adult.png', fullPage: true });
await pg.click('#aBook'); await pg.waitForSelector('#nDone:not([hidden])');
let gary = (await events()).find(e => (e.summary || '').includes('Taylor'));
check(gary && gary.summary === 'HOLD - Taylor Adult birthday party - awaiting deposit', 'Calendar holds it: "HOLD - Taylor Adult birthday party - awaiting deposit"');
const gm = (await emails()).find(m => m.to.includes('gary@example.com') && /Pay your deposit/.test(m.subject));
check(gm && /£200/.test(gm.text) && /Minimum spend of £500/.test(gm.text) && /refunded 24 hours/.test(gm.text), 'Customer emailed the £200 deposit link with minimum spend and refund terms');
await fetch(B + '/mock-checkout/pay?session=' + gm.text.match(/session=(mock_[\w-]+)/)[1], { method: 'POST', redirect: 'manual' });
gary = (await events()).find(e => e.id === gary.id);
check(gary.summary === 'Taylor Adult birthday party - DEPOSIT PAID', 'Once paid: "Taylor Adult birthday party - DEPOSIT PAID"');
check((await emails()).some(m => m.to.includes('gary@example.com') && /Your booking is confirmed/.test(m.subject)) && (await emails()).some(m => /Birthday party booked: Taylor/.test(m.subject)), 'Customer and bar both get confirmations');
r = await fetch(B + '/api/booking?session=' + gm.text.match(/session=(mock_[\w-]+)/)[1]);
check((await r.json()).adult === true, 'Confirmation page knows it is an adult booking');
// Funeral: straight into the calendar, no deposit; kids can go before it but not after
const day3 = Object.keys(av).find(d => d > day2 && av[d][9] >= 4 && av[d][16] >= 2);
r = await post('/api/admin/book-adult', { type: 'funeral', catering: true, date: day3, start: 15, end: 18, firstName: 'Ann', lastName: 'Morgan', email: '', mobile: '07700 900654', guests: 40 });
check(r.status === 200 && r.j.booked, 'Funeral booked with no deposit');
check((await events()).some(e => e.summary === 'Morgan Funeral - BOOKED'), 'Funeral goes straight in the calendar: "Morgan Funeral - BOOKED"');
const kd = (await get('/api/availability?month=' + day3.slice(0, 7))).dates[day3];
check(Object.keys(kd).join() === '9,10,11' && kd[9] === 4 && kd[11] === 2, 'Website: kids parties only before the funeral (must finish by 1pm), none after');
aav = await aget('/api/admin/adult-availability?date=' + day3);
check(aav.starts[12] === 13 && !aav.starts[14] && aav.starts[20] >= 23 && !aav.starts[19], 'Another adult party fits before (ending 1pm) or after (from 8pm) with the 2 hour gap');
r = await post('/api/admin/book-adult', { type: 'work', catering: false, date: day3, start: 16, end: 20, firstName: 'X', lastName: 'Clash', email: 'x@example.com', mobile: '07700 900111', guests: 10 });
check(r.status === 409, 'Clashing adult booking is refused');
// Dashboard
await pg.click('#tabList'); await pg.click('[data-f="upcoming"]'); await pg.click('#refresh'); await pg.waitForFunction(() => /Funeral/.test(document.querySelector('#list').textContent));
const lt = await pg.textContent('#list');
check(/Gary Taylor/.test(lt) && /Minimum spend: £500/.test(lt) && /Ann Morgan/.test(lt) && /No deposit/.test(lt) && /we're catering/.test(lt), 'Dashboard lists adult parties with minimum spend, catering and deposit');
await pg.screenshot({ path: '/tmp/admin-list2.png', fullPage: true });
// refund reminder for the adult deposit
const gEnd = new Date(`${day}T23:00:00Z`).getTime() + 25 * 3600000;
await fetch(B + '/mock/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ now: new Date(gEnd).toISOString() }) });
check((await emails()).some(m => /Deposit refund due: Taylor/.test(m.subject) && /£200/.test(m.text)), 'Bar reminded to refund the £200 deposit 24 hours after');
check(!(await emails()).some(m => /Deposit refund due: Morgan/.test(m.subject)), 'No refund reminder for a funeral (no deposit)');
await fetch(B + '/mock/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ now: new Date().toISOString() }) });

check(errs.length === 0, 'No page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
