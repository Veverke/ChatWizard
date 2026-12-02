<#
.SYNOPSIS
  Helpers shared by scripts/clean-local-data.ps1 and scripts/purge-agent.ps1.

.DESCRIPTION
  Both scripts have to agree on three things:

    * where the target IDE keeps its data (Get-IdeLocations),
    * which extension folders are still a *live* installation and therefore must
      never be removed (Get-InstalledExtensionPaths - reads extensions.json),
    * where the "deferred purge" bookkeeping lives (Get-PurgeManifestPath).

  The manifest is written by clean-local-data.ps1 when a path refuses to be
  deleted (a running IDE holds it open) and consumed by purge-agent.ps1, which
  keeps retrying after the IDE has exited. It is deliberately stored OUTSIDE the
  paths being deleted - a manifest inside %LOCALAPPDATA%\ChatWizard would be
  removed by the very purge it is describing.

  Dot-source it: `. (Join-Path $PSScriptRoot 'lib/purge-common.ps1')`
#>

$script:PurgeManifestVersion = 1

function Test-IsMacOS {
    try {
        return [System.Runtime.InteropServices.RuntimeInformation]::IsOSPlatform(
            [System.Runtime.InteropServices.OSPlatform]::OSX)
    } catch {
        return $false
    }
}

<# Resolves the per-IDE locations (user data, extensions folder, shared cache). #>
function Get-IdeLocations {
    param([string]$Ide)

    $homeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
    $folderName = if ($Ide -eq 'cursor') { 'Cursor' } else { 'Code' }
    $extRoot = if ($Ide -eq 'cursor') { '.cursor' } else { '.vscode' }
    $displayName = if ($Ide -eq 'cursor') { 'Cursor' } else { 'VS Code' }
    $processes = if ($Ide -eq 'cursor') { @('Cursor') } else { @('Code', 'Code - Insiders') }
    $cliName = if ($Ide -eq 'cursor') { 'cursor' } else { 'code' }

    if ($env:OS -eq 'Windows_NT') {
        $appData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $homeDir 'AppData\Roaming' }
        $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $homeDir 'AppData\Local' }
        $userData = Join-Path $appData $folderName
        $extensions = Join-Path $homeDir (Join-Path $extRoot 'extensions')
        $sharedCache = Join-Path $localAppData 'ChatWizard'
    } elseif (Test-IsMacOS) {
        $userData = Join-Path $homeDir ('Library/Application Support/' + $folderName)
        $extensions = Join-Path $homeDir (Join-Path $extRoot 'extensions')
        $sharedCache = Join-Path $homeDir 'Library/Application Support/ChatWizard'
    } else {
        $userData = Join-Path $homeDir (Join-Path '.config' $folderName)
        $extensions = Join-Path $homeDir (Join-Path $extRoot 'extensions')
        $sharedCache = Join-Path $homeDir (Join-Path '.local/share' 'chatwizard')
    }

    return [pscustomobject]@{
        DisplayName = $displayName
        Processes = $processes
        CliName = $cliName
        UserData = $userData
        Extensions = $extensions
        SharedCache = $sharedCache
        Settings = Join-Path $userData (Join-Path 'User' 'settings.json')
    }
}

<#
  Returns the absolute folders of the extensions the IDE currently believes are
  installed, read from <extensions>/extensions.json.

  Needed before deleting a `veverke.chatwizard-<version>` folder: after a fresh
  install the *new* folder is a live installation, while the old version left
  behind by a failed uninstall is not. Deleting the former would break the IDE
  install, so the purge only removes folders that are absent from this list.
#>
function Get-InstalledExtensionPaths {
    param(
        [string]$ExtensionsRoot,
        [string]$ExtensionId = 'veverke.chatwizard'
    )

    $result = New-Object System.Collections.ArrayList
    if (-not $ExtensionsRoot) { return $result }

    $index = Join-Path $ExtensionsRoot 'extensions.json'
    if (-not (Test-Path -LiteralPath $index -PathType Leaf)) { return $result }

    try {
        $data = Get-Content -LiteralPath $index -Raw -ErrorAction Stop | ConvertFrom-Json
    } catch {
        return $result
    }

    foreach ($item in @($data)) {
        if (-not $item) { continue }

        $id = $null
        if ($item.identifier -and $item.identifier.id) { $id = [string]$item.identifier.id }
        if ($id -and $ExtensionId -and ($id -ne $ExtensionId)) { continue }

        $location = $null
        if ($item.relativeLocation) {
            $location = [string]$item.relativeLocation
        } elseif ($item.location -and $item.location.fsPath) {
            $location = [string]$item.location.fsPath
        }
        if (-not $location) { continue }

        if (-not [System.IO.Path]::IsPathRooted($location)) {
            $location = Join-Path $ExtensionsRoot $location
        }
        try {
            $location = [System.IO.Path]::GetFullPath($location).TrimEnd('\', '/')
        } catch {
            continue
        }
        [void]$result.Add($location)
    }

    # Note: this returns the entries enumerated, so a single hit arrives as a
    # bare string. Callers that need a collection must wrap the call in @(...).
    return $result
}

<# Every live process of the target IDE (Code, Code - Insiders, Cursor, ...). #>
function Get-IdeProcesses {
    param([string[]]$Names)

    $found = @()
    foreach ($name in @($Names)) {
        if (-not $name) { continue }
        $hits = @(Get-Process -Name $name -ErrorAction SilentlyContinue)
        if ($hits.Count -gt 0) { $found += $hits }
    }
    return $found
}

<# Manifest bookkeeping lives in %TEMP%\ChatWizard-purge (never inside a purge target). #>
function Get-PurgeStateDir {
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) 'ChatWizard-purge'
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    return $dir
}

function Get-PurgeManifestPath {
    param([string]$Target = 'vscode')
    return (Join-Path (Get-PurgeStateDir) ('purge-{0}.json' -f $Target))
}

function Get-PurgeAgentLogPath {
    param([string]$Target = 'vscode')
    return (Join-Path (Get-PurgeStateDir) ('purge-{0}.log' -f $Target))
}

<#
  One queued path. `KeepInstalled` marks extension folders that must be skipped
  while extensions.json still lists them (they are the live install).
#>
function New-PurgeManifestEntry {
    param(
        [string]$Path,
        [string]$Label,
        [bool]$KeepInstalled = $false
    )

    return [pscustomobject]@{
        path = $Path
        label = $Label
        keepInstalled = $KeepInstalled
    }
}

<# Reads a manifest; returns $null when absent or unreadable. #>
function Read-PurgeManifest {
    param([string]$Path)

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop
        if (-not $raw) { return $null }
        return ($raw | ConvertFrom-Json)
    } catch {
        return $null
    }
}

function Save-PurgeManifest {
    param(
        [string]$Path,
        $Manifest
    )

    if (-not $Manifest) { return $false }
    try {
        $parent = Split-Path -Parent $Path
        if ($parent -and -not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Force -Path $parent | Out-Null
        }
        $json = $Manifest | ConvertTo-Json -Depth 8
        Write-TextFileNoBom -Path $Path -Content $json
        return $true
    } catch {
        return $false
    }
}

function Remove-PurgeManifestFile {
    param([string]$Path)

    if (-not (Test-Path -LiteralPath $Path)) { return }
    try { Remove-Item -LiteralPath $Path -Force -ErrorAction Stop } catch { }
}

<#
  Writes UTF-8 *without* a BOM. `Set-Content -Encoding UTF8` emits a BOM under
  Windows PowerShell, and a BOM makes JSON.parse() throw in
  scripts/rebuild-native.js, which reads vscode-host-runtime.json.
#>
function Write-TextFileNoBom {
    param(
        [string]$Path,
        [string]$Content
    )

    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $encoding)
}

<#
  Normalises the `paths` collection of a manifest into an ArrayList of entries.
  ConvertTo-Json collapses a one-element array into a bare object, so callers
  must never index into `paths` directly.
#>
function Get-PurgeManifestEntries {
    param($Manifest)

    $entries = New-Object System.Collections.ArrayList
    if (-not $Manifest) { return $entries }
    foreach ($item in @($Manifest.paths)) {
        if (-not $item) { continue }
        $path = [string]$item.path
        if (-not $path) { continue }
        $label = if ($item.label) { [string]$item.label } else { 'queued path' }
        [void]$entries.Add((New-PurgeManifestEntry -Path $path -Label $label -KeepInstalled ([bool]$item.keepInstalled)))
    }

    # Enumerated on return: wrap the call in @(...) to get a collection, because
    # a single entry would otherwise arrive as a bare PSCustomObject whose .Count
    # is $null in PowerShell 5.1.
    return $entries
}

