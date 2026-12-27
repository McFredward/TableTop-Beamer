<#
.SYNOPSIS
Set up or open the dedicated TT-Beamer Output browser on Windows 10/11.
Works for both a separate Windows PC on the LAN and the same Windows PC running TT-Beamer.
#>
# TT-BEAMER-WIN-LAUNCHER-V1
param(
  [Parameter(Position = 0)]
  [string]$Origin = "",
  [Parameter(Position = 1)]
  [string]$Token = "",
  [switch]$Start
)

$ErrorActionPreference = "Stop"

$DataDir = Join-Path $env:LOCALAPPDATA "tt-beamer-output"
$ProfileDir = Join-Path $DataDir "browser-profile"
$SavedOriginFile = Join-Path $DataDir "server"
$InstalledLauncher = Join-Path $DataDir "setup-windows-output.ps1"

function Fail([string]$Message) {
  [Console]::Error.WriteLine("TT-Beamer: $Message")
  exit 1
}

function Find-OutputBrowser {
  $roots = @()
  if ($env:ProgramFiles) {
    $roots += (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe")
    $roots += (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe")
  }
  if (${env:ProgramFiles(x86)}) {
    $roots += (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe")
    $roots += (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe")
  }
  if ($env:LOCALAPPDATA) {
    $roots += (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe")
    $roots += (Join-Path $env:LOCALAPPDATA "Chromium\Application\chrome.exe")
  }
  foreach ($candidate in $roots) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) {
      return $candidate
    }
  }
  foreach ($cmd in @("chrome.exe", "msedge.exe", "chromium.exe")) {
    $found = Get-Command $cmd -ErrorAction SilentlyContinue
    if ($found -and $found.Source) {
      return $found.Source
    }
  }
  return $null
}

if ($Start) {
  if (-not (Test-Path -LiteralPath $SavedOriginFile)) {
    Fail "Run the setup command from Projection -> Output & camera in the TT-Beamer dashboard first."
  }
  $Origin = (Get-Content -LiteralPath $SavedOriginFile -Raw).Trim()
  $Mode = "kiosk"
} elseif ($Origin -and $Token) {
  if ($Token -notmatch "^[0-9a-f]{32}$") {
    Fail "Use a fresh setup command from the TT-Beamer dashboard."
  }
  $Mode = "setup"
} elseif ($Origin) {
  $Mode = "kiosk"
} else {
  Fail "Open Projection -> Output & camera on the TT-Beamer PC and copy the Windows setup command."
}

$Origin = $Origin.Trim().TrimEnd("/")
if ($Origin -notmatch "^https?://[A-Za-z0-9.\-]+(:[0-9]{1,5})?$") {
  Fail "Use the TT-Beamer server address from the dashboard."
}

$Browser = Find-OutputBrowser
if (-not $Browser) {
  Fail "Install Google Chrome or Microsoft Edge and run this command again."
}

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null

$BrowserArgs = @(
  "--user-data-dir=$ProfileDir",
  "--no-first-run",
  "--no-default-browser-check",
  "--autoplay-policy=no-user-gesture-required",
  "--test-type"
)
if ($Origin.StartsWith("http://")) {
  $BrowserArgs += "--unsafely-treat-insecure-origin-as-secure=$Origin"
}

if ($Mode -eq "kiosk") {
  Start-Process -FilePath $Browser -ArgumentList ($BrowserArgs + @("--kiosk", "$Origin/output/"))
  exit 0
}

# Pair this Windows host's IP address for board camera uploads.
try {
  $body = @{ token = $Token } | ConvertTo-Json -Compress
  Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$Origin/api/camera/pair" `
    -ContentType "application/json" -Body $body -TimeoutSec 10 | Out-Null
} catch {
  Fail "Pairing failed. Check that both devices are on the same network (and Windows Firewall allows port) and get a new setup command."
}

# Persist launcher & Start Menu shortcut for one-click fullscreen launch later.
if ($PSCommandPath -and ($PSCommandPath -ne $InstalledLauncher)) {
  Copy-Item -LiteralPath $PSCommandPath -Destination $InstalledLauncher -Force
}
Set-Content -LiteralPath $SavedOriginFile -Value $Origin -Encoding UTF8 -NoNewline

try {
  $startMenu = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
  if (Test-Path -LiteralPath $startMenu) {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut((Join-Path $startMenu "TT-Beamer Output.lnk"))
    $shortcut.TargetPath = "powershell.exe"
    $shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$InstalledLauncher`" -Start"
    $shortcut.WorkingDirectory = $DataDir
    $shortcut.Description = "Launch TT-Beamer fullscreen projector output and board camera"
    $shortcut.Save()
  }
} catch {
  # Shortcut creation is optional; setup continues cleanly even if restricted.
}

Write-Host 'In the browser window, choose "Allow while visiting the site" for the board camera.'
Write-Host 'The browser will switch to fullscreen automatically when TT-Beamer receives the first image.'

$setupProc = Start-Process -FilePath $Browser -ArgumentList ($BrowserArgs + @("--new-window", "$Origin/output/")) -PassThru

try {
  while (-not $setupProc.HasExited) {
    try {
      $statusResp = Invoke-RestMethod -UseBasicParsing -Method Get -Uri "$Origin/api/camera/status" -TimeoutSec 3
      if ($statusResp.status -eq "streaming") {
        # Give Chromium/Edge a moment to flush the camera permission to its profile before switching to kiosk.
        Start-Sleep -Seconds 2
        if (-not $setupProc.HasExited) {
          $setupProc.CloseMainWindow() | Out-Null
          Start-Sleep -Milliseconds 800
          if (-not $setupProc.HasExited) {
            Stop-Process -Id $setupProc.Id -Force -ErrorAction SilentlyContinue
          }
        }
        Start-Process -FilePath $Browser -ArgumentList ($BrowserArgs + @("--kiosk", "$Origin/output/"))
        exit 0
      }
    } catch {
      # Wait for the first frame.
    }
    Start-Sleep -Seconds 2
  }
} finally {
  if ($setupProc -and (-not $setupProc.HasExited)) {
    # Leave browser untouched if script was interrupted after launching kiosk.
  }
}

Write-Host "To run camera setup again, get a fresh setup command from the dashboard."
