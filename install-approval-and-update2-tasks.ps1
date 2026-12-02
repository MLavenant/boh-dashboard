#Requires -Version 5.1
<#
  Registers two Windows scheduled tasks for the signed-in user (same style as the 9:00 / 9:30 flash tasks):
    1) RDG-Approval-Newsletter-Weekly   Mondays 8:00 AM   -> send-approval-newsletter-local.bat (email to Takuma)
    2) RDG-Basel-Update-1900           Mon-Fri 7:00 PM   -> send-forecast-update2-local.ps1 (Update BASEL TRACKER FLASH)

  No admin needed. The PC must be on and Outlook signed in at those times (same as the 9:00 flash).
  Change the hour by re-running with -UpdateHour <h> (and set FORECAST_UPDATE2_HOUR=<h> for the script gate). Default is 19 (7 PM).

    powershell -ExecutionPolicy Bypass -File install-approval-and-update2-tasks.ps1
#>
param(
  [int]$UpdateHour = 19,
  [string]$NewsletterTime = '08:00'
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$user = "$env:USERDOMAIN\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)

# 1) Weekly approval email, Monday
$act1 = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$Root\send-approval-newsletter-local.bat`""
$trg1 = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday -At $NewsletterTime
Register-ScheduledTask -TaskName 'RDG-Approval-Newsletter-Weekly' -Action $act1 -Trigger $trg1 -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Registered RDG-Approval-Newsletter-Weekly (Mondays $NewsletterTime)" -ForegroundColor Green

# 2) Forecast flash UPDATE #2, weekdays
$at = [datetime]::Today.AddHours($UpdateHour)
$act2 = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$Root\send-forecast-update2-local.ps1`""
$trg2 = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At $at
Unregister-ScheduledTask -TaskName 'RDG-Forecast-Update2-1700' -Confirm:$false -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName 'RDG-Basel-Update-1900' -Action $act2 -Trigger $trg2 -Principal $principal -Settings $settings -Force | Out-Null
Write-Host ("Registered RDG-Basel-Update-1900 (Mon-Fri {0:h:mm tt})" -f $at) -ForegroundColor Green

Get-ScheduledTask -TaskName 'RDG-Approval-Newsletter-Weekly','RDG-Basel-Update-1900' |
  ForEach-Object { '{0}  next: {1}' -f $_.TaskName, (Get-ScheduledTaskInfo $_).NextRunTime }
