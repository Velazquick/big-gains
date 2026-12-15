$ErrorActionPreference='Stop'
if (Test-Path qualification-data/started.flag) { throw 'Only one matrix allowed' }
if (!(Test-Path qualification-data/eligible.json)) { throw 'Ineligible' }
if ($env:CI -ne 'true') { throw 'CI strict mode required' }
if (Get-Process -Name chrome-headless-shell -ErrorAction SilentlyContinue) { throw 'Another headless shell is running' }
if (([IO.DriveInfo]::new((Get-Location).Drive.Name + ':\')).AvailableFreeSpace -lt 4GB) { throw 'Insufficient space' }
New-Item -ItemType File -Path qualification-data/started.flag | Out-Null
$monitor=Start-Process -FilePath (Get-Command pwsh.exe).Source -ArgumentList @('-NoProfile','-File',('"' + (Join-Path $PSScriptRoot 'monitor.ps1') + '"'),'-ParentId',$PID) -WindowStyle Hidden -PassThru -RedirectStandardError 'qualification-data/observer.err'
try {
    $proc=Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList ('"' + (Join-Path $PSScriptRoot 'run.cjs') + '"') -WindowStyle Hidden -PassThru -RedirectStandardOutput 'qualification-data/browser.log' -RedirectStandardError 'qualification-data/native.log'
    $until=[DateTime]::UtcNow.AddMinutes(85)
    while (!$proc.WaitForExit(60000)) {
        Get-Content qualification-data/browser.log -Tail 1
        if ([DateTime]::UtcNow -ge $until) { $proc.Kill($true); throw 'Matrix safety budget reached' }
    }
    if ($proc.ExitCode -ne 0) {
        Get-Content qualification-data/native.log -Tail 16
        Get-Content qualification-data/browser.log -Tail 30
        throw 'Failed comparison run'
    }
} finally {
    New-Item -ItemType File -Path qualification-data/stop.flag | Out-Null
    if (!$monitor.WaitForExit(10000) -or $monitor.ExitCode -ne 0 -or !(Test-Path qualification-data/resources.jsonl)) {
        throw 'Resource evidence incomplete'
    }
}
