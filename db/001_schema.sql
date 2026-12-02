-- ClinicQ Release 1 schema (SQL Server 2022). Run in an empty database.
-- NOTE: written to BRS v1.3 §8; NOT executed in the authoring sandbox (no SQL Server available). Run 001..003 on a dev DB first.
SET NOCOUNT ON; SET QUOTED_IDENTIFIER ON; SET ANSI_NULLS ON;
GO
CREATE SCHEMA org;
GO
CREATE SCHEMA cfg;
GO
CREATE SCHEMA q;
GO
CREATE SCHEMA sec;
GO

CREATE TABLE org.Tenant (TenantId INT IDENTITY PRIMARY KEY, Name NVARCHAR(120) NOT NULL, IsActive BIT NOT NULL DEFAULT 1, CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME());
CREATE TABLE org.Branch (BranchId INT IDENTITY PRIMARY KEY, TenantId INT NOT NULL REFERENCES org.Tenant, Name NVARCHAR(120) NOT NULL, TimeZoneId VARCHAR(60) NOT NULL DEFAULT 'Singapore Standard Time', IsActive BIT NOT NULL DEFAULT 1, Code VARCHAR(10) NULL, Address NVARCHAR(200) NULL);

CREATE TABLE cfg.Service (ServiceId INT IDENTITY PRIMARY KEY, TenantId INT NOT NULL REFERENCES org.Tenant, BranchId INT NOT NULL REFERENCES org.Branch,
  Code VARCHAR(8) NOT NULL, Name NVARCHAR(80) NOT NULL, DefaultMinutes SMALLINT NOT NULL DEFAULT 8, IsActive BIT NOT NULL DEFAULT 1, CONSTRAINT UQ_Service UNIQUE (BranchId, Code));
CREATE TABLE cfg.NumberingRule (ServiceId INT PRIMARY KEY REFERENCES cfg.Service, TenantId INT NOT NULL, Prefix VARCHAR(8) NOT NULL, PriorityPrefix VARCHAR(5) NULL DEFAULT 'P',
  Format VARCHAR(40) NOT NULL DEFAULT '{PP}{PREFIX}-{NNN}',          -- tokens: {PP} {PREFIX} {NNN} {SERIES} {SVC} {BR} {YYYY} {YY} {MM} {DD} {WW} {SHIFT}; {NNN} required
  PadLength TINYINT NOT NULL DEFAULT 3 CHECK (PadLength BETWEEN 1 AND 9), StartAt INT NOT NULL DEFAULT 1,
  ResetPolicy VARCHAR(8) NOT NULL DEFAULT 'DAILY' CHECK (ResetPolicy IN ('DAILY','WEEKLY','MONTHLY','YEARLY','SHIFT','NEVER','MANUAL')),
  Scope VARCHAR(8) NOT NULL DEFAULT 'SERVICE' CHECK (Scope IN ('SERVICE','BRANCH','SESSION')),   -- BRANCH = one counter shared by all services; SESSION = one per doctor session
  SeparatePrioritySeries BIT NOT NULL DEFAULT 1, MaxValue INT NULL,                    -- MaxValue NULL = no limit (digits widen); else wraps to StartAt
  SkipContaining VARCHAR(40) NULL,                                                     -- comma list, e.g. '4,13'
  CONSTRAINT CK_Numbering_Format CHECK (Format LIKE '%{NNN}%'), CONSTRAINT CK_Numbering_Max CHECK (MaxValue IS NULL OR MaxValue >= StartAt));
CREATE TABLE cfg.Shift (ShiftId INT IDENTITY PRIMARY KEY, TenantId INT NOT NULL, BranchId INT NOT NULL REFERENCES org.Branch, Name NVARCHAR(30) NOT NULL, StartTime TIME(0) NOT NULL, EndTime TIME(0) NOT NULL);  -- EndTime <= StartTime = crosses midnight
CREATE TABLE cfg.NumberingEpoch (ScopeKey VARCHAR(20) NOT NULL, TenantId INT NOT NULL, Epoch INT NOT NULL DEFAULT 0, PRIMARY KEY (TenantId, ScopeKey));  -- 'S<serviceId>' or 'B<branchId>'; bumped by "Restart numbers now"
CREATE TABLE cfg.CallOrderRule (TenantId INT NOT NULL, BranchId INT NOT NULL REFERENCES org.Branch, Seq TINYINT NOT NULL,
  RuleCode VARCHAR(16) NOT NULL CHECK (RuleCode IN ('EMERGENCY','APPOINTMENT_DUE','WAIT_OVER','PRIORITY_RATIO','FIFO')), IsEnabled BIT NOT NULL DEFAULT 1,
  LeadMinutes SMALLINT NULL, MaxWaitMinutes SMALLINT NULL, Tiebreak VARCHAR(12) NULL CHECK (Tiebreak IN ('OLDEST_FIRST','NEWEST_FIRST')),
  PRIMARY KEY (BranchId, Seq), CONSTRAINT UQ_CallOrder_Rule UNIQUE (BranchId, RuleCode));
CREATE TABLE cfg.PriorityClass (PriorityClassCode VARCHAR(12) NOT NULL, TenantId INT NOT NULL REFERENCES org.Tenant, Label NVARCHAR(40) NOT NULL,
  Rank TINYINT NOT NULL, RatioEvery TINYINT NULL, PRIMARY KEY (TenantId, PriorityClassCode));   -- Rank 0 + RatioEvery NULL = always first (BR-05)
CREATE TABLE cfg.ServicePoint (ServicePointId INT IDENTITY PRIMARY KEY, TenantId INT NOT NULL REFERENCES org.Tenant, BranchId INT NOT NULL REFERENCES org.Branch,
  Name NVARCHAR(60) NOT NULL, Status VARCHAR(8) NOT NULL DEFAULT 'OPEN' CHECK (Status IN ('OPEN','BUSY','PAUSED','CLOSED')), CurrentTicketId BIGINT NULL,
  Code VARCHAR(20) NULL, SessionId INT NULL);   -- SessionId = the doctor session currently using this room (FK added in 004)
CREATE TABLE cfg.ServicePointService (ServicePointId INT NOT NULL REFERENCES cfg.ServicePoint, ServiceId INT NOT NULL REFERENCES cfg.Service, TenantId INT NOT NULL, Weight TINYINT NOT NULL DEFAULT 1, PRIMARY KEY (ServicePointId, ServiceId));
CREATE TABLE cfg.Setting (TenantId INT NOT NULL, ScopeType VARCHAR(10) NOT NULL, ScopeId INT NOT NULL, SettingKey VARCHAR(60) NOT NULL, ValueJson NVARCHAR(MAX) NOT NULL,
  PRIMARY KEY (TenantId, ScopeType, ScopeId, SettingKey));  -- Org -> Branch -> Display -> Service/Room inheritance (BR-51)

-- One row per counting period. CounterBase = '<scope>|<period>|e<epoch>' (period = date, ISO week, month, year, date:shift or ALL).
CREATE TABLE q.Counter (CounterBase VARCHAR(60) NOT NULL, Series CHAR(1) NOT NULL, LastValue INT NOT NULL, PRIMARY KEY (CounterBase, Series));
CREATE TABLE q.RatioState (ServiceId INT NOT NULL PRIMARY KEY, TenantId INT NOT NULL, RegularSincePriority INT NOT NULL DEFAULT 0);
CREATE TABLE q.Ticket (TicketId BIGINT IDENTITY PRIMARY KEY, TenantId INT NOT NULL, BranchId INT NOT NULL, ServiceId INT NOT NULL REFERENCES cfg.Service,
  TicketNo VARCHAR(40) NOT NULL, ServiceDate DATE NOT NULL, Series CHAR(1) NOT NULL, CounterBase VARCHAR(60) NOT NULL, PriorityClassCode VARCHAR(12) NOT NULL DEFAULT 'NONE',
  Status VARCHAR(10) NOT NULL DEFAULT 'WAITING' CHECK (Status IN ('WAITING','CALLED','SERVING','DONE','NO_SHOW','CANCELLED')),
  Channel VARCHAR(10) NOT NULL DEFAULT 'KIOSK', PatientName NVARCHAR(120) NULL, Mobile VARCHAR(20) NULL,
  AppointmentSlot DATETIME2 NULL, CheckedIn BIT NOT NULL DEFAULT 1, ServicePointId INT NULL REFERENCES cfg.ServicePoint,
  CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(), CalledAt DATETIME2 NULL, StartedAt DATETIME2 NULL, EndedAt DATETIME2 NULL, RecallCount TINYINT NOT NULL DEFAULT 0,
  ProviderSessionId INT NULL, PatientId INT NULL, AppointmentId INT NULL, ClientRef VARCHAR(40) NULL, IssuedOfflineAt DATETIME2 NULL,   -- FKs added in 004
  IsOpen AS (CASE WHEN Status IN ('WAITING','CALLED','SERVING') THEN CAST(1 AS BIT) ELSE CAST(0 AS BIT) END) PERSISTED);
-- A number may be reused after a restart or wrap-around, but never while another ticket with it is still open in the same counting period.
CREATE UNIQUE INDEX UX_Ticket_OpenNo ON q.Ticket (BranchId, CounterBase, TicketNo) WHERE Status IN ('WAITING','CALLED','SERVING');
CREATE UNIQUE INDEX UX_Ticket_ClientRef ON q.Ticket (TenantId, ClientRef) WHERE ClientRef IS NOT NULL;   -- an offline desk replaying the same request never gets a second number
CREATE INDEX IX_Ticket_Waiting ON q.Ticket (ServiceId, Status, CreatedAt) INCLUDE (PriorityClassCode, AppointmentSlot, CheckedIn, TenantId);
CREATE TABLE q.QueueEvent (EventId BIGINT IDENTITY PRIMARY KEY, TenantId INT NOT NULL, TicketId BIGINT NULL, EventType VARCHAR(24) NOT NULL, ServicePointId INT NULL,
  PayloadJson NVARCHAR(MAX) NULL, CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME());
CREATE INDEX IX_QueueEvent_Id ON q.QueueEvent (TenantId, EventId);
GO
-- Multitenancy: Row-Level Security on SESSION_CONTEXT('TenantId'). The API sets it on every connection (sp_set_session_context).
CREATE FUNCTION sec.fn_TenantFilter(@TenantId INT) RETURNS TABLE WITH SCHEMABINDING AS
  RETURN SELECT 1 AS ok WHERE @TenantId = CAST(SESSION_CONTEXT(N'TenantId') AS INT) OR SESSION_CONTEXT(N'IsPlatform') = CAST(1 AS SQL_VARIANT);
GO
CREATE SECURITY POLICY sec.TenantPolicy
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON org.Branch,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON cfg.Service,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON cfg.NumberingRule,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON cfg.PriorityClass,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON cfg.ServicePoint,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON cfg.ServicePointService,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON cfg.Setting,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON cfg.Shift,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON cfg.NumberingEpoch,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON cfg.CallOrderRule,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON q.RatioState,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON q.Ticket,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON q.QueueEvent,
  ADD BLOCK PREDICATE  sec.fn_TenantFilter(TenantId) ON q.Ticket AFTER INSERT,
  ADD BLOCK PREDICATE  sec.fn_TenantFilter(TenantId) ON q.QueueEvent AFTER INSERT
  WITH (STATE = ON);
GO
