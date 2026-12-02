import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { SimulatorHubSnapshot } from "@zeros/protocol/simulators";

import { SimulatorSetupScreen } from "../simulator-setup-screen";

it("wraps simulator setup labels instead of clipping them in a narrow pane", () => {
  const snapshot: SimulatorHubSnapshot = {
    version: 1,
    devices: [],
    setup: [
      {
        platform: "android",
        state: "runtime-missing",
        toolLabel: "Android Emulator",
        download: null,
        newDevice: null,
        creating: false,
        studioInstalled: true,
      },
    ],
    idleWarnings: [],
  };
  const markup = renderToStaticMarkup(
    createElement(SimulatorSetupScreen, {
      platform: "android",
      snapshot,
      shownElsewhere: new Set<string>(),
      active: true,
      newDevice: null,
      onAttach: () => undefined,
      onCreate: () => undefined,
    }),
  );

  expect(markup).toContain("No Android system image yet");
  expect(markup).toContain("Add a device in Android Studio");
  expect(markup).toContain("break-words text-xs leading-4.5");
  expect(markup).not.toContain("truncate text-xs leading-4.5");
});
