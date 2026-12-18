import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { z } from "zod";
import { LOCAL_COMMAND_DEVICE_HEADERS as headers } from "@zeros/protocol/local-commands";
import { SyncGrantReplySchema } from "@zeros/protocol/workspace-sync";
import { DirectSyncConnection, type DirectDeps, type SyncSocket } from "../electron/workspace-sync/connection";
import { SyncEngine } from "../electron/workspace-sync/engine";
import { runCliAccount, type CliAccountDependencies, type VerifiedCliAccount } from "./cli-account";
import {
  assertHostProfileIsolated, assertNoDesktopOverlap, canonicalHostPath, captureDesktopRoots, hostProfileLayout,
} from "./engine/host/profile";
import { createPrivateWindowsProfile } from "./engine/host/windows-profile";

const binding = z.strictObject({ deviceId: z.uuid(), registrationId: z.uuid(), instanceId: z.uuid() });
const usage = [
  "zeros connect --cloud <workspace-id> --preview <slot>/<lease> --folder <new-absolute-folder> [--once]",
  "zeros disconnect --cloud <workspace-id> --preview <slot>/<lease>",
].join("\n");
type Dependencies = CliAccountDependencies & { dial?: DirectDeps["dial"]; signal?: AbortSignal };
const dial: DirectDeps["dial"] = (url, protocol, auth) => new WebSocket(url, protocol, {
  headers: auth, perMessageDeflate: false, followRedirects: false, handshakeTimeout: 15_000, maxPayload: 16 * 1024 * 1024 + 4096,
}) as unknown as SyncSocket;

class MirrorError extends Error {}
function requireNewFolder(folder: string) {
  const layout = hostProfileLayout(folder);
  if (lstatSync(folder, { throwIfNoEntry: false }) || canonicalHostPath(folder) !== folder ||
      !lstatSync(dirname(folder)).isDirectory()) throw new MirrorError("Choose a new folder under an existing physical directory.");
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
}

async function mirror(account: VerifiedCliAccount, workspaceId: string, folder: string | undefined, once: boolean, deps: Dependencies) {
  const path = "/v1/cloud-v2/workspaces/" + workspaceId + "/sync/";
  const out = deps.out ?? console.log;
  const now = deps.now ?? Date.now;
  const end = async (requestId?: string) => {
    const response = await account.post(path + "device/disconnect", requestId ? { requestId } : {});
    if (response.status !== 204) throw new MirrorError("Could not confirm disconnection. Run zeros disconnect --cloud again.");
  };
  if (!folder) {
    await end();
    out("Cloud mirror disconnected.");
    return 0;
  }
  requireNewFolder(folder);
  const requestId = randomUUID();
  const stop = new AbortController();
  const signal = deps.signal ? AbortSignal.any([stop.signal, deps.signal]) : stop.signal;
  const interrupt = () => stop.abort();
  process.on("SIGTERM", interrupt);
  process.on("SIGINT", interrupt);
  let active: DirectSyncConnection | undefined;
  let release = false;
  let expired = false;
  const close = () => active?.close();
  signal.addEventListener("abort", close, { once: true });
  const timeout = setTimeout(() => { expired = true; interrupt(); }, Math.max(0, account.expiresAt - now() - 10_000));
  try {
    signal.throwIfAborted();
    // The server may commit before its reply is lost. A cleanup request
    // includes this attempt's id and cannot retire a later enrollment.
    release = true;
    const enrolled = await account.post(path + "device", { platform: process.platform, requestId });
    if (enrolled.status >= 400 && enrolled.status < 500) release = false;
    if (enrolled.status === 409) throw new MirrorError("Another mirror may be running. Disconnect it before reconnecting.");
    if (enrolled.status !== 200) throw new MirrorError("Cloud workspace enrollment refused.");
    const device = binding.parse(enrolled.data);
    let root: { dev: bigint; ino: bigint } | undefined;
    const current = () => {
      if (signal.aborted || now() >= account.expiresAt || !root) return false;
      const live = lstatSync(folder, { bigint: true, throwIfNoEntry: false });
      return !!live?.isDirectory() && live.dev === root.dev && live.ino === root.ino && realpathSync(folder) === folder;
    };
    const grant = async () => {
      signal.throwIfAborted();
      const response = await account.post(path + "grant", {}, {
        [headers.deviceId]: device.deviceId, [headers.registrationId]: device.registrationId, [headers.instanceId]: device.instanceId,
      });
      signal.throwIfAborted();
      if (response.status !== 200) throw new MirrorError("Cloud sync access unavailable. Check workspace status and access.");
      const value = SyncGrantReplySchema.parse(response.data);
      if (Date.parse(value.expiresAt) <= now()) throw new MirrorError("Cloud sync grant expired.");
      return value;
    };
    let engine: SyncEngine | undefined;
    let ready = false;
    for (;;) {
      // Keep renewals and close notifications local to their own socket.
      // The engine lives across pulls and must see the current connection.
      let connection: DirectSyncConnection | undefined;
      connection = await DirectSyncConnection.connect({ grant: async () => {
        try { return await grant(); }
        catch (error) { connection?.close(); throw error; }
      }, renewMs: 30_000, dial: deps.dial ?? dial }, {
        hint() {}, closed() { if (active === connection) active = undefined; },
      });
      active = connection;
      signal.throwIfAborted();
      if (!engine) {
        requireNewFolder(folder);
        if (process.platform === "win32") createPrivateWindowsProfile(folder);
        else mkdirSync(folder, { mode: 0o700 });
        root = lstatSync(folder, { bigint: true });
        if (!current()) throw new MirrorError("Cloud mirror folder changed.");
        engine = await SyncEngine.open(folder, { accountId: account.accountId, workspaceId, deviceId: device.deviceId },
          { signal, isCurrent: () => !!active && current() });
      }
      const result = await engine.pull(connection);
      if (active !== connection || !current()) throw new MirrorError("Cloud mirror interrupted.");
      connection.close();
      active = undefined;
      if (result.state !== "in_sync" || result.problems.length || result.skipped.length || (result.git && result.git !== "ok"))
        throw new MirrorError("Cloud mirror incomplete. Check workspace limits, Git and unsupported files.");
      if (!ready) {
        out(once ? "Cloud snapshot saved." : "Cloud mirror connected. Press Ctrl+C to stop.");
        ready = true;
      }
      if (once) break;
      if (deps.wait) await deps.wait(30_000);
      else await sleep(30_000, undefined, { signal });
    }
    return 0;
  } catch (error) {
    if (expired) throw new MirrorError("Login needs renewal. Run connect again.");
    if (signal.aborted) { out("Cloud mirror stopped."); return 0; }
    throw error;
  } finally {
    clearTimeout(timeout);
    process.off("SIGTERM", interrupt);
    process.off("SIGINT", interrupt);
    signal.removeEventListener("abort", close);
    close();
    if (release) await end(requestId);
  }
}

export async function runCloudCli(args: readonly string[], deps: Dependencies = {}) {
  const [command, flag, id, preview, lease, destination, folder, option] = args;
  const out = deps.out ?? console.log;
  if (!id || !z.uuid().safeParse(id).success || flag !== "--cloud" || preview !== "--preview" || !lease ||
      !(command === "disconnect" && args.length === 5 || command === "connect" && destination === "--folder" && folder &&
        isAbsolute(folder) && resolve(folder) === folder && (args.length === 7 || (args.length === 8 && option === "--once")))) {
    out(usage);
    return 2;
  }
  try {
    return await runCliAccount(["whoami", preview, lease], deps, account => mirror(account, id.toLowerCase(), folder, option === "--once", deps));
  } catch (error) {
    out(error instanceof MirrorError ? error.message : "Cloud mirror unavailable. Check access, the destination and the Dev preview.");
    return 1;
  }
}
