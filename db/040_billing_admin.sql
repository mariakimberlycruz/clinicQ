-- ClinicQ: billing ledger, admin (CSV import, voice settings) and platform (plans, tenants). Runs after 001..004 (and after the other modules' scripts by number).
-- Owns: bill.*, sys2.*, org.Tenant (extra columns only).
--
-- LEDGER DESIGN (bill.Payment is an append-only ledger):
--   * a payment is a row with RefundOfPaymentId NULL; a refund is another row with RefundOfPaymentId set (amount stays positive, approver required and different from the cashier: CK_Refund_Approver).
--   * "refunded so far" and a payment's status (SUCCEEDED / PARTIAL_REFUND / REFUNDED) are derived from the refund rows; nothing is updated in place.
--   * bill.Bill.Status is a cache of what the ledger says (OPEN / PARTIAL / PAID / REFUNDED) plus the explicit VOID state. It is recomputed in the same transaction that writes the ledger row, under an UPDLOCK on the bill row.
--   * receipt numbers: 'OR-<year>-<6 digits>' for payments, 'RF-<year>-<6 digits>' for refunds, taken from bill.ReceiptCounter (one counter per prefix and UTC year for the whole system,
--     so the globally UNIQUE ReceiptNo can never collide between organisations). The counter row is updated in the payment's own transaction, so a rolled-back payment gives its number back (no gaps).
SET NOCOUNT ON; SET QUOTED_IDENTIFIER ON; SET ANSI_NULLS ON;
GO
-- ---------- bill.Bill ----------
ALTER TABLE bill.Bill ALTER COLUMN PatientId INT NULL;   -- a Node bill may have only a patient name
GO
DECLARE @ck NVARCHAR(200) = (SELECT TOP 1 name FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID('bill.Bill') AND definition LIKE '%Status%');
IF @ck IS NOT NULL EXEC('ALTER TABLE bill.Bill DROP CONSTRAINT [' + @ck + ']');
GO
ALTER TABLE bill.Bill ADD
  TicketId BIGINT NULL, PatientName NVARCHAR(120) NULL, PriorityClass VARCHAR(12) NOT NULL CONSTRAINT DF_Bill_Priority DEFAULT 'NONE', CreatedBy INT NULL, VoidReason NVARCHAR(200) NULL, VoidedAt DATETIME2 NULL, VoidApprovedBy INT NULL,
  HmoCompany NVARCHAR(80) NULL, LoaValidUntil DATE NULL, HmoBy INT NULL,                       -- HmoCentavos = the LOA coverage cap; LoaNo = the LOA number
  DiscountJson NVARCHAR(MAX) NULL,                                                               -- the discount as granted (copied from the rule or entered manually); NULL = none
  VatMode VARCHAR(10) NULL, VatRate FLOAT NULL;                                                  -- VAT rule frozen at the first payment; NULL = follow the current setting
GO
ALTER TABLE bill.Bill ADD CONSTRAINT CK_Bill_Status CHECK (Status IN ('OPEN','PARTIAL','PAID','VOID','REFUNDED'));
ALTER TABLE bill.Bill ADD CONSTRAINT CK_Bill_Discount CHECK (DiscountJson IS NULL OR ISJSON(DiscountJson) = 1);
ALTER TABLE bill.Bill ADD CONSTRAINT CK_Bill_Vat CHECK (VatMode IS NULL OR VatMode IN ('NONE','INCLUSIVE','EXCLUSIVE'));
ALTER TABLE bill.Bill ADD CONSTRAINT FK_Bill_Ticket FOREIGN KEY (TicketId) REFERENCES q.Ticket(TicketId);
-- one live bill per ticket, enforced by the database (a voided bill frees the ticket)
CREATE UNIQUE INDEX UX_Bill_Ticket ON bill.Bill (TicketId) WHERE TicketId IS NOT NULL AND Status <> 'VOID';
CREATE INDEX IX_Bill_Tenant ON bill.Bill (TenantId, BillId) INCLUDE (Status, CreatedAt);
GO
-- ---------- bill.BillLine ----------
ALTER TABLE bill.BillLine ADD TenantId INT NULL, ItemId INT NULL REFERENCES bill.PriceItem(ItemId), ItemName NVARCHAR(120) NULL, AddedBy INT NULL;
GO
UPDATE l SET TenantId = b.TenantId FROM bill.BillLine l JOIN bill.Bill b ON b.BillId = l.BillId;
ALTER TABLE bill.BillLine ALTER COLUMN TenantId INT NOT NULL;
ALTER TABLE bill.BillLine ADD CONSTRAINT CK_BillLine_Qty CHECK (Qty BETWEEN 1 AND 99);
GO
-- ---------- bill.Payment (the ledger) ----------
ALTER TABLE bill.Payment ADD TenantId INT NULL, Reference VARCHAR(60) NULL, Reason NVARCHAR(200) NULL;
GO
UPDATE p SET TenantId = b.TenantId FROM bill.Payment p JOIN bill.Bill b ON b.BillId = p.BillId;
ALTER TABLE bill.Payment ALTER COLUMN TenantId INT NOT NULL;
ALTER TABLE bill.Payment ADD CONSTRAINT CK_Payment_Amount CHECK (AmountCentavos > 0);
ALTER TABLE bill.Payment ADD CONSTRAINT CK_Payment_Method CHECK (Method IN ('CASH','CARD','EWALLET'));
CREATE INDEX IX_Payment_Bill ON bill.Payment (BillId) INCLUDE (RefundOfPaymentId, AmountCentavos);
CREATE INDEX IX_Payment_Refund ON bill.Payment (RefundOfPaymentId) WHERE RefundOfPaymentId IS NOT NULL;
CREATE INDEX IX_Payment_Day ON bill.Payment (TenantId, At);
GO
CREATE TABLE bill.ReceiptCounter (Prefix CHAR(2) NOT NULL, [Year] SMALLINT NOT NULL, LastValue INT NOT NULL, PRIMARY KEY (Prefix, [Year]));
GO
-- ---------- import batches ----------
CREATE TABLE sys2.ImportBatchItem (BatchId INT NOT NULL REFERENCES sys2.ImportBatch(BatchId), Entity VARCHAR(10) NOT NULL CHECK (Entity IN ('USER','PATIENT','ROOM')), EntityId INT NOT NULL, TenantId INT NOT NULL, PRIMARY KEY (BatchId, Entity, EntityId));
GO
-- ---------- plans and tenants ----------
ALTER TABLE org.Tenant ADD TrialEndsAt DATETIME2 NULL;
ALTER TABLE sys2.[Plan] ADD Code VARCHAR(12) NULL, TrialDays SMALLINT NULL, AddOnsJson NVARCHAR(MAX) NOT NULL CONSTRAINT DF_Plan_AddOns DEFAULT '[]', IsPublished BIT NOT NULL CONSTRAINT DF_Plan_Pub DEFAULT 0, NoCharge BIT NOT NULL CONSTRAINT DF_Plan_NoCharge DEFAULT 0, PriceEffectiveFrom DATETIME2 NULL;
GO
-- prices stay NULL until the owner decides (PD-2); the Pilot plan is always free
INSERT sys2.[Plan] (Name, MonthlyCentavos, Code, IsPublished, NoCharge) VALUES (N'Pilot', 0, 'PILOT', 1, 1);
INSERT sys2.[Plan] (Name, MonthlyCentavos, Code) VALUES (N'Starter', NULL, 'STARTER'), (N'Plus', NULL, 'PLUS'), (N'Enterprise', NULL, 'ENTERPRISE');
ALTER TABLE sys2.[Plan] ALTER COLUMN Code VARCHAR(12) NOT NULL;
GO
CREATE UNIQUE INDEX UX_Plan_Code ON sys2.[Plan] (Code);
ALTER TABLE sys2.[Plan] ADD CONSTRAINT CK_Plan_PilotFree CHECK (Code <> 'PILOT' OR (MonthlyCentavos = 0 AND NoCharge = 1));
ALTER TABLE sys2.[Plan] ADD CONSTRAINT CK_Plan_PublishNeedsPrice CHECK (IsPublished = 0 OR MonthlyCentavos IS NOT NULL);
ALTER TABLE sys2.[Plan] ADD CONSTRAINT CK_Plan_Trial CHECK (TrialDays IS NULL OR TrialDays BETWEEN 0 AND 90);
ALTER TABLE sys2.[Plan] ADD CONSTRAINT CK_Plan_Price CHECK (MonthlyCentavos IS NULL OR MonthlyCentavos >= 0);
INSERT sys2.TenantPlan (TenantId, PlanId, StartsOn) SELECT t.TenantId, p.PlanId, CAST(SYSUTCDATETIME() AS DATE) FROM org.Tenant t CROSS JOIN sys2.[Plan] p WHERE p.Code = 'PILOT';
-- users that a tenant deactivation switched off (so reactivating the tenant restores exactly those, not users an admin had disabled on purpose)
CREATE TABLE sys2.TenantDeactivatedUser (TenantId INT NOT NULL, UserId INT NOT NULL REFERENCES sec.UserAccount(UserId), PRIMARY KEY (TenantId, UserId));
GO
-- ---------- row-level security ----------
ALTER SECURITY POLICY sec.TenantPolicy
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON bill.BillLine,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON bill.Payment,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON bill.[Rule],
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON sys2.VoiceSetting,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON sys2.ImportBatchItem,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON sys2.TenantPlan,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON sys2.TenantDeactivatedUser,
  ADD BLOCK PREDICATE sec.fn_TenantFilter(TenantId) ON bill.Bill AFTER INSERT,
  ADD BLOCK PREDICATE sec.fn_TenantFilter(TenantId) ON bill.BillLine AFTER INSERT,
  ADD BLOCK PREDICATE sec.fn_TenantFilter(TenantId) ON bill.Payment AFTER INSERT,
  ADD BLOCK PREDICATE sec.fn_TenantFilter(TenantId) ON bill.PriceItem AFTER INSERT,
  ADD BLOCK PREDICATE sec.fn_TenantFilter(TenantId) ON bill.[Rule] AFTER INSERT,
  ADD BLOCK PREDICATE sec.fn_TenantFilter(TenantId) ON sys2.VoiceSetting AFTER INSERT,
  ADD BLOCK PREDICATE sec.fn_TenantFilter(TenantId) ON sys2.ImportBatch AFTER INSERT,
  ADD BLOCK PREDICATE sec.fn_TenantFilter(TenantId) ON sys2.ImportBatchItem AFTER INSERT;
GO
