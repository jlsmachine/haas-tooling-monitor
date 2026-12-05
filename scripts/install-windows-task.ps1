<#
.SYNOPSIS
  Registers a Windows Task Scheduler job that checks your Haas Tooling Monitor Worker
  at 8:02 AM, 12:02 PM, and 4:02 PM daily and shows native Windows toast notifications.

.EXAMPLE
  .\scripts\install-windows-task.ps1 -WorkerUrl "https://haas-tooling-monitor.your-subdomain.workers.dev"
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$WorkerUrl,

  [string]$TaskName = "HaasToolingMonitorNotifier"
)

$ErrorActionPreference = "Stop"

$scriptPath = Join-Path $PSScriptRoot "windows-notifier.ps1"
if (!(Test-Path $scriptPath)) {
  throw "Could not find $scriptPath"
}

$argList = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$scriptPath`" -WorkerUrl `"$($WorkerUrl.TrimEnd('/'))`""
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $argList

$triggers = @(
  (New-ScheduledTaskTrigger -Daily -At "08:02"),
  (New-ScheduledTaskTrigger -Daily -At "12:02"),
  (New-ScheduledTaskTrigger -Daily -At "16:02")
)

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $triggers `
  -Settings $settings `
  -Description "Polls Haas Tooling Monitor Worker at 8:02 AM, 12:02 PM, and 4:02 PM for new products and shows Windows toast notifications." `
  -Force | Out-Null

Write-Output "Installed scheduled task '$TaskName' (runs daily at 8:02 AM, 12:02 PM, and 4:02 PM)."
Write-Output "To remove later: Unregister-ScheduledTask -TaskName '$TaskName' -Confirm:`$false"
