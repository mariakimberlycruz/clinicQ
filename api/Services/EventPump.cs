using Dapper;
using Microsoft.AspNetCore.SignalR;
using ClinicQ.Api.Hubs;

namespace ClinicQ.Api.Services;

/// Fan-out for the Server-Sent-Events endpoint (/events) used by the TV board and web pages (same contract as the dev server).
/// Each subscriber sees only its own tenant's events.
public sealed class SseBroadcaster
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<Guid, (int Tenant, System.Threading.Channels.Channel<string> Ch)> _subs = new();
    public (Guid, System.Threading.Channels.ChannelReader<string>) Subscribe(int tenant) { var ch = System.Threading.Channels.Channel.CreateUnbounded<string>(); var id = Guid.NewGuid(); _subs[id] = (tenant, ch); return (id, ch.Reader); }
    public void Unsubscribe(Guid id) { if (_subs.TryRemove(id, out var s)) s.Ch.Writer.TryComplete(); }
    public void Publish(int tenant, object ev) { var m = System.Text.Json.JsonSerializer.Serialize(ev, new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web)); foreach (var s in _subs.Values) if (s.Tenant == tenant) s.Ch.Writer.TryWrite(m); }
}

/// Reads new rows from q.QueueEvent (all tenants) and pushes them to SignalR groups and SSE subscribers. Polling is enough for Release 1
/// (single API instance); a later release adds a Redis backplane for scale-out (BRS 7.2).
public sealed class EventPump(Db db, IHubContext<QueueHub> hub, SseBroadcaster sse, ILogger<EventPump> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        long last = 0;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await using var c = await db.OpenPlatformAsync();
                if (last == 0) last = await c.ExecuteScalarAsync<long?>("SELECT MAX(EventId) FROM q.QueueEvent") ?? 0;   // start from "now"
                var rows = (await c.QueryAsync<EventRow>(
                    @"SELECT e.EventId, e.TenantId, e.EventType AS Type, e.ServicePointId, e.PayloadJson, t.TicketNo, t.PriorityClassCode, t.ServicePointId AS TicketServicePointId
                      FROM q.QueueEvent e LEFT JOIN q.Ticket t ON t.TicketId = e.TicketId WHERE e.EventId > @last ORDER BY e.EventId", new { last })).ToList();
                foreach (var r in rows)
                {
                    await hub.Clients.Group($"tenant-{r.TenantId}").SendAsync("event", r, ct);
                    sse.Publish(r.TenantId, new { id = r.EventId, type = r.Type, servicePoint = Field(r.PayloadJson, "servicePoint"), status = Field(r.PayloadJson, "status"),
                        ticket = r.TicketNo is null ? null : new { ticketNo = r.TicketNo, priorityClass = r.PriorityClassCode, servicePointId = r.TicketServicePointId ?? r.ServicePointId } });
                    last = r.EventId;
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException) { log.LogWarning(ex, "event pump"); }
            await Task.Delay(400, ct);
        }
    }
    static string? Field(string? json, string name) { try { return json is null ? null : System.Text.Json.JsonDocument.Parse(json).RootElement.GetProperty(name).GetString(); } catch { return null; } }
    public record EventRow(long EventId, int TenantId, string Type, int? ServicePointId, string? PayloadJson, string? TicketNo, string? PriorityClassCode, int? TicketServicePointId);
}
