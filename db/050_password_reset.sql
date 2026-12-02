-- Password reset / invitation links. Only the SHA-256 of the token is stored; the token itself goes out in the email and is never kept.
-- Single use (UsedAt), expiring (ExpiresAt). No row-level security: a link is redeemed by whoever holds the token, so it is looked up by hash on a platform connection.
SET NOCOUNT ON; SET QUOTED_IDENTIFIER ON; SET ANSI_NULLS ON;
GO
CREATE TABLE sec.PasswordReset (
  TokenHash BINARY(32) NOT NULL PRIMARY KEY,
  UserId INT NOT NULL REFERENCES sec.UserAccount,
  Purpose VARCHAR(8) NOT NULL CHECK (Purpose IN ('RESET','INVITE')),
  CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  ExpiresAt DATETIME2 NOT NULL,
  UsedAt DATETIME2 NULL);
CREATE INDEX IX_PasswordReset_User ON sec.PasswordReset (UserId, CreatedAt);
GO
