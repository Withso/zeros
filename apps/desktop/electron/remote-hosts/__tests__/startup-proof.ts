// Manual, disposable VM proof. Only the test child is started. It has no
// network carrier, and exits after reporting readiness over inherited IPC.
import { fork } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { hiddenLine } from "../../../src/cli-vault";
import { generateDeviceKey } from "../../../src/engine/host/device-keys";
import { assertHostProfileIsolated, assertNoDesktopOverlap, captureDesktopRoots, hostProfileLayout } from "../../../src/engine/host/profile";
import { assertWindowsStorage, createPrivateWindowsProfile } from "../../../src/engine/host/windows-profile";
import { deleteKeychainKey } from "../driver/sealing";
import { protectStartupKey, StartupKey, unlockStartupKey } from "../driver/startup-unlock";

const record = z.strictObject({
  version: z.literal(1), key: StartupKey, root: z.string(), roomId: z.string().length(22), roomKey: z.string().length(43),
});
const invalid = () => new Error("proof-unavailable");
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const win = process.platform === "win32";

async function boot(mode: "provision" | "resume", config: z.infer<typeof record>, unlock: Buffer) {
  const file = fileURLToPath(new URL("../../../src/engine/transport/__tests__/relay-workspace-host.ts", import.meta.url));
  const { root: folder, roomId, roomKey } = config;
  const child = fork(file, [], {
    execArgv: ["--import", "tsx"], serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { HOME: folder, USERPROFILE: folder, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
  });
  await new Promise<void>((resolve, reject) => {
    let ready = false;
    const deadline = setTimeout(() => child.kill("SIGKILL"), win ? 180_000 : 30_000);
    child.on("message", message => {
      if (message && typeof message === "object" && "ready" in message && message.ready === true) {
        ready = true;
        if (child.connected) child.disconnect();
      }
    });
    child.on("error", () => { if (child.pid) child.kill("SIGKILL"); else { clearTimeout(deadline); reject(invalid()); } });
    child.once("exit", code => {
      clearTimeout(deadline);
      if (ready && code === 0) resolve();
      else reject(invalid());
    });
    child.send({ mode, folder, roomId, roomKey, unlock, token: randomBytes(32).toString("base64url") });
  });
}

function retire(key: z.infer<typeof StartupKey>) {
  if (key.kind === "keychain") deleteKeychainKey(key.account, key.digest);
}

async function main() {
  const [action, root, pin, ...extra] = process.argv.slice(2);
  if (!root || !isAbsolute(root) || extra.length || !action || !["init", "resume", "cleanup"].includes(action)) throw invalid();
  const layout = hostProfileLayout(root);
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
  const path = join(root, "startup.json");
  const password = process.stdin.isTTY && process.stderr.isTTY ? () => hiddenLine("Disposable unlock phrase: ") : undefined;
  if (action === "init") {
    if (pin !== undefined) throw invalid();
    if (win) createPrivateWindowsProfile(root);
    else mkdirSync(root, { mode: 0o700 });
  }
  const directory = lstatSync(root);
  if (!directory.isDirectory() || realpathSync(root) !== root) throw invalid();
  if (win) assertWindowsStorage(root, action === "init" ? [] : [path]);
  else if (directory.uid !== process.getuid!() || (directory.mode & 0o077)) throw invalid();
  if (action === "init") {
    const unlock = randomBytes(32);
    let key: z.infer<typeof StartupKey> | undefined;
    try {
      key = await protectStartupKey(unlock, password);
      const config = record.parse({ root, version: 1, key, roomId: randomBytes(16).toString("base64url"),
        roomKey: generateDeviceKey().signer.publicKey });
      await boot("provision", config, unlock);
      const bytes = Buffer.from(JSON.stringify(config));
      writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
      console.log(digest(bytes));
    } catch (error) {
      if (key) retire(key);
      throw error;
    } finally { unlock.fill(0); }
    return;
  }
  if (!pin || !/^[0-9a-f]{64}$/.test(pin)) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let config: z.infer<typeof record>;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192 ||
        (!win && (stat.uid !== process.getuid!() || stat.mode & 0o077))) throw invalid();
    const bytes = readFileSync(fd);
    if (digest(bytes) !== pin) throw invalid();
    config = record.parse(JSON.parse(bytes.toString()));
    if (config.root !== root) throw invalid();
  } finally { closeSync(fd); }
  if (action === "cleanup") {
    retire(config.key);
    return;
  }
  const unlock = await unlockStartupKey(config.key, password);
  try {
    for (const name of ["data/host.db", "data/zeros.db", "runtime/ledger.json"]) {
      if (!lstatSync(join(root, "host", name)).isFile()) throw invalid();
    }
    await boot("resume", config, unlock);
    writeFileSync(join(root, "resumed-" + randomUUID()), "ready\n", { flag: "wx", mode: 0o600 });
    console.log("resumed");
  } finally { unlock.fill(0); }
}

void main().catch(error => {
  console.error(error instanceof Error && error.message === "unlock-required" ? "unlock-required" : "startup-check-failed");
  process.exitCode = 1;
});
