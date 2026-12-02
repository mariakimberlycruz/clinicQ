using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace ClinicQ.Api.Services;

/// One file in a request body (same shape as the dev server: name, mime, dataBase64, optional title).
public sealed record PatientsFileIn(string? Name, string? Mime, string? DataBase64, string? Title);

/// A file that passed every check and is ready to be written.
public sealed class PatientsPreparedFile
{
    public string DisplayName { get; init; } = ""; public string Mime { get; init; } = ""; public byte[] Bytes { get; init; } = []; public byte[] Sha256 { get; init; } = []; public string? Title { get; init; }
}

/// Files live on disk, never in the database. The name on disk is a random GUID; nothing a user typed ever reaches the path.
public sealed class PatientsFiles
{
    public const int MaxBytes = 10 * 1024 * 1024, MaxFiles = 10;
    static readonly Dictionary<string, byte[]> Magic = new() { ["application/pdf"] = [0x25, 0x50, 0x44, 0x46], ["image/png"] = [0x89, 0x50, 0x4E, 0x47], ["image/jpeg"] = [0xFF, 0xD8] };
    static readonly Regex Safe = new("^[0-9a-f]{32}$", RegexOptions.Compiled);
    readonly string dir;

    public PatientsFiles(IConfiguration cfg, IHostEnvironment env)
    {
        var p = cfg["Storage:Path"];
        dir = Path.GetFullPath(string.IsNullOrWhiteSpace(p) ? Path.Combine(env.ContentRootPath, "data", "files") : p);
        Directory.CreateDirectory(dir);
    }

    /// Same limits and messages as the dev server (PDF/JPG/PNG, magic bytes, 10 MB).
    public static PatientsPreparedFile Validate(PatientsFileIn? f)
    {
        if (f is null || string.IsNullOrEmpty(f.Name) || string.IsNullOrEmpty(f.DataBase64)) throw new ApiException(400, "Attach a file");
        if (f.Mime is null || !Magic.ContainsKey(f.Mime)) throw new ApiException(400, "Only PDF, JPG and PNG files are accepted");
        if (f.DataBase64.Length > 14_000_000) throw new ApiException(400, "File is larger than 10 MB");
        byte[] buf;
        try { buf = Convert.FromBase64String(f.DataBase64); } catch (FormatException) { throw new ApiException(400, "The file could not be read"); }
        if (buf.Length == 0) throw new ApiException(400, "The file is empty");
        if (buf.Length > MaxBytes) throw new ApiException(400, "File is larger than 10 MB");
        var m = Magic[f.Mime];
        if (buf.Length < m.Length || !buf.AsSpan(0, m.Length).SequenceEqual(m)) throw new ApiException(400, "The file content does not match its type");
        var name = Regex.Replace(f.Name, @"[^A-Za-z0-9_.\- ]", "_"); if (name.Length > 80) name = name[..80]; if (string.IsNullOrWhiteSpace(name)) name = "file";
        return new PatientsPreparedFile { DisplayName = name, Mime = f.Mime, Bytes = buf, Sha256 = SHA256.HashData(buf), Title = f.Title };
    }

    public async Task<string> SaveAsync(PatientsPreparedFile f)
    {
        var id = Guid.NewGuid().ToString("N");
        await using (var s = new FileStream(Path.Combine(dir, id), FileMode.CreateNew, FileAccess.Write, FileShare.None)) await s.WriteAsync(f.Bytes);
        return id;
    }

    public void TryDelete(IEnumerable<string> ids) { foreach (var id in ids) { try { if (Safe.IsMatch(id)) File.Delete(Path.Combine(dir, id)); } catch { /* best effort */ } } }

    /// Only a stored GUID name is ever combined with the directory.
    public async Task<byte[]> ReadAsync(string storagePath)
    {
        if (!Safe.IsMatch(storagePath)) throw new ApiException(404, "Document not found");
        var p = Path.Combine(dir, storagePath);
        if (!File.Exists(p)) throw new ApiException(404, "Document not found");
        return await File.ReadAllBytesAsync(p);
    }

    public static string NewToken() => Convert.ToBase64String(RandomNumberGenerator.GetBytes(18)).Replace('+', '-').Replace('/', '_').TrimEnd('=');
    /// What the database holds instead of a token: SHA-256 as 64 hex characters.
    public static string TokenKey(string token) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token)));
    /// Claim codes are stored as a 16-character prefix of their SHA-256 (the column is VARCHAR(16)).
    public static string ClaimKey(string code) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(code.Trim().ToUpperInvariant())))[..16];
}
