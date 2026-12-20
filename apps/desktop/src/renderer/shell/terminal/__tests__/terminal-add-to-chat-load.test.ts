// @vitest-environment node
import { expect, it } from "vitest";

// Settings and other node-environment suites import the terminal view, which
// imports the Add to chat popup; loading it must not need a DOM.
it("loads the terminal's Add to chat popup without a DOM", async () => {
  expect(typeof DOMRect).toBe("undefined");
  const mod = await import("../terminal-add-to-chat");
  expect(mod.TerminalAddToChat).toBeTypeOf("function");
});
