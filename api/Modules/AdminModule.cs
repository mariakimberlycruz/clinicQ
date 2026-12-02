using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ClinicQ.Api.Services;
using Dapper;
using Microsoft.Data.SqlClient;
using static ClinicQ.Api.Services.AdminImport;

namespace ClinicQ.Api.Modules;

/// Bulk CSV import (users, patients, rooms) with dry run / commit / undo within 24 hours, reports, and voice settings (org -> branch -> display -> room).
public sealed class AdminModule : IModule
{
    record ImportIn(string? Csv, bool? DryRun, bool? SkipErrors);

    sealed class ImportRow { public int Row { get; set; } public string Status { get; set; } = ""; public List<string> Messages { get; set; } = []; public Dictionary<string, string> R { get; set; } = []; public Validation V { get; set; } = new(); }
    sealed class BatchRow { public int BatchId { get; set; } public DateTime CreatedAt { get; set; } public DateTime? UndoneAt { get; set; } }
    sealed class BatchItem { public string Entity { get; set; } = ""; public int EntityId { get; set; } }
    sealed class CountRow { public string K { get; set; } = ""; public int N { get; set; } }
    sealed class WaitRow { public double? Avg { get; set; } public double? Max { get; set; } public int Over30 { get; set; } public int N { get; set; } }
    sealed class ApptRow { public string Status { get; set; } = ""; public int N { get; set; } public int Online { get; set; } }
    sealed class RevRow { public long Collected { get; set; } public long Refunded { get; set; } public long Online { get; set; } }
    sealed class DocRow { public int DoctorId { get; set; } public string Name { get; set; } = ""; public int Sessions { get; set; } public int Seen { get; set; } public int NoShows { get; set; } }
    sealed class VoiceRow { public string ScopeKey { get; set; } = ""; public string Json { get; set; } = ""; }

    static List<ImportRow> Evaluate(Spec spec, object? prep, List<string> head, List<List<string>> rows)
    {
        var seen = new HashSet<string>(); var results = new List<ImportRow>(rows.Count);
        for (var i = 0; i < rows.Count; i++)
        {
            var r = new Dictionary<string, string>(); var cells = rows[i];
            for (var j = 0; j < head.Count; j++) r[head[j]] = (j < cells.Count ? cells[j] : "").Trim();
            var v = spec.Validate(r, prep, seen);
            if (v.Errors.Count == 0 && v.Duplicate is null) seen.Add(v.Key);
            results.Add(new ImportRow { Row = i + 2, R = r, V = v, Status = v.Errors.Count > 0 ? "ERROR" : v.Duplicate is not null ? "DUPLICATE" : "OK", Messages = v.Errors.Count > 0 ? v.Errors : v.Duplicate is not null ? [v.Duplicate] : [] });
        }
        return results;
    }

    public void Map(WebApplication app)
    {
        // ---------- bulk import ----------
        app.MapPost("/api/import/{type}", async (HttpContext ctx, string type, ImportIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin);
            var spec = SpecFor(type) ?? throw new ApiException(404, "Import type must be users, patients or rooms");
            if (string.IsNullOrWhiteSpace(b.Csv)) throw new ApiException(400, "Upload a CSV file");
            if (b.Csv.Length > MaxChars) throw new ApiException(413, "File is too large (5 MB max)");
            var all = ParseCsv(b.Csv); var head = all[0].Select(h => h.Trim().ToLowerInvariant()).ToList(); var rows = all.Skip(1).ToList();
            var missing = spec.Cols.Where(x => !head.Contains(x)).ToList();
            if (missing.Count > 0) throw new ApiException(400, $"Missing columns: {string.Join(", ", missing)}");
            if (rows.Count > MaxRows) throw new ApiException(400, "Up to 5000 rows at a time");
            var recs = rows.Select(cells => head.Select((h, j) => (h, v: (j < cells.Count ? cells[j] : "").Trim())).GroupBy(x => x.h).ToDictionary(g => g.Key, g => g.Last().v)).ToList();
            var dryRun = b.DryRun != false;

            await using var c = await db.OpenAsync(me.TenantId);
            object Show(List<ImportRow> res) => res.Where(x => x.Status != "OK").Take(200).Select(x => new { row = x.Row, status = x.Status, messages = x.Messages }).ToList();
            object Summary(List<ImportRow> res) => new { total = res.Count, ok = res.Count(x => x.Status == "OK"), errors = res.Count(x => x.Status == "ERROR"), duplicates = res.Count(x => x.Status == "DUPLICATE") };

            if (dryRun)
            {
                var res = Evaluate(spec, await spec.PrepareAsync(c, null, me, recs), head, rows);
                return Results.Ok(new { dryRun = true, summary = Summary(res), rows = Show(res) });
            }

            // Commit: one transaction, and one import at a time per organisation (so two people cannot both create the same patient).
            await using var tx = (SqlTransaction)await c.BeginTransactionAsync();
            var lk = await c.ExecuteScalarAsync<int>("DECLARE @r INT; EXEC @r = sp_getapplock @Resource = @res, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 30000; SELECT @r", new { res = $"import:{me.TenantId}" }, tx);
            if (lk < 0) throw new ApiException(409, "Another import is running. Try again in a minute.");
            var prep = await spec.PrepareAsync(c, tx, me, recs);
            var results = Evaluate(spec, prep, head, rows); var errors = results.Count(x => x.Status == "ERROR");
            if (errors > 0 && b.SkipErrors != true) throw new ApiException(422, $"{errors} rows have errors. Fix them, or import the valid rows only.");
            var ok = results.Where(x => x.Status == "OK").Select(x => (x.R, x.V)).ToList();
            var created = await spec.CreateAllAsync(c, tx, me, ok, prep);
            var batchId = await c.ExecuteScalarAsync<int>("INSERT sys2.ImportBatch (TenantId, Kind, CreatedBy, RowsOk, RowsSkipped) OUTPUT INSERTED.BatchId VALUES (@t, @k, @by, @ok, @skip)",
                new { t = me.TenantId, k = type, by = me.UserId, ok = created.Count, skip = results.Count - created.Count }, tx);
            await c.ExecuteAsync("INSERT sys2.ImportBatchItem (BatchId, Entity, EntityId, TenantId) SELECT @b, Entity, Id, @t FROM OPENJSON(@j) WITH (Entity VARCHAR(10) '$.entity', Id INT '$.id')",
                new { b = batchId, t = me.TenantId, j = JsonSerializer.Serialize(created.Select(x => new { entity = x.Entity, id = x.Id })) }, tx);
            await c.AuditAsync(me, "import.commit", "ImportBatch", batchId, new { type, created = created.Count }, tx);
            await c.ExecuteAsync("INSERT sec.AuditLog (TenantId, UserId, Action, Entity, EntityId, Detail) SELECT @t, @u, @a, @e, CAST(EntityId AS VARCHAR(40)), @d FROM sys2.ImportBatchItem WHERE BatchId = @b",
                new { t = me.TenantId, u = me.AuditUserId, a = $"import.{spec.Entity.ToLowerInvariant()}", e = spec.Entity == "USER" ? "User" : spec.Entity == "PATIENT" ? "Patient" : "ServicePoint", d = JsonSerializer.Serialize(new { batch = batchId.ToString() }), b = batchId }, tx);
            await tx.CommitAsync();
            return Results.Ok(new { batchId = batchId.ToString(), created = created.Count, summary = Summary(results), rows = Show(results) });
        });

        app.MapPost("/api/import/batches/{id}/undo", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId); await using var tx = (SqlTransaction)await c.BeginTransactionAsync();
            var batch = int.TryParse(id, out var bid) ? await c.QueryFirstOrDefaultAsync<BatchRow>("SELECT BatchId, CreatedAt, UndoneAt FROM sys2.ImportBatch WITH (UPDLOCK, ROWLOCK) WHERE BatchId = @bid AND TenantId = @t", new { bid, t = me.TenantId }, tx) : null;
            if (batch is null) throw new ApiException(404, "Import batch not found");
            if (batch.UndoneAt is not null) throw new ApiException(409, "Already undone");
            if (DateTime.UtcNow - DateTime.SpecifyKind(batch.CreatedAt, DateTimeKind.Utc) > TimeSpan.FromHours(24)) throw new ApiException(409, "Imports can only be undone within 24 hours");
            int removed = 0, kept = 0;
            foreach (var it in await c.QueryAsync<BatchItem>("SELECT Entity, EntityId FROM sys2.ImportBatchItem WHERE BatchId = @bid ORDER BY EntityId", new { bid }, tx))
                if (await TryRemoveAsync(c, tx, it.Entity, it.EntityId)) removed++; else kept++;
            await c.ExecuteAsync("UPDATE sys2.ImportBatch SET UndoneAt = SYSUTCDATETIME() WHERE BatchId = @bid", new { bid }, tx);
            await c.AuditAsync(me, "import.undo", "ImportBatch", bid, new { removed, kept }, tx); await tx.CommitAsync();
            return Results.Ok(new { removed, keptBecauseInUse = kept });
        });

        // ---------- reports ----------
        app.MapGet("/api/reports/summary", async (HttpContext ctx, Db db, string? from, string? to) =>
        {
            var me = ctx.Need(Roles.Admin);
            static string? Day(string? s, string name) { if (string.IsNullOrEmpty(s)) return null; if (!DateOnly.TryParseExact(s, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var d)) throw new ApiException(400, $"{name} must be YYYY-MM-DD"); return d.ToString("yyyy-MM-dd"); }
            var f = Day(from, "from"); var t = Day(to, "to");
            await using var c = await db.OpenAsync(me.TenantId);
            var p = new { t = me.TenantId, from = f ?? "0001-01-01", to = t ?? "9999-12-31" };
            // Days are the branch's own days (AT TIME ZONE), not UTC days.
            await using var g = await c.QueryMultipleAsync(@"
                DECLARE @tk TABLE (ServiceId INT, Status VARCHAR(10), Channel VARCHAR(10), PriorityClassCode VARCHAR(12), CreatedAt DATETIME2, CalledAt DATETIME2, StartedAt DATETIME2, EndedAt DATETIME2, H INT);
                INSERT @tk SELECT x.ServiceId, x.Status, x.Channel, x.PriorityClassCode, x.CreatedAt, x.CalledAt, x.StartedAt, x.EndedAt, DATEPART(HOUR, x.Local)
                FROM (SELECT tk.*, CAST(tk.CreatedAt AT TIME ZONE 'UTC' AT TIME ZONE b.TimeZoneId AS DATETIME2) AS Local FROM q.Ticket tk JOIN org.Branch b ON b.BranchId = tk.BranchId WHERE tk.TenantId = @t) x
                WHERE CAST(x.Local AS DATE) BETWEEN @from AND @to;
                SELECT Status AS K, COUNT(*) AS N FROM @tk GROUP BY Status;
                SELECT s.Name AS K, COUNT(*) AS N FROM @tk k JOIN cfg.Service s ON s.ServiceId = k.ServiceId GROUP BY s.Name;
                SELECT Channel AS K, COUNT(*) AS N FROM @tk GROUP BY Channel;
                SELECT PriorityClassCode AS K, COUNT(*) AS N FROM @tk GROUP BY PriorityClassCode;
                SELECT RIGHT('0' + CAST(H AS VARCHAR(2)), 2) AS K, COUNT(*) AS N FROM @tk GROUP BY H ORDER BY H;
                SELECT AVG(CAST(DATEDIFF_BIG(MILLISECOND, CreatedAt, CalledAt) AS FLOAT)) / 60000.0 AS Avg, MAX(CAST(DATEDIFF_BIG(MILLISECOND, CreatedAt, CalledAt) AS FLOAT)) / 60000.0 AS Max,
                       ISNULL(SUM(CASE WHEN DATEDIFF_BIG(MILLISECOND, CreatedAt, CalledAt) > 1800000 THEN 1 ELSE 0 END), 0) AS Over30, COUNT(*) AS N FROM @tk WHERE CalledAt IS NOT NULL;
                SELECT AVG(CAST(DATEDIFF_BIG(MILLISECOND, StartedAt, EndedAt) AS FLOAT)) / 60000.0 AS Avg, 0 AS Over30, COUNT(*) AS N FROM @tk WHERE StartedAt IS NOT NULL AND EndedAt IS NOT NULL;", p);
            Dictionary<string, int> Counts() => g.Read<CountRow>().ToDictionary(x => x.K, x => x.N);
            var status = Counts(); var bySvc = Counts(); var byChannel = Counts(); var byPriority = Counts(); var byHour = Counts();
            var wait = g.ReadSingle<WaitRow>(); var svc = g.ReadSingle<WaitRow>();
            var appts = (await c.QueryAsync<ApptRow>(@"SELECT a.Status, COUNT(*) AS N, SUM(CASE WHEN a.Mode = 'ONLINE' AND a.Status IN ('BOOKED','DONE') THEN 1 ELSE 0 END) AS Online
                FROM appt.Appointment a JOIN clinic.Clinic cl ON cl.ClinicId = a.ClinicId JOIN org.Branch b ON b.BranchId = cl.BranchId
                WHERE a.TenantId = @t AND CAST(CAST(a.SlotStart AT TIME ZONE 'UTC' AT TIME ZONE b.TimeZoneId AS DATETIME2) AS DATE) BETWEEN @from AND @to GROUP BY a.Status", p)).ToList();
            var tz = await c.ExecuteScalarAsync<string?>("SELECT TOP 1 TimeZoneId FROM org.Branch ORDER BY BranchId") ?? "Singapore Standard Time";
            var rev = await c.QuerySingleAsync<RevRow>(@"SELECT ISNULL(SUM(p.AmountCentavos), 0) AS Collected, ISNULL(SUM(r.Refunded), 0) AS Refunded,
                  ISNULL((SELECT SUM(o.AmountCentavos) FROM tele.OnlinePayment o JOIN appt.Appointment oa ON oa.AppointmentId = o.AppointmentId
                          WHERE oa.TenantId = @t AND o.Status = 'PAID' AND CAST(CAST(o.CreatedAt AT TIME ZONE 'UTC' AT TIME ZONE @tz AS DATETIME2) AS DATE) BETWEEN @from AND @to), 0) AS Online
                FROM bill.Payment p OUTER APPLY (SELECT SUM(x.AmountCentavos) AS Refunded FROM bill.Payment x WHERE x.RefundOfPaymentId = p.PaymentId) r
                WHERE p.TenantId = @t AND p.RefundOfPaymentId IS NULL AND CAST(CAST(p.At AT TIME ZONE 'UTC' AT TIME ZONE @tz AS DATETIME2) AS DATE) BETWEEN @from AND @to", new { p.t, tz, p.from, p.to });
            static double? R1(double? x) => x is null ? null : Math.Round(x.Value * 10, MidpointRounding.AwayFromZero) / 10;
            int S(string k) => status.GetValueOrDefault(k);
            return Results.Ok(new Dictionary<string, object?>
            {
                ["range"] = new { from = f ?? "0000-00-00", to = t ?? "9999-99-99" },
                ["tickets"] = new { issued = status.Values.Sum(), done = S("DONE"), noShow = S("NO_SHOW"), cancelled = S("CANCELLED"), waiting = S("WAITING"), byService = bySvc, byChannel, byPriority },
                ["waitMinutes"] = new { average = R1(wait.Avg), max = R1(wait.Max), over30 = wait.Over30 },
                ["serviceMinutes"] = new { average = R1(svc.Avg) },
                ["byHour"] = byHour,
                ["appointments"] = appts.ToDictionary(x => x.Status, x => x.N),
                ["onlineConsults"] = appts.Sum(x => x.Online),
                ["revenue"] = new { collected = rev.Collected / 100.0, refunded = rev.Refunded / 100.0, net = (rev.Collected - rev.Refunded) / 100.0, online = rev.Online / 100.0 },
            });
        });
        app.MapGet("/api/reports/doctors", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync<DocRow>(@"SELECT d.DoctorId, d.Name, COUNT(DISTINCT s.SessionId) AS Sessions, ISNULL(SUM(CASE WHEN t.Status = 'DONE' THEN 1 ELSE 0 END), 0) AS Seen, ISNULL(SUM(CASE WHEN t.Status = 'NO_SHOW' THEN 1 ELSE 0 END), 0) AS NoShows
                FROM clinic.Doctor d LEFT JOIN clinic.ProviderSession s ON s.DoctorId = d.DoctorId LEFT JOIN q.Ticket t ON t.ProviderSessionId = s.SessionId
                WHERE d.TenantId = @t AND d.IsActive = 1 GROUP BY d.DoctorId, d.Name ORDER BY d.DoctorId", new { t = me.TenantId });
            return Results.Ok(new { doctors = rows.Select(r => new { id = r.DoctorId.ToString(), name = r.Name, sessions = r.Sessions, patientsSeen = r.Seen, noShows = r.NoShows }) });
        });

        // ---------- voice settings: org -> branch -> display -> room; the TV reads the merged result ----------
        app.MapGet("/api/public/voice", async (HttpContext ctx, Db db, TenantResolver tr, string? scope) =>
        {
            await using var c = await db.OpenAsync(tr.Resolve(ctx));
            return Results.Ok(VoiceFor(await LoadVoiceAsync(c), scope));
        }).RequireRateLimiting("public");
        app.MapGet("/api/settings/voice", async (HttpContext ctx, Db db, string? scope) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId); var scopes = await LoadVoiceAsync(c);
            return Results.Ok(new { scopes, effective = VoiceFor(scopes, scope) });
        });
        app.MapPut("/api/settings/voice/{scope}", async (HttpContext ctx, string scope, JsonElement body, Db db) =>
        {
            var me = ctx.Need(Roles.Admin);
            if (body.ValueKind != JsonValueKind.Object) throw new ApiException(400, "Bad request body");
            CheckVoice(body);
            if (scope.Length > 80 || !Regex.IsMatch(scope, @"^(org|[a-z]+:[A-Za-z0-9_-]+)$")) throw new ApiException(400, "scope must be org or kind:id (branch:1, display:tv1, room:3)");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var cur = await c.ExecuteScalarAsync<string?>("SELECT Json FROM sys2.VoiceSetting WITH (UPDLOCK, HOLDLOCK) WHERE ScopeKey = @scope", new { scope }, tx);
            var merged = cur is not null ? JsonNode.Parse(cur)!.AsObject() : scope == "org" ? DefaultVoice() : new JsonObject();
            foreach (var p in body.EnumerateObject()) merged[p.Name] = JsonNode.Parse(p.Value.GetRawText());
            var json = merged.ToJsonString();
            await c.ExecuteAsync(@"MERGE sys2.VoiceSetting AS t USING (SELECT @t AS TenantId, @scope AS ScopeKey) s ON t.TenantId = s.TenantId AND t.ScopeKey = s.ScopeKey
                WHEN MATCHED THEN UPDATE SET Json = @json WHEN NOT MATCHED THEN INSERT (TenantId, ScopeKey, Json) VALUES (@t, @scope, @json);", new { t = me.TenantId, scope, json }, tx);
            await c.AuditAsync(me, "settings.voice", "VoiceSetting", scope, JsonSerializer.Deserialize<JsonElement>(body.GetRawText()), tx); await tx.CommitAsync();
            return Results.Text(json, "application/json");
        });
        app.MapDelete("/api/settings/voice/{scope}", async (HttpContext ctx, string scope, Db db) =>
        {
            var me = ctx.Need(Roles.Admin);
            if (scope == "org") throw new ApiException(400, "The organization defaults cannot be removed");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            await c.ExecuteAsync("DELETE sys2.VoiceSetting WHERE ScopeKey = @scope AND TenantId = @t", new { scope, t = me.TenantId }, tx);
            await c.AuditAsync(me, "settings.voice.reset", "VoiceSetting", scope, null, tx); await tx.CommitAsync();
            return Results.Ok(new { ok = true });
        });
    }

    // ---- voice helpers ----
    const string VoiceDefault = """{"languages":["en","fil"],"repeat":1,"speed":0.95,"volume":1,"style":"digits","tone":"marimba","templates":{"en":"Number {no}, please proceed to {room}.","fil":"Numero {no}, pumunta po sa {room}."},"recallTemplates":{"en":"Calling again. Number {no}, {room}.","fil":"Muli pong tinatawag. Numero {no}, {room}."}}""";
    static JsonObject DefaultVoice() => JsonNode.Parse(VoiceDefault)!.AsObject();
    static readonly string[] VoiceKeys = ["languages", "repeat", "speed", "volume", "style", "tone", "templates", "recallTemplates"];

    static async Task<JsonObject> LoadVoiceAsync(SqlConnection c)
    {
        var scopes = new JsonObject { ["org"] = DefaultVoice() };
        foreach (var r in await c.QueryAsync<VoiceRow>("SELECT ScopeKey, Json FROM sys2.VoiceSetting ORDER BY ScopeKey")) scopes[r.ScopeKey] = JsonNode.Parse(r.Json);
        return scopes;
    }
    static JsonObject VoiceFor(JsonObject scopes, string? scope)
    {
        var v = scopes["org"]!.DeepClone().AsObject();
        foreach (var s in (scope ?? "").Split('>', StringSplitOptions.RemoveEmptyEntries))
            if (scopes.TryGetPropertyValue(s, out var node) && node is JsonObject o) foreach (var (k, val) in o) v[k] = val?.DeepClone();
        return v;
    }
    static void CheckVoice(JsonElement b)
    {
        foreach (var p in b.EnumerateObject()) if (!VoiceKeys.Contains(p.Name)) throw new ApiException(400, "Unknown voice setting. Allowed: " + string.Join(", ", VoiceKeys));
        static bool Num(JsonElement e, out double d) { d = 0; return e.ValueKind == JsonValueKind.Number && e.TryGetDouble(out d); }
        if (b.TryGetProperty("languages", out var l) && (l.ValueKind != JsonValueKind.Array || l.GetArrayLength() == 0 || l.EnumerateArray().Any(x => x.ValueKind != JsonValueKind.String || x.GetString() is not ("en" or "fil"))))
            throw new ApiException(400, "languages must be a list of en and/or fil");
        if (b.TryGetProperty("repeat", out var rp) && !(Num(rp, out var rv) && rv == Math.Floor(rv) && rv >= 1 && rv <= 3)) throw new ApiException(400, "repeat must be 1 to 3");
        if (b.TryGetProperty("speed", out var sp) && !(Num(sp, out var sv) && sv >= 0.6 && sv <= 1.4)) throw new ApiException(400, "speed must be 0.6 to 1.4");
        if (b.TryGetProperty("volume", out var vo) && !(Num(vo, out var vv) && vv >= 0 && vv <= 1)) throw new ApiException(400, "volume must be 0 to 1");
        if (b.TryGetProperty("style", out var st) && !(st.ValueKind == JsonValueKind.String && st.GetString() is "digits" or "words")) throw new ApiException(400, "style must be digits or words");
        if (b.TryGetProperty("tone", out var to) && !(to.ValueKind == JsonValueKind.String && to.GetString() is "marimba" or "ding-dong" or "rising" or "airport" or "soft" or "bell")) throw new ApiException(400, "unknown tone");
        foreach (var k in new[] { "templates", "recallTemplates" })
            if (b.TryGetProperty(k, out var tpl))
            {
                if (tpl.ValueKind != JsonValueKind.Object) throw new ApiException(400, $"{k} must be an object with en and/or fil texts");
                foreach (var e in tpl.EnumerateObject())
                    if (e.Name is not ("en" or "fil") || e.Value.ValueKind != JsonValueKind.String || !e.Value.GetString()!.Contains("{no}") || !e.Value.GetString()!.Contains("{room}") || e.Value.GetString()!.Length > 200)
                        throw new ApiException(400, $"{k}.{(e.Name.Length > 10 ? "..." : e.Name)} must contain {{no}} and {{room}} (200 characters max)");
            }
    }
}
