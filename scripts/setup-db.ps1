# Creates (or re-creates, with -Recreate) the ClinicQ database and applies every SQL script in order.
#   .\scripts\setup-db.ps1                                   (local SQL Server, Windows login, database ClinicQ)
#   .\scripts\setup-db.ps1 -Server myserver -Database ClinicQ -User sa -Password '...'
#   .\scripts\setup-db.ps1 -SkipSeed                         (production: do not load the demo clinic from 003_seed.sql)
param([string]$Server = 'localhost', [string]$Database = 'ClinicQ', [string]$User, [string]$Password, [switch]$Recreate, [switch]$SkipSeed)
$ErrorActionPreference = 'Stop'
$auth = if ($User) { @('-U', $User, '-P', $Password) } else { @('-E') }
function Invoke-Sql([string[]]$Arguments) {
  $all = @('-S', $Server, '-C', '-b', '-I') + $auth + $Arguments
  $out = & sqlcmd @all
  if ($LASTEXITCODE -ne 0) { throw "sqlcmd failed: $out" }
  return $out
}
if ($Recreate) { Invoke-Sql @('-Q', "IF DB_ID('$Database') IS NOT NULL BEGIN ALTER DATABASE [$Database] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [$Database]; END") | Out-Null }
$exists = Invoke-Sql @('-h', '-1', '-Q', "SET NOCOUNT ON; SELECT COUNT(*) FROM sys.databases WHERE name = '$Database'")
if (-not ($exists -match '1')) { Invoke-Sql @('-Q', "CREATE DATABASE [$Database]") | Out-Null }
Get-ChildItem (Join-Path $PSScriptRoot '..\db') -Filter '*.sql' | Where-Object { $_.Name -match '^\d+_' } | Sort-Object Name | ForEach-Object {
  if ($SkipSeed -and $_.Name -like '003_*') { Write-Host "skipping $($_.Name) (demo data)"; return }
  Write-Host "applying $($_.Name)"; Invoke-Sql @('-d', $Database, '-i', $_.FullName) | Out-Null }
Write-Host "Done. Database '$Database' is ready."
