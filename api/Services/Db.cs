using System.Data;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

/// Opens a connection and sets SESSION_CONTEXT('TenantId') so SQL Server Row-Level Security filters every query (BRS 8.2).
public sealed class Db(IConfiguration cfg)
{
    public async Task<SqlConnection> OpenAsync(int tenantId)
    {
        var c = new SqlConnection(cfg.GetConnectionString("Default"));
        await c.OpenAsync();
        await c.ExecuteAsync("EXEC sp_set_session_context N'TenantId', @t, @read_only = 0", new { t = tenantId });
        return c;
    }

    /// Same as OpenPlatformAsync, for the few places that cannot await (the host-name lookup below).
    public SqlConnection OpenPlatform()
    {
        var c = new SqlConnection(cfg.GetConnectionString("Default"));
        c.Open();
        c.Execute("EXEC sp_set_session_context N'IsPlatform', 1, @read_only = 0");
        return c;
    }

    /// Cross-tenant connection (RLS bypass). ONLY for background jobs, login lookups and platform-admin endpoints. Never for a tenant's own request.
    public async Task<SqlConnection> OpenPlatformAsync()
    {
        var c = new SqlConnection(cfg.GetConnectionString("Default"));
        await c.OpenAsync();
        await c.ExecuteAsync("EXEC sp_set_session_context N'IsPlatform', 1, @read_only = 0");
        return c;
    }
}

/// Which organisation a request belongs to: the signed-in user's organisation (JWT 'tid'); otherwise the organisation whose public host name (org.Tenant.PublicHost,
/// set by a platform admin) matches the address the request came in on, so each clinic can have its own kiosk / TV / patient-site address; otherwise Dev:TenantId (single-clinic pilot).
public sealed class TenantResolver(IConfiguration cfg, Db db)
{
    static readonly System.Collections.Concurrent.ConcurrentDictionary<string, (int? Tenant, DateTime At)> Hosts = new();
    public static void ForgetHosts() => Hosts.Clear();

    public int Resolve(HttpContext ctx) =>
        int.TryParse(ctx.User.FindFirst("tid")?.Value, out var t) ? t : ForHost(ctx.Request.Host.Host) ?? cfg.GetValue<int>("Dev:TenantId");

    int? ForHost(string host)
    {
        host = host.ToLowerInvariant();
        if (Hosts.TryGetValue(host, out var e) && DateTime.UtcNow - e.At < TimeSpan.FromSeconds(5)) return e.Tenant;
        using var c = db.OpenPlatform();
        var t = c.ExecuteScalar<int?>("SELECT TenantId FROM org.Tenant WHERE PublicHost = @host AND IsActive = 1", new { host });
        Hosts[host] = (t, DateTime.UtcNow);
        return t;
    }
}
