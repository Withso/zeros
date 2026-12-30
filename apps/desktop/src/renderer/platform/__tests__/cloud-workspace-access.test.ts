import { afterEach, expect, it } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { browserFrameName } from "../../features/browser/browser-frame-name";
import { cloudWorkspaceKey } from "../bridge/cloud-workspace-key";
import { setRemoteRouter, type RemoteRouter } from "../bridge/remote-router";
import { pagesOfAnotherComputer, previewUnavailable, workspaceOnThisComputer, workspacePreviewAvailable } from "../cloud-workspace-access";

const id = (part: string) => `${part.repeat(8)}-1111-4111-8111-111111111111`;
const cloud = cloudWorkspaceKey({ organizationId: id("a"), workspaceId: id("b") });
const studio = remoteWorkspaceKey({ hostId: id("c"), workspaceId: id("d") }), older = remoteWorkspaceKey({ hostId: id("e"), workspaceId: id("d") });
const at = (folder: string) => [workspaceOnThisComputer(folder), pagesOfAnotherComputer(folder), workspacePreviewAvailable(folder), previewUnavailable(folder)];

afterEach(() => setRemoteRouter(null));

it("shows pages of Local, and of another computer only once it says it opens them here", () => {
  expect(at("/repo")).toEqual([true, false, true, null]);
  const elsewhere = [false, false, false, "Previews aren’t available on other computers yet"];
  expect([at(studio), at(older)]).toEqual([elsewhere, elsewhere]);
  // Whatever a computer says, it says it of its own workspaces.
  setRemoteRouter({ opensPages: folder => folder !== older } as RemoteRouter);
  expect(at(studio)).toEqual([false, true, true, null]);
  expect(at(older)).toEqual(elsewhere);
  expect(at(cloud)).toEqual([false, false, false, "Previews aren’t available in cloud workspaces yet"]);
  expect(at("/repo")).toEqual([true, false, true, null]);
});

it("names a tab's frame as one of another computer also where its pages open here", () => {
  setRemoteRouter({ opensPages: () => true } as unknown as RemoteRouter);
  expect(["/repo", undefined, cloud, studio].map(folder => browserFrameName("tab-1", folder)))
    .toEqual(["zeros-browser-tab-1", "zeros-browser-tab-1", "zeros-browser-elsewhere:tab-1", "zeros-browser-elsewhere:tab-1"]);
});
