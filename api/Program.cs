using System.Text.Json;
using System.Threading.RateLimiting;
using ClinicQ.Api.Hubs;
using ClinicQ.Api.Modules;
using ClinicQ.Api.Services;
using Dapper;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Extensions.FileProviders;
using Microsoft.Data.SqlClient;
using Microsoft.IdentityModel.Tokens;

var b = WebApplication.CreateBuilder(args);
var modules = ModuleLoader.Discover();

var tokens = new TokenService(b.Configuration, b.Environment, LoggerFactory.Create(l => l.AddConsole()).CreateLogger<TokenService>());
b.Services.AddSingleton<SseBroadcaster>().AddSingleton<Db>().AddSingleton<TenantResolver>().AddSingleton(tokens);
b.Services.AddHostedService<EventPump>().AddHostedService<NotificationDispatcher>().AddHostedService<BootstrapAdmin>();
b.Services.AddHttpClient();
b.Services.AddSignalR();
b.Services.AddCors(o => o.AddDefaultPolicy(p => p.WithOrigins(b.Configuration.GetSection("Cors:Origins").Get<string[]>() ?? []).AllowAnyHeader().AllowAnyMethod().AllowCredentials()));
b.Services.ConfigureHttpJsonOptions(o => { o.SerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.CamelCase; o.SerializerOptions.Converters.Add(new UtcDateTimeConverter()); o.SerializerOptions.Converters.Add(new FlexibleIntConverter()); o.SerializerOptions.Converters.Add(new FlexibleNullableIntConverter()); o.SerializerOptions.DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.Never; });

// Tokens: our own HS256 tokens (Jwt:Secret), or an external identity provider (Jwt:Authority).
b.Services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme).AddJwtBearer(o =>
{
    o.MapInboundClaims = false;
    var authority = b.Configuration["Jwt:Authority"];
    if (!string.IsNullOrEmpty(authority)) { o.Authority = authority; o.Audience = tokens.Audience; }
    else o.TokenValidationParameters = new TokenValidationParameters
    {
        ValidIssuer = TokenService.Issuer, ValidAudience = tokens.Audience, IssuerSigningKey = tokens.Key, ValidateIssuerSigningKey = true,
        RoleClaimType = "role", NameClaimType = "name", ClockSkew = TimeSpan.FromSeconds(30),
    };
});
b.Services.AddAuthorization();

// Rate limits (per client address): public/login routes 60 a minute, ticket issue 20. Set RateLimit:Enabled=false only for tests.
var limitOn = b.Configuration.GetValue("RateLimit:Enabled", true);
b.Services.AddRateLimiter(o =>
{
    o.RejectionStatusCode = 429;
    o.OnRejected = async (ctx, ct) => { ctx.HttpContext.Response.ContentType = "application/json"; await ctx.HttpContext.Response.WriteAsync("{\"error\":\"Too many requests. Please slow down.\"}", ct); };
    RateLimitPartition<string> Part(HttpContext c, int n) => limitOn
        ? RateLimitPartition.GetFixedWindowLimiter(c.Connection.RemoteIpAddress?.ToString() ?? "?", _ => new FixedWindowRateLimiterOptions { PermitLimit = n, Window = TimeSpan.FromMinutes(1) })
        : RateLimitPartition.GetNoLimiter("-");
    o.AddPolicy("public", c => Part(c, 60));
    o.AddPolicy("tickets", c => Part(c, 20));
});
b.Services.Configure<ForwardedHeadersOptions>(o => { o.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto; o.KnownIPNetworks.Clear(); o.KnownProxies.Clear(); });

foreach (var m in modules) m.ConfigureServices(b.Services, b.Configuration);
var app = b.Build();

app.UseForwardedHeaders();
// One place turns every failure into { error: "..." } with the right status, so no stack trace or SQL text ever reaches a client.
app.Use(async (ctx, next) =>
{
    ctx.Response.Headers["X-Content-Type-Options"] = "nosniff"; ctx.Response.Headers["Referrer-Policy"] = "no-referrer"; ctx.Response.Headers["X-Frame-Options"] = "DENY";
    try { await next(); }
    catch (ApiException e) { await Fail(ctx, e.Status, e.Message, e.Extra); }
    catch (SqlException e) when (e.Number is >= 50000 and < 60000) { await Fail(ctx, e.Number is 50001 or 50002 or 50010 ? 404 : e.Number == 50003 ? 400 : 409, e.Message, null); }
    catch (SqlException e) when (e.Number is 1205 or -2) { app.Logger.LogWarning("database busy: {N}", e.Number); ctx.Response.Headers["Retry-After"] = "1"; await Fail(ctx, 503, "The system is busy. Please try again.", null); }   // deadlock victim or timeout: nothing was changed, the client may retry
    catch (SqlException e) when (e.Number is 2601 or 2627) { app.Logger.LogInformation("duplicate: {M}", e.Message); await Fail(ctx, 409, "That already exists", null); }
    catch (Exception e) when (e is BadHttpRequestException or JsonException) { await Fail(ctx, 400, "Bad request body", null); }
    catch (Exception e) when (e is not OperationCanceledException) { app.Logger.LogError(e, "unhandled"); await Fail(ctx, 500, "Something went wrong", null); }
});
static async Task Fail(HttpContext ctx, int status, string msg, object? extra)
{
    if (ctx.Response.HasStarted) return;
    ctx.Response.Clear(); ctx.Response.StatusCode = status; ctx.Response.ContentType = "application/json";
    var body = new Dictionary<string, object?> { ["error"] = msg };
    if (extra is not null) foreach (var p in extra.GetType().GetProperties()) body[char.ToLowerInvariant(p.Name[0]) + p.Name[1..]] = p.GetValue(extra);
    await ctx.Response.WriteAsync(JsonSerializer.Serialize(body));
}

// Optional: serve the web pages (kiosk, TV, staff console, patient site: the "tv" folder) from this same API. Set Web:Root to that folder. Leave empty if a web server does it.
var webRoot = b.Configuration["Web:Root"];
if (!string.IsNullOrEmpty(webRoot) && Directory.Exists(webRoot))
{
    var files = new PhysicalFileProvider(Path.GetFullPath(webRoot));
    app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = files });
    app.UseStaticFiles(new StaticFileOptions { FileProvider = files, OnPrepareResponse = c => c.Context.Response.Headers["Cache-Control"] = "no-cache" });
}
app.UseCors(); app.UseRateLimiter(); app.UseAuthentication(); app.UseAuthorization();
app.MapHub<QueueHub>("/hub/queue");
foreach (var m in modules) m.Map(app);
app.Run();

public partial class Program;
