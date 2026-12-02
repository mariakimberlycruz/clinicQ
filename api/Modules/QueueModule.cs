using System.Data;
using System.Text.RegularExpressions;
using ClinicQ.Api.Services;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Modules;

/// The queue: public config / board / ticket issue (kiosk, TV, patient site), room actions (call, recall, start, complete, no-show), and the admin numbering / call-order screens.
public sealed class QueueModule : IModule
{
    record TicketIn(int ServiceId, string? PriorityClass, string? Channel, string? PatientName, string? Mobile, DateTime? AppointmentSlot, string? ClientRef, DateTime? IssuedOfflineAt);
    record StatusIn(string? Status);
    internal record NumberingIn(string? Format, int? Pad, int? StartAt, string? ResetPolicy, string? Scope, bool? SeparatePrioritySeries, int? Max, List<string>? SkipContaining);
    record CallRuleIn(string Rule, bool? Enabled, int? LeadMinutes, int? MaxWaitMinutes, string? Tiebreak);
    record CallOrderIn(List<CallRuleIn>? Rules);
    record RoomRow(int Id, string Name, string Status, int? SessionId, long? TId, string? TicketNo, string? TStatus, string? Prio);
    record WaitRow(long Id, string TicketNo, int ServiceId, string Prio, string Status, DateTime CreatedAt);

    static readonly string[] ResetPolicies = ["DAILY", "WEEKLY", "MONTHLY", "YEARLY", "SHIFT", "NEVER", "MANUAL"];
    static readonly string[] Tokens = ["PP", "PREFIX", "NNN", "SERIES", "SVC", "BR", "YYYY", "YY", "MM", "DD", "WW", "SHIFT"];
    static readonly string[] CallRules = ["EMERGENCY", "APPOINTMENT_DUE", "WAIT_OVER", "PRIORITY_RATIO", "FIFO"];

    /// Same checks as the dev server's validateNumbering. Missing fields take the defaults.
    internal static NumberingIn Validate(NumberingIn n)
    {
        var m = new NumberingIn(n.Format ?? "{PP}{PREFIX}-{NNN}", n.Pad ?? 3, n.StartAt ?? 1, n.ResetPolicy ?? "DAILY", n.Scope ?? "SERVICE", n.SeparatePrioritySeries ?? true, n.Max, n.SkipContaining ?? []);
        string? err =
            !m.Format!.Contains("{NNN}") ? "Format must contain {NNN}" :
            Regex.Matches(m.Format, @"\{([A-Z]+)\}").Select(x => x.Groups[1].Value).FirstOrDefault(t => !Tokens.Contains(t)) is { } bad ? $"Unknown token {{{bad}}}" :
            m.Format.Length > 40 ? "Format is too long (40 max)" :
            m.Pad is < 1 or > 9 ? "Digits must be 1 to 9" : m.StartAt < 0 ? "Start must be 0 or more" :
            !ResetPolicies.Contains(m.ResetPolicy) ? "Unknown reset policy" : m.Scope is not ("SERVICE" or "BRANCH" or "SESSION") ? "Unknown scope" :
            m.Max is not null && m.Max < m.StartAt ? "Max must be at least the start number" :
            m.SkipContaining!.Any(x => !Regex.IsMatch(x, @"^\d{1,3}$")) || string.Join(',', m.SkipContaining!).Length > 40 ? "Skip list must be digits" : null;
        if (err is not null) throw new ApiException(400, err);
        return m;
    }
    static object NumberingView(NumberingIn m) => new { format = m.Format, pad = m.Pad, startAt = m.StartAt, resetPolicy = m.ResetPolicy, scope = m.Scope, separatePrioritySeries = m.SeparatePrioritySeries, max = m.Max, skipContaining = m.SkipContaining };

    static async Task<List<string>> PreviewAsync(SqlConnection c, int serviceId, string series, int count, NumberingIn? draft)
    {
        var p = new DynamicParameters();
        p.Add("ServiceId", serviceId); p.Add("Series", series, DbType.AnsiStringFixedLength, size: 1);
        p.Add("TicketNo", dbType: DbType.AnsiString, size: 40, direction: ParameterDirection.Output); p.Add("CounterBase", dbType: DbType.AnsiString, size: 60, direction: ParameterDirection.Output);
        p.Add("Preview", count);
        if (draft is not null)
        {
            p.Add("UseDraft", true); p.Add("dFormat", draft.Format, DbType.AnsiString); p.Add("dPad", (byte)draft.Pad!.Value); p.Add("dStart", draft.StartAt); p.Add("dPolicy", draft.ResetPolicy, DbType.AnsiString);
            p.Add("dScope", draft.Scope, DbType.AnsiString); p.Add("dSep", draft.SeparatePrioritySeries); p.Add("dMax", draft.Max); p.Add("dSkip", string.Join(',', draft.SkipContaining!), DbType.AnsiString);
        }
        return (await c.QueryAsync<string>("q.usp_NextTicketNumber", p, commandType: CommandType.StoredProcedure)).ToList();
    }

    static async Task<int> TenantServiceAsync(SqlConnection c, int id)
    { if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM cfg.Service WHERE ServiceId = @id AND IsActive = 1", new { id }) == 0) throw new ApiException(404, "Unknown service"); return id; }

    public void Map(WebApplication app)
    {
        // ---- Public: kiosk, TV, patient site ----
        app.MapGet("/api/config", async (HttpContext ctx, Db db, TenantResolver tr) =>
        {
            await using var c = await db.OpenAsync(tr.Resolve(ctx));
            var services = await c.QueryAsync("SELECT s.ServiceId AS id, s.Code AS code, s.Name AS name, n.Prefix AS prefix, n.PriorityPrefix AS priorityPrefix, n.PadLength AS pad, n.StartAt AS startAt FROM cfg.Service s JOIN cfg.NumberingRule n ON n.ServiceId = s.ServiceId WHERE s.IsActive = 1 ORDER BY s.ServiceId");
            var pcs = await c.QueryAsync<(string Code, string Label, int Rank, int? RatioEvery)>("SELECT PriorityClassCode, Label, Rank, RatioEvery FROM cfg.PriorityClass");
            var rooms = (await c.QueryAsync<(int Id, string Name, string Status)>("SELECT ServicePointId, Name, Status FROM cfg.ServicePoint ORDER BY ServicePointId")).ToList();
            var serves = (await c.QueryAsync<(int Sp, int Svc)>("SELECT ServicePointId, ServiceId FROM cfg.ServicePointService")).ToList();
            var branch = await c.QueryFirstOrDefaultAsync("SELECT TOP 1 BranchId AS id, Name AS name FROM org.Branch ORDER BY BranchId");
            // The pages read priorityClasses as an object keyed by code, with the "no priority" class included.
            var classes = new Dictionary<string, object> { ["NONE"] = new { rank = 9, ratioEvery = (int?)null, label = "Regular" } };
            foreach (var p in pcs) classes[p.Code] = new { rank = p.Rank, ratioEvery = p.RatioEvery, label = p.Label };
            return Results.Ok(new { branch, services, priorityClasses = classes, rooms = rooms.Select(r => new { id = r.Id, name = r.Name, status = r.Status, serves = serves.Where(s => s.Sp == r.Id).Select(s => s.Svc) }) });
        });

        // The board is public (TV in the waiting room), so it never carries patient names.
        app.MapGet("/api/board", async (HttpContext ctx, Db db, TenantResolver tr) =>
        {
            await using var c = await db.OpenAsync(tr.Resolve(ctx));
            var rooms = (await c.QueryAsync<RoomRow>(@"SELECT sp.ServicePointId AS Id, sp.Name, sp.Status, sp.SessionId, t.TicketId AS TId, t.TicketNo, t.Status AS TStatus, t.PriorityClassCode AS Prio
                FROM cfg.ServicePoint sp LEFT JOIN q.Ticket t ON t.TicketId = sp.CurrentTicketId ORDER BY sp.ServicePointId")).ToList();
            var serves = (await c.QueryAsync<(int Sp, int Svc)>("SELECT ServicePointId, ServiceId FROM cfg.ServicePointService")).ToList();
            var svcs = (await c.QueryAsync<(int Id, string Name)>("SELECT ServiceId, Name FROM cfg.Service WHERE IsActive = 1 ORDER BY ServiceId")).ToList();
            var wait = (await c.QueryAsync<WaitRow>("SELECT TicketId AS Id, TicketNo, ServiceId, PriorityClassCode AS Prio, Status, CreatedAt FROM q.Ticket WHERE Status = 'WAITING' AND CheckedIn = 1 ORDER BY CreatedAt, TicketId")).ToList();
            return Results.Ok(new
            {
                now = DateTime.UtcNow,
                rooms = rooms.Select(r => new { id = r.Id, name = r.Name, status = r.Status, sessionId = r.SessionId, serves = serves.Where(s => s.Sp == r.Id).Select(s => s.Svc),
                    current = r.TId is null ? null : new { id = r.TId, ticketNo = r.TicketNo, status = r.TStatus, priorityClass = r.Prio, servicePointId = r.Id, servicePoint = r.Name } }),
                waiting = svcs.Select(s => new { serviceId = s.Id, service = s.Name,
                    tickets = wait.Where(w => w.ServiceId == s.Id).Select(w => new { id = w.Id, ticketNo = w.TicketNo, status = w.Status, serviceId = w.ServiceId, priorityClass = w.Prio, createdAt = w.CreatedAt }) })
            });
        });

        app.MapPost("/api/tickets", async (HttpContext ctx, TicketIn b, Db db, TenantResolver tr) =>
        {
            var staff = ctx.Caller() is { } u && Roles.Staff.Contains(u.Role) ? u : null;
            if (b.ServiceId <= 0) throw new ApiException(400, "serviceId is required");
            var channel = b.Channel ?? "KIOSK"; if (!Regex.IsMatch(channel, "^[A-Z_]{1,10}$")) throw new ApiException(400, "Unknown channel");
            if (b.PatientName is { Length: > 120 }) throw new ApiException(400, "Name is too long");
            if (b.Mobile is { Length: > 20 }) throw new ApiException(400, "Mobile number is too long");
            if (b.ClientRef is { Length: > 40 }) throw new ApiException(400, "clientRef is too long");
            await using var c = await db.OpenAsync(staff?.TenantId ?? tr.Resolve(ctx));
            // Only staff can attach an appointment time: it moves a ticket up the call order (BR-06), so a kiosk user must not be able to set it.
            var t = await c.QuerySingleAsync("q.usp_IssueTicket", new { b.ServiceId, PriorityClassCode = b.PriorityClass ?? "NONE", Channel = channel, b.PatientName, b.Mobile,
                AppointmentSlot = staff is null ? null : b.AppointmentSlot, CheckedIn = true, b.ClientRef, IssuedOfflineAt = staff is null ? null : b.IssuedOfflineAt }, commandType: CommandType.StoredProcedure);
            return Results.Created($"/api/tickets/{(long)t.TicketId}", await TicketViews.GetAsync(c, (long)t.TicketId, staff is not null));
        }).RequireRateLimiting("tickets");

        app.MapGet("/api/tickets/{id:long}", async (HttpContext ctx, long id, Db db, TenantResolver tr) =>
        {
            var staff = ctx.Caller() is { } u && Roles.Staff.Contains(u.Role) ? u : null;
            await using var c = await db.OpenAsync(staff?.TenantId ?? tr.Resolve(ctx));
            return await TicketViews.GetAsync(c, id, staff is not null) is { } v ? Results.Ok(v) : throw new ApiException(404, "Ticket not found");
        });

        // Cancelling needs staff: ticket numbers are guessable, so an anonymous cancel would let anyone drop other people from the queue.
        app.MapPost("/api/tickets/{id:long}/cancel", async (HttpContext ctx, long id, Db db) =>
        {
            var me = ctx.Need(Roles.Staff); await using var c = await db.OpenAsync(me.TenantId);
            await c.ExecuteAsync("q.usp_CancelTicket", new { TicketId = id }, commandType: CommandType.StoredProcedure);
            await c.AuditAsync(me, "ticket.cancel", "Ticket", id);
            return Results.Ok(await TicketViews.GetAsync(c, id, true));
        });

        // ---- Rooms: call next, recall, start, complete, no-show, open/pause/close ----
        app.MapPost("/api/servicepoints/{id:int}/{action}", async (HttpContext ctx, int id, string action, StatusIn? body, Db db) =>
        {
            var me = ctx.Need(Roles.Staff); await using var c = await db.OpenAsync(me.TenantId);
            if (!await Perms.CanOperatePointAsync(c, me, id)) throw new ApiException(403, "You are not assigned to this room");
            if (action == "call-next")
            {
                var r = await c.QueryFirstOrDefaultAsync("q.usp_PickNextTicket", new { ServicePointId = id }, commandType: CommandType.StoredProcedure);
                if (r is null) return Results.NoContent();
                var v = (Dictionary<string, object?>)(await TicketViews.GetAsync(c, (long)r.TicketId, true))!; v["rule"] = (string)r.Rule;
                return Results.Ok(v);
            }
            if (action == "status")
            {
                await c.ExecuteAsync("q.usp_SetServicePointStatus", new { ServicePointId = id, Status = body?.Status ?? "" }, commandType: CommandType.StoredProcedure);
                await c.AuditAsync(me, "room.status", "ServicePoint", id, new { status = body?.Status });
                return Results.Ok(await c.QuerySingleAsync("SELECT ServicePointId AS id, Name AS name, Status AS status FROM cfg.ServicePoint WHERE ServicePointId = @id", new { id }));
            }
            var map = new Dictionary<string, string> { ["recall"] = "RECALL", ["start"] = "START", ["complete"] = "COMPLETE", ["no-show"] = "NOSHOW" };
            if (!map.TryGetValue(action, out var a)) return Results.NotFound(new { error = "Not found" });
            var t = await c.QuerySingleAsync("q.usp_TicketAction", new { ServicePointId = id, Action = a }, commandType: CommandType.StoredProcedure);
            return Results.Ok(await TicketViews.GetAsync(c, (long)t.TicketId, true));
        });

        // ---- Admin: numbering and call-order arrangement ----
        app.MapGet("/api/admin/numbering", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(Roles.Staff); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync(@"SELECT s.ServiceId AS id, s.Code AS code, s.Name AS name, n.Prefix AS prefix, n.PriorityPrefix AS priorityPrefix, n.Format AS format, n.PadLength AS pad, n.StartAt AS startAt,
                n.ResetPolicy AS resetPolicy, n.Scope AS scope, n.SeparatePrioritySeries AS separatePrioritySeries, n.MaxValue AS max, n.SkipContaining AS skip
                FROM cfg.Service s JOIN cfg.NumberingRule n ON n.ServiceId = s.ServiceId WHERE s.IsActive = 1 ORDER BY s.ServiceId");
            var shifts = await c.QueryAsync("SELECT Name AS name, CONVERT(VARCHAR(5), StartTime) AS start, CONVERT(VARCHAR(5), EndTime) AS [end] FROM cfg.Shift ORDER BY ShiftId");
            return Results.Ok(new
            {
                services = rows.Select(r => new { r.id, r.code, r.name, r.prefix, r.priorityPrefix,
                    numbering = new { r.format, r.pad, r.startAt, r.resetPolicy, r.scope, r.separatePrioritySeries, r.max,
                        skipContaining = ((string?)r.skip ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries) } }),
                resetPolicies = ResetPolicies, tokens = Tokens, shifts
            });
        });

        app.MapPut("/api/admin/numbering/{id:int}", async (HttpContext ctx, int id, NumberingIn body, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); var n = Validate(body);
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var rows = await c.ExecuteAsync(@"UPDATE cfg.NumberingRule SET Format = @Format, PadLength = @Pad, StartAt = @StartAt, ResetPolicy = @ResetPolicy, Scope = @Scope,
                SeparatePrioritySeries = @Sep, MaxValue = @Max, SkipContaining = @Skip WHERE ServiceId = @id",
                new { n.Format, n.Pad, n.StartAt, n.ResetPolicy, n.Scope, Sep = n.SeparatePrioritySeries, n.Max, Skip = string.Join(',', n.SkipContaining!), id }, tx);
            if (rows == 0) throw new ApiException(404, "Unknown service");
            await c.AuditAsync(me, "numbering.update", "Service", id, NumberingView(n), tx);
            await c.ExecuteAsync("INSERT q.QueueEvent (TenantId, EventType, PayloadJson) VALUES (@t, 'numbering.changed', @p)", new { t = me.TenantId, p = $"{{\"serviceId\":{id}}}" }, tx);
            await tx.CommitAsync();
            return Results.Ok(NumberingView(n));
        });

        app.MapPost("/api/admin/numbering/{id:int}/reset", async (HttpContext ctx, int id, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId);
            await c.ExecuteAsync("q.usp_ResetNumbering", new { ServiceId = id }, commandType: CommandType.StoredProcedure);
            await c.AuditAsync(me, "numbering.reset", "Service", id);
            return Results.Ok(new { ok = true });
        });

        // Try unsaved settings without keeping them (the admin screen's live preview).
        app.MapPost("/api/admin/numbering/{id:int}/preview", async (HttpContext ctx, int id, NumberingIn body, Db db) =>
        {
            var me = ctx.Need(Roles.Staff); var draft = Validate(body);
            await using var c = await db.OpenAsync(me.TenantId); await TenantServiceAsync(c, id);
            return Results.Ok(new { regular = await PreviewAsync(c, id, "R", 4, draft), priority = await PreviewAsync(c, id, "P", 2, draft) });
        });
        app.MapGet("/api/admin/numbering/{id:int}/preview", async (HttpContext ctx, int id, string? series, int? count, Db db) =>
        {
            var me = ctx.Need(Roles.Staff); await using var c = await db.OpenAsync(me.TenantId); await TenantServiceAsync(c, id);
            return Results.Ok(new { numbers = await PreviewAsync(c, id, series == "P" ? "P" : "R", Math.Clamp(count ?? 5, 1, 20), null) });
        });

        app.MapGet("/api/admin/call-order", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(Roles.Staff); await using var c = await db.OpenAsync(me.TenantId);
            var rules = await c.QueryAsync("SELECT RuleCode AS [rule], CAST(IsEnabled AS BIT) AS enabled, LeadMinutes AS leadMinutes, MaxWaitMinutes AS maxWaitMinutes, Tiebreak AS tiebreak FROM cfg.CallOrderRule ORDER BY Seq");
            return Results.Ok(new { rules, available = CallRules });
        });

        app.MapPut("/api/admin/call-order", async (HttpContext ctx, CallOrderIn body, Db db) =>
        {
            var me = ctx.Need(Roles.Admin);
            var list = body.Rules ?? [];
            string? err = list.Count == 0 ? "Call order needs at least one rule" : list.Count > 5 ? "Too many rules" : list.Any(r => !CallRules.Contains(r.Rule)) ? "Unknown rule" :
                list.Select(r => r.Rule).Distinct().Count() != list.Count ? "A rule is listed twice" :
                list.Any(r => r.Rule == "APPOINTMENT_DUE" && (r.LeadMinutes is null || r.LeadMinutes is < 0 or > 240)) ? "Lead minutes must be 0 to 240" :
                list.Any(r => r.Rule == "WAIT_OVER" && (r.MaxWaitMinutes is null || r.MaxWaitMinutes is < 1 or > 600)) ? "Max wait must be 1 to 600 minutes" :
                list.Any(r => r.Tiebreak is not (null or "OLDEST_FIRST" or "NEWEST_FIRST")) ? "Unknown tiebreak" : null;
            if (err is not null) throw new ApiException(400, err);
            await using var c = await db.OpenAsync(me.TenantId);
            var branch = await c.ExecuteScalarAsync<int>("SELECT TOP 1 BranchId FROM org.Branch ORDER BY BranchId");
            await using var tx = await c.BeginTransactionAsync();
            await c.ExecuteAsync("DELETE FROM cfg.CallOrderRule WHERE BranchId = @branch", new { branch }, tx);
            var seq = 0;
            foreach (var r in list)
                await c.ExecuteAsync(@"INSERT cfg.CallOrderRule (TenantId, BranchId, Seq, RuleCode, IsEnabled, LeadMinutes, MaxWaitMinutes, Tiebreak) VALUES (@t, @branch, @seq, @rule, @en, @lead, @wait, @tb)",
                    new { t = me.TenantId, branch, seq = ++seq, rule = r.Rule, en = r.Enabled ?? true, lead = r.LeadMinutes, wait = r.MaxWaitMinutes, tb = r.Tiebreak }, tx);
            await c.AuditAsync(me, "callorder.update", "Branch", branch, list, tx);
            await c.ExecuteAsync("INSERT q.QueueEvent (TenantId, EventType) VALUES (@t, 'callorder.changed')", new { t = me.TenantId }, tx);
            await tx.CommitAsync();
            return Results.Ok(new { rules = list.Select(r => new { rule = r.Rule, enabled = r.Enabled ?? true, leadMinutes = r.LeadMinutes, maxWaitMinutes = r.MaxWaitMinutes, tiebreak = r.Tiebreak }) });
        });

        // ---- Live events for the TV and web pages (Server-Sent Events) ----
        app.MapGet("/events", async (HttpContext ctx, SseBroadcaster sse, TenantResolver tr) =>
        {
            ctx.Response.Headers["Content-Type"] = "text/event-stream"; ctx.Response.Headers["Cache-Control"] = "no-cache";
            await ctx.Response.WriteAsync("retry: 2000\n\n"); await ctx.Response.Body.FlushAsync();
            var (id, reader) = sse.Subscribe(tr.Resolve(ctx));
            try { await foreach (var m in reader.ReadAllAsync(ctx.RequestAborted)) { await ctx.Response.WriteAsync($"data: {m}\n\n"); await ctx.Response.Body.FlushAsync(); } }
            catch (OperationCanceledException) { }
            finally { sse.Unsubscribe(id); }
        });
    }
}
