param([int]$ParentId)
$ErrorActionPreference="Stop"
$drive = (Get-Location).Drive.Name
$volume = [IO.DriveInfo]::new($drive + ':\')
$dest = Join-Path $PWD 'qualification-data/resources.jsonl'
$until = [DateTime]::UtcNow.AddMinutes(86)
while ((Get-Process -Id $ParentId -ErrorAction SilentlyContinue) -and [DateTime]::UtcNow -lt $until -and !(Test-Path qualification-data/stop.flag)) {
    $rows = @(Get-Process -Name chrome-headless-shell,ffmpeg-win64 -ErrorAction SilentlyContinue | ForEach-Object {
        try { @{id=$_.Id;ws=$_.WorkingSet64;cpu=$_.CPU;handles=$_.Handles;threads=$_.Threads.Count} } catch {}
    })
    [ordered]@{at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();format=$volume.DriveFormat;free=$volume.AvailableFreeSpace;capacity=$volume.TotalSize;processes=$rows} |
        ConvertTo-Json -Compress -Depth 4 | Add-Content -LiteralPath $dest -Encoding utf8
    Start-Sleep -Seconds 5
}
