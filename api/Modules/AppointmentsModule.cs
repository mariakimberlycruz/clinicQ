using System.Data.Common;
using System.Text.Json;
using ClinicQ.Api.Services;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Modules;

/// Appointments: slots from the doctor's schedule, booking rules, cancel / reschedule, check-in window, late arrivals, no-show strikes, waitlist, reminders, booking settings.
/// Capacity of a slot, "one person cannot hold two appointments at the same time", the waitlist offer and reschedule are all enforced inside transactions
/// that first take an application lock on the slot (sp_getapplock) and then count and write, so simultaneous requests take turns.
public sealed class AppointmentsModule : IModule
{
    record BookIn(int? ProviderId, int? ClinicId, string? Date, string? Time, string? Mode, int? PatientId, string? PatientName, string? Mobile, string? Note);
    record RescheduleIn(string? Date, string? Time);
    record CheckInIn(bool? Override, bool? AsWalkIn, bool? GeofenceOk);
    record WaitIn(int? ProviderId, int? ClinicId, string? Date, string? Mobile, string? PatientName);
    sealed class DocRow { public int DoctorId { get; set; } public int TenantId { get; set; } public string Name { get; set; } = ""; public string? QueuePrefix { get; set; } public long? InPersonFeeCentavos { get; set; } public long? OnlineFeeCentavos { get; set; } }
    sealed class SessRow { public int SessionId { get; set; } public int ServiceId { get; set; } }
    sealed class WaitRow { public int WaitId { get; set; } public int? UserId { get; set; } public string Status { get; set; } = ""; public string? OfferTime { get; set; } public DateTime? OfferExpiresAt { get; set; } public int DoctorId { get; set; } public int ClinicId { get; set; } public string WantedDate { get; set; } = ""; }
    sealed class PatRow { public string FirstName { get; set; } = ""; public string LastName { get; set; } = ""; public string? Mobile { get; set; } }
    sealed class UserRow { public string Name { get; set; } = ""; public string? Mobile { get; set; } }

    static readonly string[] CheckInRoles = ["PATIENT", "SECRETARY", "NURSE", .. Roles.Admin];
    static readonly string[] ListRoles = ["SECRETARY", "DOCTOR", "NURSE", .. Roles.Admin];

    public void ConfigureServices(IServiceCollection services, IConfiguration cfg)
    {
        services.AddSingleton<OnlineConfig>().AddSingleton<OnlineGateway>().AddSingleton<ApptJobs>().AddHostedService<ApptJobRunner>();
    }

    static void Need(object? v, string name) { if (v is null || (v is string s && s.Length == 0)) throw new ApiException(400, $"{name} is required"); }

    /// The booking rules. Runs inside the caller's transaction; takes the slot lock before it counts, so capacity can never be exceeded by simultaneous requests.
    static async Task<ApptRow> BookAsync(SqlConnection c, DbTransaction tx, Caller me, int providerId, int clinicId, string date, string time, string? modeIn, int? patientIdIn, string? nameIn, string? mobileIn, string? note)
    {
        var doc = await c.QueryFirstOrDefaultAsync<DocRow>("SELECT DoctorId, TenantId, Name, QueuePrefix, InPersonFeeCentavos, OnlineFeeCentavos FROM clinic.Doctor WHERE DoctorId = @providerId AND IsActive = 1", new { providerId }, tx) ?? throw new ApiException(404, "Doctor not found");
        if (!ApptCore.ValidDate(date, out var d)) throw new ApiException(400, "Date must be YYYY-MM-DD");
        if (!ApptCore.ValidTime(time)) throw new ApiException(400, "Time must be HH:MM");
        var s = await ApptCore.SettingsAsync(c, doc.TenantId, tx);
        var slot = (await ApptCore.SlotsAsync(c, tx, s, providerId, clinicId, d)).FirstOrDefault(x => x.Time == time) ?? throw new ApiException(400, "There is no such slot in this doctor's schedule");
        var mode = modeIn ?? (slot.Mode == "BOTH" ? "IN_PERSON" : slot.Mode);
        if (mode is not ("IN_PERSON" or "ONLINE")) throw new ApiException(400, "Mode must be IN_PERSON or ONLINE");
        if (slot.Mode != "BOTH" && slot.Mode != mode) throw new ApiException(400, $"This slot is {(slot.Mode == "ONLINE" ? "online only" : "in person only")}");
        var now = DateTime.UtcNow;
        if (slot.Start < now.AddMinutes(s.MinLeadMinutes)) throw new ApiException(400, $"Book at least {s.MinLeadMinutes} minutes ahead");
        if (slot.Start > now.AddDays(s.MaxDaysAhead)) throw new ApiException(400, $"You can book up to {s.MaxDaysAhead} days ahead");
        if (slot.Cancelled) throw new ApiException(409, "The doctor is not seeing patients that day. Pick another day.");
        if (slot.Taken >= slot.Capacity) throw new ApiException(409, "This slot was just taken. Pick another or join the waitlist.");

        int? userId = null, patientId = patientIdIn; var name = nameIn?.Trim(); var mobile = string.IsNullOrWhiteSpace(mobileIn) ? null : Users.NormMobile(mobileIn);
        if (me.Role == "PATIENT")
        {
            userId = me.UserId; var u = await c.QueryFirstAsync<UserRow>("SELECT Name, Mobile FROM sec.UserAccount WHERE UserId = @id", new { id = me.UserId }, tx);
            name = string.IsNullOrEmpty(name) ? u.Name : name; mobile ??= u.Mobile;
            if (patientId is not null && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM pat.Patient WHERE PatientId = @p AND UserId = @u", new { p = patientId, u = me.UserId }, tx) == 0) throw new ApiException(403, "That patient record is not yours");
            if (s.NoShowAction == "DESK_ONLY" && await ApptCore.StrikesAsync(c, me.UserId, s, tx) >= s.NoShowStrikes) throw new ApiException(403, "Too many missed appointments. Please book at the clinic desk.");
        }
        else
        {
            if (!await Perms.SecretaryCanAsync(c, me, providerId, "book", tx)) throw new ApiException(403, "You are not assigned to this doctor");
            if (patientId is not null && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM pat.Patient WHERE PatientId = @p", new { p = patientId }, tx) == 0) throw new ApiException(404, "Patient not found");
        }
        if (patientId is not null && (string.IsNullOrEmpty(name) || mobile is null))   // a booking made from a patient record carries that record's name and number
        {
            var p = await c.QueryFirstAsync<PatRow>("SELECT FirstName, LastName, Mobile FROM pat.Patient WHERE PatientId = @id", new { id = patientId }, tx);
            if (string.IsNullOrEmpty(name)) name = $"{p.FirstName} {p.LastName}"; mobile ??= p.Mobile is null ? null : Users.NormMobile(p.Mobile);
        }
        if (patientId is null && string.IsNullOrEmpty(name)) throw new ApiException(400, "Patient name is required");

        await ApptCore.LockAsync(c, tx, ApptCore.SlotLock(doc.TenantId, providerId, clinicId, slot.Start));
        if (await ApptCore.CountTakenAsync(c, tx, providerId, clinicId, slot.Start) >= slot.Capacity) throw new ApiException(409, "This slot was just taken. Pick another or join the waitlist.");
        if (await c.ExecuteScalarAsync<int>($"SELECT COUNT(*) FROM appt.Appointment WHERE SlotStart = @start AND Status IN {ApptCore.Live} AND ((@u IS NOT NULL AND UserId = @u) OR (@p IS NOT NULL AND PatientId = @p))", new { start = slot.Start, u = userId, p = patientId }, tx) > 0)
            throw new ApiException(409, "This patient already has an appointment at that time");

        var fee = (mode == "ONLINE" ? doc.OnlineFeeCentavos : doc.InPersonFeeCentavos) ?? 0;
        var pay = mode == "ONLINE" && fee > 0;
        int id;
        try
        {
            id = await c.ExecuteScalarAsync<int>(@"INSERT appt.Appointment (TenantId, PatientId, DoctorId, ClinicId, SlotStart, Mode, Status, UserId, PatientName, Mobile, Note, FeeCentavos, SlotDate, SlotTime, HoldUntil, CreatedBy)
                OUTPUT INSERTED.AppointmentId VALUES (@t, @p, @d, @cl, @start, @mode, @status, @u, @name, @mobile, @note, @fee, @date, @time, @hold, @by)",
                new { t = doc.TenantId, p = patientId, d = providerId, cl = clinicId, start = slot.Start, mode, status = pay ? "PENDING_PAYMENT" : "BOOKED", u = userId, name, mobile, note = note ?? "", fee, date = d.ToDateTime(TimeOnly.MinValue), time, hold = pay ? now.AddMinutes(s.HoldMinutes) : (DateTime?)null, by = me.AuditUserId }, tx);
        }
        catch (SqlException e) when (e.Number is 2601 or 2627) { throw new ApiException(409, "This patient already has an appointment at that time"); }
        await c.AuditAsync(me, "appointment.book", "Appointment", id, new { providerId, clinicId, date, time, mode }, tx);
        if (!pay && mobile is not null) await c.NotifyAsync(doc.TenantId, "SMS", mobile, "appointment.confirmed", new { when = $"{date} {time}", doctor = doc.Name }, tx: tx);
        return (await ApptCore.LoadAsync(c, id, tx))!;
    }

    static async Task OwnAsync(SqlConnection c, Caller me, ApptRow a, DbTransaction? tx)
    {
        if (me.Role == "PATIENT") { if (a.UserId != me.UserId) throw new ApiException(404, "Appointment not found"); }
        else if (me.Role == "SECRETARY" && !await Perms.SecretaryCanAsync(c, me, a.DoctorId, "reschedule", tx)) throw new ApiException(403, "You are not allowed to change this doctor's appointments");
    }
    static void CheckLengths(string? name, string? mobile, string? note)
    {
        if (name is { Length: > 120 } || mobile is { Length: > 20 } || note is { Length: > 500 }) throw new ApiException(400, "A field is too long");
        if (!string.IsNullOrWhiteSpace(mobile) && !Users.MobileOk(mobile)) throw new ApiException(400, "Mobile number must look like 09171234567");
    }

    public void Map(WebApplication app)
    {
        // ---- Slots ----
        app.MapGet("/api/providers/{id:int}/slots", async (HttpContext ctx, int id, Db db, string? clinicId, string? date) =>
        {
            var me = ctx.Need(Roles.All);
            Need(clinicId, "clinicId"); Need(date, "date");
            await using var c = await db.OpenAsync(me.TenantId);
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.Doctor WHERE DoctorId = @id AND IsActive = 1", new { id }) == 0) throw new ApiException(404, "Doctor not found");
            if (!ApptCore.ValidDate(date, out var d)) throw new ApiException(400, "Date must be YYYY-MM-DD");
            if (!int.TryParse(clinicId, out var cl)) throw new ApiException(400, "clinicId must be a number");
            var s = await ApptCore.SettingsAsync(c, me.TenantId);
            var slots = await ApptCore.SlotsAsync(c, null, s, id, cl, d);
            return Results.Ok(new { slots = slots.Select(x => new { time = x.Time, start = x.Start, capacity = x.Capacity, taken = x.Taken, available = x.Available, mode = x.Mode, scheduleId = x.ScheduleId.ToString(), fee = (object?)null }) });
        });

        // ---- Book, list ----
        app.MapPost("/api/appointments", async (HttpContext ctx, BookIn b, Db db) =>
        {
            var me = ctx.Need(ApptCore.BookRoles);
            Need(b.ProviderId, "providerId"); Need(b.ClinicId, "clinicId"); Need(b.Date, "date"); Need(b.Time, "time"); CheckLengths(b.PatientName, b.Mobile, b.Note);
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var a = await BookAsync(c, tx, me, b.ProviderId!.Value, b.ClinicId!.Value, b.Date!, b.Time!, string.IsNullOrEmpty(b.Mode) ? null : b.Mode, b.PatientId, b.PatientName, b.Mobile, b.Note);
            await tx.CommitAsync();
            return Results.Created($"/api/appointments/{a.AppointmentId}", ApptCore.View(a));
        });
        app.MapGet("/api/me/appointments", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(["PATIENT"]); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync<ApptRow>(ApptCore.RowSql + " WHERE a.UserId = @u ORDER BY a.SlotStart, a.AppointmentId", new { u = me.UserId });
            return Results.Ok(new { appointments = rows.Select(ApptCore.View) });
        });
        app.MapGet("/api/appointments", async (HttpContext ctx, Db db, string? date, string? providerId) =>
        {
            var me = ctx.Need(ListRoles);
            if (date is not null && !ApptCore.ValidDate(date, out _)) throw new ApiException(400, "Date must be YYYY-MM-DD");
            int? prov = null; if (providerId is not null) prov = int.TryParse(providerId, out var pv) ? pv : throw new ApiException(400, "providerId must be a number");
            await using var c = await db.OpenAsync(me.TenantId);
            int? own = me.Role == "DOCTOR" ? (await Perms.DoctorIdOfUserAsync(c, me.UserId) ?? -1) : null;   // a doctor sees only their own patients; a login without a doctor profile sees none
            var rows = await c.QueryAsync<ApptRow>(@"SELECT TOP (2000) " + ApptCore.RowSql["SELECT ".Length..] + @" WHERE (@date IS NULL OR a.SlotDate = CAST(@date AS DATE)) AND (@prov IS NULL OR a.DoctorId = @prov) AND (@own IS NULL OR a.DoctorId = @own)
                AND (@sec IS NULL OR EXISTS (SELECT 1 FROM clinic.SecretaryAssignment s WHERE s.UserId = @sec AND s.DoctorId = a.DoctorId AND s.CanBook = 1)) ORDER BY a.SlotStart, a.AppointmentId",
                new { date, prov, own, sec = me.Role == "SECRETARY" ? me.UserId : (int?)null });
            return Results.Ok(new { appointments = rows.Select(ApptCore.View) });
        });

        // ---- Cancel ----
        app.MapPost("/api/appointments/{id}/cancel", async (HttpContext ctx, string id, Db db, OnlineGateway gw, ILogger<AppointmentsModule> log) =>
        {
            var me = ctx.Need(ApptCore.BookRoles); var aid = ApptCore.ParseId(id, "Appointment");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var a = await ApptCore.LoadAsync(c, aid, tx, true) ?? throw new ApiException(404, "Appointment not found");
            await OwnAsync(c, me, a, tx);
            if (a.Status is not ("BOOKED" or "PENDING_PAYMENT")) throw new ApiException(409, $"Appointment is {ApptCore.Pretty(a.Status)}");
            var s = await ApptCore.SettingsAsync(c, a.TenantId, tx);
            var late = (a.SlotStart - DateTime.UtcNow).TotalHours < s.CancelHoursFree;
            // refund policy for paid online bookings: full, unless the patient cancels late
            string? refund = a.Mode == "ONLINE" && a.FeeCentavos > 0 && a.Status == "BOOKED" ? (late && me.Role == "PATIENT" ? "NONE" : "FULL") : null;
            if (await c.ExecuteAsync("UPDATE appt.Appointment SET Status = 'CANCELLED', CancelledAt = SYSUTCDATETIME(), Refund = @refund, UpdatedAt = SYSUTCDATETIME() WHERE AppointmentId = @aid AND Status = @seen", new { aid, refund, seen = a.Status }, tx) == 0)
                throw new ApiException(409, "Appointment was just changed. Please refresh.");
            await c.AuditAsync(me, "appointment.cancel", "Appointment", aid, new { late, refund }, tx);
            await ApptCore.OfferFreedAsync(c, tx, a.TenantId, a.DoctorId, a.ClinicId, a.SlotDate, a.SlotTime, a.SlotStart);
            await tx.CommitAsync();
            if (refund == "FULL")   // after the commit: a slow payment provider must not hold the booking transaction open; a failure is retried by the job
            {
                var pay = await c.ExecuteScalarAsync<string?>("SELECT TOP 1 CheckoutId FROM tele.OnlinePayment WHERE AppointmentId = @aid AND Status = 'PAID' ORDER BY CreatedAt DESC", new { aid });
                if (pay is not null) await OnlineRefunds.RefundAsync(c, gw, pay, "Cancelled by patient", "payment.refund.auto", log);
            }
            var v = ApptCore.View((await ApptCore.LoadAsync(c, aid))!); v["lateCancel"] = late;
            return Results.Ok(v);
        });

        // ---- Reschedule ----
        app.MapPost("/api/appointments/{id}/reschedule", async (HttpContext ctx, string id, RescheduleIn b, Db db) =>
        {
            var me = ctx.Need(ApptCore.BookRoles); var aid = ApptCore.ParseId(id, "Appointment");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var a = await ApptCore.LoadAsync(c, aid, tx, true) ?? throw new ApiException(404, "Appointment not found");
            await OwnAsync(c, me, a, tx);
            if (a.Status != "BOOKED") throw new ApiException(409, "Only confirmed appointments can be moved");
            Need(b.Date, "date"); Need(b.Time, "time");
            if (!ApptCore.ValidDate(b.Date, out var d)) throw new ApiException(400, "Date must be YYYY-MM-DD");
            if (!ApptCore.ValidTime(b.Time)) throw new ApiException(400, "Time must be HH:MM");
            var s = await ApptCore.SettingsAsync(c, a.TenantId, tx);
            var slot = (await ApptCore.SlotsAsync(c, tx, s, a.DoctorId, a.ClinicId, d)).FirstOrDefault(x => x.Time == b.Time);
            if (slot is null || slot.Start < DateTime.UtcNow.AddMinutes(s.MinLeadMinutes) || slot.Cancelled) throw new ApiException(409, "That slot is not available");
            if (slot.Mode != "BOTH" && slot.Mode != a.Mode) throw new ApiException(409, "That slot is not available");
            await ApptCore.LockAsync(c, tx, ApptCore.SlotLock(a.TenantId, a.DoctorId, a.ClinicId, slot.Start));
            if (await ApptCore.CountTakenAsync(c, tx, a.DoctorId, a.ClinicId, slot.Start) >= slot.Capacity) throw new ApiException(409, "That slot is not available");
            try
            {
                if (await c.ExecuteAsync("UPDATE appt.Appointment SET SlotStart = @start, SlotDate = @date, SlotTime = @time, Reminders = '', UpdatedAt = SYSUTCDATETIME() WHERE AppointmentId = @aid AND Status = 'BOOKED' AND SlotStart = @old",
                    new { start = slot.Start, date = d.ToDateTime(TimeOnly.MinValue), time = b.Time, aid, old = a.SlotStart }, tx) == 0) throw new ApiException(409, "Appointment was just changed. Please refresh.");
            }
            catch (SqlException e) when (e.Number is 2601 or 2627) { throw new ApiException(409, "This patient already has an appointment at that time"); }
            await c.AuditAsync(me, "appointment.reschedule", "Appointment", aid, new { from = a.SlotStart }, tx);
            await ApptCore.OfferFreedAsync(c, tx, a.TenantId, a.DoctorId, a.ClinicId, a.SlotDate, a.SlotTime, a.SlotStart);
            if (a.Mobile is not null) await c.NotifyAsync(a.TenantId, "SMS", a.Mobile, "appointment.moved", new { when = $"{b.Date} {b.Time}" }, tx: tx);
            await tx.CommitAsync();
            return Results.Ok(ApptCore.View((await ApptCore.LoadAsync(c, aid))!));
        });

        // ---- Check-in: window -60 to +15 minutes of the slot; later arrivals become walk-ins unless staff override. The ticket is issued in the same transaction as the status change. ----
        app.MapPost("/api/appointments/{id}/checkin", async (HttpContext ctx, string id, CheckInIn? b, Db db) =>
        {
            var me = ctx.Need(CheckInRoles); var aid = ApptCore.ParseId(id, "Appointment"); b ??= new(null, null, null);
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var a = await ApptCore.LoadAsync(c, aid, tx, true) ?? throw new ApiException(404, "Appointment not found");   // the row lock makes two simultaneous check-ins take turns
            if (me.Role == "PATIENT" && a.UserId != me.UserId) throw new ApiException(404, "Appointment not found");
            if (me.Role == "SECRETARY" && !await Perms.SecretaryCanAsync(c, me, a.DoctorId, "checkIn", tx)) throw new ApiException(403, "You are not allowed to check in this doctor's patients");
            if (a.Status == "CHECKED_IN")
            {
                await tx.CommitAsync(); var v0 = ApptCore.View(a); v0["ticket"] = a.TicketId is null ? null : await TicketViews.GetAsync(c, a.TicketId.Value, true); return Results.Ok(v0);
            }
            if (a.Status != "BOOKED") throw new ApiException(409, $"Appointment is {ApptCore.Pretty(a.Status)}");
            if (a.Mode == "ONLINE") throw new ApiException(400, "Online visits join through the video waiting room");
            var s = await ApptCore.SettingsAsync(c, a.TenantId, tx);
            var diff = (DateTime.UtcNow - a.SlotStart).TotalMinutes; var asWalkIn = false;
            if (diff < -s.CheckInBeforeMin) throw new ApiException(409, $"Check-in opens {s.CheckInBeforeMin} minutes before your time");
            if (diff > s.CheckInAfterMin)
            {
                if (me.Role == "PATIENT") throw new ApiException(409, "Your slot has passed. Please see the front desk; you may be added as a walk-in.");
                if (b.Override != true && b.AsWalkIn != true) throw new ApiException(409, "Late arrival: check in as walk-in (asWalkIn) or override");
                asWalkIn = b.AsWalkIn == true && b.Override != true;
            }
            var sess = await c.QueryFirstOrDefaultAsync<SessRow>("SELECT TOP 1 SessionId, ServiceId FROM clinic.ProviderSession WHERE DoctorId = @d AND ClinicId = @cl AND SessionDate = @date AND Status = 'OPEN' ORDER BY SessionId",
                new { d = a.DoctorId, cl = a.ClinicId, date = a.SlotDate }, tx) ?? throw new ApiException(409, "The doctor has not opened the clinic yet. Please wait.");
            if (b.GeofenceOk == false) throw new ApiException(403, "Please check in when you are at the clinic");
            var prefix = await c.ExecuteScalarAsync<string?>("SELECT QueuePrefix FROM clinic.Doctor WHERE DoctorId = @d", new { d = a.DoctorId }, tx);
            var t = await c.QuerySingleAsync("q.usp_IssueTicket", new { ServiceId = sess.ServiceId, Channel = me.Role == "PATIENT" ? "APP" : "DESK", PatientName = a.PatientName, a.Mobile, AppointmentSlot = asWalkIn ? (DateTime?)null : a.SlotStart,
                ProviderSessionId = sess.SessionId, PrefixOverride = prefix, a.PatientId, AppointmentId = aid }, tx, commandType: System.Data.CommandType.StoredProcedure);
            long ticketId = t.TicketId;
            await c.ExecuteAsync("UPDATE appt.Appointment SET Status = 'CHECKED_IN', TicketId = @ticketId, WalkInConversion = @asWalkIn, CheckedInAt = SYSUTCDATETIME(), UpdatedAt = SYSUTCDATETIME() WHERE AppointmentId = @aid AND Status = 'BOOKED'", new { ticketId, asWalkIn, aid }, tx);
            await c.AuditAsync(me, "appointment.checkin", "Appointment", aid, new { asWalkIn, ticketId }, tx);
            await tx.CommitAsync();
            var v = ApptCore.View((await ApptCore.LoadAsync(c, aid))!); v["ticket"] = await TicketViews.GetAsync(c, ticketId, true);
            return Results.Ok(v);
        });

        // ---- Waitlist ----
        app.MapPost("/api/waitlist", async (HttpContext ctx, WaitIn b, Db db) =>
        {
            var me = ctx.Need(ApptCore.BookRoles);
            Need(b.ProviderId, "providerId"); Need(b.ClinicId, "clinicId"); Need(b.Date, "date"); CheckLengths(b.PatientName, b.Mobile, null);
            if (!ApptCore.ValidDate(b.Date, out var d)) throw new ApiException(400, "Date must be YYYY-MM-DD");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.Doctor WHERE DoctorId = @p AND IsActive = 1", new { p = b.ProviderId }, tx) == 0) throw new ApiException(404, "Doctor not found");
            if (!await Perms.SecretaryCanAsync(c, me, b.ProviderId!.Value, "book", tx)) throw new ApiException(403, "You are not assigned to this doctor");
            if (me.Role == "PATIENT" && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM appt.Waitlist WHERE UserId = @u AND DoctorId = @p AND WantedDate = @d AND Status IN ('WAITING','OFFERED')", new { u = me.UserId, p = b.ProviderId, d = d.ToDateTime(TimeOnly.MinValue) }, tx) > 0)
                throw new ApiException(409, "You are already on this waitlist");
            var s = await ApptCore.SettingsAsync(c, me.TenantId, tx);
            if ((await ApptCore.SlotsAsync(c, tx, s, b.ProviderId.Value, b.ClinicId!.Value, d)).Any(x => x.Available)) throw new ApiException(409, "There are still free slots on that day. Book one instead.");
            var name = string.IsNullOrWhiteSpace(b.PatientName) ? me.Name : b.PatientName.Trim(); var mobile = string.IsNullOrWhiteSpace(b.Mobile) ? null : Users.NormMobile(b.Mobile);
            int wid; DateTime created;
            try
            {
                var r = await c.QuerySingleAsync("INSERT appt.Waitlist (TenantId, DoctorId, ClinicId, WantedDate, UserId, Mobile, Name) OUTPUT INSERTED.WaitId, INSERTED.CreatedAt VALUES (@t, @p, @cl, @d, @u, @mobile, @name)",
                    new { t = me.TenantId, p = b.ProviderId, cl = b.ClinicId, d = d.ToDateTime(TimeOnly.MinValue), u = me.Role == "PATIENT" ? me.UserId : (int?)null, mobile, name }, tx);
                wid = r.WaitId; created = r.CreatedAt;
            }
            catch (SqlException e) when (e.Number is 2601 or 2627) { throw new ApiException(409, "You are already on this waitlist"); }
            await c.AuditAsync(me, "waitlist.join", "Waitlist", wid, new { providerId = b.ProviderId, date = b.Date }, tx);
            await tx.CommitAsync();
            return Results.Created($"/api/waitlist/{wid}", new Dictionary<string, object?> { ["id"] = wid.ToString(), ["providerId"] = b.ProviderId.ToString(), ["clinicId"] = b.ClinicId.ToString(), ["date"] = b.Date, ["userId"] = me.Role == "PATIENT" ? me.UserId.ToString() : null,
                ["mobile"] = mobile, ["name"] = name, ["status"] = "WAITING", ["createdAt"] = created });
        });
        app.MapPost("/api/waitlist/{id}/accept", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(["PATIENT"]); var wid = ApptCore.ParseId(id, "Waitlist entry");
            await using var c = await db.OpenAsync(me.TenantId);
            var w = await c.QueryFirstOrDefaultAsync<WaitRow>("SELECT WaitId, UserId, Status, OfferTime, OfferExpiresAt, DoctorId, ClinicId, CONVERT(VARCHAR(10), WantedDate, 23) AS WantedDate FROM appt.Waitlist WHERE WaitId = @wid", new { wid });
            if (w is null || w.UserId != me.UserId || w.Status != "OFFERED") throw new ApiException(404, "No offer found");
            if (w.OfferExpiresAt < DateTime.UtcNow)
            {
                await c.ExecuteAsync("UPDATE appt.Waitlist SET Status = 'EXPIRED' WHERE WaitId = @wid AND Status = 'OFFERED'", new { wid });
                throw new ApiException(410, "The offer has expired");
            }
            await using var tx = await c.BeginTransactionAsync();
            // claim the offer first: two taps on "accept" cannot both book
            if (await c.ExecuteAsync("UPDATE appt.Waitlist SET Status = 'BOOKED' WHERE WaitId = @wid AND UserId = @u AND Status = 'OFFERED' AND OfferExpiresAt >= SYSUTCDATETIME()", new { wid, u = me.UserId }, tx) == 0) throw new ApiException(404, "No offer found");
            var a = await BookAsync(c, tx, me, w.DoctorId, w.ClinicId, w.WantedDate, w.OfferTime!, null, null, null, null, null);
            await c.AuditAsync(me, "waitlist.accept", "Waitlist", wid, new { appointmentId = a.AppointmentId }, tx);
            await tx.CommitAsync();
            return Results.Created($"/api/appointments/{a.AppointmentId}", ApptCore.View(a));
        });

        // ---- Jobs and settings ----
        app.MapPost("/api/jobs/run", async (HttpContext ctx, ApptJobs jobs) =>
        {
            var me = ctx.Need(Roles.Admin); return Results.Ok(await jobs.RunAsync(me.TenantId));
        });
        app.MapGet("/api/settings/booking", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(Roles.Staff); await using var c = await db.OpenAsync(me.TenantId);
            return Results.Ok((await ApptCore.SettingsAsync(c, me.TenantId)).ToJson());
        });
        app.MapPut("/api/settings/booking", async (HttpContext ctx, Dictionary<string, JsonElement>? body, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); body ??= [];
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM org.Tenant WITH (UPDLOCK, ROWLOCK) WHERE TenantId = @t", new { t = me.TenantId }, tx);   // two admins saving at once take turns
            var n = await ApptCore.SettingsAsync(c, me.TenantId, tx);
            int Int(string k, int cur)
            {
                if (!body.TryGetValue(k, out var v)) return cur;
                if (v.ValueKind == JsonValueKind.Number && v.TryGetDecimal(out var dec) && dec == Math.Truncate(dec) && dec >= 0 && dec <= 100000) return (int)dec;
                throw new ApiException(400, $"{k} must be a whole number of 0 or more");
            }
            n.CancelHoursFree = Int("cancelHoursFree", n.CancelHoursFree); n.MinLeadMinutes = Int("minLeadMinutes", n.MinLeadMinutes); n.MaxDaysAhead = Int("maxDaysAhead", n.MaxDaysAhead);
            n.CheckInBeforeMin = Int("checkInBeforeMin", n.CheckInBeforeMin); n.CheckInAfterMin = Int("checkInAfterMin", n.CheckInAfterMin); n.NoShowStrikes = Int("noShowStrikes", n.NoShowStrikes);
            n.NoShowWindowDays = Int("noShowWindowDays", n.NoShowWindowDays); n.HoldMinutes = Int("holdMinutes", n.HoldMinutes); n.OfferMinutes = Int("offerMinutes", n.OfferMinutes);
            if (body.TryGetValue("noShowAction", out var act)) n.NoShowAction = act.ValueKind == JsonValueKind.String ? act.GetString()! : "";
            if (n.NoShowAction is not ("DESK_ONLY" or "NONE")) throw new ApiException(400, "noShowAction must be DESK_ONLY or NONE");
            await c.ExecuteAsync(@"MERGE appt.BookingSetting WITH (HOLDLOCK) AS t USING (SELECT @t AS TenantId) s ON t.TenantId = s.TenantId
                WHEN MATCHED THEN UPDATE SET CancelHoursFree = @CancelHoursFree, MinLeadMinutes = @MinLeadMinutes, MaxDaysAhead = @MaxDaysAhead, CheckInBeforeMin = @CheckInBeforeMin, CheckInAfterMin = @CheckInAfterMin, NoShowStrikes = @NoShowStrikes,
                  NoShowWindowDays = @NoShowWindowDays, NoShowAction = @NoShowAction, HoldMinutes = @HoldMinutes, OfferMinutes = @OfferMinutes
                WHEN NOT MATCHED THEN INSERT (TenantId, CancelHoursFree, MinLeadMinutes, MaxDaysAhead, CheckInBeforeMin, CheckInAfterMin, NoShowStrikes, NoShowWindowDays, NoShowAction, HoldMinutes, OfferMinutes)
                  VALUES (@t, @CancelHoursFree, @MinLeadMinutes, @MaxDaysAhead, @CheckInBeforeMin, @CheckInAfterMin, @NoShowStrikes, @NoShowWindowDays, @NoShowAction, @HoldMinutes, @OfferMinutes);",
                new { t = me.TenantId, n.CancelHoursFree, n.MinLeadMinutes, n.MaxDaysAhead, n.CheckInBeforeMin, n.CheckInAfterMin, n.NoShowStrikes, n.NoShowWindowDays, n.NoShowAction, n.HoldMinutes, n.OfferMinutes }, tx);
            await c.AuditAsync(me, "settings.booking", "BookingSetting", me.TenantId, n.ToJson(), tx);
            await tx.CommitAsync();
            return Results.Ok(n.ToJson());
        });
    }
}
