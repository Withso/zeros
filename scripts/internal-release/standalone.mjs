import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { windowsProgram } from "./windows-program.mjs";

function unixLauncher(platform, nodeHash, managerHash, releaseHash) {
  const installing = !!releaseHash;
  const hash = platform === "darwin" ? "/usr/bin/shasum -a 256" : "/usr/bin/sha256sum";
  const script = installing ? "manager.cjs" : "zeros.cjs";
  return `#!/bin/sh
set -eu
${installing ? '[ "$#" = 1 ] || { echo "Expected one installation path." >&2; exit 1; }' : ""}
base=$(CDPATH= cd -P "\${0%/*}" && pwd -P)
verify() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  sum=$(${hash} < "$1") || return 1
  [ "\${sum%% *}" = "$2" ]
}
verify "$base/node" "${nodeHash}" && verify "$base/${script}" "${managerHash}"${installing ? ` && verify "$base/release.json" "${releaseHash}"` : ""} || {
  echo "Cannot verify the Zeros launcher." >&2
  exit 1
}
unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE
exec "$base/node" --no-global-search-paths "$base/${script}" ${installing ? 'install "$1" "$base"' : '"$@"'}
`;
}

function windowsLauncher(nodeHash, managerHash, releaseHash) {
  const installing = !!releaseHash;
  const script = installing ? "manager.cjs" : "zeros.cjs";
  return `$ErrorActionPreference = 'Stop'
${installing ? "if ($args.Count -ne 1) { throw 'Expected one installation path.' }" : ""}
$runtime = [IO.Path]::Combine($PSScriptRoot, 'node.exe')
$manager = [IO.Path]::Combine($PSScriptRoot, '${script}')
function Confirm-ZerosFile($path, $digest) {
  if (([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) -or
      (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $digest) {
    throw 'Cannot verify the Zeros launcher.'
  }
}
Confirm-ZerosFile $runtime '${nodeHash}'
Confirm-ZerosFile $manager '${managerHash}'
${installing ? `Confirm-ZerosFile ([IO.Path]::Combine($PSScriptRoot, 'release.json')) '${releaseHash}'` : ""}
$options, $modules, $cache, $extensions = $env:NODE_OPTIONS, $env:NODE_PATH, $env:NODE_COMPILE_CACHE, $env:PATHEXT
try {
  $env:NODE_OPTIONS = $env:NODE_PATH = $env:NODE_COMPILE_CACHE = $null
  # Windows PowerShell can open an unregistered extension without waiting for its exit code.
  if (($extensions -split ';') -notcontains '.EXE') { $env:PATHEXT = ('.EXE;' + $extensions).TrimEnd(';') }
  & $runtime --no-global-search-paths $manager ${installing ? 'install ($args[0]) $PSScriptRoot' : '@args'}
  $status = $LASTEXITCODE
  if ($null -eq $status) { throw 'Missing Zeros launcher status.' }
} finally {
  $env:NODE_OPTIONS, $env:NODE_PATH, $env:NODE_COMPILE_CACHE, $env:PATHEXT = $options, $modules, $cache, $extensions
}
${installing ? "" : `if ($status -eq 0 -and $args.Count -eq 1 -and $args[0] -ceq 'uninstall') {
  Confirm-ZerosFile $runtime '${nodeHash}'
  [IO.File]::Delete($runtime)
}`}
exit $status
`;
}

export function standaloneFiles(folder, releaseHash, managerHash, digest) {
  const windows = process.platform === "win32";
  const license = readFileSync(join(dirname(process.execPath), windows ? "." : "..", "LICENSE"));
  if (!license.includes("Copyright Node.js contributors") || !license.includes("externally maintained libraries") ||
      Object.entries(process.config.variables).some(([name, value]) => name.startsWith("node_shared") && value === true))
    throw Error("Build with the standalone Node 24 distribution and its full LICENSE.");
  const runtime = readFileSync(process.execPath);
  const runtimeHash = digest(runtime);
  const launcher = release => windows ? windowsLauncher(runtimeHash, managerHash, release)
    : unixLauncher(process.platform, runtimeHash, managerHash, release);
  const files = [
    [windows ? "node.exe" : "node", runtime],
    ["NODE-LICENSE", license],
    [windows ? "zeros.ps1" : "zeros", Buffer.from(launcher())],
    ...(windows ? [["zeros-start.exe", windowsProgram("windows-start.cs", "zeros-start.exe", "winexe")]] : []),
  ];
  for (const [name, data] of files) writeFileSync(join(folder, name), data, { flag: "wx", mode: name === "NODE-LICENSE" ? 0o600 : 0o700 });
  const install = releaseHash ? Buffer.from(launcher(releaseHash)) : null;
  if (install) writeFileSync(join(folder, windows ? "install.ps1" : "install"), install, { flag: "wx", mode: 0o700 });
  return { install, files: files.map(([name, data]) => ({ name, bytes: data.length, digest: digest(data) })) };
}
