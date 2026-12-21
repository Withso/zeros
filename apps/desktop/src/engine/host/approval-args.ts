export const OWN_WORKSPACES_NOTICE = "This device can see only workspaces it creates with this pairing. Git history is shared. Commands and agents still run as the host user.";

export function hostApprovalCode(args: readonly string[]): string | null {
  if (args[0] !== "connect" || args.length < 4 || args.length > 5) return null;
  const rest = args.slice(1);
  const flag = rest.indexOf("--profile");
  const profile = rest[flag + 1];
  if (flag < 0 || !profile || profile.startsWith("-") || profile.includes("\0")) return null;
  rest.splice(flag, 2);
  const own = rest.indexOf("--own-workspaces");
  if (own >= 0) rest.splice(own, 1);
  const code = rest[0];
  return rest.length === 1 && code && /^[0-9A-Za-z]{3}-?[0-9A-Za-z]{3}$/.test(code) ? code : null;
}
