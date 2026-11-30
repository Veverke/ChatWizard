#Requires -Version 5.1
<#
.SYNOPSIS
  Detached worker that finishes a deferred ChatWizard local-data purge.

.DESCRIPTION
  `clean-local-data.ps1` cannot delete files that a running IDE holds open (the
  extension folder's better_sqlite3.node, chatwizard-cache.db + -wal/-shm, the
  leftover install folder). Instead of asking the user to close every window and
  re-run the purge, it queues those paths in a manifest and starts this script:

    1. waits (polls) until no process of the target IDE is running,
    2. closes the IDE itself when the purge was requested with -RestartIde,
    3. deletes every queued path, shrinking the manifest as it goes,
    4. restores vscode-host-runtime.json in the shared cache directory,
    5. reopens the IDE on the same folder when asked to,
    6. writes every step to %TEMP%\ChatWizard-purge\purge-<target>.log.

  The script is started with its own hidden console, so it survives the terminal
  (and the IDE) that spawned it. Killing it is safe: the manifest stays behind
  and the next `npm run clean:data:<target>` picks up where it stopped.

.PARAMETER ManifestPath
  JSON manifest produced by scripts/clean-local-data.ps1.

.PARAMETER WaitSeconds
  Give up after this many seconds; the manifest stays in place for the next run.

.PARAMETER SettleSeconds
  How long the IDE has to stay closed before a deletion pass runs, so that a
  "Reload Window" (extension host restart, IDE still alive) never deletes a
  database the freshly started extension host just re-created.

.PARAMETER CloseGraceSeconds
  How long CloseMainWindow() gets before the remaining IDE processes are killed.

.EXAMPLE
  powershell -NoProfile -File scripts/purge-agent.ps1 -ManifestPath "$env:TEMP\ChatWizard-purge\purge-vscode.json"
#>
param(
    [Parameter(Mandatory = $true)][string]$ManifestPath,

    [int]$WaitSeconds = 1800,

    [int]$SettleSeconds = 6,

    [int]$CloseGraceSeconds = 25
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib/purge-common.ps1')

$script:LogPath = $null
$script:PollSeconds = 2

function Write-AgentLog {
    param(
        [string]$Message,
        [string]$Level = 'INFO'
    )

    $line = '{0} [{1}] {2}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Level, $Message
    if ($script:LogPath) {
        try { Add-Content -LiteralPath $script:LogPath -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue } catch { }
    }
}

<# Wraps one command-line argument in quotes when it contains whitespace. #>
function Quote-ProcessArg {
    param([string]$Value)

    if (-not $Value) { return '""' }
    if ($Value -match '[\s"]') { return ('"{0}"' -f ($Value -replace '"', '""')) }
    return $Value
}

<#
  Tries every queued path once (3 quick attempts each) and persists the paths
  that survived, so a killed agent leaves an accurate manifest behind.
  Returns the entries that are still present.
#>
function Invoke-PurgePass {
    param($Manifest)

    $entries = Get-PurgeManifestEntries -Manifest $Manifest
    $remaining = New-Object System.Collections.ArrayList
    $skipped = New-Object System.Collections.ArrayList
    $installedPaths = @()
    $installedLoaded = $false

    foreach ($entry in $entries) {
        $path = $entry.path

        if ($entry.keepInstalled) {
            if (-not $installedLoaded) {
                $installedPaths = @(Get-InstalledExtensionPaths -ExtensionsRoot ([string]$Manifest.extensionsRoot) -ExtensionId ([string]$Manifest.extensionId))
                $installedLoaded = $true
            }
            if ($installedPaths -contains $path.TrimEnd('\', '/')) {
                Write-AgentLog ('kept: {0} ({1}) is a live installation' -f $path, $entry.label)
                [void]$skipped.Add($entry)
                continue
            }
        }

        if (-not (Test-Path -LiteralPath $path)) {
            Write-AgentLog ('already gone: {0} ({1})' -f $path, $entry.label)
            continue
        }

        $deleted = $false
        $lastError = $null
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            try {
                Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop
                $deleted = $true
                break
            } catch {
                $lastError = $_.Exception.Message
                Start-Sleep -Milliseconds 400
            }
        }

        if ($deleted) {
            Write-AgentLog ('deleted: {0} ({1})' -f $path, $entry.label)
        } else {
            Write-AgentLog ('still locked: {0} ({1}) - {2}' -f $path, $entry.label, $lastError) -Level 'WARN'
            [void]$remaining.Add($entry)
        }
    }

    try {
        $Manifest.paths = @($remaining | ForEach-Object { $_ })
        $Manifest.skipped = @($skipped | ForEach-Object { $_ })
        $Manifest.updatedUtc = (Get-Date).ToUniversalTime().ToString('o')
        [void](Save-PurgeManifest -Path $ManifestPath -Manifest $Manifest)
    } catch {
        Write-AgentLog ('could not update the manifest: {0}' -f $_.Exception.Message) -Level 'WARN'
    }

    return $remaining
}

<#
  Closes every window of the target IDE gracefully (CloseMainWindow), then kills
  whatever is left once the grace period expires. Only called when the caller
  explicitly asked for a restart.
#>
function Close-Ide {
    param(
        [string[]]$Names,
        [int]$GraceSeconds = $CloseGraceSeconds
    )

    $deadline = (Get-Date).AddSeconds([Math]::Max(1, $GraceSeconds))
    while ((Get-Date) -lt $deadline) {
        $procs = @(Get-IdeProcesses -Names $Names)
        if ($procs.Count -eq 0) { return $true }

        foreach ($proc in ($procs | Where-Object { $_.MainWindowHandle -ne 0 })) {
            try { [void]$proc.CloseMainWindow() } catch { }
        }
        Start-Sleep -Milliseconds 500
    }

    $procs = @(Get-IdeProcesses -Names $Names)
    if ($procs.Count -eq 0) { return $true }

    Write-AgentLog ('graceful close timed out - stopping {0} process(es)' -f $procs.Count) -Level 'WARN'
    foreach ($proc in $procs) {
        try { Stop-Process -Id $proc.Id -Force -ErrorAction Stop } catch { }
    }
    Start-Sleep -Seconds 2

    return ((@(Get-IdeProcesses -Names $Names)).Count -eq 0)
}

<# Puts back the files that must survive the purge (the native-module ABI record). #>
function Restore-PurgeFiles {
    param($Manifest)

    foreach ($item in @($Manifest.restoreFiles)) {
        if (-not $item) { continue }
        $path = [string]$item.path
        if (-not $path) { continue }
        if (Test-Path -LiteralPath $path -PathType Leaf) { continue }

        try {
            Write-TextFileNoBom -Path $path -Content ([string]$item.content)
            Write-AgentLog ('restored {0}' -f $path)
        } catch {
            Write-AgentLog ('could not restore {0}: {1}' -f $path, $_.Exception.Message) -Level 'WARN'
        }
    }
}

<# Reopens the IDE on the folder(s) it was showing before the purge. #>
function Start-IdeRelaunch {
    param($Relaunch)

    if (-not $Relaunch) { return }
    $command = [string]$Relaunch.command
    if (-not $command) { return }

    $quoted = @()
    foreach ($item in @($Relaunch.args)) {
        if ($item) { $quoted += (Quote-ProcessArg ([string]$item)) }
    }

    try {
        if ($quoted.Count -gt 0) {
            Start-Process -FilePath $command -ArgumentList ($quoted -join ' ') | Out-Null
        } else {
            Start-Process -FilePath $command | Out-Null
        }
        Write-AgentLog ('reopened {0} {1}' -f $command, ($quoted -join ' '))
    } catch {
        Write-AgentLog ('could not reopen {0}: {1}' -f $command, $_.Exception.Message) -Level 'WARN'
    }
}

# -- Main --------------------------------------------------------------------

$initial = Read-PurgeManifest -Path $ManifestPath
if (-not $initial) { exit 0 }

$target = if ($initial.target) { [string]$initial.target } else { 'vscode' }
$script:LogPath = Get-PurgeAgentLogPath -Target $target
Write-AgentLog ('--- purge agent started (pid {0}, manifest {1})' -f $PID, $ManifestPath)

# Single instance per manifest: several `npm run clean:data` calls may spawn
# several agents. Local\ (not Global\) keeps the object inside the user session,
# where creating it needs no privileges.
$mutex = $null
$ownsMutex = $true
try {
    $mutexName = 'Local\ChatWizardPurge-' + ($ManifestPath -replace '[^A-Za-z0-9]', '_')
    $mutex = New-Object System.Threading.Mutex($false, $mutexName)
    try {
        $ownsMutex = $mutex.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
        $ownsMutex = $true
    }
} catch {
    $mutex = $null
}
if (-not $ownsMutex) {
    Write-AgentLog 'another purge agent is already working on this manifest - exiting'
    exit 0
}

$deadline = (Get-Date).AddSeconds([Math]::Max(10, $WaitSeconds))
$requiredStablePolls = [Math]::Max(1, [int][Math]::Ceiling([Math]::Max(0, $SettleSeconds) / $script:PollSeconds))
$stablePolls = 0
$closedIde = $false
$sawRunningIde = $false
$completed = $false

while ($true) {
    $manifest = Read-PurgeManifest -Path $ManifestPath
    if (-not $manifest) {
        Write-AgentLog 'manifest disappeared - the purge was already finished'
        exit 0
    }

    $entries = @(Get-PurgeManifestEntries -Manifest $manifest)
    if ($entries.Count -eq 0) {
        $completed = $true
        break
    }

    $names = @()
    foreach ($name in @($manifest.processes)) { if ($name) { $names += [string]$name } }

    $running = @(Get-IdeProcesses -Names $names)
    if ($running.Count -gt 0) {
        $sawRunningIde = $true
        $stablePolls = 0

        if ($manifest.closeIde -and -not $closedIde) {
            Write-AgentLog ('closing {0} ({1} process(es)) so the locked files can be purged' -f $manifest.displayName, $running.Count)
            [void](Close-Ide -Names $names)
            $closedIde = $true
            continue
        }

        if ((Get-Date) -ge $deadline) {
            Write-AgentLog ('{0} is still running after {1}s - giving up; {2} path(s) stay queued in {3}' -f $manifest.displayName, $WaitSeconds, $entries.Count, $ManifestPath) -Level 'WARN'
            exit 4
        }

        Start-Sleep -Seconds $script:PollSeconds
        continue
    }

    # The IDE is gone; make sure it stays gone before touching the locked files.
    # A "Reload Window" keeps the IDE alive and would let a fresh extension host
    # re-create the databases this pass is about to delete.
    $stablePolls++
    if ($stablePolls -lt $requiredStablePolls) {
        Start-Sleep -Seconds $script:PollSeconds
        continue
    }

    # -- deletion pass -------------------------------------------------------
    $remaining = @(Invoke-PurgePass -Manifest $manifest)

    if ($remaining.Count -eq 0) {
        $completed = $true
        break
    }

    if ((Get-Date) -ge $deadline) {
        Write-AgentLog ('{0} path(s) are still locked after {1}s - giving up' -f $remaining.Count, $WaitSeconds) -Level 'WARN'
        exit 4
    }

    Start-Sleep -Seconds $script:PollSeconds
}

if ($completed) {
    $manifest = Read-PurgeManifest -Path $ManifestPath
    if ($manifest) {
        Restore-PurgeFiles -Manifest $manifest
        if ($sawRunningIde) { Start-IdeRelaunch -Relaunch $manifest.relaunch }
    }
    Remove-PurgeManifestFile -Path $ManifestPath
    Write-AgentLog 'purge complete - everything that was queued has been removed'
}

exit 0


