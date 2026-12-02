# ClinicQ — build package

Run (needs only Node 22):

    cd dev-server
    BOOTSTRAP_ADMIN_EMAIL=you@clinic.ph BOOTSTRAP_ADMIN_PASSWORD='ChangeMe!123' DEV_OTP=1 node server.js
    # open http://localhost:3000/console.html (staff), /site.html (patients), / (TV board), /admin.html (numbering & call order)

Tests: `cd dev-server && node --test` (84 tests: engine, numbering, all modules, durable storage, provider contract tests, and `security-fixes.test.js`).

Security fixes in the dev server (found while porting to .NET, covered by `security-fixes.test.js`): ticket cancel needs staff login; patient names are never on the public board or public ticket view; a kiosk user cannot set an appointment time or doctor session on a ticket; patients can list doctors; users, documents, patients and upload links are looked up inside the caller's organisation only; a share-link code opens a document once with a 30 s wait between codes; supervisor approval locks after 5 failures; a secretary needs the billing permission on every billing route; LOA valid through its last day; Z-report uses the clinic's local day; voice settings accept only known keys; plan updates are all-or-nothing; tenant activation must be explicit; in production a missing PayMongo webhook secret rejects webhooks and the mock checkout is off.

Storage: SQLite (`DATA_DIR/clinicq.db`, WAL, saved within about half a second of any change, last 5 versions kept; an old `state.json` is imported on first start). Docs for go-live are in `docs/`.

Environment variables: PORT, DATA_DIR (state.json + files), JWT_SECRET, BOOTSTRAP_ADMIN_EMAIL/PASSWORD, DEV_OTP=1 (show OTP on screen; test only), NODE_ENV=production, STAFF_TOKEN, PAYMONGO_SECRET_KEY, PAYMONGO_WEBHOOK_SECRET, JITSI_*, SEMAPHORE_API_KEY.

## What is built and tested (Node dev server + browser pages)
Queue engine (flexible numbering, dynamic call order), auth/OTP, organisation setup, patients/records/uploads/share links, appointments, billing/HMO, online consult (PayMongo adapter, Jitsi rooms, e-prescription), CSV import, reports, platform tenants/plans, staff console, patient site, TV board with voice.

## Added in the last pass
- Durable storage with a crash test; offline walk-in desk (service worker + outbox, tested in a browser with the network cut; replays cannot double-issue); mobile app login, visits, records and upload screens (type-checked); contract tests that run the PayMongo, Semaphore and Expo adapter code against local fakes; SQL tables for all modules in `db/004_r2r3_schema.sql`; PIA draft, UAT scripts, training guide and hardware/go-live checklist in `docs/`.

## ASP.NET API + SQL Server (production path)
All modules of the Node dev server now exist in `api/` (.NET 10) and `db/` (SQL Server 2022+): auth, queue, organisation, patients and documents, appointments, online consults and e-prescriptions, billing, CSV import, reports, voice settings, platform tenants/plans. It was compiled and tested against a real SQL Server (see below).

Set up a database: create an empty database, then run `db/001_schema.sql`, `002_procs.sql`, `003_seed.sql` (demo data), `004_r2r3_schema.sql`, `020_patients.sql`, `030_appointments.sql`, `040_billing_admin.sql`, `050_password_reset.sql`, `060_session_revocation.sql`, `070_public_host.sql` in that order with `sqlcmd -I -b -d <db> -i <file>`.
Run the API: set `ConnectionStrings__Default`, `Jwt__Secret` (32+ random characters, required outside Development), `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` (first start only; on an empty database it also creates the first organisation named `BOOTSTRAP_ORG_NAME`, default "My Clinic"; optional `BOOTSTRAP_PLATFORM_EMAIL` / `BOOTSTRAP_PLATFORM_PASSWORD` create the platform administrator), then `dotnet run --project api`. Other settings: `Cors:Origins`, `Storage:Path` (patient files), `Paymongo:SecretKey/Url/WebhookSecret`, `Jitsi:Host/AppId/Secret`, `Notify:SemaphoreApiKey`, `Notify:ExpoPush`, `Notify:Smtp:Host/Port/Ssl/User/Password/From` (email: invitations and password links), `App:PublicUrl` (the address of the web pages, used in those links), `Patient:TenantId`. Never set `Dev:StaffToken` / `Dev:ShowOtp` in production (they only work in the Development environment).
Password reset: `tv/reset.html` (linked from the staff sign-in page) asks for the email, sends a single-use link valid for 1 hour (at most 3 an hour per user), and sets the new password. Invitations (new organisation admin, CSV-imported users) and "send reset link" (`POST /api/users/{id}/reset-link`, admins) use the same link, valid 3 days. Only a hash of the link is stored. Without `Notify:Smtp:Host` the message stays in the admin outbox (`GET /api/outbox`) and nothing is emailed. Changing, resetting or setting a password, or deactivating a user, ends that user's sign-in sessions at once (`db/060_session_revocation.sql`; checked at most every 5 seconds per API instance).
Web pages: set `Web:Root` to the `tv` folder and the API serves the kiosk, TV, staff console and patient site itself (`scripts/start-api.ps1` does this for a local trial). Several clinics: a platform admin gives each organisation its own public address with `POST /api/platform/tenants/{id}/host` (`{"host":"kiosk.myclinic.ph"}`, `null` clears it); the kiosk, TV board, ticket issue and patient pages then show the organisation whose address the request came in on. A request on an address nobody owns falls back to `Dev:TenantId`. Logged-in users always get their own organisation.
Late online payments (a payment that arrives after the appointment hold expired, was cancelled, or a second payment for one booking) are refunded automatically by the once-a-minute job, retried if PayMongo fails; set `Online:AutoRefundLate=false` to leave them flagged for a person instead.
Scripts: `scripts/setup-db.ps1` (creates the database and applies every SQL file; `-SkipSeed` for production) and `scripts/start-api.ps1`. `api/appsettings.Production.example.json` lists every production setting. Day-one steps: `docs/06-First-Day-Checklist.md`.

API tests: `node api-tests/run.mjs [prefix...]` creates a scratch database, applies the SQL, starts the API and runs the tests over HTTP (needs `sqlcmd`, Node 22+, and a SQL Server reachable with a Windows login, or `CQ_SQL_USER`/`CQ_SQL_PASSWORD`; `CQ_SQL_SERVER`, `CQ_DB`, `CQ_PORT`, `CQ_KEEP=1`, `CQ_NO_BUILD=1`). The whole suite takes about 10 minutes.

## Not done / not verified
- The API and SQL have been run only against SQL Server on a developer machine (Windows login), never against a production-like server, under real load, or behind a real reverse proxy. The full suite takes about 10 minutes.
- No known functional gaps in the API; see the list above for what has not been verified.
- Mobile app is type-checked only; never run on a phone or in a store build.
- PayMongo, Semaphore, Expo push and Jitsi are tested only against local fakes, not live accounts.
- The Node server is SQLite-backed whole-state storage: safe for a single-clinic pilot, not a multi-server production database.
- Neural voice clips: the generator script and board playback are built and tested against a fake Azure server (`tools/make-voice-clips.js`, docs/05); the clips themselves need your Azure key. Hardware, DPO sign-off, legal review, UAT and training are people tasks: documents are drafted, the work itself is not done.
- Edge mode covers walk-in numbering only; calling and other desk work still need the server.
