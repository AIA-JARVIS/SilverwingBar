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

// Phone booking: step by step
await pg.click('#tabNew'); await pg.click('#wType [data-v="kids"]'); await pg.waitForFunction(() => document.querySelector('#w-date').min);
check(await pg.isVisible('#st-date') && !(await pg.isVisible('#st-time')), 'Choosing the type brings up the next question (date) only');
const min = await pg.$eval('#w-date', e => e.min);
const month = min.slice(0, 7);
const av = (await get('/api/availability?month=' + month)).dates;
const day = Object.keys(av).find(d => d >= min && av[d][12] >= 3);
await pg.fill('#w-date', day); await pg.dispatchEvent('#w-date', 'change');
await pg.waitForSelector('#wStarts [data-s="12"]:not([disabled])');
await pg.click('#wStarts [data-s="12"]'); await pg.click('#wLens [data-h="15"]');
await pg.fill('#w-child', 'Ruby'); await pg.selectOption('#w-age', '7'); await pg.fill('#w-guests', '25'); await pg.click('#st-guests .next');
check((await pg.textContent('#wPay')).includes('£170'), 'Pay it all now shows £170 for 3 hours (£120 + £50)');
await pg.click('#wPay [data-v="dep"]');
await pg.fill('#w-first', 'Kelly'); await pg.fill('#w-last', 'Reid'); await pg.fill('#w-email', 'kelly@example.com'); await pg.fill('#w-mobile', '07700 900456');
await pg.fill('#w-notes', 'Nut allergy'); await pg.fill('#w-by', 'Lee'); await pg.click('#st-cust .next');
const kd1 = await pg.textContent('#wDesc'), kp1 = await pg.textContent('#wPrice');
check(/Kids party for Ruby, turning 7/.test(kd1) && /25 guests/.test(kd1) && /Nut allergy/.test(kd1), 'Summary describes the party');
check(/Total price£120/.test(kp1) && /Plus returnable deposit£50/.test(kp1) && /Paying now£50/.test(kp1), 'Summary shows the total price (£120), deposit and what is paid now');
await pg.click('#wSend'); await pg.waitForSelector('#wErr:not([hidden])');
check((await pg.textContent('#wErr')).includes('terms'), 'Kids phone booking needs the terms tick box, like the website');
await pg.check('#w-confirm');
await pg.screenshot({ path: '/tmp/admin-form.png', fullPage: true });
await pg.click('#wSend'); await pg.waitForSelector('#nDone:not([hidden])');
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
await pg.click('#tabNew'); await pg.click('#nAgain');
const day2 = Object.keys(av).find(d => d > day && av[d][14] >= 2);
await pg.click('#wType [data-v="kids"]');
await pg.fill('#w-date', day2); await pg.dispatchEvent('#w-date', 'change'); await pg.waitForSelector('#wStarts [data-s="14"]:not([disabled])');
await pg.click('#wStarts [data-s="14"]'); await pg.click('#wLens [data-h="16"]');
await pg.selectOption('#w-age', '4'); await pg.fill('#w-guests', '10'); await pg.click('#st-guests .next');
await pg.click('#wPay [data-v="full"]');
await pg.fill('#w-first', 'Dan'); await pg.fill('#w-last', 'Ford'); await pg.fill('#w-email', 'dan@example.com'); await pg.fill('#w-mobile', '07700 900789'); await pg.click('#st-cust .next');
await pg.check('#w-confirm'); await pg.click('#wSend'); await pg.waitForSelector('#nDone:not([hidden])');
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
// Book an adult birthday through the screen, question by question
await pg.click('#tabNew'); await pg.click('#nAgain');
await pg.click('#wType [data-v="birthday"]');
check(await pg.isVisible('#st-bday') && !(await pg.isVisible('#st-date')) && (await pg.textContent('#st-bday .q')).startsWith('2. Which birthday'), 'For a birthday, the next question is "Which birthday is it?" (before the date)');
await pg.fill('#w-bday', '18'); await pg.click('#st-bday .next');
check(await pg.isVisible('#wBdayNo') && !(await pg.isVisible('#st-date')), 'An 18th birthday is refused straight away (21st and over only)');
await pg.fill('#w-bday', '40'); await pg.click('#st-bday .next');
check(await pg.isVisible('#wBdayWarn') && /reserve the right to cancel/.test(await pg.textContent('#wBdayWarn')) && !(await pg.isVisible('#st-date')), 'Changed to 40th after an 18th: the cancel-and-keep-all-money warning appears');
await pg.click('#st-bday .next');
check(!(await pg.isVisible('#st-date')), 'Cannot continue without agreeing');
await pg.check('#w-bdayagree'); await pg.click('#st-bday .next');
check(await pg.isVisible('#st-date') && (await pg.textContent('#st-date .q')).startsWith('3.'), 'Agreed: on to the date');
await pg.fill('#w-date', day); await pg.dispatchEvent('#w-date', 'change'); await pg.waitForSelector('#wStarts [data-s="19.5"]:not([disabled])');
check((await pg.$$eval('#wStarts button', b => b.map(x => x.textContent))).join() === '7:30pm', 'Birthday parties: only a 7:30pm start is offered');
await pg.click('#wStarts [data-s="19.5"]');
check((await pg.$$eval('#wLens button:not([disabled])', b => b.map(x => x.textContent))).pop() === (new Date(day + 'T12:00:00').getDay() === 6 ? 'midnight' : '11pm'), 'Finish times go up to closing');
await pg.click('#wLens [data-h="23"]');
await pg.fill('#w-guests', '60');
check(!(await pg.isVisible('#wKidBox')), 'No child questions for an adult party');
await pg.click('#st-guests .next');
check(await pg.isVisible('#st-buffet') && !(await pg.isVisible('#st-dj')), 'Next question: would they like a buffet?');
check(/Cold finger buffet \(£8.50 pp\)/.test(await pg.textContent('#wBuffet')) && /Hot finger buffet \(£9.50 pp\)/.test(await pg.textContent('#wBuffet')) && !/Basic/.test(await pg.textContent('#wBuffet')), 'Buffet options: cold £8.50 and hot £9.50 (not the funeral buffet)');
await pg.click('#wBuffet [data-v="none"]');
check(await pg.isVisible('#st-dj') && await pg.isVisible('#wDoorNote'), 'Then: would they like a DJ? Door staff is added automatically');
await pg.click('#wDj [data-v="0"]');
await pg.fill('#w-first', 'Gary'); await pg.fill('#w-last', 'Taylor'); await pg.fill('#w-email', 'gary@example.com'); await pg.fill('#w-mobile', '07700 900321'); await pg.fill('#w-by', 'Lisa'); await pg.click('#st-cust .next');
let gp = await pg.textContent('#wPrice');
check(/no buffet \(£500 minimum spend/.test(await pg.textContent('#wDesc')) && /Door staff£160/.test(gp) && /Total price£160/.test(gp) && (await pg.textContent('#wSend')).includes('£200'), 'No buffet: £500 minimum spend, door staff £160 total, £200 deposit');
await pg.click('#wBuffet [data-v="hot"]');
check(await pg.inputValue('#w-bn') === '60' && !(await pg.isVisible('#st-sum')), 'Choosing a buffet asks how many (filled in from guests) and hides the later steps until answered');
await pg.fill('#w-bn', '50'); await pg.click('#wBuffetNext'); await pg.click('#wDj [data-v="1"]'); await pg.click('#st-cust .next');
gp = await pg.textContent('#wPrice');
check(/Hot finger buffet: 50 × £9.50£475/.test(gp) && /DJ£200/.test(gp) && /Total price£835/.test(gp) && /hot finger buffet for 50, a DJ and door staff/.test(await pg.textContent('#wDesc')), 'Hot buffet for 50 £475 + DJ £200 + door staff £160 = £835 total, with a description');
await pg.click('#wBuffet [data-v="quote"]');
check(await pg.isVisible('#wQdBox'), 'Something else asks what they would like');
await pg.fill('#w-qd', 'Curry buffet'); await pg.click('#wBuffetNext'); await pg.click('#wDj [data-v="1"]'); await pg.click('#st-cust .next');
check(/to be quoted/.test(await pg.textContent('#wPrice')) && /catering quote \(Curry buffet\)/.test(await pg.textContent('#wDesc')), 'Quote option shows "to be quoted" in the price');
await pg.click('#wBuffet [data-v="cold"]'); await pg.fill('#w-bn', '50'); await pg.click('#wBuffetNext'); await pg.click('#wDj [data-v="1"]'); await pg.click('#st-cust .next');
check(/Total price£785/.test(await pg.textContent('#wPrice')), 'Cold buffet for 50 £425 + DJ + door staff = £785');
await pg.screenshot({ path: '/tmp/admin-adult.png', fullPage: true });
await pg.click('#wSend'); await pg.waitForSelector('#nDone:not([hidden])');
let gary = (await events()).find(e => (e.summary || '').includes('Taylor'));
check(gary && gary.summary === 'HOLD - Taylor 40th birthday party - awaiting deposit', 'Calendar holds it: "HOLD - Taylor Adult birthday party - awaiting deposit"');
const gm = (await emails()).find(m => m.to.includes('gary@example.com') && /Pay your deposit/.test(m.subject));
check(gm && /13th to 20th birthday/.test(gm.text), 'Customer email includes the 13th-20th birthday warning they agreed to');
check(gm && /£200/.test(gm.text) && /Cold finger buffet for 50/.test(gm.text) && /£785/.test(gm.text) && /refunded 24 hours/.test(gm.text), 'Customer emailed the £200 deposit link, with the cold buffet, DJ, door staff and £785 balance');
await fetch(B + '/mock-checkout/pay?session=' + gm.text.match(/session=(mock_[\w-]+)/)[1], { method: 'POST', redirect: 'manual' });
gary = (await events()).find(e => e.id === gary.id);
check(gary.summary === 'Taylor 40th birthday party - DEPOSIT PAID', 'Once paid: "Taylor 40th birthday party - DEPOSIT PAID"');
const gconf = (await emails()).find(m => m.to.includes('gary@example.com') && /Your booking is confirmed/.test(m.subject));
check(gconf && /£785/.test(gconf.text) && /mock-link\?id=/.test(gconf.text) && /cancelled and the deposit is kept/.test(gconf.text) && (await emails()).some(m => /40th birthday party booked: Taylor/.test(m.subject)), 'Confirmation has a Stripe link for the £785 balance and the deadline; bar also told');
// reminder before the deadline
const gStart = new Date(`${day}T19:00:00Z`).getTime();
r = await fetch(B + '/api/booking?session=' + gm.text.match(/session=(mock_[\w-]+)/)[1]);
check((await r.json()).adult === true, 'Confirmation page knows it is an adult booking');
// Funeral: straight into the calendar, no deposit; kids can go before it but not after
const day3 = Object.keys(av).find(d => d > day2 && av[d][9] >= 4 && av[d][16] >= 2);
r = await post('/api/admin/book-adult', { type: 'funeral', cater: 'basic', buffetFor: 40, soup: true, dj: true, date: day3, start: 15, end: 18, firstName: 'Ann', lastName: 'Morgan', email: '', mobile: '07700 900654', guests: 40 });
check(r.status === 400, 'Funeral with a balance to pay needs an email for the payment link');
r = await post('/api/admin/book-adult', { type: 'funeral', cater: 'hot', buffetFor: 40, date: day3, start: 15, end: 18, firstName: 'Ann', lastName: 'Morgan', email: 'ann@example.com', mobile: '07700 900654', guests: 40 });
check(r.status === 400, 'Funerals can only have the basic buffet (or a quote)');
r = await post('/api/admin/book-adult', { type: 'funeral', cater: 'basic', buffetFor: 40, soup: true, dj: true, date: day3, start: 15, end: 18, firstName: 'Ann', lastName: 'Morgan', email: 'ann@example.com', mobile: '07700 900654', guests: 40 });
check(r.status === 200 && r.j.booked && r.j.balance === 540, 'Funeral booked with no deposit: basic buffet £7 + soup £1.50 for 40 = £340, DJ £200, no door staff = £540');
check((await emails()).some(m => m.to.includes('ann@example.com') && /Your booking is confirmed/.test(m.subject) && /£540/.test(m.text) && /mock-link/.test(m.text) && !/Door staff/.test(m.text)), 'Funeral confirmation has the £540 payment link and no door staff');
check((await events()).some(e => e.summary === 'Morgan Funeral - BOOKED'), 'Funeral goes straight in the calendar: "Morgan Funeral - BOOKED"');
const kd = (await get('/api/availability?month=' + day3.slice(0, 7))).dates[day3];
check(Object.keys(kd).join() === '9,10,11' && kd[9] === 4 && kd[11] === 2, 'Website: kids parties only before the funeral (must finish by 1pm), none after');
aav = await aget('/api/admin/adult-availability?date=' + day3);
check(aav.starts[12] === 13 && !aav.starts[14] && aav.starts[20] >= 23 && !aav.starts[19], 'Another adult party fits before (ending 1pm) or after (from 8pm) with the 2 hour gap');
r = await post('/api/admin/book-adult', { type: 'work', cater: 'none', date: day3, start: 16, end: 20, firstName: 'X', lastName: 'Clash', email: 'x@example.com', mobile: '07700 900111', guests: 10 });
check(r.status === 409, 'Clashing adult booking is refused');
// Dashboard
await pg.click('#tabList'); await pg.click('[data-f="upcoming"]'); await pg.click('#refresh'); await pg.waitForFunction(() => /Funeral/.test(document.querySelector('#list').textContent));
const lt = await pg.textContent('#list');
check(/Gary Taylor/.test(lt) && /Cold finger buffet for 50/.test(lt) && /Ann Morgan/.test(lt) && /No deposit/.test(lt) && /soup and crusty bread/.test(lt) && /Balance: £540 to pay/.test(lt), 'Dashboard lists adult parties with buffet, extras, deposit and balance');
// a work party: hot buffet + DJ
const day4 = Object.keys(av).find(d => d > day3 && av[d][9] >= 2);
r = await post('/api/admin/book-adult', { type: 'work', cater: 'hot', buffetFor: 30, dj: true, date: day4, start: 18, end: 22, firstName: 'Pat', lastName: 'Lee', email: 'pat@example.com', mobile: '07700 900777', guests: 30 });
check(r.status === 200 && r.j.balance === 645, 'Work party: hot buffet for 30 (£285) + DJ £200 + door staff £160 = £645 balance');
await pg.screenshot({ path: '/tmp/admin-list2.png', fullPage: true });
// pay Gary's balance with the Stripe link, then the refund reminder
const glink = gconf.text.match(/http\S*mock-link\?id=\S+/)[0];
await pg.goto(glink); await pg.click('#pay'); await pg.waitForURL(/pay-balance/);
check((await events()).some(e => e.summary === 'Taylor 40th birthday party - PAID IN FULL'), 'Balance paid by Stripe link: "Taylor 40th birthday party - PAID IN FULL"');
await fetch(B + '/mock/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ now: new Date(new Date(`${day3}T15:00:00Z`).getTime() - 78 * 3600000).toISOString() }) });
check((await emails()).some(m => m.to.includes('ann@example.com') && /balance/i.test(m.subject) && /mock-link/.test(m.text)), 'Funeral customer gets a reminder with the payment link before the deadline');
await fetch(B + '/mock/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ now: new Date().toISOString() }) });
await pg.goto(B + '/admin.html'); await pg.waitForSelector('#app:not([hidden])');
const gEnd = new Date(`${day}T23:00:00Z`).getTime() + 25 * 3600000;
await fetch(B + '/mock/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ now: new Date(gEnd).toISOString() }) });
check((await emails()).some(m => /Deposit refund due: Taylor/.test(m.subject) && /£200/.test(m.text)), 'Bar reminded to refund the £200 deposit 24 hours after');
check(!(await emails()).some(m => /Deposit refund due: Morgan/.test(m.subject)), 'No refund reminder for a funeral (no deposit)');
const fStart = new Date(`${day3}T15:00:00Z`).getTime();
await fetch(B + '/mock/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ now: new Date(fStart - 30 * 60000).toISOString() }) });
check((await events()).some(e => e.summary === 'Morgan Funeral - NOT PAID') && (await emails()).some(m => /Balance NOT paid: Morgan/.test(m.subject)), 'Unpaid funeral balance at the deadline: calendar flagged and bar emailed');
await fetch(B + '/mock/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ now: new Date().toISOString() }) });

// ---- 21st and over, and the 10 minute hold ----
const nm = new Date(month + '-15T12:00:00Z'); nm.setUTCMonth(nm.getUTCMonth() + 1);
const av2 = (await get('/api/availability?month=' + nm.toISOString().slice(0, 7))).dates;
const dayH = Object.keys(av2).find(d => av2[d][10] >= 2);
r = await post('/api/admin/book-adult', { type: 'birthday', birthday: 18, cater: 'none', date: dayH, start: 19.5, end: 23, firstName: 'Y', lastName: 'Young', email: 'y@example.com', mobile: '07700 900222', guests: 20 });
check(r.status === 400 && /21st/.test(r.j.error), 'Server refuses an 18th birthday party');
r = await post('/api/admin/book-adult', { type: 'birthday', birthday: 30, cater: 'none', date: dayH, start: 18, end: 23, firstName: 'Y', lastName: 'Young', email: 'y@example.com', mobile: '07700 900222', guests: 20 });
check(r.status === 409, 'Server refuses a birthday party that does not start at 7:30pm');
r = await post('/api/admin/book', { date: dayH, start: 10, hours: 2, firstName: 'Hold', lastName: 'Test', email: 'hold@example.com', mobile: '07700 900333', child: 'H', age: 5, guests: 10, confirm: true });
check(r.status === 200, 'Phone kids booking made');
const holdEv = (await events()).find(e => e.summary === 'HOLD - Test Kids party - phone booking, awaiting payment');
const holdMail = (await emails()).find(m => m.to.includes('hold@example.com'));
check(/held for 10 minutes/.test(holdMail.text), 'Email tells them the date is held for 10 minutes');
await fetch(B + '/mock/sweep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ now: new Date(Date.now() + 5 * 60000).toISOString() }) });
check((await events()).some(e => e.id === holdEv.id), 'After 5 minutes the date is still held');
await fetch(B + '/mock/sweep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ now: new Date(Date.now() + 11 * 60000).toISOString() }) });
check(!(await events()).some(e => e.id === holdEv.id), 'After 10 minutes unpaid, the hold is removed and the date goes live again');
const holdSess = holdMail.text.match(/session=(mock_[\w-]+)/)[1];
r = await fetch(B + '/mock-checkout/pay?session=' + holdSess, { method: 'POST', redirect: 'manual' });
check(r.status === 400, 'The payment page stops working after 10 minutes');

check(errs.length === 0, 'No page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
