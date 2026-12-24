// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFileLinks, type FileLinks } from "../use-file-links";
import { fileLink, id } from "./fixtures";

const calls = vi.hoisted(() => ({ listFileLinks: vi.fn(), pauseFileLink: vi.fn(), resumeFileLink: vi.fn(), removeFileLink: vi.fn(), takeFromFileLink: vi.fn() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("../../../platform/file-links", () => calls);
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast }));

let root: Root, files: FileLinks;
function Probe({ workspace, active }: { workspace: string; active: boolean }) { files = useFileLinks(workspace, active); return null; }
const show = (workspace: number, active = true) => act(async () => root.render(createElement(Probe, { workspace: id(workspace), active })));
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const call of [...Object.values(calls), ...Object.values(toast)]) call.mockReset().mockResolvedValue(undefined);
  root = createRoot(document.createElement("div"));
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("reads a workspace's own links every 15 seconds while its details are open, and keeps them when a read fails", async () => {
  calls.listFileLinks.mockResolvedValueOnce([fileLink(1, 7, 9), fileLink(2, 5, 7), fileLink(3, 5, 9)]).mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
  await show(7);
  expect(files.links.map(link => link.id)).toEqual([fileLink(1, 7, 9).id, fileLink(2, 5, 7).id]);
  await tick(15_000);
  expect(calls.listFileLinks).toHaveBeenCalledTimes(2);
  expect(files.links).toHaveLength(2);
  await tick(15_000);
  expect(files.links).toHaveLength(0);
  await show(7, false);
  await tick(60_000);
  expect(calls.listFileLinks).toHaveBeenCalledTimes(3);
});

it("doesn't ask again where Zeros has no file links", async () => {
  calls.listFileLinks.mockResolvedValue(null);
  await show(7);
  await tick(60_000);
  expect(calls.listFileLinks).toHaveBeenCalledOnce();
  expect(files.links).toEqual([]);
});

it("shows no workspace another one's links, also when that answer comes late", async () => {
  let late!: (links: unknown[]) => void;
  calls.listFileLinks.mockReturnValueOnce(new Promise(resolve => { late = resolve; })).mockResolvedValue([fileLink(1, 9, 12)]);
  await show(7);
  await show(9);
  await act(async () => late([fileLink(2, 7, 9)]));
  expect(files.links.map(link => link.id)).toEqual([fileLink(1, 9, 12).id]);
});

it("does one thing at a time, says when it failed, and removes a link with its last file", async () => {
  const link = fileLink(1, 7, 9), two = fileLink(1, 7, 9, { files: [{ path: "a.ts", status: "confirmed", reason: null }] });
  calls.listFileLinks.mockResolvedValue([link]);
  await show(7);
  let fail!: (error: Error) => void;
  calls.pauseFileLink.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  await act(async () => files.pause(link));
  await act(async () => files.remove(link));
  expect(calls.removeFileLink).not.toHaveBeenCalled();
  await act(async () => fail(new Error("offline")));
  expect(toast.error.mock.calls).toEqual([["Couldn’t pause this link."]]);
  expect(files.links).toHaveLength(1);
  await act(async () => files.take(two, "a.ts", { paths: ["a.ts"] }));
  expect(calls.takeFromFileLink.mock.calls).toEqual([[two.id, { paths: ["a.ts"] }]]);
  expect(calls.removeFileLink).not.toHaveBeenCalled();
  await act(async () => files.take(link, "src/api", { folders: ["src/api"] }));
  expect(calls.removeFileLink.mock.calls).toEqual([[link.id]]);
  expect(toast.success.mock.calls).toEqual([["Link removed. The files stay."]]);
});
