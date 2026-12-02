using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

/// Settings of the online consultation module.
///  Paymongo:SecretKey / Paymongo:Url   real PayMongo when the key is set, otherwise the local mock (Development only)
///  Paymongo:WebhookSecret              HMAC secret of the webhook signature (Development falls back to "whsec_dev"; elsewhere no webhook is accepted without it)
///  Jitsi:Host / Jitsi:AppId / Jitsi:Secret   self-hosted Jitsi (Development falls back to a dev secret; elsewhere video is off until it is set)
public sealed class OnlineConfig(IConfiguration cfg, IHostEnvironment env, TokenService tokens)
{
    public bool IsDev => env.IsDevelopment();
    public bool ShowMockPay => env.IsDevelopment() && cfg.GetValue<bool>("Dev:ShowOtp");
    public string? PaymongoKey => string.IsNullOrWhiteSpace(cfg["Paymongo:SecretKey"]) ? null : cfg["Paymongo:SecretKey"];
    public string PaymongoUrl => (string.IsNullOrWhiteSpace(cfg["Paymongo:Url"]) ? "https://api.paymongo.com" : cfg["Paymongo:Url"]!).TrimEnd('/');
    public string? WebhookSecret => !string.IsNullOrWhiteSpace(cfg["Paymongo:WebhookSecret"]) ? cfg["Paymongo:WebhookSecret"] : env.IsDevelopment() ? "whsec_dev" : null;
    public string JitsiHost => string.IsNullOrWhiteSpace(cfg["Jitsi:Host"]) ? "meet.example.org" : cfg["Jitsi:Host"]!;
    public string JitsiAppId => string.IsNullOrWhiteSpace(cfg["Jitsi:AppId"]) ? "clinicq" : cfg["Jitsi:AppId"]!;
    public string? JitsiSecret => !string.IsNullOrWhiteSpace(cfg["Jitsi:Secret"]) ? cfg["Jitsi:Secret"] : env.IsDevelopment() ? "dev-jitsi-secret" : null;

    static string B64(byte[] b) => Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    static byte[] Concat(byte[] a, byte[] b) => [.. a, .. b];
    static string Hex(byte[] b) => Convert.ToHexString(b).ToLowerInvariant();

    /// A signed (HS256) token for one visit and one person. The doctor is the moderator; recording and livestreaming are off.
    public string JitsiToken(string room, string name, bool moderator)
    {
        var secret = JitsiSecret ?? throw new ApiException(503, "Video visits are not set up yet");
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var h = B64(JsonSerializer.SerializeToUtf8Bytes(new { alg = "HS256", typ = "JWT" }));
        var p = B64(JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object>
        {
            ["aud"] = "jitsi", ["iss"] = JitsiAppId, ["sub"] = JitsiHost, ["room"] = room, ["exp"] = now + 7200, ["nbf"] = now - 10,
            ["context"] = new { user = new { name, moderator } }, ["moderator"] = moderator, ["features"] = new { recording = false, livestreaming = false },
        }));
        return $"{h}.{p}.{B64(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes($"{h}.{p}")))}";
    }

    /// Verification code of a prescription: HMAC of its id under a key derived from the API's token secret with its own label (so it is not the token key itself).
    public string RxCode(int rxId)
    {
        var key = HMACSHA256.HashData(tokens.Key.Key, Encoding.UTF8.GetBytes("clinicq/rx-verify/v1"));
        return Hex(HMACSHA256.HashData(key, Encoding.UTF8.GetBytes("rx:" + rxId)))[..10].ToUpperInvariant();
    }

    // ---- PayMongo webhook signature: t=timestamp,te=<test hmac>,li=<live hmac>; hmac = HMAC-SHA256 of "t.rawBody" ----
    public string SignWebhook(byte[] raw, long? t = null)
    {
        var secret = WebhookSecret ?? throw new ApiException(503, "Webhook secret is not set");
        var ts = t ?? DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var mac = HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Concat(Encoding.UTF8.GetBytes($"{ts}."), raw));
        return $"t={ts},te={Hex(mac)},li=";
    }
    public bool SignatureOk(string? header, byte[] raw)
    {
        var secret = WebhookSecret; if (secret is null || string.IsNullOrEmpty(header)) return false;
        var parts = new Dictionary<string, string>();
        foreach (var x in header.Split(',')) { var i = x.IndexOf('='); if (i > 0) parts[x[..i].Trim()] = x[(i + 1)..].Trim(); }
        if (!parts.TryGetValue("t", out var t) || !long.TryParse(t, out var ts)) return false;
        if (Math.Abs(DateTimeOffset.UtcNow.ToUnixTimeSeconds() - ts) > 300) return false;
        var good = Encoding.ASCII.GetBytes(Hex(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Concat(Encoding.UTF8.GetBytes($"{t}."), raw))));
        var ok = false;   // both candidates are always compared, in constant time
        foreach (var k in new[] { "te", "li" })
        {
            var got = parts.TryGetValue(k, out var v) ? Encoding.ASCII.GetBytes(v) : [];
            if (got.Length == good.Length && CryptographicOperations.FixedTimeEquals(got, good)) ok = true;
        }
        return ok;
    }
}

/// PayMongo behind a small adapter: the real API when Paymongo:SecretKey is set (base URL Paymongo:Url), otherwise a local mock that behaves the same way.
/// NOT tested against a live PayMongo account; the tests run it against a local fake server.
public sealed class OnlineGateway(OnlineConfig cfg, IHttpClientFactory http)
{
    HttpRequestMessage Req(string path, object body) => new(HttpMethod.Post, cfg.PaymongoUrl + path)
    {
        Headers = { { "Authorization", "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes(cfg.PaymongoKey + ":")) } },
        Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json"),
    };

    async Task<JsonDocument> SendAsync(HttpRequestMessage req, string failure)
    {
        try
        {
            using var client = http.CreateClient(); client.Timeout = TimeSpan.FromSeconds(15);
            using var res = await client.SendAsync(req);
            var text = await res.Content.ReadAsStringAsync();
            if (!res.IsSuccessStatusCode) throw new ApiException(502, failure);   // the provider's own error text is never passed on
            return JsonDocument.Parse(text);
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or JsonException) { throw new ApiException(502, failure); }
    }

    public async Task<(string Id, string Url)> CreateCheckoutAsync(long amountCents, string description, string reference, string successUrl, string cancelUrl)
    {
        if (cfg.PaymongoKey is null)
        {
            if (!cfg.IsDev) throw new ApiException(503, "Online payments are not set up yet");
            var id = "cs_mock_" + Convert.ToHexString(RandomNumberGenerator.GetBytes(6)).ToLowerInvariant(); return (id, $"/pay-mock.html?cs={id}");
        }
        using var doc = await SendAsync(Req("/v1/checkout_sessions", new
        {
            data = new { attributes = new { line_items = new[] { new { currency = "PHP", amount = amountCents, name = description, quantity = 1 } }, payment_method_types = new[] { "gcash", "card", "paymaya", "grab_pay" },
                success_url = successUrl, cancel_url = cancelUrl, description, reference_number = reference, send_email_receipt = false } },
        }), "Payment provider error");
        try { var d = doc.RootElement.GetProperty("data"); return (d.GetProperty("id").GetString()!, d.GetProperty("attributes").GetProperty("checkout_url").GetString()!); }
        catch (Exception e) when (e is KeyNotFoundException or InvalidOperationException) { throw new ApiException(502, "Payment provider error"); }
    }

    public async Task RefundAsync(string paymentRef, long amountCents, string reason)
    {
        if (cfg.PaymongoKey is null) return;   // mock: nothing to call
        using var _ = await SendAsync(Req("/v1/refunds", new { data = new { attributes = new { amount = amountCents, payment_id = paymentRef, reason = "others", notes = reason } } }), "Refund failed at the payment provider");
    }
}

public static class OnlineRefunds
{
    /// Refund one paid online payment. The row is claimed first (PAID -> REFUNDING) so only one caller refunds it; on a provider error it goes back to PAID and the job tries again.
    public static async Task<bool> RefundAsync(SqlConnection c, OnlineGateway gw, string checkoutId, string reason, string auditAction, ILogger? log = null)
    {
        var p = await c.QueryFirstOrDefaultAsync<PayRow>("UPDATE tele.OnlinePayment SET Status = 'REFUNDING', UpdatedAt = SYSUTCDATETIME() OUTPUT inserted.CheckoutId, inserted.TenantId, inserted.AppointmentId, inserted.AmountCentavos, inserted.ProviderRef, deleted.Status AS PrevStatus WHERE CheckoutId = @checkoutId AND Status IN ('PAID', 'LATE')", new { checkoutId });
        if (p is null) return false;
        try
        {
            await gw.RefundAsync(p.ProviderRef ?? p.CheckoutId, p.AmountCentavos, reason);
            await using var tx = await c.BeginTransactionAsync();
            await c.ExecuteAsync("UPDATE tele.OnlinePayment SET Status = 'REFUNDED', RefundedCentavos = AmountCentavos, UpdatedAt = SYSUTCDATETIME() WHERE CheckoutId = @checkoutId", new { checkoutId }, tx);
            await c.AuditAsync(null, auditAction, "Appointment", p.AppointmentId, new { amountCents = p.AmountCentavos }, tx, p.TenantId);
            if (p.PrevStatus == "LATE") await c.ExecuteAsync("UPDATE appt.Appointment SET NeedsRefund = 0, UpdatedAt = SYSUTCDATETIME() WHERE AppointmentId = @a", new { a = p.AppointmentId }, tx);   // the money went back: nothing left to refund
            await tx.CommitAsync(); return true;
        }
        catch (Exception e) when (e is ApiException or SqlException)
        {
            log?.LogWarning("refund of {Checkout} failed: {Msg}", checkoutId, e.Message);
            await c.ExecuteAsync("UPDATE tele.OnlinePayment SET Status = @prev, UpdatedAt = SYSUTCDATETIME() WHERE CheckoutId = @checkoutId AND Status = 'REFUNDING'", new { checkoutId, prev = p.PrevStatus });
            await c.AuditAsync(null, "payment.refund.failed", "Appointment", p.AppointmentId, new { amountCents = p.AmountCentavos }, null, p.TenantId);
            return false;
        }
    }
    sealed class PayRow { public string CheckoutId { get; set; } = ""; public int TenantId { get; set; } public int AppointmentId { get; set; } public long AmountCentavos { get; set; } public string? ProviderRef { get; set; } public string PrevStatus { get; set; } = "PAID"; }
}
