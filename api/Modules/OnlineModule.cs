using System.Data.Common;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using ClinicQ.Api.Services;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Modules;

/// Online consultation: PayMongo checkout (prepay), signed webhook, refunds, self-hosted Jitsi rooms with a signed token per visit (no recording), waiting room, e-prescriptions with public verification.
public sealed class OnlineModule : IModule
{
    record CheckoutIn(int? AppointmentId, string? SuccessUrl, string? CancelUrl);
    record RxIn(int? PatientId, int? AppointmentId, List<JsonElement>? Items, string? Notes);
    sealed class DocRow { public int DoctorId { get; set; } public int? UserId { get; set; } public string Name { get; set; } = ""; public string? PrcNo { get; set; } public string? PtrNo { get; set; } }
    sealed class ConsultRow { public int ConsultId { get; set; } public string RoomName { get; set; } = ""; public string Status { get; set; } = ""; public DateTime? PatientIn { get; set; } public DateTime? DoctorIn { get; set; } }
    sealed class RxRow
    {
        public int RxId { get; set; } public int TenantId { get; set; } public int DoctorId { get; set; } public int? PatientId { get; set; } public string? PatientName { get; set; } public int? AppointmentId { get; set; }
        public string ItemsJson { get; set; } = "[]"; public string Notes { get; set; } = ""; public DateTime IssuedAt { get; set; } public string? PrcNo { get; set; } public string? PtrNo { get; set; } public string Status { get; set; } = ""; public string VerifyCode { get; set; } = "";
    }
    sealed class PatLite { public string FirstName { get; set; } = ""; public string LastName { get; set; } = ""; public int? UserId { get; set; } }
    sealed class WaitingRow { public int AppointmentId { get; set; } public string? PatientName { get; set; } public DateTime PatientIn { get; set; } }

    public void Map(WebApplication app)
    {
        // ---- Checkout (prepay) ----
        app.MapPost("/api/online/checkout", async (HttpContext ctx, CheckoutIn b, Db db, OnlineGateway gw) =>
        {
            var me = ctx.Need(["PATIENT"]);
            if (b.AppointmentId is null) throw new ApiException(400, "appointmentId is required");
            string Url(string? u, string dflt) { if (string.IsNullOrEmpty(u)) return dflt; if (u.Length > 300 || !(u.StartsWith('/') && !u.StartsWith("//") || Regex.IsMatch(u, @"^https?://", RegexOptions.IgnoreCase))) throw new ApiException(400, "Return links must be web addresses"); return u; }
            var ok = Url(b.SuccessUrl, "/paid.html"); var no = Url(b.CancelUrl, "/cancelled.html");
            await using var c = await db.OpenAsync(me.TenantId);
            var a = await ApptCore.LoadAsync(c, b.AppointmentId.Value);
            if (a is null || a.UserId != me.UserId) throw new ApiException(404, "Appointment not found");
            if (a.Mode != "ONLINE") throw new ApiException(400, "Only online visits are paid online");
            if (a.Status != "PENDING_PAYMENT") throw new ApiException(409, a.Status == "EXPIRED" ? "The hold expired. Please book again." : $"Appointment is {ApptCore.Pretty(a.Status)}");
            if (a.HoldUntil < DateTime.UtcNow) throw new ApiException(410, "The hold expired. Please book again.");
            var doctor = await c.ExecuteScalarAsync<string>("SELECT Name FROM clinic.Doctor WHERE DoctorId = @d", new { d = a.DoctorId });
            var cs = await gw.CreateCheckoutAsync(a.FeeCentavos, $"Online consultation with {doctor}", a.AppointmentId.ToString(), ok, no);
            await using var tx = await c.BeginTransactionAsync();
            if (await c.ExecuteAsync("UPDATE appt.Appointment SET CheckoutId = @co, UpdatedAt = SYSUTCDATETIME() WHERE AppointmentId = @id AND Status = 'PENDING_PAYMENT'", new { co = cs.Id, id = a.AppointmentId }, tx) == 0) throw new ApiException(409, "Appointment was just changed. Please refresh.");
            await c.ExecuteAsync("INSERT tele.OnlinePayment (CheckoutId, TenantId, AppointmentId, AmountCentavos) VALUES (@co, @t, @id, @amt)", new { co = cs.Id, t = a.TenantId, id = a.AppointmentId, amt = a.FeeCentavos }, tx);
            await c.AuditAsync(me, "payment.checkout", "Appointment", a.AppointmentId, new { checkoutId = cs.Id, amountCents = a.FeeCentavos }, tx);
            await tx.CommitAsync();
            return Results.Ok(new { checkoutId = cs.Id, url = cs.Url, amount = a.FeeCentavos / 100m });
        });

        // ---- Webhook: signature (t=timestamp, te/li = HMAC-SHA256 of "t.rawBody"), 5-minute tolerance, idempotent per event id ----
        app.MapPost("/api/webhooks/paymongo", async (HttpContext ctx, Db db, OnlineConfig cfg, ILogger<OnlineModule> log) =>
        {
            if (ctx.Request.ContentLength > 262144) throw new ApiException(413, "Too large");
            using var ms = new MemoryStream(); var buf = new byte[8192]; int n;
            while ((n = await ctx.Request.Body.ReadAsync(buf)) > 0) { ms.Write(buf, 0, n); if (ms.Length > 262144) throw new ApiException(413, "Too large"); }
            var raw = ms.ToArray();
            if (!cfg.SignatureOk(ctx.Request.Headers["Paymongo-Signature"].ToString(), raw)) throw new ApiException(401, "Bad signature");
            JsonElement ev; try { using var doc = JsonDocument.Parse(raw); ev = doc.RootElement.GetProperty("data").Clone(); if (!ev.TryGetProperty("attributes", out _)) throw new JsonException(); }
            catch (Exception e) when (e is JsonException or KeyNotFoundException or InvalidOperationException) { throw new ApiException(400, "Bad event"); }
            var evId = Str(ev, "id"); if (string.IsNullOrEmpty(evId) || evId.Length > 80) throw new ApiException(400, "Bad event");
            var attrs = ev.GetProperty("attributes"); var type = Str(attrs, "type");

            await using var c = await db.OpenPlatformAsync(); await using var tx = await c.BeginTransactionAsync();
            // The event id is recorded in the same transaction as its handling: an atomic insert (a second delivery waits for the first, then sees the row);
            // if the handling fails the whole transaction rolls back, the event is NOT remembered, and the provider's retry works.
            try { await c.ExecuteAsync("INSERT tele.WebhookSeen (EventId) VALUES (@evId)", new { evId }, tx); }
            catch (SqlException e) when (e.Number is 2601 or 2627) { return Results.Ok(new { ok = true, duplicate = true }); }
            if (type != "checkout_session.payment.paid") { await tx.CommitAsync(); return Results.Ok(new { ok = true, ignored = true }); }

            JsonElement data = default; var hasData = attrs.TryGetProperty("data", out var d0) && d0.TryGetProperty("attributes", out data);
            var reference = hasData ? Str(data, "reference_number") : "";
            var a = int.TryParse(reference, out var aid) ? await c.QueryFirstOrDefaultAsync<ApptRow>(ApptCore.RowSql.Replace("FROM appt.Appointment a", "FROM appt.Appointment a WITH (UPDLOCK, ROWLOCK)") + " WHERE a.AppointmentId = @aid", new { aid }, tx) : null;
            if (a is null) { await tx.CommitAsync(); return Results.Ok(new { ok = true, unknown = true }); }

            long? amount = null;
            if (data.TryGetProperty("payments", out var pays) && pays.ValueKind == JsonValueKind.Array && pays.GetArrayLength() > 0 && pays[0].TryGetProperty("attributes", out var pa) && pa.TryGetProperty("amount", out var pam) && pam.TryGetInt64(out var pv)) amount = pv;
            else if (data.TryGetProperty("line_items", out var li) && li.ValueKind == JsonValueKind.Array && li.GetArrayLength() > 0 && li[0].TryGetProperty("amount", out var lam) && lam.TryGetInt64(out var lv)) amount = lv;
            if (amount != a.FeeCentavos)
            {
                await tx.RollbackAsync();   // not remembered: a corrected redelivery is still processed
                await c.AuditAsync(null, "payment.mismatch", "Appointment", a.AppointmentId, new { expected = a.FeeCentavos, got = amount }, null, a.TenantId);
                throw new ApiException(422, "Amount does not match");
            }
            var payRef = (data.TryGetProperty("payments", out var p2) && p2.ValueKind == JsonValueKind.Array && p2.GetArrayLength() > 0 ? Str(p2[0], "id") : "");
            if (string.IsNullOrEmpty(payRef)) payRef = evId; if (payRef.Length > 60) payRef = payRef[..60];

            if (a.Status is "EXPIRED" or "CANCELLED")   // paid after the hold ended (or after the patient cancelled): not booked, marked so the money is refunded
            {
                await c.ExecuteAsync("UPDATE appt.Appointment SET NeedsRefund = 1, UpdatedAt = SYSUTCDATETIME() WHERE AppointmentId = @aid", new { aid }, tx);
                await RecordPaymentAsync(c, tx, a, "LATE", payRef, amount.Value, evId);
                await c.AuditAsync(null, "payment.late", "Appointment", aid, new { amountCents = amount }, tx, a.TenantId);
                await tx.CommitAsync(); return Results.Ok(new { ok = true, late = true });
            }
            if (a.Status != "PENDING_PAYMENT")   // a second payment for something already paid (for example two checkout pages): recorded and flagged for refund, never booked twice
            {
                await c.ExecuteAsync("UPDATE appt.Appointment SET NeedsRefund = 1, UpdatedAt = SYSUTCDATETIME() WHERE AppointmentId = @aid", new { aid }, tx);
                await RecordPaymentAsync(c, tx, a, "LATE", payRef, amount.Value, evId);
                await c.AuditAsync(null, "payment.extra", "Appointment", aid, new { amountCents = amount, status = a.Status }, tx, a.TenantId);
                await tx.CommitAsync(); return Results.Ok(new { ok = true, extra = true });
            }
            await c.ExecuteAsync("UPDATE appt.Appointment SET Status = 'BOOKED', HoldUntil = NULL, UpdatedAt = SYSUTCDATETIME() WHERE AppointmentId = @aid AND Status = 'PENDING_PAYMENT'", new { aid }, tx);
            await RecordPaymentAsync(c, tx, a, "PAID", payRef, amount.Value, evId);
            await c.AuditAsync(null, "payment.paid", "Appointment", aid, new { amountCents = amount }, tx, a.TenantId);
            if (a.Mobile is not null)
            {
                var doctor = await c.ExecuteScalarAsync<string>("SELECT Name FROM clinic.Doctor WHERE DoctorId = @d", new { d = a.DoctorId }, tx);
                await c.NotifyAsync(a.TenantId, "SMS", a.Mobile, "appointment.confirmed", new { when = $"{a.SlotDate} {a.SlotTime}", doctor }, tx: tx);
            }
            await tx.CommitAsync();
            return Results.Ok(new { ok = true });
        }).RequireRateLimiting("public");

        // Dev only: the mock checkout page's "Pay" button. Returns the same signed event the real provider would send.
        app.MapPost("/api/online/mock-pay/{cs}", async (HttpContext ctx, string cs, Db db, OnlineConfig cfg) =>
        {
            if (!cfg.ShowMockPay) throw new ApiException(404, "Not found");
            await using var c = await db.OpenPlatformAsync();
            var a = await c.QueryFirstOrDefaultAsync<ApptRow>(ApptCore.RowSql + " WHERE a.CheckoutId = @cs", new { cs }) ?? throw new ApiException(404, "Unknown checkout");
            var raw = JsonSerializer.Serialize(new { data = new { id = "evt_" + Convert.ToHexString(RandomNumberGenerator.GetBytes(5)).ToLowerInvariant(), attributes = new { type = "checkout_session.payment.paid", data = new { attributes = new {
                reference_number = a.AppointmentId.ToString(), payments = new[] { new { id = "pay_" + Convert.ToHexString(RandomNumberGenerator.GetBytes(5)).ToLowerInvariant(), attributes = new { amount = a.FeeCentavos } } } } } } } });
            return Results.Ok(new { raw, signature = cfg.SignWebhook(Encoding.UTF8.GetBytes(raw)) });
        }).RequireRateLimiting("public");

        // ---- Rooms ----
        async Task<(ApptRow A, DocRow Doc, bool IsDoc)> Access(SqlConnection c, Caller me, string id, DbTransaction? tx, bool lockRow)
        {
            var a = await ApptCore.LoadAsync(c, ApptCore.ParseId(id, "Appointment"), tx, lockRow) ?? throw new ApiException(404, "Appointment not found");
            var doc = await c.QueryFirstAsync<DocRow>("SELECT DoctorId, UserId, Name, PrcNo, PtrNo FROM clinic.Doctor WHERE DoctorId = @d", new { d = a.DoctorId }, tx);
            var isDoc = me.Role == "DOCTOR" && doc.UserId == me.UserId; var isPt = me.Role == "PATIENT" && a.UserId == me.UserId;
            if (!isDoc && !isPt) throw new ApiException(404, "Appointment not found");
            if (a.Mode != "ONLINE") throw new ApiException(400, "This is not an online visit");
            if (a.Status != "BOOKED") throw new ApiException(409, a.Status == "PENDING_PAYMENT" ? "Payment is not complete yet" : $"Appointment is {ApptCore.Pretty(a.Status)}");
            var mins = (DateTime.UtcNow - a.SlotStart).TotalMinutes;
            if (mins < -15) throw new ApiException(409, "The room opens 15 minutes before your time");
            if (mins > 75) throw new ApiException(410, "This visit window has ended");
            return (a, doc, isDoc);
        }
        static async Task<ConsultRow> ConsultOf(SqlConnection c, DbTransaction tx, ApptRow a)
        {
            await c.ExecuteAsync("INSERT tele.Consult (TenantId, AppointmentId, RoomName) SELECT @t, @a, @room WHERE NOT EXISTS (SELECT 1 FROM tele.Consult WITH (UPDLOCK, HOLDLOCK) WHERE AppointmentId = @a)",
                new { t = a.TenantId, a = a.AppointmentId, room = "cq-" + Convert.ToHexString(RandomNumberGenerator.GetBytes(9)).ToLowerInvariant() }, tx);
            return await c.QueryFirstAsync<ConsultRow>("SELECT ConsultId, RoomName, Status, PatientIn, DoctorIn FROM tele.Consult WHERE AppointmentId = @a", new { a = a.AppointmentId }, tx);
        }

        app.MapPost("/api/online/appointments/{id}/join", async (HttpContext ctx, string id, Db db, OnlineConfig cfg) =>
        {
            var me = ctx.Need(["PATIENT", "DOCTOR"]);
            if (cfg.JitsiSecret is null) throw new ApiException(503, "Video visits are not set up yet");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var (a, doc, isDoc) = await Access(c, me, id, tx, false);
            var co = await ConsultOf(c, tx, a);
            string status;
            if (isDoc)   // single statements, so the doctor and the patient joining at the same moment cannot overwrite each other
                status = await c.ExecuteScalarAsync<string>("UPDATE tele.Consult SET DoctorIn = SYSUTCDATETIME(), Status = CASE WHEN Status IN ('SCHEDULED','WAITING') THEN CASE WHEN PatientIn IS NOT NULL THEN 'WAITING' ELSE 'SCHEDULED' END ELSE Status END OUTPUT inserted.Status WHERE ConsultId = @c", new { c = co.ConsultId }, tx) ?? co.Status;
            else
            {
                status = await c.ExecuteScalarAsync<string>("UPDATE tele.Consult SET PatientIn = SYSUTCDATETIME(), Status = CASE WHEN Status = 'SCHEDULED' THEN 'WAITING' ELSE Status END OUTPUT inserted.Status WHERE ConsultId = @c", new { c = co.ConsultId }, tx) ?? co.Status;
                if (doc.UserId is not null) await c.NotifyAsync(a.TenantId, "PUSH", doc.UserId.ToString(), "consult.waiting", new { patient = a.PatientName }, tx: tx);
            }
            await tx.CommitAsync();
            var admitted = isDoc || status == "IN_PROGRESS";
            var url = admitted ? $"https://{cfg.JitsiHost}/{co.RoomName}?jwt={cfg.JitsiToken(co.RoomName, isDoc ? doc.Name : a.PatientName ?? "Patient", isDoc)}" : null;
            return Results.Ok(new { status, admitted, url, recording = false, tips = "Use headphones and a quiet place. This visit is not recorded." });
        });
        app.MapPost("/api/online/appointments/{id}/admit", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(["DOCTOR"]); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var (a, _, _) = await Access(c, me, id, tx, false); var co = await ConsultOf(c, tx, a);
            if (co.PatientIn is null) throw new ApiException(409, "The patient has not joined yet");
            await c.ExecuteAsync("UPDATE tele.Consult SET Status = 'IN_PROGRESS', StartedAt = COALESCE(StartedAt, SYSUTCDATETIME()), PatientAdmitted = 1 WHERE ConsultId = @c AND Status <> 'ENDED'", new { c = co.ConsultId }, tx);
            await c.AuditAsync(me, "consult.admit", "Appointment", a.AppointmentId, null, tx); await tx.CommitAsync();
            return Results.Ok(new { status = "IN_PROGRESS" });
        });
        app.MapPost("/api/online/appointments/{id}/end", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(["DOCTOR"]); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var a = await ApptCore.LoadAsync(c, ApptCore.ParseId(id, "Appointment"), tx, true) ?? throw new ApiException(404, "Appointment not found");
            var doc = await c.QueryFirstAsync<DocRow>("SELECT DoctorId, UserId, Name, PrcNo, PtrNo FROM clinic.Doctor WHERE DoctorId = @d", new { d = a.DoctorId }, tx);
            if (doc.UserId != me.UserId) throw new ApiException(404, "Appointment not found");
            if (a.Mode != "ONLINE") throw new ApiException(400, "This is not an online visit");
            if (a.Status is not ("BOOKED" or "DONE")) throw new ApiException(409, $"Appointment is {ApptCore.Pretty(a.Status)}");
            var co = await ConsultOf(c, tx, a);
            await c.ExecuteAsync("UPDATE tele.Consult SET Status = 'ENDED', EndedAt = COALESCE(EndedAt, SYSUTCDATETIME()) WHERE ConsultId = @c", new { c = co.ConsultId }, tx);
            if (await c.ExecuteAsync("UPDATE appt.Appointment SET Status = 'DONE', UpdatedAt = SYSUTCDATETIME() WHERE AppointmentId = @id AND Status = 'BOOKED'", new { id = a.AppointmentId }, tx) > 0)
                await c.AuditAsync(me, "consult.end", "Appointment", a.AppointmentId, null, tx);
            await tx.CommitAsync();
            return Results.Ok(new { status = "ENDED" });
        });
        app.MapGet("/api/online/waiting", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(["DOCTOR"]); await using var c = await db.OpenAsync(me.TenantId);
            var docId = await Perms.DoctorIdOfUserAsync(c, me.UserId);
            var rows = docId is null ? [] : await c.QueryAsync<WaitingRow>(@"SELECT a.AppointmentId, a.PatientName, k.PatientIn FROM tele.Consult k JOIN appt.Appointment a ON a.AppointmentId = k.AppointmentId
                WHERE k.Status = 'WAITING' AND a.DoctorId = @d AND k.PatientIn IS NOT NULL ORDER BY k.PatientIn", new { d = docId });
            return Results.Ok(new { waiting = rows.Select(x => new { appointmentId = x.AppointmentId.ToString(), patient = x.PatientName, since = x.PatientIn }) });
        });

        // ---- E-prescriptions ----
        object RxView(RxRow r, OnlineConfig? cfg = null, bool qr = false)
        {
            var d = new Dictionary<string, object?> { ["id"] = r.RxId.ToString(), ["providerId"] = r.DoctorId.ToString(), ["patientId"] = r.PatientId?.ToString(), ["patientName"] = r.PatientName, ["appointmentId"] = r.AppointmentId?.ToString(),
                ["items"] = JsonSerializer.Deserialize<JsonElement>(r.ItemsJson), ["notes"] = r.Notes, ["issuedAt"] = r.IssuedAt, ["prcNo"] = r.PrcNo, ["ptrNo"] = r.PtrNo, ["status"] = r.Status, ["verifyCode"] = r.VerifyCode };
            if (qr) d["qr"] = $"/verify.html?id={r.RxId}&c={r.VerifyCode}";
            return d;
        }
        const string RxSql = "SELECT RxId, TenantId, DoctorId, PatientId, PatientName, AppointmentId, ItemsJson, Notes, IssuedAt, PrcNo, PtrNo, Status, VerifyCode FROM tele.Prescription";
        app.MapPost("/api/prescriptions", async (HttpContext ctx, RxIn b, Db db, OnlineConfig cfg) =>
        {
            var me = ctx.Need(["DOCTOR"]); await using var c = await db.OpenAsync(me.TenantId);
            var doc = await c.QueryFirstOrDefaultAsync<DocRow>("SELECT DoctorId, UserId, Name, PrcNo, PtrNo FROM clinic.Doctor WHERE UserId = @u AND IsActive = 1", new { u = me.UserId }) ?? throw new ApiException(403, "No doctor profile for this login");
            if (string.IsNullOrEmpty(doc.PtrNo)) throw new ApiException(400, "Add your PTR number to your doctor profile before issuing prescriptions");
            if (b.Items is null || b.Items.Count is 0 or > 20) throw new ApiException(400, "Add 1 to 20 medicines");
            var items = new List<Dictionary<string, object?>>();
            foreach (var i in b.Items)
            {
                if (i.ValueKind != JsonValueKind.Object) throw new ApiException(400, "Each medicine needs a name, dose and frequency");
                var drug = Str(i, "drug"); var dose = Str(i, "dose"); var freq = Str(i, "frequency");
                if (drug.Length == 0 || dose.Length == 0 || freq.Length == 0) throw new ApiException(400, "Each medicine needs a name, dose and frequency");
                var it = new Dictionary<string, object?> { ["drug"] = drug, ["dose"] = dose, ["frequency"] = freq };
                if (drug.Length > 120 || dose.Length > 60 || freq.Length > 60) throw new ApiException(400, "A medicine field is too long");
                foreach (var k in new[] { "duration", "qty", "notes" })
                    if (i.TryGetProperty(k, out var v) && v.ValueKind is JsonValueKind.String or JsonValueKind.Number) { if (v.ToString().Length > 200) throw new ApiException(400, "A medicine field is too long"); it[k] = v.Clone(); }
                items.Add(it);
            }
            if (b.Notes is { Length: > 1000 }) throw new ApiException(400, "Notes are too long");
            if (b.PatientId is null && b.AppointmentId is null) throw new ApiException(400, "Choose a patient or appointment");
            await using var tx = await c.BeginTransactionAsync();
            string? pname = null; int? patientId = null; int? patientUser = null;
            if (b.PatientId is not null)
            {
                var p = await c.QueryFirstOrDefaultAsync<PatLite>("SELECT FirstName, LastName, UserId FROM pat.Patient WHERE PatientId = @p", new { p = b.PatientId }, tx) ?? throw new ApiException(404, "Patient not found");
                patientId = b.PatientId; pname = $"{p.FirstName} {p.LastName}"; patientUser = p.UserId;
            }
            ApptRow? a = null;
            if (b.AppointmentId is not null)
            {
                a = await ApptCore.LoadAsync(c, b.AppointmentId.Value, tx) ?? throw new ApiException(404, "Appointment not found");
                if (a.DoctorId != doc.DoctorId) throw new ApiException(403, "This appointment belongs to another doctor");
                if (patientId is not null && ((a.PatientId is not null && a.PatientId != patientId) || (patientUser is not null && a.UserId is not null && a.UserId != patientUser))) throw new ApiException(400, "The appointment is for a different patient");
                if (patientId is null) { patientId = a.PatientId; pname = a.PatientName; }
                if (patientUser is null && a.UserId is not null) patientUser = a.UserId;
            }
            if (patientUser is null && patientId is not null) patientUser = await c.ExecuteScalarAsync<int?>("SELECT UserId FROM pat.Patient WHERE PatientId = @p", new { p = patientId }, tx);
            pname ??= "Patient"; if (pname.Length > 120) pname = pname[..120];
            var id = await c.ExecuteScalarAsync<int>(@"INSERT tele.Prescription (TenantId, DoctorId, PatientId, PatientName, AppointmentId, ItemsJson, Notes, PrcNo, PtrNo, VerifyCode) OUTPUT INSERTED.RxId VALUES (@t, @d, @p, @pn, @a, @items, @notes, @prc, @ptr, '')",
                new { t = me.TenantId, d = doc.DoctorId, p = patientId, pn = pname, a = a?.AppointmentId, items = JsonSerializer.Serialize(items), notes = b.Notes ?? "", prc = doc.PrcNo, ptr = doc.PtrNo }, tx);
            var code = cfg.RxCode(id);
            await c.ExecuteAsync("UPDATE tele.Prescription SET VerifyCode = @code WHERE RxId = @id", new { code, id }, tx);
            await c.AuditAsync(me, "rx.issue", "Prescription", id, new { appointmentId = a?.AppointmentId, patientId }, tx);
            if (patientUser is not null) await c.NotifyAsync(me.TenantId, "PUSH", patientUser.ToString(), "document.ready", new { title = "Prescription" }, tx: tx);
            await tx.CommitAsync();
            return Results.Created($"/api/prescriptions/{id}", RxView((await c.QueryFirstAsync<RxRow>(RxSql + " WHERE RxId = @id", new { id }))!, cfg, true));
        });
        app.MapPost("/api/prescriptions/{id}/cancel", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(["DOCTOR"]); var rid = ApptCore.ParseId(id, "Prescription");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var r = await c.QueryFirstOrDefaultAsync<RxRow>(RxSql + " WHERE RxId = @rid", new { rid }, tx) ?? throw new ApiException(404, "Prescription not found");
            var docId = await Perms.DoctorIdOfUserAsync(c, me.UserId, tx);
            if (docId is null || r.DoctorId != docId) throw new ApiException(403, "Only the issuing doctor can cancel it");
            if (await c.ExecuteAsync("UPDATE tele.Prescription SET Status = 'CANCELLED' WHERE RxId = @rid AND Status = 'ACTIVE'", new { rid }, tx) > 0) await c.AuditAsync(me, "rx.cancel", "Prescription", rid, null, tx);
            await tx.CommitAsync();
            return Results.Ok(new { status = "CANCELLED" });
        });
        app.MapGet("/api/me/prescriptions", async (HttpContext ctx, Db db, OnlineConfig cfg) =>
        {
            var me = ctx.Need(["PATIENT"]); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync<RxRow>(RxSql + @" r WHERE r.PatientId IN (SELECT PatientId FROM pat.Patient WHERE UserId = @u) OR r.AppointmentId IN (SELECT AppointmentId FROM appt.Appointment WHERE UserId = @u) ORDER BY r.IssuedAt DESC, r.RxId DESC", new { u = me.UserId });
            return Results.Ok(new { prescriptions = rows.Select(r => RxView(r)) });
        });
        // Public check (no login). Only after a valid code: doctor, licence numbers, the patient's initials and drug + dose.
        app.MapGet("/api/public/rx/verify", async (HttpContext ctx, Db db, string? id, string? c) =>
        {
            if (!int.TryParse(id, out var rid) || string.IsNullOrEmpty(c) || c.Length > 16) return Results.Ok(new { valid = false });
            await using var conn = await db.OpenPlatformAsync();   // public lookup across tenants by id: the row is only used after its code matches
            var r = await conn.QueryFirstOrDefaultAsync<RxRow>(RxSql + " WHERE RxId = @rid", new { rid });
            if (r is null || !CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(c.ToUpperInvariant()), Encoding.ASCII.GetBytes(r.VerifyCode))) return Results.Ok(new { valid = false });
            var doctor = await conn.ExecuteScalarAsync<string>("SELECT Name FROM clinic.Doctor WHERE DoctorId = @d", new { d = r.DoctorId });
            var initials = string.Join('.', Regex.Split((r.PatientName ?? "").Trim(), @"\s+").Where(w => w.Length > 0).Select(w => char.ToUpperInvariant(w[0]))) + ".";
            var items = JsonSerializer.Deserialize<List<Dictionary<string, JsonElement>>>(r.ItemsJson)!.Select(i => new { drug = i["drug"], dose = i["dose"] });
            return Results.Ok(new { valid = r.Status == "ACTIVE", status = r.Status, issuedAt = r.IssuedAt, doctor, prcNo = r.PrcNo, ptrNo = r.PtrNo, patientInitials = initials, items });
        }).RequireRateLimiting("public");
    }

    static string Str(JsonElement e, string k) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(k, out var v) ? (v.ValueKind == JsonValueKind.String ? v.GetString()!.Trim() : v.ValueKind == JsonValueKind.Number ? v.ToString() : "") : "";

    /// One tele.OnlinePayment row per paid event: the pending checkout row is completed, or (no such row) a new one is written.
    static async Task RecordPaymentAsync(SqlConnection c, DbTransaction tx, ApptRow a, string status, string payRef, long amount, string evId)
    {
        if (await c.ExecuteAsync("UPDATE tele.OnlinePayment SET Status = @status, ProviderRef = @payRef, PaidAt = SYSUTCDATETIME(), UpdatedAt = SYSUTCDATETIME() WHERE CheckoutId = @co AND AppointmentId = @id AND Status = 'PENDING'", new { status, payRef, co = a.CheckoutId, id = a.AppointmentId }, tx) > 0) return;
        await c.ExecuteAsync("INSERT tele.OnlinePayment (CheckoutId, TenantId, AppointmentId, AmountCentavos, Status, ProviderRef, PaidAt) VALUES (@co, @t, @id, @amt, @status, @payRef, SYSUTCDATETIME())",
            new { co = ("wh_" + evId)[..Math.Min(60, 3 + evId.Length)], t = a.TenantId, id = a.AppointmentId, amt = amount, status, payRef }, tx);
    }
}
