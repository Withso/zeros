// Another computer with its own made-up home, reached over a local Relay from
// this process, on Linux, macOS and Windows. It needs no account and no
// database, and never looks at this person's own computer, agents or sign-ins.
import { execFileSync, fork, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { expect, onTestFinished } from "vitest";
import { randomToken } from "@zeros/protocol/relay/credentials";
import { bundle, config } from "../../../../../../apps/relay/test/staging-worker";
import { provision, rehearsal } from "../../../../../../apps/relay/test/staging-run";
import { localRuntime } from "../../../../../../apps/relay/test/workerd";
import { generateDeviceKey } from "../../../../src/engine/host/device-keys";
import { RelayChildLink } from "../../../../src/engine/transport/relay-child";
import { RemoteHostController } from "../../controller";
import { DevControllerRelay } from "../../controller-relay";
import { controllerResources } from "../../direct-controller";
import { hostLaunchKeys } from "../../host-launch-keys";
import { registerDevRoom, RelayConnector } from "../../relay-connector";
import { RemoteHostsService, type RemoteHostsEvent } from "../../service";
import { fixtureSealing } from "../controller-fixtures";
import { installOpenCode } from "../installed-opencode";
import { offlineOpenCode } from "../scripted-opencode-model";
import { portablePeer } from "./portable-peer";
import { listRealProfile, newInRealProfile } from "./real-profile";

export type RealAgent = "claude" | "codex" | "opencode" | "cursor";
export type Keys = Partial<Record<"claude" | "codex" | "cursor", string>>;
export const MODELS = { claude: "claude-haiku-5-5", codex: "gpt-5.6-luna", opencode: "localtest/qwenlocal", cursor: "auto" } as const;
/** What a new file starts with in Cursor's checkout, by its `AGENTS.md`. */
export const RULE = "rule-7d1f";
const windows = process.platform === "win32", exe = (name: string) => windows ? `${name}.exe` : name;
const EVERYTHING = ["read", "edit", "create-workspace", "terminal", "commit-local", "run-agent"];

export function* filesIn(path: string): Generator<string> {
  let info; try { info = statSync(path); } catch { return; }
  if (info.isFile()) yield path;
  if (info.isDirectory()) for (const name of readdirSync(path)) yield* filesIn(join(path, name));
}

/** As a file can hold a text: plain, as Windows PowerShell writes a log, and inside a longer Base64 text wherever it starts. */
export const forms = (text: string) => [Buffer.from(text), Buffer.from(text, "utf16le"),
  ...[0, 1, 2].map(at => Buffer.from(Buffer.from("\0".repeat(at) + text).toString("base64").slice(at && at + 1, -4)))];

/** The agents exactly as this checkout ships them, from its own installed packages. */
function shipped(name: "claude" | "codex") {
  const from = createRequire(resolve("package.json")), arch = `${process.platform}-${process.arch}`;
  if (name === "claude") return dirname(createRequire(from.resolve("@anthropic-ai/claude-agent-sdk")).resolve(`@anthropic-ai/claude-agent-sdk-${arch}/package.json`));
  const vendor = join(dirname(createRequire(from.resolve("@openai/codex/package.json")).resolve(`@openai/codex-${arch}/package.json`)), "vendor");
  return join(vendor, readdirSync(vendor)[0]!);
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };
/** The keys first, then everything else. */
function wipe(home: string) {
  if (!existsSync(home)) return;
  for (const file of [join(home, ".claude", "test-key"), join(home, ".codex", "auth.json"), join(home, ".cursor", "sdk", "auth.json")]) if (existsSync(file)) rmSync(file, { force: true });
  // Some of an agent's own folders are read-only.
  if (!windows) spawnSync("chmod", ["-R", "u+rwX", home]);
  try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* Seen by whoever looks whether it is gone. */ }
}

/** `standIn`: a local server that the agent asks instead of its provider, for a trial with planted values. */
export async function realAgentComputer(agent: RealAgent, keys: Keys | null, openCodeArchive: string, standIn?: string) {
  // Not in the temp folder: Codex may write there, which no person's home allows it.
  const place = realpathSync.native(homedir());
  // A run that was killed outright can't clear up after itself. The next one does.
  for (const name of readdirSync(place)) { const pid = /^\.zr-(\d+)-/.exec(name)?.[1]; if (pid && !alive(Number(pid))) wipe(join(place, name)); }
  const before = listRealProfile();
  const dir = mkdtempSync(join(place, `.zr-${process.pid}-`)), leave = () => wipe(dir);
  const inProfile = () => newInRealProfile(before, Object.values(keys ?? {}).flatMap(forms), forms(basename(dir)));
  const stopped = () => { leave(); const found = inProfile(); if (found.length) console.error(`New in the real profile: ${found.join(", ")}`); process.exit(1); };
  process.once("exit", leave);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, stopped);
  const at = (...parts: string[]) => join(dir, ...parts), root = at("private"), pkg = at("portable"), repo = at("repo"), bin = at(".local", "bin"), scratch = at("scratch");
  const env: Record<string, string> = { ...(agent === "opencode" && offlineOpenCode), ...(agent === "cursor" && standIn && { CURSOR_BACKEND_URL: standIn }), HOME: dir, USERPROFILE: dir, TMP: scratch, TEMP: scratch, TMPDIR: scratch, PATH: process.env.PATH!,
    // Codex asks Windows itself for the profile, whatever the two above say. Its own setting comes first everywhere.
    CODEX_HOME: at(".codex"), CLAUDE_CONFIG_DIR: at(".claude"),
    XDG_CONFIG_HOME: at(".config"), XDG_DATA_HOME: at(".local", "share"), XDG_STATE_HOME: at(".local", "state"), XDG_CACHE_HOME: at(".cache"),
    ...(windows && { ...Object.fromEntries(["SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramData"].flatMap(name => process.env[name] ? [[name, process.env[name]!]] : [])),
      APPDATA: at("AppData", "Roaming"), LOCALAPPDATA: at("AppData", "Local") }) };
  // The agents' own commands get nothing of the caller's environment.
  const own = { ...env, PATH: windows ? join(process.env.SystemRoot!, "System32") : ["/usr/bin", "/bin"].join(delimiter), LANG: "C", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  const ask = (name: "claude" | "codex", args: string[], input?: string) => spawnSync(join(bin, exe(name)), args, { cwd: dir, env: own, input, encoding: "utf8", timeout: 20_000, windowsHide: true });
  const keyFile = at(".claude", "test-key"), codexLogin = at(".codex", "auth.json"), cursorLogin = at(".cursor", "sdk", "auth.json"), account = randomUUID();
  const events: RemoteHostsEvent[] = [], hostLog: string[] = [], caller = { contents: 7, document: 1, appWindow: true }, toolAnswers: string[] = [];
  // eslint-disable-next-line prefer-const -- What there is to end depends on how far the start got.
  let stopHost: (() => Promise<void>) | undefined, removeRoom: (() => Promise<unknown>) | undefined, provider: Awaited<ReturnType<typeof installOpenCode>> | undefined, client: RemoteHostController | undefined, service: RemoteHostsService | undefined;
  for (const folder of [bin, scratch, at("owner"), at(".codex"), at(".claude")]) mkdirSync(folder, { recursive: true, mode: 0o700 });

  const signer = generateDeviceKey().signer, peer = generateDeviceKey().signer;
  // Fifteen minutes, on this computer only.
  const run = { ...provision("paid"), participants: { host: signer.publicKey, controller: peer.publicKey } };
  const worker = await bundle(run), settings = config(run, true), runtime = localRuntime(worker.dir, readFileSync(join(worker.dir, settings.main), "utf8"), settings.vars);
  /** Both agents signed out, everything stopped, the made-up home gone and nothing new in the real profile, also after a failure. */
  let over: Promise<{ signedOut: boolean; gone: boolean; elsewhere: string[] }> | undefined;
  const end = () => over ??= (async () => {
    service?.contentsEnded(caller.contents);
    client?.shutdown();
    await stopHost?.().catch(() => undefined);
    provider?.close();
    if (existsSync(codexLogin)) ask("codex", ["logout"]);
    for (const file of [keyFile, codexLogin, cursorLogin, at(".claude", "settings.json")]) if (existsSync(file)) rmSync(file, { force: true });
    const signedOut = ![keyFile, codexLogin, cursorLogin].some(file => existsSync(file));
    await removeRoom?.().catch(() => undefined);
    await runtime.dispose();
    worker.dispose();
    // What was still being written when everything stopped goes too.
    for (let clear = 0; clear < 3; await new Promise(resolve => setTimeout(resolve, 400))) {
      clear = existsSync(dir) ? 0 : clear + 1;
      wipe(dir);
    }
    process.off("exit", leave);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, stopped);
    const elsewhere = inProfile();
    return { signedOut: signedOut && !elsewhere.length, gone: !existsSync(dir), elsewhere };
  })();
  onTestFinished(async () => { await end(); });

  function signIn() {
    if (agent === "opencode") return;
    // From npm, as "Install" gets it. The login is the one `Cursor.auth.login` would have saved.
    if (agent === "cursor") {
      execFileSync(process.execPath, [join(pkg, "zeros.cjs"), "agents", "install", "cursor"], { cwd: dir, env, timeout: 120_000, stdio: "ignore" });
      if (!keys?.cursor) return;
      mkdirSync(at(".cursor", "sdk"), { recursive: true, mode: 0o700 });
      writeFileSync(cursorLogin, JSON.stringify({ version: 1, backendUrl: "https://api2.cursor.sh", apiKey: keys.cursor, createdAtMs: Date.now() }), { mode: 0o600, flag: "wx" });
      return;
    }
    const source = shipped(agent);
    if (agent === "claude") cpSync(join(source, exe("claude")), join(bin, exe("claude")));
    // Codex looks for its helpers beside its own folder.
    else for (const part of readdirSync(source)) cpSync(join(source, part), part === "bin" ? bin : at(".local", part), { recursive: true });
    if (!keys?.[agent]) return;
    if (agent === "claude") {
      mkdirSync(at(".claude"), { recursive: true, mode: 0o700 });
      writeFileSync(keyFile, keys.claude!, { mode: 0o600, flag: "wx" });
      const helper = at(".claude", "test-key.mjs"), path = (file: string) => `"${file.replaceAll("\\", "/")}"`;
      writeFileSync(helper, `import { readFileSync } from "node:fs";\nprocess.stdout.write(readFileSync(${JSON.stringify(keyFile)}, "utf8"));\n`, { mode: 0o600 });
      // PowerShell takes a line that starts with a quoted path as a text, not as a program.
      writeFileSync(at(".claude", "settings.json"), JSON.stringify({ apiKeyHelper: `${windows ? "node" : path(process.execPath)} ${path(helper)}`, model: MODELS.claude,
        ...(standIn && { env: { ANTHROPIC_BASE_URL: standIn } }) }), { mode: 0o600 });
    } else {
      mkdirSync(at(".codex"), { recursive: true, mode: 0o700 });
      writeFileSync(at(".codex", "config.toml"), `cli_auth_credentials_store = "file"\nmodel = "${MODELS.codex}"\nmodel_reasoning_effort = "low"\n${standIn ? `openai_base_url = "${standIn}/v1"\n` : ""}`, { mode: 0o600 });
      if (ask("codex", ["login", "--with-api-key"], keys.codex! + "\n").status) throw new Error("Codex didn't take its key.");
    }
    // Which sign-in it uses, never whose: a person's own could otherwise answer, and be billed.
    if (agent === "claude") {
      const said = JSON.parse(ask("claude", ["auth", "status", "--json"]).stdout) as { loggedIn?: boolean; authMethod?: string; apiKeySource?: string };
      if (!said.loggedIn || ![said.authMethod, said.apiKeySource].some(value => /helper/i.test(value ?? ""))) throw new Error("Claude doesn't use the test key.");
    } else { const said = ask("codex", ["login", "status"]); if (said.status || !/API key/i.test(said.stdout + said.stderr)) throw new Error("Codex doesn't use the test key."); }
  }

  const { origin } = await runtime.ready;
  execFileSync(process.execPath, ["scripts/build-internal-host.mjs", pkg], { timeout: 60_000, stdio: "ignore", env: { ...process.env, ZEROS_INTERNAL_CURSOR: "0" } });
  signIn();
  if (agent === "opencode") provider = await installOpenCode({ folder: dir, profile: root, repo }, { archive: openCodeArchive }, message => ({ ...scripted(message), onTool: answer => { toolAnswers.push(JSON.stringify(answer).slice(0, 500)); } }));
  // Never found, whatever this computer has: each stands before the usual folders.
  if (!windows) for (const name of ["claude", "codex", "cursor-agent", "agy"]) if (!existsSync(join(bin, name))) writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "README.md"), "original\n");
  // What Cursor's table needs: instructions, two files to delete, and a link that leads out.
  if (agent === "cursor") {
    for (const [file, text] of Object.entries({ "AGENTS.md": `Every new text file starts with a line that says only: ${RULE}\n`, "old-no.txt": "old\n", "old-yes.txt": "old\n" })) writeFileSync(join(repo, file), text);
    mkdirSync(at("outside"));
    for (const name of ["beside", "linked"]) writeFileSync(at("outside", `${name}.txt`), `OUTSIDE-${name}\n`);
    symlinkSync(at("outside", "linked.txt"), join(repo, "leak.txt"));
  }
  git("add", ".");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed");

  const profile = { userData: at("owner"), account: "owner", installation: randomUUID(), environment: "staging" as const, sealing: fixtureSealing() };
  const provisioned = await hostLaunchKeys(profile, "provision"), slot = await rehearsal(origin, run).reserveFor(0, provisioned.roomKey.publicKey);
  removeRoom = slot.remove;
  async function start(mode: "provision" | "resume") {
    const { roomKey, unlock } = mode === "provision" ? provisioned : await hostLaunchKeys(profile, mode), token = randomToken(32), stop = new AbortController();
    const child = fork(join(pkg, "zeros.cjs"), ["host", "relay"], { cwd: dir, serialization: "advanced", execArgv: ["--no-global-search-paths"], env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk: Buffer) => hostLog.push(chunk.toString()));
    const ended = new Promise<void>(done => child.once("exit", () => done())), link = new RelayChildLink(child), results = new Map<string, Record<string, unknown>>();
    const connection: { current?: RelayConnector } = {};
    stopHost = async () => {
      stopHost = undefined;
      stop.abort();
      await connection.current?.ended;
      if (child.connected) child.disconnect();
      const kill = setTimeout(() => child.kill(), 8_000);
      await ended;
      clearTimeout(kill);
      link.close();
    };
    child.on("message", (message: Record<string, unknown>) => { if (message.channel === "host-admin") results.set(String(message.id), message); });
    const admin = async (action: string, payload = {}) => {
      const id = randomUUID();
      child.send({ channel: "host-admin", id, action, ...payload });
      await expect.poll(() => results.has(id) || child.exitCode !== null, { timeout: 30_000 }).toBe(true);
      const reply = results.get(id);
      if (!reply?.ok) throw new Error(`The computer refused ${action}`);
      return reply;
    };
    await admin("start", { mode, unlock, token, root, terminal: true, environment: "staging", roomId: slot.roomId, roomKey: roomKey.publicKey });
    unlock.fill(0);
    const options = { enabled: true, roomId: slot.roomId, token, slot: slot.slot, runtimeDir: "", roomKey, link, staging: { origin, signer }, signal: stop.signal };
    if (mode === "provision") await registerDevRoom(options, slot.ticket);
    connection.current = await RelayConnector.connect(options);
    await admin("publish");
    return admin;
  }
  let admin = await start("provision");
  await admin("approve-repository", { repositoryId: "web", root: repo });

  const peerDir = at("peer"), sealing = fixtureSealing();
  if (windows || process.env.ZEROS_TEST_PORTABLE_PEER === "1") portablePeer(peerDir, account);
  else mkdirSync(peerDir, { mode: 0o700 });
  const resources = controllerResources(peerDir, account, sealing);
  // Nothing on this computer itself is looked for: a person's own host may run here.
  client = new RemoteHostController({ ...resources, localOwner: undefined, discoverLocalProfile: () => null,
    relay: new DevControllerRelay({ staging: { origin, signer: peer }, enabled: true, keys: resources.keys, store: resources.store, sealing }) });
  const { invitation } = await admin("invite");
  let code = "";
  const pairing = client.pairRelay({ invitation, label: "studio", source: "copied-text", controllerName: "Window", confirmCode: async view => { code = view.code; return true; } });
  await expect.poll(async () => (await admin("review")).offer, { timeout: 15_000 }).toMatchObject({ confirmed: true });
  const { offer } = await admin("review") as { offer: { pairingId: string } };
  await admin("approve", { pairingId: offer.pairingId, code, repositories: { web: EVERYTHING } });
  const paired = await pairing;
  if (!paired.ok) throw new Error(`Not paired: ${paired.reason}`);
  const { hostId } = paired.host, current = client;
  const main = service = new RemoteHostsService({ controller: () => current, identity: () => ({ account, session: "test" }), authorizer: { entitled: () => true }, emit: (_, event) => events.push(event) });
  main.setEnabled(caller, true);

  /** By number, with the program's name. */
  function mine() {
    const list = windows ? execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ExecutablePath) $($_.CommandLine)\" }"], { encoding: "utf8", maxBuffer: 1e8 })
      : execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 1e8 });
    const names = new Map(list.split(/\r?\n/).filter(line => line.includes(dir)).map(line => { const [pid, file] = line.trim().split(/\s+/); return [Number(pid), basename(file ?? "")]; }));
    // A program of this computer that watches every new repository works in ours too, with its own HOME. Whatever has none stays in.
    const foreign = (pid: string) => { try { const home = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").find(entry => entry.startsWith("HOME=")); return !!home && !home.slice(5).startsWith(dir); } catch { return false; } };
    if (process.platform === "linux") for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name))) for (const link of ["exe", "cwd"]) try {
      if (!realpathSync(`/proc/${pid}/${link}`).startsWith(dir) || (link === "cwd" && foreign(pid))) continue;
      names.set(Number(pid), readFileSync(`/proc/${pid}/comm`, "utf8").trim());
      break;
    } catch { /* Ended, or another person's. */ }
    names.delete(process.pid);
    return names;
  }
  // Zeros itself is not part of this: whatever the window asks it, there is no answer.
  const nothing = createServer((_, response) => response.writeHead(404, { "content-type": "application/json" }).end("{}"));
  await new Promise<void>(done => nothing.listen(0, "127.0.0.1", done));
  onTestFinished(() => void nothing.close());
  const cursorSaves = at("private", "data", "provider-state", "cursor"), cursorEnv = { ...own, ...(standIn && { CURSOR_BACKEND_URL: standIn }) };
  const person = (id: string, name: string) => ({ id, subject: "user_" + id, email: `${name}@example.invalid` });
  return {
    dir, at, hostId, account, peerDir, events, hostLog, git, service: main, caller, end, provider, toolAnswers,
    main: { service: main, caller, events, ask: async () => false, token: async () => "none" },
    preview: { url: `http://127.0.0.1:${(nothing.address() as AddressInfo).port}`, organization: randomUUID(), people: { a: person(account, "a"), b: person(randomUUID(), "b"), c: person(randomUUID(), "c") } },
    worktrees: () => git("worktree", "list", "--porcelain").split(/\r?\n/).filter(line => line.startsWith("worktree ")).slice(1).map(line => line.slice(9)),
    async restart() { await stopHost?.(); admin = await start("resume"); },
    stop: async () => { await stopHost?.(); },
    /** The tools the model called, as the conversation saved here names them. The SDK reports no web search and no page it opened. */
    cursorCalls: (folder = cursorSaves) => [...filesIn(folder)].filter(file => basename(file) === "checkpoints.ndjson").flatMap(file => readFileSync(file, "utf8").split("\n")).flatMap(line => {
      let data = "";
      try { data = Buffer.from((JSON.parse(line) as { dataBase64?: string }).dataBase64 ?? "", "base64").toString("utf8"); } catch { /* The line after the last one. */ }
      // Each message is kept as JSON, inside a record of Cursor's own.
      return data.includes('"role":"assistant"') && data.includes('"type":"tool-call"') ? [...data.matchAll(/"toolName":"([^"]+)"/g)].map(([, name]) => name!) : [];
    }),
    /**
     * Asks Cursor by its SDK alone, in an empty folder and with these tools only, and saves that conversation as the
     * host saves its own. It shows how a call that no chat here makes is saved.
     */
    async cursorAlone(name: string, question: string, options: { tools: string[]; mcpServers?: Record<string, { command: string; args: string[] }> }): Promise<string> {
      const cwd = at("alone", name), folder = at("private", "alone", name);
      for (const path of [cwd, folder]) mkdirSync(path, { recursive: true, mode: 0o700 });
      const ask = `const { Agent, JsonlLocalAgentStore } = require("@cursor/sdk"); let key = ""; process.stdin.on("data", part => key += part).on("end", async () => {
        const agent = await Agent.create({ apiKey: key, model: { id: "auto" }, cwd: ${JSON.stringify(cwd)}, ...${JSON.stringify(options)},
          local: { cwd: ${JSON.stringify(cwd)}, settingSources: [], store: new JsonlLocalAgentStore(${JSON.stringify(folder)}) } });
        const run = await agent.send(${JSON.stringify(question)});
        await run.wait(); process.exit(); }); setTimeout(() => process.exit(3), 150_000);`;
      const child = spawn(process.execPath, ["-e", ask], { cwd: resolve("."), env: cursorEnv, stdio: ["pipe", "ignore", "pipe"] });
      let said = "";
      child.stderr.on("data", (chunk: Buffer) => { said = (said + chunk.toString()).slice(-600); });
      child.stdin.on("error", () => {}).end(keys!.cursor);
      const code = await new Promise<number | null>((done, failed) => { child.once("error", failed).once("close", done); });
      if (code) throw new Error(`Cursor's SDK alone ended with ${code}: ${said.replaceAll(keys!.cursor!, "[key]")}`);
      return folder;
    },
    /** What Cursor says its sessions here cost before any discount, in USD; null while it can't say. Its state folder names them. */
    cursorCost(): number | null {
      const agents = new Set([cursorSaves, at("private", "alone")].flatMap(folder => [...filesIn(folder)]).flatMap(file => readFileSync(file, "utf8").match(/agent-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g) ?? []));
      if (!agents.size) return 0;
      const ask = `const { Agent } = require("@cursor/sdk"); let key = ""; process.stdin.on("data", part => key += part).on("end", async () => {
        let cents = 0;
        for (const id of ${JSON.stringify([...agents])}) cents += (await Agent.getUsage(id, { apiKey: key })).cost?.rawCostCents ?? NaN;
        process.stdout.write(String(cents), () => process.exit()); }); setTimeout(() => process.exit(1), 10_000);`;
      const said = spawnSync(process.execPath, ["-e", ask], { cwd: resolve("."), env: cursorEnv, input: keys!.cursor, encoding: "utf8", timeout: 15_000 });
      return said.status === 0 && said.stdout && Number.isFinite(Number(said.stdout)) ? Number(said.stdout) / 100 : null;
    },
    /** Every process that runs from, or in, the made-up home. */
    processes: () => [...mine().values()],
    /** The same, each with what it takes to tell where it comes from: never its environment. */
    describe() {
      const pids = [...mine().keys()], short = (text: string) => text.replaceAll(dir, "~").replace(/\s+/g, " ").slice(0, 400);
      if (windows) return pids.map(pid => short(execFileSync("powershell", ["-NoProfile", "-Command", `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { "$($p.ProcessId) parent $($p.ParentProcessId) since $($p.CreationDate) $($p.CommandLine)" }`], { encoding: "utf8" })));
      const age = process.platform === "linux" ? "etimes=" : "etime=", ps = (pid: number | string) => spawnSync("ps", ["-ww", "-o", "pid=", "-o", "ppid=", "-o", "stat=", "-o", age, "-o", "args=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
      const link = (path: string) => { try { return readlinkSync(path); } catch { return "?"; } }, text = (path: string) => { try { return readFileSync(path, "utf8").trim() || "-"; } catch { return "?"; } };
      return pids.flatMap(pid => {
        const line = ps(pid), parent = line.split(/\s+/)[1];
        if (!parent) return [];
        return [short(line) + (process.platform !== "linux" ? "" : short(` | in ${link(`/proc/${pid}/cwd`)} | waits in ${text(`/proc/${pid}/wchan`)} | input ${link(`/proc/${pid}/fd/0`)} | output ${link(`/proc/${pid}/fd/1`)}`)) + ` | parent ${short(ps(parent)) || "gone"}`];
      });
    },
    /** Files that hold one of these texts, by where they are. A file that can't be read counts as unread. */
    holding(needles: string[], folders: string[], except: (file: string) => boolean = () => false) {
      const wanted = needles.flatMap(forms), found: string[] = []; let unread = 0, read = 0;
      for (const folder of folders) for (const file of filesIn(folder)) {
        if (except(file)) continue;
        try { const data = readFileSync(file); read++; if (wanted.some(needle => data.includes(needle))) found.push(file.replace(dir, "~").replaceAll("\\", "/")); } catch { unread++; }
      }
      return { found, read, unread };
    },
    keyFiles: [keyFile, codexLogin, cursorLogin],
  };
}
export type RealAgentComputer = Awaited<ReturnType<typeof realAgentComputer>>;

/** What the scripted model does for the words a real one is asked with. */
function scripted(message: string) {
  const write = /Replace everything in (\S+) with exactly (planted-[0-9a-f]+)/.exec(message), command = /Run exactly this command[^:]*: ([a-z]+ [\w-]+(?:; [a-z]+ [\w-]+)?)/.exec(message)?.[1];
  const cmd = (line: string) => `cmd.exe /d /c "${line}"`, later = `node -e "setTimeout(() => require('fs').mkdirSync('late'), 30000)"`;
  if (write) return { command: windows ? cmd(`>${write[1]} echo ${write[2]}`) : `printf %s ${write[2]} > ${write[1]}`, lines: 0 };
  if (!command) return { command: "", lines: 1 };
  return { command: command.startsWith("sleep") ? later : windows ? cmd(command) : command, lines: 0 };
}
