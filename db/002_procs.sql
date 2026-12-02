-- Queue engine procedures. Mirrors dev-server/engine.js. NOT executed in the authoring sandbox: run on a dev DB and mirror the dev-server tests.
-- Numbering: flexible layout, reset policy (DAILY/WEEKLY/MONTHLY/YEARLY/SHIFT/NEVER/MANUAL), scope, max/wrap, skip list.
CREATE OR ALTER PROCEDURE q.usp_NextTicketNumber
  @ServiceId INT, @Series CHAR(1), @TicketNo VARCHAR(40) OUTPUT, @CounterBase VARCHAR(60) OUTPUT, @PrefixOverride VARCHAR(5) = NULL, @SessionId INT = NULL,
  @Preview INT = 0,                                        -- > 0: just list the next N numbers, consume nothing (admin screen)
  @UseDraft BIT = 0, @dFormat VARCHAR(40) = NULL, @dPad TINYINT = NULL, @dStart INT = NULL, @dPolicy VARCHAR(8) = NULL, @dScope VARCHAR(8) = NULL, @dSep BIT = NULL, @dMax INT = NULL, @dSkip VARCHAR(40) = NULL   -- try unsaved settings
AS
BEGIN
  SET NOCOUNT ON; SET XACT_ABORT ON;
  DECLARE @tenant INT, @branch INT, @tz VARCHAR(60), @code VARCHAR(8);
  SELECT @tenant = s.TenantId, @branch = s.BranchId, @code = s.Code, @tz = b.TimeZoneId FROM cfg.Service s JOIN org.Branch b ON b.BranchId = s.BranchId WHERE s.ServiceId = @ServiceId;
  DECLARE @prefix VARCHAR(8), @pp VARCHAR(5), @fmt VARCHAR(40), @pad TINYINT, @start INT, @policy VARCHAR(8), @scope VARCHAR(8), @sep BIT, @max INT, @skip VARCHAR(40);
  SELECT @prefix = Prefix, @pp = ISNULL(PriorityPrefix,''), @fmt = Format, @pad = PadLength, @start = StartAt, @policy = ResetPolicy, @scope = Scope, @sep = SeparatePrioritySeries, @max = MaxValue, @skip = SkipContaining
    FROM cfg.NumberingRule WHERE ServiceId = @ServiceId;
  IF @fmt IS NULL THROW 50001, 'No numbering rule for service', 1;
  IF @UseDraft = 1 SELECT @fmt = @dFormat, @pad = @dPad, @start = @dStart, @policy = @dPolicy, @scope = @dScope, @sep = @dSep, @max = @dMax, @skip = @dSkip;
  IF @PrefixOverride IS NOT NULL SET @prefix = @PrefixOverride;                                  -- a doctor's own queue prefix overrides the service prefix

  DECLARE @local DATETIME2 = CAST(SYSUTCDATETIME() AT TIME ZONE 'UTC' AT TIME ZONE @tz AS DATETIME2), @d DATE, @shift NVARCHAR(30) = N'X';
  SET @d = CAST(@local AS DATE);
  IF @policy = 'SHIFT' OR @fmt LIKE '%{SHIFT}%'
  BEGIN
    DECLARE @t TIME(0) = CAST(@local AS TIME(0));
    SELECT TOP (1) @shift = Name, @d = CASE WHEN EndTime <= StartTime AND @t < EndTime THEN DATEADD(DAY, -1, @d) ELSE @d END
      FROM cfg.Shift WHERE BranchId = @branch AND ((StartTime < EndTime AND @t >= StartTime AND @t < EndTime) OR (StartTime >= EndTime AND (@t >= StartTime OR @t < EndTime)));
  END
  DECLARE @isoWeek INT = DATEPART(ISO_WEEK, @local), @isoYear INT = YEAR(DATEADD(DAY, 26 - DATEPART(ISO_WEEK, @local), @local));
  DECLARE @period VARCHAR(30) = CASE @policy
      WHEN 'DAILY'   THEN CONVERT(VARCHAR(10), CAST(@local AS DATE), 23)
      WHEN 'WEEKLY'  THEN CONCAT(@isoYear, '-W', RIGHT('0' + CAST(@isoWeek AS VARCHAR(2)), 2))
      WHEN 'MONTHLY' THEN CONVERT(VARCHAR(7), @local, 23)
      WHEN 'YEARLY'  THEN CAST(YEAR(@local) AS VARCHAR(4))
      WHEN 'SHIFT'   THEN CONCAT(CONVERT(VARCHAR(10), @d, 23), ':', @shift)
      ELSE 'ALL' END;                                              -- NEVER, MANUAL
  DECLARE @scopeKey VARCHAR(20) = CASE WHEN @scope = 'SESSION' AND @SessionId IS NOT NULL THEN CONCAT('P', @SessionId) WHEN @scope = 'BRANCH' THEN CONCAT('B', @branch) ELSE CONCAT('S', @ServiceId) END;
  DECLARE @epoch INT = ISNULL((SELECT Epoch FROM cfg.NumberingEpoch WHERE ScopeKey = @scopeKey), 0);
  SET @CounterBase = CONCAT(@scopeKey, '|', @period, '|e', @epoch);
  DECLARE @eff CHAR(1) = CASE WHEN @sep = 1 THEN @Series ELSE 'R' END;

  DECLARE @cur INT, @want INT = CASE WHEN @Preview > 0 THEN @Preview ELSE 1 END, @got INT = 0;
  DECLARE @out TABLE (i INT, no VARCHAR(40));
  IF @Preview = 0
  BEGIN
    BEGIN TRAN;
    UPDATE q.Counter WITH (UPDLOCK, HOLDLOCK) SET @cur = LastValue WHERE CounterBase = @CounterBase AND Series = @eff;
    IF @@ROWCOUNT = 0 BEGIN SET @cur = @start - 1; INSERT q.Counter (CounterBase, Series, LastValue) VALUES (@CounterBase, @eff, @cur); END
  END
  ELSE BEGIN SELECT @cur = LastValue FROM q.Counter WHERE CounterBase = @CounterBase AND Series = @eff; IF @cur IS NULL SET @cur = @start - 1; END
  DECLARE @guard INT = 0, @limit INT = ISNULL(@max - @start + 1, 100000), @no VARCHAR(40), @digits VARCHAR(12);
  WHILE @guard < @limit AND @got < @want
  BEGIN
    SET @guard += 1; SET @cur += 1;
    IF @max IS NOT NULL AND @cur > @max SET @cur = @start;                                          -- wrap
    IF @skip IS NOT NULL AND EXISTS (SELECT 1 FROM STRING_SPLIT(@skip, ',') WHERE LTRIM(RTRIM(value)) <> '' AND CAST(@cur AS VARCHAR(12)) LIKE '%' + LTRIM(RTRIM(value)) + '%') CONTINUE;
    SET @digits = CASE WHEN @cur >= POWER(CAST(10 AS BIGINT), @pad) THEN CAST(@cur AS VARCHAR(12)) ELSE RIGHT(REPLICATE('0', @pad) + CAST(@cur AS VARCHAR(12)), @pad) END;   -- widens, never truncates
    SET @no = @fmt;
    SET @no = REPLACE(@no, '{PP}', CASE WHEN @Series = 'P' THEN @pp ELSE '' END);
    SET @no = REPLACE(@no, '{PREFIX}', @prefix); SET @no = REPLACE(@no, '{SERIES}', @Series); SET @no = REPLACE(@no, '{SVC}', @code);
    SET @no = REPLACE(@no, '{BR}', CAST(@branch AS VARCHAR(10)));
    SET @no = REPLACE(@no, '{YYYY}', CAST(YEAR(@local) AS VARCHAR(4))); SET @no = REPLACE(@no, '{YY}', RIGHT(CAST(YEAR(@local) AS VARCHAR(4)), 2));
    SET @no = REPLACE(@no, '{MM}', RIGHT('0' + CAST(MONTH(@local) AS VARCHAR(2)), 2)); SET @no = REPLACE(@no, '{DD}', RIGHT('0' + CAST(DAY(@local) AS VARCHAR(2)), 2));
    SET @no = REPLACE(@no, '{WW}', RIGHT('0' + CAST(@isoWeek AS VARCHAR(2)), 2)); SET @no = REPLACE(@no, '{SHIFT}', LEFT(@shift, 1));
    SET @no = REPLACE(@no, '{NNN}', @digits);
    IF NOT EXISTS (SELECT 1 FROM q.Ticket WHERE BranchId = @branch AND CounterBase = @CounterBase AND TicketNo = @no AND IsOpen = 1)   -- never reuse a number still in play
    BEGIN SET @got += 1; INSERT @out VALUES (@got, @no); END
  END
  IF @got < @want
  BEGIN
    IF @Preview = 0 ROLLBACK;
    THROW 50004, 'No free ticket number: widen the range or lower the skip list', 1;
  END
  IF @Preview > 0 BEGIN SELECT no AS ticketNo FROM @out ORDER BY i; RETURN; END
  UPDATE q.Counter SET LastValue = @cur WHERE CounterBase = @CounterBase AND Series = @eff;
  COMMIT;
  SELECT @no = no FROM @out WHERE i = 1;
  SET @TicketNo = @no;
END
GO
-- "Restart numbers now": bumps the epoch so the next ticket starts again at StartAt.
CREATE OR ALTER PROCEDURE q.usp_ResetNumbering @ServiceId INT
AS
BEGIN
  SET NOCOUNT ON;
  DECLARE @tenant INT, @branch INT, @scope VARCHAR(8), @key VARCHAR(20);
  SELECT @tenant = s.TenantId, @branch = s.BranchId, @scope = n.Scope FROM cfg.Service s JOIN cfg.NumberingRule n ON n.ServiceId = s.ServiceId WHERE s.ServiceId = @ServiceId;
  IF @tenant IS NULL THROW 50001, 'Unknown service', 1;
  SET @key = CASE @scope WHEN 'BRANCH' THEN CONCAT('B', @branch) ELSE CONCAT('S', @ServiceId) END;
  MERGE cfg.NumberingEpoch WITH (HOLDLOCK) AS e USING (SELECT @key AS K) s ON e.ScopeKey = s.K AND e.TenantId = @tenant
    WHEN MATCHED THEN UPDATE SET Epoch = Epoch + 1 WHEN NOT MATCHED THEN INSERT (ScopeKey, TenantId, Epoch) VALUES (@key, @tenant, 1);
  INSERT q.QueueEvent (TenantId, EventType, PayloadJson) VALUES (@tenant, 'numbering.reset', CONCAT('{"serviceId":', @ServiceId, '}'));
END
GO
CREATE OR ALTER PROCEDURE q.usp_IssueTicket
  @ServiceId INT, @PriorityClassCode VARCHAR(12) = 'NONE', @Channel VARCHAR(10) = 'KIOSK', @PatientName NVARCHAR(120) = NULL,
  @Mobile VARCHAR(20) = NULL, @AppointmentSlot DATETIME2 = NULL, @CheckedIn BIT = 1,
  @ProviderSessionId INT = NULL, @PrefixOverride VARCHAR(5) = NULL, @PatientId INT = NULL, @AppointmentId INT = NULL, @ClientRef VARCHAR(40) = NULL, @IssuedOfflineAt DATETIME2 = NULL
AS
BEGIN
  SET NOCOUNT ON; SET XACT_ABORT ON;
  DECLARE @tenant INT, @branch INT, @no VARCHAR(40), @base VARCHAR(60), @series CHAR(1) = CASE WHEN @PriorityClassCode = 'NONE' THEN 'R' ELSE 'P' END, @today DATE, @id BIGINT;
  SELECT @tenant = TenantId, @branch = BranchId FROM cfg.Service WHERE ServiceId = @ServiceId AND IsActive = 1;
  IF @tenant IS NULL THROW 50002, 'Unknown service', 1;
  IF @PriorityClassCode <> 'NONE' AND NOT EXISTS (SELECT 1 FROM cfg.PriorityClass WHERE TenantId = @tenant AND PriorityClassCode = @PriorityClassCode) THROW 50003, 'Unknown priority class', 1;
  IF @ClientRef IS NOT NULL                                                      -- replay from an offline desk: return the ticket it already got
  BEGIN
    SELECT @id = TicketId FROM q.Ticket WHERE TenantId = @tenant AND ClientRef = @ClientRef;
    IF @id IS NOT NULL BEGIN SELECT TicketId, TicketNo, Status, PriorityClassCode FROM q.Ticket WHERE TicketId = @id; RETURN; END
  END
  SET @today = CAST(SYSUTCDATETIME() AT TIME ZONE 'UTC' AT TIME ZONE (SELECT TimeZoneId FROM org.Branch WHERE BranchId = @branch) AS DATE);
  BEGIN TRY
    BEGIN TRAN;
      EXEC q.usp_NextTicketNumber @ServiceId, @series, @no OUTPUT, @base OUTPUT, @PrefixOverride, @ProviderSessionId;
      INSERT q.Ticket (TenantId, BranchId, ServiceId, TicketNo, ServiceDate, Series, CounterBase, PriorityClassCode, Channel, PatientName, Mobile, AppointmentSlot, CheckedIn, ProviderSessionId, PatientId, AppointmentId, ClientRef, IssuedOfflineAt)
        VALUES (@tenant, @branch, @ServiceId, @no, @today, @series, @base, @PriorityClassCode, @Channel, @PatientName, @Mobile, @AppointmentSlot, @CheckedIn, @ProviderSessionId, @PatientId, @AppointmentId, @ClientRef, @IssuedOfflineAt);
      SET @id = SCOPE_IDENTITY();
      INSERT q.QueueEvent (TenantId, TicketId, EventType) VALUES (@tenant, @id, 'ticket.issued');
    COMMIT;
  END TRY
  BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK;
    IF @ClientRef IS NOT NULL AND ERROR_NUMBER() IN (2601, 2627)                 -- two replays raced: the other one won
    BEGIN SELECT @id = TicketId FROM q.Ticket WHERE TenantId = @tenant AND ClientRef = @ClientRef; IF @id IS NOT NULL BEGIN SELECT TicketId, TicketNo, Status, PriorityClassCode FROM q.Ticket WHERE TicketId = @id; RETURN; END END;
    THROW;
  END CATCH
  SELECT TicketId, TicketNo, Status, PriorityClassCode FROM q.Ticket WHERE TicketId = @id;
END
GO
-- Call next. Walks cfg.CallOrderRule in Seq order: a ticket's bucket is the first enabled rule it satisfies; the lowest bucket wins.
-- Two rooms can never pick the same ticket: the choice is made without locks (READPAST skips a ticket another room is claiming right now), then the ticket is CLAIMED with an atomic
-- conditional update (UPDATE ... WHERE Status = 'WAITING'). If another room won the race the claim touches 0 rows and the choice is made again.
-- Known difference from the dev server: with several priority classes that have different ratios, each ticket is tested against its own ratio (dev server tests the top-ranked one).
CREATE OR ALTER PROCEDURE q.usp_PickNextTicket @ServicePointId INT
AS
BEGIN
  SET NOCOUNT ON; SET XACT_ABORT ON;
  DECLARE @tenant INT, @branch INT, @status VARCHAR(8), @cur BIGINT, @id BIGINT, @rule VARCHAR(16), @svc INT, @prio BIT, @sp NVARCHAR(60), @sess INT;
  BEGIN TRAN;
    SELECT @tenant = TenantId, @branch = BranchId, @status = Status, @cur = CurrentTicketId, @sp = Name, @sess = SessionId FROM cfg.ServicePoint WITH (UPDLOCK, ROWLOCK) WHERE ServicePointId = @ServicePointId;
    IF @tenant IS NULL THROW 50010, 'Unknown service point', 1;
    IF @status = 'CLOSED' THROW 50011, 'Service point is closed', 1;
    IF @status = 'PAUSED' THROW 50013, 'Service point is paused', 1;
    IF @cur IS NOT NULL THROW 50012, 'Finish the current ticket first', 1;

    DECLARE @lead INT = ISNULL((SELECT TOP (1) LeadMinutes FROM cfg.CallOrderRule WHERE BranchId = @branch AND RuleCode = 'APPOINTMENT_DUE'), 5);
    DECLARE @now DATETIME2 = SYSUTCDATETIME(), @horizon DATETIME2 = DATEADD(MINUTE, @lead, SYSUTCDATETIME());

    CREATE TABLE #W (TicketId BIGINT, ServiceId INT, CreatedAt DATETIME2, Slot DATETIME2, Pc VARCHAR(12), Rnk INT, RatioEvery INT, Served INT, IsFuture BIT);
    DECLARE @poolAll BIT, @regInPool INT, @attempt INT = 0, @claimed BIT = 0;
    WHILE @attempt < 5 AND @claimed = 0
    BEGIN
    SET @attempt += 1; SET @id = NULL; DELETE #W;
    INSERT #W (TicketId, ServiceId, CreatedAt, Slot, Pc, Rnk, RatioEvery, Served, IsFuture)
    SELECT t.TicketId, t.ServiceId, t.CreatedAt, t.AppointmentSlot AS Slot, t.PriorityClassCode AS Pc, ISNULL(pc.Rank, 9) AS Rnk, pc.RatioEvery, ISNULL(rs.RegularSincePriority, 0) AS Served,
           CAST(CASE WHEN t.AppointmentSlot IS NOT NULL AND t.AppointmentSlot > @horizon THEN 1 ELSE 0 END AS BIT) AS IsFuture
    FROM q.Ticket t WITH (READPAST, ROWLOCK)
    JOIN cfg.ServicePointService sps ON sps.ServiceId = t.ServiceId AND sps.ServicePointId = @ServicePointId
    LEFT JOIN cfg.PriorityClass pc ON pc.TenantId = t.TenantId AND pc.PriorityClassCode = t.PriorityClassCode
    LEFT JOIN q.RatioState rs ON rs.ServiceId = t.ServiceId
    WHERE t.Status = 'WAITING' AND t.CheckedIn = 1 AND (@sess IS NULL OR t.ProviderSessionId = @sess);

    -- pool = tickets not waiting for a far-future appointment (or everyone, if that leaves nobody)
    SET @poolAll = CASE WHEN EXISTS (SELECT 1 FROM #W WHERE IsFuture = 0) THEN 0 ELSE 1 END;
    SET @regInPool = (SELECT COUNT(*) FROM #W WHERE Pc = 'NONE' AND (IsFuture = 0 OR @poolAll = 1));

    ;WITH R AS (
      SELECT Seq, RuleCode, MaxWaitMinutes, ISNULL(Tiebreak, 'OLDEST_FIRST') AS Tiebreak FROM cfg.CallOrderRule WHERE BranchId = @branch AND IsEnabled = 1
      UNION ALL
      SELECT 255, 'FIFO', NULL, 'OLDEST_FIRST' WHERE NOT EXISTS (SELECT 1 FROM cfg.CallOrderRule WHERE BranchId = @branch AND IsEnabled = 1 AND RuleCode = 'FIFO'))   -- safety net
    SELECT TOP (1) @id = w.TicketId, @svc = w.ServiceId, @prio = CASE WHEN w.Pc <> 'NONE' THEN 1 ELSE 0 END,
           @rule = CASE m.RuleCode WHEN 'EMERGENCY' THEN 'BR-05' WHEN 'APPOINTMENT_DUE' THEN 'BR-06' WHEN 'WAIT_OVER' THEN 'BR-122' WHEN 'PRIORITY_RATIO' THEN 'BR-07' ELSE 'BR-08' END
    FROM #W w
    CROSS APPLY (SELECT TOP (1) r.Seq, r.RuleCode, r.Tiebreak FROM R r
                 WHERE (r.RuleCode = 'EMERGENCY' AND w.Rnk = 0 AND w.RatioEvery IS NULL AND w.Pc <> 'NONE')
                    OR (r.RuleCode = 'APPOINTMENT_DUE' AND w.Slot IS NOT NULL AND w.Slot <= @horizon)
                    OR (r.RuleCode = 'WAIT_OVER' AND (w.IsFuture = 0 OR @poolAll = 1) AND DATEDIFF(MINUTE, w.CreatedAt, @now) >= r.MaxWaitMinutes)
                    OR (r.RuleCode = 'PRIORITY_RATIO' AND (w.IsFuture = 0 OR @poolAll = 1) AND w.Pc <> 'NONE' AND (@regInPool = 0 OR w.Served >= ISNULL(w.RatioEvery, 2)))
                    OR (r.RuleCode = 'FIFO' AND (w.IsFuture = 0 OR @poolAll = 1))
                 ORDER BY r.Seq) m
    ORDER BY m.Seq,
             CASE WHEN m.RuleCode = 'APPOINTMENT_DUE' THEN w.Slot END,
             CASE WHEN m.RuleCode = 'PRIORITY_RATIO' THEN w.Rnk END,
             CASE WHEN m.RuleCode = 'FIFO' AND w.Pc <> 'NONE' THEN 1 ELSE 0 END,                -- FIFO prefers regular tickets
             CASE WHEN NOT (m.RuleCode = 'FIFO' AND m.Tiebreak = 'NEWEST_FIRST') THEN w.CreatedAt END ASC,
             CASE WHEN m.RuleCode = 'FIFO' AND m.Tiebreak = 'NEWEST_FIRST' THEN w.CreatedAt END DESC,
             CASE WHEN m.RuleCode = 'FIFO' AND m.Tiebreak = 'NEWEST_FIRST' THEN -w.TicketId ELSE w.TicketId END;   -- same moment: newest means highest id

    IF @id IS NULL BREAK;                                   -- nobody waiting
    UPDATE q.Ticket SET Status = 'CALLED', ServicePointId = @ServicePointId, CalledAt = SYSUTCDATETIME() WHERE TicketId = @id AND Status = 'WAITING';   -- the claim
    IF @@ROWCOUNT = 1 SET @claimed = 1;                     -- 0 rows = another room took it first: choose again
    END
    IF @claimed = 0 BEGIN COMMIT; RETURN; END               -- nobody waiting: empty result set
    UPDATE cfg.ServicePoint SET CurrentTicketId = @id, Status = 'BUSY' WHERE ServicePointId = @ServicePointId;
    MERGE q.RatioState AS r USING (SELECT @svc AS ServiceId) s ON r.ServiceId = s.ServiceId
      WHEN MATCHED THEN UPDATE SET RegularSincePriority = CASE WHEN @prio = 1 THEN 0 ELSE r.RegularSincePriority + 1 END
      WHEN NOT MATCHED THEN INSERT (ServiceId, TenantId, RegularSincePriority) VALUES (@svc, @tenant, CASE WHEN @prio = 1 THEN 0 ELSE 1 END);
    INSERT q.QueueEvent (TenantId, TicketId, EventType, ServicePointId, PayloadJson)
      VALUES (@tenant, @id, 'ticket.called', @ServicePointId, CONCAT('{"rule":"', @rule, '","servicePoint":"', STRING_ESCAPE(@sp, 'json'), '"}'));
  COMMIT;
  SELECT t.TicketId, t.TicketNo, t.Status, t.PriorityClassCode, @rule AS [Rule], @sp AS ServicePoint FROM q.Ticket t WHERE t.TicketId = @id;
END
GO
CREATE OR ALTER PROCEDURE q.usp_TicketAction @ServicePointId INT, @Action VARCHAR(10)   -- RECALL | START | COMPLETE | NOSHOW
AS
BEGIN
  SET NOCOUNT ON; SET XACT_ABORT ON;
  DECLARE @tenant INT, @cur BIGINT, @st VARCHAR(10);
  BEGIN TRAN;
    SELECT @tenant = TenantId, @cur = CurrentTicketId FROM cfg.ServicePoint WITH (UPDLOCK) WHERE ServicePointId = @ServicePointId;
    IF @cur IS NULL THROW 50020, 'No active ticket', 1;
    SELECT @st = Status FROM q.Ticket WHERE TicketId = @cur;
    IF @Action = 'RECALL' UPDATE q.Ticket SET RecallCount = RecallCount + 1 WHERE TicketId = @cur;
    ELSE IF @Action = 'START' BEGIN IF @st <> 'CALLED' THROW 50021, 'Ticket not in CALLED state', 1; UPDATE q.Ticket SET Status = 'SERVING', StartedAt = SYSUTCDATETIME() WHERE TicketId = @cur; END
    ELSE IF @Action = 'COMPLETE' BEGIN IF @st NOT IN ('CALLED','SERVING') THROW 50022, 'Ticket not active', 1;
      UPDATE q.Ticket SET Status = 'DONE', EndedAt = SYSUTCDATETIME() WHERE TicketId = @cur; UPDATE cfg.ServicePoint SET CurrentTicketId = NULL, Status = 'OPEN' WHERE ServicePointId = @ServicePointId; END
    ELSE IF @Action = 'NOSHOW' BEGIN IF @st <> 'CALLED' THROW 50023, 'Only a called ticket can be a no-show', 1;
      UPDATE q.Ticket SET Status = 'NO_SHOW', EndedAt = SYSUTCDATETIME() WHERE TicketId = @cur; UPDATE cfg.ServicePoint SET CurrentTicketId = NULL, Status = 'OPEN' WHERE ServicePointId = @ServicePointId; END
    ELSE THROW 50024, 'Unknown action', 1;
    INSERT q.QueueEvent (TenantId, TicketId, EventType, ServicePointId, PayloadJson) SELECT @tenant, @cur, CASE @Action WHEN 'RECALL' THEN 'ticket.recalled' WHEN 'START' THEN 'ticket.started' WHEN 'COMPLETE' THEN 'ticket.done' ELSE 'ticket.noshow' END, @ServicePointId,
      CONCAT('{"servicePoint":"', STRING_ESCAPE(Name, 'json'), '"}') FROM cfg.ServicePoint WHERE ServicePointId = @ServicePointId;
  COMMIT;
  SELECT TicketId, TicketNo, Status FROM q.Ticket WHERE TicketId = @cur;
END
GO
-- Cancel a waiting ticket (patient left, or desk cancelled).
CREATE OR ALTER PROCEDURE q.usp_CancelTicket @TicketId BIGINT
AS
BEGIN
  SET NOCOUNT ON; SET XACT_ABORT ON;
  DECLARE @tenant INT, @st VARCHAR(10);
  BEGIN TRAN;
    SELECT @tenant = TenantId, @st = Status FROM q.Ticket WITH (UPDLOCK, ROWLOCK) WHERE TicketId = @TicketId;
    IF @tenant IS NULL THROW 50002, 'Ticket not found', 1;
    IF @st <> 'WAITING' THROW 50030, 'Only waiting tickets can be cancelled', 1;
    UPDATE q.Ticket SET Status = 'CANCELLED', EndedAt = SYSUTCDATETIME() WHERE TicketId = @TicketId;
    INSERT q.QueueEvent (TenantId, TicketId, EventType) VALUES (@tenant, @TicketId, 'ticket.cancelled');
  COMMIT;
  SELECT TicketId, TicketNo, Status FROM q.Ticket WHERE TicketId = @TicketId;
END
GO
-- Open / pause / close a room. Not allowed while a ticket is at the room (except re-opening).
CREATE OR ALTER PROCEDURE q.usp_SetServicePointStatus @ServicePointId INT, @Status VARCHAR(8)
AS
BEGIN
  SET NOCOUNT ON; SET XACT_ABORT ON;
  DECLARE @tenant INT, @cur BIGINT, @name NVARCHAR(60);
  IF @Status NOT IN ('OPEN','PAUSED','CLOSED') THROW 50003, 'Bad status', 1;
  BEGIN TRAN;
    SELECT @tenant = TenantId, @cur = CurrentTicketId, @name = Name FROM cfg.ServicePoint WITH (UPDLOCK, ROWLOCK) WHERE ServicePointId = @ServicePointId;
    IF @tenant IS NULL THROW 50010, 'Unknown service point', 1;
    IF @cur IS NOT NULL AND @Status <> 'OPEN' THROW 50012, 'Finish the current ticket first', 1;
    IF @cur IS NULL UPDATE cfg.ServicePoint SET Status = @Status WHERE ServicePointId = @ServicePointId;
    INSERT q.QueueEvent (TenantId, EventType, ServicePointId, PayloadJson) VALUES (@tenant, 'room.status', @ServicePointId, CONCAT('{"servicePoint":"', STRING_ESCAPE(@name, 'json'), '","status":"', @Status, '"}'));
  COMMIT;
  SELECT ServicePointId, Name, Status FROM cfg.ServicePoint WHERE ServicePointId = @ServicePointId;
END
GO
