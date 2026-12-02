-- Sign-in tokens issued before this moment are no longer accepted. Bumped on password change/reset and on deactivation.
SET NOCOUNT ON; SET QUOTED_IDENTIFIER ON; SET ANSI_NULLS ON;
GO
ALTER TABLE sec.UserAccount ADD TokensValidFrom DATETIME2 NOT NULL CONSTRAINT DF_UserAccount_TokensValidFrom DEFAULT '2000-01-01';
GO
