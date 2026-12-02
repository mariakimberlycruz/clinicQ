using System.Security.Cryptography;
using System.Text;
using ClinicQ.Api.Services;
using Dapper;

namespace ClinicQ.Api.Modules;

/// Login, roles, patient mobile-OTP sign-up, user management, audit view, notification outbox, push token.
public sealed class AuthModule : IModule
{
    record LoginIn(string? Email, string? Password);
    record OtpRequestIn(string? Mobile);
    record OtpVerifyIn(string? Mobile, string? Code, string? Name, string? Birthdate, string? LastName);
    record UserIn(string? Name, string? Email, string? Mobile, string? Role, string? Password);
    record ActiveIn(bool Active);
    record PasswordIn(string? Password);
    record ChangePasswordIn(string? Current, string? New);
    record PushIn(string? Token);
    record ForgotIn(string? Email);
    record ResetIn(string? Token, string? Password);
    record ClaimRow(int UserId);
    record OtpRow(byte[] CodeHash, byte Tries);

    sealed class UserRow { public int UserId { get; set; } public int? TenantId { get; set; } public string? Email { get; set; } public string? Mobile { get; set; } public string Name { get; set; } = ""; public string Role { get; set; } = ""; public bool IsActive { get; set; }
        public byte[]? PasswordHash { get; set; } public byte[]? PasswordSalt { get; set; } public int FailedLogins { get; set; } public DateTime? LockedUntil { get; set; } public bool MustChangePassword { get; set; } }

    static object Public(UserRow u) => new { id = u.UserId.ToString(), name = u.Name, email = u.Email, mobile = u.Mobile, role = u.Role, tenantId = u.TenantId, active = u.IsActive, mustChangePassword = u.MustChangePassword };
    const string UserCols = "UserId, TenantId, Email, Mobile, Name, Role, IsActive, PasswordHash, PasswordSalt, FailedLogins, LockedUntil, MustChangePassword";

    public void Map(WebApplication app)
    {
        var cfg = app.Configuration; PasswordResets.BaseUrl = cfg["App:PublicUrl"] ?? "";
        if (string.IsNullOrEmpty(PasswordResets.BaseUrl) && !app.Environment.IsDevelopment()) app.Logger.LogWarning("App:PublicUrl is not set: password links in emails will be relative and will not work.");
        var showOtp = app.Environment.IsDevelopment() && cfg.GetValue<bool>("Dev:ShowOtp");
        int PatientTenant() => cfg.GetValue("Patient:TenantId", cfg.GetValue<int>("Dev:TenantId"));

        // A token issued before the user was deactivated or changed their password no longer counts. The request carries on as an anonymous one:
        // protected routes answer 401, public pages (kiosk, TV, share links) keep working for someone who still holds an old token.
        app.Use(async (ctx, next) =>
        {
            var p = ctx.User;
            if (p.Identity?.IsAuthenticated == true && int.TryParse(p.FindFirst("sub")?.Value, out var uid))
            {
                long.TryParse(p.FindFirst("iat")?.Value, out var iat);
                if (!await SessionGate.IsValidAsync(ctx.RequestServices.GetRequiredService<Db>(), uid, iat)) ctx.User = new System.Security.Claims.ClaimsPrincipal(new System.Security.Claims.ClaimsIdentity());
            }
            await next();
        });

        app.MapPost("/api/auth/login", async (LoginIn b, Db db, TokenService tokens) =>
        {
            if (string.IsNullOrWhiteSpace(b.Email) || string.IsNullOrEmpty(b.Password)) throw new ApiException(400, "email is required");
            await using var c = await db.OpenPlatformAsync();
            var u = await c.QueryFirstOrDefaultAsync<UserRow>($"SELECT {UserCols} FROM sec.UserAccount WHERE Email = @e AND IsActive = 1 AND Role <> 'PATIENT' AND NOT EXISTS (SELECT 1 FROM org.Tenant t WHERE t.TenantId = sec.UserAccount.TenantId AND t.IsActive = 0)", new { e = b.Email.Trim().ToLowerInvariant() });
            if (u?.LockedUntil > DateTime.UtcNow) throw new ApiException(429, "Too many attempts. Try again in a few minutes.");
            if (u is null || !PasswordHasher.Verify(b.Password, u.PasswordHash, u.PasswordSalt))
            {
                if (u is not null) await c.ExecuteAsync("UPDATE sec.UserAccount SET FailedLogins = CASE WHEN FailedLogins + 1 >= 5 THEN 0 ELSE FailedLogins + 1 END, LockedUntil = CASE WHEN FailedLogins + 1 >= 5 THEN DATEADD(MINUTE, 5, SYSUTCDATETIME()) END WHERE UserId = @id", new { id = u.UserId });
                throw new ApiException(401, "Wrong email or password");
            }
            await c.ExecuteAsync("UPDATE sec.UserAccount SET FailedLogins = 0, LockedUntil = NULL WHERE UserId = @id", new { id = u.UserId });
            await c.AuditAsync(new Caller(u.UserId, u.Role, u.TenantId ?? 0, u.Name), "login", "User", u.UserId);
            return Results.Ok(new { token = tokens.Issue(u.UserId, u.Role, u.TenantId ?? 0, u.Name), user = Public(u) });
        }).RequireRateLimiting("public");

        // Patients: mobile OTP. The code goes out by SMS (outbox); with Dev:ShowOtp (Development only) it is also returned so you can test without a gateway.
        app.MapPost("/api/auth/otp/request", async (OtpRequestIn b, Db db) =>
        {
            if (string.IsNullOrWhiteSpace(b.Mobile)) throw new ApiException(400, "mobile is required");
            var mobile = Users.NormMobile(b.Mobile); if (!Users.MobileOk(mobile)) throw new ApiException(400, "Enter a valid Philippine mobile number");
            await using var c = await db.OpenPlatformAsync();
            var code = RandomNumberGenerator.GetInt32(100000, 1000000).ToString();
            if (!await UpsertOtpAsync(c, mobile, OtpHash(mobile, code))) throw new ApiException(429, "Please wait 30 seconds before asking for a new code");   // the 30 s wait is part of the atomic update, so parallel requests cannot each send an SMS
            await c.NotifyAsync(null, "SMS", mobile, "otp", new { code });
            return Results.Ok(showOtp ? new { sent = true, devCode = code } : (object)new { sent = true });
        }).RequireRateLimiting("public");

        app.MapPost("/api/auth/otp/verify", async (OtpVerifyIn b, Db db, TokenService tokens) =>
        {
            if (string.IsNullOrWhiteSpace(b.Mobile) || string.IsNullOrWhiteSpace(b.Code)) throw new ApiException(400, "mobile is required");
            var mobile = Users.NormMobile(b.Mobile);
            await using var c = await db.OpenPlatformAsync();
            // The tries counter moves first and atomically, so parallel guesses cannot beat the 5-try limit.
            var o = await c.QueryFirstOrDefaultAsync<OtpRow>(
                "UPDATE sec.Otp SET Tries = Tries + 1 OUTPUT INSERTED.CodeHash, INSERTED.Tries WHERE Mobile = @mobile AND ExpiresAt > SYSUTCDATETIME() AND Tries < 250", new { mobile });
            if (o is null) throw new ApiException(400, "Code expired. Ask for a new one.");
            if (o.Tries > 5) { await c.ExecuteAsync("DELETE sec.Otp WHERE Mobile = @mobile", new { mobile }); throw new ApiException(429, "Too many wrong codes. Ask for a new one."); }
            if (!CryptographicOperations.FixedTimeEquals(o.CodeHash, OtpHash(mobile, b.Code.Trim()))) throw new ApiException(400, "Wrong code");
            await c.ExecuteAsync("DELETE sec.Otp WHERE Mobile = @mobile", new { mobile });
            var u = await c.QueryFirstOrDefaultAsync<UserRow>($"SELECT {UserCols} FROM sec.UserAccount WHERE Mobile = @mobile AND Role = 'PATIENT' AND IsActive = 1 AND NOT EXISTS (SELECT 1 FROM org.Tenant t WHERE t.TenantId = sec.UserAccount.TenantId AND t.IsActive = 0)", new { mobile });
            var created = false;
            if (u is null)
            {
                var id = await Users.CreateAsync(c, PatientTenant(), string.IsNullOrWhiteSpace(b.Name) ? "Patient" : b.Name.Trim(), null, mobile, "PATIENT", null);
                u = await c.QuerySingleAsync<UserRow>($"SELECT {UserCols} FROM sec.UserAccount WHERE UserId = @id", new { id }); created = true;
                await c.AuditAsync(new Caller(u.UserId, "PATIENT", u.TenantId ?? 0, u.Name), "patient.signup", "User", u.UserId);
            }
            var (linked, pending) = await PatientLinking.LinkAsync(c, u.UserId, mobile, b.Birthdate, b.LastName);
            return Results.Ok(new { token = tokens.Issue(u.UserId, "PATIENT", u.TenantId ?? 0, u.Name), user = Public(u), created, linked = new { linked, pending } });
        }).RequireRateLimiting("public");

        // ---- Password reset and invitation links (single use, expiring, hash stored) ----
        const string TenantActiveA = " AND NOT EXISTS (SELECT 1 FROM org.Tenant t WHERE t.TenantId = a.TenantId AND t.IsActive = 0)";
        app.MapPost("/api/auth/password/forgot", async (ForgotIn b, Db db) =>
        {
            var email = b.Email?.Trim().ToLowerInvariant();
            if (string.IsNullOrEmpty(email) || email.Length > 200) throw new ApiException(400, "email is required");
            await using var c = await db.OpenPlatformAsync();
            var u = await c.QueryFirstOrDefaultAsync<UserRow>($"SELECT a.UserId, a.TenantId, a.Email, a.Mobile, a.Name, a.Role, a.IsActive, a.PasswordHash, a.PasswordSalt, a.FailedLogins, a.LockedUntil, a.MustChangePassword FROM sec.UserAccount a WHERE a.Email = @e AND a.IsActive = 1 AND a.Role <> 'PATIENT'" + TenantActiveA, new { e = email });
            if (u is not null)
            {
                await using var tx = await c.BeginTransactionAsync();
                var token = await PasswordResets.TryIssueAsync(c, u.UserId, "RESET", TimeSpan.FromHours(1), tx);
                if (token is not null)
                {
                    await c.NotifyAsync(u.TenantId, "EMAIL", email, "password.reset", new { url = PasswordResets.Link(token), minutes = 60, name = u.Name }, tx: tx);
                    await c.AuditAsync(new Caller(u.UserId, u.Role, u.TenantId ?? 0, u.Name), "user.password.forgot", "User", u.UserId, null, tx);
                }
                await tx.CommitAsync();
            }
            return Results.Ok(new { sent = true });   // the same answer whether or not the address is known
        }).RequireRateLimiting("public");

        app.MapPost("/api/auth/password/reset", async (ResetIn b, Db db) =>
        {
            if (string.IsNullOrWhiteSpace(b.Token) || b.Token.Length > 100) throw new ApiException(400, "This link is not valid or has expired.");
            if (b.Password is null || b.Password.Length < 8) throw new ApiException(400, "Password must be at least 8 characters");
            if (b.Password.Length > 128) throw new ApiException(400, "Password is too long");   // checked before the link is used up, so a typo does not burn it
            await using var c = await db.OpenPlatformAsync(); await using var tx = await c.BeginTransactionAsync();
            // Using the link and checking it is ONE statement, so two parallel requests cannot both succeed.
            var claimed = await c.QueryFirstOrDefaultAsync<ClaimRow>(@"UPDATE r SET UsedAt = SYSUTCDATETIME() OUTPUT INSERTED.UserId FROM sec.PasswordReset r JOIN sec.UserAccount a ON a.UserId = r.UserId
                WHERE r.TokenHash = @h AND r.UsedAt IS NULL AND r.ExpiresAt > SYSUTCDATETIME() AND a.IsActive = 1 AND a.Role <> 'PATIENT'" + TenantActiveA, new { h = PasswordResets.Hash(b.Token) }, tx)
                ?? throw new ApiException(400, "This link is not valid or has expired.");
            var (hash, salt) = PasswordHasher.Hash(b.Password);
            await c.ExecuteAsync("UPDATE sec.PasswordReset SET UsedAt = SYSUTCDATETIME() WHERE UserId = @u AND UsedAt IS NULL", new { u = claimed.UserId }, tx);   // every other open link for this user dies too
            await c.ExecuteAsync("UPDATE sec.UserAccount SET TokensValidFrom = SYSUTCDATETIME(), PasswordHash = @hash, PasswordSalt = @salt, MustChangePassword = 0, FailedLogins = 0, LockedUntil = NULL WHERE UserId = @u", new { hash, salt, u = claimed.UserId }, tx);
            var user = await c.QuerySingleAsync<UserRow>($"SELECT {UserCols} FROM sec.UserAccount WHERE UserId = @u", new { u = claimed.UserId }, tx);
            await c.AuditAsync(new Caller(user.UserId, user.Role, user.TenantId ?? 0, user.Name), "user.password.reset", "User", user.UserId, null, tx);
            await tx.CommitAsync(); SessionGate.Forget(claimed.UserId);
            return Results.Ok(new { ok = true });
        }).RequireRateLimiting("public");

        // An admin sends a user a link to set their own password (better than choosing it for them).
        app.MapPost("/api/users/{id:int}/reset-link", async (HttpContext ctx, int id, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId);
            var u = await c.QueryFirstOrDefaultAsync<UserRow>($"SELECT {UserCols} FROM sec.UserAccount WHERE UserId = @id AND TenantId = @t AND IsActive = 1 AND Role <> 'PATIENT' AND Email IS NOT NULL", new { id, t = me.TenantId }) ?? throw new ApiException(404, "User not found");
            await using var tx = await c.BeginTransactionAsync();
            var token = await PasswordResets.TryIssueAsync(c, u.UserId, "INVITE", TimeSpan.FromDays(3), tx) ?? throw new ApiException(429, "A link was already sent several times in the last hour. Try again later.");
            await c.NotifyAsync(me.TenantId, "EMAIL", u.Email, "invite", new { url = PasswordResets.Link(token), name = u.Name }, tx: tx);
            await c.AuditAsync(me, "user.reset-link", "User", u.UserId, null, tx);
            await tx.CommitAsync();
            return Results.Ok(new { sent = true });
        });

        // ---- Users (admins manage their own organisation only) ----
        app.MapGet("/api/users", async (HttpContext ctx, Db db, string? role) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync<UserRow>($"SELECT {UserCols} FROM sec.UserAccount WHERE TenantId = @t AND (@role IS NULL OR Role = @role) ORDER BY UserId", new { t = me.TenantId, role });
            return Results.Ok(new { users = rows.Select(Public) });
        });
        app.MapPost("/api/users", async (HttpContext ctx, UserIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin);
            if (string.IsNullOrWhiteSpace(b.Name) || string.IsNullOrWhiteSpace(b.Role)) throw new ApiException(400, "name and role are required");
            if (b.Role == "PLATFORM_ADMIN" && me.Role != "PLATFORM_ADMIN") throw new ApiException(403, "Only a platform admin can create platform admins");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var id = await Users.CreateAsync(c, me.TenantId, b.Name.Trim(), b.Email, b.Mobile is null ? null : Users.NormMobile(b.Mobile), b.Role, b.Password, tx: tx);
            await c.AuditAsync(me, "user.create", "User", id, new { role = b.Role }, tx); await tx.CommitAsync();
            var u = await c.QuerySingleAsync<UserRow>($"SELECT {UserCols} FROM sec.UserAccount WHERE UserId = @id", new { id });
            return Results.Created($"/api/users/{id}", Public(u));
        });
        app.MapPost("/api/users/{id:int}/active", async (HttpContext ctx, int id, ActiveIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId);
            if (id == me.UserId && !b.Active) throw new ApiException(400, "You cannot deactivate yourself");
            var u = await c.QueryFirstOrDefaultAsync<UserRow>($"UPDATE sec.UserAccount SET IsActive = @a, TokensValidFrom = SYSUTCDATETIME() OUTPUT INSERTED.UserId, INSERTED.TenantId, INSERTED.Email, INSERTED.Mobile, INSERTED.Name, INSERTED.Role, INSERTED.IsActive, INSERTED.PasswordHash, INSERTED.PasswordSalt, INSERTED.FailedLogins, INSERTED.LockedUntil, INSERTED.MustChangePassword WHERE UserId = @id AND TenantId = @t", new { a = b.Active, id, t = me.TenantId })
                ?? throw new ApiException(404, "User not found");
            await c.AuditAsync(me, "user.active", "User", id, new { active = b.Active }); SessionGate.Forget(id);
            return Results.Ok(Public(u));
        });
        app.MapPost("/api/users/{id:int}/password", async (HttpContext ctx, int id, PasswordIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); if (b.Password is null || b.Password.Length < 8) throw new ApiException(400, "Password must be at least 8 characters");
            await using var c = await db.OpenAsync(me.TenantId); var (h, s) = PasswordHasher.Hash(b.Password);
            if (await c.ExecuteAsync("UPDATE sec.UserAccount SET TokensValidFrom = SYSUTCDATETIME(), PasswordHash = @h, PasswordSalt = @s, MustChangePassword = 1, FailedLogins = 0, LockedUntil = NULL WHERE UserId = @id AND TenantId = @t AND Role <> 'PATIENT'", new { h, s, id, t = me.TenantId }) == 0) throw new ApiException(404, "User not found");
            await c.AuditAsync(me, "user.password", "User", id); SessionGate.Forget(id);
            return Results.Ok(new { ok = true });
        });

        app.MapGet("/api/me", (HttpContext ctx) => { var u = ctx.Need(Roles.All); return Results.Ok(new { id = u.UserId.ToString(), role = u.Role, tenantId = u.TenantId, name = u.Name }); });
        app.MapPost("/api/me/password", async (HttpContext ctx, ChangePasswordIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Staff); if (me.Dev) throw new ApiException(400, "The dev staff token has no password");
            if (b.New is null || b.New.Length < 8) throw new ApiException(400, "Password must be at least 8 characters");
            await using var c = await db.OpenAsync(me.TenantId);
            var u = await c.QuerySingleAsync<UserRow>($"SELECT {UserCols} FROM sec.UserAccount WHERE UserId = @id", new { id = me.UserId });
            if (string.IsNullOrEmpty(b.Current) || !PasswordHasher.Verify(b.Current, u.PasswordHash, u.PasswordSalt)) throw new ApiException(403, "Your current password is not right");
            var (h, s) = PasswordHasher.Hash(b.New);
            await c.ExecuteAsync("UPDATE sec.UserAccount SET TokensValidFrom = SYSUTCDATETIME(), PasswordHash = @h, PasswordSalt = @s, MustChangePassword = 0 WHERE UserId = @id", new { h, s, id = me.UserId });
            await c.AuditAsync(me, "user.password.self", "User", me.UserId); SessionGate.Forget(me.UserId);
            return Results.Ok(new { ok = true });
        });
        app.MapPost("/api/me/push-token", async (HttpContext ctx, PushIn b, Db db) =>
        {
            var me = ctx.Need(Roles.All); if (me.Dev) throw new ApiException(400, "Not available for the dev staff token");
            if (b.Token is null || !System.Text.RegularExpressions.Regex.IsMatch(b.Token, @"^ExponentPushToken\[.+\]$") || b.Token.Length > 200) throw new ApiException(400, "Not a valid push token");
            await using var c = await db.OpenAsync(me.TenantId);
            await UpsertPushTokenAsync(c, me.UserId, b.Token);
            return Results.Ok(new { ok = true });
        });

        app.MapGet("/api/audit", async (HttpContext ctx, Db db, int? limit) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync("SELECT TOP (@n) a.At AS [at], CAST(a.UserId AS VARCHAR(12)) AS [by], u.Role AS role, a.Action AS [action], a.EntityId AS target, a.Detail AS detail FROM sec.AuditLog a LEFT JOIN sec.UserAccount u ON u.UserId = a.UserId WHERE a.TenantId = @t ORDER BY a.AuditId DESC", new { n = Math.Clamp(limit ?? 100, 1, 500), t = me.TenantId });
            return Results.Ok(new { events = rows });
        });
        app.MapGet("/api/outbox", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(Roles.Admin); await using var c = await db.OpenAsync(me.TenantId);
            var rows = await c.QueryAsync("SELECT TOP (100) NotificationId AS id, CreatedAt AS [at], Channel AS channel, ToAddress AS [to], Template AS template, TextEn AS en, TextFil AS fil, Status AS status FROM sys2.Notification ORDER BY NotificationId DESC");
            return Results.Ok(new { messages = rows.Select(r => new { r.id, r.at, r.channel, r.to, r.template, text = new { en = (string)r.en, fil = (string)r.fil }, r.status }) });
        });
    }

    // Update, then insert if the row is new; if two requests race to insert, the loser updates. No MERGE: its range locks deadlock under parallel requests.
    static async Task<bool> UpsertOtpAsync(Microsoft.Data.SqlClient.SqlConnection c, string mobile, byte[] h)
    {
        const string upd = "UPDATE sec.Otp SET CodeHash = @h, ExpiresAt = DATEADD(MINUTE, 5, SYSUTCDATETIME()), Tries = 0, SentAt = SYSUTCDATETIME() WHERE Mobile = @mobile AND SentAt <= DATEADD(SECOND, -30, SYSUTCDATETIME())";
        if (await c.ExecuteAsync(upd, new { mobile, h }) > 0) return true;
        try { await c.ExecuteAsync("INSERT sec.Otp (Mobile, CodeHash, ExpiresAt, Tries, SentAt) VALUES (@mobile, @h, DATEADD(MINUTE, 5, SYSUTCDATETIME()), 0, SYSUTCDATETIME())", new { mobile, h }); return true; }
        catch (Microsoft.Data.SqlClient.SqlException e) when (e.Number is 2601 or 2627) { return false; }   // a code for this number was sent less than 30 s ago
    }
    static async Task UpsertPushTokenAsync(Microsoft.Data.SqlClient.SqlConnection c, int userId, string token)
    {
        const string upd = "UPDATE sec.PushToken SET Token = @token, UpdatedAt = SYSUTCDATETIME() WHERE UserId = @userId";
        if (await c.ExecuteAsync(upd, new { userId, token }) > 0) return;
        try { await c.ExecuteAsync("INSERT sec.PushToken (UserId, Token) VALUES (@userId, @token)", new { userId, token }); }
        catch (Microsoft.Data.SqlClient.SqlException e) when (e.Number is 2601 or 2627) { await c.ExecuteAsync(upd, new { userId, token }); }
    }

    static byte[] OtpHash(string mobile, string code) => SHA256.HashData(Encoding.UTF8.GetBytes($"{mobile}:{code}"));
}
