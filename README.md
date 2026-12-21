# The Silverwing Bar website

The website plus online kids party booking with a £50 deposit.

## How booking works
1. The customer picks a free day on the website. Dates come from the bar's Google Calendar: anything already in the calendar blocks that time.
2. They choose a day (any day), a start time (Monday to Saturday from 9am, Sunday from 11am) and length (2 to 4 hours, finishing by 6pm).
3. They enter their details and pay the £50 deposit by card on Stripe's secure payment page.
4. While they pay, the date shows in the calendar as "HOLD - awaiting deposit". If they don't pay within 30 minutes, the hold is removed.
5. Once paid, the calendar event becomes "Kids party - [child] - DEPOSIT PAID" with all their details and the balance due.
6. Kids parties are booked by the hour, several a day, with a 2 hour gap between one finishing and the next starting (PARTY_GAP_HOURS). A kids party is one booked online, or any timed calendar entry with "kids party" in its title. Any other calendar entry (a function, an all-day entry) blocks that whole day. Customers only see free or booked.
7. Kids parties are for up to the 12th birthday. Anything else goes through "Something else" as an email enquiry with no deposit.
8. When a deposit is paid, the details are emailed to Lisa and the bar.

## Settings (environment variables)
| Name | What it is |
|---|---|
| SITE_URL | The website address, e.g. https://www.silverwingbar.co.uk |
| GOOGLE_CALENDAR_ID | The calendar's ID (Google Calendar > Settings > Integrate calendar) |
| GOOGLE_SERVICE_ACCOUNT_JSON | The key file for the Google service account, pasted in whole |
| STRIPE_SECRET_KEY | From the Stripe dashboard > Developers > API keys |
| STRIPE_WEBHOOK_SECRET | From the Stripe webhook pointing at SITE_URL/api/stripe/webhook (events: checkout.session.completed, checkout.session.expired) |
| RESEND_API_KEY | From resend.com, with silverwingbar.co.uk verified. Sends booking confirmations and enquiries |
| BOOKING_NOTIFY_TO | Optional. Who gets paid-booking emails (default Lisa.coleman1973@yahoo.co.uk,Silverwingbar@tiscali.co.uk) |
| ENQUIRY_TO | Optional. Who gets enquiries (default Silverwingbar@tiscali.co.uk) |
| EMAIL_FROM | Optional. Default "The Silverwing Bar <bookings@silverwingbar.co.uk>" |

Optional booking rules (defaults in brackets): PARTY_DAYS (6,0 = Sat, Sun), PARTY_STARTS (12,13,14,15,16), PARTY_MIN_HOURS (2), PARTY_MAX_HOURS (4), PARTY_LATEST_FINISH (18), PARTY_PRICE_PER_HOUR (35), PARTY_DEPOSIT (50), PARTY_MIN_DAYS_AHEAD (7), PARTY_MAX_DAYS_AHEAD (180), PARTY_MAX_GUESTS (120).

If any of the main settings are missing, the site still works and the booking box tells people to call instead.

## Running
- `npm install` then `npm start`
- Test mode with a pretend calendar and payments: `MOCK=1 npm start`, then `node test.js` (needs Playwright) runs a full booking test.

## Paying for a kids party
- Hire is £40 an hour (PARTY_PRICE_PER_HOUR). The £50 deposit (PARTY_DEPOSIT) is separate and returnable.
- Customers pay the £50 deposit when booking, or "Pay in full now" (hire + deposit together).
- Deposit-only bookings get an email with a link (pay-balance.html) to pay the hire online. Reminder emails go out on the Monday of the party week and again 24 hours before the deadline.
- The hire must be paid 48 hours before the party (PARTY_BALANCE_DEADLINE_HOURS). If not, the calendar entry becomes "HIRE NOT PAID" and the bar is emailed to cancel it.
- 24 hours after a party (PARTY_REFUND_AFTER_HOURS) the bar is emailed a reminder to refund the deposit in Stripe if there was no damage.
- Calendar titles: "Surname Kids party - DEPOSIT PAID", then "- PAID IN FULL" or "- HIRE NOT PAID".

## Staff dashboard (silverwingbar.co.uk/admin.html)
- Password protected (ADMIN_PASSWORD in Render). Stays logged in for 60 days on each phone.
- Bookings: every kids party from Lisa's calendar with its status (awaiting payment, deposit paid, paid in full, hire not paid), contact buttons, and actions: hire paid at the bar, resend pay link, deposit refunded, cancel.
- Phone booking: same rules and live availability as the website. The customer is emailed a Stripe payment link (deposit or full); the time is held for 10 minutes and goes in the calendar as a normal booking once paid. The link can also be sent by text or WhatsApp.
- Test: MOCK=1 PORT=3457 SITE_URL=http://localhost:3457 node server.js, then node test-admin.js

## Adult parties (staff phone tab only)
- Types: birthday, wedding, funeral, Christmas, work party, other. Any time the bar is open (Mon-Sat from 9am, Sun from 11am), finishing by closing (11pm, midnight on Saturdays). Bookable from today up to a year ahead.
- £200 returnable deposit by Stripe link (ADULT_DEPOSIT), refunded 24 hours after if no damage. Funerals: no deposit, straight into the calendar.
- Minimum spend £500 at the bar (ADULT_MIN_SPEND), or none if we cater the buffet.
- Buffet: cold finger £8.50pp, hot finger £9.50pp; funerals basic £7pp + £1.50pp for soup and crusty bread; or "something else" (we quote).
- DJ £200 optional (any adult booking, funerals included). Door staff £160 compulsory for adult parties, not funerals.
- Buffet, DJ and door staff are paid online by Stripe link after the deposit (funerals: straight away), 48 hours before the party (or within a day if booked late). Reminders in the party week and the day before the deadline; if unpaid, the calendar shows NOT PAID and the bar is emailed.
- Same day: an adult party can follow a kids party (2 hour gap), but no kids party can be booked after an adult party starts. Two adult parties need the 2 hour gap between them.

## Holds and birthdays
- Every unpaid booking (website or phone) holds the date for 10 minutes (PARTY_HOLD_MINUTES). Every 30 seconds the server cancels the Stripe page of any hold that has run out and removes it, so the date goes live again. (Stripe's own minimum expiry is 30 minutes, so the server cancels the page itself.)
- Adult birthday parties: 21st birthdays and over only (nothing for 13-20). They start at 7:30pm and finish by closing (11pm, midnight on Saturdays).
- To do later: follow-up emails for people who reach payment but don't pay.

## AIA booking connection (stage 1)
Private API for AIA to answer Facebook/Instagram messages and take bookings. Header: `Authorization: Bearer <AGENT_API_KEY>` (set in Render).
- GET /api/agent/info: business details, opening hours, prices, rules and terms text
- GET /api/agent/availability?type=kids&month=YYYY-MM (or &date=YYYY-MM-DD); ?type=birthday|wedding|christmas|work|other&date=YYYY-MM-DD
- POST /api/agent/quote: same fields as a booking, returns description, items, total, deposit, pay now / later
- POST /api/agent/book: KIDS PARTIES ONLY. Needs agreedTerms: true; {type:"kids",date,start,hours,child,age,guests,payFull,firstName,lastName,email,mobile,notes}. Returns the Stripe link, eventId and 10 minute hold.
- POST /api/agent/enquiry: anything else (adult parties, funerals, functions, questions): {name,contact,mobile,email,what,date,guests,details,channel}. Emails the bar; AIA tells the customer someone will contact them shortly.
- GET /api/agent/booking/:eventId: awaiting_payment / confirmed / not_found, and any balance link
Test: MOCK=1 PORT=3458 SITE_URL=http://localhost:3458 node server.js, then node test-agent.js
