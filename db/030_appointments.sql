-- Appointments, waitlist, booking settings, online consultation (payments, rooms) and e-prescriptions.
-- Runs after 001..004 (and the other modules' scripts). Only appt.* and tele.* are changed. Money is whole centavos.
SET NOCOUNT ON; SET QUOTED_IDENTIFIER ON; SET ANSI_NULLS ON;
GO

-- ---- Booking settings: one row per tenant, Node's field names and defaults (a tenant without a row uses the defaults) ----
DECLARE @sql NVARCHAR(MAX) = N'';
SELECT @sql += N'ALTER TABLE appt.BookingSetting DROP CONSTRAINT ' + QUOTENAME(dc.name) + N';' FROM sys.default_constraints dc WHERE dc.parent_object_id = OBJECT_ID('appt.BookingSetting');
EXEC (@sql);
GO
ALTER TABLE appt.BookingSetting DROP COLUMN AdvanceDaysMax, CancelCutoffHours, NoShowStrikeLimit, CheckInOpenMinutes, CheckInLateMinutes;
GO
ALTER TABLE appt.BookingSetting ADD
  CancelHoursFree INT NOT NULL CONSTRAINT DF_BS_CancelHoursFree DEFAULT 2, MinLeadMinutes INT NOT NULL CONSTRAINT DF_BS_MinLead DEFAULT 30, MaxDaysAhead INT NOT NULL CONSTRAINT DF_BS_MaxDays DEFAULT 60,
  CheckInBeforeMin INT NOT NULL CONSTRAINT DF_BS_CiBefore DEFAULT 60, CheckInAfterMin INT NOT NULL CONSTRAINT DF_BS_CiAfter DEFAULT 15, NoShowStrikes INT NOT NULL CONSTRAINT DF_BS_Strikes DEFAULT 3,
  NoShowWindowDays INT NOT NULL CONSTRAINT DF_BS_Window DEFAULT 90, NoShowAction VARCHAR(10) NOT NULL CONSTRAINT DF_BS_Action DEFAULT 'DESK_ONLY' CONSTRAINT CK_BS_Action CHECK (NoShowAction IN ('DESK_ONLY','NONE')),
  HoldMinutes INT NOT NULL CONSTRAINT DF_BS_Hold DEFAULT 15, OfferMinutes INT NOT NULL CONSTRAINT DF_BS_Offer DEFAULT 15,
  CONSTRAINT CK_BS_Ranges CHECK (CancelHoursFree BETWEEN 0 AND 100000 AND MinLeadMinutes BETWEEN 0 AND 100000 AND MaxDaysAhead BETWEEN 0 AND 100000 AND CheckInBeforeMin BETWEEN 0 AND 100000 AND CheckInAfterMin BETWEEN 0 AND 100000
    AND NoShowStrikes BETWEEN 0 AND 100000 AND NoShowWindowDays BETWEEN 0 AND 100000 AND HoldMinutes BETWEEN 0 AND 100000 AND OfferMinutes BETWEEN 0 AND 100000);
GO

-- ---- Appointments ----
-- The old UX_Appt_Slot allowed one booking per slot; slot capacity (clinic.Schedule.Capacity) can be higher, so capacity is enforced by the API
-- under an application lock per doctor + clinic + slot (sp_getapplock inside the booking transaction). The two unique indexes below are the
-- database-level guard for "one patient cannot hold two appointments at the same time".
DROP INDEX UX_Appt_Slot ON appt.Appointment;
GO
ALTER TABLE appt.Appointment ALTER COLUMN PatientId INT NULL;   -- Node bookings can be name-only (desk), or a patient account without a linked record
GO
ALTER TABLE appt.Appointment ADD
  UserId INT NULL CONSTRAINT FK_Appt_User REFERENCES sec.UserAccount(UserId),
  PatientName NVARCHAR(120) NULL, Mobile VARCHAR(20) NULL, Note NVARCHAR(500) NOT NULL CONSTRAINT DF_Appt_Note DEFAULT N'',
  FeeCentavos BIGINT NOT NULL CONSTRAINT DF_Appt_Fee DEFAULT 0,
  SlotDate DATE NOT NULL CONSTRAINT DF_Appt_SlotDate DEFAULT '1900-01-01',      -- branch-local date and time of the slot, as the screens show them
  SlotTime CHAR(5) NOT NULL CONSTRAINT DF_Appt_SlotTime DEFAULT '00:00',
  HoldUntil DATETIME2 NULL, Refund VARCHAR(4) NULL CONSTRAINT CK_Appt_Refund CHECK (Refund IN ('NONE','FULL')), NeedsRefund BIT NOT NULL CONSTRAINT DF_Appt_NeedsRefund DEFAULT 0,
  Reminders VARCHAR(20) NOT NULL CONSTRAINT DF_Appt_Reminders DEFAULT '',        -- comma list of the reminders already sent: 24h,1h
  CancelledAt DATETIME2 NULL, CheckedInAt DATETIME2 NULL, WalkInConversion BIT NOT NULL CONSTRAINT DF_Appt_Walk DEFAULT 0,
  CheckoutId VARCHAR(60) NULL, CreatedBy INT NULL, UpdatedAt DATETIME2 NOT NULL CONSTRAINT DF_Appt_Upd DEFAULT SYSUTCDATETIME();
GO
CREATE INDEX IX_Appt_Slot ON appt.Appointment (DoctorId, ClinicId, SlotStart) INCLUDE (Status);
CREATE INDEX IX_Appt_User ON appt.Appointment (UserId, SlotStart) WHERE UserId IS NOT NULL;
CREATE INDEX IX_Appt_Day ON appt.Appointment (TenantId, SlotDate, DoctorId);
CREATE INDEX IX_Appt_Status ON appt.Appointment (Status, SlotStart) INCLUDE (TenantId, HoldUntil);
CREATE UNIQUE INDEX UX_Appt_UserSlot ON appt.Appointment (UserId, SlotStart) WHERE UserId IS NOT NULL AND Status IN ('PENDING_PAYMENT','BOOKED','CHECKED_IN');
CREATE UNIQUE INDEX UX_Appt_PatientSlot ON appt.Appointment (PatientId, SlotStart) WHERE PatientId IS NOT NULL AND Status IN ('PENDING_PAYMENT','BOOKED','CHECKED_IN');
GO

-- ---- Waitlist ----
ALTER TABLE appt.Waitlist ALTER COLUMN PatientId INT NULL;
GO
ALTER TABLE appt.Waitlist ADD
  TenantId INT NOT NULL CONSTRAINT DF_Wait_Tenant DEFAULT 0, UserId INT NULL CONSTRAINT FK_Wait_User REFERENCES sec.UserAccount(UserId), Mobile VARCHAR(20) NULL, Name NVARCHAR(120) NULL,
  Status VARCHAR(8) NOT NULL CONSTRAINT DF_Wait_Status DEFAULT 'WAITING' CONSTRAINT CK_Wait_Status CHECK (Status IN ('WAITING','OFFERED','BOOKED','EXPIRED')),
  OfferTime CHAR(5) NULL, CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_Wait_Created DEFAULT SYSUTCDATETIME();
GO
CREATE UNIQUE INDEX UX_Wait_UserDay ON appt.Waitlist (UserId, DoctorId, WantedDate) WHERE UserId IS NOT NULL AND Status IN ('WAITING','OFFERED');
CREATE INDEX IX_Wait_Queue ON appt.Waitlist (DoctorId, ClinicId, WantedDate, Status, CreatedAt);
GO

-- ---- Online consultation ----
ALTER TABLE tele.OnlinePayment ADD TenantId INT NOT NULL CONSTRAINT DF_OP_Tenant DEFAULT 0, RefundedCentavos BIGINT NOT NULL CONSTRAINT DF_OP_Refunded DEFAULT 0, PaidAt DATETIME2 NULL, UpdatedAt DATETIME2 NOT NULL CONSTRAINT DF_OP_Upd DEFAULT SYSUTCDATETIME();
GO
DECLARE @ck NVARCHAR(MAX) = N'';
SELECT @ck += N'ALTER TABLE tele.OnlinePayment DROP CONSTRAINT ' + QUOTENAME(name) + N';' FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID('tele.OnlinePayment');
EXEC (@ck);
GO
ALTER TABLE tele.OnlinePayment ADD CONSTRAINT CK_OP_Status CHECK (Status IN ('PENDING','PAID','FAILED','REFUNDING','REFUNDED','LATE'));
CREATE INDEX IX_OP_Appt ON tele.OnlinePayment (AppointmentId, CreatedAt);
GO
ALTER TABLE tele.Consult ADD TenantId INT NOT NULL CONSTRAINT DF_Consult_Tenant DEFAULT 0, Status VARCHAR(12) NOT NULL CONSTRAINT DF_Consult_Status DEFAULT 'SCHEDULED' CONSTRAINT CK_Consult_Status CHECK (Status IN ('SCHEDULED','WAITING','IN_PROGRESS','ENDED')),
  PatientIn DATETIME2 NULL, DoctorIn DATETIME2 NULL;
GO

-- ---- E-prescriptions ----
ALTER TABLE tele.Prescription ALTER COLUMN PatientId INT NULL;
GO
ALTER TABLE tele.Prescription ADD PatientName NVARCHAR(120) NULL, AppointmentId INT NULL CONSTRAINT FK_Rx_Appt REFERENCES appt.Appointment(AppointmentId), Notes NVARCHAR(1000) NOT NULL CONSTRAINT DF_Rx_Notes DEFAULT N'',
  PrcNo VARCHAR(20) NULL, PtrNo VARCHAR(20) NULL, CONSTRAINT CK_Rx_Status CHECK (Status IN ('ACTIVE','CANCELLED'));
CREATE INDEX IX_Rx_Patient ON tele.Prescription (PatientId);
CREATE INDEX IX_Rx_Appt ON tele.Prescription (AppointmentId);
GO

-- ---- Row-level security for the tenant tables of this module (appt.Appointment and tele.Prescription are already covered by 004) ----
ALTER SECURITY POLICY sec.TenantPolicy
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON appt.BookingSetting,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON appt.Waitlist,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON tele.OnlinePayment,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON tele.Consult;
GO
