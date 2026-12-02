using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using ClinicQ.Api.Services;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Modules;

/// Platform (you, the product owner): tenants, plans and pricing, subscriptions. Prices stay blank until the owner decides (PD-2); the Pilot plan is always free.
/// Platform routes are PLATFORM_ADMIN only and span tenants, so they use the cross-tenant connection after the role check.
public sealed class PlatformModule : IModule
{
    static readonly string[] Platform = ["PLATFORM_ADMIN"];
    record TenantIn(string? Name, string? AdminEmail, string? AdminName);
    record PlanPick(string? Plan);

    sealed class PlanRow { public string Code { get; set; } = ""; public string Name { get; set; } = ""; public long? MonthlyCentavos { get; set; } public short? TrialDays { get; set; } public string AddOnsJson { get; set; } = "[]"; public bool IsPublished { get; set; } public bool NoCharge { get; set; } public DateTime? PriceEffectiveFrom { get; set; } }
    sealed class TenantRow { public int TenantId { get; set; } public string Name { get; set; } = ""; public bool IsActive { get; set; } public DateTime? TrialEndsAt { get; set; } public string Plan { get; set; } = "PILOT"; public int Users { get; set; } public int Tickets { get; set; } }
    sealed class SubRow { public DateTime? TrialEndsAt { get; set; } public string? Code { get; set; } public string? Name { get; set; } public bool? NoCharge { get; set; } }

    static object PlanView(PlanRow p)
    {
        var d = new Dictionary<string, object?>
        {
            ["code"] = p.Code, ["name"] = p.Name, ["priceCents"] = p.MonthlyCentavos, ["trialDays"] = p.TrialDays, ["addOns"] = JsonSerializer.Deserialize<JsonElement>(p.AddOnsJson), ["published"] = p.IsPublished, ["noCharge"] = p.NoCharge,
            ["price"] = p.MonthlyCentavos is null ? null : p.MonthlyCentavos / 100.0,
        };
        if (p.PriceEffectiveFrom is not null) d["priceEffectiveFrom"] = p.PriceEffectiveFrom;
        return d;
    }
    static object TenantView(TenantRow t, bool usage = false)
    {
        var d = new Dictionary<string, object?> { ["id"] = t.TenantId.ToString(), ["name"] = t.Name, ["plan"] = t.Plan, ["active"] = t.IsActive, ["trialEndsAt"] = t.TrialEndsAt };
        if (usage) d["usage"] = new { users = t.Users, tickets = t.Tickets };
        return d;
    }
    const string PlanCols = "Code, Name, MonthlyCentavos, TrialDays, AddOnsJson, IsPublished, NoCharge, PriceEffectiveFrom";
    const string TenantSql = @"SELECT t.TenantId, t.Name, t.IsActive, t.TrialEndsAt, ISNULL(p.Code, 'PILOT') AS [Plan],
        (SELECT COUNT(*) FROM sec.UserAccount u WHERE u.TenantId = t.TenantId) AS Users, (SELECT COUNT(*) FROM q.Ticket k WHERE k.TenantId = t.TenantId) AS Tickets
        FROM org.Tenant t LEFT JOIN sys2.TenantPlan tp ON tp.TenantId = t.TenantId LEFT JOIN sys2.[Plan] p ON p.PlanId = tp.PlanId";
    /// The platform admin acts on a tenant: the audit row belongs to that tenant's trail but names the platform admin.
    static Caller On(Caller me, int tenantId) => me with { TenantId = tenantId };

    public void ConfigureServices(IServiceCollection services, IConfiguration cfg) { }

    public void Map(WebApplication app)
    {
        // A deactivated organisation's staff and patients cannot use tokens they already hold (login is blocked separately: see tenant deactivation below).
        app.Use(async (ctx, next) =>
        {
            var u = ctx.User;
            if (u.Identity?.IsAuthenticated == true && int.TryParse(u.FindFirst("tid")?.Value, out var tid) && tid > 0 && u.FindFirst("role")?.Value != "PLATFORM_ADMIN"
                && !await TenantGate.IsActiveAsync(ctx.RequestServices.GetRequiredService<Db>(), tid))
                throw new ApiException(403, "This organisation has been deactivated. Contact support.");
            await next();
        });

        app.MapGet("/api/platform/plans", async (HttpContext ctx, Db db) =>
        {
            ctx.Need(Platform); await using var c = await db.OpenPlatformAsync();
            var plans = (await c.QueryAsync<PlanRow>($"SELECT {PlanCols} FROM sys2.[Plan] ORDER BY PlanId")).ToList();
            return Results.Ok(new { plans = plans.Select(PlanView), pending = plans.Where(p => p.MonthlyCentavos is null).Select(p => p.Code) });
        });
        app.MapPut("/api/platform/plans/{code}", async (HttpContext ctx, string code, JsonElement b, Db db) =>
        {
            var me = ctx.Need(Platform);
            if (b.ValueKind != JsonValueKind.Object) throw new ApiException(400, "Bad request body");
            await using var c = await db.OpenPlatformAsync(); await using var tx = await c.BeginTransactionAsync();
            var plan = await c.QueryFirstOrDefaultAsync<PlanRow>($"SELECT {PlanCols} FROM sys2.[Plan] WITH (UPDLOCK, ROWLOCK) WHERE Code = @code", new { code }, tx) ?? throw new ApiException(404, "Plan not found");
            if (plan.Code == "PILOT") throw new ApiException(400, "The Pilot plan is always free");
            // validate everything first, then change everything (the dev server changed the price before it noticed a bad trial length)
            long? price = plan.MonthlyCentavos; DateTime? eff = plan.PriceEffectiveFrom; var trial = plan.TrialDays; var addOns = plan.AddOnsJson; var published = plan.IsPublished;
            if (b.TryGetProperty("price", out var pe))
            {
                if (pe.ValueKind != JsonValueKind.Number || !pe.TryGetDouble(out var pv) || !(pv >= 0) || pv > 1e9) throw new ApiException(400, "Price must be 0 or more");
                price = (long)Math.Round(pv * 100, MidpointRounding.AwayFromZero); eff = DateTime.UtcNow.AddDays(30);   // 30 days' notice for tenants already on the plan
            }
            if (b.TryGetProperty("trialDays", out var te))
            {
                if (te.ValueKind != JsonValueKind.Number || !te.TryGetInt32(out var tv) || tv < 0 || tv > 90) throw new ApiException(400, "Trial days must be 0 to 90");
                trial = (short)tv;
            }
            if (b.TryGetProperty("addOns", out var ae))
            {
                if (ae.ValueKind != JsonValueKind.Array || ae.GetArrayLength() > 20 || ae.EnumerateArray().Any(x => x.ValueKind != JsonValueKind.String || x.GetString()!.Length is 0 or > 60)) throw new ApiException(400, "addOns must be a list of up to 20 short names");
                addOns = ae.GetRawText();
            }
            if (b.TryGetProperty("published", out var pu))
            {
                if (pu.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) throw new ApiException(400, "published must be true or false");
                if (pu.GetBoolean() && price is null) throw new ApiException(400, "Set a price before publishing");
                published = pu.GetBoolean();
            }
            await c.ExecuteAsync("UPDATE sys2.[Plan] SET MonthlyCentavos = @price, PriceEffectiveFrom = @eff, TrialDays = @trial, AddOnsJson = @addOns, IsPublished = @published WHERE Code = @code", new { price, eff, trial, addOns, published, code = plan.Code }, tx);
            await c.AuditAsync(me, "plan.update", "Plan", plan.Code, JsonSerializer.Deserialize<JsonElement>(b.GetRawText()), tx); await tx.CommitAsync();
            return Results.Ok(PlanView((await c.QuerySingleAsync<PlanRow>($"SELECT {PlanCols} FROM sys2.[Plan] WHERE Code = @code", new { code = plan.Code }))));
        });

        app.MapGet("/api/platform/tenants", async (HttpContext ctx, Db db) =>
        {
            ctx.Need(Platform); await using var c = await db.OpenPlatformAsync();
            return Results.Ok(new { tenants = (await c.QueryAsync<TenantRow>(TenantSql + " ORDER BY t.TenantId")).Select(t => TenantView(t, true)) });
        });
        app.MapPost("/api/platform/tenants", async (HttpContext ctx, TenantIn b, Db db) =>
        {
            var me = ctx.Need(Platform);
            if (string.IsNullOrWhiteSpace(b.Name)) throw new ApiException(400, "name is required"); if (string.IsNullOrWhiteSpace(b.AdminEmail)) throw new ApiException(400, "adminEmail is required"); if (string.IsNullOrWhiteSpace(b.AdminName)) throw new ApiException(400, "adminName is required");
            if (b.Name.Trim().Length > 120 || b.AdminName.Trim().Length > 120 || b.AdminEmail.Trim().Length > 200) throw new ApiException(400, "A field is too long");
            if (!Regex.IsMatch(b.AdminEmail.Trim(), @"^[^@\s]+@[^@\s]+\.[^@\s]+$")) throw new ApiException(400, "adminEmail is not valid");
            await using var c = await db.OpenPlatformAsync(); await using var tx = await c.BeginTransactionAsync();
            // Onboarding is rare and touches many tables: one at a time (two at once deadlocked on the shared unique indexes).
            if (await c.ExecuteScalarAsync<int>("DECLARE @r INT; EXEC @r = sp_getapplock @Resource = N'platform:onboarding', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 30000; SELECT @r", transaction: tx) < 0) throw new ApiException(409, "Another organisation is being created. Try again in a moment.");
            var tid = await TenantProvisioning.CreateAsync(c, b.Name.Trim(), tx);   // branch, services, numbering, priority classes, call order, shifts, Pilot plan
            // The first organisation admin gets a random temporary password nobody sees; the invite goes out through the notification outbox.
            var temp = Convert.ToBase64String(RandomNumberGenerator.GetBytes(12)).Replace('+', '-').Replace('/', '_');
            var adminId = await Users.CreateAsync(c, tid, b.AdminName.Trim(), b.AdminEmail, null, "ORG_ADMIN", temp, mustChange: true, tx: tx);
            var inviteToken = await PasswordResets.IssueAsync(c, adminId, "INVITE", TimeSpan.FromDays(3), tx);
            await c.NotifyAsync(tid, "EMAIL", b.AdminEmail.Trim().ToLowerInvariant(), "invite", new { org = b.Name.Trim(), name = b.AdminName.Trim(), url = PasswordResets.Link(inviteToken) }, tx: tx);
            await c.AuditAsync(On(me, tid), "tenant.create", "Tenant", tid, new { name = b.Name.Trim(), adminUserId = adminId.ToString() }, tx);
            await tx.CommitAsync();
            var t = await c.QuerySingleAsync<TenantRow>(TenantSql + " WHERE t.TenantId = @tid", new { tid });
            return Results.Created($"/api/platform/tenants/{tid}", new { tenant = TenantView(t), adminUserId = adminId.ToString() });
        });
        app.MapPost("/api/platform/tenants/{id}/plan", async (HttpContext ctx, string id, PlanPick b, Db db) =>
        {
            var me = ctx.Need(Platform); await using var c = await db.OpenPlatformAsync(); await using var tx = await c.BeginTransactionAsync();
            var tid = int.TryParse(id, out var n) && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM org.Tenant WITH (UPDLOCK) WHERE TenantId = @n", new { n }, tx) > 0 ? n : throw new ApiException(404, "Tenant not found");
            var plan = b.Plan is null ? null : await c.QueryFirstOrDefaultAsync<PlanRow>($"SELECT {PlanCols} FROM sys2.[Plan] WHERE Code = @p", new { p = b.Plan }, tx);
            if (plan is null) throw new ApiException(404, "Plan not found");
            if (plan.MonthlyCentavos is null) throw new ApiException(400, "This plan has no price yet. Set it in Plans & pricing first.");
            await c.ExecuteAsync(@"MERGE sys2.TenantPlan WITH (HOLDLOCK) AS t USING (SELECT @t AS TenantId) s ON t.TenantId = s.TenantId
                WHEN MATCHED THEN UPDATE SET PlanId = (SELECT PlanId FROM sys2.[Plan] WHERE Code = @p), StartsOn = CAST(SYSUTCDATETIME() AS DATE), EndsOn = NULL
                WHEN NOT MATCHED THEN INSERT (TenantId, PlanId, StartsOn) VALUES (@t, (SELECT PlanId FROM sys2.[Plan] WHERE Code = @p), CAST(SYSUTCDATETIME() AS DATE));", new { t = tid, p = plan.Code }, tx);
            await c.ExecuteAsync("UPDATE org.Tenant SET TrialEndsAt = @e WHERE TenantId = @t", new { e = plan.TrialDays is > 0 ? DateTime.UtcNow.AddDays(plan.TrialDays.Value) : (DateTime?)null, t = tid }, tx);
            await c.AuditAsync(On(me, tid), "tenant.plan", "Tenant", tid, new { plan = plan.Code }, tx); await tx.CommitAsync();
            return Results.Ok(TenantView(await c.QuerySingleAsync<TenantRow>(TenantSql + " WHERE t.TenantId = @tid", new { tid })));
        });
        app.MapPost("/api/platform/tenants/{id}/active", async (HttpContext ctx, string id, JsonElement b, Db db) =>
        {
            var me = ctx.Need(Platform);
            if (b.ValueKind != JsonValueKind.Object || !b.TryGetProperty("active", out var ae) || ae.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) throw new ApiException(400, "active must be true or false");
            var active = ae.GetBoolean();
            await using var c = await db.OpenPlatformAsync(); await using var tx = await c.BeginTransactionAsync();
            var tid = int.TryParse(id, out var n) && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM org.Tenant WITH (UPDLOCK) WHERE TenantId = @n", new { n }, tx) > 0 ? n : throw new ApiException(404, "Tenant not found");
            await c.ExecuteAsync("UPDATE org.Tenant SET IsActive = @active WHERE TenantId = @t", new { active, t = tid }, tx);
            if (!active)
            {
                // Login looks for active users, so switching the organisation's users off blocks sign-in; the list remembers who, so reactivating restores exactly them.
                await c.ExecuteAsync(@"INSERT sys2.TenantDeactivatedUser (TenantId, UserId) SELECT @t, u.UserId FROM sec.UserAccount u WHERE u.TenantId = @t AND u.IsActive = 1 AND u.Role <> 'PLATFORM_ADMIN'
                    AND NOT EXISTS (SELECT 1 FROM sys2.TenantDeactivatedUser d WHERE d.TenantId = @t AND d.UserId = u.UserId);
                    UPDATE u SET IsActive = 0 FROM sec.UserAccount u JOIN sys2.TenantDeactivatedUser d ON d.UserId = u.UserId WHERE d.TenantId = @t;", new { t = tid }, tx);
            }
            else await c.ExecuteAsync("UPDATE u SET IsActive = 1 FROM sec.UserAccount u JOIN sys2.TenantDeactivatedUser d ON d.UserId = u.UserId WHERE d.TenantId = @t; DELETE sys2.TenantDeactivatedUser WHERE TenantId = @t;", new { t = tid }, tx);
            await c.AuditAsync(On(me, tid), "tenant.active", "Tenant", tid, new { active }, tx); await tx.CommitAsync();
            TenantGate.Forget(tid);
            return Results.Ok(TenantView(await c.QuerySingleAsync<TenantRow>(TenantSql + " WHERE t.TenantId = @tid", new { tid })));
        });

        // The address this organisation's kiosk, TV and patient pages are served on (the Host header of those requests). null clears it.
        app.MapPost("/api/platform/tenants/{id:int}/host", async (HttpContext ctx, int id, JsonElement b, Db db) =>
        {
            var me = ctx.Need(Platform);
            string? host = null;
            if (b.ValueKind == JsonValueKind.Object && b.TryGetProperty("host", out var he) && he.ValueKind == JsonValueKind.String) host = he.GetString()!.Trim().ToLowerInvariant();
            else if (!(b.ValueKind == JsonValueKind.Object && b.TryGetProperty("host", out var hn) && hn.ValueKind == JsonValueKind.Null)) throw new ApiException(400, "host must be a name like kiosk.myclinic.ph, or null");
            if (host is not null && !System.Text.RegularExpressions.Regex.IsMatch(host, @"^[a-z0-9]([a-z0-9.-]{0,98}[a-z0-9])?$")) throw new ApiException(400, "host must be a plain host name (letters, digits, dots, hyphens)");
            await using var c = await db.OpenPlatformAsync(); await using var tx = await c.BeginTransactionAsync();
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM org.Tenant WITH (UPDLOCK) WHERE TenantId = @id", new { id }, tx) == 0) throw new ApiException(404, "Tenant not found");
            try { await c.ExecuteAsync("UPDATE org.Tenant SET PublicHost = @host WHERE TenantId = @id", new { host, id }, tx); }
            catch (SqlException e) when (e.Number is 2601 or 2627) { throw new ApiException(409, "Another organisation already uses that host name"); }
            await c.AuditAsync(On(me, id), "tenant.host", "Tenant", id, new { host }, tx); await tx.CommitAsync();
            TenantResolver.ForgetHosts();
            return Results.Ok(new { id, host });
        });

        app.MapGet("/api/me/subscription", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId);
            var s = await c.QueryFirstOrDefaultAsync<SubRow>(@"SELECT t.TrialEndsAt, p.Code, p.Name, p.NoCharge FROM org.Tenant t LEFT JOIN sys2.TenantPlan tp ON tp.TenantId = t.TenantId LEFT JOIN sys2.[Plan] p ON p.PlanId = tp.PlanId WHERE t.TenantId = @t", new { t = me.TenantId })
                ?? throw new ApiException(404, "Tenant not found");
            return Results.Ok(new { plan = s.Code ?? "PILOT", name = s.Name ?? "Pilot", noCharge = s.NoCharge ?? true, invoices = Array.Empty<object>(), trialEndsAt = s.TrialEndsAt });
        });
    }
}

/// Is this organisation active? Cached for a few seconds per API instance; deactivating through this API clears the cache at once.
public static class TenantGate
{
    static readonly ConcurrentDictionary<int, (bool Active, DateTime At)> Cache = new();
    public static void Forget(int tenantId) => Cache.TryRemove(tenantId, out _);
    public static async Task<bool> IsActiveAsync(Db db, int tenantId)
    {
        if (Cache.TryGetValue(tenantId, out var e) && DateTime.UtcNow - e.At < TimeSpan.FromSeconds(5)) return e.Active;
        await using var c = await db.OpenPlatformAsync();
        var active = await c.ExecuteScalarAsync<bool?>("SELECT IsActive FROM org.Tenant WHERE TenantId = @t", new { t = tenantId }) ?? true;   // unknown tenant: the other checks decide
        Cache[tenantId] = (active, DateTime.UtcNow);
        return active;
    }
}
