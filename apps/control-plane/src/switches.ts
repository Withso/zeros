/** The words a switch takes (config.ts). No other value is ever repeated, so no address or key can appear. */
const WORDS = new Set(["true", "false", "on", "off", "shadow", "observe", "staff", "everyone", "default", "conductor", "0", "1"]);
/** Of these the log also says that one is set to something else, without what. The names are in this repository. */
const OURS = /^(?:CLOUD_V2|REMOTE|ZEROS_CLOUD)_[A-Z0-9_]+$/;

/** One line for the log at start: every switch that is set here. One that is missing has its default. Two
 * deployments can be compared by it, as before a release, without a look at any value that is a secret. */
export function switchesLine(env: Readonly<Record<string, string | undefined>>): string {
  const set = Object.entries(env)
    .flatMap(([name, value]) => {
      const word = value?.trim().toLowerCase();
      if (!word || !/^[A-Z][A-Z0-9_]*$/.test(name) || name.startsWith("RAILWAY_")) return [];
      return WORDS.has(word) ? [`${name}=${word}`] : OURS.test(name) ? [`${name} is set`] : [];
    })
    .sort();
  return `[control-plane] switches: ${set.length ? set.join(", ") : "none set"}`;
}
