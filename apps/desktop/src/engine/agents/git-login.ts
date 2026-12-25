/**
 * On an organization's computer an agent works for someone other than its owner. Git in the agent's commands then uses
 * no login of the account that runs this host, so nothing is pushed under that name: publishing is the host's own, with
 * the access of the person who asked. A command written to look for a login can still find one.
 */
export function withoutOwnGitLogin(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const windows = platform === "win32";
  // The checkout's own settings still apply, so what they can name is emptied too. Git takes the more exact address first.
  const settings = [
    ["credential.helper", ""], ["credential.https://github.com.helper", ""],
    ["http.extraHeader", ""], ["http.https://github.com/.extraHeader", ""],
    // Git and Git LFS read .netrc whatever the helpers are, unless the address has both a name and a password.
    // With a name alone, a libcurl without the fix for CVE-2026-8926 adds the owner's password, and so do some older ones.
    ["url.https://none:none@.insteadOf", "https://"], ["url.http://none:none@.insteadOf", "http://"],
  ];
  return {
    GIT_CONFIG_GLOBAL: windows ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
    GIT_ASKPASS: "", GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: "ssh -F none -oBatchMode=yes -oIdentitiesOnly=yes -oIdentityAgent=none -oPreferredAuthentications=none", GIT_SSH_VARIANT: "ssh",
    // `gh` uses a token it is given before its own, and this one opens nothing. Asked for an account by name it would still
    // look in its files and the system's key store. A folder it can't open stops it before that. Windows reports such a
    // folder as missing, which doesn't, so there it is one only an administrator could make.
    GH_CONFIG_DIR: windows ? `${env.SystemRoot || "C:\\Windows"}\\zeros-no-gh` : "/dev/null/gh",
    GH_TOKEN: "none", GH_ENTERPRISE_TOKEN: "none", GITHUB_TOKEN: "", GITHUB_ENTERPRISE_TOKEN: "",
    // A shell reads its own start files after this, and they can export a token. The PATH they give is already here.
    ...(!windows && { ZDOTDIR: "/nonexistent", BASH_ENV: "" }),
  };
}

/** What a shell reads first. A session can have a file of its own in front of these (session-marks.ts of the host). */
const START_FILES = ["ZDOTDIR", "BASH_ENV"];

/** Those values out of a session's environment, when it runs without the owner's logins: an agent's own settings must not change them. */
export function fixedGitLogin(env: Record<string, string> | undefined): Record<string, string> | null {
  const fixed = withoutOwnGitLogin();
  if (!env || !Object.entries(fixed).every(([name, value]) => env[name] === value || (START_FILES.includes(name) && env[name]))) return null;
  return Object.fromEntries(Object.keys(fixed).map(name => [name, env[name]!]));
}
