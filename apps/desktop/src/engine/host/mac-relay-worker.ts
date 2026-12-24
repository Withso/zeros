import { createPrivateKey } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { relayEndpoint } from "../../../electron/remote-hosts/relay-target";
import { encoded } from "@zeros/protocol/relay/credentials";
import { RelayConnector, RelayRefusedError } from "../../../electron/remote-hosts/relay-connector";
import { RelayChildLink } from "../transport/relay-child";
import { askDirectoryAt } from "./directory-requests";
import { serveDirectory } from "./mac-directory";
import { deviceSigner } from "./device-keys";
import { persistentRefusal, RelayRetry, type RelayAttempt } from "./relay-retry";
import { provisionRoom, Refused, room, type Room } from "./relay-room";

const start = z.strictObject({
  channel: z.literal("mac-relay"), action: z.literal("start"), origin: z.string().max(256),
  directoryOrigin: z.url({ protocol: /^https$/ }).max(2048), saved: room.nullable(), token: encoded(32),
});
const issuerReply = z.strictObject({ status: z.int(), data: z.unknown() });

/** The inherited IPC channel is the only way into this process. It has
 * neither a profile path nor an account token or a host signing key. */
export async function runMacRelay() {
  if (!process.connected || !process.send) throw new Error("Missing Relay channel");
  const stop = new AbortController();
  const { signal } = stop;
  process.once("disconnect", () => process.exit(0));
  const first = await new Promise<unknown>(resolve => process.once("message", resolve));
  const { origin, directoryOrigin, saved, token } = start.parse(first);
  serveDirectory(process, data => process.send!(data), askDirectoryAt(directoryOrigin));
  if (saved && saved.origin !== origin) throw new Error("Unexpected Relay");
  const link = new RelayChildLink(process);
  let sequence = 0;
  const call = (action: string, value?: unknown) => new Promise<unknown>((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => { process.off("message", receive); reject(new Error("No answer")); }, 30_000);
    const receive = (message: unknown) => {
      if (!message || typeof message !== "object" || !("channel" in message) || message.channel !== "mac-relay") return;
      process.off("message", receive);
      clearTimeout(timeout);
      const parsed = z.strictObject({ channel: z.literal("mac-relay"), id: z.literal(id), value: z.unknown().optional() }).safeParse(message);
      if (parsed.success) resolve(parsed.data.value);
      else reject(new Error("Invalid answer"));
    };
    process.on("message", receive);
    process.send!({ channel: "mac-relay", id, action, ...(value === undefined ? {} : { value }) });
  });
  await call("ready");
  if (!relayEndpoint({ account: { origin } }).origin.startsWith("https://")) throw new Error("Unexpected Relay");
  const account = { origin };
  let known = saved, attached = false;
  const reserve = async () => {
    const refusals = new RelayRetry();
    for (;;) {
      try {
        if (known?.registered) return known;
        const save = async (room: Room) => { await call("save", room); known = room; };
        const room = await provisionRoom(async (action, body) => issuerReply.parse(await call(action, body)), { account }, known, save, signal);
        if (room.registered) await save(room);
        return room;
      } catch (error) {
        const limit = error instanceof Refused ? error.limit : undefined, reason = limit && limit !== "unsigned" ? limit : "other";
        await call("refused", reason);
        // As a refused proof: every new reservation counts toward the account's hourly limit. One that Relay can't
        // read yet, as while it is being deployed, does not.
        await sleep(refusals.next(limit === "unsigned" ? { kind: "failed" } : { kind: "refused", status: 403, notice: reason }), undefined, { signal });
      }
    }
  };
  // One schedule for all its rooms, so a room refused again and again is not reserved every second.
  const retry = new RelayRetry();
  while (!signal.aborted) {
    const record = await reserve();
    const roomKey = deviceSigner(createPrivateKey({ key: Buffer.from(record.key, "base64url"), format: "der", type: "pkcs8" }));
    const { roomId, slot } = record;
    // A room Relay no longer knows is reserved again under the same id and key.
    if (!attached) await call("attach", { roomId, roomKey: roomKey.publicKey });
    attached = true;
    for (let gone = false; !gone && !signal.aborted;) {
      let connector: RelayConnector | undefined;
      let attempt: RelayAttempt = { kind: "failed" };
      try {
        connector = await RelayConnector.connect({ enabled: true, account, token, link, roomId, roomKey, slot, signal, runtimeDir: "" });
        if (await call("publish") !== true) throw new Error("Not published");
        if (!record.registered) {
          await call("save", { ...record, registered: true });
          record.registered = true;
        }
        attempt = { kind: "connected" };
        await connector.ended;
      } catch (error) {
        connector?.stop();
        if (error instanceof RelayRefusedError) {
          attempt = { kind: "refused", status: error.status, notice: error.notice };
          gone = error.status === 410 && error.notice === "room-unknown";
          if (gone) {
            known = { ...record, registered: false, ...(record.registered && { expired: true as const }) };
            await call("save", known);
          } else if (persistentRefusal(error.status)) await call("refused", "other");
        }
      }
      await sleep(retry.next(attempt), undefined, { signal });
    }
  }
}
