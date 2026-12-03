const browsers = [
  ["Edge", /\b(?:Edg|EdgA|EdgiOS)\//],
  ["Firefox", /\b(?:Firefox|FxiOS)\//],
  ["Opera", /\bOPR\//],
  ["Chrome", /\b(?:Chrome|CriOS)\//],
  ["Safari", /\bVersion\/[\d.]+.*\bSafari\//],
] as const;

const operatingSystems = [
  ["iOS", /iPhone|iPod/],
  ["iPadOS", /iPad/],
  ["Android", /Android/],
  ["ChromeOS", /CrOS/],
  ["macOS", /Macintosh|Mac OS X/],
  ["Windows", /Windows/],
  ["Linux", /Linux/],
] as const;

/** Only fixed family names may cross the provider event's persistence boundary. */
export function browserSessionLabel(agent: unknown): string | null {
  if (typeof agent !== "string" || agent.length > 4096) return null;
  const browser = browsers.find(([, pattern]) => pattern.test(agent))?.[0];
  if (!browser) return null;
  const os = operatingSystems.find(([, pattern]) => pattern.test(agent))?.[0];
  return os ? `${browser} on ${os}` : browser;
}
