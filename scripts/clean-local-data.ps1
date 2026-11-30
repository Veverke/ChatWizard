<#
.SYNOPSIS
  Deletes every local ChatWizard artefact for one IDE: extension data, the
  downloaded AI model, per-workspace caches and the shared SQLite databases.

.DESCRIPTION
  Removes (best effort, with retries):

  Per IDE (VS Code or Cursor)
    <userData>/User/globalStorage/veverke.chatwizard/       (whole folder)
        chatwizard-kb.json                 knowledge-base classification data
        chatwizard-classification.json     shared topic classification
        chatwizard-metadata.json           pins, custom titles, tags, notes, ratings
        chatwizard-folders.json            user folder tree
        chatwizard-auto-folders.json       automatic (context) folder tree
        chatwizard-auto-classify.json      state of the last automatic run
        telemetry.jsonl                    local telemetry log
        mcp-token.txt                      token for the local MCP/REST server
        cloud-sync-key.bin / -state.json   cloud-sync key + sync state
        archive/                           archived sessions (only copy of some chats)
        models/                            Xenova/all-MiniLM-L6-v2 model download,
                                           ready/failure markers and sentinel
    <userData>/User/workspaceStorage/<hash>/veverke.chatwizard/
        semantic-embeddings.bin            per-workspace semantic index
    <userData>/CachedExtensionVSIXs/veverke.chatwizard-*.vsix
        the IDE's cached copy of an already installed VSIX
    <extensions>/veverke.chatwizard-<version>/
        only when the uninstall left the folder behind

  Shared across IDEs (skip with -KeepSharedCache)
    <shared cache dir>  (Windows: %LOCALAPPDATA%\ChatWizard)
        chatwizard-cache.db (+ -wal / -shm)    sessions, messages, bookmarks,
                                              removed turns, original transcripts
        chatwizard-log-events.db (+ -wal/-shm) normalised agent logs
        vscode-host-runtime.json              KEPT - the Electron / ABI record that
                                              scripts/rebuild-native.js reads, so the
                                              next build still targets the installed IDE
        original-conversations/               exported full transcripts
        A custom `chatwizard.sharedCacheDir` from the IDE's User/settings.json is
        honoured as well as the default path.

  Files held open by a running IDE cannot be deleted on Windows: the extension
  host keeps both SQLite databases open and the loaded better_sqlite3.node locks
  the extension folder. The script therefore deletes everything it can right
  away and hands the remaining paths to scripts/purge-agent.ps1, a detached
  worker that finishes the purge as soon as the IDE has exited. Running
  `npm run clean:data:<target>` from inside that very IDE therefore still ends
  in a fully purged state, without a manual second run. A manifest in
  %TEMP%\ChatWizard-purge is the hand-off; it survives a killed agent, so the
  next run continues where the previous one stopped.

  Exit codes:
    0  purge finished, or a deferred purge was scheduled with the agent
    4  locked paths remain and no agent could be scheduled (-NoDefer)

.PARAMETER Target
  Which IDE's data to clean: 'vscode' (default) or 'cursor'.

.PARAMETER KeepExtensionData
  Keep the per-IDE extension data (globalStorage, workspaceStorage, cached VSIX
  and a leftover extension folder) and only clean the shared cache.

.PARAMETER KeepSharedCache
  Keep the cross-IDE shared cache directory (the SQLite databases). Use this when
  you want a clean extension install without losing bookmarks/tags of other IDEs.

.PARAMETER DryRun
  Report what would be deleted (and how much space it occupies) without deleting.

.PARAMETER NoDefer
  Do not queue locked paths for the background purge agent. The script then just
  reports them and exits with code 4, leaving a manual re-run to the user.

.PARAMETER RestartIde
  Queue the whole purge to the agent and let it close the target IDE (gracefully,
  then forcibly after 25 s), delete everything, and reopen it on -ReopenFolder.
  This is the fully unattended variant: `npm run clean:data:vscode -- -RestartIde`.

.PARAMETER ReopenFolder
  Folder(s) the IDE is reopened with by -RestartIde. Defaults to the current
  directory.

.PARAMETER WaitSeconds
  How long the background agent waits for the IDE to exit before it gives up and
  leaves the manifest for the next run. Default: 1800 (30 minutes).

.EXAMPLE
  .\scripts\clean-local-data.ps1
  .\scripts\clean-local-data.ps1 -Target cursor
  .\scripts\clean-local-data.ps1 -DryRun
  .\scripts\clean-local-data.ps1 -KeepSharedCache
  .\scripts\clean-local-data.ps1 -RestartIde
  .\scripts\clean-local-data.ps1 -NoDefer

.NOTES
  VS Code's own `state.vscdb` (globalState: model-download consent, KB category
  cache, UI preferences) belongs to the IDE, not to this extension, and is left
  untouched: it is shared with every other extension.
#>
param(
    [ValidateSet('vscode', 'cursor')]
    [string]$Target = 'vscode',

    [switch]$KeepExtensionData,

    [switch]$KeepSharedCache,

    [switch]$DryRun,

    [switch]$NoDefer,

    [switch]$RestartIde,

    [string[]]$ReopenFolder,

    [int]$WaitSeconds = 1800
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib/purge-common.ps1')

$ExtensionId = 'veverke.chatwizard'

# Deferring is what makes this script usable from inside the IDE it purges: paths
# that stay locked are queued for the detached purge agent instead of ending in
# "close everything and run me again".
$script:Defer = (-not $NoDefer) -and (-not $DryRun)
$script:Pending = New-Object System.Collections.ArrayList
$script:RestoreFiles = New-Object System.Collections.ArrayList
$script:InstalledExtensionPaths = $null

$script:Failures = New-Object System.Collections.ArrayList
$script:FreedBytes = [int64]0
$script:RemovedCount = 0

# -- Helpers -----------------------------------------------------------------
# Get-IdeLocations, Get-InstalledExtensionPaths, Get-IdeProcesses and the
# deferred-purge manifest helpers come from lib/purge-common.ps1 (dot-sourced
# above) - scripts/purge-agent.ps1 needs the exact same definitions.

<#
  Reads `chatwizard.sharedCacheDir` out of the IDE's User/settings.json.
  The file is JSONC (comments, trailing commas), so only that one value is
  extracted instead of parsing the whole document. Returns $null when the
  setting is absent or empty (i.e. the platform default applies).
#>
function Get-ConfiguredSharedCacheDir {
    param([string]$SettingsPath)

    if (-not (Test-Path -LiteralPath $SettingsPath -PathType Leaf)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $SettingsPath -Raw -ErrorAction Stop
    } catch {
        return $null
    }
    if (-not $raw) { return $null }

    $match = [regex]::Match($raw, '"chatwizard\.sharedCacheDir"\s*:\s*"((?:[^"\\]|\\.)*)"')
    if (-not $match.Success) { return $null }

    $value = $match.Groups[1].Value
    $value = $value -replace '\\\\', '\'
    $value = $value -replace '\\"', '"'
    $value = [Environment]::ExpandEnvironmentVariables($value).Trim()
    if (-not $value) { return $null }
    return $value
}

function Get-PathSize {
    param([string]$Path)

    try {
        if (Test-Path -LiteralPath $Path -PathType Leaf) {
            return [int64](Get-Item -LiteralPath $Path -Force).Length
        }
        $sum = (Get-ChildItem -LiteralPath $Path -Recurse -Force -File -ErrorAction SilentlyContinue |
            Measure-Object -Property Length -Sum).Sum
        if ($null -eq $sum) { return [int64]0 }
        return [int64]$sum
    } catch {
        return [int64]0
    }
}

function Format-Size {
    param([int64]$Bytes)

    if ($Bytes -ge 1GB) { return ('{0:N2} GB' -f ($Bytes / 1GB)) }
    if ($Bytes -ge 1MB) { return ('{0:N1} MB' -f ($Bytes / 1MB)) }
    if ($Bytes -ge 1KB) { return ('{0:N1} KB' -f ($Bytes / 1KB)) }
    return ('{0} B' -f $Bytes)
}

<#
  Deletes a file or a directory tree. Retries briefly so a just-exited IDE can
  release its locks. A path that still refuses is either queued for the detached
  purge agent (unless -NoDefer) or collected in $script:Failures.
  Returns $true when nothing is left at $Path.
#>
function Remove-ChatWizardPath {
    param(
        [string]$Path,
        [string]$Label,
        [switch]$KeepInstalled
    )

    if (-not (Test-Path -LiteralPath $Path)) {
        Write-Host ('   - {0}: not present' -f $Label) -ForegroundColor DarkGray
        return $true
    }

    if ($KeepInstalled -and (Test-IsInstalledExtensionFolder -Path $Path)) {
        Write-Host ('   - {0}: kept, it is the installed extension ({1})' -f $Label, $Path) -ForegroundColor DarkGray
        return $true
    }

    $size = Get-PathSize $Path

    if ($DryRun) {
        Write-Host ('   - {0}: would delete {1} ({2})' -f $Label, $Path, (Format-Size $size)) -ForegroundColor Yellow
        $script:FreedBytes += $size
        $script:RemovedCount++
        return $true
    }

    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
            Write-Host ('   - {0}: deleted {1}' -f $Label, (Format-Size $size)) -ForegroundColor DarkGray
            $script:FreedBytes += $size
            $script:RemovedCount++
            return $true
        } catch {
            $reason = $_.Exception.Message
            if ($attempt -lt 3) {
                Start-Sleep -Milliseconds 500
                continue
            }

            if ($script:Defer) {
                Write-Host ('   ~ {0}: locked by the running IDE - queued for the background purge' -f $Label) -ForegroundColor Yellow
                Write-Host ('     {0}' -f $Path) -ForegroundColor DarkGray
                Write-Host ('     reason: {0}' -f $reason) -ForegroundColor DarkGray
                # KeepInstalled travels with the entry: by the time the agent runs,
                # build-and-install may have reinstalled the extension into this
                # very folder, and the agent re-checks extensions.json.
                Add-PendingPath -Path $Path -Label $Label -KeepInstalled ([bool]$KeepInstalled)
            } else {
                $script:Failures.Add([pscustomobject]@{ Path = $Path; Reason = $reason }) | Out-Null
                Write-Warning ('   ! {0}: could not delete {1} - {2}' -f $Label, $Path, $reason)
            }
        }
    }

    return $false
}

<# Deletes every entry matching a wildcard inside a folder (e.g. leftover versions). #>
function Remove-ChatWizardMatches {
    param(
        [string]$Folder,
        [string]$Pattern,
        [string]$Label,
        [switch]$KeepInstalled
    )

    if (-not (Test-Path -LiteralPath $Folder)) {
        Write-Host ('   - {0}: not present' -f $Label) -ForegroundColor DarkGray
        return
    }

    $items = @(Get-ChildItem -LiteralPath $Folder -Filter $Pattern -Force -ErrorAction SilentlyContinue)
    if ($items.Count -eq 0) {
        Write-Host ('   - {0}: none' -f $Label) -ForegroundColor DarkGray
        return
    }

    foreach ($item in $items) {
        [void](Remove-ChatWizardPath -Path $item.FullName -Label ($Label + ' (' + $item.Name + ')') -KeepInstalled:$KeepInstalled)
    }
}

<# True when $Path is the folder of the extension the IDE currently has installed. #>
function Test-IsInstalledExtensionFolder {
    param([string]$Path)

    if ($null -eq $script:InstalledExtensionPaths) {
        $script:InstalledExtensionPaths = @(Get-InstalledExtensionPaths -ExtensionsRoot $ide.Extensions -ExtensionId $ExtensionId)
    }
    return ($script:InstalledExtensionPaths -contains $Path.TrimEnd('\', '/'))
}

<# Queues a locked path for the detached purge agent (no-op with -NoDefer). #>
function Add-PendingPath {
    param(
        [string]$Path,
        [string]$Label,
        [bool]$KeepInstalled = $false
    )

    if (-not $script:Defer) { return }
    foreach ($existing in $script:Pending) {
        if ($existing.path -eq $Path) { return }
    }

    [void]$script:Pending.Add((New-PurgeManifestEntry -Path $Path -Label $Label -KeepInstalled $KeepInstalled))
}

<# Remembers a file the agent has to put back after the purge (the ABI record). #>
function Add-RestoreFile {
    param(
        [string]$Path,
        [string]$Content
    )

    if (-not $script:Defer -or -not $Content) { return }
    foreach ($existing in $script:RestoreFiles) {
        if ($existing.path -eq $Path) { return }
    }
    [void]$script:RestoreFiles.Add([pscustomobject]@{ path = $Path; content = $Content })
}

<#
  Command used to reopen the IDE: its CLI shim when that is on PATH, otherwise
  the executable of a running process - the relaunch has to work after the agent
  closed the IDE, so the running process may already be gone.
#>
function Resolve-IdeRelaunchCommand {
    param($IdeLocations)

    $cli = Get-Command $IdeLocations.CliName -ErrorAction SilentlyContinue
    if ($cli -and $cli.Source) { return $cli.Source }

    foreach ($proc in @(Get-IdeProcesses -Names $IdeLocations.Processes)) {
        try {
            if ($proc.Path -and $proc.Path.ToLower().EndsWith('.exe')) { return $proc.Path }
        } catch { }
    }
    return $null
}

<#
  Writes the deferred manifest (merging whatever a previous run left behind, so
  the purge continues where it stopped) and starts scripts/purge-agent.ps1 in
  its own hidden console - it has to outlive this terminal and the IDE it may be
  about to close. Returns $true when the agent was started.
#>
function Start-PurgeAgentWorker {
    param(
        $IdeLocations,
        [switch]$CloseIde,
        [string[]]$ReopenFolder,
        [int]$WaitSeconds = 1800
    )

    $manifestPath = Get-PurgeManifestPath -Target $Target
    $existing = Read-PurgeManifest -Path $manifestPath

    $entries = New-Object System.Collections.ArrayList
    foreach ($entry in (Get-PurgeManifestEntries -Manifest $existing)) {
        [void]$entries.Add($entry)
    }
    foreach ($entry in $script:Pending) {
        $known = $false
        foreach ($other in $entries) { if ($other.path -eq $entry.path) { $known = $true; break } }
        if (-not $known) { [void]$entries.Add($entry) }
    }

    $restoreFiles = New-Object System.Collections.ArrayList
    foreach ($item in @($existing.restoreFiles)) {
        if ($item -and $item.path) { [void]$restoreFiles.Add($item) }
    }
    foreach ($item in $script:RestoreFiles) {
        $known = $false
        foreach ($other in $restoreFiles) { if ($other.path -eq $item.path) { $known = $true; break } }
        if (-not $known) { [void]$restoreFiles.Add($item) }
    }

    $relaunch = $null
    if ($CloseIde) {
        $command = Resolve-IdeRelaunchCommand -IdeLocations $IdeLocations
        $folders = @($ReopenFolder | Where-Object { $_ })
        if (-not $command) {
            Write-Warning '   ! could not resolve the IDE command - the IDE will not be reopened.'
        } else {
            $relaunch = [pscustomobject]@{ command = $command; args = @($folders) }
        }
    }

    $now = (Get-Date).ToUniversalTime().ToString('o')
    $manifest = [pscustomobject]@{
        version = $script:PurgeManifestVersion
        target = $Target
        displayName = $IdeLocations.DisplayName
        createdUtc = $now
        updatedUtc = $now
        processes = @($IdeLocations.Processes)
        extensionsRoot = $IdeLocations.Extensions
        extensionId = $ExtensionId
        closeIde = [bool]$CloseIde
        relaunch = $relaunch
        paths = @($entries | ForEach-Object { $_ })
        restoreFiles = @($restoreFiles | ForEach-Object { $_ })
        skipped = @()
    }

    if (-not (Save-PurgeManifest -Path $manifestPath -Manifest $manifest)) {
        Write-Warning ('   ! could not write the purge manifest {0}' -f $manifestPath)
        return $false
    }

    $agent = Join-Path $PSScriptRoot 'purge-agent.ps1'
    $hostExe = $null
    try { $hostExe = (Get-Process -Id $PID).Path } catch { $hostExe = $null }
    if (-not $hostExe) {
        $hostExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    }

    $argLine = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -ManifestPath "{1}" -WaitSeconds {2}' -f $agent, $manifestPath, [Math]::Max(10, $WaitSeconds)
    $startArgs = @{ FilePath = $hostExe; ArgumentList = $argLine; PassThru = $true; ErrorAction = 'Stop' }
    if ($env:OS -eq 'Windows_NT') { $startArgs['WindowStyle'] = 'Hidden' }

    try {
        $proc = Start-Process @startArgs
        Write-Host ('   + background purge agent started (pid {0})' -f $proc.Id) -ForegroundColor Green
        return $true
    } catch {
        Write-Warning ('   ! could not start the background purge agent: {0}' -f $_.Exception.Message)
        return $false
    }
}

# -- Main --------------------------------------------------------------------

$ide = Get-IdeLocations -Ide $Target

Write-Host ''
if ($DryRun) {
    Write-Host ('ChatWizard data cleanup for {0} (dry run)' -f $ide.DisplayName) -ForegroundColor Cyan
} else {
    Write-Host ('ChatWizard data cleanup for {0}' -f $ide.DisplayName) -ForegroundColor Cyan
}
Write-Host ('   user data : {0}' -f $ide.UserData) -ForegroundColor DarkGray
Write-Host ('   extensions: {0}' -f $ide.Extensions) -ForegroundColor DarkGray

$running = @(Get-IdeProcesses -Names $ide.Processes)
if ($running.Count -gt 0) {
    if ($DryRun) {
        Write-Host ('   {0} is running - some files would be reported as locked.' -f $ide.DisplayName) -ForegroundColor Yellow
    } elseif ($RestartIde) {
        Write-Host ('   {0} is running - the background agent will close it, finish the purge and reopen it.' -f $ide.DisplayName) -ForegroundColor Yellow
    } else {
        Write-Host ((('   {0} is running: paths it keeps locked are queued and purged automatically ' -f $ide.DisplayName) +
            'as soon as it exits - no re-run needed.')) -ForegroundColor Yellow
    }
}

$previousManifestPath = Get-PurgeManifestPath -Target $Target
$previousManifest = Read-PurgeManifest -Path $previousManifestPath
if ($previousManifest -and -not $DryRun) {
    $previousEntries = @(Get-PurgeManifestEntries -Manifest $previousManifest)
    if ($previousEntries.Count -gt 0) {
        Write-Host ('   continuing an earlier purge: {0} path(s) already queued in {1}' -f $previousEntries.Count, $previousManifestPath) -ForegroundColor Yellow
    }
}

# -- 1. Per-IDE extension data ----------------------------------------------

if ($KeepExtensionData) {
    Write-Host ' Extension data: kept (-KeepExtensionData)' -ForegroundColor Yellow
} else {
    Write-Host ' Extension data (knowledge base, classification, metadata, folders, archive, model):' -ForegroundColor Cyan
    [void](Remove-ChatWizardPath `
        -Path (Join-Path $ide.UserData (Join-Path 'User' (Join-Path 'globalStorage' $ExtensionId))) `
        -Label 'globalStorage')

    Write-Host ' Per-workspace storage (semantic embeddings):' -ForegroundColor Cyan
    $workspaceStorage = Join-Path $ide.UserData (Join-Path 'User' 'workspaceStorage')
    if (-not (Test-Path -LiteralPath $workspaceStorage)) {
        Write-Host '   - workspaceStorage: not present' -ForegroundColor DarkGray
    } else {
        $workspaceDirs = @(Get-ChildItem -LiteralPath $workspaceStorage -Directory -Force -ErrorAction SilentlyContinue)
        $hits = 0
        foreach ($dir in $workspaceDirs) {
            $candidate = Join-Path $dir.FullName $ExtensionId
            if (Test-Path -LiteralPath $candidate) {
                [void](Remove-ChatWizardPath -Path $candidate -Label ('workspace ' + $dir.Name))
                $hits++
            }
        }
        if ($hits -eq 0) {
            Write-Host '   - no workspace holds ChatWizard data' -ForegroundColor DarkGray
        }
    }

    Write-Host ' Cached VSIX copies:' -ForegroundColor Cyan
    Remove-ChatWizardMatches `
        -Folder (Join-Path $ide.UserData 'CachedExtensionVSIXs') `
        -Pattern ($ExtensionId + '-*.vsix') `
        -Label 'cached VSIX'

    Write-Host ' Leftover extension folder (the uninstall should already have removed it):' -ForegroundColor Cyan
    Remove-ChatWizardMatches `
        -Folder $ide.Extensions `
        -Pattern ($ExtensionId + '-*') `
        -Label 'extension folder' `
        -KeepInstalled
}

# -- 2. Shared cache (cross-IDE) --------------------------------------------

if ($KeepSharedCache) {
    Write-Host ' Shared cache: kept (-KeepSharedCache)' -ForegroundColor Yellow
} else {
    Write-Host ' Shared cache (SQLite databases, host record, original conversations):' -ForegroundColor Cyan

    $sharedDirs = @($ide.SharedCache)
    $configured = Get-ConfiguredSharedCacheDir -SettingsPath $ide.Settings
    if ($configured) {
        Write-Host ('   - chatwizard.sharedCacheDir is set to {0}' -f $configured) -ForegroundColor DarkGray
        if ($sharedDirs -notcontains $configured) { $sharedDirs += $configured }
    }

    foreach ($sharedDir in $sharedDirs) {
        # `vscode-host-runtime.json` is not user data: it records the Electron /
        # NODE_MODULE_VERSION of the installed IDE so scripts/rebuild-native.js
        # compiles better-sqlite3 for the right ABI. Keep it across the purge,
        # otherwise the next build falls back to a .vscode-test binary (or the
        # hard-coded default) and the native module can stop loading.
        $runtimeFile = Join-Path $sharedDir 'vscode-host-runtime.json'
        $runtimeRecord = $null
        if (Test-Path -LiteralPath $runtimeFile -PathType Leaf) {
            try { $runtimeRecord = Get-Content -LiteralPath $runtimeFile -Raw -ErrorAction Stop } catch { $runtimeRecord = $null }
        }

        $removed = Remove-ChatWizardPath -Path $sharedDir -Label 'shared cache'
        Add-RestoreFile -Path $runtimeFile -Content $runtimeRecord

        if ($removed -and $runtimeRecord -and -not $DryRun) {
            try {
                Write-TextFileNoBom -Path $runtimeFile -Content $runtimeRecord
                Write-Host '   - kept vscode-host-runtime.json (native-module ABI record used by rebuild:native)' -ForegroundColor DarkGray
            } catch {
                Write-Warning ('   ! could not restore vscode-host-runtime.json in {0}' -f $sharedDir)
            }
        }
    }
}

# -- 3. Hand the locked paths to the detached purge agent ---------------------

Write-Host ''
$verb = if ($DryRun) { 'would be freed' } else { 'freed' }
$removedWord = if ($DryRun) { 'would be removed' } else { 'removed' }
$pendingCount = $script:Pending.Count

$scheduled = $false
if ($script:Defer -and $pendingCount -gt 0) {
    $reopen = @($ReopenFolder | Where-Object { $_ })
    if ($reopen.Count -eq 0) { $reopen = @((Get-Location).Path) }

    $scheduled = Start-PurgeAgentWorker -IdeLocations $ide -CloseIde:$RestartIde -ReopenFolder $reopen -WaitSeconds $WaitSeconds
}

# -- Summary ----------------------------------------------------------------

if ($pendingCount -eq 0 -and $script:Failures.Count -eq 0) {
    Write-Host ('Cleanup complete: {0} location(s) {1}, {2} {3}.' -f $script:RemovedCount, $removedWord, (Format-Size $script:FreedBytes), $verb) -ForegroundColor Green
    exit 0
}

if ($scheduled) {
    Write-Host ('Cleanup queued: {0} location(s) {1} now ({2} {3}); {4} location(s) are still held by {5}.' -f `
        $script:RemovedCount, $removedWord, (Format-Size $script:FreedBytes), $verb, $pendingCount, $ide.DisplayName) -ForegroundColor Green

    if ($RestartIde) {
        Write-Host ('   The background agent closes {0}, purges the leftovers and reopens it on:' -f $ide.DisplayName) -ForegroundColor Yellow
        foreach ($folder in $reopen) { Write-Host ('     {0}' -f $folder) -ForegroundColor DarkGray }
    } else {
        Write-Host ('   The background agent purges the leftovers as soon as {0} exits - just close it, no re-run needed.' -f $ide.DisplayName) -ForegroundColor Yellow
    }

    Write-Host ('   manifest: {0}' -f (Get-PurgeManifestPath -Target $Target)) -ForegroundColor DarkGray
    Write-Host ('   log     : {0}' -f (Get-PurgeAgentLogPath -Target $Target)) -ForegroundColor DarkGray
    exit 0
}

if ($pendingCount -gt 0) {
    Write-Host ('Cleanup incomplete: {0} location(s) {1}, {2} {3}, {4} locked.' -f $script:RemovedCount, $removedWord, (Format-Size $script:FreedBytes), $verb, $pendingCount) -ForegroundColor Yellow
    foreach ($pending in $script:Pending) {
        Write-Host ('   - {0}' -f $pending.path) -ForegroundColor Yellow
    }
    Write-Host ('   Close every {0} window, then re-run: npm run clean:data:{1} -RestartIde' -f $ide.DisplayName, $Target) -ForegroundColor Yellow
    exit 4
}

Write-Host ('Cleanup incomplete: {0} location(s) {1}, {2} {3}, {4} locked.' -f $script:RemovedCount, $removedWord, (Format-Size $script:FreedBytes), $verb, $script:Failures.Count) -ForegroundColor Yellow
foreach ($failure in $script:Failures) {
    Write-Host ('   - {0}' -f $failure.Path) -ForegroundColor Yellow
    Write-Host ('     {0}' -f $failure.Reason) -ForegroundColor DarkGray
}
Write-Host ('   Close every {0} window, then re-run: npm run clean:data:{1}' -f $ide.DisplayName, $Target) -ForegroundColor Yellow
exit 4

