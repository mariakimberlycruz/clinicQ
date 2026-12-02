using System.Data;
using System.Text.RegularExpressions;
using ClinicQ.Api.Services;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Modules;

/// Organisation structure: branches, clinics, rooms, services, doctors (one person, several clinics), secretary assignments, weekly schedules, daily sessions.
public sealed class OrgModule : IModule
{
    record BranchIn(string? Name, string? Code, string? Address);
    record ClinicIn(string? Name, int BranchId, string? Code, string? Type);
    record RoomIn(string? Name, List<int>? Serves, int? ClinicId);
    record ServiceIn(string? Code, string? Name, string? Prefix, string? PriorityPrefix, int? Pad, int? StartAt, QueueModule.NumberingIn? Numbering);
    record ProviderIn(string? Name, string? PrcNo, string? PtrNo, string? Specialty, string? QueuePrefix, List<int>? ClinicIds, decimal? InPersonFee, decimal? OnlineFee, int? UserId);
    record LinkClinicIn(int ClinicId);
    record AssignIn(int SecretaryUserId, int ProviderId, Dictionary<string, bool>? Permissions);
    record ScheduleIn(int ClinicId, int? Weekday, string? Start, string? End, int? SlotMinutes, int? Capacity, string? Mode, int? RoomId, int? ServiceId);
    record SessionIn(int ProviderId, int ClinicId, string? Date, int? RoomId, int? ServiceId);
    record OpenIn(int? RoomId);
    record DelayIn(int? Minutes);
    record SessionTicketIn(string? PriorityClass, string? PatientName, string? Mobile, int? PatientId);
    sealed class SessionRow
    {
        public int SessionId { get; set; } public int DoctorId { get; set; } public int ClinicId { get; set; } public int? ServicePointId { get; set; } public int ServiceId { get; set; } public string Date { get; set; } = ""; public string Status { get; set; } = "";
        public int DelayMinutes { get; set; } public DateTime? OpenedAt { get; set; } public int? DoctorUserId { get; set; } public string DoctorName { get; set; } = ""; public string? QueuePrefix { get; set; }
    }

    static readonly string[] Perm = ["book", "checkIn", "callNext", "reschedule", "uploads", "billing"];
    static readonly Regex Hhmm = new(@"^([01]\d|2[0-3]):[0-5]\d$");
    static readonly string[] SessionRoles = ["SECRETARY", "DOCTOR", .. Roles.Admin];

    static long? Cents(decimal? pesos, string label)
    {
        if (pesos is null) return null;
        if (pesos < 0 || pesos != Math.Round(pesos.Value, 2)) throw new ApiException(400, $"{label} must be a number with at most 2 decimals");
        return (long)Math.Round(pesos.Value * 100, MidpointRounding.AwayFromZero);
    }
    static object SessionView(SessionRow s, params (string, object?)[] extra)
    {
        var d = new Dictionary<string, object?> { ["id"] = s.SessionId.ToString(), ["providerId"] = s.DoctorId.ToString(), ["clinicId"] = s.ClinicId.ToString(), ["date"] = s.Date, ["roomId"] = s.ServicePointId, ["serviceId"] = s.ServiceId,
            ["status"] = s.Status, ["delayMinutes"] = s.DelayMinutes, ["openedAt"] = s.OpenedAt };
        foreach (var (k, v) in extra) d[k] = v;
        return d;
    }
    static Task<SessionRow?> LoadSession(SqlConnection c, int id, System.Data.Common.DbTransaction? tx = null, bool forUpdate = false) => c.QueryFirstOrDefaultAsync<SessionRow>($@"
        SELECT s.SessionId, s.DoctorId, s.ClinicId, s.ServicePointId, s.ServiceId, CONVERT(VARCHAR(10), s.SessionDate, 23) AS [Date], s.Status, s.DelayMinutes, s.OpenedAt, d.UserId AS DoctorUserId, d.Name AS DoctorName, d.QueuePrefix
        FROM clinic.ProviderSession s {(forUpdate ? "WITH (UPDLOCK, ROWLOCK)" : "")} JOIN clinic.Doctor d ON d.DoctorId = s.DoctorId WHERE s.SessionId = @id", new { id }, tx);
    static async Task<SessionRow> NeedSession(SqlConnection c, Caller me, int id, System.Data.Common.DbTransaction? tx = null, bool forUpdate = false)
    {
        var s = await LoadSession(c, id, tx, forUpdate) ?? throw new ApiException(404, "Session not found");
        if (me.Role == "DOCTOR" && s.DoctorUserId != me.UserId) throw new ApiException(403, "This is not your session");
        return s;
    }
    static async Task<int> FirstServiceAsync(SqlConnection c, System.Data.Common.DbTransaction? tx = null) => await c.ExecuteScalarAsync<int?>("SELECT TOP 1 ServiceId FROM cfg.Service WHERE IsActive = 1 ORDER BY ServiceId", transaction: tx) ?? throw new ApiException(400, "Set up a service first");
    static async Task<int> FirstBranchAsync(SqlConnection c, System.Data.Common.DbTransaction? tx = null) => await c.ExecuteScalarAsync<int?>("SELECT TOP 1 BranchId FROM org.Branch ORDER BY BranchId", transaction: tx) ?? throw new ApiException(400, "Set up a branch first");

    public void Map(WebApplication app)
    {
        // ---- Branches, clinics ----
        app.MapGet("/api/org/branches", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(Roles.Staff); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync("SELECT CAST(BranchId AS VARCHAR(12)) AS id, Code AS code, Name AS name, ISNULL(Address, N'') AS address FROM org.Branch WHERE IsActive = 1 ORDER BY BranchId");
            return Results.Ok(new { branches = rows });
        });
        app.MapPost("/api/org/branches", async (HttpContext ctx, BranchIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); if (string.IsNullOrWhiteSpace(b.Name)) throw new ApiException(400, "name is required");
            if (b.Name.Length > 120 || b.Code is { Length: > 10 } || b.Address is { Length: > 200 }) throw new ApiException(400, "Name, code or address is too long");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var code = string.IsNullOrWhiteSpace(b.Code) ? null : b.Code.Trim().ToUpperInvariant();
            if (code is not null && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM org.Branch WITH (UPDLOCK, HOLDLOCK) WHERE Code = @code", new { code }, tx) > 0) throw new ApiException(409, "Branch code already used");
            var id = await c.ExecuteScalarAsync<int>("INSERT org.Branch (TenantId, Name, Code, Address) OUTPUT INSERTED.BranchId VALUES (@t, @n, @code, @a)", new { t = me.TenantId, n = b.Name.Trim(), code, a = b.Address }, tx);
            await c.AuditAsync(me, "branch.create", "Branch", id, null, tx); await tx.CommitAsync();
            return Results.Created($"/api/org/branches/{id}", new { id = id.ToString(), code, name = b.Name.Trim(), address = b.Address ?? "" });
        });
        app.MapGet("/api/org/clinics", async (HttpContext ctx, Db db, int? branchId) =>
        {
            var me = ctx.Need(Roles.Staff); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync("SELECT CAST(ClinicId AS VARCHAR(12)) AS id, Code AS code, CAST(BranchId AS VARCHAR(12)) AS branchId, Name AS name, ClinicType AS type FROM clinic.Clinic WHERE IsActive = 1 AND (@branchId IS NULL OR BranchId = @branchId) ORDER BY ClinicId", new { branchId });
            return Results.Ok(new { clinics = rows });
        });
        app.MapPost("/api/org/clinics", async (HttpContext ctx, ClinicIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); if (string.IsNullOrWhiteSpace(b.Name) || b.BranchId <= 0) throw new ApiException(400, "name and branchId are required");
            var type = b.Type ?? "PRIVATE"; if (type is not ("PRIVATE" or "SHARED" or "SERVICE")) throw new ApiException(400, "Clinic type must be PRIVATE, SHARED or SERVICE");
            if (b.Name.Length > 120 || b.Code is { Length: > 8 }) throw new ApiException(400, "Name or code is too long");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM org.Branch WHERE BranchId = @id", new { id = b.BranchId }, tx) == 0) throw new ApiException(404, "Branch not found");
            var code = string.IsNullOrWhiteSpace(b.Code) ? $"C{await c.ExecuteScalarAsync<int>("SELECT COUNT(*) + 1 FROM clinic.Clinic WHERE BranchId = @id", new { id = b.BranchId }, tx)}" : b.Code.Trim().ToUpperInvariant();
            int id;
            try { id = await c.ExecuteScalarAsync<int>("INSERT clinic.Clinic (TenantId, BranchId, Code, Name, ClinicType) OUTPUT INSERTED.ClinicId VALUES (@t, @br, @code, @n, @type)", new { t = me.TenantId, br = b.BranchId, code, n = b.Name.Trim(), type }, tx); }
            catch (SqlException e) when (e.Number is 2601 or 2627) { throw new ApiException(409, "Clinic code already used in this branch"); }
            await c.AuditAsync(me, "clinic.create", "Clinic", id, null, tx); await tx.CommitAsync();
            return Results.Created($"/api/org/clinics/{id}", new { id = id.ToString(), code, branchId = b.BranchId.ToString(), name = b.Name.Trim(), type });
        });

        // ---- Rooms and services (backed by the queue) ----
        app.MapGet("/api/org/rooms", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(Roles.Staff); await using var c = await db.OpenAsync(me.TenantId);
            var rooms = (await c.QueryAsync<(int Id, string Name, string Status, int? SessionId, int? ClinicId)>("SELECT ServicePointId, Name, Status, SessionId, ClinicId FROM cfg.ServicePoint ORDER BY ServicePointId")).ToList();
            var serves = (await c.QueryAsync<(int Sp, int Svc)>("SELECT ServicePointId, ServiceId FROM cfg.ServicePointService")).ToList();
            return Results.Ok(new { rooms = rooms.Select(r => new { id = r.Id, name = r.Name, serves = serves.Where(s => s.Sp == r.Id).Select(s => s.Svc), status = r.Status, sessionId = r.SessionId?.ToString(), clinicId = r.ClinicId?.ToString() }) });
        });
        app.MapPost("/api/org/rooms", async (HttpContext ctx, RoomIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); if (string.IsNullOrWhiteSpace(b.Name)) throw new ApiException(400, "name is required"); if (b.Name.Length > 60) throw new ApiException(400, "Name is too long");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var serves = (b.Serves ?? []).Distinct().ToList();
            if (serves.Count > 0 && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM cfg.Service WHERE IsActive = 1 AND ServiceId IN @serves", new { serves }, tx) != serves.Count) throw new ApiException(404, "Service not found");
            if (b.ClinicId is not null && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.Clinic WHERE ClinicId = @id", new { id = b.ClinicId }, tx) == 0) throw new ApiException(404, "Clinic not found");
            var id = await c.ExecuteScalarAsync<int>("INSERT cfg.ServicePoint (TenantId, BranchId, Name, ClinicId) OUTPUT INSERTED.ServicePointId VALUES (@t, (SELECT TOP 1 BranchId FROM org.Branch ORDER BY BranchId), @n, @clinic)", new { t = me.TenantId, n = b.Name.Trim(), clinic = b.ClinicId }, tx);
            foreach (var s in serves) await c.ExecuteAsync("INSERT cfg.ServicePointService (ServicePointId, ServiceId, TenantId) VALUES (@id, @s, @t)", new { id, s, t = me.TenantId }, tx);
            await c.AuditAsync(me, "room.create", "ServicePoint", id, null, tx); await tx.CommitAsync();
            return Results.Created($"/api/org/rooms/{id}", new { id, name = b.Name.Trim(), serves, clinicId = b.ClinicId?.ToString() });
        });
        app.MapPost("/api/org/services", async (HttpContext ctx, ServiceIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); if (string.IsNullOrWhiteSpace(b.Code) || string.IsNullOrWhiteSpace(b.Name)) throw new ApiException(400, "code and name are required");
            var code = b.Code.Trim().ToUpperInvariant(); var prefix = (b.Prefix ?? code).Trim();
            if (code.Length > 8 || !Regex.IsMatch(code, "^[A-Z0-9]+$")) throw new ApiException(400, "Code is 1 to 8 letters or digits");
            if (prefix.Length is < 1 or > 8) throw new ApiException(400, "Prefix is 1 to 8 characters"); if ((b.PriorityPrefix ?? "P").Length > 5) throw new ApiException(400, "Priority prefix is 5 characters at most");
            if (b.Name.Length > 80) throw new ApiException(400, "Name is too long");
            var n = QueueModule.Validate(b.Numbering ?? new QueueModule.NumberingIn(null, b.Pad, b.StartAt, null, null, null, null, null));
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var branch = await FirstBranchAsync(c, tx);
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM cfg.Service WITH (UPDLOCK, HOLDLOCK) WHERE BranchId = @branch AND Code = @code", new { branch, code }, tx) > 0) throw new ApiException(409, "Service code already exists");
            var id = await c.ExecuteScalarAsync<int>("INSERT cfg.Service (TenantId, BranchId, Code, Name) OUTPUT INSERTED.ServiceId VALUES (@t, @branch, @code, @name)", new { t = me.TenantId, branch, code, name = b.Name.Trim() }, tx);
            await c.ExecuteAsync(@"INSERT cfg.NumberingRule (ServiceId, TenantId, Prefix, PriorityPrefix, Format, PadLength, StartAt, ResetPolicy, Scope, SeparatePrioritySeries, MaxValue, SkipContaining) VALUES (@id, @t, @prefix, @pp, @Format, @Pad, @StartAt, @ResetPolicy, @Scope, @Sep, @Max, @Skip)",
                new { id, t = me.TenantId, prefix, pp = b.PriorityPrefix ?? "P", n.Format, n.Pad, n.StartAt, n.ResetPolicy, n.Scope, Sep = n.SeparatePrioritySeries, n.Max, Skip = string.Join(',', n.SkipContaining!) }, tx);
            await c.AuditAsync(me, "service.create", "Service", id, new { code }, tx); await tx.CommitAsync();
            return Results.Created($"/api/org/services/{id}", new { id, code, name = b.Name.Trim(), prefix, priorityPrefix = b.PriorityPrefix ?? "P", pad = n.Pad, startAt = n.StartAt });
        });

        // ---- Doctors ----
        async Task<List<object>> Providers(SqlConnection c, bool forPatient, int? clinicId, int? onlyId = null)
        {
            var rows = (await c.QueryAsync<(int DoctorId, int? UserId, string Name, string PrcNo, string? PtrNo, string Specialty, string? QueuePrefix, long? InFee, long? OnFee)>(
                "SELECT DoctorId, UserId, Name, PrcNo, PtrNo, Specialty, QueuePrefix, InPersonFeeCentavos, OnlineFeeCentavos FROM clinic.Doctor WHERE IsActive = 1 AND (@id IS NULL OR DoctorId = @id) ORDER BY DoctorId", new { id = onlyId })).ToList();
            var links = (await c.QueryAsync<(int D, int C)>("SELECT dc.DoctorId, dc.ClinicId FROM clinic.DoctorClinic dc JOIN clinic.Doctor d ON d.DoctorId = dc.DoctorId")).ToList();
            return rows.Where(r => clinicId is null || links.Any(l => l.D == r.DoctorId && l.C == clinicId)).Select(r => (object)new Dictionary<string, object?>
            {
                ["id"] = r.DoctorId.ToString(), ["userId"] = forPatient ? null : r.UserId?.ToString(), ["name"] = r.Name, ["prcNo"] = r.PrcNo, ["ptrNo"] = r.PtrNo, ["specialty"] = r.Specialty, ["queuePrefix"] = r.QueuePrefix,
                ["clinicIds"] = links.Where(l => l.D == r.DoctorId).Select(l => l.C.ToString()).ToList(), ["inPersonFee"] = r.InFee / 100m, ["onlineFee"] = r.OnFee / 100m,
            }).ToList();
        }
        // Patients need this list to pick a doctor (the dev server wrongly limited it to staff), so every logged-in role may read it; patients do not see user ids.
        app.MapGet("/api/providers", async (HttpContext ctx, Db db, int? clinicId) =>
        {
            var me = ctx.Need(Roles.All); await using var c = await db.OpenAsync(me.TenantId);
            return Results.Ok(new { providers = await Providers(c, me.Role == "PATIENT", clinicId) });
        });
        app.MapPost("/api/providers", async (HttpContext ctx, ProviderIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); if (string.IsNullOrWhiteSpace(b.Name) || string.IsNullOrWhiteSpace(b.PrcNo)) throw new ApiException(400, "name and prcNo are required");
            if (!Regex.IsMatch(b.PrcNo, @"^\d{5,8}$")) throw new ApiException(400, "PRC license number must be 5 to 8 digits");
            if (b.Name.Length > 120 || b.PtrNo is { Length: > 20 } || b.Specialty is { Length: > 60 }) throw new ApiException(400, "A field is too long");
            var prefix = (string.IsNullOrWhiteSpace(b.QueuePrefix) ? new string(b.Name.Where(char.IsAsciiLetter).Take(3).ToArray()) : b.QueuePrefix.Trim()).ToUpperInvariant();
            if (prefix.Length is < 1 or > 5 || !Regex.IsMatch(prefix, "^[A-Z0-9]+$")) throw new ApiException(400, "Queue prefix is 1 to 5 letters or digits");
            long? inFee = Cents(b.InPersonFee, "In-person fee"), onFee = Cents(b.OnlineFee, "Online fee");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var clinics = (b.ClinicIds ?? []).Distinct().ToList();
            if (clinics.Count > 0 && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.Clinic WHERE ClinicId IN @clinics", new { clinics }, tx) != clinics.Count) throw new ApiException(404, "Clinic not found");
            if (b.UserId is not null && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM sec.UserAccount WHERE UserId = @u AND TenantId = @t AND Role = 'DOCTOR'", new { u = b.UserId, t = me.TenantId }, tx) == 0) throw new ApiException(404, "Doctor login not found");
            int id;
            try { id = await c.ExecuteScalarAsync<int>(@"INSERT clinic.Doctor (TenantId, UserId, Name, PrcNo, PtrNo, Specialty, QueuePrefix, InPersonFeeCentavos, OnlineFeeCentavos) OUTPUT INSERTED.DoctorId VALUES (@t, @u, @n, @prc, @ptr, @spec, @prefix, @inFee, @onFee)",
                new { t = me.TenantId, u = b.UserId, n = b.Name.Trim(), prc = b.PrcNo, ptr = b.PtrNo, spec = b.Specialty ?? "General", prefix, inFee, onFee }, tx); }
            catch (SqlException e) when (e.Number is 2601 or 2627) { throw new ApiException(409, "A doctor with this PRC number already exists; link them to another clinic instead"); }
            foreach (var cl in clinics) await c.ExecuteAsync("INSERT clinic.DoctorClinic (DoctorId, ClinicId) VALUES (@id, @cl)", new { id, cl }, tx);
            await c.AuditAsync(me, "provider.create", "Doctor", id, null, tx); await tx.CommitAsync();
            return Results.Created($"/api/providers/{id}", (await Providers(c, false, null, id))[0]);
        });
        app.MapPost("/api/providers/{id:int}/clinics", async (HttpContext ctx, int id, LinkClinicIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.Doctor WHERE DoctorId = @id", new { id }, tx) == 0) throw new ApiException(404, "Doctor not found");
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.Clinic WHERE ClinicId = @c", new { c = b.ClinicId }, tx) == 0) throw new ApiException(404, "Clinic not found");
            await c.ExecuteAsync("IF NOT EXISTS (SELECT 1 FROM clinic.DoctorClinic WHERE DoctorId = @id AND ClinicId = @cl) INSERT clinic.DoctorClinic (DoctorId, ClinicId) VALUES (@id, @cl)", new { id, cl = b.ClinicId }, tx);
            await c.AuditAsync(me, "provider.link", "Doctor", id, new { clinicId = b.ClinicId }, tx); await tx.CommitAsync();
            return Results.Ok((await Providers(c, false, null, id))[0]);
        });

        // ---- Secretaries (many to many with doctors) ----
        static object AssignView(int id, int user, int doctor, bool[] p) => new { id = id.ToString(), secretaryUserId = user.ToString(), providerId = doctor.ToString(), permissions = Perm.Zip(p).ToDictionary(x => x.First, x => x.Second) };
        const string AssignSql = "SELECT AssignmentId, UserId, DoctorId, CanBook, CanCheckIn, CanCallNext, CanReschedule, CanUploadRecords, CanCollectPayment FROM clinic.SecretaryAssignment";
        app.MapPost("/api/assignments", async (HttpContext ctx, AssignIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var role = await c.ExecuteScalarAsync<string?>("SELECT Role FROM sec.UserAccount WHERE UserId = @u AND TenantId = @t", new { u = b.SecretaryUserId, t = me.TenantId }, tx) ?? throw new ApiException(404, "User not found");
            if (role != "SECRETARY") throw new ApiException(400, "That user is not a secretary");
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.Doctor WHERE DoctorId = @d", new { d = b.ProviderId }, tx) == 0) throw new ApiException(404, "Doctor not found");
            bool P(string k) => b.Permissions is null ? k != "billing" : b.Permissions.TryGetValue(k, out var v) && v;
            await c.ExecuteAsync(@"MERGE clinic.SecretaryAssignment WITH (HOLDLOCK) AS t USING (SELECT @u AS UserId, @d AS DoctorId) s ON t.UserId = s.UserId AND t.DoctorId = s.DoctorId
                WHEN MATCHED THEN UPDATE SET CanBook = @book, CanCheckIn = @checkIn, CanCallNext = @callNext, CanReschedule = @reschedule, CanUploadRecords = @uploads, CanCollectPayment = @billing
                WHEN NOT MATCHED THEN INSERT (TenantId, UserId, DoctorId, CanBook, CanCheckIn, CanCallNext, CanReschedule, CanUploadRecords, CanCollectPayment) VALUES (@t, @u, @d, @book, @checkIn, @callNext, @reschedule, @uploads, @billing);",
                new { t = me.TenantId, u = b.SecretaryUserId, d = b.ProviderId, book = P("book"), checkIn = P("checkIn"), callNext = P("callNext"), reschedule = P("reschedule"), uploads = P("uploads"), billing = P("billing") }, tx);
            var a = await c.QuerySingleAsync($"{AssignSql} WHERE UserId = @u AND DoctorId = @d", new { u = b.SecretaryUserId, d = b.ProviderId }, tx);
            await c.AuditAsync(me, "assignment.set", "Assignment", (int)a.AssignmentId, Perm.ToDictionary(k => k, P), tx); await tx.CommitAsync();
            return Results.Created($"/api/assignments/{a.AssignmentId}", AssignView((int)a.AssignmentId, (int)a.UserId, (int)a.DoctorId, [a.CanBook, a.CanCheckIn, a.CanCallNext, a.CanReschedule, a.CanUploadRecords, a.CanCollectPayment]));
        });
        app.MapGet("/api/assignments", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(Roles.Staff); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync($"{AssignSql} WHERE (@u IS NULL OR UserId = @u) ORDER BY AssignmentId", new { u = me.Role == "SECRETARY" ? me.UserId : (int?)null });
            return Results.Ok(new { assignments = rows.Select(a => AssignView((int)a.AssignmentId, (int)a.UserId, (int)a.DoctorId, [a.CanBook, a.CanCheckIn, a.CanCallNext, a.CanReschedule, a.CanUploadRecords, a.CanCollectPayment])) });
        });
        app.MapDelete("/api/assignments/{id:int}", async (HttpContext ctx, int id, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            if (await c.ExecuteAsync("DELETE clinic.SecretaryAssignment WHERE AssignmentId = @id", new { id }, tx) == 0) throw new ApiException(404, "Not found");
            await c.AuditAsync(me, "assignment.remove", "Assignment", id, null, tx); await tx.CommitAsync();
            return Results.Ok(new { ok = true });
        });

        // ---- Weekly schedule ----
        const string SchedSql = "SELECT ScheduleId AS id, DoctorId AS providerId, ClinicId AS clinicId, Weekday AS weekday, CONVERT(VARCHAR(5), StartTime, 108) AS [start], CONVERT(VARCHAR(5), EndTime, 108) AS [end], SlotMinutes AS slotMinutes, Capacity AS capacity, Mode AS mode, ServicePointId AS roomId, ServiceId AS serviceId FROM clinic.Schedule";
        static object SchedView(dynamic s) => new { id = ((int)s.id).ToString(), providerId = ((int)s.providerId).ToString(), clinicId = ((int)s.clinicId).ToString(), s.weekday, s.start, s.end, s.slotMinutes, s.capacity, s.mode, s.roomId, s.serviceId };
        app.MapGet("/api/providers/{id:int}/schedules", async (HttpContext ctx, int id, Db db) =>
        {
            var me = ctx.Need(Roles.StaffAndPatient); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync($"{SchedSql} s WHERE s.DoctorId = @id AND EXISTS (SELECT 1 FROM clinic.Doctor d WHERE d.DoctorId = s.DoctorId) ORDER BY Weekday, StartTime", new { id });
            return Results.Ok(new { schedules = rows.Select(SchedView) });
        });
        app.MapPost("/api/providers/{id:int}/schedules", async (HttpContext ctx, int id, ScheduleIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin);
            if (b.Weekday is null || b.Start is null || b.End is null || b.ClinicId <= 0) throw new ApiException(400, "clinicId, weekday, start and end are required");
            if (b.Weekday is < 0 or > 6 || !Hhmm.IsMatch(b.Start) || !Hhmm.IsMatch(b.End) || string.CompareOrdinal(b.Start, b.End) >= 0) throw new ApiException(400, "Check weekday (0-6) and times (HH:MM, start before end)");
            var mode = b.Mode ?? "IN_PERSON"; if (mode is not ("IN_PERSON" or "ONLINE" or "BOTH")) throw new ApiException(400, "Mode must be IN_PERSON, ONLINE or BOTH");
            var slot = b.SlotMinutes ?? 15; var cap = b.Capacity ?? 1;
            if (slot is < 1 or > 240 || cap is < 1 or > 100) throw new ApiException(400, "Slot length must be 1 to 240 minutes and capacity 1 to 100");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            // Locking the doctor row makes two admins adding schedules at once take turns, so the overlap check below cannot be raced.
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.Doctor WITH (UPDLOCK, ROWLOCK) WHERE DoctorId = @id", new { id }, tx) == 0) throw new ApiException(404, "Doctor not found");
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.DoctorClinic WHERE DoctorId = @id AND ClinicId = @cl", new { id, cl = b.ClinicId }, tx) == 0) throw new ApiException(400, "Doctor does not work at this clinic");
            var clash = await c.QueryFirstOrDefaultAsync("SELECT TOP 1 CONVERT(VARCHAR(5), StartTime, 108) AS s, CONVERT(VARCHAR(5), EndTime, 108) AS e FROM clinic.Schedule WHERE DoctorId = @id AND Weekday = @w AND StartTime < @end AND @start < EndTime", new { id, w = b.Weekday, start = b.Start, end = b.End }, tx);
            if (clash is not null) throw new ApiException(409, $"Overlaps another schedule ({clash.s}-{clash.e}) for this doctor");   // one doctor cannot be at two places at once
            var service = b.ServiceId ?? await FirstServiceAsync(c, tx);
            var newId = await c.ExecuteScalarAsync<int>(@"INSERT clinic.Schedule (DoctorId, ClinicId, Weekday, StartTime, EndTime, SlotMinutes, Capacity, Mode, ServicePointId, ServiceId) OUTPUT INSERTED.ScheduleId VALUES (@id, @cl, @w, @start, @end, @slot, @cap, @mode, @room, @service)",
                new { id, cl = b.ClinicId, w = b.Weekday, start = b.Start, end = b.End, slot, cap, mode, room = b.RoomId, service }, tx);
            await c.AuditAsync(me, "schedule.create", "Schedule", newId, null, tx); await tx.CommitAsync();
            return Results.Created($"/api/providers/{id}/schedules/{newId}", SchedView(await c.QuerySingleAsync($"{SchedSql} WHERE ScheduleId = @newId", new { newId })));
        });

        // ---- Daily sessions: the doctor opens the clinic for the day; patients and tickets attach to it ----
        app.MapPost("/api/sessions", async (HttpContext ctx, SessionIn b, Db db) =>
        {
            var me = ctx.Need(SessionRoles);
            if (b.ProviderId <= 0 || b.ClinicId <= 0 || string.IsNullOrWhiteSpace(b.Date)) throw new ApiException(400, "providerId, clinicId and date are required");
            if (!Regex.IsMatch(b.Date, @"^\d{4}-\d{2}-\d{2}$") || !DateOnly.TryParseExact(b.Date, "yyyy-MM-dd", out var date)) throw new ApiException(400, "Date must be YYYY-MM-DD");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var doc = await c.QueryFirstOrDefaultAsync<(int? UserId, string Name)?>("SELECT UserId, Name FROM clinic.Doctor WHERE DoctorId = @id", new { id = b.ProviderId }, tx) ?? throw new ApiException(404, "Doctor not found");
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.DoctorClinic WHERE DoctorId = @id AND ClinicId = @cl", new { id = b.ProviderId, cl = b.ClinicId }, tx) == 0) throw new ApiException(400, "Doctor does not work at this clinic");
            if (me.Role == "DOCTOR" && doc.UserId != me.UserId) throw new ApiException(403, "You can only manage your own sessions");
            await Perms.RequireSecretaryAsync(c, me, b.ProviderId, "book", "You are not assigned to this doctor", tx);
            if (b.RoomId is not null && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM cfg.ServicePoint WHERE ServicePointId = @r", new { r = b.RoomId }, tx) == 0) throw new ApiException(404, "Room not found");
            var service = b.ServiceId ?? await FirstServiceAsync(c, tx);
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM cfg.Service WHERE ServiceId = @s AND IsActive = 1", new { s = service }, tx) == 0) throw new ApiException(404, "Service not found");
            var id = await c.ExecuteScalarAsync<int>("INSERT clinic.ProviderSession (TenantId, DoctorId, ClinicId, ServicePointId, ServiceId, SessionDate) OUTPUT INSERTED.SessionId VALUES (@t, @d, @cl, @room, @svc, @date)",
                new { t = me.TenantId, d = b.ProviderId, cl = b.ClinicId, room = b.RoomId, svc = service, date = date.ToDateTime(TimeOnly.MinValue) }, tx);
            await c.AuditAsync(me, "session.create", "Session", id, null, tx); await tx.CommitAsync();
            return Results.Created($"/api/sessions/{id}", SessionView((await LoadSession(c, id))!));
        });
        app.MapGet("/api/sessions", async (HttpContext ctx, Db db, string? date, int? providerId, int? clinicId) =>
        {
            var me = ctx.Need(Roles.StaffAndPatient); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync<SessionRow>(@"SELECT s.SessionId, s.DoctorId, s.ClinicId, s.ServicePointId, s.ServiceId, CONVERT(VARCHAR(10), s.SessionDate, 23) AS [Date], s.Status, s.DelayMinutes, s.OpenedAt, d.UserId AS DoctorUserId, d.Name AS DoctorName, d.QueuePrefix
                FROM clinic.ProviderSession s JOIN clinic.Doctor d ON d.DoctorId = s.DoctorId
                WHERE (@date IS NULL OR s.SessionDate = @date) AND (@p IS NULL OR s.DoctorId = @p) AND (@cl IS NULL OR s.ClinicId = @cl) ORDER BY s.SessionDate, s.SessionId", new { date = date, p = providerId, cl = clinicId });
            return Results.Ok(new { sessions = rows.Select(s => SessionView(s)) });
        });

        app.MapPost("/api/sessions/{id:int}/open", async (HttpContext ctx, int id, OpenIn? b, Db db) =>
        {
            var me = ctx.Need(SessionRoles); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var s = await NeedSession(c, me, id, tx, forUpdate: true);
            await Perms.RequireSecretaryAsync(c, me, s.DoctorId, "callNext", "You are not assigned to this doctor", tx);
            if (s.Status is not ("PLANNED" or "PAUSED")) throw new ApiException(409, $"Session is {s.Status.ToLowerInvariant()}");
            var roomId = b?.RoomId ?? s.ServicePointId ?? throw new ApiException(400, "Choose a room");
            var room = await c.QueryFirstOrDefaultAsync<(long? Cur, int? Sess)?>("SELECT CurrentTicketId, SessionId FROM cfg.ServicePoint WITH (UPDLOCK, ROWLOCK) WHERE ServicePointId = @r", new { r = roomId }, tx) ?? throw new ApiException(404, "Room not found");
            if (room.Cur is not null) throw new ApiException(409, "Finish the current ticket first");
            if (room.Sess is not null && room.Sess != id) throw new ApiException(409, "That room already has an open session");
            try
            {
                await c.ExecuteAsync("UPDATE clinic.ProviderSession SET Status = 'OPEN', OpenedAt = SYSUTCDATETIME(), ServicePointId = @r WHERE SessionId = @id", new { r = roomId, id }, tx);
                await c.ExecuteAsync("UPDATE cfg.ServicePoint SET SessionId = @id WHERE ServicePointId = @r", new { r = roomId, id }, tx);
            }
            catch (SqlException e) when (e.Number is 2601 or 2627)
            { throw new ApiException(409, e.Message.Contains("UX_Session_OpenDoctor") ? "This doctor already has an open session at another clinic or room" : "That room already has an open session"); }
            await c.AuditAsync(me, "session.open", "Session", id, null, tx);
            await c.ExecuteAsync("INSERT q.QueueEvent (TenantId, EventType, ServicePointId, PayloadJson) VALUES (@t, 'session.changed', @r, @p)", new { t = me.TenantId, r = roomId, p = $"{{\"sessionId\":{id},\"status\":\"OPEN\"}}" }, tx);
            await tx.CommitAsync();
            return Results.Ok(SessionView((await LoadSession(c, id))!));
        });

        app.MapPost("/api/sessions/{id:int}/delay", async (HttpContext ctx, int id, DelayIn b, Db db) =>
        {
            var me = ctx.Need(SessionRoles); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var s = await NeedSession(c, me, id, tx, forUpdate: true);
            if (b.Minutes is null or < 0 or > 480) throw new ApiException(400, "Minutes must be 0 to 480");
            await Perms.RequireSecretaryAsync(c, me, s.DoctorId, "callNext", "You are not assigned to this doctor", tx);
            await c.ExecuteAsync("UPDATE clinic.ProviderSession SET DelayMinutes = @m WHERE SessionId = @id", new { m = b.Minutes, id }, tx);
            var waiting = (await c.QueryAsync<(string TicketNo, string? Mobile)>("SELECT TicketNo, Mobile FROM q.Ticket WHERE ProviderSessionId = @id AND Status = 'WAITING' AND CheckedIn = 1", new { id }, tx)).Where(t => !string.IsNullOrEmpty(t.Mobile)).ToList();
            foreach (var t in waiting) await c.NotifyAsync(me.TenantId, "SMS", t.Mobile, "doctor.delay", new { ticketNo = t.TicketNo, minutes = b.Minutes, doctor = s.DoctorName }, tx: tx);
            await c.AuditAsync(me, "session.delay", "Session", id, new { minutes = b.Minutes }, tx);
            await c.ExecuteAsync("INSERT q.QueueEvent (TenantId, EventType, PayloadJson) VALUES (@t, 'session.changed', @p)", new { t = me.TenantId, p = $"{{\"sessionId\":{id},\"delay\":{b.Minutes}}}" }, tx);
            await tx.CommitAsync();
            return Results.Ok(SessionView((await LoadSession(c, id))!, ("notified", waiting.Count)));
        });

        app.MapPost("/api/sessions/{id:int}/close", async (HttpContext ctx, int id, Db db) =>
        {
            var me = ctx.Need(SessionRoles); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var s = await NeedSession(c, me, id, tx, forUpdate: true);
            await Perms.RequireSecretaryAsync(c, me, s.DoctorId, "callNext", "You are not assigned to this doctor", tx);
            if (s.Status == "CLOSED") throw new ApiException(409, "Already closed");
            var room = s.ServicePointId is null ? null : await c.QueryFirstOrDefaultAsync<(long? Cur, int? Sess)?>("SELECT CurrentTicketId, SessionId FROM cfg.ServicePoint WITH (UPDLOCK, ROWLOCK) WHERE ServicePointId = @r", new { r = s.ServicePointId }, tx);
            if (room?.Cur is not null && room.Value.Sess == id) throw new ApiException(409, "Finish the current patient first");
            var left = (await c.QueryAsync<(string TicketNo, string? Mobile)>("UPDATE q.Ticket SET Status = 'CANCELLED', EndedAt = SYSUTCDATETIME() OUTPUT INSERTED.TicketNo, INSERTED.Mobile WHERE ProviderSessionId = @id AND Status = 'WAITING'", new { id }, tx)).ToList();
            foreach (var t in left.Where(t => !string.IsNullOrEmpty(t.Mobile))) await c.NotifyAsync(me.TenantId, "SMS", t.Mobile, "session.closed", new { ticketNo = t.TicketNo, doctor = s.DoctorName }, tx: tx);
            await c.ExecuteAsync("UPDATE cfg.ServicePoint SET SessionId = NULL WHERE SessionId = @id", new { id }, tx);
            await c.ExecuteAsync("UPDATE clinic.ProviderSession SET Status = 'CLOSED', ClosedAt = SYSUTCDATETIME() WHERE SessionId = @id", new { id }, tx);
            await c.AuditAsync(me, "session.close", "Session", id, new { cancelled = left.Count }, tx);
            await c.ExecuteAsync("INSERT q.QueueEvent (TenantId, EventType, PayloadJson) VALUES (@t, 'session.changed', @p)", new { t = me.TenantId, p = $"{{\"sessionId\":{id},\"status\":\"CLOSED\"}}" }, tx);
            await tx.CommitAsync();
            return Results.Ok(SessionView((await LoadSession(c, id))!, ("cancelledTickets", left.Count)));
        });

        // Join a doctor's queue: a patient from the app, or the front desk.
        app.MapPost("/api/sessions/{id:int}/tickets", async (HttpContext ctx, int id, SessionTicketIn? b, Db db) =>
        {
            var me = ctx.Need(Roles.StaffAndPatient); b ??= new(null, null, null, null);
            await using var c = await db.OpenAsync(me.TenantId);
            var s = await LoadSession(c, id) ?? throw new ApiException(404, "Session not found");
            if (s.Status != "OPEN") throw new ApiException(409, "This doctor is not taking patients right now");
            await Perms.RequireSecretaryAsync(c, me, s.DoctorId, "book", "You are not assigned to this doctor");
            if (b.PatientName is { Length: > 120 } || b.Mobile is { Length: > 20 }) throw new ApiException(400, "Name or mobile number is too long");
            int? patientId = b.PatientId;
            if (patientId is not null)   // a patient may only attach their own linked record; staff may attach any record of their organisation
            {
                var ok = me.Role == "PATIENT" ? await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM pat.Patient WHERE PatientId = @p AND UserId = @u", new { p = patientId, u = me.UserId }) > 0
                                              : await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM pat.Patient WHERE PatientId = @p", new { p = patientId }) > 0;
                if (!ok) throw new ApiException(me.Role == "PATIENT" ? 403 : 404, me.Role == "PATIENT" ? "That patient record is not yours" : "Patient not found");
            }
            var t = await c.QuerySingleAsync("q.usp_IssueTicket", new { ServiceId = s.ServiceId, PriorityClassCode = b.PriorityClass ?? "NONE", Channel = me.Role == "PATIENT" ? "APP" : "DESK", PatientName = b.PatientName ?? me.Name, b.Mobile,
                ProviderSessionId = id, PrefixOverride = s.QueuePrefix, PatientId = patientId }, commandType: CommandType.StoredProcedure);
            return Results.Created($"/api/tickets/{(long)t.TicketId}", await TicketViews.GetAsync(c, (long)t.TicketId, true));
        });
    }
}
