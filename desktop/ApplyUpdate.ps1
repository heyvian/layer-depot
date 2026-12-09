param(
    [Parameter(Mandatory = $true)]
    [string] $PlanPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Verify-Executable([string] $File, [string] $Sha256, [string] $Version = '') {
    if ($Sha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'The executable checksum is invalid.' }
    $item = Get-Item -LiteralPath $File
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The update could not verify the executable path.'
    }
    if ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Sha256) {
        throw 'The executable checksum changed before installation.'
    }
    $versionInfo = [Diagnostics.FileVersionInfo]::GetVersionInfo($File)
    if ($versionInfo.ProductName -ne 'Layer Depot') {
        throw 'The executable is not a Layer Depot portable build.'
    }
    if ($Version -and $versionInfo.ProductVersion -ne $Version) {
        throw 'The executable version does not match its GitHub release.'
    }
}

function Write-Outcome([string] $Status, [string] $Message) {
    try {
        $result = @{ status = $Status; message = $Message; version = $plan.version } | ConvertTo-Json -Compress
        $temporary = $plan.resultPath + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
        [IO.File]::WriteAllText($temporary, $result, [Text.UTF8Encoding]::new($false))
        Move-Item -LiteralPath $temporary -Destination $plan.resultPath -Force
    } catch {
        # An unavailable status file does not change the result of the executable replacement.
    }
}

function Restore-Original([string] $Backup, [string] $Destination) {
    if ([IO.File]::Exists($Destination)) {
        [IO.File]::Replace($Backup, $Destination, [NullString]::Value, $true)
    } else {
        [IO.File]::Move($Backup, $Destination)
    }
}

$plan = Get-Content -Raw -LiteralPath $PlanPath | ConvertFrom-Json
$destination = [IO.Path]::GetFullPath([string] $plan.destination)
$directory = [IO.Path]::GetDirectoryName($destination)
$stageId = [guid]::NewGuid().ToString('N')
$incoming = Join-Path $directory ('.Layer-Depot-update-' + $stageId + '.exe')
$backup = Join-Path $directory ('.Layer-Depot-backup-' + $stageId + '.exe')

try {
    # Electron is a child of the portable wrapper. Both must release the app before replacement.
    $appProcess = Get-Process -Id ([int] $plan.applicationPid) -ErrorAction SilentlyContinue
    if ($null -ne $appProcess) { Wait-Process -InputObject $appProcess -Timeout 120 }
    $launcher = Get-Process -Id ([int] $plan.launcherPid) -ErrorAction SilentlyContinue
    if ($null -ne $launcher -and $launcher.Path -eq $destination) {
        Wait-Process -InputObject $launcher -Timeout 35
    }

    Verify-Executable $destination $plan.originalSha256
    Verify-Executable $plan.source $plan.sha256 $plan.version
    [IO.File]::Copy($plan.source, $incoming, $false)
    Verify-Executable $incoming $plan.sha256 $plan.version

    # ReplaceFile keeps the old executable as a rollback copy on the same volume.
    for ($attempt = 1; $attempt -le 15; $attempt++) {
        try {
            [IO.File]::Replace($incoming, $destination, $backup, $true)
            break
        } catch [IO.IOException] {
            if ([IO.File]::Exists($backup) -or $attempt -eq 15) { throw }
            Start-Sleep -Seconds 1
        }
    }
    Verify-Executable $destination $plan.sha256 $plan.version
    if ($plan.relaunch -eq $true) {
        $restarted = Start-Process -FilePath $destination -WorkingDirectory $directory -PassThru
        if ($restarted.WaitForExit(2500) -and $restarted.ExitCode -ne 0) {
            throw 'The updated app stopped during launch.'
        }
    }
    Write-Outcome 'installed' 'The portable update was installed.'
    Remove-Item -LiteralPath $backup -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $plan.source -ErrorAction SilentlyContinue
} catch {
    $failure = $_.Exception.Message
    if ([IO.File]::Exists($backup)) {
        try {
            Restore-Original $backup $destination
        } catch {
            $failure += ' Windows could not restore the previous executable. A backup remains beside it.'
        }
    }
    Write-Outcome 'failed' $failure
} finally {
    Remove-Item -LiteralPath $incoming -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $PlanPath -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath ([IO.Path]::GetDirectoryName($PlanPath)) -ErrorAction SilentlyContinue
}
