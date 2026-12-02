using Microsoft.AspNetCore.SignalR;
using ClinicQ.Api.Services;
namespace ClinicQ.Api.Hubs;

/// Clients (TV, apps) join their organisation's group and receive "event" messages.
/// A logged-in client can only join its own organisation; an anonymous screen only the one its address belongs to (see TenantResolver).
public sealed class QueueHub(TenantResolver tenants) : Hub
{
    public Task Join(int tenantId)
    {
        var http = Context.GetHttpContext() ?? throw new HubException("Not allowed");
        if (tenantId != tenants.Resolve(http)) throw new HubException("Not allowed");
        return Groups.AddToGroupAsync(Context.ConnectionId, $"tenant-{tenantId}");
    }
}
