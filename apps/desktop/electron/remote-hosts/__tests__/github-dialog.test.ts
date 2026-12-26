import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";
import { githubDialog } from "../github-dialog";

const showMessageBox = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ dialog: { showMessageBox } }));

it("requires an explicit Allow from the same open window and treats Escape and close as Cancel", async () => {
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as BrowserWindow;
  let current = true;
  const ask = githubDialog(window, () => current);
  expect(await githubDialog(null, () => true)("Lab", "Site", "owner/web")).toBe(false);
  showMessageBox.mockResolvedValueOnce({ response: 1 });
  expect(await ask("Lab", "Site", "owner/web")).toBe(false);
  expect(showMessageBox).toHaveBeenCalledWith(window, expect.objectContaining({
    message: "Use GitHub on Lab?",
    detail: "Site on Lab\n\nWhen you push or fetch there, Lab gets access to owner/web as you, for up to 10 minutes.",
    buttons: ["Allow", "Cancel"], cancelId: 1,
  }));
  showMessageBox.mockResolvedValueOnce({ response: 0 });
  expect(await ask("Lab", "Site", "owner/web", true)).toBe(true);
  expect(showMessageBox).toHaveBeenLastCalledWith(window, expect.objectContaining({
    detail: "Site on Lab\n\nYour agents and terminals there can use owner/web on GitHub as you, until you stop it in Settings › GitHub.",
  }));
  showMessageBox.mockImplementationOnce(async () => { window.emit("closed"); return { response: 0 }; });
  expect(await ask("Lab", "Site", "owner/web")).toBe(false);
  current = false;
  expect(await ask("Lab", "Site", "owner/web")).toBe(false);
  expect(showMessageBox).toHaveBeenCalledTimes(3);
});
