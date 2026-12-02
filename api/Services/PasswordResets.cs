using System.Security.Cryptography;
using System.Text;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

/// Password reset and invitation links: a random 256-bit token, stored only as its SHA-256, single use, expiring.
public static class PasswordResets
{
    /// Public address of the web pages (config App:PublicUrl), used to build the link in the email.
    public static string BaseUrl { get; set; } = "";
    public const int MaxPerHour = 3;

    public static byte[] Hash(string token) => SHA256.HashData(Encoding.UTF8.GetBytes(token));
    public static string Link(string token) => $"{BaseUrl.TrimEnd('/')}/reset.html?t={token}";

    /// Number of links already issued to this user in the last hour (to stop someone using the form to flood an inbox).
    public static Task<int> RecentAsync(SqlConnection c, int userId, System.Data.Common.DbTransaction? tx = null) =>
        c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM sec.PasswordReset WHERE UserId = @userId AND CreatedAt > DATEADD(HOUR, -1, SYSUTCDATETIME())", new { userId }, tx);

    /// Like IssueAsync, but refuses (returns null) when the user already got MaxPerHour links in the last hour. The user row is locked first, so parallel requests cannot all pass the check. `tx` is required.
    public static async Task<string?> TryIssueAsync(SqlConnection c, int userId, string purpose, TimeSpan ttl, System.Data.Common.DbTransaction tx)
    {
        await c.ExecuteScalarAsync<int?>("SELECT UserId FROM sec.UserAccount WITH (UPDLOCK, ROWLOCK) WHERE UserId = @userId", new { userId }, tx);
        if (await RecentAsync(c, userId, tx) >= MaxPerHour) return null;
        return await IssueAsync(c, userId, purpose, ttl, tx);
    }

    /// Creates a link token for a user and returns it (the raw token is returned once, to be put in the message).
    public static async Task<string> IssueAsync(SqlConnection c, int userId, string purpose, TimeSpan ttl, System.Data.Common.DbTransaction? tx = null)
    {
        var token = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)).Replace('+', '-').Replace('/', '_').TrimEnd('=');
        await c.ExecuteAsync("INSERT sec.PasswordReset (TokenHash, UserId, Purpose, ExpiresAt) VALUES (@h, @userId, @purpose, DATEADD(SECOND, @secs, SYSUTCDATETIME()))",
            new { h = Hash(token), userId, purpose, secs = (int)ttl.TotalSeconds }, tx);
        return token;
    }
}
