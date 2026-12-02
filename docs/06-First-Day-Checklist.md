# ClinicQ: first-day checklist

What is built and tested is described in `README.md`. This page is the short list of what **a person** still has to do, in order. Tick each box.

## A. Try it on your own machine (about 30 minutes)
- [ ] Install **SQL Server** (Developer edition is free) and **.NET 10 SDK**. Check: `sqlcmd -?` and `dotnet --version`.
- [ ] In PowerShell, in the project folder: `.\scripts\setup-db.ps1` (creates the `ClinicQ` database with a demo clinic).
- [ ] `.\scripts\start-api.ps1 -AdminEmail you@yourclinic.ph -AdminPassword 'a long password'` and leave it running.
- [ ] Open `http://localhost:5000/console.html` and sign in. Click through: take a number at `/kiosk.html`, call it from the console, watch `/` (the TV board) change.
- [ ] Try **Forgot your password?** on the sign-in page. With no email server set up, the link is not emailed; an admin can read it at `/api/outbox` (until you set up email).
- [ ] Write down anything confusing or broken. That list is the most valuable thing you can give the next round of work.

## B. Fill in the production settings
Copy `api/appsettings.Production.example.json` to `api/appsettings.Production.json` (it is git-ignored, never commit it) and fill in:
- [ ] `ConnectionStrings:Default`: a **limited** SQL login for the API (not `sa`), with encryption on.
- [ ] `Jwt:Secret`: generate with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`. The API refuses to start in production without it.
- [ ] `App:PublicUrl` and `Cors:Origins`: the address people will type, with `https://`.
- [ ] `Notify:Smtp:*`: your email provider. Without it, nobody receives password or invitation emails.
- [ ] `Storage:Path`: a folder outside the web files, **backed up**, where patient documents are kept.
- [ ] Leave `Dev:StaffToken` and `Dev:ShowOtp` empty/false.
- [ ] Create the database with `.\scripts\setup-db.ps1 -SkipSeed` (no demo data), then start once with `BOOTSTRAP_ORG_NAME` (your clinic's name), `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` (the clinic's first administrator) and, if you will run several clinics, `BOOTSTRAP_PLATFORM_EMAIL` / `BOOTSTRAP_PLATFORM_PASSWORD` (the platform administrator, the only person who can create further clinics and set their addresses). Use long, unique passwords. Remove all of these settings afterwards: they only act on an empty database anyway.
- [ ] Put it behind HTTPS (a reverse proxy or your host's built-in TLS). Never run it on plain http outside your own machine.

## C. Test the outside services with real (test) accounts
Nothing below has ever run against the real service: only against fakes. Do each once and tell me what happens.
- [ ] **PayMongo** (test keys): set `Paymongo:SecretKey` and `Paymongo:WebhookSecret`, and add the webhook `https://<your address>/api/webhooks/paymongo` in the PayMongo dashboard. Book an online visit, pay with a test card/GCash, check it becomes booked. Cancel it and check the refund.
- [ ] **Semaphore** (SMS): set `Notify:SemaphoreApiKey`. Sign up a test patient with your own number and check the code arrives.
- [ ] **Email**: after `Notify:Smtp:*`, use Forgot password with your own address.
- [ ] **Jitsi** (video): set `Jitsi:Host`, `AppId`, `Secret` to your own Jitsi server. Join an online visit as doctor and as patient. Check recording is off.
- [ ] **Expo push** (mobile app notifications): `Notify:ExpoPush=true`, then a test on a real phone.

## D. Decisions already made for you (change them if you disagree)
- **Several clinics:** each clinic gets its own address: `POST /api/platform/tenants/{id}/host`. Until you set one, public screens show the default clinic.
- **Late online payments** are refunded automatically (the patient did not get a booking). Turn off with `Online:AutoRefundLate=false`.
- **Sessions end at once** when someone is deactivated or a password changes.

## E. Things only people can do
- [ ] Hardware: TV, kiosk tablet, receipt printer (see `04-Hardware-and-Go-Live.md`).
- [ ] **Data protection:** the Data Protection Officer reviews and signs `01-Privacy-Impact-Assessment-DRAFT.md`. Registering with the National Privacy Commission, if required, is theirs to decide.
- [ ] **Legal review** of the patient terms, the online-consultation consent, and the PayMongo agreement.
- [ ] **User acceptance testing:** run `02-UAT-Test-Scripts.md` with the real front desk, nurses and a doctor. Record failures.
- [ ] **Training** with `03-Training-Guide.md`.
- [ ] **Neural voice** (optional): `05-Neural-Voice-Setup.md` needs your Azure speech key.
- [ ] **Mobile app:** it has only been type-checked. Build it with Expo and run it on a phone before a store release.
- [ ] **Backups:** schedule SQL Server backups and test restoring one. Back up the `Storage:Path` folder too.
- [ ] **Pilot:** one clinic, one week, a person watching, a fast way to go back to paper.
