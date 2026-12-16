// @vitest-environment jsdom

import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { RunAction } from "@zeros/protocol/run-actions";
import type { WorkspaceRunActionStatus } from "../../../../platform/git";
import { observeRunStatuses, runFailureShown } from "../../../terminal/run-failure-store";
import { RunActionOverlay } from "../terminal-tab";

const action: RunAction = { id: "dev", name: "Dev", command: "pnpm dev", icon: "play" };
const failed: WorkspaceRunActionStatus = { state: "failed", live: true, oneShot: true, startedAt: 1, endedAt: 2 };

it.each([
  ["Local", "/fixture/run-failure-ack"],
  ["Cloud", "cloud://11111111-1111-4111-8111-111111111111/55555555-5555-4555-8555-555555555555"],
])("clears a row's Run failed only once the failed Run tab is on screen (%s)", async (_label, folderKey) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observeRunStatuses(folderKey, {});
  observeRunStatuses(folderKey, { dev: failed });
  expect(runFailureShown(folderKey)).toBe(true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (visible: boolean) => act(async () => root.render(h(RunActionOverlay, {
    folderKey, action, session: null, status: failed, runStatusesReady: true, runStatusesFailed: false, visible, onStart: () => {},
  })));
  await render(false);
  expect(runFailureShown(folderKey)).toBe(true);
  await render(true);
  expect(runFailureShown(folderKey)).toBe(false);
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
