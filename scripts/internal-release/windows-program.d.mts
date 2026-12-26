export function windowsProgram(source: string, name: string, target?: "exe" | "winexe"): Buffer;
export function inPowerShell(file: string, args: readonly string[]): [string, string[]];
