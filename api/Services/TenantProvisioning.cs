using Dapper;
using Microsoft.Data.SqlClient;

namespace ClinicQ.Api.Services;

/// What a usable organisation needs (the same as db/003_seed.sql, without the demo rooms): a branch, services with ticket numbering, priority classes, call-order rules, shifts, the free Pilot plan.
/// Used by "create organisation" (platform admin) and by the very first start of an empty database.
public static class TenantProvisioning
{
    public static async Task<int> CreateAsync(SqlConnection c, string name, System.Data.Common.DbTransaction tx)
    {
        var tid = await c.ExecuteScalarAsync<int>("INSERT org.Tenant (Name) OUTPUT INSERTED.TenantId VALUES (@n)", new { n = name }, tx);
        await c.ExecuteAsync("INSERT sys2.TenantPlan (TenantId, PlanId, StartsOn) SELECT @t, PlanId, CAST(SYSUTCDATETIME() AS DATE) FROM sys2.[Plan] WHERE Code = 'PILOT'", new { t = tid }, tx);
        var branch = await c.ExecuteScalarAsync<int>("INSERT org.Branch (TenantId, Name) OUTPUT INSERTED.BranchId VALUES (@t, N'Main Branch')", new { t = tid }, tx);
        await c.ExecuteAsync(@"
            INSERT cfg.Service (TenantId, BranchId, Code, Name) VALUES (@t, @b, 'CON', N'Consultation'), (@t, @b, 'LAB', N'Laboratory'), (@t, @b, 'CSH', N'Cashier');
            INSERT cfg.NumberingRule (ServiceId, TenantId, Prefix) SELECT ServiceId, TenantId, Code FROM cfg.Service WHERE TenantId = @t;
            INSERT cfg.Shift (TenantId, BranchId, Name, StartTime, EndTime) VALUES (@t, @b, N'Morning', '06:00', '14:00'), (@t, @b, N'Afternoon', '14:00', '22:00'), (@t, @b, N'Night', '22:00', '06:00');
            INSERT cfg.CallOrderRule (TenantId, BranchId, Seq, RuleCode, IsEnabled, LeadMinutes, MaxWaitMinutes, Tiebreak) VALUES
              (@t, @b, 1, 'EMERGENCY', 1, NULL, NULL, NULL), (@t, @b, 2, 'APPOINTMENT_DUE', 1, 5, NULL, NULL), (@t, @b, 3, 'WAIT_OVER', 0, NULL, 45, NULL), (@t, @b, 4, 'PRIORITY_RATIO', 1, NULL, NULL, NULL), (@t, @b, 5, 'FIFO', 1, NULL, NULL, 'OLDEST_FIRST');
            INSERT cfg.PriorityClass (PriorityClassCode, TenantId, Label, Rank, RatioEvery) VALUES ('EMERGENCY', @t, N'Emergency', 0, NULL), ('PWD', @t, N'PWD', 1, 2), ('SENIOR', @t, N'Senior', 1, 2), ('PREGNANT', @t, N'Pregnant', 1, 2);",
            new { t = tid, b = branch }, tx);
        return tid;
    }
}
