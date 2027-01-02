import { createHash, randomUUID } from "node:crypto";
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
export const draining = '{"type":"engine.lifetimeDraining"}\n';
export const stopped = '{"type":"engine.lifetimeStopped"}\n';

function busy(reply: LifetimeReply): never {
  reply('{"type":"engine.lifetimeBusy"}\n');
  throw new Error("Local work is pending");
}

function failed(reply: LifetimeReply, error: unknown): never {
  reply('{"type":"engine.lifetimeFailed"}\n');
  throw error;
}

export async function prepareLifetimeStop(
  idle: () => boolean,
  checkpoint: () => Promise<void>,
  reply: LifetimeReply,
  stop: () => void,
) {
  if (!idle()) busy(reply);
  try {
    await checkpoint();
  } catch (error) {
    failed(reply, error);
  }
  // Enter stop synchronously before another request can be admitted.
  if (!idle()) busy(reply);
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

export async function prepareSidecarStop(engine: ZerosEngine, reply: LifetimeReply, stop: () => void,
  confirmed: (snapshot: object) => Promise<boolean>): Promise<void> {
  const { ZerosEngine } = await import("./zeros-engine");
  const result = await ZerosEngine.prepareSidecarHandoff(engine, confirmed, stop);
  if (result === "busy") busy(reply);
  if (result !== "stopping") failed(reply, result.error);
}
