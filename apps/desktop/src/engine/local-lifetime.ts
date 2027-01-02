import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ZerosEngine } from "./zeros-engine";
import { isLocalDevelopmentRuntime } from "./runtime";

declare const __ZEROS_INSTALLED_DEV_PROFILE__: boolean | undefined;

// The compiled sidecar defines this for every channel, including false on releases.
export function lifetimeRequested(): boolean {
  return typeof __ZEROS_INSTALLED_DEV_PROFILE__ === "undefined" &&
    process.platform === "darwin" && isLocalDevelopmentRuntime() &&
    process.argv.includes("--local-lifetime");
}

export const changeLifetime = '{"type":"host.changeLifetime"}';
export type LifetimeReply = (line: string) => void;
export const stopped = '{"type":"engine.lifetimeStopped"}\n';

// The sidecar has no desktopEndpoint. Read the same engine-owned admission
// state there, including parked questions that need no power assertion.
export function lifetimeIdle(engine: ZerosEngine): boolean {
  return engine["isProfileIdle"]() && engine["workingChatCount"]() === 0 &&
    !engine["pendingQuestionRequests"].size && !engine["pendingPermissionRequests"].size &&
    ![...engine["localQueues"].values()].some(queue => [...queue.values()].some(Boolean));
}

export async function prepareLifetimeStop(
  idle: () => boolean,
  checkpoint: () => Promise<void>,
  reply: LifetimeReply,
  stop: () => void,
) {
  const check = () => {
    if (idle()) return;
    reply('{"type":"engine.lifetimeBusy"}\n');
    throw new Error("Local work is pending");
  };
  check();
  try {
    await checkpoint();
  } catch (error) {
    reply('{"type":"engine.lifetimeFailed"}\n');
    throw error;
  }
  // Enter stop synchronously before another request can be admitted.
  check();
  stop();
}

// This request follows all earlier saves on the same ordered private pipe.
export function vaultReceipts(reply: LifetimeReply) {
  let receive: ((line: string) => void) | undefined;
  return {
    accept(line: string) { receive?.(line); },
    confirmed(snapshot: object) {
      const id = randomUUID();
      const digest = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      return new Promise<boolean>((resolve, reject) => {
        const timer = setTimeout(() => { receive = undefined; reject(new Error("Missing vault receipt")); }, 5000);
        const response = (clean: boolean) => JSON.stringify({ type: "host.lifetimeVault", id, clean });
        receive = line => {
          const clean = line === response(true);
          if (!clean && line !== response(false)) return;
          clearTimeout(timer);
          receive = undefined;
          resolve(clean);
        };
        reply(JSON.stringify({ type: "engine.lifetimeVault", id, digest }) + "\n");
      });
    },
  };
}

export function prepareSidecarStop(engine: ZerosEngine, reply: LifetimeReply, stop: () => void,
  confirmed: (snapshot: object) => Promise<boolean>) {
  let unchanged = () => true;
  return prepareLifetimeStop(
    () => lifetimeIdle(engine) && unchanged(),
    async () => {
      await engine["checkpointProfile"]();
      const vault = engine["mcpVault"];
      if (!vault) {
        unchanged = () => !engine["mcpVault"] && !engine["vaultTransactionCount"];
        return;
      }
      const seeded = await Promise.race([
        engine["mcpVaultSeeded"].then(() => true),
        new Promise<boolean>(resolve => setImmediate(() => resolve(false))),
      ]);
      if (!seeded || engine["vaultTransactionCount"]) throw new Error("Vault unavailable");
      const timer = engine["vaultPersistTimer"];
      if (timer) clearTimeout(timer);
      engine["vaultPersistTimer"] = null;
      const snapshot = vault.snapshot();
      unchanged = () => engine["mcpVault"] === vault && !engine["vaultTransactionCount"] &&
        !engine["vaultPersistTimer"] && isDeepStrictEqual(snapshot, vault.snapshot());
      try {
        if (await confirmed(snapshot)) return;
        if (!unchanged()) {
          unchanged = () => false;
          return;
        }
        await engine["vaultConfirmation"].persist(snapshot);
      } catch (error) {
        // The failed checkpoint must not swallow the ordinary debounced save.
        if (timer) engine["scheduleVaultPersist"]();
        throw error;
      }
    }, reply,
    () => {
      engine["local"].replaceDesktopAuthority(randomBytes(32).toString("hex"), []);
      stop();
    },
  );
}
