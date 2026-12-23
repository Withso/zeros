import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import { z } from "zod";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "../../src/engine/host/private-file";
import { attachMacControl } from "../sidecar";
import type { MachineRequest } from "./device-registration";
import type { RemoteHostsIdentity } from "./service";
import { DesktopMacAccess } from "./mac-access";
import { MacControl } from "./mac-control";
import { ownMacDevices } from "./mac-devices";

/** The first account to switch it on here has the file an older app knows. Each later one has its own. */
const SHARED = "personal-remote-access.json", ANSWERS = /^personal-remote-access(-[0-9a-f-]{36})?\.json$/;
/** There while the login item is being changed. Found at a start, that was cut short. Never one of ANSWERS, which decide whether the item goes. */
const CHANGING = "remote-access-login-item";
const saved = z.strictObject({
  account: z.uuid(), base: z.string(), origin: z.string(),
  selection: z.union([z.literal("all"), z.array(z.uuid()).max(1000)]),
});

export async function macDesktop(options: {
  owner: RemoteHostsIdentity; current(): boolean; settled(): Promise<void>; request: MachineRequest; origin: string; base: string;
  /** It went off without anybody here switching it. */
  changed(): void;
  devicesChanged(): void;
}) {
  const { owner: { account }, base, origin, current, settled } = options;
  await settled();
  if (!current()) throw new Error("Remote access unavailable");
  const root = app.getPath("userData");
  const read = (file: string) => {
    const text = readPrivateFile(root, file, 64 * 1024);
    return text ? saved.parse(JSON.parse(text)) : undefined;
  };
  const own = `personal-remote-access-${account}.json`;
  const answer = () => {
    const shared = read(SHARED);
    return shared?.account === account ? { file: SHARED, value: shared } : { file: shared || existsSync(join(root, own)) ? own : SHARED, value: read(own) };
  };
  const changing = (now: boolean) => {
    // On a full disk the answer must still go.
    try { if (now) writePrivateFile(root, CHANGING, "", { exclusive: false }); else removePrivateFile(root, CHANGING); } catch { /* Only a crash meanwhile would need it. */ }
  };
  const login = (openAtLogin: boolean) => {
    if (openAtLogin) changing(true);
    // Another account here may still need it.
    if (openAtLogin || !readdirSync(root).some(name => ANSWERS.test(name))) app.setLoginItemSettings({ openAtLogin });
    if (!openAtLogin) changing(false);
  };
  let hostId: string | null | undefined;
  const send = attachMacControl(message => { void control.accept(message).catch(() => undefined); }, () => {
    void access.resume();
    options.devicesChanged();
  });
  const control = new MacControl({ account, base, origin, send, request: options.request, current, settled, outcome: refused => access.settled(refused),
    devicesChanged: options.devicesChanged, identified: id => { hostId = id; }, removed: () => { void access.disable().catch(() => undefined).finally(() => {
      options.changed();
      options.devicesChanged();
    }); } });
  const access = new DesktopMacAccess({
    login,
    apply: (selection, pressed) => control.apply(selection, pressed),
    remember(selection) {
      const { file } = answer();
      if (!selection) {
        changing(true);
        removePrivateFile(root, file);
      } else {
        writePrivateFile(root, file, JSON.stringify({ account, base, origin, selection }), { exclusive: false });
        changing(false);
      }
    },
  });
  if (existsSync(join(root, CHANGING))) try { login(false); } catch { /* At the next start. */ }
  const { value: prior } = answer();
  void access.restore(prior && account === prior.account && origin === prior.origin && base === prior.base ? prior.selection : null);
  return { access, hostId: () => hostId, devices: ownMacDevices(control, options.request) };
}
