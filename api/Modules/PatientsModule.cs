using System.Data.Common;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using ClinicQ.Api.Services;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Modules;

/// Patient records without the app, documents and release rules, automatic linking on sign-up, claim codes, patient uploads (app or link), secure share links.
/// Files are stored on disk (Storage:Path), never in the database.
public sealed class PatientsModule : IModule
{
    record PatientIn(string? LastName, string? FirstName, string? Birthdate, string? Mobile, string? Email, string? Sex, string? Address, bool? Force);
    record DocIn(string? Title, string? Kind, int? ProviderId, string? Release, PatientsFileIn? File);
    record LinkIn(string? Birthdate, string? LastName);
    record ClaimIn(string? Code);
    record AppUploadIn(int? ProviderId, string? Note, List<PatientsFileIn>? Files);
    record UploadLinkIn(int? ProviderId, int? PatientId);
    record PublicUploadIn(string? Name, string? Mobile, string? Note, List<PatientsFileIn>? Files);
    record ReviewIn(bool? Accept, int? PatientId, string? Note);
    record VerifyIn(string? Otp, string? Birthdate);

    sealed class PatientRow
    {
        public int PatientId { get; set; } public int TenantId { get; set; } public string LastName { get; set; } = ""; public string FirstName { get; set; } = ""; public string? Birthdate { get; set; } public string? Mobile { get; set; }
        public string? Email { get; set; } public string? Sex { get; set; } public string? Address { get; set; } public string Source { get; set; } = ""; public int? UserId { get; set; } public DateTime CreatedAt { get; set; } public int? CreatedBy { get; set; }
    }
    sealed class DocRow
    {
        public int DocumentId { get; set; } public int? PatientId { get; set; } public int TenantId { get; set; } public int? DoctorId { get; set; } public string Kind { get; set; } = ""; public string Title { get; set; } = ""; public string Mime { get; set; } = "";
        public int SizeBytes { get; set; } public string ReleaseRule { get; set; } = ""; public string Status { get; set; } = ""; public string Source { get; set; } = ""; public string StoragePath { get; set; } = ""; public string FileName { get; set; } = "";
        public string? Note { get; set; } public DateTime CreatedAt { get; set; } public int? UploaderUserId { get; set; } public string? UploaderName { get; set; } public string? UploaderMobile { get; set; }
    }
    sealed class DocTarget { public int DoctorId { get; set; } public int? UserId { get; set; } public int TenantId { get; set; } }
    sealed class UploadLinkRow { public int DoctorId { get; set; } public int? PatientId { get; set; } public int TenantId { get; set; } public short Uses { get; set; } public bool Valid { get; set; } }
    sealed class ShareRow { public int DocumentId { get; set; } public int PatientId { get; set; } public int TenantId { get; set; } public byte[]? OtpHash { get; set; } }
    sealed class ClaimRow { public int PatientId { get; set; } public int? TenantId { get; set; } }
    sealed class OtpTarget { public int PatientId { get; set; } public int TenantId { get; set; } }
    sealed class ShareState { public bool Valid { get; set; } public bool Locked { get; set; } public int Tries { get; set; } }

    const string PatCols = "PatientId, TenantId, LastName, FirstName, CONVERT(VARCHAR(10), Birthdate, 23) AS Birthdate, Mobile, Email, Sex, Address, Source, UserId, CreatedAt, CreatedBy";
    const string DocCols = "d.DocumentId, d.PatientId, d.TenantId, d.DoctorId, d.Kind, d.Title, d.Mime, d.SizeBytes, d.ReleaseRule, d.Status, d.Source, d.StoragePath, d.FileName, d.Note, d.CreatedAt, d.UploaderUserId, d.UploaderName, d.UploaderMobile";
    static readonly string[] DoctorAndAdmin = ["DOCTOR", .. Roles.Admin];
    static readonly string[] PendingViewers = ["DOCTOR", "SECRETARY", .. Roles.Admin];
    static readonly string[] PatientOnly = ["PATIENT"];

    static string Norm(string? s) => (s ?? "").Trim().ToLowerInvariant();
    static int? Pid(string? s) => int.TryParse(s, out var n) && n > 0 ? n : null;
    static string? S(int? i) => i?.ToString();
    static string Req(string? v, string name) => string.IsNullOrWhiteSpace(v) ? throw new ApiException(400, $"{name} is required") : v;
    static byte[] OtpHash(string tokenKey, string code) => SHA256.HashData(Encoding.UTF8.GetBytes($"{tokenKey}:{code}"));

    static object PatientView(PatientRow p) => new Dictionary<string, object?>
    {
        ["id"] = p.PatientId.ToString(), ["tenantId"] = p.TenantId, ["lastName"] = p.LastName, ["firstName"] = p.FirstName, ["birthdate"] = p.Birthdate, ["mobile"] = p.Mobile, ["email"] = p.Email, ["sex"] = p.Sex,
        ["address"] = p.Address ?? "", ["source"] = p.Source, ["accountUserId"] = S(p.UserId), ["createdAt"] = p.CreatedAt, ["createdBy"] = S(p.CreatedBy),
    };
    static Dictionary<string, object?> DocView(DocRow d) => new()
    {
        ["id"] = d.DocumentId.ToString(), ["patientId"] = S(d.PatientId), ["kind"] = d.Kind, ["title"] = d.Title, ["providerId"] = S(d.DoctorId), ["createdAt"] = d.CreatedAt, ["source"] = d.Source, ["release"] = d.ReleaseRule,
        ["status"] = d.Status, ["note"] = d.Note, ["file"] = new { name = d.FileName, mime = d.Mime, size = d.SizeBytes },
    };

    static Task<PatientRow?> GetPatient(SqlConnection c, int tenant, int id, DbTransaction? tx = null) =>
        c.QueryFirstOrDefaultAsync<PatientRow>($"SELECT {PatCols} FROM pat.Patient WHERE PatientId = @id AND TenantId = @tenant", new { id, tenant }, tx);
    static Task<DocRow?> GetDoc(SqlConnection c, int tenant, int id, DbTransaction? tx = null) =>
        c.QueryFirstOrDefaultAsync<DocRow>($"SELECT {DocCols} FROM pat.Document d WHERE d.DocumentId = @id AND d.TenantId = @tenant", new { id, tenant }, tx);
    static Task<DocTarget?> GetDoctor(SqlConnection c, int tenant, int id, DbTransaction? tx = null) =>
        c.QueryFirstOrDefaultAsync<DocTarget>("SELECT DoctorId, UserId, TenantId FROM clinic.Doctor WHERE DoctorId = @id AND TenantId = @tenant AND IsActive = 1", new { id, tenant }, tx);

    public void Map(WebApplication app)
    {
        var files = new PatientsFiles(app.Configuration, app.Environment);
        var showOtp = app.Environment.IsDevelopment() && app.Configuration.GetValue<bool>("Dev:ShowOtp");
        PatientLinking.LinkAsync = PatientsLinker.LinkAsync;

        async Task<object> FileBody(DocRow d) => new { name = d.FileName, mime = d.Mime, dataBase64 = Convert.ToBase64String(await files.ReadAsync(d.StoragePath)) };

        // Validates every file first, then writes them; if anything later fails the caller deletes what was written.
        async Task<List<(PatientsPreparedFile F, string Id)>> Store(List<PatientsFileIn>? list, List<string> written)
        {
            if (list is null || list.Count == 0) throw new ApiException(400, "Attach at least one file");
            if (list.Count > PatientsFiles.MaxFiles) throw new ApiException(400, $"Up to {PatientsFiles.MaxFiles} files at a time");
            var prepared = list.Select(PatientsFiles.Validate).ToList(); var res = new List<(PatientsPreparedFile, string)>();
            foreach (var f in prepared) { var id = await files.SaveAsync(f); written.Add(id); res.Add((f, id)); }
            return res;
        }
        static Task<int> InsertDoc(SqlConnection c, DbTransaction tx, int tenant, int? patientId, int? doctorId, string kind, string title, string rule, string status, string source, string storage, PatientsPreparedFile f, string? note, int? createdBy, int? upUser, string? upName, string? upMobile) =>
            c.ExecuteScalarAsync<int>(@"INSERT pat.Document (TenantId, PatientId, DoctorId, Kind, Title, Mime, SizeBytes, ReleaseRule, Status, Source, StoragePath, Sha256, FileName, Note, CreatedBy, UploaderUserId, UploaderName, UploaderMobile)
                OUTPUT INSERTED.DocumentId VALUES (@tenant, @patientId, @doctorId, @kind, @title, @mime, @size, @rule, @status, @source, @storage, @sha, @fname, @note, @createdBy, @upUser, @upName, @upMobile)",
                new { tenant, patientId, doctorId, kind, title, mime = f.Mime, size = f.Bytes.Length, rule, status, source, storage, sha = f.Sha256, fname = f.DisplayName, note, createdBy, upUser, upName, upMobile }, tx);
        static string UploadTitle(PatientsPreparedFile f) { var t = (string.IsNullOrWhiteSpace(f.Title) ? f.DisplayName : f.Title.Trim()); return t.Length > 200 ? throw new ApiException(400, "Title is too long") : t; }
        static string? CheckNote(string? n) => n is { Length: > 500 } ? throw new ApiException(400, "Note is too long") : n;

        // ---------------- Patient records ----------------
        app.MapPost("/api/patients", async (HttpContext ctx, PatientIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Clinical);
            Req(b.LastName, "lastName"); Req(b.FirstName, "firstName"); Req(b.Birthdate, "birthdate"); Req(b.Mobile, "mobile");
            if (!DateOnly.TryParseExact(b.Birthdate, "yyyy-MM-dd", out var bd)) throw new ApiException(400, "Birthdate must be YYYY-MM-DD");
            if (bd > DateOnly.FromDateTime(DateTime.UtcNow)) throw new ApiException(400, "Birthdate is in the future");
            if (bd.Year < 1900) throw new ApiException(400, "Birthdate must be YYYY-MM-DD");
            var mobile = Users.NormMobile(b.Mobile); if (!Users.MobileOk(mobile)) throw new ApiException(400, "Enter a valid Philippine mobile number");
            var last = b.LastName!.Trim(); var first = b.FirstName!.Trim();
            if (last.Length > 80 || first.Length > 80) throw new ApiException(400, "A name is too long");
            if (b.Email is { Length: > 200 } || b.Sex is { Length: > 10 } || b.Address is { Length: > 200 }) throw new ApiException(400, "A field is too long");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            // Serialise the duplicate check and the insert for the same person, so two parallel requests cannot both pass the guard.
            var lockRc = await c.ExecuteScalarAsync<int>("DECLARE @rc INT; EXEC @rc = sp_getapplock @Resource = @r, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 10000; SELECT @rc;",
                new { r = $"patdup:{me.TenantId}:{mobile}:{b.Birthdate}:{Norm(last)}" }, tx);
            if (lockRc < 0) throw new ApiException(409, "Please try again");
            var dup = await c.ExecuteScalarAsync<int?>(@"SELECT TOP 1 PatientId FROM pat.Patient WHERE TenantId = @t AND Mobile = @mobile AND Birthdate = @bd AND LastName = @last COLLATE Latin1_General_CI_AS AND FirstName = @first COLLATE Latin1_General_CI_AS ORDER BY PatientId",
                new { t = me.TenantId, mobile, bd = bd.ToDateTime(TimeOnly.MinValue), last, first }, tx);
            if (dup is not null && b.Force != true) throw new ApiException(409, "This patient may already exist", new { existingId = dup.Value.ToString() });
            var id = await c.ExecuteScalarAsync<int>(@"INSERT pat.Patient (TenantId, FirstName, LastName, Birthdate, Mobile, Email, Sex, Address, IsWalkInRecord, Source, CreatedBy)
                OUTPUT INSERTED.PatientId VALUES (@t, @first, @last, @bd, @mobile, @email, @sex, @address, 1, 'WALKIN', @by)",
                new { t = me.TenantId, first, last, bd = bd.ToDateTime(TimeOnly.MinValue), mobile, email = string.IsNullOrWhiteSpace(b.Email) ? null : b.Email, sex = string.IsNullOrWhiteSpace(b.Sex) ? null : b.Sex, address = b.Address ?? "", by = me.AuditUserId }, tx);
            await c.AuditAsync(me, "patient.create", "Patient", id, null, tx); await tx.CommitAsync();
            return Results.Created($"/api/patients/{id}", PatientView((await GetPatient(c, me.TenantId, id))!));
        });

        app.MapGet("/api/patients", async (HttpContext ctx, Db db, string? q) =>
        {
            var me = ctx.Need(Roles.Clinical); var nq = Norm(q);
            if (nq.Length < 2) throw new ApiException(400, "Type at least 2 letters or digits");
            if (nq.Length > 80) throw new ApiException(400, "Search text is too long");
            await using var c = await db.OpenAsync(me.TenantId);
            await c.AuditAsync(me, "patient.search", null, null, new { q = (nq.Length > 3 ? nq[..3] : nq) + "…" });
            var digits = new string(nq.Where(char.IsAsciiDigit).ToArray());
            var rows = await c.QueryAsync<PatientRow>($@"SELECT TOP (25) {PatCols} FROM pat.Patient WHERE TenantId = @t
                AND (CHARINDEX(@q, LastName + ' ' + FirstName) > 0 OR (@digits <> '' AND CHARINDEX(@digits, ISNULL(Mobile, '')) > 0)) ORDER BY PatientId", new { t = me.TenantId, q = nq, digits });
            return Results.Ok(new { patients = rows.Select(p => new { id = p.PatientId.ToString(), lastName = p.LastName, firstName = p.FirstName, birthdate = p.Birthdate, mobile = p.Mobile, source = p.Source, accountUserId = S(p.UserId) }) });
        });

        app.MapGet("/api/patients/{id}", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(Roles.Clinical); await using var c = await db.OpenAsync(me.TenantId);
            var p = (Pid(id) is { } pid ? await GetPatient(c, me.TenantId, pid) : null) ?? throw new ApiException(404, "Patient not found");
            await c.AuditAsync(me, "record.view", "Patient", p.PatientId);
            var docs = await c.QueryAsync<DocRow>($"SELECT {DocCols} FROM pat.Document d WHERE d.PatientId = @p AND d.TenantId = @t ORDER BY d.DocumentId", new { p = p.PatientId, t = me.TenantId });
            var o = (Dictionary<string, object?>)PatientView(p); o["documents"] = docs.Select(DocView).ToList();
            return Results.Ok(o);
        });

        // ---------------- Documents ----------------
        app.MapPost("/api/patients/{id}/documents", async (HttpContext ctx, string id, DocIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Clinical); await using var c = await db.OpenAsync(me.TenantId);
            var p = (Pid(id) is { } pid ? await GetPatient(c, me.TenantId, pid) : null) ?? throw new ApiException(404, "Patient not found");
            var title = Req(b.Title, "title").Trim(); if (title.Length > 200) throw new ApiException(400, "Title is too long");
            var kind = string.IsNullOrWhiteSpace(b.Kind) ? "OTHER" : b.Kind.Trim(); if (kind.Length > 20) throw new ApiException(400, "Kind is too long");
            if (me.Role == "SECRETARY")
            {
                // With a doctor named: that doctor's "uploads" permission. Without one: at least one assignment with it.
                var allowed = b.ProviderId is { } pd ? await Perms.SecretaryCanAsync(c, me, pd, "uploads")
                    : await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.SecretaryAssignment WHERE UserId = @u AND CanUploadRecords = 1", new { u = me.UserId }) > 0;
                if (!allowed) throw new ApiException(403, "You are not allowed to add documents for this doctor");
            }
            if (b.ProviderId is { } prov && await GetDoctor(c, me.TenantId, prov) is null) throw new ApiException(404, "Doctor not found");
            var release = string.IsNullOrEmpty(b.Release) ? "NORMAL" : b.Release; if (release is not ("NORMAL" or "DOCTOR_REVIEW" or "SENSITIVE")) throw new ApiException(400, "Release must be NORMAL, DOCTOR_REVIEW or SENSITIVE");
            var f = PatientsFiles.Validate(b.File); var status = release == "NORMAL" ? "RELEASED" : "HELD";
            var written = new List<string>();
            try
            {
                var storage = await files.SaveAsync(f); written.Add(storage);
                await using var tx = await c.BeginTransactionAsync();
                var did = await InsertDoc(c, tx, me.TenantId, p.PatientId, b.ProviderId, kind, title, release, status, "CLINIC", storage, f, null, me.AuditUserId, null, null, null);
                await c.AuditAsync(me, "document.add", "Document", did, new { patientId = p.PatientId, release }, tx);
                if (status == "RELEASED" && p.UserId is { } uid) await c.NotifyAsync(me.TenantId, "PUSH", uid.ToString(), "document.ready", new { title }, p.PatientId, tx);
                await tx.CommitAsync();
                return Results.Created($"/api/documents/{did}", DocView((await GetDoc(c, me.TenantId, did))!));
            }
            catch { files.TryDelete(written); throw; }
        });

        app.MapPost("/api/documents/{id}/release", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(DoctorAndAdmin); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var d = (Pid(id) is { } did ? await GetDoc(c, me.TenantId, did, tx) : null) ?? throw new ApiException(404, "Document not found");
            if (d.Status == "RELEASED") throw new ApiException(409, "Already released");
            if (d.Status == "REJECTED") throw new ApiException(409, "This document was rejected");
            if (d.Status == "PENDING_REVIEW") throw new ApiException(409, "This is a patient upload: review it instead");   // releasing it here would skip choosing the patient record
            if (me.Role == "DOCTOR")
            {
                var mine = await Perms.DoctorIdOfUserAsync(c, me.UserId, tx);
                if (mine is null || (d.DoctorId is not null && d.DoctorId != mine)) throw new ApiException(403, "Only the doctor this belongs to can release it");
            }
            if (await c.ExecuteAsync("UPDATE pat.Document SET Status = 'RELEASED', ReleasedBy = @by, ReleasedAt = SYSUTCDATETIME() WHERE DocumentId = @id AND Status = 'HELD'", new { by = me.AuditUserId, id = d.DocumentId }, tx) == 0)
                throw new ApiException(409, "Already released");
            await c.AuditAsync(me, "document.release", "Document", d.DocumentId, null, tx);
            var uid = d.PatientId is { } pp ? await c.ExecuteScalarAsync<int?>("SELECT UserId FROM pat.Patient WHERE PatientId = @pp", new { pp }, tx) : null;
            if (uid is not null) await c.NotifyAsync(me.TenantId, "PUSH", uid.ToString(), "document.ready", new { title = d.Title }, d.PatientId, tx);
            await tx.CommitAsync();
            d.Status = "RELEASED"; return Results.Ok(DocView(d));
        });

        app.MapGet("/api/documents/{id}/file", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(Roles.Clinical); await using var c = await db.OpenAsync(me.TenantId);
            var d = (Pid(id) is { } did ? await GetDoc(c, me.TenantId, did) : null) ?? throw new ApiException(404, "Document not found");
            var body = await FileBody(d); await c.AuditAsync(me, "document.open", "Document", d.DocumentId);
            return Results.Ok(body);
        });

        // ---------------- Linking: automatic on sign-up (mobile + birthdate + last name), or by claim code ----------------
        app.MapPost("/api/auth/link", async (HttpContext ctx, LinkIn b, Db db) =>
        {
            var me = ctx.Need(PatientOnly); await using var c = await db.OpenPlatformAsync();
            var mobile = await c.ExecuteScalarAsync<string?>("SELECT Mobile FROM sec.UserAccount WHERE UserId = @u AND Role = 'PATIENT' AND IsActive = 1", new { u = me.UserId }) ?? throw new ApiException(404, "User not found");
            var (linked, pending) = await PatientsLinker.LinkAsync(c, me.UserId, mobile, b.Birthdate, b.LastName);
            return Results.Ok(new { linked, pending });
        });

        app.MapPost("/api/patients/{id}/claim-code", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(Roles.Clinical); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var p = (Pid(id) is { } pid ? await GetPatient(c, me.TenantId, pid, tx) : null) ?? throw new ApiException(404, "Patient not found");
            if (p.UserId is not null) throw new ApiException(409, "This patient already has an app account");
            var code = Convert.ToHexString(RandomNumberGenerator.GetBytes(5));
            await c.ExecuteAsync("INSERT pat.ClaimCode (Code, PatientId, TenantId, CreatedBy, ExpiresAt) VALUES (@k, @p, @t, @by, DATEADD(DAY, 14, SYSUTCDATETIME()))", new { k = PatientsFiles.ClaimKey(code), p = p.PatientId, t = me.TenantId, by = me.AuditUserId }, tx);
            await c.AuditAsync(me, "claimcode.create", "Patient", p.PatientId, null, tx); await tx.CommitAsync();
            return Results.Ok(new { code, expiresInDays = 14 });
        });

        app.MapPost("/api/me/claim", async (HttpContext ctx, ClaimIn b, Db db) =>
        {
            var me = ctx.Need(PatientOnly); var code = Req(b.Code, "code"); if (code.Length > 40) throw new ApiException(400, "That code is not valid or has expired");
            await using var c = await db.OpenPlatformAsync(); await using var tx = await c.BeginTransactionAsync();
            // Single use, atomically: only one request can flip Used from 0 to 1.
            var cc = await c.QueryFirstOrDefaultAsync<ClaimRow>("UPDATE pat.ClaimCode SET Used = 1 OUTPUT INSERTED.PatientId, INSERTED.TenantId WHERE Code = @k AND Used = 0 AND ExpiresAt > SYSUTCDATETIME()", new { k = PatientsFiles.ClaimKey(code) }, tx)
                ?? throw new ApiException(400, "That code is not valid or has expired");
            if (await c.ExecuteAsync("UPDATE pat.Patient SET UserId = @u WHERE PatientId = @p AND UserId IS NULL", new { u = me.UserId, p = cc.PatientId }, tx) == 0) throw new ApiException(409, "Already linked");
            await c.AuditAsync(new Caller(me.UserId, "PATIENT", cc.TenantId ?? me.TenantId, me.Name), "patient.link", "Patient", cc.PatientId, new { how = "claim" }, tx);
            await tx.CommitAsync();
            return Results.Ok(new { linked = 1 });
        }).RequireRateLimiting("public");

        app.MapGet("/api/me/records", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(PatientOnly); await using var c = await db.OpenPlatformAsync();   // records can sit in any organisation; every query is filtered by this account
            var mine = (await c.QueryAsync<PatientRow>($"SELECT {PatCols} FROM pat.Patient WHERE UserId = @u ORDER BY PatientId", new { u = me.UserId })).ToList();
            var docs = (await c.QueryAsync<DocRow>($"SELECT {DocCols} FROM pat.Document d JOIN pat.Patient p ON p.PatientId = d.PatientId WHERE p.UserId = @u AND d.Status = 'RELEASED' ORDER BY d.DocumentId", new { u = me.UserId })).ToList();
            var waiting = await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM pat.Document d JOIN pat.Patient p ON p.PatientId = d.PatientId WHERE p.UserId = @u AND d.Status = 'HELD'", new { u = me.UserId });
            return Results.Ok(new { patients = mine.Select(p => new { id = p.PatientId.ToString(), firstName = p.FirstName, lastName = p.LastName, birthdate = p.Birthdate }), documents = docs.Select(DocView), awaitingDoctor = waiting });
        });

        app.MapGet("/api/me/documents/{id}/file", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(PatientOnly); await using var c = await db.OpenPlatformAsync();
            var d = Pid(id) is { } did ? await c.QueryFirstOrDefaultAsync<DocRow>($"SELECT {DocCols} FROM pat.Document d JOIN pat.Patient p ON p.PatientId = d.PatientId WHERE d.DocumentId = @id AND p.UserId = @u AND d.Status = 'RELEASED'", new { id = did, u = me.UserId }) : null;
            if (d is null) throw new ApiException(404, "Document not found");
            var body = await FileBody(d); await c.AuditAsync(new Caller(me.UserId, "PATIENT", d.TenantId, me.Name), "document.open", "Document", d.DocumentId);
            return Results.Ok(body);
        });

        // ---------------- Patient uploads to a chosen doctor (in-app, or by link without the app) ----------------
        app.MapPost("/api/me/uploads", async (HttpContext ctx, AppUploadIn b, Db db) =>
        {
            var me = ctx.Need(PatientOnly); if (b.ProviderId is null) throw new ApiException(400, "providerId is required");
            var note = CheckNote(b.Note);
            if (b.Files is null || b.Files.Count == 0) throw new ApiException(400, "Attach at least one file"); if (b.Files.Count > PatientsFiles.MaxFiles) throw new ApiException(400, $"Up to {PatientsFiles.MaxFiles} files at a time");
            await using var c = await db.OpenAsync(me.TenantId);
            var doc = await GetDoctor(c, me.TenantId, b.ProviderId.Value) ?? throw new ApiException(404, "Doctor not found");
            var own = await c.ExecuteScalarAsync<int?>("SELECT TOP 1 PatientId FROM pat.Patient WHERE UserId = @u AND TenantId = @t ORDER BY PatientId", new { u = me.UserId, t = me.TenantId });
            var written = new List<string>();
            try
            {
                var stored = await Store(b.Files, written);
                await using var tx = await c.BeginTransactionAsync();
                foreach (var (f, sid) in stored)
                {
                    var did = await InsertDoc(c, tx, me.TenantId, own, doc.DoctorId, "UPLOAD", UploadTitle(f), "DOCTOR_REVIEW", "PENDING_REVIEW", "PATIENT_UPLOAD", sid, f, note, null, me.UserId, me.Name, null);
                    await c.AuditAsync(me, "upload.receive", "Document", did, new { via = "app" }, tx);
                }
                if (doc.UserId is { } du) await c.NotifyAsync(me.TenantId, "PUSH", du.ToString(), "upload.received", new { count = stored.Count }, null, tx);
                await tx.CommitAsync();
                return Results.Created("/api/uploads/pending", new { received = stored.Count });
            }
            catch { files.TryDelete(written); throw; }
        });

        app.MapPost("/api/upload-links", async (HttpContext ctx, UploadLinkIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Clinical); if (b.ProviderId is null) throw new ApiException(400, "providerId is required");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            await Perms.RequireSecretaryAsync(c, me, b.ProviderId.Value, "uploads", "You are not allowed to add documents for this doctor", tx);
            _ = await GetDoctor(c, me.TenantId, b.ProviderId.Value, tx) ?? throw new ApiException(404, "Doctor not found");
            if (b.PatientId is { } pt && await GetPatient(c, me.TenantId, pt, tx) is null) throw new ApiException(404, "Patient not found");
            var token = PatientsFiles.NewToken();
            await c.ExecuteAsync("INSERT pat.UploadLink (Token, DoctorId, PatientId, TenantId, CreatedBy, ExpiresAt) VALUES (@k, @d, @p, @t, @by, DATEADD(DAY, 7, SYSUTCDATETIME()))", new { k = PatientsFiles.TokenKey(token), d = b.ProviderId, p = b.PatientId, t = me.TenantId, by = me.AuditUserId }, tx);
            await c.AuditAsync(me, "uploadlink.create", "Doctor", b.ProviderId, null, tx); await tx.CommitAsync();
            return Results.Created("/api/upload-links", new { token, url = $"/upload.html?t={token}" });
        });

        app.MapPost("/api/public/upload/{token}", async (string token, PublicUploadIn b, Db db) =>
        {
            if (token.Length is 0 or > 100) throw new ApiException(410, "This upload link has expired");
            var key = PatientsFiles.TokenKey(token);
            await using var c = await db.OpenPlatformAsync();   // the link row tells us the organisation; everything after is filtered by it
            var l = await c.QueryFirstOrDefaultAsync<UploadLinkRow>("SELECT DoctorId, PatientId, TenantId, Uses, CASE WHEN ExpiresAt > SYSUTCDATETIME() THEN 1 ELSE 0 END AS Valid FROM pat.UploadLink WHERE Token = @k AND TenantId IS NOT NULL", new { k = key });
            if (l is null || !l.Valid) throw new ApiException(410, "This upload link has expired");
            if (l.Uses >= 5) throw new ApiException(429, "This link has been used too many times");
            var name = Req(b.Name, "name").Trim(); var mobileRaw = Req(b.Mobile, "mobile");
            if (name.Length > 120) throw new ApiException(400, "Name is too long");
            var mobile = Users.NormMobile(mobileRaw); if (!Users.MobileOk(mobile)) throw new ApiException(400, "Enter a valid Philippine mobile number");
            var note = CheckNote(b.Note);
            if (b.Files is null || b.Files.Count == 0) throw new ApiException(400, "Attach at least one file"); if (b.Files.Count > PatientsFiles.MaxFiles) throw new ApiException(400, $"Up to {PatientsFiles.MaxFiles} files at a time");
            var doc = await GetDoctor(c, l.TenantId, l.DoctorId) ?? throw new ApiException(404, "Doctor not found");
            var written = new List<string>();
            try
            {
                var stored = await Store(b.Files, written);
                await using var tx = await c.BeginTransactionAsync();
                // The use is counted atomically: 10 parallel uploads on a fresh link can never get more than 5 through.
                if (await c.ExecuteAsync("UPDATE pat.UploadLink SET Uses = Uses + 1 WHERE Token = @k AND ExpiresAt > SYSUTCDATETIME() AND Uses < 5", new { k = key }, tx) == 0)
                    throw new ApiException(429, "This link has been used too many times");
                foreach (var (f, sid) in stored)
                {
                    var did = await InsertDoc(c, tx, l.TenantId, l.PatientId, l.DoctorId, "UPLOAD", UploadTitle(f), "DOCTOR_REVIEW", "PENDING_REVIEW", "PATIENT_UPLOAD", sid, f, note, null, null, name, mobile);
                    await c.AuditAsync(null, "upload.receive", "Document", did, new { via = "link" }, tx, l.TenantId);
                }
                if (doc.UserId is { } du) await c.NotifyAsync(l.TenantId, "PUSH", du.ToString(), "upload.received", new { count = stored.Count }, null, tx);
                await tx.CommitAsync();
                return Results.Created("/api/uploads/pending", new { received = stored.Count });
            }
            catch { files.TryDelete(written); throw; }
        }).RequireRateLimiting("public");

        app.MapGet("/api/uploads/pending", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(PendingViewers); await using var c = await db.OpenAsync(me.TenantId);
            var mine = me.Role == "DOCTOR" ? await Perms.DoctorIdOfUserAsync(c, me.UserId) : null;
            var rows = await c.QueryAsync<DocRow>($@"SELECT TOP (500) {DocCols} FROM pat.Document d WHERE d.Status = 'PENDING_REVIEW' AND d.TenantId = @t
                AND (@role NOT IN ('DOCTOR','SECRETARY') OR (@role = 'DOCTOR' AND d.DoctorId = @mine)
                     OR (@role = 'SECRETARY' AND EXISTS (SELECT 1 FROM clinic.SecretaryAssignment a WHERE a.UserId = @u AND a.DoctorId = d.DoctorId AND a.CanUploadRecords = 1))) ORDER BY d.DocumentId",
                new { t = me.TenantId, role = me.Role, mine, u = me.UserId });
            return Results.Ok(new { uploads = rows.Select(d => { var v = DocView(d); v["uploader"] = new { userId = S(d.UploaderUserId), name = d.UploaderName, mobile = d.UploaderMobile }; return v; }) });
        });

        app.MapPost("/api/uploads/{id}/review", async (HttpContext ctx, string id, ReviewIn b, Db db) =>
        {
            var me = ctx.Need(DoctorAndAdmin); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var d = (Pid(id) is { } did ? await GetDoc(c, me.TenantId, did, tx) : null) ?? throw new ApiException(404, "Upload not found");
            if (d.Status != "PENDING_REVIEW" || d.Source != "PATIENT_UPLOAD") throw new ApiException(409, "Already reviewed");
            if (me.Role == "DOCTOR")
            {
                var mine = await Perms.DoctorIdOfUserAsync(c, me.UserId, tx);
                if (mine is null || mine != d.DoctorId) throw new ApiException(403, "This upload was sent to another doctor");
            }
            var note = CheckNote(b.Note); int? pid2 = null;
            if (b.Accept == true)
            {
                pid2 = b.PatientId ?? d.PatientId ?? throw new ApiException(400, "Choose which patient record to add it to");
                if (await GetPatient(c, me.TenantId, pid2.Value, tx) is null) throw new ApiException(404, "Patient not found");
            }
            var status = b.Accept == true ? "RELEASED" : "REJECTED";
            if (await c.ExecuteAsync("UPDATE pat.Document SET Status = @status, PatientId = COALESCE(@pid, PatientId), ReviewedBy = @by, ReviewedAt = SYSUTCDATETIME(), ReviewNote = @note WHERE DocumentId = @id AND Status = 'PENDING_REVIEW'",
                new { status, pid = pid2, by = me.AuditUserId, note = note ?? "", id = d.DocumentId }, tx) == 0) throw new ApiException(409, "Already reviewed");
            await c.AuditAsync(me, status == "RELEASED" ? "upload.accept" : "upload.reject", "Document", d.DocumentId, null, tx); await tx.CommitAsync();
            d.Status = status; if (pid2 is not null) d.PatientId = pid2; return Results.Ok(DocView(d));
        });

        // ---------------- Secure links: OTP to the patient's mobile + birthdate; 7 days; locks after 5 wrong tries ----------------
        app.MapPost("/api/documents/{id}/share", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(Roles.Clinical); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var d = (Pid(id) is { } did ? await GetDoc(c, me.TenantId, did, tx) : null) ?? throw new ApiException(404, "Document not found");
            if (d.Status != "RELEASED") throw new ApiException(409, "Only released documents can be shared");
            if (d.ReleaseRule == "SENSITIVE") throw new ApiException(403, "Sensitive documents are only released in person or in the app");
            var p = (d.PatientId is { } pp ? await GetPatient(c, me.TenantId, pp, tx) : null) ?? throw new ApiException(409, "This document is not linked to a patient record");
            if (string.IsNullOrEmpty(p.Mobile)) throw new ApiException(409, "This patient has no mobile number");
            var token = PatientsFiles.NewToken();
            await c.ExecuteAsync("INSERT pat.ShareLink (Token, DocumentId, PatientId, TenantId, CreatedBy, ExpiresAt) VALUES (@k, @d, @p, @t, @by, DATEADD(DAY, 7, SYSUTCDATETIME()))", new { k = PatientsFiles.TokenKey(token), d = d.DocumentId, p = p.PatientId, t = me.TenantId, by = me.AuditUserId }, tx);
            await c.NotifyAsync(me.TenantId, "SMS", p.Mobile, "document.link", new { url = $"/doc.html?t={token}" }, p.PatientId, tx);
            await c.AuditAsync(me, "document.share", "Document", d.DocumentId, null, tx); await tx.CommitAsync();
            return Results.Created("/api/documents/" + d.DocumentId, new { token, sentTo = p.Mobile[..4] + "****" + p.Mobile[^2..] });
        });

        app.MapPost("/api/public/doc/{token}/otp", async (string token, Db db) =>
        {
            if (token.Length is 0 or > 100) throw new ApiException(410, "This link has expired");
            var key = PatientsFiles.TokenKey(token);
            await using var c = await db.OpenPlatformAsync(); await using var tx = await c.BeginTransactionAsync();
            var code = RandomNumberGenerator.GetInt32(100000, 1000000).ToString();
            // One conditional UPDATE: valid, not locked, and not asked for in the last 30 seconds (no SMS flooding).
            var l = await c.QueryFirstOrDefaultAsync<OtpTarget>(@"UPDATE pat.ShareLink SET OtpHash = @h, OtpExpiresAt = DATEADD(MINUTE, 5, SYSUTCDATETIME()), OtpSentAt = SYSUTCDATETIME()
                OUTPUT INSERTED.PatientId, INSERTED.TenantId
                WHERE Token = @k AND TenantId IS NOT NULL AND ExpiresAt > SYSUTCDATETIME() AND IsLocked = 0 AND Tries < 5 AND (OtpSentAt IS NULL OR OtpSentAt <= DATEADD(SECOND, -30, SYSUTCDATETIME()))",
                new { h = OtpHash(key, code), k = key }, tx);
            if (l is null)
            {
                var st = await c.QueryFirstOrDefaultAsync<ShareState>("SELECT CASE WHEN ExpiresAt > SYSUTCDATETIME() THEN 1 ELSE 0 END AS Valid, IsLocked AS Locked, Tries FROM pat.ShareLink WHERE Token = @k", new { k = key }, tx);
                if (st is null || !st.Valid) throw new ApiException(410, "This link has expired");
                if (st.Locked || st.Tries >= 5) throw new ApiException(423, "Too many wrong tries. Ask the clinic for a new link.");
                throw new ApiException(429, "Please wait 30 seconds before asking for a new code");
            }
            var mobile = await c.ExecuteScalarAsync<string?>("SELECT Mobile FROM pat.Patient WHERE PatientId = @p AND TenantId = @t", new { p = l.PatientId, t = l.TenantId }, tx);
            await c.NotifyAsync(l.TenantId, "SMS", mobile, "otp", new { code }, l.PatientId, tx);
            await tx.CommitAsync();
            return Results.Ok(showOtp ? new { sent = true, devCode = code } : (object)new { sent = true });
        }).RequireRateLimiting("public");

        app.MapPost("/api/public/doc/{token}", async (string token, VerifyIn b, Db db) =>
        {
            if (token.Length is 0 or > 100) throw new ApiException(410, "This link has expired");
            var key = PatientsFiles.TokenKey(token);
            await using var c = await db.OpenPlatformAsync();
            // The try is taken first, atomically, and refused once 5 are used: parallel guesses cannot get more than 5 tries.
            var l = await c.QueryFirstOrDefaultAsync<ShareRow>(@"UPDATE pat.ShareLink SET Tries = Tries + 1, IsLocked = CASE WHEN Tries + 1 >= 5 THEN 1 ELSE 0 END
                OUTPUT INSERTED.DocumentId, INSERTED.PatientId, INSERTED.TenantId, INSERTED.OtpHash
                WHERE Token = @k AND TenantId IS NOT NULL AND ExpiresAt > SYSUTCDATETIME() AND IsLocked = 0 AND Tries < 5", new { k = key });
            if (l is null)
            {
                var st = await c.QueryFirstOrDefaultAsync<ShareState>("SELECT CASE WHEN ExpiresAt > SYSUTCDATETIME() THEN 1 ELSE 0 END AS Valid, IsLocked AS Locked, Tries FROM pat.ShareLink WHERE Token = @k", new { k = key });
                if (st is null || !st.Valid) throw new ApiException(410, "This link has expired");
                throw new ApiException(423, "Too many wrong tries. Ask the clinic for a new link.");
            }
            var bd = await c.ExecuteScalarAsync<string?>("SELECT CONVERT(VARCHAR(10), Birthdate, 23) FROM pat.Patient WHERE PatientId = @p AND TenantId = @t", new { p = l.PatientId, t = l.TenantId });
            var otpOk = l.OtpHash is not null && !string.IsNullOrWhiteSpace(b.Otp) && CryptographicOperations.FixedTimeEquals(l.OtpHash, OtpHash(key, b.Otp.Trim()));
            var bdOk = bd is not null && b.Birthdate == bd;
            // A correct code is single-use: only one request can clear OtpHash. A right answer gives the try back (only wrong guesses count).
            var good = otpOk & bdOk && await c.ExecuteAsync("UPDATE pat.ShareLink SET OtpHash = NULL, Tries = Tries - 1, IsLocked = 0 WHERE Token = @k AND OtpHash = @h AND OtpExpiresAt > SYSUTCDATETIME()", new { k = key, h = l.OtpHash }) == 1;
            if (!good) throw new ApiException(403, "The code or birthdate is not right");
            var d = await GetDoc(c, l.TenantId, l.DocumentId);
            if (d is null || d.Status != "RELEASED" || d.ReleaseRule == "SENSITIVE") throw new ApiException(410, "This link has expired");
            var body = await FileBody(d); await c.AuditAsync(null, "document.open.link", "Document", d.DocumentId, null, null, l.TenantId);
            return Results.Ok(body);
        }).RequireRateLimiting("public");
    }
}
