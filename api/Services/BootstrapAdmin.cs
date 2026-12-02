using Dapper;

namespace ClinicQ.Api.Services;

/// First start of an EMPTY database. With BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD set it creates: the first organisation (BOOTSTRAP_ORG_NAME, default "My Clinic"; branch, services,
/// numbering, priority classes, call order, shifts) and its first CLINIC_ADMIN. With BOOTSTRAP_PLATFORM_EMAIL / BOOTSTRAP_PLATFORM_PASSWORD it also creates the platform admin, who can create
/// more organisations and set their public addresses (nobody can create a platform admin through the API). Each part is skipped if it already exists. Remove the settings afterwards.
public sealed class BootstrapAdmin(Db db, IConfiguration cfg, ILogger<BootstrapAdmin> log) : IHostedService
{
    public async Task StartAsync(CancellationToken ct)
    {
        string? Get(string k) => cfg[k] is { Length: > 0 } v ? v : null;
        var email = Get("BOOTSTRAP_ADMIN_EMAIL"); var pw = Get("BOOTSTRAP_ADMIN_PASSWORD"); var pEmail = Get("BOOTSTRAP_PLATFORM_EMAIL"); var pPw = Get("BOOTSTRAP_PLATFORM_PASSWORD");
        try
        {
            await using var c = await db.OpenPlatformAsync();
            var tenant = cfg.GetValue<int>("Dev:TenantId");
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM org.Tenant") == 0 && email is not null && pw is not null)
            {
                await using var tx = await c.BeginTransactionAsync();
                var name = Get("BOOTSTRAP_ORG_NAME") ?? "My Clinic";
                var tid = await TenantProvisioning.CreateAsync(c, name, tx);
                await c.AuditAsync(null, "tenant.bootstrap", "Tenant", tid, new { name }, tx, tid);
                await tx.CommitAsync();
                log.LogInformation("Created the first organisation \"{Name}\" (id {Id}).", name, tid);
                if (tid != tenant) log.LogWarning("The first organisation has id {Id} but Dev:TenantId is {Dev}: set Dev:TenantId={Id} so public screens show it.", tid, tenant, tid);
            }
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM sec.UserAccount") == 0)
            {
                if (email is null || pw is null) log.LogWarning("No users yet. Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD once to create the first administrator.");
                else if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM org.Tenant WHERE TenantId = @tenant", new { tenant }) == 0) log.LogError("Dev:TenantId {Tenant} does not exist, so the first administrator cannot be created.", tenant);
                else
                {
                    var id = await Users.CreateAsync(c, tenant, "Administrator", email, null, "CLINIC_ADMIN", pw);
                    await c.AuditAsync(null, "user.bootstrap", "User", id, new { role = "CLINIC_ADMIN" }, tenantId: tenant);
                    log.LogInformation("Created the first administrator: {Email}", email);
                }
            }
            if (pEmail is not null && pPw is not null && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM sec.UserAccount WHERE Role = 'PLATFORM_ADMIN'") == 0)
            {
                var id = await Users.CreateAsync(c, null, "Platform administrator", pEmail, null, "PLATFORM_ADMIN", pPw);
                await c.AuditAsync(null, "user.bootstrap", "User", id, new { role = "PLATFORM_ADMIN" });
                log.LogInformation("Created the platform administrator: {Email}", pEmail);
            }
        }
        catch (Exception ex) { log.LogError(ex, "bootstrap failed"); }
    }
    public Task StopAsync(CancellationToken ct) => Task.CompletedTask;
}
