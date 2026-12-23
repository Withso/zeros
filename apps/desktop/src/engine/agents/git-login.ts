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
    // Git reads .netrc whatever its helpers are, but only for the name in the address.
    ["url.https://none@.insteadOf", "https://"], ["url.http://none@.insteadOf", "http://"],
  ];
  return {
    GIT_CONFIG_GLOBAL: windows ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
    GIT_ASKPASS: "", GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: "ssh -F none -oBatchMode=yes -oIdentitiesOnly=yes -oIdentityAgent=none -oPreferredAuthentications=none", GIT_SSH_VARIANT: "ssh",
    // `gh` uses a token it is given before its own, and this one opens nothing. Asked for an account by name it still
    // looks in its files and the system's key store, so its folder is one that isn't there and only an administrator could make.
    GH_CONFIG_DIR: windows ? `${env.SystemRoot || "C:\\Windows"}\\zeros-no-gh` : "/nonexistent/gh",
    GH_TOKEN: "none", GH_ENTERPRISE_TOKEN: "none", GITHUB_TOKEN: "", GITHUB_ENTERPRISE_TOKEN: "",
    // A shell reads its own start files after this, and they can export a token. The PATH they give is already here.
    ...(!windows && { ZDOTDIR: "/nonexistent", BASH_ENV: "" }),
  };
}

/** Those values out of a session's environment, when it runs without the owner's logins: an agent's own settings must not change them. */
export function fixedGitLogin(env: Record<string, string> | undefined): Record<string, string> | null {
  const fixed = withoutOwnGitLogin();
  return env && Object.entries(fixed).every(([name, value]) => env[name] === value) ? fixed : null;
}
