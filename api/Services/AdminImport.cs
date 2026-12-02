using System.Data.Common;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

/// Bulk CSV import (users, patients, rooms): parser, per-type validation (same columns and rules as the dev server), creation.
/// Error messages name the field and the row only; they never repeat what was typed in a cell.
public static class AdminImport
{
    public const int MaxRows = 5000;
    public const int MaxChars = 5_000_000;

    /// Same CSV rules as the dev server: quotes, doubled quotes, CR / LF / CRLF, a leading BOM, blank lines skipped.
    public static List<List<string>> ParseCsv(string text)
    {
        var rows = new List<List<string>>(); var row = new List<string>(); var f = new StringBuilder(); var q = false;
        if (text.Length > 0 && text[0] == '﻿') text = text[1..];
        static bool Filled(List<string> r) => r.Any(x => x.Trim() != "");
        for (var i = 0; i < text.Length; i++)
        {
            var ch = text[i];
            if (q) { if (ch == '"') { if (i + 1 < text.Length && text[i + 1] == '"') { f.Append('"'); i++; } else q = false; } else f.Append(ch); }
            else if (ch == '"') q = true;
            else if (ch == ',') { row.Add(f.ToString()); f.Clear(); }
            else if (ch is '\n' or '\r')
            {
                if (ch == '\r' && i + 1 < text.Length && text[i + 1] == '\n') i++;
                row.Add(f.ToString()); f.Clear(); if (Filled(row)) rows.Add(row); row = [];
            }
            else f.Append(ch);
        }
        row.Add(f.ToString()); if (Filled(row)) rows.Add(row);
        return rows;
    }

    public sealed class Validation { public List<string> Errors { get; } = []; public string? Duplicate { get; set; } public string Key { get; set; } = ""; public object? Data { get; set; } }
    public sealed class Created { public string Entity { get; set; } = ""; public int Id { get; set; } }

    public abstract class Spec
    {
        public abstract string[] Cols { get; }
        public abstract string Entity { get; }
        /// Looks up everything the row checks need (existing emails, branches ...) in a few queries, not one per row.
        public abstract Task<object?> PrepareAsync(SqlConnection c, DbTransaction? tx, Caller me, List<Dictionary<string, string>> rows);
        public abstract Validation Validate(Dictionary<string, string> r, object? prep, HashSet<string> seen);
        public abstract Task<List<Created>> CreateAllAsync(SqlConnection c, DbTransaction tx, Caller me, List<(Dictionary<string, string> R, Validation V)> ok, object? prep);
    }

    public static Spec? SpecFor(string type) => type switch { "users" => new UsersSpec(), "patients" => new PatientsSpec(), "rooms" => new RoomsSpec(), _ => null };

    static string G(Dictionary<string, string> r, string k) => r.TryGetValue(k, out var v) ? v : "";
    static readonly Regex EmailRx = new(@"^[^@\s]+@[^@\s]+\.[^@\s]+$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    static bool EmailOk(string e) => EmailRx.IsMatch(e);
    static void TooLong(Validation v, Dictionary<string, string> r, string field, int max) { if (G(r, field).Length > max) v.Errors.Add($"{field} is too long ({max} characters at most)"); }
    static string JsonList(IEnumerable<string> xs) => JsonSerializer.Serialize(xs.Distinct(StringComparer.OrdinalIgnoreCase));
    static async Task<List<T>> ByJsonAsync<T>(SqlConnection c, DbTransaction? tx, string sql, IEnumerable<string> values, int tenantId) =>
        values.Any() ? (await c.QueryAsync<T>(sql, new { j = JsonList(values), t = tenantId }, tx)).ToList() : [];

    // ================= users =================
    static readonly Dictionary<string, string> RoleMap = new()
    {
        ["DOCTOR"] = "DOCTOR", ["FRONT_DESK"] = "SECRETARY", ["SECRETARY"] = "SECRETARY", ["SERVICE_STAFF"] = "NURSE", ["NURSE"] = "NURSE", ["CASHIER"] = "CASHIER",
        ["CLINIC_ADMIN"] = "CLINIC_ADMIN", ["BRANCH_ADMIN"] = "CLINIC_ADMIN", ["ORG_ADMIN"] = "ORG_ADMIN",
    };

    sealed class UsersPrep { public HashSet<string> Emails { get; set; } = new(StringComparer.OrdinalIgnoreCase); public HashSet<string> Prc { get; set; } = []; }
    sealed class UserData { public string Role { get; set; } = ""; public string Email { get; set; } = ""; public string Name { get; set; } = ""; public byte[]? Hash { get; set; } public byte[]? Salt { get; set; } }

    sealed class UsersSpec : Spec
    {
        public override string[] Cols => ["username", "first_name", "last_name", "email", "mobile", "role"];
        public override string Entity => "USER";
        public override async Task<object?> PrepareAsync(SqlConnection c, DbTransaction? tx, Caller me, List<Dictionary<string, string>> rows)
        {
            var p = new UsersPrep();
            foreach (var e in await ByJsonAsync<string>(c, tx, "SELECT u.Email FROM sec.UserAccount u JOIN OPENJSON(@j) WITH (v NVARCHAR(200) '$') x ON u.Email = x.v", rows.Select(r => G(r, "email").ToLowerInvariant()).Where(x => x.Length is > 0 and <= 200), me.TenantId)) p.Emails.Add(e);
            foreach (var e in await c.QueryAsync<string>("SELECT PrcNo FROM clinic.Doctor WHERE TenantId = @t", new { t = me.TenantId }, tx)) p.Prc.Add(e);
            return p;
        }
        public override Validation Validate(Dictionary<string, string> r, object? prep, HashSet<string> seen)
        {
            var p = (UsersPrep)prep!; var v = new Validation(); var e = v.Errors;
            if (G(r, "first_name") == "") e.Add("first_name is required"); if (G(r, "last_name") == "") e.Add("last_name is required");
            if (!EmailOk(G(r, "email"))) e.Add("email is not valid");
            if (G(r, "mobile") != "" && !Users.MobileOk(G(r, "mobile"))) e.Add("mobile is not a valid PH number");
            var role = RoleMap.GetValueOrDefault(G(r, "role").ToUpperInvariant());
            if (role is null) e.Add($"role must be one of {string.Join(", ", RoleMap.Keys)}");
            TooLong(v, r, "first_name", 80); TooLong(v, r, "last_name", 80); TooLong(v, r, "email", 200);
            var email = G(r, "email").ToLowerInvariant(); v.Key = "e" + email;
            v.Duplicate = p.Emails.Contains(email) ? "a user with this email already exists" : seen.Contains(v.Key) ? "duplicate email in this file" : null;
            if (role == "DOCTOR")
            {
                if (!Regex.IsMatch(G(r, "doctor_prc_no"), @"^\d{5,8}$")) e.Add("doctor_prc_no (5 to 8 digits) is required for doctors");
                else if (v.Duplicate is null && p.Prc.Contains(G(r, "doctor_prc_no"))) e.Add("doctor_prc_no is already used by another doctor");
                else if (v.Duplicate is null && seen.Contains("prc" + G(r, "doctor_prc_no"))) e.Add("doctor_prc_no is repeated in this file");
            }
            if (e.Count == 0 && v.Duplicate is null && role == "DOCTOR") seen.Add("prc" + G(r, "doctor_prc_no"));
            v.Data = new UserData { Role = role ?? "", Email = email, Name = $"{G(r, "first_name")} {G(r, "last_name")}" };
            return v;
        }
        public override async Task<List<Created>> CreateAllAsync(SqlConnection c, DbTransaction tx, Caller me, List<(Dictionary<string, string> R, Validation V)> ok, object? prep)
        {
            // Temp passwords: random, known to nobody, never returned or logged. Hashing is slow on purpose (600k rounds), so it runs on all cores before the inserts.
            var data = ok.Select(x => (UserData)x.V.Data!).ToList();
            Parallel.ForEach(data, d => { (d.Hash, d.Salt) = PasswordHasher.Hash(Convert.ToBase64String(RandomNumberGenerator.GetBytes(12)).Replace('+', '-').Replace('/', '_')); });
            var made = new List<Created>();
            for (var i = 0; i < ok.Count; i++)
            {
                var r = ok[i].R; var d = data[i]; int id;
                var mobile = G(r, "mobile") == "" ? null : Users.NormMobile(G(r, "mobile"));
                try
                {
                    id = await c.ExecuteScalarAsync<int>(@"INSERT sec.UserAccount (TenantId, Email, Mobile, Name, Role, PasswordHash, PasswordSalt, MustChangePassword) OUTPUT INSERTED.UserId VALUES (@t, @email, @mobile, @name, @role, @h, @s, 1)",
                        new { t = me.TenantId, email = d.Email, mobile, name = d.Name, role = d.Role, h = d.Hash, s = d.Salt }, tx);
                }
                catch (SqlException e) when (e.Number is 2601 or 2627) { throw new ApiException(409, "A user in this file was created by someone else just now. Check the file again."); }
                if (d.Role == "DOCTOR")
                {
                    var prefix = new string(G(r, "last_name").Where(char.IsAsciiLetter).Take(3).ToArray()).ToUpperInvariant();
                    await c.ExecuteAsync("INSERT clinic.Doctor (TenantId, UserId, Name, PrcNo, Specialty, QueuePrefix) VALUES (@t, @u, @n, @prc, N'General', @prefix)",
                        new { t = me.TenantId, u = id, n = d.Name, prc = G(r, "doctor_prc_no"), prefix = prefix.Length == 0 ? null : prefix }, tx);
                }
                var inviteToken = await PasswordResets.IssueAsync(c, id, "INVITE", TimeSpan.FromDays(3), tx);
                await c.NotifyAsync(me.TenantId, "EMAIL", d.Email, "invite", new { name = d.Name, url = PasswordResets.Link(inviteToken) }, tx: tx);
                made.Add(new Created { Entity = "USER", Id = id });
            }
            return made;
        }
    }

    // ================= patients =================
    sealed class PatientsPrep { public HashSet<string> Existing { get; set; } = new(StringComparer.OrdinalIgnoreCase); public HashSet<string> Classes { get; set; } = new(StringComparer.OrdinalIgnoreCase) { "NONE" }; }
    sealed class ExistingPatient { public string LastName { get; set; } = ""; public string FirstName { get; set; } = ""; public string? Birthdate { get; set; } public string? Mobile { get; set; } }
    static string PatientKey(string last, string first, string birth, string mobile) => $"p{last.ToLowerInvariant()}|{first.ToLowerInvariant()}|{birth}|{mobile}";

    sealed class PatientsSpec : Spec
    {
        public override string[] Cols => ["first_name", "last_name", "birthdate", "mobile"];
        public override string Entity => "PATIENT";
        public override async Task<object?> PrepareAsync(SqlConnection c, DbTransaction? tx, Caller me, List<Dictionary<string, string>> rows)
        {
            var p = new PatientsPrep();
            foreach (var k in await c.QueryAsync<string>("SELECT PriorityClassCode FROM cfg.PriorityClass WHERE TenantId = @t", new { t = me.TenantId }, tx)) p.Classes.Add(k);
            var mobiles = rows.Select(r => Users.NormMobile(G(r, "mobile"))).Where(m => m.Length is > 0 and <= 20);
            foreach (var x in await ByJsonAsync<ExistingPatient>(c, tx, @"SELECT p.LastName, p.FirstName, CONVERT(VARCHAR(10), p.Birthdate, 23) AS Birthdate, p.Mobile FROM pat.Patient p JOIN OPENJSON(@j) WITH (v VARCHAR(20) '$') x ON p.Mobile = x.v WHERE p.TenantId = @t", mobiles, me.TenantId))
                p.Existing.Add(PatientKey(x.LastName, x.FirstName, x.Birthdate ?? "", x.Mobile ?? ""));
            return p;
        }
        static bool DateOk(string d) => Regex.IsMatch(d, @"^\d{4}-\d{2}-\d{2}$") && DateOnly.TryParseExact(d, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var dt) && dt <= DateOnly.FromDateTime(DateTime.UtcNow);
        public override Validation Validate(Dictionary<string, string> r, object? prep, HashSet<string> seen)
        {
            var p = (PatientsPrep)prep!; var v = new Validation(); var e = v.Errors;
            if (G(r, "first_name") == "") e.Add("first_name is required"); if (G(r, "last_name") == "") e.Add("last_name is required");
            if (!DateOk(G(r, "birthdate"))) e.Add("birthdate must be a past date as YYYY-MM-DD");
            if (!Users.MobileOk(G(r, "mobile"))) e.Add("mobile is not a valid PH number");
            var pc = G(r, "priority_class");
            if (pc != "" && !p.Classes.Contains(pc.ToUpperInvariant())) e.Add("priority_class is not one of your classes");
            if (Regex.IsMatch(pc, "SENIOR|PWD", RegexOptions.IgnoreCase) && G(r, "senior_or_pwd_id") == "") e.Add("senior_or_pwd_id is required for senior / PWD");
            if (G(r, "email") != "" && !EmailOk(G(r, "email"))) e.Add("email is not valid");
            TooLong(v, r, "first_name", 80); TooLong(v, r, "last_name", 80); TooLong(v, r, "middle_name", 80); TooLong(v, r, "email", 200); TooLong(v, r, "sex", 10); TooLong(v, r, "address", 200);
            TooLong(v, r, "external_mrn", 40); TooLong(v, r, "senior_or_pwd_id", 40);
            var m = Users.NormMobile(G(r, "mobile")); v.Key = PatientKey(G(r, "last_name"), G(r, "first_name"), G(r, "birthdate"), m);
            v.Duplicate = p.Existing.Contains(v.Key) ? "this patient already exists" : seen.Contains(v.Key) ? "duplicate patient in this file" : null;
            return v;
        }
        public override async Task<List<Created>> CreateAllAsync(SqlConnection c, DbTransaction tx, Caller me, List<(Dictionary<string, string> R, Validation V)> ok, object? prep)
        {
            var made = new List<Created>();
            foreach (var (r, _) in ok)
            {
                string? N(string k) => G(r, k) == "" ? null : G(r, k);
                var id = await c.ExecuteScalarAsync<int>(@"INSERT pat.Patient (TenantId, FirstName, LastName, MiddleName, Birthdate, Mobile, Email, Sex, Address, ExternalMrn, PriorityClass, IdNumber, Source, CreatedBy)
                    OUTPUT INSERTED.PatientId VALUES (@t, @f, @l, @mid, @b, @m, @e, @sex, @addr, @mrn, @pc, @idn, 'IMPORT', @by)",
                    new { t = me.TenantId, f = G(r, "first_name"), l = G(r, "last_name"), mid = N("middle_name"), b = DateTime.ParseExact(G(r, "birthdate"), "yyyy-MM-dd", CultureInfo.InvariantCulture), m = Users.NormMobile(G(r, "mobile")), e = N("email"),
                        sex = N("sex"), addr = N("address"), mrn = N("external_mrn"), pc = (N("priority_class") ?? "NONE").ToUpperInvariant(), idn = N("senior_or_pwd_id"), by = me.AuditUserId }, tx);
                made.Add(new Created { Entity = "PATIENT", Id = id });
            }
            return made;
        }
    }

    // ================= rooms =================
    sealed class BranchRow { public int BranchId { get; set; } public string? Code { get; set; } }
    sealed class ClinicRow { public int ClinicId { get; set; } public int BranchId { get; set; } public string Code { get; set; } = ""; }
    sealed class ServiceRow { public int ServiceId { get; set; } public int BranchId { get; set; } public string Code { get; set; } = ""; }
    sealed class RoomKey { public int BranchId { get; set; } public string Code { get; set; } = ""; }
    sealed class RoomsPrep { public List<BranchRow> Branches { get; set; } = []; public List<ClinicRow> Clinics { get; set; } = []; public List<ServiceRow> Services { get; set; } = []; public HashSet<string> Rooms { get; set; } = new(StringComparer.OrdinalIgnoreCase); }
    sealed class RoomData { public int BranchId { get; set; } public int? ClinicId { get; set; } public List<int> Services { get; set; } = []; }

    sealed class RoomsSpec : Spec
    {
        public override string[] Cols => ["branch_code", "room_code", "display_name"];
        public override string Entity => "ROOM";
        public override async Task<object?> PrepareAsync(SqlConnection c, DbTransaction? tx, Caller me, List<Dictionary<string, string>> rows)
        {
            var p = new RoomsPrep
            {
                Branches = (await c.QueryAsync<BranchRow>("SELECT BranchId, Code FROM org.Branch WHERE TenantId = @t", new { t = me.TenantId }, tx)).ToList(),
                Clinics = (await c.QueryAsync<ClinicRow>("SELECT ClinicId, BranchId, Code FROM clinic.Clinic WHERE TenantId = @t", new { t = me.TenantId }, tx)).ToList(),
                Services = (await c.QueryAsync<ServiceRow>("SELECT ServiceId, BranchId, Code FROM cfg.Service WHERE TenantId = @t AND IsActive = 1 ORDER BY ServiceId", new { t = me.TenantId }, tx)).ToList(),
            };
            foreach (var x in await c.QueryAsync<RoomKey>("SELECT BranchId, Code FROM cfg.ServicePoint WHERE TenantId = @t AND Code IS NOT NULL", new { t = me.TenantId }, tx)) p.Rooms.Add($"{x.BranchId}|{x.Code}");
            return p;
        }
        public override Validation Validate(Dictionary<string, string> r, object? prep, HashSet<string> seen)
        {
            var p = (RoomsPrep)prep!; var v = new Validation(); var e = v.Errors; var data = new RoomData();
            var br = p.Branches.FirstOrDefault(b => string.Equals(b.Code, G(r, "branch_code"), StringComparison.OrdinalIgnoreCase) && G(r, "branch_code") != "");
            if (br is null) e.Add("branch_code is not set up"); else data.BranchId = br.BranchId;
            if (G(r, "room_code") == "") e.Add("room_code is required"); if (G(r, "display_name") == "") e.Add("display_name is required");
            if (G(r, "clinic_code") != "")
            {
                var cl = br is null ? null : p.Clinics.FirstOrDefault(x => x.BranchId == br.BranchId && string.Equals(x.Code, G(r, "clinic_code"), StringComparison.OrdinalIgnoreCase));
                if (cl is null) e.Add("clinic_code is not set up in that branch"); else data.ClinicId = cl.ClinicId;
            }
            foreach (var code in G(r, "services").Split(';').Select(s => s.Trim()).Where(s => s != ""))
            {
                var sv = p.Services.Where(s => string.Equals(s.Code, code, StringComparison.OrdinalIgnoreCase)).OrderBy(s => br is not null && s.BranchId == br.BranchId ? 0 : 1).FirstOrDefault();
                if (sv is null) e.Add("services lists a service that does not exist"); else data.Services.Add(sv.ServiceId);
            }
            TooLong(v, r, "room_code", 20); TooLong(v, r, "display_name", 60); TooLong(v, r, "spoken_name_en", 60); TooLong(v, r, "spoken_name_fil", 60);
            v.Key = $"r{G(r, "branch_code").ToUpperInvariant()}|{G(r, "room_code").ToUpperInvariant()}";
            v.Duplicate = br is not null && p.Rooms.Contains($"{br.BranchId}|{G(r, "room_code")}") ? "this room code already exists" : seen.Contains(v.Key) ? "duplicate room in this file" : null;
            v.Data = data; return v;
        }
        public override async Task<List<Created>> CreateAllAsync(SqlConnection c, DbTransaction tx, Caller me, List<(Dictionary<string, string> R, Validation V)> ok, object? prep)
        {
            var made = new List<Created>();
            foreach (var (r, v) in ok)
            {
                var d = (RoomData)v.Data!;
                var id = await c.ExecuteScalarAsync<int>("INSERT cfg.ServicePoint (TenantId, BranchId, Name, ClinicId, Code) OUTPUT INSERTED.ServicePointId VALUES (@t, @b, @n, @cl, @code)",
                    new { t = me.TenantId, b = d.BranchId, n = G(r, "display_name"), cl = d.ClinicId, code = G(r, "room_code") }, tx);
                foreach (var s in d.Services.Distinct()) await c.ExecuteAsync("INSERT cfg.ServicePointService (ServicePointId, ServiceId, TenantId) VALUES (@id, @s, @t)", new { id, s, t = me.TenantId }, tx);
                if (G(r, "spoken_name_en") != "" || G(r, "spoken_name_fil") != "")
                    await c.ExecuteAsync("INSERT cfg.Setting (TenantId, ScopeType, ScopeId, SettingKey, ValueJson) VALUES (@t, 'ROOM', @id, 'spokenName', @j)",
                        new { t = me.TenantId, id, j = JsonSerializer.Serialize(new { en = G(r, "spoken_name_en") == "" ? null : G(r, "spoken_name_en"), fil = G(r, "spoken_name_fil") == "" ? null : G(r, "spoken_name_fil") }) }, tx);
                made.Add(new Created { Entity = "ROOM", Id = id });
            }
            return made;
        }
    }

    // ================= undo =================
    /// Removes what a batch created and nothing that has been used since. Each item is deleted inside a savepoint: if the database refuses (something else points at it) the item stays.
    public static async Task<bool> TryRemoveAsync(SqlConnection c, SqlTransaction tx, string entity, int id)
    {
        tx.Save("item");
        try
        {
            switch (entity)
            {
                case "USER":
                    if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM sec.AuditLog WHERE UserId = @id", new { id }, tx) > 0) { tx.Rollback("item"); return false; }     // they have acted in the system
                    await c.ExecuteAsync("DELETE sec.PushToken WHERE UserId = @id; DELETE dc FROM clinic.DoctorClinic dc JOIN clinic.Doctor d ON d.DoctorId = dc.DoctorId WHERE d.UserId = @id; DELETE clinic.Doctor WHERE UserId = @id; DELETE sec.PasswordReset WHERE UserId = @id; DELETE sec.UserAccount WHERE UserId = @id", new { id }, tx);
                    break;
                case "PATIENT":
                    if (await c.ExecuteScalarAsync<int>(@"SELECT (SELECT COUNT(*) FROM pat.Document WHERE PatientId = @id) + (SELECT COUNT(*) FROM pat.Patient WHERE PatientId = @id AND UserId IS NOT NULL) + (SELECT COUNT(*) FROM bill.Bill WHERE PatientId = @id)", new { id }, tx) > 0) { tx.Rollback("item"); return false; }
                    await c.ExecuteAsync("DELETE pat.ClaimCode WHERE PatientId = @id; DELETE pat.Patient WHERE PatientId = @id", new { id }, tx);
                    break;
                case "ROOM":
                    if (await c.ExecuteScalarAsync<int>("SELECT (SELECT COUNT(*) FROM q.Ticket WHERE ServicePointId = @id) + (SELECT COUNT(*) FROM cfg.ServicePoint WHERE ServicePointId = @id AND CurrentTicketId IS NOT NULL)", new { id }, tx) > 0) { tx.Rollback("item"); return false; }
                    await c.ExecuteAsync("DELETE cfg.Setting WHERE ScopeType = 'ROOM' AND ScopeId = @id; DELETE cfg.ServicePointService WHERE ServicePointId = @id; DELETE cfg.ServicePoint WHERE ServicePointId = @id", new { id }, tx);
                    break;
                default: tx.Rollback("item"); return false;
            }
            return true;
        }
        catch (SqlException e) when (e.Number == 547) { tx.Rollback("item"); return false; }
    }
}
