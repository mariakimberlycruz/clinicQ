using System.Collections.Concurrent;
using Dapper;

namespace ClinicQ.Api.Services;

/// Ends sign-in sessions on the spot (not after the 8-hour token life) when a user is deactivated, or changes or resets their password.
/// A token carries its issue time (iat); sec.UserAccount.TokensValidFrom says "nothing issued before this counts". Looked up at most every 5 seconds per user per API
/// instance, and forgotten immediately when this instance makes the change.
/// A user switched off only because their whole organisation was deactivated is passed through: the organisation check answers that request with its clearer 403.
public static class SessionGate
{
    sealed record Entry(bool Active, long ValidFromSecs, DateTime At);
    sealed class Row { public bool IsActive { get; set; } public long Secs { get; set; } public bool TenantOff { get; set; } }
    static readonly ConcurrentDictionary<int, Entry> Cache = new();
    public static void Forget(int userId) => Cache.TryRemove(userId, out _);

    public static async Task<bool> IsValidAsync(Db db, int userId, long iatSecs)
    {
        if (!Cache.TryGetValue(userId, out var e) || DateTime.UtcNow - e.At > TimeSpan.FromSeconds(5))
        {
            await using var c = await db.OpenPlatformAsync();
            var r = await c.QueryFirstOrDefaultAsync<Row>(@"SELECT a.IsActive, DATEDIFF_BIG(SECOND, '1970-01-01', a.TokensValidFrom) AS Secs,
                CAST(CASE WHEN EXISTS (SELECT 1 FROM org.Tenant t WHERE t.TenantId = a.TenantId AND t.IsActive = 0) THEN 1 ELSE 0 END AS BIT) AS TenantOff FROM sec.UserAccount a WHERE a.UserId = @userId", new { userId });
            e = r is null ? new Entry(false, 0, DateTime.UtcNow) : new Entry(r.IsActive || r.TenantOff, r.Secs, DateTime.UtcNow);   // a user that no longer exists has no valid session
            Cache[userId] = e;
        }
        return e.Active && iatSecs >= e.ValidFromSecs;
    }
}
