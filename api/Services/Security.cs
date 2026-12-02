using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace ClinicQ.Api.Services;

public static class Roles
{
    public static readonly string[] All = ["PATIENT", "SECRETARY", "NURSE", "DOCTOR", "CASHIER", "CLINIC_ADMIN", "ORG_ADMIN", "PLATFORM_ADMIN"];
    public static readonly string[] Staff = ["SECRETARY", "NURSE", "DOCTOR", "CASHIER", "CLINIC_ADMIN", "ORG_ADMIN", "PLATFORM_ADMIN"];
    public static readonly string[] Admin = ["CLINIC_ADMIN", "ORG_ADMIN", "PLATFORM_ADMIN"];
    public static readonly string[] Clinical = ["SECRETARY", "NURSE", "DOCTOR", .. Admin];
    public static readonly string[] StaffAndPatient = [.. Staff, "PATIENT"];
    public static string[] With(string[] a, params string[] more) => [.. a, .. more];
}

/// Who is calling. Built from the JWT, or from the dev staff token (Development only).
public sealed record Caller(int UserId, string Role, int TenantId, string Name, bool Dev = false)
{
    public int? AuditUserId => Dev ? null : UserId;
    public bool IsAdmin => Roles.Admin.Contains(Role);
}

/// 4xx/5xx the client should see as { error: "..." } (plus any extra fields).
public sealed class ApiException(int status, string message, object? extra = null) : Exception(message)
{
    public int Status { get; } = status;
    public object? Extra { get; } = extra;
}

public static class HttpExt
{
    /// Authenticates and (optionally) checks the role. 401 when not logged in, 403 when the role is not allowed.
    public static Caller Need(this HttpContext ctx, IReadOnlyCollection<string>? roles = null)
    {
        var u = ctx.Caller() ?? throw new ApiException(401, "Login required");
        if (roles is not null && !roles.Contains(u.Role)) throw new ApiException(403, "Not allowed for your role");
        return u;
    }

    public static Caller? Caller(this HttpContext ctx)
    {
        if (ctx.Items.TryGetValue("cq.caller", out var cached)) return cached as Caller;
        Caller? u = null;
        var p = ctx.User;
        if (p.Identity?.IsAuthenticated == true && int.TryParse(p.FindFirst("sub")?.Value, out var id) && int.TryParse(p.FindFirst("tid")?.Value, out var tid))
            u = new Caller(id, p.FindFirst("role")?.Value ?? "", tid, p.FindFirst("name")?.Value ?? "");
        else
        {
            var cfg = ctx.RequestServices.GetRequiredService<IConfiguration>();
            var env = ctx.RequestServices.GetRequiredService<IHostEnvironment>();
            var tok = cfg["Dev:StaffToken"];
            // Dev convenience only: never honoured outside the Development environment.
            if (env.IsDevelopment() && !string.IsNullOrEmpty(tok) && ctx.Request.Headers["X-Staff-Token"] == tok)
                u = new Caller(0, "CLINIC_ADMIN", cfg.GetValue<int>("Dev:TenantId"), "Dev staff", Dev: true);
        }
        ctx.Items["cq.caller"] = u;
        return u;
    }

    public static string Str(this Dictionary<string, object?> d, string k) => d.TryGetValue(k, out var v) && v is not null ? v.ToString()! : "";
}

/// Password hashing: PBKDF2-HMAC-SHA256, 600,000 iterations, 16-byte random salt, 32-byte hash. Constant-time compare.
public static class PasswordHasher
{
    const int Iterations = 600_000;
    public static (byte[] Hash, byte[] Salt) Hash(string password)
    {
        var salt = RandomNumberGenerator.GetBytes(16);
        return (Rfc2898DeriveBytes.Pbkdf2(password, salt, Iterations, HashAlgorithmName.SHA256, 32), salt);
    }
    public static bool Verify(string password, byte[]? hash, byte[]? salt)
    {
        // Always do the work, so a wrong email takes as long as a wrong password.
        var probe = Rfc2898DeriveBytes.Pbkdf2(password, salt ?? new byte[16], Iterations, HashAlgorithmName.SHA256, 32);
        return hash is not null && salt is not null && CryptographicOperations.FixedTimeEquals(probe, hash);
    }
}

/// Issues the API's own HS256 tokens (staff login and patient OTP). Set Jwt:Secret (32+ characters) in production.
/// If Jwt:Authority is set instead, an external identity provider issues the tokens and this service is unused.
public sealed class TokenService
{
    public const string Issuer = "clinicq";
    public SymmetricSecurityKey Key { get; }
    public string Audience { get; }
    public TokenService(IConfiguration cfg, IHostEnvironment env, ILogger<TokenService> log)
    {
        var secret = cfg["Jwt:Secret"];
        if (string.IsNullOrWhiteSpace(secret))
        {
            if (!env.IsDevelopment()) throw new InvalidOperationException("Jwt:Secret is required outside Development (32+ random characters).");
            secret = Convert.ToBase64String(RandomNumberGenerator.GetBytes(48));
            log.LogWarning("Jwt:Secret is not set: using a temporary key. Logins end when the API restarts.");
        }
        if (secret.Length < 32) throw new InvalidOperationException("Jwt:Secret must be at least 32 characters.");
        Key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(secret));
        Audience = cfg["Jwt:Audience"] ?? "clinicq-api";
    }

    public string Issue(int userId, string role, int tenantId, string name, TimeSpan? ttl = null)
    {
        var d = new SecurityTokenDescriptor
        {
            Issuer = Issuer, Audience = Audience, IssuedAt = DateTime.UtcNow, Expires = DateTime.UtcNow + (ttl ?? TimeSpan.FromHours(8)),
            Subject = new ClaimsIdentity([new Claim("sub", userId.ToString()), new Claim("role", role), new Claim("tid", tenantId.ToString()), new Claim("name", name)]),
            SigningCredentials = new SigningCredentials(Key, SecurityAlgorithms.HmacSha256),
        };
        return new JsonWebTokenHandler().CreateToken(d);
    }
}
