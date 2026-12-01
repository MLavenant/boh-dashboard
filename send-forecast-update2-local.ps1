#Requires -Version 5.1
<#
  Weekday UPDATE #2 of the Forecast flash (default 5:00 PM ET).
  1) Refresh FourVenues + Toast in the cloud (same as the morning pull, fv=now) and wait for it to finish.
  2) Send the flash again via local Outlook with "UPDATE #2" in the subject, to the wider list.

  The 9:00 / 9:30 flash is untouched (trigger-rdg-retry-and-forecast-email.ps1).
  Gates live in send-forecast-flash-email.cjs (FORECAST_EMAIL_MODE=update2): Mon-Fri, after 5 PM ET,
  FourVenues OK for today, one per Miami day. A failure sends one alert to Matthias.

  Manual test to Matthias only (no status written, no gates):
    $env:FORECAST_UPDATE2_TEST='1'; powershell -File send-forecast-update2-local.ps1 -SkipDispatch
#>
param(
  [int]$WaitMinutes = 15,
  [switch]$SkipDispatch,
  [string]$Repo = 'MLavenant/boh-dashboard',
  [string]$Workflow = 'RDG Daily Forecast + Toast'
)

$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Dispatch = Join-Path $Root 'trigger-rdg-daily-dispatch.ps1'
$EmailBat = Join-Path $Root 'send-forecast-flash-email-local.bat'

if (-not $SkipDispatch) {
  $start = (Get-Date).ToUniversalTime().AddSeconds(-20)
  Write-Host '=== UPDATE #2 : cloud refresh (FourVenues + Toast, fv=now) ==='
  try {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Dispatch -Job both -Fv now
  } catch {
    Write-Host "Dispatch warn: $($_.Exception.Message)" -ForegroundColor Yellow
  }
  Start-Sleep -Seconds 20
  $deadline = (Get-Date).AddMinutes($WaitMinutes)
  while ((Get-Date) -lt $deadline) {
    try {
      $runs = gh run list --repo $Repo --workflow $Workflow --event workflow_dispatch --limit 6 --json databaseId,status,conclusion,createdAt | ConvertFrom-Json
      $mine = $runs | Where-Object { [DateTimeOffset]::Parse($_.createdAt).UtcDateTime -ge $start } |
        Sort-Object { [DateTimeOffset]::Parse($_.createdAt).UtcDateTime } | Select-Object -Last 1
      if ($mine -and $mine.status -eq 'completed') {
        Write-Host "Cloud refresh finished: run $($mine.databaseId) -> $($mine.conclusion)"
        break
      }
    } catch {
      Write-Host "Run check warn: $($_.Exception.Message)" -ForegroundColor Yellow
    }
    Start-Sleep -Seconds 20
  }
}

$env:FORECAST_EMAIL_MODE = 'update2'
$env:FORECAST_EMAIL_VIA = 'outlook'
$env:FORECAST_EMAIL_ATTEMPT = 'auto'
Write-Host '=== UPDATE #2 : local Outlook forecast email ==='
cmd /c "`"$EmailBat`""
exit $LASTEXITCODE
