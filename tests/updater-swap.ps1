param(
    [Parameter(Mandatory = $true)]
    [string] $PortablePath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw 'The swap test needs Windows and Windows PowerShell.'
}
$portable = (Resolve-Path -LiteralPath $PortablePath).Path
$version = [Diagnostics.FileVersionInfo]::GetVersionInfo($portable).ProductVersion
$expectedHash = (Get-FileHash -LiteralPath $portable -Algorithm SHA256).Hash
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$sourceScript = Join-Path $PSScriptRoot '../desktop/ApplyUpdate.ps1'
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('layer-depot-swap-' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($scratch) | Out-Null
$destination = Join-Path $scratch 'Portable.exe'
$candidate = Join-Path $scratch 'Verified candidate.exe'
$resultPath = Join-Path $scratch 'last-result.json'

function Invoke-Swap([string] $Hash, [int] $AppProcessId) {
    $applyDirectory = Join-Path $scratch ('apply-' + [guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($applyDirectory) | Out-Null
    $helper = Join-Path $applyDirectory 'ApplyUpdate.ps1'
    $planPath = Join-Path $applyDirectory 'plan.json'
    Copy-Item -LiteralPath $sourceScript -Destination $helper
    $plan = @{
        applicationPid = $AppProcessId
        launcherPid = [int]::MaxValue
        destination = $destination
        originalSha256 = $originalHash
        source = $candidate
        sha256 = $Hash
        version = $version
        relaunch = $false
        resultPath = $resultPath
    } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($planPath, $plan, [Text.UTF8Encoding]::new($false))
    & $powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $helper -PlanPath $planPath
    if ($LASTEXITCODE -ne 0) { throw "The swap helper exited with code $LASTEXITCODE." }
    return Get-Content -Raw -LiteralPath $resultPath | ConvertFrom-Json
}

try {
    Copy-Item -LiteralPath $portable -Destination $destination
    Copy-Item -LiteralPath $portable -Destination $candidate
    # Alter only the temporary copy while keeping its embedded version resource intact.
    $append = [IO.File]::Open($destination, [IO.FileMode]::Append)
    try { $append.WriteByte(29) } finally { $append.Dispose() }
    $originalHash = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash

    $failed = Invoke-Swap ('0' * 64) ([int]::MaxValue)
    if ($failed.status -ne 'failed' -or $failed.message -notmatch 'checksum' -or
        (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $originalHash -or
        -not [IO.File]::Exists($candidate)) {
        throw 'A failed checksum check did not preserve the original executable and candidate.'
    }

    $hold = Start-Process -FilePath $powershell -ArgumentList @(
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Seconds 5'
    ) -PassThru -WindowStyle Hidden
    try {
        $updated = Invoke-Swap $expectedHash $hold.Id
        if ($updated.status -ne 'installed' -or -not $hold.HasExited -or
            (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $expectedHash -or
            [IO.File]::Exists($candidate)) {
            throw 'The updater did not wait for the app process and install the verified executable.'
        }
    } finally {
        if (-not $hold.HasExited) { $hold.Kill() }
    }
    Write-Output 'Windows portable swap and preflight failure checks passed.'
} finally {
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
