import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, symlinkSync, chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveAcpRuntime } from "../../agents/adapters/acp/runtime";
import { openCodeRuntime } from "../../agents/adapters/opencode/runtime";
import { HostAgentInventory } from "../agent-inventory";
import { agentCli, hostDoctor, searchExecutable, standardExecutableDirs, trustedExecutable } from "../agent-cli";
import { hostAgentRulesFile, readForbiddenAgents } from "../agent-settings";
import * as pins from "../agent-releases";
import * as logins from "../host-cli-login";
import { groupWriteIsPrivate, type PrivateGroupSource } from "../private-group";

function harness() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "agents-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const lines: string[] = [];
  const options = { home, out: (s: string) => lines.push(s), interactive: true };
  return { options, bin, lines };
}

describe.skipIf(process.platform === "win32")("Claude Code and Codex installed by Zeros", () => {
  /** A Claude whose sign-in its own file decides, as one version's program. */
  const program = (version: string, reads = true) => `#!/bin/sh
case "$1" in
  --version) echo "${version} (Claude Code)";;
  auth) if [ "$2" = login ]; then echo "$DISABLE_UPDATES" > "$HOME/updates"; elif ${reads ? '[ -e "$HOME/signed-in" ]' : "false"}; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; exit 1; fi;;
esac
`;
  function prepare(body: string) {
    const { options, bin, lines } = harness(), { home } = options, [release] = pins.agentReleases("claude");
    onTestFinished(() => { execFileSync("chmod", ["-R", "u+rwX", home]); });
    const pinned = { ...release!, bytes: Buffer.byteLength(body), digest: ["sha256", createHash("sha256").update(body).digest("hex")] as const, executableSha256: createHash("sha256").update(body).digest("hex"),
      macosTeamId: undefined }; // A Mac would check the maker's signature, which this script has none of.
    const releases = vi.spyOn(pins, "agentReleases").mockImplementation(provider => provider === "claude" ? [pinned] : []);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(body));
    onTestFinished(() => { fetch.mockRestore(); releases.mockRestore(); });
    const own = (version: string) => { writeFileSync(join(bin, "claude"), program(version), { mode: 0o700 }); return join(bin, "claude"); };
    return { home, options, lines, fetch, own, version: pinned.version, install: () => agentCli(["install", "claude"], options) };
  }
  const { version } = pins.agentReleases("claude")[0]!;

  it("installs its own beside one that is too old, signs in with it, and keeps it from updating itself", async () => {
    const { home, options, lines, own, install } = prepare(program(version));
    const theirs = own("0.9.0"), before = readFileSync(theirs, "utf8");
    expect(await install()).toBe(0);
    expect(lines).toEqual([`Claude ${version} installed. Run zeros agents login claude to sign in.`]);
    expect(await agentCli(["login", "claude"], options)).toBe(0);
    expect([readFileSync(join(home, "updates"), "utf8").trim(), readFileSync(theirs, "utf8")]).toEqual(["1", before]);
  });

  it("leaves one alone that this host can run, also when the owner chose it", async () => {
    const { options, lines, own, install, fetch } = prepare(program(version));
    const theirs = own("9.0.0");
    expect(await install()).toBe(0);
    expect(await agentCli(["use", "claude", theirs], options)).toBe(0);
    expect(await install()).toBe(0);
    expect(lines.filter(line => line.includes("already available"))).toHaveLength(2);
    own("0.9.0");
    expect(await install()).toBe(1);
    expect(lines.at(-1)).toContain("zeros agents use claude --clear");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the old one when the new one no longer reads its sign-in", async () => {
    const { home, lines, own, install, fetch } = prepare(program(version, false));
    own("0.9.0");
    writeFileSync(join(home, "signed-in"), "");
    expect(await install()).toBe(1);
    expect(lines).toEqual(["The new version did not start here. What was installed before stays."]);
    rmSync(join(home, "signed-in"));
    expect(await install()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

const target = openCodeRuntime.targets[process.platform + "-" + process.arch];

describe.runIf(!!target)("host-managed OpenCode", () => {
  function prepare() {
    const { options, bin, lines } = harness();
    const { home } = options;
    onTestFinished(() => { execFileSync("chmod", ["-R", "u+rwX", home]); });
    const version = openCodeRuntime.version;
    const source = `#!/bin/sh
      test "$1" = "--version" && { echo "opencode v${version}"; exit 0; }
      echo "$*" > "$HOME/argv"
    `;
    mkdirSync(join(home, "package", "bin"), { recursive: true });
    writeFileSync(join(home, "package", "bin", "opencode"), source);
    const tar = execFileSync("tar", ["-czf", "-", target!.executablePath], { cwd: home });
    const original = target!.integrity;
    const { executableSha256, archiveBytes } = target!;
    target!.archiveBytes = tar.length;
    target!.executableSha256 = createHash("sha256").update(source).digest("hex");
    target!.integrity = "sha512-" + createHash("sha512").update(tar).digest("base64");
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array(tar)));
    onTestFinished(() => { target!.integrity = original; target!.executableSha256 = executableSha256; target!.archiveBytes = archiveBytes; fetch.mockRestore(); });
    const install = () => agentCli(["install", "opencode"], options);
    const file = join(home, ".zeros-host", "agent-runtimes", "opencode", version, process.platform + "-" + process.arch, target!.executablePath);
    return { home, options, bin, lines, source, fetch, install, file };
  }

  it("installs once on request and uses the same verified runtime for discovery and login", async () => {
    const { options, home, bin, fetch, install } = prepare();
    writeFileSync(join(bin, "tar"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    vi.stubEnv("PATH", bin + ":" + process.env.PATH);
    vi.stubEnv("TAR_OPTIONS", "--invalid-option");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    expect(await agentCli(["list"], options)).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(await Promise.all([install(), install()])).toEqual([0, 0]);
    expect(await install()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toBe(target!.archiveUrl);
    const inventory = new HostAgentInventory({ home, searchPath: async () => "", signIn: async () => "configured",
      search: async () => ({ filename: null, untrusted: false }), managed: () => undefined });
    const entry = (await inventory.list()).agents.find(a => a.provider === "opencode");
    expect(entry).toMatchObject({ runtime: { source: "managed", version: openCodeRuntime.version }, unavailable: [] });
    expect(await agentCli(["login", "opencode"], options)).toBe(0);
    expect(readFileSync(join(home, "argv"), "utf8").trim()).toBe("auth login --standalone");
  });

  it("does not publish a staged executable that disagrees with the member pin and can retry cleanly", async () => {
    const { install, file, fetch } = prepare();
    const expected = target!.executableSha256;
    target!.executableSha256 = "0".repeat(64);
    expect(await install()).toBe(1);
    expect(() => statSync(file)).toThrow();
    target!.executableSha256 = expected;
    expect(await install()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("refuses changed managed bytes before status or login even when the version still matches, and install replaces them", async () => {
    const { options, home, fetch, install, source, file } = prepare();
    expect(await install()).toBe(0);
    const marker = join(home, "probed");
    chmodSync(file, 0o700);
    writeFileSync(file, source.replace("#!/bin/sh", `#!/bin/sh\ntouch "${marker}"`));
    chmodSync(file, 0o555);
    expect(await agentCli(["status", "opencode"], options)).toBe(1);
    expect(await agentCli(["login", "opencode"], options)).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await install()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(readFileSync(file, "utf8")).toBe(source);
    expect(await agentCli(["login", "opencode"], options)).toBe(0);
    expect(() => statSync(marker)).toThrow();
  });

  it("turns an agent off and on for every device, and refuses rules someone else could have written", async () => {
    const { options, home } = prepare();
    expect(await agentCli(["disallow", "codex"], options)).toBe(0);
    expect(await agentCli(["disallow", "claude"], options)).toBe(0);
    expect(await agentCli(["allow", "codex"], options)).toBe(0);
    expect(await readForbiddenAgents(home)).toEqual(["claude"]);
    expect(await agentCli(["disallow", "everything"], options)).toBe(2);
    chmodSync(hostAgentRulesFile(home), 0o666);
    await expect(agentCli(["allow", "claude"], options)).rejects.toThrow("not private");
  });

  it("does not switch to another CLI when an existing managed installation loses execute permission", async () => {
    const { options, bin, home, source, file, install, fetch } = prepare();
    expect(await install()).toBe(0);
    const other = join(bin, "opencode");
    writeFileSync(other, source, { mode: 0o700 });
    chmodSync(file, 0o444);
    expect(await agentCli(["login", "opencode"], options)).toBe(1);
    const inventory = new HostAgentInventory({ home, searchPath: async () => "", signIn: async () => "configured",
      search: async name => ({ filename: name === "opencode" ? other : null, untrusted: false }), managed: () => undefined });
    await inventory.list();
    expect(inventory.runtime("opencode")).toBeUndefined();
    expect(inventory.signInTarget("opencode")).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await agentCli(["use", "opencode", other], options)).toBe(0);
    expect(await install()).toBe(0);
    inventory.invalidate();
    await inventory.list();
    expect(inventory.runtime("opencode")?.executable).toBe(other);
  });

  it("keeps a managed executable pinned across refresh and restart, including discovery of the same path", async () => {
    const { home, source, install, file } = prepare();
    expect(await install()).toBe(0);
    const version = vi.fn(async () => openCodeRuntime.version);
    const signIn = vi.fn(async () => "configured" as const);
    const load = () => new HostAgentInventory({ home, version, signIn, searchPath: async () => "", managed: () => undefined,
      search: async name => ({ filename: name === "opencode" ? file : null, untrusted: false }) });
    const prior = load();
    await prior.list();
    expect(prior.runtime("opencode")?.executable).toBe(file);
    version.mockClear();
    signIn.mockClear();
    chmodSync(file, 0o700);
    writeFileSync(file, source + "\n");
    chmodSync(file, 0o555);
    prior.invalidate();
    for (const inventory of [prior, load()]) {
      const row = (await inventory.list()).agents.find(agent => agent.provider === "opencode");
      expect(row?.unavailable).toContain("changed");
      expect(inventory.signInTarget("opencode")).toBeUndefined();
      expect(inventory.runtime("opencode")).toBeUndefined();
    }
    expect(version).not.toHaveBeenCalled();
    expect(signIn).not.toHaveBeenCalled();
  });

  it("retains a trusted installation and refuses a broken explicit selection without switching", async () => {
    const { options, home, bin, fetch, install, source } = prepare();
    const installed = join(bin, "opencode");
    writeFileSync(installed, source, { mode: 0o700 });
    expect(await install()).toBe(0);
    const chosen = join(home, "chosen");
    writeFileSync(chosen, source, { mode: 0o700 });
    expect(await agentCli(["use", "opencode", chosen], options)).toBe(0);
    rmSync(chosen);
    expect(await install()).toBe(1);
    expect(await agentCli(["login", "opencode"], options)).toBe(1);
    expect(readFileSync(installed, "utf8")).toBe(source);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("replaces an existing redirected runtime without executing it or touching what it led to", async () => {
    const { home, fetch, install, options, source, file } = prepare();
    const marker = join(home, "ran");
    const root = join(home, ".zeros-host", "agent-runtimes", "opencode", openCodeRuntime.version, process.platform + "-" + process.arch);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const installed = join(home, "package", "bin", "opencode");
    writeFileSync(installed, '#!/bin/sh\ntouch "' + marker + '"\necho ' + openCodeRuntime.version);
    chmodSync(installed, 0o700);
    symlinkSync(join(home, "package"), join(root, "package"));
    const led = readFileSync(installed, "utf8");
    expect(await agentCli(["login", "opencode"], options)).toBe(1);
    expect(await install()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect([realpathSync(file), readFileSync(file, "utf8"), readFileSync(installed, "utf8")]).toEqual([file, source, led]);
    expect(() => statSync(marker)).toThrow();
  });

  it("does not probe or publish a staged executable when its path fails the host trust check", async () => {
    const { home } = prepare();
    const checked: string[] = [];
    const dataDir = join(home, "runtime");
    await expect(resolveAcpRuntime({ id: "opencode", runtime: openCodeRuntime }, undefined, undefined, {
      cwd: home, dataDir, trusted: async file => { checked.push(file); return false; },
    })).rejects.toThrow("Untrusted host runtime");
    expect(checked).toEqual([expect.stringContaining(".install-")]);
    expect(() => statSync(join(dataDir, "agent-runtimes", "opencode", openCodeRuntime.version,
      process.platform + "-" + process.arch))).toThrow();
  });

  it("checks the complete installation path before a version probe or publication", async () => {
    const { home, install, fetch } = prepare();
    chmodSync(home, 0o707);
    expect(await install()).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a script with an untrusted interpreter before status or login, and installs its own beside it", async () => {
    const { home, bin, install, options } = prepare();
    const interpreter = join(home, "helper");
    const marker = join(home, "ran");
    writeFileSync(interpreter, '#!/bin/sh\ntouch "' + marker + '"\necho ' + openCodeRuntime.version);
    chmodSync(interpreter, 0o777);
    writeFileSync(join(bin, "opencode"), "#!" + interpreter + "\n", { mode: 0o700 });
    expect(await agentCli(["login", "opencode"], options)).toBe(1);
    expect(await agentCli(["status", "opencode"], options)).toBe(1);
    expect(await install()).toBe(0);
    expect(await agentCli(["login", "opencode"], options)).toBe(0);
    expect(readFileSync(join(bin, "opencode"), "utf8")).toBe("#!" + interpreter + "\n");
    expect(() => statSync(marker)).toThrow();
  });

  it("shares the provider login root and version parser with the host session", async () => {
    const { home, bin, options, install } = prepare();
    const data = join(home, "xdg");
    vi.stubEnv("XDG_DATA_HOME", data);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    writeFileSync(join(bin, "opencode"), `#!/bin/sh
      test "$1" = "--version" && { echo "opencode v${openCodeRuntime.version}+build.1"; exit 0; }
      echo "$XDG_DATA_HOME" > "$HOME/used"
    `, { mode: 0o700 });
    expect(await install()).toBe(0);
    expect(await agentCli(["login", "opencode"], options)).toBe(0);
    expect(readFileSync(join(home, "used"), "utf8").trim()).toBe(data);
  });

  it("keeps the installed account runtime ahead of a different profile copy or login-shell PATH", async () => {
    const { home, install, source } = prepare();
    expect(await install()).toBe(0);
    const other = join(home, "other");
    writeFileSync(other, source, { mode: 0o700 });
    for (const managed of [() => other, () => undefined]) {
      const inventory = new HostAgentInventory({ home, searchPath: async () => home, signIn: async () => "configured",
        search: async name => ({ filename: name === "opencode" ? other : null, untrusted: false }), managed });
      await inventory.list();
      expect(inventory.runtime("opencode")?.executable).toBe(join(home, ".zeros-host", "agent-runtimes", "opencode",
        openCodeRuntime.version, process.platform + "-" + process.arch, target!.executablePath));
    }
  });

  it("rejects corrupt bytes and linked host directories before promoting any executable", async () => {
    const { home, fetch, install } = prepare();
    fetch.mockResolvedValueOnce(new Response("different"));
    expect(await install()).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await install()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    const second = harness();
    symlinkSync(home, join(second.options.home, ".zeros-host"));
    expect(await agentCli(["install", "opencode"], second.options)).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

it("tells the sign-in that Cursor's chats use, whether or not the Cursor CLI is there", async () => {
  const { options, lines } = harness(), folder = join(options.home, ".cursor", "sdk"), login = { version: 1, backendUrl: "https://api2.cursor.sh", apiKey: "key_synthetic-test-only", createdAtMs: 1 };
  expect(await agentCli(["status", "cursor"], options)).toBe(0);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "auth.json"), JSON.stringify(login), { mode: 0o600 });
  expect(await agentCli(["status", "cursor"], options)).toBe(0);
  expect(lines).toEqual(["cursor not-configured", "cursor configured"]);
});

it.skipIf(process.platform === "win32")("signs in to the Cursor CLI where there is one, and says where to sign in where there is none", async () => {
  const { options, bin, lines } = harness();
  // Programs are also looked for outside the made-up home. Where this computer has that one, its real sign-in is never started.
  if (!(await searchExecutable("cursor-agent", standardExecutableDirs(options.home, "cursor-agent"))).filename) {
    expect(await agentCli(["login", "cursor"], options)).toBe(1);
    expect(lines.splice(0)).toEqual(["Sign in to Cursor from Zeros."]);
  }
  // The made-up home comes first in the search.
  writeFileSync(join(bin, "cursor-agent"), '#!/bin/sh\necho "$@" > "$HOME/asked"\n', { mode: 0o700 });
  expect(await agentCli(["login", "cursor"], options)).toBe(0);
  expect([lines, readFileSync(join(options.home, "asked"), "utf8").trim()]).toEqual([["This signs in to Cursor CLI only. The Zeros SDK connection is separate."], "login"]);
});

it("reports host prerequisites without installing or starting anything", async () => {
  const { options, lines } = harness();
  expect(await hostDoctor(["--json"], options)).toBe(0);
  expect(JSON.parse(lines[0]!)).toMatchObject({ platform: process.platform, arch: process.arch });
  expect(lines.join("")).not.toContain(options.home);
});

it.skipIf(process.platform === "win32")("lists known binaries without executing them and uses only an interactive, fixed login command", async () => {
  const { options, bin, lines } = harness();
  vi.stubEnv("OPENAI_API_KEY", "ambient");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  writeFileSync(join(bin,"codex"), '#!/bin/sh\ntest -z "$OPENAI_API_KEY" && test "$*" = "login" && test "$PWD" != "$HOME" && echo ok > "$HOME/ran"', {mode:0o700});
  expect(await agentCli(["list","--json"], options)).toBe(0);
  expect(JSON.parse(lines[0]!)).toContainEqual({ provider: "codex", installed: true });
  expect(lines.join("")).not.toContain(options.home);
  for (const args of [["login","constructor"],["login","codex","--help"],["login","../codex"]])
    expect(await agentCli(args,options)).toBe(2);
  expect(await agentCli(["login","codex"],{...options,interactive:false})).not.toBe(0);
  const { existsSync } = await import("node:fs");
  expect(existsSync(join(options.home,"ran"))).toBe(false);
  expect(await agentCli(["login","codex"],options)).toBe(0);
  expect(existsSync(join(options.home,"ran"))).toBe(true);
});

it.skipIf(process.platform === "win32")("leaves the Antigravity install unchanged on version check and login", async () => {
  const { options, bin } = harness();
  writeFileSync(join(bin, "agy"), `#!/bin/sh
    test "$AGY_CLI_DISABLE_AUTO_UPDATE" = true || exit 3
    test "$1" = "--version" && { echo "1.5.23"; exit 0; }
    echo "$*" > "$HOME/argv"
    echo "$DBUS_SESSION_BUS_ADDRESS" > "$HOME/bus"
  `, { mode: 0o700 });
  vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/fixture/own-bus");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const own = join(options.home, ".zeros-host", "antigravity");
  const saved = vi.spyOn(logins, "antigravityLoginStatus").mockResolvedValue("not-configured");
  onTestFinished(() => saved.mockRestore());
  expect(await agentCli(["login", "antigravity"], options)).toBe(0);
  expect(readFileSync(join(options.home, "argv"), "utf8").trim()).toBe(`acp --login --gemini-dir ${own}`);
  // On Linux the sign-in goes into that folder, never into the person's key store.
  expect(readFileSync(join(options.home, "bus"), "utf8").trim()).toBe(process.platform === "linux" ? "unix:path=/nonexistent/zeros" : "");
});

it.skipIf(process.platform === "win32")("never replaces the Antigravity sign-in a Mac shares with the account", async () => {
  const { options, bin, lines } = harness();
  writeFileSync(join(bin, "agy"), '#!/bin/sh\ntest "$1" = "--version" && { echo "1.5.23"; exit 0; }\ntouch "$HOME/ran"', { mode: 0o700 });
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin"), saved = vi.spyOn(logins, "antigravityLoginStatus");
  onTestFinished(() => { platform.mockRestore(); saved.mockRestore(); });
  for (const [status, code, said] of [["configured", 0, "already signed in"], ["unverified", 1, "Sign in with agy."]] as const) {
    saved.mockResolvedValueOnce(status);
    expect(await agentCli(["login", "antigravity"], options)).toBe(code);
    expect(lines.at(-1)).toContain(said);
  }
  expect(existsSync(join(options.home, "ran"))).toBe(false);
});

it.skipIf(process.platform === "win32")("signs in to OpenCode without starting its background service", async () => {
  const { options, bin } = harness();
  writeFileSync(join(bin,"opencode"), '#!/bin/sh\ntest "$1" = "--version" && { echo "opencode v2.4.4"; exit 0; }\necho "$*" > "$HOME/argv"', {mode:0o700});
  expect(await agentCli(["login","opencode"],options)).toBe(0);
  expect(readFileSync(join(options.home,"argv"),"utf8").trim()).toBe("auth login --standalone");
});

it.skipIf(process.platform === "win32")("rejects a shared writable provider and redacts status details", async () => {
  const { options, bin, lines } = harness();
  const file = join(bin,"claude");
  writeFileSync(file,'#!/bin/sh\necho \'{"loggedIn":true,"account":"not for the console"}\'',{mode:0o700});
  expect(await agentCli(["status","claude"],options)).toBe(0);
  expect(lines).toEqual(["claude signed-in"]);
  const { chmodSync } = await import("node:fs");
  chmodSync(file,0o777);
  expect(await agentCli(["status","claude"],options)).not.toBe(0);
});

it("limits Windows Git discovery to local, absolute program and user installation directories", async () => {
  const { windowsGitDirs } = await import("../agent-cli");
  const dirs = windowsGitDirs("D:\\home", {
    ProgramFiles: "C:\\Program Files", ProgramW6432: "C:\\Program Files",
    "ProgramFiles(x86)": "D:\\Program Files (x86)", PATH: "C:\\shared",
  });
  expect(dirs).toContain("C:\\Program Files\\Git\\cmd");
  expect(dirs).toContain("D:\\Program Files (x86)\\Git\\cmd");
  expect(dirs).toContain("D:\\home\\AppData\\Local\\Programs\\Git\\cmd");
  expect(new Set(dirs).size).toBe(dirs.length);
  expect(windowsGitDirs("D:\\home", {
    ProgramFiles: "..\\relative", ProgramW6432: "\\\\server\\share",
    "ProgramFiles(x86)": "C:\\dynamic\\..\\bin", PATH: "C:\\shared",
  })).toEqual(["D:\\home\\AppData\\Local\\Programs\\Git\\cmd"]);
});

it.runIf(process.platform === "win32")("recognizes Git for Windows in Program Files without running it", async () => {
  const { options, lines } = harness();
  const programs = join(options.home, "Program Files");
  const git = join(programs, "Git", "cmd");
  mkdirSync(git, { recursive: true });
  writeFileSync(join(git, "git.exe"), "not executable");
  for (const name of ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"]) vi.stubEnv(name, programs);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  expect(await hostDoctor(["--json"], options)).toBe(0);
  expect(JSON.parse(lines[0]!)).toMatchObject({ git: true });
});

describe.skipIf(process.platform === "win32")("a trusted CLI location", () => {
  /** A CLI in a folder this account owns, its folders and file made under `umask`. */
  function installed(umask: number) {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "trusted-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, "lib", "bin");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "claude");
    writeFileSync(file, "#!/bin/sh\n");
    for (const path of [root, join(root, "lib"), dir]) chmodSync(path, 0o777 & ~umask);
    chmodSync(file, 0o777 & ~umask);
    return file;
  }
  /**
   * Linux group facts for the group the CLI's files got, as the account's
   * primary group alone or with another member. Injected, so it runs on macOS
   * too, where new files take their folder's group (usually the shared `staff`).
   */
  const source = (file: string, members: string): PrivateGroupSource => {
    const gid = statSync(file).gid;
    return {
      platform: "linux", uid: process.getuid!(), gid, user: "ada",
      getent: database => database === "group" ? `ada:x:${gid}:${members}\n` : `ada:x:${process.getuid!()}:${gid}::/home/ada:/bin/sh\n`,
    };
  };

  it("accepts folders made under umask 022", async () => {
    expect(await trustedExecutable(installed(0o022), "claude", () => false)).toBe(true);
  });

  it("accepts group-writable folders under umask 002 when the group is this account's own", async () => {
    const file = installed(0o002);
    const own = source(file, "");
    expect(await trustedExecutable(file, "claude", stat => groupWriteIsPrivate(stat, own))).toBe(true);
    // Other-writable is never accepted.
    chmodSync(file, 0o777);
    expect(await trustedExecutable(file, "claude", stat => groupWriteIsPrivate(stat, own))).toBe(false);
  });

  // macOS only: the folders need the real admin group, as Homebrew leaves them. Run by an admin account.
  it.runIf(process.platform === "darwin")("accepts folders writable by macOS admin, as Homebrew's are, and not by staff", async () => {
    const file = installed(0o002), root = join(file, "..", "..", "..");
    execFileSync("chgrp", ["-R", "staff", root]);
    expect(await trustedExecutable(file, "claude")).toBe(false);
    execFileSync("chgrp", ["-R", "admin", root]);
    expect(await trustedExecutable(file, "claude")).toBe(true);
  });

  it("refuses group-writable folders when the group has another member", async () => {
    const file = installed(0o002);
    expect(await trustedExecutable(file, "claude", stat => groupWriteIsPrivate(stat, source(file, "ada,mallory")))).toBe(false);
  });
});
