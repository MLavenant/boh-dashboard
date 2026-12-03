#Requires -Version 5.1
<#
  Morning flash schedule (weekdays, ET):
    8:25  RDG-Toast-BS-Daily       pull FourVenues + Toast (cloud, fv=now)
    9:00  -Attempt 900             REFRESH ONLY: pull FourVenues + Toast again and wait for it. No email.
    9:30  -Attempt 930             SEND the morning flash. The node script (send-forecast-flash-email.cjs) refuses to send
                                   unless FourVenues AND Toast were both pulled in the last 45 minutes (data-fresh.cjs);
                                   if they are older it starts the pull and waits, and if that fails it sends an alert instead.
#>
param(
  [ValidateSet('900', '930')]
  [string]$Attempt = '930',
  [string]$Job = 'both'
)

$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$EmailBat = Join-Path $Root 'send-forecast-flash-email-local.bat'
try { Start-Transcript -Path (Join-Path $Root 'logs\retry-wait.log') -Append | Out-Null } catch {}
Set-Location $Root

if ($Attempt -eq '900') {
  Write-Host '=== 9:00 : refresh FourVenues + Toast (no email) ==='
  node (Join-Path $Root 'data-fresh.cjs') --force
  exit $LASTEXITCODE
}

$env:FORECAST_EMAIL_ATTEMPT = $Attempt
$env:FORECAST_EMAIL_VIA = 'outlook'
Write-Host "=== $Attempt : local Outlook forecast email (gated on fresh FourVenues + Toast) ==="
cmd /c "`"$EmailBat`""
exit $LASTEXITCODE
