using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

/// What a secretary / doctor is allowed to do, and which room they may operate (mirrors the dev server's secretaryCan / canOperatePoint).
public static class Perms
{
    static readonly Dictionary<string, string> Col = new()
    {
        ["book"] = "CanBook", ["checkIn"] = "CanCheckIn", ["callNext"] = "CanCallNext", ["reschedule"] = "CanReschedule", ["uploads"] = "CanUploadRecords", ["billing"] = "CanCollectPayment",
    };

    /// Non-secretaries always pass. A secretary needs an assignment to that doctor with the permission switched on.
    public static async Task<bool> SecretaryCanAsync(SqlConnection c, Caller u, int doctorId, string perm, System.Data.Common.DbTransaction? tx = null) =>
        u.Role != "SECRETARY" || await c.ExecuteScalarAsync<int>($"SELECT COUNT(*) FROM clinic.SecretaryAssignment WHERE UserId = @u AND DoctorId = @d AND {Col[perm]} = 1", new { u = u.UserId, d = doctorId }, tx) > 0;

    public static async Task RequireSecretaryAsync(SqlConnection c, Caller u, int doctorId, string perm, string message, System.Data.Common.DbTransaction? tx = null)
    { if (!await SecretaryCanAsync(c, u, doctorId, perm, tx)) throw new ApiException(403, message); }

    /// Doctors: only the room of their own open session. Secretaries: only rooms of doctors they are assigned to (CanCallNext). Everyone else: any room.
    public static async Task<bool> CanOperatePointAsync(SqlConnection c, Caller u, int pointId)
    {
        if (u.Role is not ("DOCTOR" or "SECRETARY")) return true;
        var s = await c.QueryFirstOrDefaultAsync<SessionOwner>("SELECT ps.DoctorId, d.UserId FROM cfg.ServicePoint sp JOIN clinic.ProviderSession ps ON ps.SessionId = sp.SessionId JOIN clinic.Doctor d ON d.DoctorId = ps.DoctorId WHERE sp.ServicePointId = @id", new { id = pointId });
        if (s is null) return false;
        return u.Role == "DOCTOR" ? s.UserId == u.UserId : await SecretaryCanAsync(c, u, s.DoctorId, "callNext");
    }
    sealed record SessionOwner(int DoctorId, int? UserId);

    public static Task<int?> DoctorIdOfUserAsync(SqlConnection c, int userId, System.Data.Common.DbTransaction? tx = null) =>
        c.ExecuteScalarAsync<int?>("SELECT DoctorId FROM clinic.Doctor WHERE UserId = @userId AND IsActive = 1", new { userId }, tx);
}

public static class TicketViews
{
    sealed class Row
    {
        public long Id { get; set; } public string TicketNo { get; set; } = ""; public int ServiceId { get; set; } public string PriorityClass { get; set; } = ""; public string Status { get; set; } = ""; public string? PatientName { get; set; }
        public string Channel { get; set; } = ""; public string? ServicePoint { get; set; } public int? ServicePointId { get; set; } public int? ProviderSessionId { get; set; } public int? PatientId { get; set; } public int? AppointmentId { get; set; }
        public DateTime CreatedAt { get; set; } public DateTime? CalledAt { get; set; } public int Position { get; set; } public int Ahead { get; set; } public int OpenRooms { get; set; } public double? AvgMinutes { get; set; } public int DefaultMinutes { get; set; }
    }

    /// The ticket as the queue screens see it, with position and a wait estimate. `full` adds patient fields: staff only.
    public static async Task<object?> GetAsync(SqlConnection c, long id, bool full)
    {
        var r = await c.QueryFirstOrDefaultAsync<Row>(@"
            SELECT t.TicketId AS Id, t.TicketNo, t.ServiceId, t.PriorityClassCode AS PriorityClass, t.Status, t.PatientName, t.Channel, sp.Name AS ServicePoint, t.ServicePointId, t.ProviderSessionId, t.PatientId, t.AppointmentId, t.CreatedAt, t.CalledAt,
              CASE WHEN t.Status = 'WAITING' THEN 1 + (SELECT COUNT(*) FROM q.Ticket o WHERE o.ServiceId = t.ServiceId AND o.Status = 'WAITING' AND o.CheckedIn = 1 AND (o.CreatedAt < t.CreatedAt OR (o.CreatedAt = t.CreatedAt AND o.TicketId < t.TicketId))) ELSE 0 END AS Position,
              (SELECT COUNT(*) FROM q.Ticket o WHERE o.ServiceId = t.ServiceId AND o.Status = 'WAITING' AND o.CheckedIn = 1 AND o.TicketId <> t.TicketId
                  AND (o.CreatedAt < t.CreatedAt OR (o.CreatedAt = t.CreatedAt AND o.TicketId < t.TicketId) OR (o.PriorityClassCode <> 'NONE' AND t.PriorityClassCode = 'NONE'))) AS Ahead,
              (SELECT COUNT(*) FROM cfg.ServicePointService x JOIN cfg.ServicePoint p ON p.ServicePointId = x.ServicePointId WHERE x.ServiceId = t.ServiceId AND p.Status <> 'CLOSED') AS OpenRooms,
              (SELECT AVG(m) FROM (SELECT TOP (20) CASE WHEN d.Mins < 0.5 THEN 0.5 ELSE d.Mins END AS m FROM (SELECT CAST(DATEDIFF(SECOND, COALESCE(h.StartedAt, h.CalledAt), h.EndedAt) AS FLOAT) / 60.0 AS Mins, h.EndedAt
                  FROM q.Ticket h WHERE h.ServiceId = t.ServiceId AND h.Status = 'DONE' AND h.EndedAt IS NOT NULL AND COALESCE(h.StartedAt, h.CalledAt) IS NOT NULL) d ORDER BY d.EndedAt DESC) z) AS AvgMinutes,
              s.DefaultMinutes
            FROM q.Ticket t JOIN cfg.Service s ON s.ServiceId = t.ServiceId LEFT JOIN cfg.ServicePoint sp ON sp.ServicePointId = t.ServicePointId WHERE t.TicketId = @id", new { id });
        if (r is null) return null;
        var eta = r.Status != "WAITING" ? 0 : (int)Math.Round((r.Ahead + 1) * (r.AvgMinutes ?? r.DefaultMinutes) / Math.Max(r.OpenRooms, 1), MidpointRounding.AwayFromZero);
        var o = new Dictionary<string, object?>
        {
            ["id"] = r.Id, ["ticketNo"] = r.TicketNo, ["serviceId"] = r.ServiceId, ["priorityClass"] = r.PriorityClass, ["status"] = r.Status, ["channel"] = r.Channel,
            ["servicePoint"] = r.ServicePoint, ["servicePointId"] = r.ServicePointId, ["createdAt"] = r.CreatedAt, ["calledAt"] = r.CalledAt, ["etaMinutes"] = eta, ["position"] = r.Position,
        };
        if (full) { o["patientName"] = r.PatientName; o["providerSessionId"] = r.ProviderSessionId?.ToString(); o["patientId"] = r.PatientId?.ToString(); o["appointmentId"] = r.AppointmentId?.ToString(); }
        return o;
    }
}
