import { app } from "electron";
import { z } from "zod";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "../../src/engine/host/private-file";
import { attachMacControl } from "../sidecar";
import type { MachineRequest } from "./device-registration";
import type { RemoteHostsIdentity } from "./service";
import { DesktopMacAccess } from "./mac-access";
import { MacControl } from "./mac-control";

const file = "personal-remote-access.json";
const saved = z.strictObject({
  account: z.uuid(), base: z.string(), origin: z.string(),
  selection: z.union([z.literal("all"), z.array(z.uuid()).max(1000)]),
});

export async function macDesktop(options: {
  owner: RemoteHostsIdentity; current(): boolean; settled(): Promise<void>; request: MachineRequest; origin: string; base: string;
}) {
  const { owner: { account }, base, origin, current, settled } = options;
  await settled();
  if (!current()) throw new Error("Remote access unavailable");
  const root = app.getPath("userData");
  const send = attachMacControl(message => { void control.accept(message).catch(() => undefined); }, () => { void access.resume(); });
  const control = new MacControl({ account, base, origin, send, request: options.request, current, settled, outcome: refused => access.settled(refused) });
  const access = new DesktopMacAccess({
    login: openAtLogin => app.setLoginItemSettings({ openAtLogin }),
    apply: selection => control.apply(selection),
    remember(selection) {
      if (!selection) removePrivateFile(root, file);
      else writePrivateFile(root, file, JSON.stringify({ account, base, origin, selection }), { exclusive: false });
    },
  });
  const text = readPrivateFile(root, file, 64 * 1024);
  const prior = text ? saved.parse(JSON.parse(text)) : undefined;
  const own = prior && account === prior.account && origin === prior.origin && base === prior.base;
  void access.restore(own ? prior.selection : null);
  return access;
}
