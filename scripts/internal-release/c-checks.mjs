export const phases = [
  "installed", "paired", "cloneAgain", "publication", "files", "hunks", "stash", "refs", "reset",
  "cherryPick", "revert", "merge", "abort", "rebase", "agentBranch", "liveHistory", "paging",
  "setup", "run", "accessLost", "hostKilled", "noSurvivors", "restart",
];

export function report(platform, observed, completed, cleaned) {
  const checks = Object.fromEntries(phases.map(name => [name, observed?.[name] === true]));
  const ssh = observed?.ssh === "not available" ? "not available" : observed?.ssh === true;
  return { platform, ok: completed && cleaned && !!ssh && Object.values(checks).every(Boolean), checks, ssh, cleaned };
}
