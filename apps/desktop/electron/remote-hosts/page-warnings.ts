/** Electron warns of each page that doesn't load, with its whole address. That may hold a sign-in code, so only the port is left of it. */
export function namePagesByPort(target: Pick<NodeJS.Process, "emitWarning"> = process): void {
  const warn = target.emitWarning.bind(target) as (warning: string | Error, ...rest: unknown[]) => void;
  target.emitWarning = (warning: string | Error, ...rest: unknown[]) =>
    warn(typeof warning === "string" ? warning.replace(/^(Failed to load URL: )(\S*)/, (_, before: string, url: string) => before + portOf(url)) : warning, ...rest);
}

function portOf(value: string): string {
  try {
    const { port, protocol } = new URL(value), number = port || { "http:": "80", "https:": "443" }[protocol];
    if (number) return `port ${number}`;
  } catch { /* It has none. */ }
  return "no port";
}
