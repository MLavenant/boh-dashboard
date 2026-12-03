#Requires -Version 5.1
<#
  Weekday 'LATE NIGHT BASEL TRACKER FLASH' (default 5:00 PM ET): Basel Tracker, now vs this morning vs yesterday.
  1) Refresh FourVenues + Toast in the cloud (same as the morning pull, fv=now) and wait for it to finish.
  2) Send the Basel update via local Outlook, subject "LATE NIGHT BASEL TRACKER FLASH", to the list in update2-recipients.txt (same list as the morning flash).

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
# Goes live Thu 2026-12-03: nothing is dispatched or sent before then.
if (-not $env:FORECAST_UPDATE2_TEST -and -not $env:FORECAST_EMAIL_FORCE -and (Get-Date).ToString('yyyy-MM-dd') -lt '2026-12-03') { Write-Host 'Goes live 2026-12-03 - skipping today.'; exit 0 }

# FourVenues + Toast freshness is enforced inside send-forecast-flash-email.cjs (data-fresh.cjs): it sends only if both were pulled
# in the last 45 minutes, otherwise it starts the cloud pull and waits, and on failure sends an alert instead of the email.
# The 4:50 PM task (RDG-Basel-Refresh-1650) pulls both just before this runs.

$env:FORECAST_EMAIL_MODE = 'update2'
$env:FORECAST_EMAIL_VIA = 'outlook'
$env:FORECAST_EMAIL_ATTEMPT = 'auto'
Write-Host '=== UPDATE #2 : local Outlook forecast email ==='
cmd /c "`"$EmailBat`""
exit $LASTEXITCODE
