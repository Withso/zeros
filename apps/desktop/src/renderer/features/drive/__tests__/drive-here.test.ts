import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import type { DriveVersion } from "../../../platform/drive";

vi.mock("../drive-cloud-state", () => ({
  FileArriving: () => null,
  useWriters: () => ({ name: () => "You", agentOf: () => null }),
}));
const { DriveHistory } = await import("../drive-file-page");

const version = (number: number, here?: true): DriveVersion => ({
  versionId: `v${number}`,
  number,
  kind: "saved",
  who: "person",
  chatId: null,
  when: number,
  bytes: 1,
  here,
});
const history = (versions: DriveVersion[]) =>
  renderToStaticMarkup(
    createElement(DriveHistory, {
      fileId: "f",
      versions,
      more: false,
      failed: false,
      onRetry: () => {},
      shown: "v4",
      titles: new Map(),
      onPick: () => {},
      onRestore: () => {},
      listRef: null,
    }),
  );

it("keeps versions from before sharing apart and never offers to restore them for everybody", () => {
  const [shared, here] = history([version(4), version(3), version(2, true), version(1, true)]).split(
    "Only on this Mac",
  );
  expect(shared!.match(/aria-label="Restore the version/g)).toHaveLength(1);
  expect(here!.match(/aria-label="Download the version/g)).toHaveLength(2);
  expect(here).not.toContain("Restore");
});

it("has no such part without them", () => {
  expect(history([version(2), version(1)])).not.toContain("Only on this Mac");
});
