# ClinicQ — Privacy Impact Assessment (DRAFT for DPO and legal review)

Status: draft prepared by the build team. It is not legal advice and has not been reviewed by a lawyer or by the National Privacy Commission (NPC). A named Data Protection Officer (DPO) must review, complete the blanks marked [ ], and sign it before any real patient data is loaded.

Applicable law: Data Privacy Act of 2012 (RA 10173) and its implementing rules. Health information is sensitive personal information, so processing needs a lawful basis such as consent or medical treatment under the Act, plus stronger safeguards.

## 1. Who is who
- Each clinic organisation is the Personal Information Controller (PIC) for its patients. NetSolar, as operator of ClinicQ, is a Personal Information Processor (PIP) unless it decides purposes itself. A data processing agreement is needed between NetSolar and each clinic. [ ]
- DPO for NetSolar: [name, email]. Each clinic names its own DPO. [ ]
- NPC registration of the data processing system and the DPO: required when thresholds in NPC rules are met; DPO to confirm. [ ]

## 2. Data inventory
| Data | Source | Sensitive | Where kept | Retention (proposed, DPO to set) |
|---|---|---|---|---|
| Name, birthdate, mobile, email | Patient / front desk / import | Personal | Patient table | While active record + [ ] years |
| Visit records, uploaded lab files, prescriptions | Doctor / patient upload | Sensitive (health) | Documents (files encrypted at rest in production) | Per DOH/clinic record-keeping rules [ ] |
| Appointment, queue tickets | System | Personal | Appointment/Ticket | [ ] |
| Payments, receipts, HMO letters of authority | Cashier | Personal, financial | Bill/Payment | Per BIR rules [ ] |
| Login credentials | Users | Personal | Salted scrypt hashes only | While account exists |
| Audit log | System | Personal | Audit table | [ ] |
| Online consult video | Not recorded by design | — | Not stored | none |

## 3. Safeguards already in the software
- Access by role and by doctor assignment; secretaries see only doctors they are assigned to, with per-permission switches.
- Tenant isolation: every query is filtered by tenant (row-level security in the SQL design; tenant checks in the Node server).
- Documents can be set to NORMAL, DOCTOR_REVIEW or SENSITIVE release; patient uploads wait for doctor review.
- Secure share links need an SMS code plus birthdate and lock after repeated wrong tries; links expire.
- File uploads are checked by content (magic bytes), type and size.
- Passwords hashed with scrypt; login lock after 5 failures; OTP expiry and try limits; per-IP rate limits; security headers.
- Audit log of sensitive actions; refunds and voids need a second person.
- Prescriptions carry PRC/PTR numbers and a public verify page that shows only patient initials.
- No video recording.

## 4. Gaps that must be closed before go-live
1. Encryption at rest for uploaded files and database (TDE on SQL Server; encrypted disk or blob storage). The Node pilot store is a plain SQLite file and plain files.
2. TLS everywhere, HSTS, and secrets in a vault (JWT_SECRET, PayMongo, SMS keys).
3. Consent text and privacy notice shown at sign-up and at the front desk, in English and Filipino. [wording by DPO]
4. Data subject rights process: access, correction, erasure/blocking, portability, objection. Admin tools for export and deletion are NOT built yet.
5. Breach response plan: notify NPC and affected patients within 72 hours of knowledge of a notifiable breach; incident log and contact tree. [ ]
6. Backups, restore test, and log retention settings.
7. Penetration test and dependency scan by an independent party.
8. Processor/sub-processor list and agreements: PayMongo, SMS provider, Expo push, Jitsi host, cloud host. Cross-border transfers to be assessed. [ ]
9. Telehealth rules: confirm current DOH, PRC and Medical Board requirements for online consults and e-prescriptions with the clinic's lawyer. [ ]
10. Minors and persons who cannot consent: guardian consent flow is not built.

## 5. Risk register (starter)
| Risk | Likelihood | Impact | Control | Owner |
|---|---|---|---|---|
| Lost or shared staff password | Medium | High | Lockout, role limits, audit; add MFA for admins | [ ] |
| Wrong patient auto-linked | Low | High | Match needs mobile + birthdate + last name; manual claim code otherwise | [ ] |
| Leaked share link | Medium | Medium | OTP + birthdate, expiry, lockout | [ ] |
| Cloud misconfiguration | Medium | High | Infrastructure review, private storage, TDE | [ ] |
| Staff browsing records without need | Medium | High | Assignment limits, audit review monthly | [ ] |

## 6. Sign-off
DPO: ______  Clinic owner: ______  Date: ______
