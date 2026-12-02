# ClinicQ — User Acceptance Test scripts

How to use: run on a test copy with test data (`DEV_OTP=1`). One tester reads, one performs. Mark Pass / Fail and write what you saw. Anything failing blocks go-live. Every script maps to a business rule in the BRS.

Setup: start the server, sign in to /console.html as the admin, create a branch, clinic, room, service, doctor (with PRC number) and a price item "Consultation 500.00". Open the TV board at / on a second screen.

| # | Role | Steps | Expected | Pass/Fail | Notes |
|---|---|---|---|---|---|
| 1 | Secretary | Desk: take a walk-in number for Consultation | Number appears like CON-001 and on the TV board waiting list | | |
| 2 | Secretary | Take a priority (Senior) number | Number carries the priority prefix and is called per the configured ratio | | |
| 3 | Nurse/Doctor | Open a session, call next | TV plays chime, then says the number in English and Filipino | | |
| 4 | Doctor | Recall, start, complete | Status changes; patient disappears from waiting | | |
| 5 | Doctor | Call next with an empty queue | Clear message, no error | | |
| 6 | Admin | Admin page: change numbering to reset weekly, pad 4, format with year | New numbers follow the format; counter does not repeat an open number | | |
| 7 | Admin | Admin page: reorder call rules, turn off appointment-due | Next call follows the new order | | |
| 8 | Patient | Site: sign in with mobile + code | Signed in; past clinic records with same mobile+birthdate+last name are linked | | |
| 9 | Patient | Book an in-person slot, then cancel | Slot freed; waitlist patient is offered it | | |
| 10 | Patient | Book, then press I am here inside the check-in window | Ticket issued with appointment priority rule | | |
| 11 | Patient | Press I am here too early / too late | Clear refusal / treated as walk-in | | |
| 12 | Patient | Miss 3 appointments | Online booking is limited; desk can still book | | |
| 13 | Cashier | Create a bill, take cash, print receipt | Receipt number OR-YYYY-nnnnnn, totals in pesos correct | | |
| 14 | Cashier + Supervisor | Refund a payment | Refund needs a different supervisor to approve | | |
| 15 | Cashier | Apply HMO letter of authority | HMO part and patient part add up to the total | | |
| 16 | Admin | Settings: leave discount rule undecided | Bills show no automatic discount; manual discount needs supervisor | | |
| 17 | Patient | Book an online consult | Held until paid; unpaid hold expires | | |
| 18 | Patient | Pay on the test payment page | Appointment confirmed once; paying twice does not double-confirm | | |
| 19 | Doctor | Let patient in from waiting room; issue e-prescription | Rx has PRC, PTR, verify code | | |
| 20 | Pharmacist/anyone | Open the verify page | Valid shows doctor and initials only; wrong code says Do not dispense | | |
| 21 | Secretary | Upload a lab PDF for a patient set to DOCTOR_REVIEW | Hidden from patient until doctor releases | | |
| 22 | Patient | Upload a PDF and a .exe renamed .pdf | PDF accepted for review; fake file rejected | | |
| 23 | Secretary | Send a share link; open it with wrong birthdate 5 times | Link locks | | |
| 24 | Admin | Import 20 patients CSV with 2 bad rows (dry run, then import) | Dry run lists errors; import adds 18; undo within 24h removes them | | |
| 25 | Admin | Reports | Counts agree with what you did above | | |
| 26 | Secretary | Unplug the internet; take 2 walk-in numbers; reconnect | Paper numbers OFF-1, OFF-2 shown; after reconnect real numbers appear once each | | |
| 27 | Any staff | Sign in as a secretary not assigned to a doctor; open that doctor's data | Refused | | |
| 28 | Admin | Restart the server | Data, users and queue are still there | | |

Sign-off: Clinic: ______  NetSolar: ______  Date: ______
