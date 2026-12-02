-- Demo seed: one tenant, one branch, three services, four rooms, priority classes.
INSERT org.Tenant (Name) VALUES (N'Demo Clinic Group');            DECLARE @t INT = SCOPE_IDENTITY();
EXEC sp_set_session_context N'TenantId', @t;
INSERT org.Branch (TenantId, Name) VALUES (@t, N'Demo Branch');    DECLARE @b INT = SCOPE_IDENTITY();
INSERT cfg.Service (TenantId, BranchId, Code, Name) VALUES (@t,@b,'CON',N'Consultation'),(@t,@b,'LAB',N'Laboratory'),(@t,@b,'CSH',N'Cashier');
INSERT cfg.NumberingRule (ServiceId, TenantId, Prefix) SELECT ServiceId, TenantId, Code FROM cfg.Service;   -- defaults: {PP}{PREFIX}-{NNN}, 3 digits, restart DAILY, own counter per service
INSERT cfg.Shift (TenantId, BranchId, Name, StartTime, EndTime) VALUES (@t,@b,N'Morning','06:00','14:00'),(@t,@b,N'Afternoon','14:00','22:00'),(@t,@b,N'Night','22:00','06:00');
INSERT cfg.CallOrderRule (TenantId, BranchId, Seq, RuleCode, IsEnabled, LeadMinutes, MaxWaitMinutes, Tiebreak) VALUES
 (@t,@b,1,'EMERGENCY',1,NULL,NULL,NULL),(@t,@b,2,'APPOINTMENT_DUE',1,5,NULL,NULL),(@t,@b,3,'WAIT_OVER',0,NULL,45,NULL),(@t,@b,4,'PRIORITY_RATIO',1,NULL,NULL,NULL),(@t,@b,5,'FIFO',1,NULL,NULL,'OLDEST_FIRST');
INSERT cfg.PriorityClass (PriorityClassCode, TenantId, Label, Rank, RatioEvery) VALUES
 ('EMERGENCY',@t,N'Emergency',0,NULL),('PWD',@t,N'PWD',1,2),('SENIOR',@t,N'Senior',1,2),('PREGNANT',@t,N'Pregnant',1,2);
INSERT cfg.ServicePoint (TenantId, BranchId, Name) VALUES (@t,@b,N'Room 1'),(@t,@b,N'Room 2'),(@t,@b,N'Lab Bay'),(@t,@b,N'Cashier 1');
INSERT cfg.ServicePointService (ServicePointId, ServiceId, TenantId)
  SELECT sp.ServicePointId, s.ServiceId, @t FROM cfg.ServicePoint sp JOIN cfg.Service s ON
   (sp.Name IN (N'Room 1',N'Room 2') AND s.Code='CON') OR (sp.Name=N'Lab Bay' AND s.Code='LAB') OR (sp.Name=N'Cashier 1' AND s.Code='CSH');
GO
