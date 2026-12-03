import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { SimulatorDevice } from "@zeros/protocol/simulators";

import { DeviceScreen } from "../local-simulator-tab";

const PIXEL: SimulatorDevice = {
  id: "Pixel_10_API_37",
  platform: "android",
  name: "Pixel 10",
  osLabel: "Android 17",
  formFactor: "phone",
  state: "shutdown",
  bootedByZeros: false,
};

it("shows the retained Android startup error beside the restart action", () => {
  const markup = renderToStaticMarkup(
    createElement(DeviceScreen, {
      device: PIXEL,
      screen: { width: 360, height: 800 },
      turns: 0,
      active: true,
      live: false,
      agentInControl: false,
      push: () => undefined,
      bootError: "the emulator did not start in time",
    }),
  );

  expect(markup).toContain("the emulator did not start in time");
  expect(markup).toContain('role="alert"');
  expect(markup).toContain("Start");
});
