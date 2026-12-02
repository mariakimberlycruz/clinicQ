using System.Data.Common;
using System.Globalization;
using System.Text.Json;
using ClinicQ.Api.Services;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Modules;

/// Cashier billing: price list, bills, HMO/LOA, discount rule (on standby until set) with supervisor-approved manual discounts, VAT setting,
/// payments, receipts, refunds, void, daily Z-report. Money is whole centavos; the API speaks pesos (at most 2 decimals).
/// The payment ledger design and receipt numbering are described in db/040_billing_admin.sql.
public sealed class BillingModule : IModule
{
    static readonly string[] Cash = ["CASHIER", .. Roles.Admin];
    static readonly string[] Billers = ["CASHIER", "SECRETARY", "DOCTOR", .. Roles.Admin];

    record PriceIn(string? Code, string? Name, double? Price);
    record DiscountRuleIn(double? Percent, JsonElement? AppliesTo, bool? VatExempt, string? CombineWithHmo, string? EffectiveFrom);
    record VatIn(string? Mode, double? Rate);
    record BillIn(JsonElement? TicketId, JsonElement? PatientId, string? PatientName, JsonElement? ProviderId);
    record ItemIn(JsonElement? PriceId, int? Qty);
    record HmoIn(string? Company, string? LoaNumber, string? ValidUntil, double? Coverage);
    record DiscountIn(double? Percent, string? Reason, string? IdNumber, string? Category, int? ApproverUserId, string? ApproverPassword);
    record PayIn(string? Method, double? Amount, double? Tendered, string? Reference);
    record VoidIn(string? Reason, int? ApproverUserId, string? ApproverPassword);
    record RefundIn(double? Amount, string? Reason, int? ApproverUserId, string? ApproverPassword);

    // ---- small helpers ----
    /// Pesos with at most 2 decimals -> centavos (same rule as the dev server).
    static long Cents(double n, string label)
    {
        if (!double.IsFinite(n) || n < 0 || Math.Abs(n * 100 - Math.Round(n * 100, MidpointRounding.AwayFromZero)) > 1e-6) throw new ApiException(400, $"{label} must be a number with at most 2 decimals");
        if (n > 1e9) throw new ApiException(400, $"{label} is too large");
        return (long)Math.Round(n * 100, MidpointRounding.AwayFromZero);
    }
    static string PesoText(long cents) => BillingMath.Peso(cents).ToString("0.##", CultureInfo.InvariantCulture);
    static string Req(string? s, string field, int max)
    {
        if (string.IsNullOrWhiteSpace(s)) throw new ApiException(400, $"{field} is required");
        s = s.Trim(); if (s.Length > max) throw new ApiException(400, $"{field} is too long ({max} characters at most)"); return s;
    }
    static long? IdOf(JsonElement? e, string field)
    {
        if (e is null || e.Value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined) return null;
        var v = e.Value;
        if (v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n)) return n;
        if (v.ValueKind == JsonValueKind.String) { var s = v.GetString()!.Trim(); if (s.Length == 0) return null; if (long.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out n)) return n; }
        throw new ApiException(400, $"{field} is not valid");
    }
    static string Who(Caller me) => me.Dev ? "dev" : me.UserId.ToString();
    sealed class TicketRow { public string PriorityClassCode { get; set; } = "NONE"; public string? PatientName { get; set; } public int? PatientId { get; set; } }
    sealed class PriceRow { public int ItemId { get; set; } public string Code { get; set; } = ""; public string Name { get; set; } = ""; public long PriceCentavos { get; set; } }
    sealed class PayHead { public int BillId { get; set; } public string Method { get; set; } = ""; }
    sealed class MethodSum { public string Method { get; set; } = ""; public int Cnt { get; set; } public long Amount { get; set; } public long Refunded { get; set; } }
    sealed class DiscRow { public int BillId { get; set; } public string DiscountJson { get; set; } = ""; }

    /// A secretary may bill only with the `billing` permission (for the given doctor, or for any doctor when none is named). Everyone else passes.
    static async Task SecretaryGateAsync(SqlConnection c, Caller me, int? doctorId = null)
    {
        if (me.Role != "SECRETARY") return;
        if (doctorId is int d) await Perms.RequireSecretaryAsync(c, me, d, "billing", "You are not allowed to bill for this doctor");
        else if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM clinic.SecretaryAssignment WHERE UserId = @u AND CanCollectPayment = 1", new { u = me.UserId }) == 0)
            throw new ApiException(403, "You are not allowed to bill. Ask an admin to switch on billing for you.");
    }

    public void Map(WebApplication app)
    {
        // ---------- price list ----------
        app.MapGet("/api/billing/prices", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(Billers); await using var c = await db.OpenAsync(me.TenantId); await SecretaryGateAsync(c, me);
            var rows = await c.QueryAsync("SELECT CAST(ItemId AS VARCHAR(12)) AS id, Code AS code, Name AS name, PriceCentavos AS priceCents, IsActive AS active FROM bill.PriceItem ORDER BY ItemId");
            return Results.Ok(new { prices = rows });
        });
        app.MapPost("/api/billing/prices", async (HttpContext ctx, PriceIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin);
            var code = Req(b.Code, "code", 20); var name = Req(b.Name, "name", 120); if (b.Price is null) throw new ApiException(400, "price is required");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM bill.PriceItem WITH (UPDLOCK, HOLDLOCK) WHERE Code = @code", new { code }, tx) > 0) throw new ApiException(409, "Code already used");
            var cents = Cents(b.Price.Value, "Price"); int id;
            try { id = await c.ExecuteScalarAsync<int>("INSERT bill.PriceItem (TenantId, Code, Name, PriceCentavos) OUTPUT INSERTED.ItemId VALUES (@t, @code, @name, @cents)", new { t = me.TenantId, code, name, cents }, tx); }
            catch (SqlException e) when (e.Number is 2601 or 2627) { throw new ApiException(409, "Code already used"); }
            await c.AuditAsync(me, "price.create", "PriceItem", id, new { code, price = BillingMath.Peso(cents) }, tx); await tx.CommitAsync();
            return Results.Created($"/api/billing/prices/{id}", new { id = id.ToString(), code, name, priceCents = cents, active = true, price = BillingMath.Peso(cents) });
        });

        // ---------- settings: discount rule (standby until set) and VAT ----------
        app.MapPut("/api/settings/discount-rule", async (HttpContext ctx, DiscountRuleIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin);
            if (b.Percent is null) throw new ApiException(400, "percent is required"); if (b.AppliesTo is null) throw new ApiException(400, "appliesTo is required");
            if (!(b.Percent > 0 && b.Percent <= 100)) throw new ApiException(400, "Percent must be above 0 and up to 100");
            await using var c = await db.OpenAsync(me.TenantId);
            var valid = (await c.QueryAsync<string>("SELECT PriorityClassCode FROM cfg.PriorityClass WHERE PriorityClassCode <> 'NONE'")).ToHashSet();
            var applies = b.AppliesTo.Value.ValueKind == JsonValueKind.Array ? b.AppliesTo.Value.EnumerateArray().Select(x => x.ValueKind == JsonValueKind.String ? x.GetString()! : "\0").ToList() : [];
            if (applies.Count == 0 || applies.Any(x => !valid.Contains(x))) throw new ApiException(400, "appliesTo must list priority classes such as SENIOR, PWD");
            var combine = string.IsNullOrEmpty(b.CombineWithHmo) ? "AFTER" : b.CombineWithHmo;
            if (combine is not ("AFTER" or "BEFORE")) throw new ApiException(400, "combineWithHmo must be AFTER or BEFORE");
            DateTime eff = DateTime.UtcNow;
            if (!string.IsNullOrEmpty(b.EffectiveFrom) && !DateTime.TryParse(b.EffectiveFrom, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out eff)) throw new ApiException(400, "effectiveFrom must be a date");
            await using var tx = await c.BeginTransactionAsync();
            var old = await BillingStore.DiscountRuleJsonAsync(c, tx, true); var version = 1;
            if (old is not null) { using var d = JsonDocument.Parse(old); version = d.RootElement.TryGetProperty("version", out var v) ? v.GetInt32() + 1 : 1; }
            var rule = new Dictionary<string, object?> { ["percent"] = b.Percent.Value, ["appliesTo"] = applies, ["vatExempt"] = b.VatExempt == true, ["combineWithHmo"] = combine, ["effectiveFrom"] = eff.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'"), ["version"] = version, ["setBy"] = Who(me) };
            await c.ExecuteAsync(@"MERGE bill.[Rule] AS t USING (SELECT @t AS TenantId, 'DISCOUNT' AS RuleType) s ON t.TenantId = s.TenantId AND t.RuleType = s.RuleType
                WHEN MATCHED THEN UPDATE SET Json = @j WHEN NOT MATCHED THEN INSERT (TenantId, RuleType, Json) VALUES (@t, 'DISCOUNT', @j);", new { t = me.TenantId, j = JsonSerializer.Serialize(rule) }, tx);
            await c.AuditAsync(me, "settings.discount", "Rule", "DISCOUNT", rule, tx); await tx.CommitAsync();
            return Results.Ok(rule);
        });
        app.MapGet("/api/settings/discount-rule", async (HttpContext ctx, Db db) =>
        {
            var me = ctx.Need(Billers); await using var c = await db.OpenAsync(me.TenantId); await SecretaryGateAsync(c, me);
            var j = await BillingStore.DiscountRuleJsonAsync(c, null);
            return Results.Ok(new { rule = j is null ? (JsonElement?)null : JsonSerializer.Deserialize<JsonElement>(j), pending = j is null });
        });
        app.MapPut("/api/settings/vat", async (HttpContext ctx, VatIn b, Db db) =>
        {
            var me = ctx.Need(Roles.Admin);
            if (b.Mode is not ("NONE" or "INCLUSIVE" or "EXCLUSIVE")) throw new ApiException(400, "mode must be NONE, INCLUSIVE or EXCLUSIVE");
            var rate = b.Rate ?? 0.12; if (!(rate >= 0 && rate < 1)) throw new ApiException(400, "rate must be between 0 and 1");
            await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var rule = new { mode = b.Mode, rate };
            await c.ExecuteAsync(@"MERGE bill.[Rule] WITH (HOLDLOCK) AS t USING (SELECT @t AS TenantId, 'VAT' AS RuleType) s ON t.TenantId = s.TenantId AND t.RuleType = s.RuleType
                WHEN MATCHED THEN UPDATE SET Json = @j WHEN NOT MATCHED THEN INSERT (TenantId, RuleType, Json) VALUES (@t, 'VAT', @j);", new { t = me.TenantId, j = JsonSerializer.Serialize(rule) }, tx);
            await c.AuditAsync(me, "settings.vat", "Rule", "VAT", rule, tx); await tx.CommitAsync();
            return Results.Ok(rule);
        });

        // ---------- bills ----------
        app.MapPost("/api/bills", async (HttpContext ctx, BillIn b, Db db) =>
        {
            var me = ctx.Need(Billers);
            var providerId = IdOf(b.ProviderId, "providerId"); var ticketId = IdOf(b.TicketId, "ticketId"); var patientId = IdOf(b.PatientId, "patientId");
            if (b.PatientName is { Length: > 120 }) throw new ApiException(400, "Name is too long");
            await using var c = await db.OpenAsync(me.TenantId);
            await SecretaryGateAsync(c, me, providerId is null ? null : (int)Math.Clamp(providerId.Value, 0, int.MaxValue));
            await using var tx = await c.BeginTransactionAsync();
            string priority = "NONE"; string? ticketName = null; int? ticketPatient = null;
            if (ticketId is not null)
            {
                var tk = await c.QueryFirstOrDefaultAsync<TicketRow>("SELECT PriorityClassCode, PatientName, PatientId FROM q.Ticket WHERE TicketId = @id AND TenantId = @t", new { id = ticketId, t = me.TenantId }, tx)
                    ?? throw new ApiException(404, "Ticket not found");
                priority = tk.PriorityClassCode; ticketName = tk.PatientName; ticketPatient = tk.PatientId;
                if (await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM bill.Bill WHERE TicketId = @id AND Status <> 'VOID'", new { id = ticketId }, tx) > 0) throw new ApiException(409, "This ticket already has a bill");
            }
            int? pid = patientId is null ? ticketPatient : (int)Math.Clamp(patientId.Value, 0, int.MaxValue);
            if (patientId is not null && await c.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM pat.Patient WHERE PatientId = @p AND TenantId = @t", new { p = pid, t = me.TenantId }, tx) == 0) throw new ApiException(404, "Patient not found");
            int id;
            try
            {
                id = await c.ExecuteScalarAsync<int>(@"INSERT bill.Bill (TenantId, PatientId, TicketId, PatientName, PriorityClass, SubtotalCentavos, TotalCentavos, CreatedBy) OUTPUT INSERTED.BillId VALUES (@t, @p, @tk, @n, @pri, 0, 0, @by)",
                    new { t = me.TenantId, p = pid, tk = ticketId, n = string.IsNullOrWhiteSpace(b.PatientName) ? ticketName : b.PatientName.Trim(), pri = priority, by = me.AuditUserId }, tx);
            }
            catch (SqlException e) when (e.Number is 2601 or 2627) { throw new ApiException(409, "This ticket already has a bill"); }
            await c.AuditAsync(me, "bill.create", "Bill", id, new { ticketId }, tx); await tx.CommitAsync();
            return Results.Created($"/api/bills/{id}", await BillingStore.ViewAsync(c, null, id));
        });
        app.MapGet("/api/bills/{id}", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(Billers); await using var c = await db.OpenAsync(me.TenantId); await SecretaryGateAsync(c, me);
            var b = await BillingStore.NeedBillAsync(c, null, id);
            return Results.Ok((await BillingStore.ViewsAsync(c, null, [b]))[0]);
        });
        app.MapGet("/api/bills", async (HttpContext ctx, Db db, string? status) =>
        {
            var me = ctx.Need(Cash); await using var c = await db.OpenAsync(me.TenantId);
            // the newest 500, oldest first (the dev server returned everything; a clinic's history must not be one response)
            var rows = (await c.QueryAsync<BillingStore.BillRow>($@"SELECT * FROM (SELECT TOP (500) {BillingStore.BillCols}
                FROM bill.Bill b WHERE (@status IS NULL OR b.Status = @status) ORDER BY b.BillId DESC) x ORDER BY x.BillId", new { status = string.IsNullOrEmpty(status) ? null : status })).ToList();
            return Results.Ok(new { bills = await BillingStore.ViewsAsync(c, null, rows) });
        });
        app.MapPost("/api/bills/{id}/items", async (HttpContext ctx, string id, ItemIn b, Db db) =>
        {
            var me = ctx.Need(Billers); await using var c = await db.OpenAsync(me.TenantId); await SecretaryGateAsync(c, me);
            await using var tx = await c.BeginTransactionAsync();
            var bill = await BillingStore.NeedBillAsync(c, tx, id, true);
            if (bill.Status != "OPEN") throw new ApiException(409, $"Bill is {bill.Status.ToLowerInvariant()}; items can only be added while it is open");
            var priceId = IdOf(b.PriceId, "priceId");
            var pr = priceId is null ? null : await c.QueryFirstOrDefaultAsync<PriceRow>("SELECT ItemId, Code, Name, PriceCentavos FROM bill.PriceItem WHERE ItemId = @p AND TenantId = @t", new { p = priceId, t = me.TenantId }, tx);
            if (pr is null) throw new ApiException(404, "Price item not found");
            var qty = b.Qty ?? 1; if (qty < 1 || qty > 99) throw new ApiException(400, "Quantity must be 1 to 99");
            await c.ExecuteAsync(@"INSERT bill.BillLine (BillId, [LineNo], ItemCode, Qty, UnitCentavos, TenantId, ItemId, ItemName, AddedBy)
                VALUES (@id, ISNULL((SELECT MAX([LineNo]) FROM bill.BillLine WHERE BillId = @id), 0) + 1, @code, @qty, @price, @t, @item, @name, @by)",
                new { id = bill.BillId, code = pr.Code, qty, price = pr.PriceCentavos, t = me.TenantId, item = pr.ItemId, name = pr.Name, by = me.AuditUserId }, tx);
            await BillingStore.SyncAsync(c, tx, bill.BillId, false);
            await c.AuditAsync(me, "bill.item", "Bill", bill.BillId, new { priceId = pr.ItemId, qty }, tx); await tx.CommitAsync();
            return Results.Ok(await BillingStore.ViewAsync(c, null, bill.BillId));
        });
        app.MapPost("/api/bills/{id}/hmo", async (HttpContext ctx, string id, HmoIn b, Db db) =>
        {
            var me = ctx.Need(Cash); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var bill = await BillingStore.NeedBillAsync(c, tx, id, true);
            if (bill.Status != "OPEN") throw new ApiException(409, "HMO can only be applied while the bill is open");
            var company = Req(b.Company, "company", 80); var loa = Req(b.LoaNumber, "loaNumber", 40); var vu = Req(b.ValidUntil, "validUntil", 40); if (b.Coverage is null) throw new ApiException(400, "coverage is required");
            if (vu.Length < 10 || !DateOnly.TryParseExact(vu[..10], "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var until)) throw new ApiException(400, "validUntil must be a date (YYYY-MM-DD)");
            var today = await c.ExecuteScalarAsync<DateTime>("SELECT CAST(CAST(SYSUTCDATETIME() AT TIME ZONE 'UTC' AT TIME ZONE ISNULL((SELECT TOP 1 TimeZoneId FROM org.Branch ORDER BY BranchId), 'Singapore Standard Time') AS DATETIME2) AS DATE)", transaction: tx);
            if (until.ToDateTime(TimeOnly.MinValue) < today.Date) throw new ApiException(400, "This LOA has expired");   // valid through the whole of its last day
            var cap = Cents(b.Coverage.Value, "Coverage");
            await c.ExecuteAsync("UPDATE bill.Bill SET HmoCompany = @company, LoaNo = @loa, LoaValidUntil = @until, HmoCentavos = @cap, HmoBy = @by WHERE BillId = @id", new { company, loa, until = until.ToDateTime(TimeOnly.MinValue), cap, by = me.AuditUserId, id = bill.BillId }, tx);
            await BillingStore.SyncAsync(c, tx, bill.BillId, false);
            await c.AuditAsync(me, "bill.hmo", "Bill", bill.BillId, new { loa }, tx); await tx.CommitAsync();
            return Results.Ok(await BillingStore.ViewAsync(c, null, bill.BillId));
        });
        app.MapPost("/api/bills/{id}/discount", async (HttpContext ctx, string id, DiscountIn b, Db db) =>
        {
            var me = ctx.Need(Cash); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var bill = await BillingStore.NeedBillAsync(c, tx, id, true);
            if (bill.Status != "OPEN") throw new ApiException(409, "Discounts can only be set while the bill is open");
            var ruleJson = await BillingStore.DiscountRuleJsonAsync(c, tx); Dictionary<string, object?> d;
            if (ruleJson is not null)                                // rule active: automatic, needs the ID number only
            {
                using var rd = JsonDocument.Parse(ruleJson); var r = rd.RootElement; var applies = r.GetProperty("appliesTo").EnumerateArray().Select(x => x.GetString()!).ToList();
                if (!applies.Contains(bill.PriorityClass) && !(b.Category is not null && applies.Contains(b.Category))) throw new ApiException(400, $"The discount applies to: {string.Join(", ", applies)}");
                var idNo = Req(b.IdNumber, "idNumber", 40); var cat = string.IsNullOrEmpty(b.Category) ? bill.PriorityClass : b.Category; if (cat.Length > 20) throw new ApiException(400, "category is too long");
                d = new() { ["mode"] = "RULE", ["category"] = cat, ["percent"] = r.GetProperty("percent").GetDouble(), ["vatExempt"] = r.GetProperty("vatExempt").GetBoolean(), ["combineWithHmo"] = r.GetProperty("combineWithHmo").GetString(), ["idNumber"] = idNo, ["ruleVersion"] = r.GetProperty("version").GetInt32() };
            }
            else                                                     // standby mode: manual, supervisor approved, logged with the ID number (BR-111)
            {
                if (b.Percent is null) throw new ApiException(400, "percent is required"); var reason = Req(b.Reason, "reason", 200); var idNo = Req(b.IdNumber, "idNumber", 40);
                if (!(b.Percent > 0 && b.Percent <= 100)) throw new ApiException(400, "Percent must be above 0 and up to 100");
                var a = await BillingApproval.RequireAsync(c, me, b.ApproverUserId, b.ApproverPassword, tx);
                d = new() { ["mode"] = "MANUAL", ["percent"] = b.Percent.Value, ["reason"] = reason, ["idNumber"] = idNo, ["approvedBy"] = a.ToString(), ["vatExempt"] = false, ["combineWithHmo"] = "AFTER" };
            }
            await c.ExecuteAsync("UPDATE bill.Bill SET DiscountJson = @j WHERE BillId = @id", new { j = JsonSerializer.Serialize(d), id = bill.BillId }, tx);
            await BillingStore.SyncAsync(c, tx, bill.BillId, false);
            await c.AuditAsync(me, "bill.discount", "Bill", bill.BillId, new { mode = d["mode"], percent = d["percent"], approvedBy = d.GetValueOrDefault("approvedBy") }, tx); await tx.CommitAsync();
            return Results.Ok(await BillingStore.ViewAsync(c, null, bill.BillId));
        });
        app.MapDelete("/api/bills/{id}/discount", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(Cash); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var bill = await BillingStore.NeedBillAsync(c, tx, id, true);
            if (bill.Status != "OPEN") throw new ApiException(409, "Bill is not open");
            await c.ExecuteAsync("UPDATE bill.Bill SET DiscountJson = NULL WHERE BillId = @id", new { id = bill.BillId }, tx);
            await BillingStore.SyncAsync(c, tx, bill.BillId, false);
            await c.AuditAsync(me, "bill.discount.remove", "Bill", bill.BillId, bill.DiscountJson is null ? null : JsonSerializer.Deserialize<JsonElement>(bill.DiscountJson), tx); await tx.CommitAsync();
            return Results.Ok(await BillingStore.ViewAsync(c, null, bill.BillId));
        });

        // ---------- payments ----------
        app.MapPost("/api/bills/{id}/pay", async (HttpContext ctx, string id, PayIn b, Db db) =>
        {
            var me = ctx.Need(Cash); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            // The bill row is locked first: two simultaneous payments of one bill queue up, and the second one sees the balance the first left.
            var bill = await BillingStore.NeedBillAsync(c, tx, id, true);
            if (bill.Status is "VOID" or "PAID") throw new ApiException(409, $"Bill is {bill.Status.ToLowerInvariant()}");
            var lines = await BillingStore.LinesAsync(c, tx, [bill.BillId]); if (lines.Count == 0) throw new ApiException(400, "The bill has no items");
            if (b.Method is not ("CASH" or "CARD" or "EWALLET")) throw new ApiException(400, "Method must be CASH, CARD or EWALLET");
            var vat = await BillingStore.VatAsync(c, tx); var pays = await BillingStore.PaymentsAsync(c, tx, [bill.BillId]);
            var t = BillingStore.TotalsOf(bill, lines, pays, vat);
            if (t.Balance == 0 && t.Due > 0) throw new ApiException(409, "Nothing left to pay");
            var amount = Cents(b.Amount ?? BillingMath.Peso(t.Balance), "Amount"); if (amount <= 0) throw new ApiException(400, "Amount must be above zero");
            long change = 0;
            if (b.Method == "CASH") { var tendered = Cents(b.Tendered ?? BillingMath.Peso(amount), "Cash given"); if (tendered < amount) throw new ApiException(400, "Cash given is less than the amount"); change = tendered - amount; }
            else if (string.IsNullOrWhiteSpace(b.Reference)) throw new ApiException(400, "Enter the card slip or e-wallet reference");
            if (b.Reference is { Length: > 60 }) throw new ApiException(400, "Reference is too long (60 characters at most)");
            if (amount > t.Balance) throw new ApiException(400, $"Amount is more than the balance ({PesoText(t.Balance)})");
            if (bill.VatMode is null) await c.ExecuteAsync("UPDATE bill.Bill SET VatMode = @m, VatRate = @r WHERE BillId = @id", new { m = vat.Mode, r = vat.Rate, id = bill.BillId }, tx);   // the VAT rule in force at the first payment stays with the bill
            var receipt = await BillingStore.NextReceiptNoAsync(c, tx, "OR");
            var pid = await c.ExecuteScalarAsync<int>("INSERT bill.Payment (TenantId, BillId, Method, AmountCentavos, ReceiptNo, CashierId, Reference) OUTPUT INSERTED.PaymentId VALUES (@t, @bill, @m, @amt, @rno, @by, @ref)",
                new { t = me.TenantId, bill = bill.BillId, m = b.Method, amt = amount, rno = receipt, by = me.UserId, @ref = string.IsNullOrWhiteSpace(b.Reference) ? null : b.Reference.Trim() }, tx);
            await BillingStore.SyncAsync(c, tx, bill.BillId, true);
            await c.AuditAsync(me, "payment.take", "Payment", pid, new { bill = bill.BillId.ToString(), amount = BillingMath.Peso(amount), receiptNo = receipt }, tx); await tx.CommitAsync();
            return Results.Created($"/api/bills/{bill.BillId}", new { receiptNo = receipt, changeGiven = BillingMath.Peso(change), bill = await BillingStore.ViewAsync(c, null, bill.BillId) });
        });
        app.MapPost("/api/bills/{id}/void", async (HttpContext ctx, string id, VoidIn b, Db db) =>
        {
            var me = ctx.Need(Cash); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var bill = await BillingStore.NeedBillAsync(c, tx, id, true);
            var reason = Req(b.Reason, "reason", 200);
            if (bill.Status == "VOID") throw new ApiException(409, "Bill is already void");
            if ((await BillingStore.PaymentsAsync(c, tx, [bill.BillId])).Any(p => p.Amount - p.Refunded > 0)) throw new ApiException(409, "Refund the payments first");
            var a = await BillingApproval.RequireAsync(c, me, b.ApproverUserId, b.ApproverPassword, tx);
            await c.ExecuteAsync("UPDATE bill.Bill SET Status = 'VOID', VoidReason = @r, VoidedAt = SYSUTCDATETIME(), VoidApprovedBy = @a WHERE BillId = @id", new { r = reason, a, id = bill.BillId }, tx);
            await c.AuditAsync(me, "bill.void", "Bill", bill.BillId, new { approvedBy = a.ToString(), reason }, tx); await tx.CommitAsync();
            return Results.Ok(await BillingStore.ViewAsync(c, null, bill.BillId));
        });
        app.MapPost("/api/payments/{id}/refund", async (HttpContext ctx, string id, RefundIn b, Db db) =>
        {
            var me = ctx.Need(Cash); await using var c = await db.OpenAsync(me.TenantId); await using var tx = await c.BeginTransactionAsync();
            var pay0 = int.TryParse(id, out var pid) ? await c.QueryFirstOrDefaultAsync<PayHead>("SELECT BillId, Method FROM bill.Payment WHERE PaymentId = @pid AND RefundOfPaymentId IS NULL AND TenantId = @t", new { pid, t = me.TenantId }, tx) : null;
            if (pay0 is null) throw new ApiException(404, "Payment not found");
            if (b.Amount is null) throw new ApiException(400, "amount is required"); var reason = Req(b.Reason, "reason", 200);
            var amt = Cents(b.Amount.Value, "Refund");
            var bill = await BillingStore.NeedBillAsync(c, tx, pay0.BillId.ToString(), true);       // lock the bill: refunds of one payment queue up
            var a = await BillingApproval.RequireAsync(c, me, b.ApproverUserId, b.ApproverPassword, tx);
            var p = (await BillingStore.PaymentsAsync(c, tx, [bill.BillId])).First(x => x.PaymentId == pid); var left = p.Amount - p.Refunded;
            if (amt <= 0 || amt > left) throw new ApiException(400, $"Refund must be between 0.01 and {PesoText(left)}");
            var rno = await BillingStore.NextReceiptNoAsync(c, tx, "RF");
            await c.ExecuteAsync("INSERT bill.Payment (TenantId, BillId, Method, AmountCentavos, ReceiptNo, CashierId, RefundOfPaymentId, ApprovedBy, Reason) VALUES (@t, @bill, @m, @amt, @rno, @by, @pid, @a, @reason)",
                new { t = me.TenantId, bill = bill.BillId, m = pay0.Method, amt, rno, by = me.UserId, pid, a, reason }, tx);
            await BillingStore.SyncAsync(c, tx, bill.BillId, true);
            await c.AuditAsync(me, "payment.refund", "Payment", pid, new { amount = BillingMath.Peso(amt), approvedBy = a.ToString(), reason }, tx); await tx.CommitAsync();
            var after = p.Refunded + amt;
            return Results.Ok(new { id = pid.ToString(), status = after >= p.Amount ? "REFUNDED" : "PARTIAL_REFUND", refunded = BillingMath.Peso(after) });
        });
        app.MapGet("/api/bills/{id}/receipt", async (HttpContext ctx, string id, Db db) =>
        {
            var me = ctx.Need(Billers); await using var c = await db.OpenAsync(me.TenantId); await SecretaryGateAsync(c, me);
            var b = await BillingStore.NeedBillAsync(c, null, id); var v = (await BillingStore.ViewsAsync(c, null, [b]))[0];
            var vat = BillingStore.EffectiveVat(b, await BillingStore.VatAsync(c, null));
            v["receiptNo"] = string.Join(", ", ((List<Dictionary<string, object?>>)v["receipts"]!).Select(r => (string)r["receiptNo"]!));
            v["vatMode"] = vat.Mode; v["note"] = (bool)v["discountPending"]! ? "Discount rule not yet set; manual discounts are logged for review." : null;
            return Results.Ok(v);
        });

        // ---------- end of day ----------
        app.MapGet("/api/cashier/z-report", async (HttpContext ctx, Db db, string? date) =>
        {
            var me = ctx.Need(Cash); await using var c = await db.OpenAsync(me.TenantId);
            var tz = await c.ExecuteScalarAsync<string?>("SELECT TOP 1 TimeZoneId FROM org.Branch ORDER BY BranchId") ?? "Singapore Standard Time";
            string day;
            if (string.IsNullOrEmpty(date)) day = (await c.ExecuteScalarAsync<DateTime>("SELECT CAST(CAST(SYSUTCDATETIME() AT TIME ZONE 'UTC' AT TIME ZONE @tz AS DATETIME2) AS DATE)", new { tz })).ToString("yyyy-MM-dd");
            else if (!DateOnly.TryParseExact(date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var dd)) throw new ApiException(400, "date must be YYYY-MM-DD");
            else day = dd.ToString("yyyy-MM-dd");
            // Like the dev server, a payment's refunds are counted against the day of the payment.
            var by = (await c.QueryAsync<MethodSum>(@"
                SELECT p.Method, COUNT(*) AS Cnt, SUM(p.AmountCentavos) AS Amount, SUM(ISNULL(r.Refunded, 0)) AS Refunded
                FROM bill.Payment p OUTER APPLY (SELECT SUM(x.AmountCentavos) AS Refunded FROM bill.Payment x WHERE x.RefundOfPaymentId = p.PaymentId) r
                WHERE p.TenantId = @t AND p.RefundOfPaymentId IS NULL AND CAST(CAST(p.At AT TIME ZONE 'UTC' AT TIME ZONE @tz AS DATETIME2) AS DATE) = @day GROUP BY p.Method", new { t = me.TenantId, tz, day })).ToList();
            var discounts = (await c.QueryAsync<DiscRow>(@"SELECT BillId, DiscountJson FROM bill.Bill WHERE TenantId = @t AND DiscountJson IS NOT NULL
                AND CAST(CAST(CreatedAt AT TIME ZONE 'UTC' AT TIME ZONE @tz AS DATETIME2) AS DATE) = @day ORDER BY BillId", new { t = me.TenantId, tz, day })).Select(x => { using var d = JsonDocument.Parse(x.DiscountJson); var r = d.RootElement; return (x.BillId, Mode: r.GetProperty("mode").GetString()!, Percent: r.GetProperty("percent").GetDouble(), Approved: r.TryGetProperty("approvedBy", out var ap) ? ap.GetString() : null); }).ToList();
            return Results.Ok(new Dictionary<string, object?>
            {
                ["date"] = day,
                ["byMethod"] = by.ToDictionary(x => x.Method, x => new { count = x.Cnt, amount = BillingMath.Peso(x.Amount), refunded = BillingMath.Peso(x.Refunded), net = BillingMath.Peso(x.Amount - x.Refunded) }),
                ["net"] = BillingMath.Peso(by.Sum(x => x.Amount - x.Refunded)),
                ["discountsGiven"] = discounts.Select(x => new { bill = x.BillId.ToString(), mode = x.Mode, percent = x.Percent, approvedBy = x.Approved }).ToList(),
                ["manualDiscountsNeedReview"] = discounts.Count(x => x.Mode == "MANUAL"),
            });
        });
    }
}
