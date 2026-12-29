import { waitingFile } from "./exchange-files.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { windowsProgram } from "./windows-program.mjs";

function unixLauncher(platform, nodeHash, managerHash, releaseHash, next, target = 0) {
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
  [ "\${sum%% *}" = "$2" ]${next ? ' || [ "\${sum%% *}" = "$3" ]' : ""}
}
verify "$base/node" "${nodeHash}"${next ? " " + next.node : ""} && verify "$base/${script}" "${managerHash}"${next ? " " + next.program : ""}${installing ? ` && verify "$base/release.json" "${releaseHash}"` : ""} || {
  echo "Cannot verify the Zeros launcher." >&2
  exit 1
}
unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE
${target ? `# zeros-exchange ${target} ${nodeHash} ${managerHash}
manager="$base/${waitingFile("manager.cjs")}"
if [ ! -f "$manager" ]; then manager="$base/zeros.cjs"; fi
verify "$manager" "${next.program}" "${next.program}" || { echo "Cannot verify the Zeros launcher." >&2; exit 1; }
"$base/node" --no-global-search-paths "$manager" --finish-installation
verify "$base/node" "${next.node}" "${next.node}" && verify "$base/zeros.cjs" "${next.program}" "${next.program}" || { echo "Cannot verify the Zeros launcher." >&2; exit 1; }
` : ""}exec "$base/node" --no-global-search-paths "$base/${script}" ${installing ? 'install "$1" "$base"' : '"$@"'}
`;
}

/**
 * A command file, since Windows 11 runs no PowerShell script by default. `goto` to a label that isn't there ends the command file
 * while its line goes on: Ctrl+C asks no "Terminate batch job", and the file can remove itself. The variables come back with
 * that, so whoever has one that changes Node takes the way below it.
 */
export function windowsLauncher(nodeHash, managerHash, releaseHash, next) {
  const script = releaseHash ? "manager.cjs" : "zeros.cjs", at = name => `"%zeros_here%\\${name}"`;
  const run = `${at("node.exe")} --no-global-search-paths ${at(script)} ${releaseHash ? 'install "%~1" "%zeros_here%"' : "%*"}`;
  // Uninstall leaves the two files that still run, and the folders with them.
  // Windows may hold a program's file for a moment after its end.
  const last = `((for /l %%i in (1,1,30) do @if exist ${at("node.exe")} (del /q ${at("node.exe")} >nul & if exist ${at("node.exe")} "%SystemRoot%\\System32\\ping.exe" -n 2 127.0.0.1 >nul)) & ` +
    `del /q ${at("zeros.cmd")} & rmdir "%zeros_here%" & (if "%zeros_name:~0,12%"==".local-zeros" rmdir "%zeros_base%") & ver >nul)`;
  const names = ["NODE_OPTIONS", "NODE_PATH", "NODE_COMPILE_CACHE"];
  return [
    "@echo off",
    "setlocal EnableExtensions DisableDelayedExpansion",
    ...(releaseHash ? ['if "%~1"=="" goto :usage', 'if not "%~2"=="" goto :usage'] : []),
    'for %%d in ("%~dp0.") do set "zeros_here=%%~fd"',
    ...(releaseHash ? [] : ['for %%d in ("%~dp0..") do (set "zeros_base=%%~fd" & set "zeros_name=%%~nxd")']),
    ...[["node.exe", nodeHash], [script, managerHash], ...(releaseHash ? [["release.json", releaseHash]] : [])].map(([name, hash]) => `call :verify ${at(name)} ${hash} ${next ? (name === script ? next.program : next.node) : hash} || goto :damaged`),
    ...names.map(name => `if defined ${name} goto :clean`),
    `goto :ended 2>nul || ${run}${releaseHash ? "" : ` && ((if not exist ${at(script)} ${last}) 2>nul)`}`,
    // This way ends on the line that started the command, too: the file may be another one by then. `call` puts in the number that
    // counts after the command, which `||` and whoever started the file need to have written out.
    ":clean",
    ...names.map(name => `set "${name}="`),
    `${run}${releaseHash ? "" : ` && (if not exist ${at(script)} goto :gone)`} & call exit /b %%errorlevel%%`,
    ...(releaseHash ? [] : [":gone", `goto :ended 2>nul || ${last} 2>nul`]),
    ":verify",
    'set "zeros_kind=%~a1"',
    'if not "%zeros_kind:l=%"=="%zeros_kind%" exit /b 1',
    'set "zeros_sum="',
    `for /f "skip=1 delims=" %%h in ('%SystemRoot%\\System32\\certutil.exe -hashfile "%~1" SHA256') do if not defined zeros_sum set "zeros_sum=%%h"`,
    // Two fingerprints, else the same one twice: while its Node or its program is being exchanged, the old one and the new one
    // both count. The file stays as long as it was, since Windows reads on at the same byte where another file took its place.
    ":match",
    'if "%~2"=="" exit /b 1',
    'if /i "%zeros_sum%"=="%~2" exit /b 0',
    "shift /2",
    "goto :match",
    ":damaged",
    ">&2 echo Cannot verify the Zeros launcher.",
    "exit /b 1",
    ...(releaseHash ? [":usage", ">&2 echo Expected one installation path.", "exit /b 1"] : []),
    "",
  ].join("\r\n");
}

/** What a person calls. It starts only this Node and this program. */
export const startFile = (platform, nodeHash, managerHash, releaseHash) =>
  platform === "win32" ? windowsLauncher(nodeHash, managerHash, releaseHash) : unixLauncher(platform, nodeHash, managerHash, releaseHash);

/**
 * Before the typed command runs, private copies of the new Node and program finish the exchange, since the installed Node can't be
 * running then. If they can't, because a host still runs from it, the command runs from the pair verified above. Only the lines
 * before `:clean` differ and all keep their length: cmd reads on at the same byte, by then maybe in the finished start file.
 */
function finishFirst(script, after, target) {
  const lines = script.split("\r\n"), clean = lines.indexOf(":clean");
  const copy = name => "%~dp0" + waitingFile(name);
  const first = [
    "rem zeros-exchange " + target,
    'set "NODE_COMPILE_CACHE="',
    'set "NODE_OPTIONS="&set "NODE_PATH="',
    // PowerShell, since cmd starts no program whose name ends in .tmp. It must not read what is piped into the command.
    `set "zn=${copy("worker-node")}"&set zp="${copy("worker-program")}"&call :verify "%%zn%%" ${after.node}&&call :verify %%zp%% ${after.program}&&` +
      `"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoP -NonI -C "saps $env:zn ('--no-global-search-paths '+$env:zp+' --finish') -NoN -Wait" <nul >nul 2>&1`,
  ];
  for (const [i, line] of first.entries()) {
    const at = clean - first.length + i, room = lines[at].length;
    if (line.length > room) throw Error("The recovery command does not fit.");
    lines[at] = line.padEnd(room);
  }
  return lines.join("\r\n");
}

/** Installed only for the duration of an exchange. No new line in the Windows file. */
export function transitionFile(platform, before, after, target = 0) {
  if (![before.node, before.program, after.node, after.program].every(value => /^[a-f0-9]{64}$/.test(value)))
    throw new Error("Invalid launcher fingerprint.");
  if (!Number.isSafeInteger(target) || target < 0) throw Error("Invalid installation version.");
  if (platform !== "win32") return unixLauncher(platform, before.node, before.program, undefined, after, target);
  const script = windowsLauncher(before.node, before.program, undefined, after);
  return target ? finishFirst(script, after, target) : script;
}

export function standaloneFiles(folder, releaseHash, managerHash, digest) {
  const windows = process.platform === "win32";
  const license = readFileSync(join(dirname(process.execPath), windows ? "." : "..", "LICENSE"));
  if (!license.includes("Copyright Node.js contributors") || !license.includes("externally maintained libraries") ||
      Object.entries(process.config.variables).some(([name, value]) => name.startsWith("node_shared") && value === true))
    throw Error("Build with the standalone Node 24 distribution and its full LICENSE.");
  const runtime = readFileSync(process.execPath);
  const runtimeHash = digest(runtime);
  const launcher = release => startFile(process.platform, runtimeHash, managerHash, release);
  const files = [
    [windows ? "node.exe" : "node", runtime],
    ["NODE-LICENSE", license],
    [windows ? "zeros.cmd" : "zeros", Buffer.from(launcher())],
    ...(windows ? [["zeros-start.exe", windowsProgram("windows-start.cs", "zeros-start.exe", "winexe")]] : []),
  ];
  for (const [name, data] of files) writeFileSync(join(folder, name), data, { flag: "wx", mode: name === "NODE-LICENSE" ? 0o600 : 0o700 });
  const install = releaseHash ? Buffer.from(launcher(releaseHash)) : null;
  if (install) writeFileSync(join(folder, windows ? "install.cmd" : "install"), install, { flag: "wx", mode: 0o700 });
  return { install, files: files.map(([name, data]) => ({ name, bytes: data.length, digest: digest(data) })) };
}
