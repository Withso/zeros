export function hostApprovalCode(args: readonly string[]): string | null {
  if (args[0] !== "connect" || args.length !== 4) return null;
  const flag = args.indexOf("--profile");
  if (flag !== 1 && flag !== 2) return null;
  const profile = args[flag + 1];
  const code = args[flag === 1 ? 3 : 1]!;
  if (!profile || profile.startsWith("-") || profile.includes("\0")) return null;
  return /^[0-9A-Za-z]{3}-?[0-9A-Za-z]{3}$/.test(code) ? code : null;
}
