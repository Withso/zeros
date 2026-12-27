import {
  chooseOpenApp, forgetOpenApp, openPathWithApp, removeOpenApp, type DetectedOpenApp,
} from "../platform/open-apps";
import { canOpenPathLocally } from "../platform/app";
import { toast } from "../shared/ui/primitives/elements";

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

export async function removeApp(app: DetectedOpenApp) {
  try {
    const undo = await removeOpenApp(app.id);
    toast.success(`Removed ${app.name}.`, {
      action: {
        label: "Undo",
        onClick: () => undo().catch(() => toast.error(`Couldn't restore ${app.name}.`)),
      },
    });
  } catch {
    toast.error(`Couldn't remove ${app.name}.`);
  }
}

export function openAppFailure(app: DetectedOpenApp, kind: "file" | "folder", error: unknown) {
  switch (errorCode(error)) {
    case "targetGone":
      return toast.error(`This ${kind} is gone.`);
    case "openTimeout":
      return toast.error(`${app.name} isn't responding.`);
    case "appGone":
      forgetOpenApp(app.id);
      return toast.error(`${app.name} isn't on this Mac any more.`);
    default:
      return toast.error(`Couldn't open this ${kind} in ${app.name}.`, {
        action: app.added ? { label: "Remove", onClick: () => void removeApp(app) } : undefined,
      });
  }
}

export async function addAppAndOpen(path: string) {
  if (!canOpenPathLocally(path)) return;
  try {
    const choice = await chooseOpenApp();
    if (!choice) return;
    const { app, unsaved } = choice;
    try {
      await openPathWithApp(app.id, path);
      if (unsaved) toast.error(`${app.name} opened, but couldn't be added to the list.`);
    } catch (error) {
      openAppFailure(app, "folder", error);
    }
  } catch (error) {
    switch (errorCode(error)) {
      case "ownApp": return toast.error("You can't add Zeros.");
      case "appLimit": return toast.error("You can add up to 50 apps.");
      default: return toast.error("That app can't be added.");
    }
  }
}
