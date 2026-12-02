using System.Collections.Concurrent;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

/// Supervisor approval for billing (manual discount, void, refund). Wraps Users.ApproveAsync and adds two protections:
///  * a wrong approver id takes as long as a wrong password (Users.ApproveAsync skips the password hash when the id does not exist, which would reveal which ids are admins);
///  * a cashier who keeps failing is stopped (5 failures in 5 minutes -> 429), so the approval prompt cannot be used to guess an admin's password.
public static class BillingApproval
{
    sealed class Fails { public int Count; public DateTime Since; }
    static readonly ConcurrentDictionary<string, Fails> Seen = new();
    const string Message = "Supervisor approval failed";

    public static async Task<int> RequireAsync(SqlConnection c, Caller by, int? approverUserId, string? approverPassword, System.Data.Common.DbTransaction tx)
    {
        var key = $"{by.TenantId}:{by.UserId}";
        if (Seen.TryGetValue(key, out var f))
            lock (f)
            {
                if (DateTime.UtcNow - f.Since > TimeSpan.FromMinutes(5)) { f.Count = 0; f.Since = DateTime.UtcNow; }
                else if (f.Count >= 5) throw new ApiException(429, "Too many failed approvals. Try again in a few minutes.");
            }
        try
        {
            var exists = approverUserId is not null && await c.ExecuteScalarAsync<int>(
                "SELECT COUNT(*) FROM sec.UserAccount WHERE UserId = @id AND TenantId = @t AND IsActive = 1 AND Role IN ('CLINIC_ADMIN','ORG_ADMIN','PLATFORM_ADMIN')", new { id = approverUserId, t = by.TenantId }, tx) > 0;
            if (!exists)
            {
                if (!string.IsNullOrEmpty(approverPassword)) PasswordHasher.Verify(approverPassword, null, null);   // same cost as a real check
                throw new ApiException(403, Message);
            }
            var id = await Users.ApproveAsync(c, by, approverUserId, approverPassword, tx);
            Seen.TryRemove(key, out _);
            return id;
        }
        catch (ApiException e) when (e.Message == Message)
        {
            var s = Seen.GetOrAdd(key, _ => new Fails { Since = DateTime.UtcNow });
            lock (s) { if (s.Count == 0) s.Since = DateTime.UtcNow; s.Count++; }
            throw;
        }
    }
}
