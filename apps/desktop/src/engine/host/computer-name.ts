import { hostname } from "node:os";
import { RemoteDeviceNameSchema } from "@zeros/protocol/remote-pairing";

/** The name `zeros setup` offers for this computer: its host name without `.local`. Undefined when that can't be a device's name. */
export const offeredComputerName = (name = hostname()): string | undefined =>
  RemoteDeviceNameSchema.safeParse(name.replace(/\.local$/, "").slice(0, 64)).data;

/** What `zeros setup` proposes: that name, or a word where it is only an ID, as a cloud's machine has one. */
export function nameForSetup(platform: NodeJS.Platform = process.platform, name = hostname()): string {
  const first = name.split(".")[0]!, word = (first.match(/[a-z]{3,}/gi) ?? []).some(letters => /[^a-f]/i.test(letters));
  const id = first === "localhost" || (first.length >= 8 && /\d/.test(first) && !word);
  return (id ? undefined : offeredComputerName(name)) ?? ({ darwin: "my-mac", win32: "my-pc" } as Partial<Record<NodeJS.Platform, string>>)[platform] ?? "linux-server";
}
