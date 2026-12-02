using System.Data;
using System.Data.Common;
using System.Text.Json;
using System.Text.RegularExpressions;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

/// Booking settings of one tenant (Node's field names). A tenant without a row uses these defaults.
public sealed class ApptSettings
{
    public int CancelHoursFree { get; set; } = 2; public int MinLeadMinutes { get; set; } = 30; public int MaxDaysAhead { get; set; } = 60;
    public int CheckInBeforeMin { get; set; } = 60; public int CheckInAfterMin { get; set; } = 15; public int NoShowStrikes { get; set; } = 3; public int NoShowWindowDays { get; set; } = 90;
    public string NoShowAction { get; set; } = "DESK_ONLY"; public int HoldMinutes { get; set; } = 15; public int OfferMinutes { get; set; } = 15;

    public Dictionary<string, object?> ToJson() => new()
    {
        ["cancelHoursFree"] = CancelHoursFree, ["minLeadMinutes"] = MinLeadMinutes, ["maxDaysAhead"] = MaxDaysAhead, ["checkInBeforeMin"] = CheckInBeforeMin, ["checkInAfterMin"] = CheckInAfterMin,
        ["noShowStrikes"] = NoShowStrikes, ["noShowWindowDays"] = NoShowWindowDays, ["noShowAction"] = NoShowAction, ["holdMinutes"] = HoldMinutes, ["offerMinutes"] = OfferMinutes,
    };
}

public sealed class ApptRow
{
    public int AppointmentId { get; set; } public int TenantId { get; set; } public int DoctorId { get; set; } public int ClinicId { get; set; } public DateTime SlotStart { get; set; }
    public string SlotDate { get; set; } = ""; public string SlotTime { get; set; } = ""; public string Mode { get; set; } = ""; public string Status { get; set; } = "";
    public int? UserId { get; set; } public int? PatientId { get; set; } public string? PatientName { get; set; } public string? Mobile { get; set; } public string Note { get; set; } = "";
    public long FeeCentavos { get; set; } public DateTime? HoldUntil { get; set; } public long? TicketId { get; set; } public string Reminders { get; set; } = ""; public DateTime CreatedAt { get; set; } public int? CreatedBy { get; set; }
    public string? Refund { get; set; } public bool NeedsRefund { get; set; } public DateTime? CancelledAt { get; set; } public DateTime? CheckedInAt { get; set; } public bool WalkInConversion { get; set; } public string? CheckoutId { get; set; }
}

public sealed class ApptSlot
{
    public string Time { get; set; } = ""; public DateTime Start { get; set; } public int Capacity { get; set; } public int Taken { get; set; } public bool Available { get; set; } public string Mode { get; set; } = ""; public int ScheduleId { get; set; }
    public bool Cancelled { get; set; }
}

/// Shared appointment logic: row loading, JSON view, slots (from clinic.Schedule, branch-local time converted with SQL AT TIME ZONE), the per-slot application lock, the waitlist offer.
public static class ApptCore
{
    public const string Live = "('PENDING_PAYMENT','BOOKED','CHECKED_IN')";
    public static readonly string[] BookRoles = ["PATIENT", "SECRETARY", .. Roles.Admin];

    public static string Pretty(string status) => status.ToLowerInvariant().Replace('_', ' ');
    public static bool ValidDate(string? d, out DateOnly date) { date = default; return d is not null && Regex.IsMatch(d, @"^\d{4}-\d{2}-\d{2}$") && DateOnly.TryParseExact(d, "yyyy-MM-dd", out date); }
    public static bool ValidTime(string? t) => t is not null && Regex.IsMatch(t, @"^([01]\d|2[0-3]):[0-5]\d$");
    public static int ParseId(string? s, string what) => int.TryParse(s, out var id) && id > 0 ? id : throw new ApiException(404, $"{what} not found");

    public static async Task<ApptSettings> SettingsAsync(SqlConnection c, int tenantId, DbTransaction? tx = null) =>
        await c.QueryFirstOrDefaultAsync<ApptSettings>(@"SELECT CancelHoursFree, MinLeadMinutes, MaxDaysAhead, CheckInBeforeMin, CheckInAfterMin, NoShowStrikes, NoShowWindowDays, NoShowAction, HoldMinutes, OfferMinutes
            FROM appt.BookingSetting WHERE TenantId = @tenantId", new { tenantId }, tx) ?? new ApptSettings();

    public const string RowSql = @"SELECT a.AppointmentId, a.TenantId, a.DoctorId, a.ClinicId, a.SlotStart, CONVERT(VARCHAR(10), a.SlotDate, 23) AS SlotDate, a.SlotTime, a.Mode, a.Status, a.UserId, a.PatientId, a.PatientName, a.Mobile, a.Note,
        a.FeeCentavos, a.HoldUntil, a.TicketId, a.Reminders, a.CreatedAt, a.CreatedBy, a.Refund, a.NeedsRefund, a.CancelledAt, a.CheckedInAt, a.WalkInConversion, a.CheckoutId FROM appt.Appointment a";

    public static Task<ApptRow?> LoadAsync(SqlConnection c, int id, DbTransaction? tx = null, bool forUpdate = false) =>
        c.QueryFirstOrDefaultAsync<ApptRow>(RowSql.Replace("FROM appt.Appointment a", $"FROM appt.Appointment a {(forUpdate ? "WITH (UPDLOCK, ROWLOCK)" : "")}") + " WHERE a.AppointmentId = @id", new { id }, tx);

    public static Dictionary<string, object?> View(ApptRow a) => new()
    {
        ["id"] = a.AppointmentId.ToString(), ["providerId"] = a.DoctorId.ToString(), ["clinicId"] = a.ClinicId.ToString(), ["start"] = a.SlotStart, ["date"] = a.SlotDate, ["time"] = a.SlotTime, ["mode"] = a.Mode,
        ["userId"] = a.UserId?.ToString(), ["patientId"] = a.PatientId?.ToString(), ["patientName"] = a.PatientName, ["mobile"] = a.Mobile, ["note"] = a.Note, ["fee"] = a.FeeCentavos / 100m, ["status"] = a.Status,
        ["holdUntil"] = a.HoldUntil, ["ticketId"] = a.TicketId, ["reminders"] = a.Reminders.Length == 0 ? Array.Empty<string>() : a.Reminders.Split(','), ["createdAt"] = a.CreatedAt, ["refund"] = a.Refund,
        ["cancelledAt"] = a.CancelledAt, ["checkedInAt"] = a.CheckedInAt, ["walkInConversion"] = a.WalkInConversion,
    };

    /// Takes a transaction-scoped exclusive lock on a name (released at commit/rollback). Two requests for the same name take turns.
    public static async Task LockAsync(SqlConnection c, DbTransaction tx, string resource)
    {
        var p = new DynamicParameters(); p.Add("Resource", resource); p.Add("LockMode", "Exclusive"); p.Add("LockOwner", "Transaction"); p.Add("LockTimeout", 15000); p.Add("ret", dbType: DbType.Int32, direction: ParameterDirection.ReturnValue);
        await c.ExecuteAsync("sp_getapplock", p, tx, commandType: CommandType.StoredProcedure);
        if (p.Get<int>("ret") < 0) throw new ApiException(503, "The system is busy. Please try again.");
    }
    public static string SlotLock(int tenantId, int doctorId, int clinicId, DateTime startUtc) => $"cq:slot:{tenantId}:{doctorId}:{clinicId}:{startUtc:yyyyMMddHHmm}";

    sealed class SchedRow { public int ScheduleId { get; set; } public string StartT { get; set; } = ""; public string EndT { get; set; } = ""; public int SlotMinutes { get; set; } public int Capacity { get; set; } public string Mode { get; set; } = ""; }
    sealed class ConvRow { public DateTime L { get; set; } public DateTime U { get; set; } }
    static int Mins(string hm) => int.Parse(hm[..2]) * 60 + int.Parse(hm[3..5]);
    static string Hm(int m) => $"{m / 60:00}:{m % 60:00}";

    /// The slots of one doctor at one clinic on one (branch-local) date, with how many are taken. Branch-local to UTC uses SQL AT TIME ZONE with the branch's TimeZoneId.
    public static async Task<List<ApptSlot>> SlotsAsync(SqlConnection c, DbTransaction? tx, ApptSettings s, int doctorId, int clinicId, DateOnly date)
    {
        var tz = await c.ExecuteScalarAsync<string?>("SELECT b.TimeZoneId FROM clinic.Clinic cl JOIN org.Branch b ON b.BranchId = cl.BranchId WHERE cl.ClinicId = @clinicId", new { clinicId }, tx);
        if (tz is null) return [];
        var scheds = (await c.QueryAsync<SchedRow>(@"SELECT s.ScheduleId, CONVERT(VARCHAR(5), s.StartTime, 108) AS StartT, CONVERT(VARCHAR(5), s.EndTime, 108) AS EndT, s.SlotMinutes, s.Capacity, s.Mode
            FROM clinic.Schedule s JOIN clinic.Doctor d ON d.DoctorId = s.DoctorId WHERE s.DoctorId = @doctorId AND s.ClinicId = @clinicId AND s.Weekday = @w ORDER BY s.StartTime", new { doctorId, clinicId, w = (int)date.DayOfWeek }, tx)).ToList();
        var list = new List<(SchedRow S, string Hm)>();
        foreach (var sc in scheds) for (var m = Mins(sc.StartT); m + sc.SlotMinutes <= Mins(sc.EndT); m += sc.SlotMinutes) list.Add((sc, Hm(m)));
        if (list.Count == 0) return [];
        var json = JsonSerializer.Serialize(list.Select(x => $"{date:yyyy-MM-dd}T{x.Hm}:00"));
        var conv = (await c.QueryAsync<ConvRow>("SELECT CAST(j.value AS DATETIME2(0)) AS L, CAST(CAST(j.value AS DATETIME2(0)) AT TIME ZONE @tz AT TIME ZONE 'UTC' AS DATETIME2(0)) AS U FROM OPENJSON(@json) j ORDER BY CAST(j.[key] AS INT)", new { tz, json }, tx)).ToList();
        var min = conv.Min(x => x.U); var max = conv.Max(x => x.U);
        var taken = (await c.QueryAsync<(DateTime Start, int N)>($"SELECT SlotStart, COUNT(*) FROM appt.Appointment WHERE DoctorId = @doctorId AND ClinicId = @clinicId AND SlotStart BETWEEN @min AND @max AND Status IN {Live} GROUP BY SlotStart", new { doctorId, clinicId, min, max }, tx)).ToDictionary(x => x.Start, x => x.N);
        var cancelled = await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.ProviderSession WHERE DoctorId = @doctorId AND ClinicId = @clinicId AND SessionDate = @d AND Status = 'CANCELLED'", new { doctorId, clinicId, d = date.ToDateTime(TimeOnly.MinValue) }, tx) > 0;
        var now = DateTime.UtcNow; var lead = now.AddMinutes(s.MinLeadMinutes);
        var res = new List<ApptSlot>();
        for (var i = 0; i < list.Count; i++)
        {
            var start = conv[i].U; var t = taken.TryGetValue(start, out var n) ? n : 0;
            res.Add(new ApptSlot { Time = list[i].Hm, Start = start, Capacity = list[i].S.Capacity, Taken = t, Mode = list[i].S.Mode, ScheduleId = list[i].S.ScheduleId, Cancelled = cancelled, Available = !cancelled && t < list[i].S.Capacity && start >= lead });
        }
        return res;
    }

    public static async Task<int> CountTakenAsync(SqlConnection c, DbTransaction tx, int doctorId, int clinicId, DateTime start) =>
        await c.ExecuteScalarAsync<int>($"SELECT COUNT(*) FROM appt.Appointment WHERE DoctorId = @doctorId AND ClinicId = @clinicId AND SlotStart = @start AND Status IN {Live}", new { doctorId, clinicId, start }, tx);

    public static Task<int> StrikesAsync(SqlConnection c, int userId, ApptSettings s, DbTransaction? tx = null) =>
        c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM appt.Appointment WHERE UserId = @userId AND Status = 'NO_SHOW' AND SlotStart > DATEADD(DAY, -@days, SYSUTCDATETIME())", new { userId, days = s.NoShowWindowDays }, tx);

    /// A slot was freed: the first person waiting for that doctor and day gets it (first come first served). The claim is one atomic UPDATE, so two cancellations at once never offer
    /// the same waiting person twice and one freed slot never goes to two people. Call inside the transaction that freed the slot.
    sealed class WaitRow { public int WaitId { get; set; } public int? UserId { get; set; } public string? Mobile { get; set; } }
    public static async Task OfferFreedAsync(SqlConnection c, DbTransaction tx, int tenantId, int doctorId, int clinicId, string date, string time, DateTime slotStart)
    {
        var s = await SettingsAsync(c, tenantId, tx);
        var w = await c.QueryFirstOrDefaultAsync<WaitRow>(@";WITH nxt AS (SELECT TOP (1) * FROM appt.Waitlist WITH (UPDLOCK, READPAST, ROWLOCK)
              WHERE TenantId = @tenantId AND Status = 'WAITING' AND DoctorId = @doctorId AND ClinicId = @clinicId AND WantedDate = @date ORDER BY CreatedAt, WaitId)
            UPDATE nxt SET Status = 'OFFERED', OfferTime = @time, OfferedSlot = @slotStart, OfferExpiresAt = DATEADD(MINUTE, @mins, SYSUTCDATETIME())
            OUTPUT inserted.WaitId, inserted.UserId, inserted.Mobile", new { tenantId, doctorId, clinicId, date, time, slotStart, mins = s.OfferMinutes }, tx);
        if (w is null) return;
        var to = w.UserId is not null ? w.UserId.ToString() : w.Mobile;
        if (!string.IsNullOrEmpty(to)) await c.NotifyAsync(tenantId, w.UserId is not null ? "PUSH" : "SMS", to, "waitlist.offer", new { when = $"{date} {time}", minutes = s.OfferMinutes }, tx: tx);
        await c.AuditAsync(null, "waitlist.offer", "Waitlist", w.WaitId, new { date, time }, tx, tenantId);
    }
}

/// Background steps that run every minute across all tenants and on demand for one tenant (POST /api/jobs/run).
/// Every step is one atomic UPDATE ... OUTPUT that claims its rows, and the messages and audit rows are written in the same transaction, so two API instances
/// running at the same time never send a reminder twice or expire a hold twice.
public sealed class ApptJobs(Db db, OnlineGateway gateway, IConfiguration cfg, ILogger<ApptJobs> log)
{
    sealed class HoldRow { public int AppointmentId { get; set; } public int TenantId { get; set; } public int DoctorId { get; set; } public int ClinicId { get; set; } public string SlotDate { get; set; } = ""; public string SlotTime { get; set; } = ""; public DateTime SlotStart { get; set; } }
    sealed class RemRow { public int AppointmentId { get; set; } public int TenantId { get; set; } public string? Mobile { get; set; } public string SlotDate { get; set; } = ""; public string SlotTime { get; set; } = ""; }

    public async Task<Dictionary<string, int>> RunAsync(int? tenantId)
    {
        var r = new Dictionary<string, int> { ["reminders"] = 0, ["noShows"] = 0, ["expiredHolds"] = 0, ["expiredOffers"] = 0, ["onlineNoShows"] = 0, ["refundsRetried"] = 0, ["lateRefunded"] = 0 };
        await using var c = await db.OpenPlatformAsync();

        // 1. payment holds that ran out: the slot is released and the waitlist gets it
        await using (var tx = await c.BeginTransactionAsync())
        {
            var rows = (await c.QueryAsync<HoldRow>(@"UPDATE appt.Appointment SET Status = 'EXPIRED', UpdatedAt = SYSUTCDATETIME()
                OUTPUT inserted.AppointmentId, inserted.TenantId, inserted.DoctorId, inserted.ClinicId, CONVERT(VARCHAR(10), inserted.SlotDate, 23) AS SlotDate, inserted.SlotTime, inserted.SlotStart
                WHERE Status = 'PENDING_PAYMENT' AND HoldUntil < SYSUTCDATETIME() AND (@t IS NULL OR TenantId = @t)", new { t = tenantId }, tx)).ToList();
            foreach (var a in rows)
            {
                await c.AuditAsync(null, "appointment.expire", "Appointment", a.AppointmentId, new { reason = "payment hold ended" }, tx, a.TenantId);
                await ApptCore.OfferFreedAsync(c, tx, a.TenantId, a.DoctorId, a.ClinicId, a.SlotDate, a.SlotTime, a.SlotStart);
            }
            await tx.CommitAsync(); r["expiredHolds"] = rows.Count;
        }

        // 2. reminders: 24 hours before (not when that is under 2 hours away, the 1 hour one covers it) and 1 hour before; each is recorded on the row in the same statement that claims it
        foreach (var (key, lim, minSecs) in new[] { ("24h", 24, 7200), ("1h", 1, 1) })
        {
            await using var tx = await c.BeginTransactionAsync();
            var rows = (await c.QueryAsync<RemRow>(@"UPDATE appt.Appointment SET Reminders = CASE WHEN Reminders = '' THEN @key ELSE Reminders + ',' + @key END, UpdatedAt = SYSUTCDATETIME()
                OUTPUT inserted.AppointmentId, inserted.TenantId, inserted.Mobile, CONVERT(VARCHAR(10), inserted.SlotDate, 23) AS SlotDate, inserted.SlotTime
                WHERE Status = 'BOOKED' AND Mobile IS NOT NULL AND (@t IS NULL OR TenantId = @t) AND DATEDIFF(SECOND, SYSUTCDATETIME(), SlotStart) >= @minSecs AND DATEDIFF(SECOND, SYSUTCDATETIME(), SlotStart) <= @maxSecs
                  AND (',' + Reminders + ',') NOT LIKE '%,' + @key + ',%'", new { key, minSecs, maxSecs = lim * 3600, t = tenantId }, tx)).ToList();
            foreach (var a in rows) await c.NotifyAsync(a.TenantId, "SMS", a.Mobile, "appointment.reminder", new { when = $"{a.SlotDate} {a.SlotTime}", @in = key }, tx: tx);
            await tx.CommitAsync(); r["reminders"] += rows.Count;
        }

        // 3. no-shows: in person, never checked in, more than the late-check-in limit + 30 minutes after the slot (online visits: 75 minutes after the start)
        foreach (var (mode, label) in new[] { ("IN_PERSON", "noShows"), ("ONLINE", "onlineNoShows") })
        {
            await using var tx = await c.BeginTransactionAsync();
            var rows = (await c.QueryAsync<RemRow>(@"UPDATE a SET Status = 'NO_SHOW', UpdatedAt = SYSUTCDATETIME()
                OUTPUT inserted.AppointmentId, inserted.TenantId, inserted.Mobile, CONVERT(VARCHAR(10), inserted.SlotDate, 23) AS SlotDate, inserted.SlotTime
                FROM appt.Appointment a LEFT JOIN appt.BookingSetting s ON s.TenantId = a.TenantId
                WHERE a.Status = 'BOOKED' AND a.Mode = @mode AND (@t IS NULL OR a.TenantId = @t)
                  AND DATEDIFF(SECOND, a.SlotStart, SYSUTCDATETIME()) > CASE WHEN @mode = 'ONLINE' THEN 75 ELSE COALESCE(s.CheckInAfterMin, 15) + 30 END * 60", new { mode, t = tenantId }, tx)).ToList();
            foreach (var a in rows) await c.AuditAsync(null, "appointment.noshow", "Appointment", a.AppointmentId, new { mode }, tx, a.TenantId);
            await tx.CommitAsync(); r[label] = rows.Count;
        }

        // 4. waitlist offers nobody took
        await using (var tx = await c.BeginTransactionAsync())
        {
            var rows = (await c.QueryAsync<(int WaitId, int TenantId)>("UPDATE appt.Waitlist SET Status = 'EXPIRED' OUTPUT inserted.WaitId, inserted.TenantId WHERE Status = 'OFFERED' AND OfferExpiresAt < SYSUTCDATETIME() AND (@t IS NULL OR TenantId = @t)", new { t = tenantId }, tx)).ToList();
            foreach (var w in rows) await c.AuditAsync(null, "waitlist.expire", "Waitlist", w.WaitId, null, tx, w.TenantId);
            await tx.CommitAsync(); r["expiredOffers"] = rows.Count;
        }

        // 5. refunds that failed earlier (cancelled paid bookings still marked PAID), and refunds that were claimed but never finished
        await c.ExecuteAsync("UPDATE tele.OnlinePayment SET Status = 'PAID', UpdatedAt = SYSUTCDATETIME() WHERE Status = 'REFUNDING' AND UpdatedAt < DATEADD(MINUTE, -10, SYSUTCDATETIME()) AND (@t IS NULL OR TenantId = @t)", new { t = tenantId });
        var pending = (await c.QueryAsync<string>(@"SELECT p.CheckoutId FROM tele.OnlinePayment p JOIN appt.Appointment a ON a.AppointmentId = p.AppointmentId
            WHERE p.Status = 'PAID' AND a.Status = 'CANCELLED' AND a.Refund = 'FULL' AND (@t IS NULL OR p.TenantId = @t)", new { t = tenantId })).ToList();
        foreach (var co in pending) if (await OnlineRefunds.RefundAsync(c, gateway, co, "Cancelled by patient", "payment.refund.retry", log)) r["refundsRetried"]++;

        // 6. payments that arrived after the booking was gone (hold expired, cancelled, or a second payment for one booking): the patient is owed the money back.
        //    On by default; Online:AutoRefundLate=false leaves them flagged for a person to refund.
        if (cfg.GetValue("Online:AutoRefundLate", true))
        {
            var late = (await c.QueryAsync<string>(@"SELECT p.CheckoutId FROM tele.OnlinePayment p JOIN appt.Appointment a ON a.AppointmentId = p.AppointmentId
                WHERE p.Status = 'LATE' AND a.NeedsRefund = 1 AND (@t IS NULL OR p.TenantId = @t)", new { t = tenantId })).ToList();
            foreach (var co in late) if (await OnlineRefunds.RefundAsync(c, gateway, co, "Payment arrived after the booking was released", "payment.refund.late", log)) r["lateRefunded"]++;
        }
        return r;
    }
}

/// Runs the appointment jobs once a minute for every tenant. Disable with Jobs:Enabled=false.
public sealed class ApptJobRunner(ApptJobs jobs, IConfiguration cfg, ILogger<ApptJobRunner> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        if (!cfg.GetValue("Jobs:Enabled", true)) return;
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
        try
        {
            do
            {
                try { await jobs.RunAsync(null); }
                catch (Exception ex) when (ex is not OperationCanceledException) { log.LogWarning(ex, "appointment jobs failed; will retry next minute"); }
            } while (await timer.WaitForNextTickAsync(ct));
        }
        catch (OperationCanceledException) { }
    }
}
