using System.Data.Common;
using System.Text.Json;
using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

/// Data access + response shapes for billing. Every function takes the caller's tenant connection, so row-level security applies.
public static class BillingStore
{
    public sealed class BillRow
    {
        public int BillId { get; set; } public int TenantId { get; set; } public long? TicketId { get; set; } public int? PatientId { get; set; } public string? PatientName { get; set; }
        public string PriorityClass { get; set; } = "NONE"; public string Status { get; set; } = "OPEN"; public DateTime CreatedAt { get; set; } public string? VoidReason { get; set; }
        public string? HmoCompany { get; set; } public string? LoaNo { get; set; } public string? LoaValidUntil { get; set; } public long HmoCentavos { get; set; } public int? HmoBy { get; set; }
        public string? DiscountJson { get; set; } public string? VatMode { get; set; } public double? VatRate { get; set; }
    }
    public sealed class LineRow
    {
        public int BillId { get; set; } public int LineNo { get; set; } public int? ItemId { get; set; } public string ItemCode { get; set; } = ""; public string? ItemName { get; set; }
        public int Qty { get; set; } public long UnitCentavos { get; set; } public int? AddedBy { get; set; }
    }
    public sealed class PayRow
    {
        public int PaymentId { get; set; } public int BillId { get; set; } public string Method { get; set; } = ""; public long Amount { get; set; } public string ReceiptNo { get; set; } = ""; public DateTime At { get; set; }
        public string? Reference { get; set; } public long Refunded { get; set; }
        public string Status => Refunded <= 0 ? "SUCCEEDED" : Refunded >= Amount ? "REFUNDED" : "PARTIAL_REFUND";
    }

    public const string BillCols = @"b.BillId, b.TenantId, b.TicketId, b.PatientId, b.PatientName, b.PriorityClass, b.Status, b.CreatedAt, b.VoidReason, b.HmoCompany, b.LoaNo, CONVERT(VARCHAR(10), b.LoaValidUntil, 23) AS LoaValidUntil,
        b.HmoCentavos, b.HmoBy, b.DiscountJson, b.VatMode, b.VatRate";

    public static Task<BillRow?> GetBillAsync(SqlConnection c, DbTransaction? tx, int id, bool lockRow = false) =>
        c.QueryFirstOrDefaultAsync<BillRow>($"SELECT {BillCols} FROM bill.Bill b {(lockRow ? "WITH (UPDLOCK, ROWLOCK)" : "")} WHERE b.BillId = @id", new { id }, tx);

    public static async Task<BillRow> NeedBillAsync(SqlConnection c, DbTransaction? tx, string id, bool lockRow = false) =>
        (int.TryParse(id, out var n) ? await GetBillAsync(c, tx, n, lockRow) : null) ?? throw new ApiException(404, "Bill not found");

    public static async Task<List<LineRow>> LinesAsync(SqlConnection c, DbTransaction? tx, IEnumerable<int> ids) =>
        (await c.QueryAsync<LineRow>("SELECT BillId, [LineNo] AS [LineNo], ItemId, ItemCode, ItemName, Qty, UnitCentavos, AddedBy FROM bill.BillLine WHERE BillId IN @ids ORDER BY BillId, [LineNo]", new { ids = ids.ToArray() }, tx)).ToList();

    public static async Task<List<PayRow>> PaymentsAsync(SqlConnection c, DbTransaction? tx, IEnumerable<int> ids) =>
        (await c.QueryAsync<PayRow>(@"SELECT p.PaymentId, p.BillId, p.Method, p.AmountCentavos AS Amount, p.ReceiptNo, p.At, p.Reference,
              ISNULL((SELECT SUM(r.AmountCentavos) FROM bill.Payment r WHERE r.RefundOfPaymentId = p.PaymentId), 0) AS Refunded
            FROM bill.Payment p WHERE p.RefundOfPaymentId IS NULL AND p.BillId IN @ids ORDER BY p.PaymentId", new { ids = ids.ToArray() }, tx)).ToList();

    // ---- settings ----
    public static async Task<(string Mode, double Rate)> VatAsync(SqlConnection c, DbTransaction? tx)
    {
        var j = await c.ExecuteScalarAsync<string?>("SELECT Json FROM bill.[Rule] WHERE RuleType = 'VAT'", transaction: tx);
        if (j is null) return ("NONE", 0.12);
        using var d = JsonDocument.Parse(j);
        return (d.RootElement.GetProperty("mode").GetString()!, d.RootElement.GetProperty("rate").GetDouble());
    }
    public static Task<string?> DiscountRuleJsonAsync(SqlConnection c, DbTransaction? tx, bool forUpdate = false) =>
        c.ExecuteScalarAsync<string?>($"SELECT Json FROM bill.[Rule] {(forUpdate ? "WITH (UPDLOCK, HOLDLOCK)" : "")} WHERE RuleType = 'DISCOUNT'", transaction: tx);

    // ---- money ----
    public static BillingDiscount? ParseDiscount(string? json)
    {
        if (json is null) return null;
        using var d = JsonDocument.Parse(json); var r = d.RootElement;
        return new BillingDiscount
        {
            Percent = r.GetProperty("percent").GetDouble(),
            VatExempt = r.TryGetProperty("vatExempt", out var v) && v.ValueKind == JsonValueKind.True,
            CombineWithHmo = r.TryGetProperty("combineWithHmo", out var cw) && cw.GetString() == "BEFORE" ? "BEFORE" : "AFTER",
        };
    }

    public static (string Mode, double Rate) EffectiveVat(BillRow b, (string Mode, double Rate) current) => b.VatMode is not null ? (b.VatMode, b.VatRate ?? 0) : current;

    public static BillingTotals TotalsOf(BillRow b, IEnumerable<LineRow> lines, IEnumerable<PayRow> pays, (string Mode, double Rate) vat) =>
        BillingMath.Compute(lines.Sum(l => l.UnitCentavos * l.Qty), ParseDiscount(b.DiscountJson), b.HmoCentavos, EffectiveVat(b, vat).Mode, EffectiveVat(b, vat).Rate, pays.Sum(p => p.Amount - p.Refunded));

    /// Writes the cached money columns (and, when `refreshStatus`, the status derived from the ledger). Called inside the transaction that changed the bill.
    public static async Task<BillingTotals> SyncAsync(SqlConnection c, DbTransaction tx, int billId, bool refreshStatus)
    {
        var b = (await GetBillAsync(c, tx, billId))!;
        var lines = await LinesAsync(c, tx, [billId]); var pays = await PaymentsAsync(c, tx, [billId]);
        var t = TotalsOf(b, lines, pays, await VatAsync(c, tx));
        var status = refreshStatus ? BillingMath.DeriveStatus(b.Status, t, pays.Any(p => p.Refunded > 0)) : b.Status;
        await c.ExecuteAsync("UPDATE bill.Bill SET SubtotalCentavos = @s, DiscountCentavos = @d, VatCentavos = @v, TotalCentavos = @due, Status = @status WHERE BillId = @id",
            new { s = t.Subtotal, d = t.Discount, v = t.Vat, due = t.Due, status, id = billId }, tx);
        return t;
    }

    // ---- response shape (same keys as the dev server) ----
    static string? Uid(int? id) => id?.ToString();

    public static async Task<List<Dictionary<string, object?>>> ViewsAsync(SqlConnection c, DbTransaction? tx, List<BillRow> bills)
    {
        if (bills.Count == 0) return [];
        var ids = bills.Select(b => b.BillId).ToArray();
        var lines = (await LinesAsync(c, tx, ids)).ToLookup(l => l.BillId); var pays = (await PaymentsAsync(c, tx, ids)).ToLookup(p => p.BillId);
        var vat = await VatAsync(c, tx); var pending = await DiscountRuleJsonAsync(c, tx) is null;
        return bills.Select(b =>
        {
            var t = TotalsOf(b, lines[b.BillId], pays[b.BillId], vat);
            var v = new Dictionary<string, object?>
            {
                ["id"] = b.BillId.ToString(), ["ticketId"] = b.TicketId, ["patientId"] = Uid(b.PatientId), ["patientName"] = b.PatientName, ["status"] = b.Status, ["createdAt"] = b.CreatedAt,
                ["discount"] = b.DiscountJson is null ? null : JsonSerializer.Deserialize<JsonElement>(b.DiscountJson),
            };
            if (b.VoidReason is not null) v["voidReason"] = b.VoidReason;
            v["hmo"] = b.HmoCompany is null ? null : new Dictionary<string, object?> { ["company"] = b.HmoCompany, ["loaNumber"] = b.LoaNo, ["validUntil"] = b.LoaValidUntil, ["coverageCents"] = b.HmoCentavos, ["by"] = Uid(b.HmoBy) };
            v["items"] = lines[b.BillId].Select(l => new Dictionary<string, object?>
            {
                ["priceId"] = Uid(l.ItemId), ["name"] = l.ItemName ?? l.ItemCode, ["priceCents"] = l.UnitCentavos, ["qty"] = l.Qty, ["addedBy"] = Uid(l.AddedBy),
                ["price"] = BillingMath.Peso(l.UnitCentavos), ["total"] = BillingMath.Peso(l.UnitCentavos * l.Qty),
            }).ToList();
            v["subtotal"] = BillingMath.Peso(t.Subtotal); v["discount_amount"] = BillingMath.Peso(t.Discount); v["hmo_covered"] = BillingMath.Peso(t.Hmo); v["vat"] = BillingMath.Peso(t.Vat);
            v["vat_included"] = BillingMath.Peso(t.VatIncluded); v["due"] = BillingMath.Peso(t.Due); v["paid"] = BillingMath.Peso(t.Paid); v["balance"] = BillingMath.Peso(t.Balance);
            v["discountPending"] = pending;
            v["receipts"] = pays[b.BillId].Select(p => new Dictionary<string, object?> { ["id"] = p.PaymentId.ToString(), ["receiptNo"] = p.ReceiptNo, ["method"] = p.Method, ["amount"] = BillingMath.Peso(p.Amount), ["refunded"] = BillingMath.Peso(p.Refunded), ["status"] = p.Status }).ToList();
            return v;
        }).ToList();
    }

    public static async Task<Dictionary<string, object?>> ViewAsync(SqlConnection c, DbTransaction? tx, int billId) =>
        (await ViewsAsync(c, tx, [(await GetBillAsync(c, tx, billId))!]))[0];

    /// Next receipt number for a prefix ('OR' payments, 'RF' refunds). One counter row per prefix and UTC year, updated inside the caller's transaction (see 040_billing_admin.sql).
    public static async Task<string> NextReceiptNoAsync(SqlConnection c, DbTransaction tx, string prefix)
    {
        var year = DateTime.UtcNow.Year;
        var n = await c.ExecuteScalarAsync<int>(@"MERGE bill.ReceiptCounter WITH (HOLDLOCK) AS t USING (SELECT @p AS Prefix, @y AS [Year]) s ON t.Prefix = s.Prefix AND t.[Year] = s.[Year]
            WHEN MATCHED THEN UPDATE SET LastValue = t.LastValue + 1
            WHEN NOT MATCHED THEN INSERT (Prefix, [Year], LastValue) VALUES (@p, @y, 1)
            OUTPUT INSERTED.LastValue;", new { p = prefix, y = (short)year }, tx);
        return $"{prefix}-{year}-{n:D6}";
    }
}
