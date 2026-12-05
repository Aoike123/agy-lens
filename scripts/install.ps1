param(
  [string]$Version = "",
  [switch]$DryRun,
  [switch]$Help,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$RemainingArgs
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$PositionalArgs = @()
if ($Version) { $PositionalArgs += $Version }
if ($RemainingArgs) { $PositionalArgs += $RemainingArgs }

$ResolvedVersion = ""
foreach ($Arg in $PositionalArgs) {
  if ($Arg -eq "--dry-run" -or $Arg -eq "-n") {
    $DryRun = $true
  } elseif ($Arg -eq "--help" -or $Arg -eq "-h") {
    $Help = $true
  } elseif ($Arg.StartsWith("-")) {
    throw "Unknown option: $Arg"
  } elseif (-not $ResolvedVersion) {
    $ResolvedVersion = $Arg
  } else {
    throw "Unexpected argument: $Arg"
  }
}
$Version = $ResolvedVersion

$Repo = "Aoike123/agy-lens"
$PluginName = "agy-lens"
$PluginsRoot = Join-Path $HOME ".gemini\config\plugins"
$TargetDir = Join-Path $PluginsRoot $PluginName
$LegacyPulseDir = Join-Path $PluginsRoot "antigravity-pulse"
$LegacyDesktopDir = Join-Path $PluginsRoot "desktop-context"

if ($Help) {
  Write-Host "Agy Lens ($PluginName) Installer"
  Write-Host ""
  Write-Host "Usage:"
  Write-Host "  install.ps1 [-Version <version>] [-DryRun]"
  Write-Host "  install.ps1 [--dry-run] [version]"
  return
}

if ($Version) {
  $Tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
  $ReleaseUrl = "https://github.com/$Repo/releases/download/$Tag"
  $ZipName = "$PluginName-$Tag.zip"
} else {
  $ReleaseUrl = "https://github.com/$Repo/releases/latest/download"
  $ZipName = "$PluginName.zip"
}
$Url = "$ReleaseUrl/$ZipName"

if ($DryRun) {
  Write-Host "[dry-run] Agy Lens installer"
  Write-Host "[dry-run] Repository:   $Repo"
  Write-Host "[dry-run] Download URL: $Url"
  Write-Host "[dry-run] Target dir:   $TargetDir"
  if ((Test-Path -LiteralPath $LegacyPulseDir) -and ($LegacyPulseDir -ne $TargetDir)) {
    Write-Host "[dry-run] Would remove legacy install: $LegacyPulseDir"
  }
  if (Test-Path -LiteralPath $LegacyDesktopDir) {
    Write-Host "[dry-run] Note: Legacy folder exists at $LegacyDesktopDir"
  }
  return
}

$InstallId = [Guid]::NewGuid().ToString("N")
$LockDir = Join-Path $PluginsRoot ".agy-lens-install.lock"
$LockCandidate = Join-Path $PluginsRoot ".agy-lens-install-$InstallId"
$BackupDir = "$TargetDir.bak-" + $InstallId.Substring(0, 8)
$ZipPath = Join-Path $LockDir "$PluginName.zip"
$SumsPath = Join-Path $LockDir "SHA256SUMS.txt"
$ExtractDir = Join-Path $LockDir "extract"

# Renaming a unique directory acquires the lock atomically, even on simultaneous starts.
[System.IO.Directory]::CreateDirectory($LockCandidate) | Out-Null
try {
  [System.IO.Directory]::Move($LockCandidate, $LockDir)
} catch {
  [System.IO.Directory]::Delete($LockCandidate)
  throw "Could not acquire install lock at ${LockDir}: $_"
}

try {
  Write-Host "Downloading Agy Lens ($Url)..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $Url -OutFile $ZipPath -UseBasicParsing -TimeoutSec 180
  Invoke-WebRequest -Uri "$ReleaseUrl/SHA256SUMS.txt" -OutFile $SumsPath -UseBasicParsing -TimeoutSec 180

  $EntryPattern = '^(\S+)\s+\*?' + [regex]::Escape($ZipName) + '\s*$'
  $ExpectedHashes = @(foreach ($Line in (Get-Content -LiteralPath $SumsPath)) {
    if ($Line -cmatch $EntryPattern) { $Matches[1] }
  })
  if ($ExpectedHashes.Count -ne 1 -or $ExpectedHashes[0] -notmatch '^[0-9a-fA-F]{64}$') {
    throw "Expected one SHA-256 entry for $ZipName in SHA256SUMS.txt"
  }
  if ((Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash -ne $ExpectedHashes[0]) {
    throw "SHA-256 mismatch for $ZipName"
  }

  Write-Host "Extracting package..." -ForegroundColor Cyan
  Expand-Archive -LiteralPath $ZipPath -DestinationPath $ExtractDir -Force

  $SourceDir = Join-Path $ExtractDir $PluginName
  foreach ($File in @("plugin.json", "sidecars/agy-lens/main.mjs", "sidecars/agy-lens/sidecar.json", "sidecars/agy-lens/web/index.html")) {
    if (-not (Test-Path -LiteralPath (Join-Path $SourceDir $File) -PathType Leaf)) {
      throw "Invalid package: missing $PluginName/$File"
    }
  }

  $RestoreBackup = $false
  try {
    if (Test-Path -LiteralPath $TargetDir) {
      if (Test-Path -LiteralPath $BackupDir) {
        throw "Backup path already exists: $BackupDir"
      }
      $RestoreBackup = $true
      Move-Item -LiteralPath $TargetDir -Destination $BackupDir
    }
    Move-Item -LiteralPath $SourceDir -Destination $TargetDir
    if ($RestoreBackup) {
      $BackupData = Join-Path $BackupDir "sidecars/agy-lens/.data"
      $TargetData = Join-Path $TargetDir "sidecars/agy-lens/.data"
      if (Test-Path -LiteralPath $BackupData) {
        if (Test-Path -LiteralPath $TargetData) {
          Remove-Item -LiteralPath $TargetData -Recurse -Force
        }
        Copy-Item -LiteralPath $BackupData -Destination $TargetData -Recurse -Force
      }
      $RestoreBackup = $false
      Remove-Item -LiteralPath $BackupDir -Recurse -Force
    }
  } finally {
    if ($RestoreBackup -and (Test-Path -LiteralPath $BackupDir)) {
      if (Test-Path -LiteralPath $TargetDir) {
        Move-Item -LiteralPath $TargetDir -Destination (Join-Path $LockDir "failed-install")
      }
      Move-Item -LiteralPath $BackupDir -Destination $TargetDir
      Write-Host "Restored previous install: $TargetDir" -ForegroundColor Yellow
    }
  }

  if ((Test-Path -LiteralPath $LegacyPulseDir) -and ($LegacyPulseDir -ne $TargetDir)) {
    Remove-Item -LiteralPath $LegacyPulseDir -Recurse -Force
    Write-Host "Removed legacy plugin folder: $LegacyPulseDir" -ForegroundColor Yellow
  }

  Write-Host ""
  Write-Host "Agy Lens installed to: $TargetDir" -ForegroundColor Green
  Write-Host ""
  Write-Host "Next steps / 接下来只需 3 步:" -ForegroundColor White
  Write-Host "  1. Restart Antigravity 2.0 / 重启 Antigravity"
  Write-Host "  2. Open Customizations -> Installed, and enable 'Agy Lens' / 在设置 Customizations -> Installed 中启用 Agy Lens"
  Write-Host "  3. Open any conversation and open 'Agy Lens' in the right-side pane / 打开任意对话，在右侧边栏打开 Agy Lens"

  if (Test-Path -LiteralPath $LegacyDesktopDir) {
    Write-Host ""
    Write-Host "Note: Legacy folder found at $LegacyDesktopDir. Remove or disable it to avoid duplicate panels." -ForegroundColor Yellow
  }
} finally {
  Remove-Item -LiteralPath $LockDir -Recurse -Force
}
