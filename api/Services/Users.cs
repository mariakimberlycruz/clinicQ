using System.Text.RegularExpressions;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

public static class Users
{
    sealed record Approver(int UserId, byte[]? PasswordHash, byte[]? PasswordSalt);
    /// "0917 123 4567", "+63 917 123 4567" and "63917…" all become 0917… (BR: one format in the database).
    public static string NormMobile(string? m) => Regex.Replace(Regex.Replace(m ?? "", @"[\s-]", ""), @"^\+?63", "0");
    public static bool MobileOk(string? m) => Regex.IsMatch(NormMobile(m), @"^09\d{9}$");

    /// Creates a user (staff with a password, or a patient without one). 400 on a weak password, 409 on a duplicate email.
    /// `tx` lets callers (imports, tenant creation) keep this inside their own transaction.
    public static async Task<int> CreateAsync(SqlConnection c, int? tenantId, string name, string? email, string? mobile, string role, string? password, bool mustChange = false, System.Data.Common.DbTransaction? tx = null)
    {
        if (!Roles.All.Contains(role)) throw new ApiException(400, "Unknown role");
        if (role != "PATIENT" && (password is null || password.Length < 8)) throw new ApiException(400, "Password must be at least 8 characters");
        email = string.IsNullOrWhiteSpace(email) ? null : email.Trim().ToLowerInvariant();
        byte[]? hash = null, salt = null;
        if (password is not null) (hash, salt) = PasswordHasher.Hash(password);
        try
        {
            return await c.ExecuteScalarAsync<int>(@"INSERT sec.UserAccount (TenantId, Email, Mobile, Name, Role, PasswordHash, PasswordSalt, MustChangePassword)
                OUTPUT INSERTED.UserId VALUES (@tenantId, @email, @mobile, @name, @role, @hash, @salt, @mustChange)",
                new { tenantId, email, mobile = string.IsNullOrEmpty(mobile) ? null : mobile, name, role, hash, salt, mustChange }, tx);
        }
        catch (SqlException e) when (e.Number is 2601 or 2627)
        {
            throw new ApiException(409, e.Message.Contains("UX_User_Mobile") ? "Mobile number already used" : "Email already used");
        }
    }

    /// Supervisor approval (BR-111): an admin re-types their own password. Cannot approve your own action.
    public static async Task<int> ApproveAsync(SqlConnection c, Caller by, int? approverUserId, string? approverPassword, System.Data.Common.DbTransaction? tx = null)
    {
        var a = approverUserId is null ? null : await c.QueryFirstOrDefaultAsync<Approver>(
            "SELECT UserId, PasswordHash, PasswordSalt FROM sec.UserAccount WHERE UserId = @id AND TenantId = @t AND IsActive = 1 AND Role IN ('CLINIC_ADMIN','ORG_ADMIN','PLATFORM_ADMIN')",
            new { id = approverUserId, t = by.TenantId }, tx);
        var verified = PasswordHasher.Verify(approverPassword ?? "", a?.PasswordHash, a?.PasswordSalt);   // always hash: an unknown id must take as long as a wrong password
        if (a is null || string.IsNullOrEmpty(approverPassword) || !verified) throw new ApiException(403, "Supervisor approval failed");
        if (a.UserId == by.UserId) throw new ApiException(403, "You cannot approve your own action");
        return a.UserId;
    }
}

/// Patient-record linking on sign-up (mobile + birthdate + last name). The patients module replaces the body of LinkAsync.
public static class PatientLinking
{
    public static Func<SqlConnection, int, string?, string?, string?, Task<(int Linked, int Pending)>> LinkAsync { get; set; } = (_, _, _, _, _) => Task.FromResult((0, 0));
}
