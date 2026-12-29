import type { OpenDialogOptions, OpenDialogReturnValue } from "electron";

export async function pickApplication(
  show: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>,
  action: "Add" | "Block",
): Promise<string | null> {
  const result = await show({
    title: action + " an app",
    buttonLabel: action,
    defaultPath: "/Applications",
    properties: ["openFile"],
    filters: [{ name: "Applications", extensions: ["app"] }],
  });
  return !result.canceled && result.filePaths.length === 1 ? result.filePaths[0] ?? null : null;
}
