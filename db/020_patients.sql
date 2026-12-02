-- Patients area: records, documents (files live on disk, never here), release rules, claim codes, upload links, secure share links.
-- Runs after 001..004 through sqlcmd -I -b. Only pat.Document, pat.ClaimCode, pat.UploadLink, pat.ShareLink (+ indexes on pat.Patient) are changed.
SET NOCOUNT ON; SET QUOTED_IDENTIFIER ON; SET ANSI_NULLS ON;
GO

-- ---- pat.Document: status values of the dev server (HELD / RELEASED / PENDING_REVIEW / REJECTED), a place for patient uploads without a patient yet ----
DECLARE @sql NVARCHAR(MAX) = N'';
SELECT @sql += N'ALTER TABLE pat.Document DROP CONSTRAINT ' + QUOTENAME(name) + N';' FROM sys.check_constraints
  WHERE parent_object_id = OBJECT_ID(N'pat.Document') AND parent_column_id = COLUMNPROPERTY(OBJECT_ID(N'pat.Document'), 'Status', 'ColumnId');
SELECT @sql += N'ALTER TABLE pat.Document DROP CONSTRAINT ' + QUOTENAME(name) + N';' FROM sys.default_constraints
  WHERE parent_object_id = OBJECT_ID(N'pat.Document') AND parent_column_id IN (COLUMNPROPERTY(OBJECT_ID(N'pat.Document'), 'Status', 'ColumnId'), COLUMNPROPERTY(OBJECT_ID(N'pat.Document'), 'Source', 'ColumnId'));
EXEC sp_executesql @sql;
GO
ALTER TABLE pat.Document ALTER COLUMN Status VARCHAR(16) NOT NULL;
ALTER TABLE pat.Document ALTER COLUMN Source VARCHAR(20) NOT NULL;
ALTER TABLE pat.Document ALTER COLUMN PatientId INT NULL;      -- an upload by link / app may arrive before a record is chosen
GO
ALTER TABLE pat.Document ADD CONSTRAINT DF_Document_Status DEFAULT 'RELEASED' FOR Status;
ALTER TABLE pat.Document ADD CONSTRAINT DF_Document_Source DEFAULT 'CLINIC' FOR Source;
ALTER TABLE pat.Document ADD CONSTRAINT CK_Document_Status CHECK (Status IN ('HELD','RELEASED','PENDING_REVIEW','REJECTED'));
ALTER TABLE pat.Document ADD CONSTRAINT CK_Document_Source CHECK (Source IN ('CLINIC','PATIENT_UPLOAD'));
ALTER TABLE pat.Document ADD Kind VARCHAR(20) NOT NULL CONSTRAINT DF_Document_Kind DEFAULT 'OTHER',
  FileName NVARCHAR(80) NOT NULL CONSTRAINT DF_Document_FileName DEFAULT 'file',      -- display name only (sanitised); the file on disk is named by StoragePath (a random GUID)
  Note NVARCHAR(500) NULL, UploaderUserId INT NULL, UploaderName NVARCHAR(120) NULL, UploaderMobile VARCHAR(20) NULL,
  CreatedBy INT NULL, ReleasedBy INT NULL, ReleasedAt DATETIME2 NULL, ReviewedBy INT NULL, ReviewedAt DATETIME2 NULL, ReviewNote NVARCHAR(500) NULL;
GO
CREATE INDEX IX_Document_Patient ON pat.Document (PatientId, Status);
CREATE INDEX IX_Document_Pending ON pat.Document (TenantId, DoctorId) WHERE Status = 'PENDING_REVIEW';
GO

-- ---- Claim codes: the Code column holds a truncated SHA-256 of the code the staff member reads out, never the code itself ----
ALTER TABLE pat.ClaimCode ADD TenantId INT NULL REFERENCES org.Tenant, CreatedBy INT NULL, CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_ClaimCode_CreatedAt DEFAULT SYSUTCDATETIME();
GO

-- ---- Upload links: Token holds SHA-256 (hex) of the link token ----
ALTER TABLE pat.UploadLink ADD TenantId INT NULL REFERENCES org.Tenant, CreatedBy INT NULL, CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_UploadLink_CreatedAt DEFAULT SYSUTCDATETIME();
ALTER TABLE pat.UploadLink ADD CONSTRAINT FK_UploadLink_Doctor FOREIGN KEY (DoctorId) REFERENCES clinic.Doctor(DoctorId);
ALTER TABLE pat.UploadLink ADD CONSTRAINT FK_UploadLink_Patient FOREIGN KEY (PatientId) REFERENCES pat.Patient(PatientId);
GO

-- ---- Share links: Token holds SHA-256 (hex) of the link token; the one-time code is stored only as a hash ----
ALTER TABLE pat.ShareLink ADD TenantId INT NULL REFERENCES org.Tenant, CreatedBy INT NULL, CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_ShareLink_CreatedAt DEFAULT SYSUTCDATETIME(),
  OtpHash BINARY(32) NULL, OtpExpiresAt DATETIME2 NULL, OtpSentAt DATETIME2 NULL;
ALTER TABLE pat.ShareLink ADD CONSTRAINT FK_ShareLink_Patient FOREIGN KEY (PatientId) REFERENCES pat.Patient(PatientId);
GO

-- ---- Patient indexes: the sign-up linking looks records up by mobile across organisations; the app looks them up by account ----
CREATE INDEX IX_Patient_Mobile ON pat.Patient (Mobile) INCLUDE (UserId, Birthdate, LastName, TenantId);
CREATE INDEX IX_Patient_User ON pat.Patient (UserId) WHERE UserId IS NOT NULL;
GO

ALTER SECURITY POLICY sec.TenantPolicy
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON pat.ClaimCode,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON pat.UploadLink,
  ADD FILTER PREDICATE sec.fn_TenantFilter(TenantId) ON pat.ShareLink;
GO
