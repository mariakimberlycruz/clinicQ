using System.Text.Json;
using System.Text.Json.Serialization;

namespace ClinicQ.Api.Services;

/// Every DATETIME2 in the database is UTC. SqlClient hands them back with no zone, which JSON would write without a "Z" and browsers would read as local time.
/// This writes them as ISO-8601 UTC ("2026-12-01T08:30:00Z"), like the dev server, and reads incoming times as UTC instants.
public sealed class UtcDateTimeConverter : JsonConverter<DateTime>
{
    public override DateTime Read(ref Utf8JsonReader r, Type t, JsonSerializerOptions o) => DateTime.Parse(r.GetString()!, null, System.Globalization.DateTimeStyles.AdjustToUniversal | System.Globalization.DateTimeStyles.AssumeUniversal);
    public override void Write(Utf8JsonWriter w, DateTime v, JsonSerializerOptions o) =>
        w.WriteStringValue((v.Kind == DateTimeKind.Local ? v.ToUniversalTime() : DateTime.SpecifyKind(v, DateTimeKind.Utc)).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'"));
}

/// The pages treat ids as strings ("12"), so accept both 12 and "12" in request bodies.
public sealed class FlexibleIntConverter : JsonConverter<int>
{
    public override int Read(ref Utf8JsonReader r, Type t, JsonSerializerOptions o) =>
        r.TokenType == JsonTokenType.String ? (int.TryParse(r.GetString(), out var v) ? v : throw new JsonException("Not a number")) : r.GetInt32();
    public override void Write(Utf8JsonWriter w, int v, JsonSerializerOptions o) => w.WriteNumberValue(v);
}
public sealed class FlexibleNullableIntConverter : JsonConverter<int?>
{
    public override int? Read(ref Utf8JsonReader r, Type t, JsonSerializerOptions o) =>
        r.TokenType == JsonTokenType.Null ? null : r.TokenType == JsonTokenType.String ? (string.IsNullOrWhiteSpace(r.GetString()) ? null : int.TryParse(r.GetString(), out var v) ? v : throw new JsonException("Not a number")) : r.GetInt32();
    public override void Write(Utf8JsonWriter w, int? v, JsonSerializerOptions o) { if (v is null) w.WriteNullValue(); else w.WriteNumberValue(v.Value); }
}
