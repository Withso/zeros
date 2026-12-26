import { expect, it } from "vitest";
import { openAttachmentPicker } from "../ui-smoke-remote-return.mjs";

it("catches the first ⌘U when Chromium takes a round trip to start intercepting file dialogs", async () => {
  const actions: string[] = [];
  const chooser = {};
  const opened = Promise.withResolvers<typeof chooser>();
  let intercepting = false;
  const page = {
    async waitForEvent(event: string) {
      expect(event).toBe("filechooser");
      await Promise.resolve();
      intercepting = true;
      return opened.promise;
    },
    keyboard: {
      async press(key: string) {
        actions.push(key);
        if (!intercepting) throw new Error("Chromium cancelled the unobserved picker");
        opened.resolve(chooser);
      },
    },
  };
  const box = { async click() { actions.push("click"); } };

  expect(await openAttachmentPicker(page, box)).toBe(chooser);
  expect(actions).toEqual(["click", "Meta+U"]);
});
