// A loopback-only fixture issuer. The installed task resumes its real sealed room, with no new login.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { relayIssuer } from "../../apps/control-plane/src/remote-hosts/relay-issuer";
import { mf, start } from "../../apps/relay/test/harness";
import { accountVault } from "../../apps/desktop/src/cli-vault";
import { runRelayHost } from "../../apps/desktop/src/engine/host/relay-host";
import { installedServices } from "../../apps/desktop/src/engine/host/service-inventory";
import { runInternalHost } from "../../apps/desktop/src/engine/host/internal-launch";
import { generateDeviceKey } from "../../apps/desktop/src/engine/host/device-keys";
import { createPrivateWindowsProfile } from "../../apps/desktop/src/engine/host/windows-profile";
import * as identity from "../../apps/desktop/electron/remote-hosts/controller-identity";
import { internalController } from "../../apps/desktop/electron/remote-hosts/internal-controller";
import { fixtureSealing } from "../../apps/desktop/electron/remote-hosts/__tests__/controller-fixtures";
import { cleanup, connect, detail, mark, prepare, requireSuccess, verify, summary, terminal as exerciseTerminal } from "./native-host.mjs";

const windows = process.platform === "win32";
const lease = "zd-1/0123456789ab";
const limit = { timeout: 90000, interval: 500 };
const random = () => randomBytes(32).toString("hex");

// Only the test peer lacks macOS directory sync and Keychain. The host uses its normal user ACL and DPAPI.
function peer(root, origin, fixture) {
  if (fixture) {
    if (windows) createPrivateWindowsProfile(root);
    else mkdirSync(root, { mode: 0o700 });
    const uncertain = join(root, "uncertain");
    mkdirSync(uncertain, { mode: 0o700 });
    const directories = [root, uncertain];
    const keys = new Map();
    vi.spyOn(identity, "accountControllerProfile").mockReturnValue({ root, keys: root, hosts: join(root, "hosts.json"),
      pins: root, sshRuns: root, uncertain });
    vi.spyOn(identity, "sealedPairingKeys").mockReturnValue({
      async create(alias) {
        expect(keys.has(alias)).toBe(false);
        const { signer } = generateDeviceKey();
        keys.set(alias, signer);
        return signer;
      },
      async load(alias) { return keys.get(alias); },
      forget(alias) { keys.delete(alias); },
    });
    const storage = action => (...args) => {
      try { return action(...args); } catch (error) { mark("peer storage"); throw error; }
    };
    vi.spyOn(identity, "changeDirectory").mockImplementation(storage((dir, fn) => {
      expect(directories).toContain(dir);
      return fn();
    }));
    vi.spyOn(identity, "readPrivateFile").mockImplementation(storage((file, max = identity.CONTROLLER_FILE_LIMIT) => {
      expect(directories).toContain(dirname(file));
      if (!existsSync(file)) return null;
      const bytes = readFileSync(file);
      expect(bytes.length).toBeLessThanOrEqual(max);
      return bytes.toString("utf8");
    }));
    vi.spyOn(identity, "writeNewPrivateFile").mockImplementation((file, text) => {
      expect(directories).toContain(dirname(file));
      writeFileSync(file, text, { flag: "wx", mode: 0o600 });
    });
  }
  return internalController(root, "peer", fixtureSealing(), { account: { origin } });
}

function relayCheck(client, paired, workspaceId) {
  return Object.assign(async current => {
    try {
      const session = await connect(client, paired.hostId);
      expect(session.bootId).toBe(current.bootId);
      expect(session.principal.profileId).toBe(paired.profileId);
      expect(session.principal.controllerId).toBe(paired.controllerId);
      expect(session.host.carrier).toBe("relay");
      expect(session.host.carriers.relay.roomId).toBe(paired.carriers.relay.roomId);
      const list = requireSuccess(await session.read("workspace.list"));
      expect(list.result.workspaces.map(row => row.workspaceId)).toEqual([workspaceId]);
    } finally { client.shutdown(); }
  }, { controller: client });
}

async function provision({ work, repo, profile, script, secret, enable, serving, terminal, fixture = windows }) {
  mark("relay runtime");
  const issuer = relayIssuer(randomBytes(32), "staging");
  await mf.dispose();
  await start("1", "staging", { ISSUER_KEY: issuer.publicKeys.request, TICKET_PUBLIC_KEY: issuer.publicKeys.ticket,
    RUN_UNTIL: String(Date.now() + 15 * 60000 - 1000) });
  const origin = "http://127.0.0.1:" + (await mf.ready).port;
  const account = randomUUID(), phrase = random(), access = random();
  mark("account vault");
  const vault = accountVault(work, lease.replace("/", "-"));
  try {
    vault.save(phrase, { account, session: { accessToken: access, refreshToken: random(), providerSubject: "fixture",
      sessionId: randomUUID(), expiresAt: Date.now() + 3600000 } });
  } finally { vault.release(); }
  const send = async (url, init) => {
    const path = new URL(url).pathname.replace(/^\/p\/zd-1\/0123456789ab/, "");
    if (new Headers(init.headers).get("authorization") !== "Bearer " + access) return new globalThis.Response(null, { status: 401 });
    if (path === "/v1/me") return globalThis.Response.json({ user: { id: account } });
    const body = JSON.parse(String(init.body)), owner = issuer.owner(account);
    if (path === "/v1/remote-hosts/relay/reserve") return globalThis.Response.json({ request: issuer.request("reserve", owner, body.roomId, body.roomKey) });
    if (path === "/v1/remote-hosts/relay/ticket") return globalThis.Response.json({ ticket: issuer.ticket(owner, body), expiresAt: body.issuedAt + 600000 });
    return new globalThis.Response(null, { status: 403 });
  };
  mark("controller");
  const client = peer(join(work, "peer"), origin, fixture);
  const invited = Promise.withResolvers(), confirmed = Promise.withResolvers(), approved = Promise.withResolvers();
  let expected = false;
  const stop = new AbortController();
  mark("relay invitation");
  const host = runRelayHost(["--relay", origin, "--profile", profile, "--preview", lease, "--repository", "web=" + repo,
    "--grant", "read,edit,create-workspace,terminal,run-agent", "--terminal"], {
    account: { home: work, secret: async () => phrase, send },
    secret: async () => secret, signal: stop.signal,
    launch: { file: script, execArgv: ["--no-global-search-paths"] },
    lines: {
      async *[Symbol.asyncIterator]() {
        mark("host prompt");
        const view = await confirmed.promise;
        if (!view || !expected || stop.signal.aborted || Date.now() >= view.expiresAt) return;
        mark("approval submitted");
        yield view.code;
      },
    },
    out(line) {
      if (line.startsWith("{")) invited.resolve(JSON.parse(line));
      if (line.startsWith("Pairing request from ")) expected = line.startsWith('Pairing request from "Test"');
      if (line.startsWith("Approved device ")) {
        mark("host approved");
        approved.resolve();
      }
    },
    err(line) {
      const refusal = /^(Repository web was not approved\.|Pairing refused:) (.*)$/.exec(line);
      if (refusal) {
        detail(refusal[2]);
        if (refusal[1].startsWith("Repository")) invited.resolve(null);
      }
      if (line.startsWith("Pairing refused")) mark("host refused");
    },
  });
  try {
    let paired;
    try {
      const ended = host.then(status => { throw Error("Provisioning stopped " + status); });
      const event = promise => Promise.race([promise, ended,
        delay(limit.timeout, null, { signal: stop.signal }).then(() => { throw Error("deadline"); })]);
      const invitation = await event(invited.promise);
      if (!invitation) requireSuccess({ ok: false, reason: "repository-unavailable" });
      mark("relay pairing");
      paired = await client.pairRelay({ invitation, label: "Batch", source: "copied-text", controllerName: "Test",
        confirmCode: async () => true,
        onWaiting(view) { mark("controller confirmed"); confirmed.resolve(view); },
      });
      requireSuccess(paired);
      // A real run ends after 15 minutes. This one also signs out, signs in and updates on a slow computer.
      const rooms = await mf.getDurableObjectNamespace("ROOMS");
      await rooms.get(rooms.idFromName(paired.host.carriers.relay.roomId)).extendRun(60 * 60000);
      await event(approved.promise);
      mark("relay shutdown");
    } finally {
      stop.abort();
      confirmed.resolve(null);
      await host;
    }
    if (windows) {
      mark("logon task");
      enable(origin);
      mark("relay service");
      const active = await serving();
      expect(active.hostId).toBe(paired.host.hostId);
      const task = installedServices("build.zeros.host.").find(item => item.label === "build.zeros.host." + active.profileId);
      expect(task?.argv).toEqual([join(dirname(script), "node.exe"), "--no-global-search-paths", script, "host", "service", "run", "--profile", profile]);
      const opened = await terminal(client, active.hostId, repo);
      expect(opened.bootId).toBe(active.bootId);
      return relayCheck(client, paired.host, opened.workspaceId);
    } else {
      const resumed = new AbortController();
      let connected = false;
      const second = runRelayHost(["--relay", origin, "--profile", profile, "--terminal"], {
        secret: async () => secret, signal: resumed.signal,
        launch: { file: script, execArgv: ["--no-global-search-paths"] },
        lines: { async *[Symbol.asyncIterator]() {} },
        out(line) { connected ||= line.includes("online through Relay"); }, err() {},
      });
      try {
        await expect.poll(() => connected, limit).toBe(true);
        const opened = await exerciseTerminal(client, paired.host.hostId, repo);
        expect(opened.workspaceId).toBeTruthy();
        await relayCheck(client, paired.host, opened.workspaceId)(opened);
      } finally { resumed.abort(); await second; }
    }
  } finally { client.shutdown(); }
}

it.runIf(process.platform === "linux")("reports the refused workspace operation without echoing peer data", async () => {
  const session = { operate: async () => ({ ok: false, reason: "repository-not-granted", operationId: "private" }) };
  const controller = { connect: async () => ({ ok: true, session }), shutdown() {} };
  await expect(exerciseTerminal(controller, "private", "unused")).rejects.toThrow(/^repository-not-granted$/);
  session.operate = async () => ({ ok: false, reason: "private-path", operationId: "private" });
  await expect(exerciseTerminal(controller, "private", "unused")).rejects.toThrow(/^refused$/);
});

it.runIf(windows && !!process.env.ZEROS_BATCH_ID)("tests a disposable standard user's installed logon task", async () => {
  const id = process.env.ZEROS_BATCH_ID;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  const signal = join(homedir(), ".session-" + id);
  try {
    const reconnect = await prepare(provision);
    mark("ready signal");
    writeFileSync(signal + ".ready", summary.label, { flag: "wx" });
    mark("login cycle");
    await expect.poll(() => existsSync(signal + ".returned"), { timeout: 1200000, interval: 1000 }).toBe(true);
    expect(readFileSync(signal + ".returned", "utf8")).toBe("yes");
    await verify(undefined, reconnect);
    expect(summary.updated && summary.rolledBack && summary.resumed && summary.pressed).toBe(true);
    expect(summary.relay && summary.terminal && summary.service && summary.storage === "dpapi").toBe(true);
    mark("cleanup");
  } finally {
    cleanup();
    rmSync(signal + ".ready", { force: true });
    rmSync(signal + ".returned", { force: true });
  }
}, 2700000);

it.runIf(process.platform === "linux").each([false, true])("serves a loopback terminal with the Windows fixture peer enabled: %s", async fixture => {
  const work = mkdtempSync(join(realpathSync.native("/tmp"), "loop-"));
  const profile = join(work, "p"), repo = join(work, "r"), secret = random();
  vi.stubEnv("HOME", work);
  try {
    const release = join(work, "release"), install = join(work, "install");
    const input = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" });
    execFileSync(process.execPath, ["scripts/build-internal-release.mjs", "1", release], { input, timeout: 90000 });
    execFileSync(process.execPath, [join(release, "manager.cjs"), "install", install, release], { timeout: 90000 });
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "proof.txt"), "fixture");
    execFileSync("git", ["-C", repo, "add", "proof.txt"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"]);
    expect(await runInternalHost(["init", "--profile", profile], { secret: async () => secret, io: { out() {}, err() {} } })).toBe(0);
    await provision({ work, profile, repo, secret, script: join(install, "zeros.cjs"), fixture });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(work, { recursive: true, force: true });
  }
}, 120000);
