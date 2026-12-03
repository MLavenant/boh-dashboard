#Requires -Version 5.1
<#
  9:00 / 9:30 morning flash.
  1) Make sure FourVenues + Toast are freshly pulled into Firebase BEFORE the email:
     - the 8:25 task already pulled both (fv=now). If that cloud run finished OK within the last 90 minutes, it is reused.
     - otherwise a new pull (both, fv=now) is started and we wait for it to finish (max 12 minutes).
  2) Send the Forecast flash via local Outlook (gates in send-forecast-flash-email.cjs still apply: one per day, live from 2026-12-03).
#>
param(
  [ValidateSet('900', '930')]
  [string]$Attempt = '900',
  [ValidateSet('both', 'fourvenues', 'toast')]
  [string]$Job = 'both',
  [int]$WaitMinutes = 12,
  [int]$FreshMinutes = 90,
  [switch]$NoEmail,
  [string]$Repo = 'MLavenant/boh-dashboard',
  [string]$Workflow = 'RDG Daily Forecast + Toast'
)

$ErrorActionPreference = 'Continue'
try { Start-Transcript -Path (Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'logs\retry-wait.log') -Append | Out-Null } catch {}
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Dispatch = Join-Path $Root 'trigger-rdg-daily-dispatch.ps1'
$EmailBat = Join-Path $Root 'send-forecast-flash-email-local.bat'

function Get-Runs {
  try { $x = gh run list --repo $Repo --workflow $Workflow --event workflow_dispatch --limit 8 --json databaseId,status,conclusion,createdAt,updatedAt | ConvertFrom-Json; foreach ($r in $x) { $r } } catch { }
}

$fresh = $null
$cut = (Get-Date).ToUniversalTime().AddMinutes(-$FreshMinutes)
foreach ($r in (Get-Runs)) {
  if ($r.status -eq 'completed' -and $r.conclusion -eq 'success' -and [DateTimeOffset]::Parse($r.updatedAt).UtcDateTime -ge $cut) { $fresh = $r; break }
}

if ($fresh) {
  Write-Host "=== Retry $Attempt : data already refreshed (run $($fresh.databaseId) finished $($fresh.updatedAt)) - sending now ==="
} else {
  $start = (Get-Date).ToUniversalTime().AddSeconds(-20)
  Write-Host "=== Retry $Attempt : cloud refresh FourVenues + Toast (fv=now), then wait ==="
  try {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Dispatch -Job $Job -Fv now
  } catch {
    Write-Host "Dispatch warn: $($_.Exception.Message)" -ForegroundColor Yellow
  }
  Start-Sleep -Seconds 20
  $deadline = (Get-Date).AddMinutes($WaitMinutes)
  while ((Get-Date) -lt $deadline) {
    $all = @(Get-Runs)
    Write-Host ('poll: ' + $all.Count + ' runs, start=' + $start.ToString('o'))
    $mine = $all | Where-Object { [DateTimeOffset]::Parse($_.createdAt).UtcDateTime -ge $start } |
      Sort-Object { [DateTimeOffset]::Parse($_.createdAt).UtcDateTime } | Select-Object -Last 1
    if ($mine -and $mine.status -eq 'completed') {
      Write-Host "Cloud refresh finished: run $($mine.databaseId) -> $($mine.conclusion)"
      break
    }
    Start-Sleep -Seconds 15
  }
}

if ($NoEmail) { Write-Host 'NoEmail test - done'; exit 0 }
$env:FORECAST_EMAIL_ATTEMPT = $Attempt
$env:FORECAST_EMAIL_VIA = 'outlook'
Write-Host "=== Retry $Attempt : local Outlook forecast email ==="
cmd /c "`"$EmailBat`""
exit $LASTEXITCODE
