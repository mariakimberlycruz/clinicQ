-- Each organisation can have its own public address for the kiosk, TV and patient pages (set by a platform admin).
SET NOCOUNT ON; SET QUOTED_IDENTIFIER ON; SET ANSI_NULLS ON;
GO
ALTER TABLE org.Tenant ADD PublicHost VARCHAR(100) NULL;
GO
CREATE UNIQUE INDEX UX_Tenant_PublicHost ON org.Tenant (PublicHost) WHERE PublicHost IS NOT NULL;
GO
