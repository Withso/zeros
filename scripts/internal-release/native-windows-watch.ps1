# Which windows of the installation's programs open, for how long, and which are still open at the end. It runs as a task in the test user's own desktop session: from
# anywhere else every window handle reads as 0, and nothing could ever be found.
param([string]$Install, [string]$Report, [string]$Stop)
$ErrorActionPreference = 'Stop'
function Get-Window {
  Get-Process -Name node,zeros-start -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.Path -like "$Install\*" }
}
$seen = @{}
function Watch-Window([int]$Ignore) {
  $now = [DateTime]::UtcNow
  foreach ($process in @(Get-Window | Where-Object { $_.Id -ne $Ignore })) {
    if (!$seen.ContainsKey($process.Id)) {
      $command = (Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)" -ErrorAction SilentlyContinue).CommandLine
      $seen[$process.Id] = [ordered]@{ first = $now; last = $now; command = "$command" }
    }
    $seen[$process.Id].last = $now
  }
}
$found = $false
$until = [DateTime]::UtcNow.AddMinutes(40)
try {
  # A check that can't see its own window proves nothing.
  $own = Start-Process -FilePath "$Install\node.exe" -ArgumentList '-e "setTimeout(() => {}, 15000)"' -PassThru
  for ($i = 0; $i -lt 60 -and !$found; $i++) {
    Start-Sleep -Milliseconds 200
    $found = @(Get-Window | Where-Object { $_.Id -eq $own.Id }).Count -eq 1
    Watch-Window $own.Id
  }
  if (!$own.HasExited) { $own.Kill() }
  while (![IO.File]::Exists($Stop) -and [DateTime]::UtcNow -lt $until) {
    Watch-Window $own.Id
    Start-Sleep -Milliseconds 250
  }
} finally {
  $open = @(Get-Window | Where-Object { $_.Id -ne $own.Id } | ForEach-Object { $_.Id })
  $windows = @($seen.GetEnumerator() | ForEach-Object { $id = $_.Key; $_.Value | ForEach-Object { [ordered]@{ open = $open -contains $id; seconds = [Math]::Round(($_.last - $_.first).TotalSeconds, 1); command = $_.command } } })
  $text = ConvertTo-Json -Compress -Depth 4 ([ordered]@{ found = $found; windows = $windows })
  [IO.File]::WriteAllText("$Report.part", $text)
  [IO.File]::Move("$Report.part", $Report)
}
