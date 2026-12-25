import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/** The module of each command that our own calls use. PowerShell's core has the rest, such as ForEach-Object. */
const MODULES: Record<string, string> = {
  "Add-Type": "Microsoft.PowerShell.Utility", "ConvertFrom-Json": "Microsoft.PowerShell.Utility", "ConvertTo-Json": "Microsoft.PowerShell.Utility", "Select-Object": "Microsoft.PowerShell.Utility",
  "New-Object": "Microsoft.PowerShell.Utility", "Get-FileHash": "Microsoft.PowerShell.Utility", "Start-Sleep": "Microsoft.PowerShell.Utility", "Get-ItemProperty": "Microsoft.PowerShell.Management",
  "Get-Process": "Microsoft.PowerShell.Management", "Get-ScheduledTask": "ScheduledTasks", "Get-CimInstance": "CimCmdlets",
};
const CORE = new Set(["Import-Module", "Where-Object", "ForEach-Object", "Set-StrictMode"]);

/** Without its module, PowerShell can search all of them for a command: 20 seconds each time on a new Windows installation. */
it("names the module of each command before it asks PowerShell anything", () => {
  const files = execFileSync("git", ["grep", "-lE", "powershell\\.exe", "--", "apps/desktop/src/engine", "apps/desktop/electron", ":!*__tests__*", ":!*.md"], { encoding: "utf8" }).trim().split("\n");
  expect(files).toContain("apps/desktop/src/engine/host/windows-profile.ts");
  for (const file of [...files, "install.ps1"]) {
    const text = readFileSync(file, "utf8").replace(/^\s*(\/\/|\*|\/\*|#).*$/gm, "");
    const used = new Set([...text.matchAll(/(?<![\w$.'-])((?:Add|Convert\w*|Get|Import|New|Select|Set|Start|Where|ForEach|Test|Remove|Invoke|Out|Write)-[A-Z]\w+)/g)].map(([, name]) => name!));
    for (const own of ["Open-ZerosFile", "Save-ZerosFile", "Start-ZerosNode", "Install-Zeros"]) used.delete(own);
    for (const name of used) if (!CORE.has(name)) {
      expect(MODULES, `${file}: ${name}`).toHaveProperty([name]);
      expect(text.indexOf(MODULES[name]!), `${file}: ${name}`).toBeGreaterThan(-1);
      expect(text.indexOf(MODULES[name]!), `${file}: ${name}`).toBeLessThan(text.search(new RegExp(`${name}\\b`)));
    }
  }
});
