import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { RemoteDirectorySchema } from "@zeros/protocol/remote-directory";
import { RemoteMachineEnrollSchema } from "@zeros/protocol/remote-machines";
import { zerosDataDir } from "../../db/paths";
import { claimProfile } from "../../profile-owner";
import { runCliAccount } from "../../../cli-account";
import { accountVault } from "../../../cli-vault";
import { HostNotRunningError } from "../admin-channel";
import { nameForSetup } from "../computer-name";
import { HostControllers } from "../controllers";
import { generateDeviceKey } from "../device-keys";
import { runEnrollment } from "../enrollment-cli";
import { runHostCli } from "../cli";
import { readHostIdentity } from "../host-db";
import { runInternalHost } from "../internal-launch";
import { PAIRING_ENDED } from "../machine-invite";
import { MACHINE_REMOVED } from "../named-room";
import { parseRepositorySource } from "../repository-source";
import { SERVICE_EXIT } from "../service-exit";
import { writeServiceMarker } from "../service-marker";
import { appRuns, runSetup, signerIn, type SetupDeps } from "../setup";
import { checkoutAt, chosenRepository, copyRepository, gitAuthorHere } from "../setup-repository";
import { systemGit } from "../system-git";
import { failed } from "../relay-host";
import { openHostProfile } from "../start";
import { onWindows, posixOnly } from "./profile-fixtures";

const LEASE = "zd-1/0123456789ab", RELAY = "https://relay.example", key = generateDeviceKey().signer.publicKey;
const roomGone = "This host's Relay room expired after a long time offline, or was removed.";
const git = (...args: string[]) => execFileSync(onWindows ? systemGit() : "/usr/bin/git", args, { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "pipe" });

const WHICH = "Which repository should Zeros use here?\nType a folder on this computer, or an address to copy, for example https://github.com/owner/repository.\n";

/** A fresh account on a fresh computer. The sign-in, its keys, the profile, the enrolment and the repositories are the real ones. */
function computer() {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-setup-"))), root = join(home, "zeros-host", "profile"), said: string[] = [], asked: string[] = [], did: string[] = [];
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const account = randomUUID(), machines: { machineId: string; hostId: string; name: string; account: string }[] = [], phrases = new Set<string>();
  const session = { providerSubject: "fixture", email: "tester@example.invalid", sessionId: "synthetic", accessToken: randomUUID(), refreshToken: randomUUID(),
    expiresAt: Date.now() + 300_000, name: null, clientKind: "desktop" as const, authenticationMethod: null };
  const now = { signer: "Our Company (OPC) Limited", person: account as string, silent: false, serving: false, devices: 0, ended: false, missingRooms: 0, signedOut: false, git: true, author: true, relay: 0, alone: false, stays: true, kept: [] as string[], platform: (onWindows ? "win32" : "linux") as NodeJS.Platform, launcher: null as string | null, invited: undefined as string | undefined, app: false, unused: false, agents: [] as string[], signedIn: true, terminals: null as string | null, grants: [] as { fullTerminal?: true; revokedAt?: number; expiresAt?: number }[], sleeps: null as string | null, cwd: home };
  const plane = {
    wait: async () => {}, client: { verifyIssuedSession: async () => session, refresh: async () => ({ status: "terminal" }) },
    send: async (url: string, init: RequestInit) => {
      if (url.endsWith("/v1/me")) return now.signedOut ? Response.json({ error: { code: "session_revoked" } }, { status: 401 }) : Response.json({ user: { id: now.person } });
      if (url.endsWith("/v1/remote-hosts/machines")) {
        const input = RemoteMachineEnrollSchema.parse(JSON.parse(String(init.body)));
        let row = machines.find(machine => machine.hostId === input.hostId);
        if (!row) machines.push(row = { machineId: randomUUID(), hostId: input.hostId, name: input.name, account: now.person });
        return Response.json({ machineId: row.machineId, trust: { sequence: 1, key } }, { status: 201 });
      }
      const asked = machines.find(({ machineId }) => url.endsWith(`/v1/remote-hosts/machines/${machineId}`));
      if (asked) return Response.json({
        machine: { machineId: asked.machineId, kind: "personal", organizationId: null, name: asked.name, hostId: asked.hostId, profileId: randomUUID(), hostKey: key, lastAnsweredAt: null, administer: true, devices: null },
        settings: { trustedPeople: false, offlineHistory: "allowed", maxAgeMs: null }, people: [], organization: null,
      });
      if (url.endsWith("/authorize/device")) {
        now.signedOut = false;
        return Response.json({ device_code: randomUUID(), user_code: "ABCD-EFGH", verification_uri: "https://example.authkit.app/device", interval: 5, expires_in: 300 });
      }
      return Response.json({ fixture: true });
    },
  };
  const signsIn = <T extends { secret?: unknown }>(deps: T) => ({ ...deps, ...plane,
    secret: async () => { const phrase = await (deps.secret as () => Promise<string>)(); phrases.add(phrase); return phrase; } }) as never;
  const deps = (answers: string[]): SetupDeps => ({
    home, launcher: now.launcher, cwd: now.cwd, platform: now.platform, store: onWindows ? {} : { platform: "linux", exists: () => false }, out: line => said.push(line),
    ask: async question => { asked.push(question); const answer = answers.shift(); if (answer === undefined) throw new Error(`Unanswered: ${question}`); return answer; },
    account: (args, given = {}, work, options) => { if (args[0] === "login" && args[1] === "--preview") did.push("login"); return runCliAccount(args, signsIn(given), work, options); },
    enroll: (args, given = {}) => { did.push(args[0]!); return runEnrollment(args, { ...given, account: signsIn(given.account ?? {}) }); },
    init: (args, given) => { did.push("init"); return runInternalHost(args, given); },
    repositories: (args, given) => runHostCli(args, given),
    relay: async (args, given = {}) => {
      did.push("relay");
      expect(args).toEqual(["--relay", RELAY, "--profile", expect.any(String), "--preview", LEASE]);
      if (now.sleeps) given.sleeps!(now.sleeps);
      if (now.ended) { now.ended = false; given.err!(MACHINE_REMOVED); return SERVICE_EXIT.ended; }
      if (now.missingRooms > 0) { now.missingRooms--; given.err!(roomGone); return SERVICE_EXIT.relayRoomGone; }
      if (now.relay) return now.relay;
      if (now.silent) {
        given.err!("Relay connection lost. Retrying.");
        await new Promise(resolve => given.signal!.addEventListener("abort", resolve, { once: true }));
        return 0;
      }
      given.online!();
      expect(given.signal!.aborted).toBe(true);
      return 0;
    },
    service: async (args, { io } = {}) => {
      did.push(args.filter(arg => !isAbsolute(arg)).join(" "));
      const at = args[args.indexOf("--profile") + 1]!;
      if (args[0] === "enable") writeFileSync(join(at, "service.json"), "{}", { mode: 0o600 });
      if (args[0] === "enable" || args[0] === "start") now.serving = true;
      if (args[0] === "status") io!.out("Host service: enabled, not running.");
      return 0;
    },
    invite: async (args, io) => {
      expect(io.everything).toBe(true); now.invited = io.name; did.push("invite"); io.out("{line}");
      if (now.unused) { io.err(PAIRING_ENDED); return 1; }
      now.devices++;
      return 0;
    },
    signer: () => now.signer, app: () => now.app, appMs: 60,
    admin: (async (_root: string, { op }: { op: string }) => {
      if (!now.serving || op !== "status" && op !== "grants.list") throw new HostNotRunningError("/none");
      if (op === "grants.list") return { ok: true, grants: now.grants };
      return { ok: true, status: { services: { relay: true }, controllers: { active: now.devices } } };
    }) as never,
    git: () => now.git, author: async () => now.author, agents: async () => now.agents, signedIn: async () => now.signedIn, terminals: async () => now.terminals, alone: () => now.alone, keep: () => { now.kept = [...did]; return now.stays; }, fromNpm: () => false,
  });
  const run = async (...given: [SetupDeps["store"] | string, ...string[]] | []) => {
    const [first] = given, store = typeof first === "object" ? first : undefined, answers = (store ? given.slice(1) : [...given]) as string[];
    said.length = asked.length = did.length = 0;
    const code = await runSetup(["--relay", RELAY, "--preview", LEASE, "--profile", root], { ...deps(answers), ...(store && { store }) });
    return { code, said: [...said], asked: [...asked], did: [...did], unasked: answers.length };
  };
  const repository = (name: string, origin?: string) => {
    const at = join(home, name);
    git("init", "-q", at);
    git("-C", at, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "first");
    if (origin) git("-C", at, "remote", "add", "origin", origin);
    return at;
  };
  const approved = (at = root) => {
    const profile = openHostProfile({ root: at });
    try { return profile.hostDb.prepare("SELECT r.repository_id AS id, g.project FROM host_repositories r LEFT JOIN host_repository_github g USING (repository_id) ORDER BY 1").all(); } finally { profile.release(); }
  };
  /** The list of people that Zeros signs for this computer, which its host keeps. */
  const listed = () => {
    const profile = openHostProfile({ root }), { hostDb } = profile, { hostId, profileId } = readHostIdentity(hostDb)!, owner = { accountId: account, name: "Tester", role: "owner" as const };
    try {
      hostDb.prepare("UPDATE host_directory SET revision = 1, document = ?").run(JSON.stringify(RemoteDirectorySchema.parse({
        format: 1, audience: { hostId, profileId, hostKey: key }, revision: 1, nonce: randomBytes(32).toString("base64url"), issuedAt: 1, maxAgeMs: null,
        machine: { machineId: machines[0]!.machineId, kind: "personal", ownerId: account, trustedPeople: false, offlineHistory: "allowed" }, projects: [],
        members: [{ ...owner, trusted: false, fullTerminal: false, git: null, devices: [], projects: [] }],
      })));
    } finally { profile.release(); }
  };
  return { home, root, now, machines, phrases, deps, run, repository, approved, listed };
}

describe("the copy of a repository", () => {
  it("copies all of a repository or nothing, and never into a folder that is there", async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-setup-"))), parent = join(home, "zeros");
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const source = parseRepositorySource("https://example.invalid/acme/web.git")!;
    const clone = (whole: boolean) => async (args: string[]) => {
      expect(args.slice(0, -1)).toEqual(["clone", "--origin", "origin", "--", source.url]);
      mkdirSync(args.at(-1)!);
      writeFileSync(join(args.at(-1)!, "a"), "new");
      return whole;
    };
    expect(await copyRepository(source, parent, clone(false))).toBeNull();
    expect(readdirSync(parent)).toEqual([]);
    expect(await copyRepository(source, parent, clone(true))).toEqual({ folder: join(parent, "web") });
    writeFileSync(join(parent, "web", "a"), "mine");
    expect(await copyRepository(source, parent, clone(true))).toEqual({ taken: join(parent, "web") });
    // One that somebody makes while it copies.
    rmSync(join(parent, "web"), { recursive: true });
    expect(await copyRepository(source, parent, async args => { mkdirSync(join(parent, "web")); return clone(true)(args); })).toEqual({ taken: join(parent, "web") });
    expect([readdirSync(parent), readdirSync(join(parent, "web"))]).toEqual([["web"], []]);
  });

  it("is a whole checkout with this account's own Git", async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-setup-"))), from = join(home, "from"), parent = join(home, "zeros");
    onTestFinished(() => rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
    git("init", "-q", from);
    writeFileSync(join(from, "a"), "new");
    git("-C", from, "add", "a");
    git("-C", from, "-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-qm", "a");
    const source = parseRepositorySource("https://example.invalid/acme/web.git")!;
    const copied = await copyRepository(source, parent, async args => { git(...args.slice(0, -2), from, args.at(-1)!); return true; });
    expect(copied).toEqual({ folder: join(parent, "web") });
    expect([readdirSync(parent), readdirSync(join(parent, "web")), checkoutAt(join(parent, "web"))]).toEqual([["web"], [".git", "a"], join(parent, "web")]);
  });
});

describe("zeros setup", () => {
  it("takes a fresh computer to a connected device, and asks for no phrase", async () => {
    const world = computer(), folder = world.repository("web", "https://github.com/acme/web.git");
    const first = await world.run("", folder, "", "");
    expect(first).toMatchObject({ code: 0, unasked: 0, did: ["init", "login", "enroll", "relay", "enable --profile --relay https://relay.example --terminal", "invite"] });
    expect(first.asked).toEqual([
      expect.stringMatching(/^What should this computer be called\? \[.+\] $/), WHICH,
      "Pushes and pull requests go to acme/web on GitHub? [Y/n] ", "Another repository? A folder, an address to copy into ~/zeros, or Enter for none: ",
    ]);
    expect(first.said).toContainEqual(expect.stringContaining("example.authkit.app/device"));
    // The line is long. What somebody needs to know about it stands below it, where they look while they wait.
    expect(first.said.filter(line => !line.startsWith("Worth knowing")).slice(-4)).toEqual([expect.stringMatching(/Settings › Machines and press Add beside .+\. Or press Add machine and paste this line:$/), "{line}",
      "It works once, for ten minutes. Too late, or the window is closed? Run zeros setup again to get a new one.", "Done."]);
    expect(world.approved()).toEqual([{ id: "web", project: "acme/web" }]);
    expect(world.machines).toHaveLength(1);
    expect(world.machines[0]!.name).toBe(nameForSetup("linux"));
    // The phrases exist only while it runs, and it says none.
    expect(world.phrases.size).toBeGreaterThan(0);
    for (const phrase of world.phrases) { expect(phrase.length).toBeGreaterThan(40); expect([...first.said, ...first.asked].join("\n")).not.toContain(phrase); }

    const again = await world.run("", "n");
    expect(again).toMatchObject({ code: 0, unasked: 0, did: [] });
    expect(again.asked.at(-1)).toBe("Connect another device? [y/N] ");
    expect(world.machines).toHaveLength(1);
  });

  it("needs no line for the Zeros app on the same Mac, which adds the computer by itself", async () => {
    const world = computer(), folder = world.repository("web"), said: string[] = [];
    Object.assign(world.now, { platform: "darwin", app: true });
    const waits = { ...world.deps(["Studio", folder, "", ""]), appMs: 20_000, out: (line: string) => { said.push(line); if (line.startsWith("Waiting for")) setTimeout(() => { world.now.devices = 1; }, 20); } };
    expect(await runSetup(["--relay", RELAY, "--preview", LEASE, "--profile", world.root], waits)).toBe(0);
    expect(said.slice(-3)).toEqual(["Waiting for the Zeros app on this Mac…", "The Zeros app on this Mac has it already.", "Done."]);
    // Somebody who wants another device gets the line for it.
    expect(await world.run("", "y")).toMatchObject({ code: 0, did: ["invite"], asked: [expect.anything(), "Connect another device? [y/N] "] });
  });

  it("goes on with the line when the app doesn't come, and looks for one only on a Mac where it runs", async () => {
    const mac = computer(), folder = mac.repository("web");
    Object.assign(mac.now, { platform: "darwin", app: true });
    const first = await mac.run("Studio", folder, "");
    expect(first).toMatchObject({ code: 0, did: expect.arrayContaining(["invite"]), said: expect.arrayContaining(["Waiting for the Zeros app on this Mac…"]) });
    for (const other of [{ platform: "darwin", app: false }, { platform: "linux", app: true }] as const) {
      const world = computer();
      Object.assign(world.now, other);
      expect((await world.run("Studio", world.repository("web"), "")).said.filter(line => line.startsWith("Waiting"))).toEqual([]);
    }
  }, onWindows ? 180_000 : undefined);

  it("asks to run setup again after removal during the invitation", async () => {
    const world = computer(), folder = world.repository("web"), said: string[] = [];
    const invite: SetupDeps["invite"] = async (_, io) => {
      io.err("This computer was removed from your Zeros account.");
      return SERVICE_EXIT.ended;
    };
    expect(await runSetup(["--relay", RELAY, "--preview", LEASE, "--profile", world.root], {
      ...world.deps(["Studio", folder, ""]), invite, out: line => said.push(line),
    })).toBe(1);
    expect(said.slice(-2)).toEqual(["This computer was removed from your Zeros account.", "Run zeros setup again to go on."]);
  }, onWindows ? 180_000 : undefined);

  posixOnly("is done when nobody used the line but a device came another way, and not finished without any", async () => {
    const world = computer(), folder = world.repository("web");
    world.now.unused = true;
    const none = await world.run("Studio", folder, "");
    expect(PAIRING_ENDED).toBe("No device was connected. The ten minutes were over, or it was stopped.");
    expect([none.code, none.said.slice(-2)]).toEqual([1, [PAIRING_ENDED, "Not finished. Run zeros setup again to go on."]]);
    const invite: SetupDeps["invite"] = async (_, io) => { io.out("{line}"); world.now.devices = 1; io.err(PAIRING_ENDED); return 1; }, said: string[] = [];
    expect(await runSetup(["--relay", RELAY, "--preview", LEASE, "--profile", world.root], { ...world.deps([""]), invite, out: line => said.push(line) })).toBe(0);
    expect(said).not.toContain(PAIRING_ENDED);
    expect(said.slice(-2)).toEqual(["Nobody used the line, but a device is connected already. For another one, run zeros setup again.", "Done."]);
    // Another reason stays one.
    const refused: SetupDeps["invite"] = async (_, io) => { io.err("Pairing refused. Check the code and try again."); return 1; };
    expect(await runSetup(["--relay", RELAY, "--preview", LEASE, "--profile", world.root], { ...world.deps(["", "y"]), invite: refused, out: line => said.push(line) })).toBe(1);
  });

  it.each([["alpha", "alpha"], ["production", "stable"]] as const)("knows whether the app of %s runs by the folder that the app itself holds", (place, channel) => {
    const home = mkdtempSync(join(tmpdir(), "zeros-app-"));
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, home);
    for (const name of ["APPDATA", "XDG_DATA_HOME", "ZEROS_DATA_DIR", "ZEROS_DEV", "ZEROS_INSTANCE", "ZEROS_RUNTIME_MODE"]) vi.stubEnv(name, undefined);
    vi.stubEnv("ZEROS_CHANNEL", channel);
    const held = zerosDataDir(), other = place === "alpha" ? "production" : "alpha";
    expect(held.startsWith(home)).toBe(true); expect(appRuns(place)).toBe(false);
    const app = claimProfile(held, "sidecar");
    // Setup is a program of its own, and keeps its host's data elsewhere.
    vi.stubEnv("ZEROS_CHANNEL", undefined); vi.stubEnv("ZEROS_DATA_DIR", join(home, "host"));
    try { expect([appRuns(place), appRuns(other)]).toEqual([true, false]); } finally { app.release(); }
    expect(appRuns(place)).toBe(false);
  });

  it("goes on where it stopped, whatever step that was, and never makes a second computer", async () => {
    const world = computer(), folder = world.repository("web");
    // Ctrl-C at the first question: the profile and the sign-in are there by then.
    expect(await world.run()).toMatchObject({ code: 1, did: ["init", "login"] });
    world.now.relay = 1;
    expect(await world.run("Studio", folder, "")).toMatchObject({ code: 1, did: ["enroll", "relay"], said: expect.arrayContaining(["Not finished. Run zeros setup again to go on."]) });
    world.now.relay = 0;
    expect(await world.run("")).toMatchObject({ code: 0, did: ["relay", expect.stringContaining("enable"), "invite"] });
    expect(world.machines).toMatchObject([{ name: "Studio" }]);
    expect(world.now.invited).toBe("Studio");
    // Only the service stopped.
    world.now.serving = false;
    expect(await world.run("", "")).toMatchObject({ code: 0, did: ["relay", "start --profile"] });
  });

  it("signs in again once a sign-in has ended, and keeps the computer", async () => {
    const world = computer();
    await world.run("Studio", world.repository("web"), "");
    world.now.signedOut = true;
    expect(await world.run()).toMatchObject({ code: 1 });
    expect(world.machines).toHaveLength(1);
  });

  it("adds a removed computer again, whether its service or its next start heard of it", async () => {
    const world = computer();
    await world.run("Studio", world.repository("web"), "");
    const profile = openHostProfile({ root: world.root });
    writeServiceMarker(world.root, readHostIdentity(profile.hostDb)!.profileId, SERVICE_EXIT.ended);
    profile.release();
    Object.assign(world.now, { serving: false, devices: 0 });
    world.machines.length = 0;
    expect(await world.run("Studio", "")).toMatchObject({ code: 0, did: ["release", "enroll", "relay", "start --profile", "invite"] });
    expect(world.machines).toHaveLength(1);
    expect(world.approved()).toEqual([{ id: "web", project: null }]);
    rmSync(join(world.root, "service.json"));
    Object.assign(world.now, { serving: false, ended: true });
    expect(await world.run("", "Studio", "")).toMatchObject({ code: 0, did: ["relay", "release", "enroll", "relay", expect.stringContaining("enable")] });
  });

  it("adds a removed computer and registers its missing room in one setup, leaving the old pairing revoked", async () => {
    const world = computer();
    expect((await world.run("Studio", world.repository("web"), "")).code).toBe(0);
    const controllers = <T>(read: (devices: HostControllers) => T) => {
      const profile = openHostProfile({ root: world.root });
      try { return read(new HostControllers(profile.hostDb, readHostIdentity(profile.hostDb)!)); }
      finally { profile.release(); }
    };
    const { controllerId } = controllers(devices => devices.register({ deviceKey: generateDeviceKey().signer.publicKey, displayName: "Laptop", repositories: { web: ["read"] } }));
    expect(controllers(devices => devices.grant(controllerId))).toBeDefined();
    world.machines.length = 0;
    Object.assign(world.now, { serving: false, devices: 0, ended: true, missingRooms: 1 });
    const result = await world.run("", "Studio");
    expect(result).toMatchObject({ code: 0, unasked: 0, did: ["relay", "release", "enroll", "relay", "relay", "start --profile", "invite"] });
    expect(result.said).toContain("This computer was removed in Zeros. It is added again.");
    expect(result.said).not.toContain(MACHINE_REMOVED);
    expect(result.said).not.toContain(roomGone);
    expect(result.said).toContain("Done.");
    expect(controllers(devices => devices.grant(controllerId))).toBeUndefined();
  });

  it("reports a missing room only if the one fresh start also fails", async () => {
    const world = computer();
    world.now.missingRooms = 2;
    const result = await world.run("Studio", world.repository("web"), "");
    expect(result).toMatchObject({ code: 1, did: ["init", "login", "enroll", "relay", "relay"] });
    expect(result.said.filter(line => line === "Connecting this computer to Zeros…")).toHaveLength(1);
    expect(result.said.filter(line => line === roomGone)).toHaveLength(1);
    expect(result.said.slice(-2)).toEqual([roomGone, "Not finished. Run zeros setup again to go on."]);
  });

  it("says plainly what helps when the key is lost, and changes nothing without a yes", async () => {
    const world = computer(), folder = world.repository("web", "https://github.com/acme/web");
    await world.run("Studio", folder, "", "");
    Object.assign(world.now, { serving: false, devices: 0 });
    rmSync(join(world.root, "unlock-key"));
    const no = await world.run("");
    expect(no).toMatchObject({ code: 1, did: [], asked: ["Add it again? [y/N] "] });
    expect(no.said).toEqual(["This computer lost its key, so your devices can't reach it. Your repositories and the files of its workspaces stay. " +
      "Remove it in Zeros under Settings › Machines, then go on here to add it again.", "Nothing was changed."]);
    expect(await world.run("y", "Studio", "")).toMatchObject({ code: 0, unasked: 0, did: ["disable --profile", "init", "enroll", "relay", expect.stringContaining("enable"), "invite"] });
    expect(world.machines).toHaveLength(2);
    expect(world.approved(`${world.root}-2`)).toEqual([{ id: "web", project: "acme/web" }]);
    expect(existsSync(world.root) && existsSync(folder)).toBe(true);
    // From now on that one is this computer.
    expect(await world.run("", "")).toMatchObject({ code: 0, did: [] });
  });

  posixOnly("never takes a key store that isn't ready for a lost key", async () => {
    const world = computer();
    let ready = true;
    const store = { platform: "linux" as const, exists: () => ready, run: (_: string, args: readonly string[], input: Buffer) =>
      ({ status: 0, stdout: args.includes("encrypt") ? Buffer.from(input.toString("base64")) : Buffer.from(input.toString(), "base64") }) };
    await world.run(store, "Studio", world.repository("web"), "");
    Object.assign(world.now, { serving: false });
    ready = false;
    const locked = await world.run(store, "y");
    expect(locked).toMatchObject({ code: 1, did: [], asked: [] });
    expect(locked.said.at(-1)).toMatch(/Run zeros setup again to go on\.$/);
    ready = true;
    expect(await world.run(store, "", "")).toMatchObject({ code: 0, did: ["relay", "start --profile"] });
    expect(world.machines).toHaveLength(1);
  });

  posixOnly("goes as far as it can without Git, and says what is missing at the end", async () => {
    const world = computer();
    world.now.git = false;
    const without = await world.run("Studio");
    expect(without).toMatchObject({ code: 1, did: ["init", "login", "enroll", "relay", expect.stringContaining("enable")] });
    expect(without.said.slice(-2)).toEqual(["This computer stays connected after you sign out.", "Not finished: Git is missing. Install it from your system's packages, then run zeros setup again."]);
    world.now.git = true;
    expect(await world.run(world.repository("web"), "")).toMatchObject({ code: 0, did: ["invite"] });
  });

  it("says on Windows how to get Git, and when the computer is connected", async () => {
    const world = computer(), signedIn = "Worth knowing:\n  This computer is connected while you are signed in to Windows. Locking the screen is fine.";
    Object.assign(world.now, { git: false, platform: "win32" });
    expect((await world.run("Studio")).said.slice(-2)).toEqual(["Not finished: Git is missing. Run winget install --id Git.Git --exact, then run zeros setup again.", signedIn]);
    world.now.git = true;
    expect((await world.run(world.repository("web"), "")).said.slice(-2)).toEqual(["Done.", signedIn]);
    // Whoever sets it up sits before that computer now, and the app can't sign an agent in there yet.
    world.now.signedIn = false;
    expect((await world.run("", "")).said.at(-1)).toBe(`${signedIn}\n  No agent is signed in here yet. For Claude: zeros agents install claude, then zeros agents login claude`);
    world.now.agents = ["claude"];
    expect((await world.run("", "")).said.at(-1)).toBe(`${signedIn}\n  No agent is signed in here yet. For Claude: zeros agents login claude`);
    world.now.platform = "linux";
    expect((await world.run("", "")).said.join("\n")).not.toContain("No agent is signed in");
  });

  posixOnly("says how to name commits when this account's Git has no name, and only where Git is", async () => {
    const world = computer(), line = 'Your commits have no name yet. Connect GitHub in Zeros, or run: git config --global user.name "Your name"; git config --global user.email "you@example.com"';
    world.now.author = false;
    const unnamed = await world.run("Studio", world.repository("web"), "");
    expect(unnamed).toMatchObject({ code: 0, unasked: 0 });
    // It is finished, and this is only good to know.
    expect(unnamed.said.slice(-2)).toEqual(["Done.", `Worth knowing:\n  ${line}`]);
    world.now.author = true;
    expect((await world.run("", "")).said.join("\n")).not.toContain("Your commits have no name");
    Object.assign(world.now, { git: false, author: false });
    const { said } = await world.run("");
    expect(said.at(-1)).toMatch(/^Not finished: Git is missing\./);
    expect(said.join("\n")).not.toContain("Your commits have no name");
  });

  it("counts this account's Git as naming commits only with both its name and its email", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "zeros-setup-author-")));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const config = (lines: string) => writeFileSync(join(home, ".gitconfig"), `[user]\n${lines}`);
    config("");
    expect(await gitAuthorHere(home)).toBe(false);
    config("\tname = Ada\n");
    expect(await gitAuthorHere(home)).toBe(false);
    config("\temail = ada@example.invalid\n");
    expect(await gitAuthorHere(home)).toBe(false);
    config("\tname = Ada\n\temail = ada@example.invalid\n");
    expect(await gitAuthorHere(home)).toBe(true);
  });

  it("says so when the connection doesn't come about, and ends at once with Ctrl-C", async () => {
    const world = computer(), folder = world.repository("web");
    world.now.silent = true;
    const given = (...answers: string[]) => ({ ...world.deps(answers), connectingMs: 50 }), args = ["--relay", RELAY, "--preview", LEASE, "--profile", world.root], said: string[] = [];
    expect(await runSetup(args, { ...given("Studio", folder, ""), out: line => said.push(line) })).toBe(1);
    expect(said.slice(-4)).toEqual(["Connecting this computer to Zeros…", "Relay connection lost. Retrying.", expect.stringMatching(/^It didn't connect within a minute\./), "Not finished. Run zeros setup again to go on."]);
    said.length = 0;
    const waiting = runSetup(args, { ...given(""), connectingMs: 60_000, out: line => { said.push(line); if (line.startsWith("Connecting")) setTimeout(() => process.emit("SIGINT"), 20); } });
    expect(await waiting).toBe(1);
    expect(said.at(-1)).toBe("Stopped. Run zeros setup again to go on.");
    world.now.silent = false;
    expect(await world.run("")).toMatchObject({ code: 0, did: ["relay", expect.stringContaining("enable"), "invite"] });
  });

  it("doesn't offer a computer of another Zeros account to the one that is signed in", async () => {
    const world = computer();
    await world.run("Studio", world.repository("web"), "");
    world.now.serving = false;
    world.listed();
    const signOut = () => { const held = accountVault(world.home, LEASE.replace("/", "-")); try { held.remove(); } finally { held.release(); } };
    signOut();
    world.now.person = randomUUID();
    const other = await world.run();
    expect(other).toMatchObject({ code: 1, did: ["login"], asked: [] });
    expect(other.said.at(-1)).toMatch(/^This computer was added with another Zeros account\./);
    signOut();
    world.now.person = world.machines[0]!.account;
    expect(await world.run("", "")).toMatchObject({ code: 0, did: ["login", "relay", "start --profile"] });
  });

  it("gives the same reason when already the first request goes nowhere", async () => {
    const blocked = createServer(client => { client.on("error", () => {}); }), said: string[] = [];
    blocked.listen(0, "127.0.0.1");
    await once(blocked, "listening");
    const { port } = blocked.address() as AddressInfo, at = `http://127.0.0.1:${port}`;
    onTestFinished(() => { blocked.close(); });
    const reason = async (signal?: AbortSignal) => failed(await fetch(at, { signal }).then(() => null, error => error), line => said.push(line), "Relay host unavailable.");
    expect(await reason(AbortSignal.timeout(50))).toBe(SERVICE_EXIT.retryLater);
    blocked.close();
    expect(await reason()).toBe(SERVICE_EXIT.retryLater);
    expect(said).toEqual(Array(2).fill("It didn't connect. This network may block it, or Zeros can't take the connection right now."));
    expect(failed(new TypeError("x is undefined"), line => said.push(line), "Relay host unavailable.")).toBe(SERVICE_EXIT.failed);
    expect(said.at(-1)).toBe("Relay host unavailable.");
  });

  it("asks again with an example where a name is neither a folder nor an address", async () => {
    const world = computer(), folder = world.repository("web");
    const { said, asked } = await world.run("Studio", "zeros-alpha-trial", "https://me:planted@github.com/acme/web", folder, "");
    expect(said.filter(line => line === "Give a folder on this computer or an address, for example https://github.com/owner/repository.")).toHaveLength(2);
    expect([asked[1], asked[2], said.join("\n").includes("planted")]).toEqual([asked[3], asked[3], false]);
  });

  it("offers no home folder that is under Git, since this computer's own folder is in it", async () => {
    const world = computer(), folder = world.repository("web");
    git("init", "-q", world.home);
    const { asked } = await world.run("Studio", folder, "");
    expect(asked[1]).toBe(WHICH);
  });

  const other = "zeros-repositories";
  it.each<[string, (home: string) => unknown, string]>([
    ["nothing", () => {}, "zeros"],
    ["a folder", home => mkdirSync(join(home, "zeros")), "zeros"],
    ["another repository", home => git("init", "-q", join(home, "zeros")), other],
    ["one without files", home => git("init", "-q", "--bare", join(home, "zeros")), other],
    ["a link into one", home => { git("init", "-q", join(home, "app")); mkdirSync(join(home, "app", "sub")); symlinkSync(join(home, "app", "sub"), join(home, "zeros")); }, other],
    ["a file", home => writeFileSync(join(home, "zeros"), ""), other],
    ["a link to nothing", home => symlinkSync(join(home, "gone"), join(home, "zeros")), other],
    // A home that is a repository itself has no folder outside of it.
    ["a home that is a repository", home => git("init", "-q", home), "zeros"],
  ])("copies only into a folder of its own, and names it as it copies, with %s there", async (_, there, name) => {
    const world = computer(), into: string[] = [];
    there(world.home);
    const answers = ["Studio", "https://github.com/acme/web", "", ""], deps = world.deps(answers), asked: string[] = [], said: string[] = [];
    expect(await runSetup(["--relay", RELAY, "--preview", LEASE, "--profile", world.root], { ...deps, out: line => said.push(line), ask: question => { asked.push(question); return deps.ask!(question); },
      copy: async (_, parent) => { expect(said.at(-1)).toBe(`Copying https://github.com/acme/web into ${parent}…`); into.push(parent); return { folder: world.repository(`copied-${name}`) }; } })).toBe(0);
    expect([into, asked[1]]).toEqual([[join(world.home, name)], WHICH]);
  });

  it("knows a folder from an address, and takes no address with a password in it", () => {
    const world = computer(), folder = world.repository("web");
    mkdirSync(join(folder, "src"));
    for (const typed of [folder, "web", "~/web", " web/src "]) expect(chosenRepository(typed, world.home, world.home)).toEqual({ kind: "folder", folder });
    expect(chosenRepository("https://github.com/acme/web", world.home, world.home)).toMatchObject({ kind: "copy" });
    expect(chosenRepository("git@github.com:acme/web.git", world.home, world.home)).toMatchObject({ kind: "copy" });
    for (const typed of ["", "nowhere", "https://me:secret@github.com/acme/web", "file:///etc"]) expect(chosenRepository(typed, world.home, world.home)).toEqual({ kind: "neither" });
  });

  posixOnly("ends with how to call it the next day", async () => {
    const world = computer(), install = join(world.home, ".local-zeros-alpha", "install"), bin = join(world.home, ".local", "bin");
    mkdirSync(install, { recursive: true });
    writeFileSync(join(install, "zeros"), "");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.stubEnv("PATH", `/usr/bin:/bin:${bin}`);
    world.now.launcher = join(install, "zeros");
    expect((await world.run("", world.repository("web"), "")).said.slice(-2)).toEqual(["Done.", "To use it again: ~/.local-zeros-alpha/install/zeros"]);
    mkdirSync(bin, { recursive: true });
    expect((await world.run("", "")).said.slice(-2)).toEqual(["Done.", "From now on you can type zeros."]);
    expect((await world.run("", "")).said.slice(-1)).toEqual(["Done."]);
    expect((await world.run("", "")).said.join()).not.toMatch(/From now on|To use it/);
  });

  it("says on a Mac with the Zeros app that it goes on, and where this computer stands in it", async () => {
    vi.resetModules();
    vi.stubGlobal("__ZEROS_CLI_PLACE__", { place: "alpha", title: "Zeros Alpha" });
    onTestFinished(() => { vi.unstubAllGlobals(); vi.resetModules(); });
    const { runSetup: released } = await import("../setup"), beside = "The Zeros app on this Mac goes on as before. This computer then also stands there, under Settings › Machines.";
    for (const app of [true, false]) {
      const world = computer(), said: string[] = [];
      if (app) mkdirSync(join(world.home, ".zeros-alpha"));
      const init = async () => { throw new Error("far enough"); };
      expect(await released(["--relay", RELAY, "--preview", "alpha", "--profile", world.root], { ...world.deps([]), out: line => said.push(line), platform: "darwin", init })).toBe(1);
      expect(said.includes(beside)).toBe(app);
    }
  });

  it("reads whose software it is from what macOS says about its own program", () => {
    const said = (name: string) => `Executable=/x/node\nIdentifier=build.zeros.host\nAuthority=${name}\nAuthority=Developer ID Certification Authority\nAuthority=Apple Root CA\n`;
    expect(["Developer ID Application: Our Company (OPC) Limited (ABCDE12345)", "Developer ID Application: Node.js Foundation (HX7739G8FX)", "Self-made"].map(name => signerIn(said(name)))).toEqual(["Our Company (OPC) Limited", "Node.js Foundation", "Self-made"]);
    expect(signerIn("/x/node: code object is not signed at all\n")).toBeNull();
  });

  it("says on a Mac whose software macOS names, once it is registered and not at a later start", async () => {
    const world = computer(), sentence = expect.stringMatching(/software from "Our Company \(OPC\) Limited" can run in the background\. That is Zeros\./);
    world.now.platform = "darwin";
    const first = await world.run("Studio", world.repository("web"), "");
    expect(first).toMatchObject({ code: 0, said: expect.arrayContaining([sentence]) });
    world.now.serving = false;
    const later = await world.run("", "");
    expect(later).toMatchObject({ code: 0, did: ["relay", "start --profile"] });
    expect(later.said).not.toEqual(expect.arrayContaining([sentence]));
    // Nor on Linux.
    expect((await computer().run("Studio", world.repository("other"), "")).said).not.toEqual(expect.arrayContaining([sentence]));
  });

  posixOnly("keeps a Linux computer connected after its person signs out, before the service is there, or says what does", async () => {
    const world = computer(), line = "This computer stays connected after you sign out.";
    world.now.stays = false;
    const refused = await world.run("Studio", world.repository("web"), "");
    expect(refused).toMatchObject({ code: 0, unasked: 0 });
    // Before anything of the service: whoever has no session of their own gets a user manager by it.
    expect(world.now.kept).toEqual(["init", "login", "enroll"]);
    expect(refused.said).not.toContain(line);
    expect(refused.said.join("\n")).toMatch(/\nDone\.\nWorth knowing:\n {2}To stay connected after you sign out, and after a restart: sudo loginctl enable-linger \S+$/);
    // The same for one that was set up before it did this.
    world.now.stays = true;
    const { said } = await world.run("", "");
    expect(said).toContain(line);
    expect(said.join("\n")).not.toMatch(/Worth knowing|linger/);
    // A Mac has no such end.
    Object.assign(world.now, { platform: "darwin", stays: false });
    expect(await world.run("", "")).toMatchObject({ did: [], said: expect.not.arrayContaining([line]) });
  });

  posixOnly("runs on a Linux without systemd, says what it can't do there, and starts it again after a restart", async () => {
    const world = computer(), line = "Zeros runs now, but it can't start by itself on this computer. After a restart or sleep, run zeros setup again.";
    world.now.alone = true;
    const first = await world.run("Studio", world.repository("web"), "");
    expect(first).toMatchObject({ code: 0, did: ["init", "login", "enroll", "relay", expect.stringContaining("enable"), "invite"], said: expect.arrayContaining([line]) });
    expect(first.said.join("\n")).toMatch(/Updates don't come by themselves here\. To get them: curl -fsSL \S+\/install\.sh \| sh$/);
    expect(readFileSync("install.sh", "utf8")).toContain(first.said.join("\n").match(/curl .* \| sh/)![0]);
    world.now.serving = false;
    expect(await world.run("", "")).toMatchObject({ code: 0, did: ["relay", "start --profile"], said: expect.arrayContaining([line]) });
  });

  it("takes Enter for the repository that it is started in, and says so", async () => {
    const world = computer();
    world.now.cwd = world.repository("web");
    const { code, asked } = await world.run("Studio", "", "");
    expect([code, asked[1], world.approved()]).toEqual([0, `${WHICH}Press Enter for ${world.now.cwd}: `, [{ id: "web", project: null }]]);
  });

  posixOnly("says how this computer keeps its key, and whose it becomes", async () => {
    const { said } = await computer().run("Studio");
    expect(said[0]).toBe("Zeros keeps this computer's key in a file. Whoever can read your files, or a backup of them, can use it.");
    expect(said).toContain("This computer is added to your own account.");
  });

  it("says once that this computer may sleep, also when its host starts again in between", async () => {
    const world = computer(), line = "Zeros can't keep this computer awake. While it sleeps, you can't reach it.";
    await world.run("Studio", world.repository("web"), "");
    Object.assign(world.now, { serving: false, ended: true, missingRooms: 1, sleeps: line });
    const again = await world.run("", "Studio", "n");
    expect(again).toMatchObject({ code: 0, did: ["relay", "release", "enroll", "relay", "relay", "start --profile"] });
    expect(again.said.filter(said => said === line)).toHaveLength(1);
  });

  const full = { fullTerminal: true as const }, missing = "To get it, run both lines:\nsudo one\nsudo two\nChats work already.";
  posixOnly.each([
    ["nobody is connected", [], true],
    ["every device has the full terminal", [full, { revokedAt: 1 }, { expiresAt: 1 }], false],
    ["one device doesn't have it", [full, {}], true],
  ] as const)("names what the limited terminal is missing when %s: %#", async (_, grants, named) => {
    const world = computer();
    Object.assign(world.now, { terminals: missing, grants });
    const text = (await world.run("Studio", world.repository("web"), "")).said.at(-1)!;
    expect(text).toBe(named ? "Worth knowing:\n  To get it, run both lines:\n  sudo one\n  sudo two\n  Chats work already." : "Done.");
  });

  it("wants its two places, and a terminal", async () => {
    const said: string[] = [], out = (line: string) => { said.push(line); };
    for (const args of [[], ["--relay", RELAY], ["--relay", RELAY, "--preview", LEASE], ["--relay", RELAY, "--preview", LEASE, "--profile", "p"], ["now"]]) expect(await runSetup(args, { out })).toBe(2);
    expect(said.every(line => line.startsWith("Usage: zeros setup "))).toBe(true);
  });
});
