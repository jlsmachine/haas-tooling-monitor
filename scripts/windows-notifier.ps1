<#
.SYNOPSIS
  Checks the deployed Haas Tooling Monitor Worker for new products and displays
  a native Windows desktop toast notification.

.EXAMPLE
  .\scripts\windows-notifier.ps1 -WorkerUrl "https://haas-tooling-monitor.your-subdomain.workers.dev"

.EXAMPLE
  .\scripts\windows-notifier.ps1 -WorkerUrl "https://haas-tooling-monitor.your-subdomain.workers.dev" -TestToast
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $false)]
  [string]$WorkerUrl = $env:HAAS_MONITOR_URL,

  [switch]$TestToast,
  [switch]$ShowLatestOnFirstRun
)

$ErrorActionPreference = "Stop"

function Show-WindowsToast {
  param(
    [string]$Title,
    [string]$Body,
    [string]$LaunchUrl
  )

  try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

    $escapedTitle = [System.Security.SecurityElement]::Escape($Title)
    $escapedBody = [System.Security.SecurityElement]::Escape($Body)
    $escapedUrl = [System.Security.SecurityElement]::Escape($LaunchUrl)

    $xmlString = @"
<toast activationType="protocol" launch="$escapedUrl">
  <visual>
    <binding template="ToastGeneric">
      <text>$escapedTitle</text>
      <text>$escapedBody</text>
    </binding>
  </visual>
</toast>
"@

    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $xml.LoadXml($xmlString)

    # Uses Windows PowerShell's registered AppUserModelId so toasts work without extra modules
    $appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
    $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
    return
  } catch {
    # Fallback to Windows Forms system tray balloon notification
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $notify = New-Object System.Windows.Forms.NotifyIcon
    $notify.Icon = [System.Drawing.SystemIcons]::Information
    $notify.Visible = $true
    $notify.ShowBalloonTip(8000, $Title, $Body, [System.Windows.Forms.ToolTipIcon]::Info)
    Start-Sleep -Seconds 9
    $notify.Dispose()
  }
}

if ($TestToast) {
  Show-WindowsToast `
    -Title "Haas Tooling Monitor (Test)" `
    -Body "EDM-2000H, Portable EDM Tap Remover (09-1268) - Click to open Haas Tooling" `
    -LaunchUrl "https://www.haastooling.com/p/09-1268"
  Write-Output "Displayed test Windows toast notification."
  exit 0
}

if ([string]::IsNullOrWhiteSpace($WorkerUrl)) {
  Write-Error "Provide -WorkerUrl or set the HAAS_MONITOR_URL environment variable."
  exit 1
}

$baseUrl = $WorkerUrl.TrimEnd("/")
$stateDir = Join-Path $env:LOCALAPPDATA "HaasToolingMonitor"
$stateFile = Join-Path $stateDir "state.json"

if (!(Test-Path $stateDir)) {
  New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
}

$lastSeen = $null
if (Test-Path $stateFile) {
  try {
    $state = Get-Content -Path $stateFile -Raw | ConvertFrom-Json
    $lastSeen = $state.lastSeen
  } catch {
    $lastSeen = $null
  }
}

$endpoint = "$baseUrl/api/latest"
if ($lastSeen) {
  $encoded = [System.Uri]::EscapeDataString($lastSeen)
  $endpoint = "$endpoint?since=$encoded"
}

$response = Invoke-RestMethod -Uri $endpoint -Method Get -TimeoutSec 20
$finds = @($response.recentFinds)
$priceChanges = @($response.recentPriceChanges)

if ($null -eq $lastSeen -and -not $ShowLatestOnFirstRun) {
  $initTimestamp = if ($finds.Count -gt 0) { $finds[0].discoveredAt } elseif ($priceChanges.Count -gt 0) { $priceChanges[0].detectedAt } else { (Get-Date).ToUniversalTime().ToString("o") }
  @{ lastSeen = $initTimestamp } | ConvertTo-Json | Set-Content -Path $stateFile -Encoding UTF8
  Write-Output "Initialized local notifier state at $initTimestamp (no toast shown on first run)."
  exit 0
}

if ($finds.Count -eq 0 -and $priceChanges.Count -eq 0) {
  Write-Output "No new Haas Tooling products or price changes since $lastSeen."
  exit 0
}

if ($finds.Count -eq 1 -and $priceChanges.Count -eq 0) {
  $item = $finds[0]
  $priceText = if ($item.price) { " - `$$($item.price)" } else { "" }
  Show-WindowsToast `
    -Title "New Haas Tooling Product" `
    -Body "$($item.name) ($($item.sku))$priceText" `
    -LaunchUrl $item.url
} elseif ($finds.Count -gt 0) {
  $preview = ($finds | Select-Object -First 3 | ForEach-Object { "$($_.name) ($($_.sku))" }) -join ", "
  $extra = if ($priceChanges.Count -gt 0) { " + $($priceChanges.Count) price change(s)" } else { "" }
  Show-WindowsToast `
    -Title "$($finds.Count) New Haas Tooling Product(s)$extra" `
    -Body $preview `
    -LaunchUrl "$baseUrl/"
} elseif ($priceChanges.Count -eq 1) {
  $pc = $priceChanges[0]
  Show-WindowsToast `
    -Title "Haas Tooling Price Change" `
    -Body "$($pc.name) ($($pc.sku)): `$$($pc.oldPrice) -> `$$($pc.newPrice) ($($pc.deltaPercent)%)" `
    -LaunchUrl $pc.url
} else {
  $drops = @($priceChanges | Where-Object { $_.direction -eq "drop" }).Count
  $incs = $priceChanges.Count - $drops
  $preview = ($priceChanges | Select-Object -First 2 | ForEach-Object { "$($_.sku): `$$($_.oldPrice)->`$$($_.newPrice)" }) -join ", "
  Show-WindowsToast `
    -Title "$($priceChanges.Count) Haas Price Changes ($drops drop, $incs up)" `
    -Body $preview `
    -LaunchUrl "$baseUrl/#prices"
}

$timestamps = @()
if ($finds.Count -gt 0) { $timestamps += $finds[0].discoveredAt }
if ($priceChanges.Count -gt 0) { $timestamps += $priceChanges[0].detectedAt }
$newestTimestamp = ($timestamps | Sort-Object -Descending | Select-Object -First 1)
@{ lastSeen = $newestTimestamp } | ConvertTo-Json | Set-Content -Path $stateFile -Encoding UTF8
Write-Output "Notified $($finds.Count) new product(s) and $($priceChanges.Count) price change(s); updated state to $newestTimestamp."
