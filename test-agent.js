// AIA booking connection test in TEST MODE. Run: MOCK=1 PORT=3458 SITE_URL=http://localhost:3458 node server.js   then   node test-agent.js
const B = 'http://localhost:3458', KEY = 'test-agent-key';
let failures = 0;
const check = (ok, msg) => { console.log(ok ? 'PASS' : 'FAIL', msg); if (!ok) failures++; };
const call = async (method, path, body, key = KEY) => { const r = await fetch(B + path, { method, headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, j: await r.json().catch(() => ({})) }; };
const get = async p => (await fetch(B + p)).json();

let r = await call('GET', '/api/agent/info', null, null);
check(r.status === 401, 'Locked without the key');
r = await call('GET', '/api/agent/info', null, 'wrong-key');
check(r.status === 401, 'Locked with a wrong key');
r = await call('GET', '/api/agent/info');
check(r.status === 200 && r.j.adult.dj === 200 && r.j.adult.doorStaff.price === 160 && r.j.kids.perHour === 40 && r.j.adult.birthday.minBirthday === 21 && r.j.holdMinutes === 10, 'Info: prices, rules, 21st+ birthdays, 10 minute hold');

const today = new Date(); const ym = d => d.toISOString().slice(0, 7);
const nm = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 15));
r = await call('GET', '/api/agent/availability?type=kids&month=' + ym(nm));
const kdate = Object.keys(r.j.dates).find(d => r.j.dates[d] === 'available');
check(r.status === 200 && !!kdate, 'Kids month view shows available days');
r = await call('GET', `/api/agent/availability?type=kids&date=${kdate}`);
check(r.j.startTimes.some(t => t.start === 12 && t.maxHours >= 2), 'Kids day view gives start times and longest length');

r = await call('POST', '/api/agent/quote', { type: 'birthday', birthday: 30, date: kdate, start: 19.5, end: 23, guests: 50, cater: 'hot', buffetFor: 50, dj: true });
check(r.j.total === 835 && r.j.deposit === 200 && /30th birthday party/.test(r.j.description) && /7:30pm/.test(r.j.description), 'Quote: 30th, hot buffet for 50 + DJ + door staff = £835, £200 deposit');
r = await call('POST', '/api/agent/quote', { type: 'kids', date: kdate, start: 12, hours: 3, age: 6, guests: 20, payFull: true });
check(r.j.total === 120 && r.j.payNow === 170, 'Quote: kids 3 hours £120, pay in full now £170');

const cust = { firstName: 'Mo', lastName: 'Ali', email: 'mo@example.com', mobile: '07700 900999' };
r = await call('POST', '/api/agent/book', { type: 'kids', date: kdate, start: 12, hours: 2, age: 6, guests: 20, child: 'Zara', ...cust });
check(r.status === 400 && /agree/.test(r.j.error), 'Booking refused until the customer has agreed the terms');
r = await call('POST', '/api/agent/book', { type: 'kids', date: kdate, start: 12, hours: 2, age: 15, guests: 20, ...cust, agreedTerms: true });
check(r.status === 400, 'Kids party for a 15th birthday refused');
r = await call('POST', '/api/agent/book', { type: 'kids', date: kdate, start: 12, hours: 2, age: 6, guests: 20, child: 'Zara', ...cust, agreedTerms: true });
check(r.status === 200 && r.j.url && r.j.eventId && r.j.holdMinutes === 10, 'Kids booking made: payment link, booking reference and 10 minute hold');
const kid = r.j;
let ev = (await get('/mock/events')).find(e => e.id === kid.eventId);
check(ev.summary === 'HOLD - Ali Kids party - phone booking, awaiting payment' && /Facebook\/Instagram messages \(AIA\)/.test(ev.description) && ev.props.src === 'aia', 'Calendar hold says it came through Facebook/Instagram (AIA)');
r = await call('GET', '/api/agent/booking/' + kid.eventId);
check(r.j.status === 'awaiting_payment', 'Status: awaiting payment');
await fetch(B + '/mock-checkout/pay?session=' + kid.url.match(/session=([\w-]+)/)[1], { method: 'POST', redirect: 'manual' });
r = await call('GET', '/api/agent/booking/' + kid.eventId);
check(r.j.status === 'confirmed' && r.j.balance && r.j.balance.amount === 80, 'After paying: confirmed, £80 hire still to pay with its link');

r = await call('POST', '/api/agent/book', { type: 'birthday', birthday: 17, date: kdate, start: 19.5, end: 23, guests: 40, cater: 'none', ...cust, agreedTerms: true });
check(r.status === 400 && /21st/.test(r.j.error), '17th birthday refused');
r = await call('POST', '/api/agent/book', { type: 'birthday', birthday: 40, teenWarned: true, date: kdate, start: 19.5, end: 23, guests: 40, cater: 'cold', buffetFor: 40, dj: true, ...cust, agreedTerms: true });
check(r.status === 200 && r.j.amount === 200 && r.j.balance === 340 + 200 + 160, '40th birthday booked after the kids party (cold buffet 40 £340 + DJ + door staff = £700)');
ev = (await get('/mock/events')).find(e => e.id === r.j.eventId);
check(/13th to 20th birthday/.test(ev.description) && ev.props.src === 'aia', 'Birthday warning recorded on the booking');
r = await call('POST', '/api/agent/book', { type: 'funeral', date: kdate, start: 9, end: 11, guests: 30, cater: 'none', ...cust, agreedTerms: true });
check(r.status === 409, 'Funerals are passed to the bar team, not booked by AIA');
r = await call('POST', '/api/agent/book', { type: 'kids', date: kdate, start: 16, hours: 2, age: 6, guests: 20, ...cust, agreedTerms: true });
check(r.status === 409, 'Kids party after an adult party is refused');

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
