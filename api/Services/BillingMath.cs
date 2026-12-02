namespace ClinicQ.Api.Services;

/// The discount as it applies to one bill (copied onto the bill when granted).
public sealed class BillingDiscount
{
    public double Percent { get; set; }
    public bool VatExempt { get; set; }
    public string CombineWithHmo { get; set; } = "AFTER";   // AFTER = discount on the patient's share after HMO; BEFORE = discount first, then HMO
}

public sealed class BillingTotals
{
    public long Subtotal { get; set; }
    public long Discount { get; set; }
    public long Hmo { get; set; }
    public long Vat { get; set; }
    public long VatIncluded { get; set; }
    public long Due { get; set; }
    public long Paid { get; set; }
    public long Balance { get; set; }
}

/// The ONE place where a bill's money is worked out. Whole centavos; the arithmetic deliberately mirrors the dev server's JavaScript
/// (same double operations, rounding half away from zero like Math.round for non-negative numbers) so totals match to the centavo.
public static class BillingMath
{
    public static long Round(double x) => (long)Math.Round(x, MidpointRounding.AwayFromZero);

    /// subtotal = sum of qty * unit price; hmoCap = the LOA coverage; vatMode NONE | INCLUSIVE | EXCLUSIVE; paid = payments minus refunds.
    public static BillingTotals Compute(long subtotal, BillingDiscount? rule, long hmoCap, string vatMode, double vatRate, long paid)
    {
        var pct = rule is null ? 0 : rule.Percent / 100;
        long disc, hmo, net;
        if (rule is { CombineWithHmo: "BEFORE" })
        {
            disc = Round(subtotal * pct); var after = subtotal - disc; hmo = Math.Min(hmoCap, after); net = after - hmo;
        }
        else
        {
            hmo = Math.Min(hmoCap, subtotal); var share = subtotal - hmo; disc = Round(share * pct); net = share - disc;
        }
        var exempt = rule is { VatExempt: true };
        long vat = 0, vatIncluded = 0;
        if (vatMode == "EXCLUSIVE" && !exempt) vat = Round(net * vatRate);
        if (vatMode == "INCLUSIVE" && !exempt) vatIncluded = net - Round(net / (1 + vatRate));
        var due = net + vat;
        return new BillingTotals { Subtotal = subtotal, Discount = disc, Hmo = hmo, Vat = vat, VatIncluded = vatIncluded, Due = due, Paid = paid, Balance = Math.Max(due - paid, 0) };
    }

    /// OPEN / PARTIAL / PAID / REFUNDED from the ledger (VOID is explicit and never recomputed).
    public static string DeriveStatus(string current, BillingTotals t, bool anyRefund) =>
        current == "VOID" ? "VOID" : t.Paid <= 0 ? (anyRefund ? "REFUNDED" : "OPEN") : t.Balance == 0 ? "PAID" : "PARTIAL";

    public static double Peso(long cents) => cents / 100.0;
}
