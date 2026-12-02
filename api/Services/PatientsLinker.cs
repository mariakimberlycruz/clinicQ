using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

/// Automatic account linking: a patient who signs up by OTP is linked to existing records with the same mobile AND birthdate AND last name.
/// Without the extra proof nothing is revealed except how many records are waiting. `c` must be a platform (cross-tenant) connection, as AuthModule opens it.
public static class PatientsLinker
{
    sealed class Cand { public int PatientId { get; set; } public int TenantId { get; set; } }

    public static async Task<(int Linked, int Pending)> LinkAsync(SqlConnection c, int userId, string? mobile, string? birthdate, string? lastName)
    {
        mobile = Users.NormMobile(mobile);
        var cands = (await c.QueryAsync<Cand>("SELECT PatientId, TenantId FROM pat.Patient WHERE Mobile = @mobile AND UserId IS NULL", new { mobile })).ToList();
        if (cands.Count == 0) return (0, 0);
        if (string.IsNullOrWhiteSpace(birthdate) || string.IsNullOrWhiteSpace(lastName) || !DateOnly.TryParseExact(birthdate, "yyyy-MM-dd", out var bd)) return (0, cands.Count);   // never reveal records without the extra proof
        await using var tx = await c.BeginTransactionAsync();
        // One conditional UPDATE: a record can only ever be taken by one account, however many requests race.
        var hit = (await c.QueryAsync<Cand>(@"UPDATE pat.Patient SET UserId = @userId OUTPUT INSERTED.PatientId, INSERTED.TenantId
            WHERE Mobile = @mobile AND UserId IS NULL AND Birthdate = @bd AND LTRIM(RTRIM(LastName)) = @ln COLLATE Latin1_General_CI_AS",
            new { userId, mobile, bd = bd.ToDateTime(TimeOnly.MinValue), ln = lastName.Trim() }, tx)).ToList();
        foreach (var h in hit) await c.AuditAsync(new Caller(userId, "PATIENT", h.TenantId, ""), "patient.link", "Patient", h.PatientId, new { how = "auto" }, tx);
        await tx.CommitAsync();
        return (hit.Count, Math.Max(cands.Count - hit.Count, 0));
    }
}
