import { installedDevProfile } from "../../shared/installed-dev-profile";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, fstatSync, mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { engineCliInvocation } from "./cli-invocation";
import { zerosDataDir, zerosStateRoot } from "./db/paths";
import { claimProfile, inspectProfileOwner } from "./profile-owner";
import { PROFILE_CONTROL_LIMIT } from "./profile-channel";
import { discoverProfile, requireProfileRuntime } from "./profile-discovery";
import { lazyMacAccess } from "./host/mac-access-loader";
import type { LocalEnginePorts } from "./local-orchestration/engine-ports";
import { connectProfile, listenForDesktop, type DesktopAccess, type ServiceEndpoint } from "./profile-service";
import { changeLifetime, draining, lifetimeRequested, prepareLifetimeStop, stopped, type LifetimeReply } from "./local-lifetime";
import { ServingPower } from "./serving-power";

declare const __ZEROS_INSTALLED_DEV_ENGINE__: Record<string, string> | undefined;

interface Launch {
  root: string;
  port: number;
  portStart: number;
  portSpan: number;
  allowUserFile: boolean;
  recoverBoot?: string;
}

function takeDesktopAccess(): DesktopAccess {
  const take = (name: string) => {
    const value = process.env[name];
    delete process.env[name];
    return value;
  };
  return {
    browserUrl: take("ZEROS_BROWSER_SERVICE_URL"), browserToken: take("ZEROS_BROWSER_SERVICE_TOKEN"),
    controlUrl: take("ZEROS_AGENT_CONTROL_SERVICE_URL"), controlToken: take("ZEROS_AGENT_CONTROL_SERVICE_TOKEN"),
    captureUrl: take("ZEROS_DESIGN_CAPTURE_URL"), captureToken: take("ZEROS_DESIGN_CAPTURE_TOKEN"),
    renderer: take("ZEROS_DESIGN_CAPTURE_RENDERER"), recorder: take("ZEROS_DESIGN_CAPTURE_RECORDER"),
    vitePort: Number(process.env.ZEROS_VITE_PORT || 5193),
  };
}

async function serve(options: Launch) {
  const data = zerosDataDir();
  const owner = claimProfile(data, "service");
  const { openZerosDb, preflightZerosDb, sealZerosDbForRuntimeHandoff } = await import("./db/database");
  owner.verify();
  preflightZerosDb();
  const endpoint = await discoverProfile(options.root, owner.bootId, options.allowUserFile, owner);
  owner.verify();
  const { ZerosEngine } = await import("./zeros-engine");
  owner.verify();
  openZerosDb({ requireMigrationBackup: true });
  const engine = new ZerosEngine({ ...options, independent: true, ownerBootId: owner.bootId });
  await engine.start();
  owner.verify();
  const power = new ServingPower();
  const mac = lazyMacAccess(data, async (ports: LocalEnginePorts) => {
    const { MacAccess } = await import("./host/mac-access");
    return new MacAccess({ data, profileKey: endpoint.key, ports, changed: power.serving });
  });
  const runtime = engine.desktopEndpoint(installedDevProfile() ? mac.accept : undefined, power.engine);
  let confirm: LifetimeReply | undefined;
  let attached: LifetimeReply | undefined;
  let retiring: Promise<void> | undefined;
  const server = await listenForDesktop(endpoint, owner, {
    ...runtime,
    ...(lifetimeRequested() && {
      isIdle: () => ZerosEngine.isIdleForHandoff(engine),
      attach(write: LifetimeReply, access: DesktopAccess) {
        const lease = runtime.attach(write, access);
        write('{"type":"engine.lifetimeReady"}\n');
        attached = write;
        return {
          detach() { attached = undefined; lease.detach(); },
          accept(line: string) {
            if (line !== changeLifetime) return lease.accept(line);
            if (confirm || attached !== write) return;
            confirm = write;
            void server.shutdown().finally(() => { confirm = undefined; });
          },
        };
      },
      async prepareShutdown() {
        if (!confirm) return runtime.prepareShutdown();
        await prepareLifetimeStop(() => attached === confirm && ZerosEngine.isIdleForHandoff(engine), runtime.prepareShutdown, confirm, () => {
          owner.verify();
          confirm?.(draining);
          retiring = engine.stop();
        });
      },
    }),
    async shutdown() {
      setTimeout(() => process.exit(1), 15_000);
      owner.verify();
      if (retiring) await retiring;
      else {
        await mac.stop();
        await engine.stop();
      }
      owner.verify();
      sealZerosDbForRuntimeHandoff();
      clearInterval(guard);
      power.release();
      owner.release();
      confirm?.(stopped);
    },
    finished: clean => process.exit(clean ? 0 : 1),
  });
  // Never try to recover or unlink files on a replacement volume.
  const guard = setInterval(() => {
    try { owner.verify(); } catch { process.exit(1); }
  }, 2000);
  process.on("SIGINT", server.shutdown);
  process.on("SIGTERM", server.shutdown);
  process.on("SIGHUP", server.shutdown);
  console.log("Local profile service ready");
}

function launch(options: Launch) {
  const cli = engineCliInvocation("engine");
  const args = [
    ...cli.args, "start", "--root", options.root,
    "--port", String(options.port), "--port-start", String(options.portStart), "--port-span", String(options.portSpan),
  ];
  if (lifetimeRequested()) args.push("--local-lifetime");
  if (options.allowUserFile) args.push("--allow-user-file");
  const child = spawn(cli.executable, args, { detached: true, stdio: "ignore" });
  child.unref();
  return child;
}

/** Why a desktop could not use the engine that owns its profile, for its log. */
export class ProfileUpgradeError extends Error {
  override name = "ProfileUpgradeError";
}

/**
 * An installed owner outlives the app that started it, so a replaced app can
 * find an earlier release holding the profile. True once that owner stopped;
 * false while it still works. Never replaces an owner whose database this
 * release may not open.
 */
export async function retireEarlierOwner(endpoint: ServiceEndpoint, refused: unknown): Promise<boolean> {
  const current = await connectProfile(endpoint, "status").catch(() => { throw refused; });
  current.close();
  const { schema, protocol } = current.ready;
  if (schema > endpoint.schema)
    throw new ProfileUpgradeError("A newer Zeros version already opened this profile. Update this app, then reopen it.");
  try {
    (await connectProfile(endpoint, "retire")).close();
    return true;
  } catch {
    // The same release refused for another reason, such as a desktop already attached.
    if (schema === endpoint.schema && protocol === endpoint.protocol) throw refused;
    return false;
  }
}

async function desktop(options: Launch, access: DesktopAccess, recover?: string) {
  const data = zerosDataDir();
  const deadline = performance.now() + 60_000;
  let starter: ReturnType<typeof launch> | null = null;
  let retired: string | undefined;
  let working = false;
  let starting = false;
  while (performance.now() < deadline) {
    const owner = inspectProfileOwner(data);
    // Recovery can only reattach or retire the boot authenticated by the
    // previous desktop. Ordinary launch is not permitted.
    if (recover && owner?.bootId !== recover) {
      if (!owner && retired) return;
      throw new Error("Local owner changed");
    }
    starting = false;
    if (!owner) {
      if (starter && (starter.exitCode !== null || starter.signalCode !== null)) break;
      if (!starter) {
        starter = launch(options);
        await once(starter, "spawn");
      }
    } else if (owner.bootId !== retired) {
      if (owner.mode !== "service") throw new Error("Incompatible engine owner");
      let endpoint: ServiceEndpoint | undefined;
      try {
        endpoint = await discoverProfile(options.root, owner.bootId, options.allowUserFile);
        let client: Awaited<ReturnType<typeof connectProfile>>;
        try { client = await connectProfile(endpoint, "attach", access); }
        catch (refused) {
          if (starter) throw refused;
          working = !await retireEarlierOwner(endpoint, refused);
          if (!working) retired = owner.bootId;
          await wait(working ? 2000 : 75);
          continue;
        }
        try {
          if (inspectProfileOwner(data)?.bootId !== owner.bootId) throw new Error("Engine owner changed");
          // A retained engine did not inherit this desktop's pending flag.
          if (process.env.ZEROS_LOGIN_SHELL_PENDING === "1") client.send(JSON.stringify({ type: "host.loginShellPending" }));
          writeFileSync(3, JSON.stringify({ type: "engine.profileReady", pid: process.pid, ownerPid: owner.pid,
            ...(lifetimeRequested() && { bootId: client.ready.bootId }), instance: client.ready.instance, port: client.ready.port }) + "\n");
          const forward = async () => {
            for (;;) {
              const line = await client.receive();
              writeFileSync(3, line);
              if (JSON.parse(line).type === "engine.profileStopping") return;
            }
          };
          await Promise.race([forward(), forwardDesktop(client.send)]);
          return;
        } finally { client.close(); }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        starting = true;
      } finally { endpoint?.key.fill(0); }
    }
    await wait(75);
  }
  if (working) throw new ProfileUpgradeError("The previous Zeros version is still running work in this profile. Let it finish or stop it, then reopen Zeros.");
  if (starting && existsSync(options.root)) throw new ProfileUpgradeError("Zeros is still preparing this profile, which can take several minutes after an update. It continues in the background. Reopen Zeros to connect.");
  throw new Error("Engine did not accept attachment");
}

async function forwardDesktop(send: (line: string) => void) {
  process.stdin.setEncoding("utf8");
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > PROFILE_CONTROL_LIMIT) throw new Error("Desktop control overflow");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line) send(line);
    }
  }
}

export function resolveProfileRoot(root: string | undefined, currentProject: () => string): string {
  if (!installedDevProfile()) return path.resolve(root ?? currentProject());
  const profileRoot = path.join(zerosStateRoot(), "default-project");
  if (root !== undefined && path.resolve(root) !== profileRoot)
    throw new Error("Use the installed profile root.");
  return profileRoot;
}

export async function runProfileCommand(action: string | undefined, options: Launch) {
  requireProfileRuntime();
  if (installedDevProfile()) {
    if (options.allowUserFile) throw new Error("The installed profile requires Keychain.");
    if (action === "start") {
      if (typeof __ZEROS_INSTALLED_DEV_ENGINE__ !== "object" || !__ZEROS_INSTALLED_DEV_ENGINE__)
        throw new Error("Missing installed Dev engine configuration.");
      Object.assign(process.env, __ZEROS_INSTALLED_DEV_ENGINE__);
      mkdirSync(options.root, { recursive: true, mode: 0o700 });
    }
    process.env.ZEROS_REQUIRE_ACCOUNT = "1";
  }
  const access = takeDesktopAccess();
  const control = process.env.ZEROS_CONTROL_FD;
  delete process.env.ZEROS_CONTROL_FD;
  delete process.env.ZEROS_PARENT_PID;
  if (action === "start") return serve(options);
  const recover = action === "recover" && lifetimeRequested() ? options.recoverBoot : undefined;
  if ((action === "attach" || recover) && control === "3" && !process.stdin.isTTY) {
    const output = fstatSync(3);
    if (!output.isFIFO() && !output.isSocket()) throw new Error("Missing private desktop pipe.");
    await desktop(options, access, recover);
    process.exit(0);
  }
  if (action !== "status" && action !== "stop") throw new Error("Expected start, status or stop.");
  const data = zerosDataDir();
  const owner = inspectProfileOwner(data);
  if (!owner) { console.log("Engine stopped"); return; }
  if (owner.mode !== "service" || (action === "stop" && options.recoverBoot && owner.bootId !== options.recoverBoot))
    throw new Error("Another launcher owns this profile.");
  const endpoint = await discoverProfile(options.root, owner.bootId, options.allowUserFile);
  try {
    const client = await connectProfile(endpoint, action);
    client.close();
    if (action === "status") {
      console.log(`Engine running • PID ${owner.pid} • protocol ${client.ready.protocol} • schema ${client.ready.schema}`);
      return;
    }
    console.log("Engine stopped");
  } finally { endpoint.key.fill(0); }
}
