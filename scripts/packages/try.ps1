# Installs signed packages with install.ps1 itself before anybody else gets them: `try.ps1 <signed folder>`, Alpha's or those that
# ZEROS_PACKAGE_CHANNEL names. Only the download
# is a stand-in, which takes the files from that folder. Nothing of this account's own is touched. PowerShell runs no script
# file here, as Windows 11 is set from the start.
param([Parameter(Mandatory)][string]$Signed)
$ErrorActionPreference = 'Stop'
$Signed = (Resolve-Path $Signed).ProviderPath
$production = $env:ZEROS_PACKAGE_CHANNEL -eq 'production'
$title, $place, $script = if ($production) { 'Zeros', '.local-zeros', 'apps\web\public\install.ps1' } else { 'Zeros Alpha', '.local-zeros-alpha', 'install.ps1' }
$user = Join-Path $env:SystemDrive ('\zt ' + [Guid]::NewGuid().ToString('N').Substring(0, 6))
$apps = Join-Path $user 'AppData\Local\Microsoft\WindowsApps'
$null = New-Item -ItemType Directory $apps
$system = Join-Path $env:SystemRoot 'System32'
$ps = Join-Path $system 'WindowsPowerShell\v1.0\powershell.exe'
$zeros = Join-Path $user "$place\install\zeros"
$called = "& '$zeros'"
$text = [IO.File]::ReadAllText((Resolve-Path $script).ProviderPath)
$load = 'Open-ZerosFile "$from/$name" 5'
if (!$text.Contains($load)) { throw 'install.ps1 loads its files in another way now' }
$stand = '[Net.WebRequest]::Create([Uri]((Join-Path ''' + $Signed.Replace("'", "''") + ''' $name))).GetResponse()'
[IO.File]::WriteAllText("$user\line.txt", $text.Replace($load, $stand))

# What the person types, in a window of this account's shell with another home. Returns what it says and its exit code.
function Enter-Line([string]$line, [hashtable]$more = @{}, [switch]$cmd) {
  $start = New-Object Diagnostics.ProcessStartInfo
  if ($cmd) {
    $start.FileName = "$system\cmd.exe"
    $start.Arguments = "/d /s /c `"$line`""
  } else {
    $start.FileName = $ps
    $start.Arguments = '-NoProfile -ExecutionPolicy Restricted -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes("`$ProgressPreference = 'SilentlyContinue'; $line; exit `$LASTEXITCODE"))
  }
  $start.UseShellExecute = $false
  $start.RedirectStandardOutput = $start.RedirectStandardError = $start.RedirectStandardInput = $true
  $start.StandardOutputEncoding = $start.StandardErrorEncoding = [Text.Encoding]::UTF8
  $start.WorkingDirectory = $user
  $start.EnvironmentVariables.Clear()
  $own = @{ SystemRoot = $env:SystemRoot; SystemDrive = $env:SystemDrive; ComSpec = $env:ComSpec; PATHEXT = $env:PATHEXT; PROCESSOR_ARCHITECTURE = $env:PROCESSOR_ARCHITECTURE; NUMBER_OF_PROCESSORS = $env:NUMBER_OF_PROCESSORS
    ProgramFiles = $env:ProgramFiles; ProgramW6432 = $env:ProgramW6432; ProgramData = $env:ProgramData; USERNAME = $env:USERNAME; USERDOMAIN = $env:USERDOMAIN; USERPROFILE = $user
    APPDATA = "$user\AppData\Roaming"; LOCALAPPDATA = "$user\AppData\Local"; TEMP = $user; TMP = $user; PATH = "$system;$env:SystemRoot;$system\WindowsPowerShell\v1.0;$apps;$env:ProgramFiles\Git\cmd" }
  foreach ($set in $own, $more) { foreach ($name in $set.Keys) { if ($set[$name]) { $start.EnvironmentVariables[$name] = $set[$name] } } }
  $child = [Diagnostics.Process]::Start($start)
  $child.StandardInput.Close()
  $err = $child.StandardError.ReadToEndAsync()
  $said = $child.StandardOutput.ReadToEnd() + $err.Result
  $child.WaitForExit()
  [pscustomobject]@{ said = $said.Trim(); code = $child.ExitCode }
}
function Expect([string]$what, $got, [int]$code, [string]$pattern) {
  if ($got.code -ne $code -or $got.said -notmatch $pattern) { throw "$what`: exit $($got.code), said: $($got.said)" }
  Write-Output "ok  $what"
}
$install = "Invoke-Expression ([IO.File]::ReadAllText('$user\line.txt'))"
try {
  Expect 'installs' (Enter-Line $install) 0 ("Installed $title [0-9].*Next run: " + [regex]::Escape($called) + ' setup')
  if (Get-ChildItem $user -Force -Filter '.install-zeros.*') { throw 'The download folder is still there' }
  Expect 'starts in PowerShell' (Enter-Line "$called build-version") 0 "^$title [0-9]"
  Expect 'starts in the command window' (Enter-Line "`"$zeros`" build-version" -cmd) 0 "^$title [0-9]"
  Expect 'finds Git' (Enter-Line "$called host doctor --json") 0 '"git":true'
  Expect 'hands on its exit code' (Enter-Line "$called no-such-command") 2 '.'
  # Whoever has such a variable for their own Node keeps it, and Zeros starts without it.
  $other = @{ NODE_OPTIONS = '--require no-such-file'; NODE_PATH = 'C:\nowhere' }
  Expect 'takes no option from outside' (Enter-Line "$called build-version; `$env:NODE_OPTIONS" $other) 0 "(?s)^$title [0-9].*--require no-such-file`$"
  Expect 'hands on its exit code then too' (Enter-Line "$called no-such-command" $other) 2 '.'
  Expect 'knows that nobody is signed in' (Enter-Line "$called whoami") 1 ('^Signed out\. Run ' + [regex]::Escape($called) + ' login first\.$')
  Expect 'needs a terminal for setup' (Enter-Line "$called setup") 2 ([regex]::Escape("$called setup asks a few questions, so it needs a terminal."))
  foreach ($option in '--preview zd-1/000000000000', '--relay https://example.com') { if ((Enter-Line "$called host start --profile '$user\p' $option").code -eq 0) { throw "Took $option" } }
  $node = Join-Path (Split-Path $zeros) 'node.exe'
  Rename-Item $node 'node.old'; [IO.File]::WriteAllText($node, 'other')
  Expect 'starts nothing that was exchanged' (Enter-Line "$called build-version") 1 'Cannot verify the Zeros launcher\.'
  Remove-Item $node; Rename-Item (Join-Path (Split-Path $zeros) 'node.old') 'node.exe'
  Expect 'installs again' (Enter-Line $install) 0 'Reused '
  Expect 'removes itself' (Enter-Line "$called uninstall") 0 "^Uninstalled $title\."
  if (Test-Path (Join-Path $user $place)) { throw 'Its folder is still there: ' + ((Get-ChildItem (Join-Path $user $place) -Recurse -Force | ForEach-Object FullName) -join ', ') }
  Expect 'installs once more' (Enter-Line $install) 0 'Installed '
  Expect 'removes itself in the command window' (Enter-Line "`"$zeros`" uninstall" -cmd) 0 "^Uninstalled $title\."
  if (Test-Path (Join-Path $user $place)) { throw 'Its folder is still there' }
  Expect 'installs a third time' (Enter-Line $install $other) 0 'Installed '
  # What is beside the program stays.
  $null = New-Item -ItemType Directory (Join-Path $user "$place\profile")
  Expect 'removes itself with such a variable too' (Enter-Line "$called uninstall" $other) 0 "^Uninstalled $title\."
  if (Test-Path (Join-Path $user "$place\install")) { throw 'Its folder is still there' }
  if (!(Test-Path (Join-Path $user "$place\profile"))) { throw 'It removed what is not its own' }
  Write-Output 'Installed, started and removed.'
} finally { Remove-Item $user -Recurse -Force -ErrorAction SilentlyContinue }
