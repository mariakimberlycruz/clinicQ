using System.Text.Json;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

/// Message texts (English + Filipino), written to sys2.Notification. NotificationDispatcher delivers them.
/// Without credentials, messages stay in the outbox (visible to admins) and nothing is sent.
public static class Notifier
{
    static string S(JsonElement d, string k) => d.ValueKind == JsonValueKind.Object && d.TryGetProperty(k, out var v) ? (v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : v.ToString()) : "";

    static readonly Dictionary<string, Func<JsonElement, (string En, string Fil)>> T = new()
    {
        ["otp"] = d => ($"Your ClinicQ code is {S(d, "code")}. It expires in 5 minutes. Do not share it.", $"Ang iyong ClinicQ code ay {S(d, "code")}. Mag-eexpire ito sa loob ng 5 minuto. Huwag itong ibahagi."),
        ["appointment.confirmed"] = d => ($"Booked: {(S(d, "doctor") is { Length: > 0 } dr ? "Dr. " + System.Text.RegularExpressions.Regex.Replace(dr, @"^Dr\.?\s*", "", System.Text.RegularExpressions.RegexOptions.IgnoreCase) + ", " : "")}{S(d, "when")}.", $"Naka-book na: {S(d, "when")}."),
        ["appointment.reminder"] = d => ($"Reminder: your appointment is {(S(d, "in") == "1h" ? "in 1 hour" : "tomorrow")} ({S(d, "when")}).", $"Paalala: ang iyong appointment ay {(S(d, "in") == "1h" ? "sa loob ng 1 oras" : "bukas")} ({S(d, "when")})."),
        ["appointment.moved"] = d => ($"Your appointment was moved to {S(d, "when")}.", $"Inilipat ang iyong appointment sa {S(d, "when")}."),
        ["doctor.delay"] = d => ($"Ticket {S(d, "ticketNo")}: the doctor is running about {S(d, "minutes")} minutes late.", $"Ticket {S(d, "ticketNo")}: mga {S(d, "minutes")} minuto pong mahuhuli ang doktor."),
        ["session.closed"] = d => ($"Ticket {S(d, "ticketNo")} was cancelled because the clinic session closed. Please rebook.", $"Nakansela ang ticket {S(d, "ticketNo")} dahil nagsara na ang session. Pakibook muli."),
        ["waitlist.offer"] = d => ($"A slot opened ({S(d, "when")}). Open the app within {S(d, "minutes")} minutes to take it.", $"May bakanteng slot ({S(d, "when")}). Buksan ang app sa loob ng {S(d, "minutes")} minuto para makuha ito."),
        ["document.ready"] = d => ($"New in your records: {S(d, "title")}.", $"Bago sa iyong records: {S(d, "title")}."),
        ["document.link"] = d => ($"Your clinic shared a document. Open {S(d, "url")} (code and birthdate needed).", $"May ibinahaging dokumento ang klinika. Buksan ang {S(d, "url")} (kailangan ang code at birthdate)."),
        ["upload.received"] = d => ($"{S(d, "count")} new file(s) from a patient to review.", $"{S(d, "count")} bagong file mula sa pasyente na ire-review."),
        ["consult.waiting"] = d => ($"{S(d, "patient")} is in the online waiting room.", $"Nasa online waiting room na si {S(d, "patient")}."),
        ["invite"] = d => S(d, "url") is { Length: > 0 } u
            ? ($"You have been invited to ClinicQ{(S(d, "org") is { Length: > 0 } o ? " (" + o + ")" : "")}. Set your password here: {u}  The link works once and expires in 3 days.", $"Naimbitahan ka sa ClinicQ. Itakda ang iyong password dito: {u}  Isang beses lang magagamit ang link at mag-eexpire sa loob ng 3 araw.")
            : ($"You have been invited to ClinicQ{(S(d, "org") is { Length: > 0 } o2 ? " (" + o2 + ")" : "")}. Ask your administrator for a password link.", "Naimbitahan ka sa ClinicQ. Humingi ng password link sa iyong administrator."),
        ["password.reset"] = d => ($"Reset your ClinicQ password: {S(d, "url")}  The link works once and expires in {S(d, "minutes")} minutes. If you did not ask for this, ignore this message.", $"I-reset ang iyong ClinicQ password: {S(d, "url")}  Isang beses lang magagamit ang link at mag-eexpire sa loob ng {S(d, "minutes")} minuto. Kung hindi ikaw ang humiling nito, huwag itong pansinin."),
    };

    public static (string En, string Fil) Render(string template, JsonElement data) => T.TryGetValue(template, out var f) ? f(data) : (template, template);

    /// Queue a message. Call it inside the same transaction as the change that caused it.
    /// channel: SMS | PUSH | EMAIL. For PUSH, `to` is the user id.
    public static Task NotifyAsync(this SqlConnection c, int? tenantId, string channel, string? to, string template, object? data = null, int? patientId = null, System.Data.Common.DbTransaction? tx = null)
    {
        var el = JsonSerializer.SerializeToElement(data ?? new { });
        var (en, fil) = Render(template, el);
        return c.ExecuteAsync(@"INSERT sys2.Notification (TenantId, PatientId, Channel, Template, TextEn, TextFil, ToAddress, DataJson) VALUES (@t, @p, @ch, @tpl, @en, @fil, @to, @d)",
            new { t = tenantId, p = patientId, ch = channel, tpl = template, en, fil, to, d = el.GetRawText() }, tx);
    }
}

/// Delivers queued notifications: SMS through Semaphore (Notify:SemaphoreApiKey), push through Expo (Notify:ExpoPush=true).
/// Anything else stays visible in the outbox as OUTBOX_ONLY. NOT tested against live accounts.
public sealed class NotificationDispatcher(Db db, IHttpClientFactory http, IConfiguration cfg, ILogger<NotificationDispatcher> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try { await RunOnceAsync(ct); }
            catch (Exception ex) when (ex is not OperationCanceledException) { log.LogWarning(ex, "notification dispatcher"); }
            await Task.Delay(TimeSpan.FromSeconds(3), ct);
        }
    }

    record Row(long NotificationId, string Channel, string? ToAddress, string Template, string TextEn, string TextFil);

    public async Task RunOnceAsync(CancellationToken ct)
    {
        await using var c = await db.OpenPlatformAsync();
        var rows = (await c.QueryAsync<Row>("SELECT TOP (20) NotificationId, Channel, ToAddress, Template, TextEn, TextFil FROM sys2.Notification WHERE Status = 'QUEUED' ORDER BY NotificationId")).ToList();
        foreach (var r in rows)
        {
            // claim the row so a second API instance does not send it twice
            if (await c.ExecuteAsync("UPDATE sys2.Notification SET Status = 'SENDING' WHERE NotificationId = @id AND Status = 'QUEUED'", new { id = r.NotificationId }) == 0) continue;
            string status;
            try { status = await DeliverAsync(c, r, ct); } catch (Exception ex) when (ex is not OperationCanceledException) { log.LogWarning(ex, "delivery failed"); status = "FAILED"; }
            await c.ExecuteAsync("UPDATE sys2.Notification SET Status = @s, SentAt = CASE WHEN @s = 'SENT' THEN SYSUTCDATETIME() END WHERE NotificationId = @id", new { s = status, id = r.NotificationId });
        }
    }

    async Task<string> DeliverAsync(SqlConnection c, Row r, CancellationToken ct)
    {
        var client = http.CreateClient(); client.Timeout = TimeSpan.FromSeconds(10);
        var key = cfg["Notify:SemaphoreApiKey"];
        if (r.Channel == "SMS" && !string.IsNullOrEmpty(key) && !string.IsNullOrEmpty(r.ToAddress))
        {
            var res = await client.PostAsync((cfg["Notify:SemaphoreUrl"] ?? "https://api.semaphore.co") + "/api/v4/messages",
                new FormUrlEncodedContent(new Dictionary<string, string> { ["apikey"] = key, ["number"] = r.ToAddress, ["message"] = r.TextEn, ["sendername"] = cfg["Notify:SmsSender"] ?? "ClinicQ" }), ct);
            return res.IsSuccessStatusCode ? "SENT" : "FAILED";
        }
        if (r.Channel == "EMAIL" && cfg["Notify:Smtp:Host"] is { Length: > 0 } host && !string.IsNullOrEmpty(r.ToAddress))
        {
            // Plain SMTP (Notify:Smtp:Host/Port/Ssl/User/Password/From). The subject is fixed per template, so nothing a user typed can reach a header.
            var subject = r.Template switch { "invite" => "You are invited to ClinicQ", "password.reset" => "Reset your ClinicQ password", _ => "ClinicQ" };
            using var mail = new System.Net.Mail.MailMessage(new System.Net.Mail.MailAddress(cfg["Notify:Smtp:From"] ?? "no-reply@clinicq.local", "ClinicQ"), new System.Net.Mail.MailAddress(r.ToAddress))
            { Subject = subject, Body = r.TextEn + "\r\n\r\n" + r.TextFil, BodyEncoding = System.Text.Encoding.UTF8, SubjectEncoding = System.Text.Encoding.UTF8 };
            using var smtp = new System.Net.Mail.SmtpClient(host, cfg.GetValue("Notify:Smtp:Port", 587)) { EnableSsl = cfg.GetValue("Notify:Smtp:Ssl", true), Timeout = 10000 };
            if (!string.IsNullOrEmpty(cfg["Notify:Smtp:User"])) smtp.Credentials = new System.Net.NetworkCredential(cfg["Notify:Smtp:User"], cfg["Notify:Smtp:Password"]);
            await smtp.SendMailAsync(mail, ct);
            return "SENT";
        }
        if (r.Channel == "PUSH" && cfg.GetValue<bool>("Notify:ExpoPush") && int.TryParse(r.ToAddress, out var uid))
        {
            var token = await c.ExecuteScalarAsync<string?>("SELECT Token FROM sec.PushToken WHERE UserId = @uid", new { uid });
            if (token is not null)
            {
                var res = await client.PostAsJsonAsync((cfg["Notify:ExpoUrl"] ?? "https://exp.host") + "/--/api/v2/push/send", new { to = token, title = "ClinicQ", body = r.TextEn }, ct);
                return res.IsSuccessStatusCode ? "SENT" : "FAILED";
            }
        }
        return "OUTBOX_ONLY";
    }
}
