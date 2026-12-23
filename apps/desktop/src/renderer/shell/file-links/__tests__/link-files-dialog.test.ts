// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControlPlaneError } from "../../../features/team/control-plane";
import { openLinkFiles, readLinkFiles, closeLinkFiles } from "../../../platform/link-files-signal";
import { LinkFilesDialogHost } from "../link-files-dialog";
import { fileLink, id, me, workspace } from "./fixtures";

const links = vi.hoisted(() => ({ listFileLinks: vi.fn(), createFileLink: vi.fn(), addToFileLink: vi.fn(), resumeFileLink: vi.fn() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const catalog = vi.hoisted(() => ({ docs: [] as unknown[] }));
vi.mock("../../../platform/file-links", () => links);
vi.mock("../../../platform/team-sharing-state", () => ({ useMyUserId: () => me }));
vi.mock("../../../state/cloud-workspace-catalog", () => ({ subscribeCloudWorkspaces: () => () => {}, getCloudWorkspaceDocuments: () => catalog.docs }));
vi.mock("../../../shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast }));

let root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  catalog.docs = [workspace(7, "New API"), workspace(9, "Fix export"), workspace(5, "Docs", { ownerUserId: id(1) })];
  for (const call of [...Object.values(links), ...Object.values(toast)]) call.mockReset().mockResolvedValue(undefined);
  links.listFileLinks.mockResolvedValue([]);
  links.createFileLink.mockResolvedValue(fileLink(1, 7, 9));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(LinkFilesDialogHost)));
  await act(async () => openLinkFiles({ source: { workspaceId: id(7) }, path: "src/api", folder: true }));
});
afterEach(async () => {
  await act(async () => { closeLinkFiles(); root.unmount(); });
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});
const dialog = () => document.querySelector("[role='dialog']");
const press = (times = 1) => act(async () => {
  const button = [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")].find(button => button.textContent === "Link")!;
  for (let time = 0; time < times; time++) button.click();
});
const refused = (code: string) => new ControlPlaneError(409, code, "refused");

it("links to the only other workspace once, however often it is pressed", async () => {
  expect(dialog()!.textContent).toContain("w-9 · Fix export");
  await press(2);
  expect(links.createFileLink.mock.calls).toEqual([[{ workspaceId: id(7) }, { workspaceId: id(9) }, { folders: ["src/api"] }]]);
  expect(toast.success.mock.calls).toEqual([["Linked to w-9"]]);
  expect(readLinkFiles()).toBeNull();
  expect(dialog()).toBeNull();
});

it.each(["active", "stopped", "paused"] as const)("adds to the link they have (%s)", async state => {
  const held = fileLink(1, 7, 9, { state });
  links.listFileLinks.mockResolvedValue([fileLink(2, 9, 7), held]);
  links.addToFileLink.mockResolvedValue({ ...held, state: state === "stopped" ? "active" : state });
  await press();
  expect(links.resumeFileLink.mock.calls).toEqual(state === "stopped" ? [[held.id]] : []);
  expect(links.addToFileLink.mock.calls).toEqual([[held.id, { folders: ["src/api"] }]]);
  expect(links.createFileLink).not.toHaveBeenCalled();
  expect(toast.success.mock.calls).toEqual([[state === "paused" ? "Linked to w-9. The link is paused." : "Linked to w-9"]]);
});

it("says in the dialog why it was refused, and links at the next press", async () => {
  links.createFileLink.mockRejectedValueOnce(refused("file_link_limit")).mockRejectedValueOnce(refused("file_link_destination_in_use")).mockRejectedValueOnce(new TypeError("offline"));
  await press();
  expect(dialog()!.textContent).toContain("You have 20 links, the most you can have. Remove one first.");
  links.listFileLinks.mockResolvedValue([fileLink(2, 5, 9)]);
  await press();
  expect(dialog()!.textContent).toContain("w-9 already gets src/api from w-5.");
  expect(dialog()!.textContent).not.toContain("20 links");
  await press();
  expect(dialog()!.textContent).toContain("Couldn’t link src/api.");
  expect(toast.success).not.toHaveBeenCalled();
  await press();
  expect(dialog()).toBeNull();
  expect(toast.success).toHaveBeenCalledOnce();
});
