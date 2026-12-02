# Starts the API for local trying-out (Development mode: temporary signing key, test-only helpers on).
#   .\scripts\start-api.ps1 -AdminEmail you@clinic.ph -AdminPassword 'Choose-A-Long-One-1'
param([Parameter(Mandatory)][string]$AdminEmail, [Parameter(Mandatory)][string]$AdminPassword, [string]$Server = 'localhost', [string]$Database = 'ClinicQ', [int]$Port = 5000)
$env:ASPNETCORE_ENVIRONMENT = 'Development'; $env:ASPNETCORE_URLS = "http://localhost:$Port"
$env:ConnectionStrings__Default = "Server=$Server;Database=$Database;Integrated Security=true;TrustServerCertificate=True"
$env:BOOTSTRAP_ADMIN_EMAIL = $AdminEmail; $env:BOOTSTRAP_ADMIN_PASSWORD = $AdminPassword; $env:Dev__ShowOtp = 'true'
$env:App__PublicUrl = "http://localhost:$Port"; $env:Web__Root = (Resolve-Path (Join-Path $PSScriptRoot '..	v')).Path
Write-Host "Open http://localhost:$Port/console.html (staff), /kiosk.html, / (TV board), /site.html (patients)"
dotnet run --project (Join-Path $PSScriptRoot '..\api')
