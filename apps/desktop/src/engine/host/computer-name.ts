import { hostname } from "node:os";
import { RemoteDeviceNameSchema } from "@zeros/protocol/remote-pairing";

/** The name `zeros setup` offers for this computer: its host name without `.local`. Undefined when that can't be a device's name. */
export const offeredComputerName = (name = hostname()): string | undefined =>
  RemoteDeviceNameSchema.safeParse(name.replace(/\.local$/, "").slice(0, 64)).data;
