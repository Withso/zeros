import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { filesToAttachments } from "../composer-editor/attachment-io";

describe("composer input availability", () => {
  it.each(["Personal Local", "organization Local", "Cloud"])("can compact a loaded idle chat with an empty draft in %s", () => {
    const source = readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8");
    const disabled = source.match(/compactDisabled=\{([^}]+)\}/)?.[1];
    expect(disabled).toBeDefined();
    const read = new Function("composerStreaming", "canSend", "session", `return ${disabled};`);
    expect(read(false, false, { status: "ready", sessionId: "existing" })).toBe(false);
    expect(read(true, true, { status: "ready", sessionId: "existing" })).toBe(true);
    expect(read(false, true, { status: "warming" })).toBe(true);
  });

  it("names a blank image before validating or staging it", async () => {
    const [attachment] = await filesToAttachments([new File(["image"], "", { type: "image/png" })], {
      agentName: null, agentSupportsImage: true, modelId: null,
    });
    expect(attachment).toMatchObject({ name: "pasted-image.png", validation: { ok: true } });
    expect(attachment.sourceFile).toBeDefined();
  });
});
