# ClinicQ — hardware and go-live checklist

## Per clinic (starter)
- Front desk: 1 PC or tablet with Chrome/Edge, 1 receipt printer (ESC/POS or USB; browser print is used today).
- Waiting room: 1 TV (32 inch or larger) with a small PC/stick running the board page in full screen, speakers; the chime and voice need sound output.
- Optional kiosk: touch screen or tablet in kiosk mode on /kiosk.html, plus a thermal ticket printer (printing from the kiosk is not built; the screen shows the number).
- Network: wired LAN for the desk and TV; a second internet line or mobile hotspot as backup. Offline desk mode covers walk-in numbering only.
- Power: UPS for the desk PC and router.
These are suggestions. Specific models were not tested.

## Server
Pilot: one small Linux VM running Node 22 with DATA_DIR on a backed-up disk. Production: SQL Server 2022 + the ASP.NET API (queue core only today).
Environment variables: PORT, DATA_DIR, JWT_SECRET (long random, required), NODE_ENV=production, BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD (first start only, then remove), PAYMONGO_SECRET_KEY, PAYMONGO_WEBHOOK_SECRET, JITSI_HOST, JITSI_APP_ID, JITSI_APP_SECRET, SEMAPHORE_API_KEY, SMS_SENDER, EXPO_PUSH=1. Never set DEV_OTP in production.

## Accounts to open (only the clinic/NetSolar can do these)
1. PayMongo business account, test keys first; set the webhook URL to /api/webhooks/paymongo and copy the signing secret.
2. SMS provider (Semaphore) with an approved sender name.
3. Jitsi: a hosted JaaS tenant or your own server with JWT enabled.
4. Domain name and TLS certificate; cloud or on-prem host; backups.
5. Apple Developer and Google Play accounts to publish the mobile app (needs EAS build, device testing, store review).
6. Azure Speech (optional) if neural voice clips are wanted; the board uses the browser voice otherwise.

## Go-live gates
- [ ] UAT scripts all Pass (02-UAT-Test-Scripts.md)
- [ ] PIA signed by the DPO (01-...), gaps in section 4 closed or accepted in writing
- [ ] Neural clips made (05-Neural-Voice-Setup.md), optional
- [ ] PayMongo, SMS, Jitsi tested end to end with real test accounts
- [ ] Backup and restore tested; TLS on; secrets set
- [ ] Staff trained (03-...); one week of parallel running with paper
- [ ] Discount rule, VAT setting, plan prices decided by the owner
