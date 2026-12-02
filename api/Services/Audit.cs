using System.Text.Json;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

public static class AuditExt
{
    static string? Cut(string? s, int n) => s is null ? null : s.Length <= n ? s : s[..n];

    /// Writes one sec.AuditLog row (BRS 8.2, 13.2). Every product / order / staff / money change calls this, in the same transaction as the change.
    public static Task AuditAsync(this SqlConnection c, Caller? by, string action, string? entity = null, object? entityId = null, object? detail = null, System.Data.Common.DbTransaction? tx = null, int? tenantId = null) =>
        c.ExecuteAsync("INSERT sec.AuditLog (TenantId, UserId, Action, Entity, EntityId, Detail) VALUES (@t, @u, @a, @e, @id, @d)",
            new
            {
                t = by?.TenantId ?? tenantId, u = by?.AuditUserId, a = Cut(action, 60), e = Cut(entity, 40), id = Cut(entityId?.ToString(), 40),
                d = detail is null ? null : JsonSerializer.Serialize(detail),
            }, tx);
}
