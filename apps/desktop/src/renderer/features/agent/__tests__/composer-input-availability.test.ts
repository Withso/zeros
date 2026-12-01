import { describe, expect, it } from "vitest";
import { filesToAttachments } from "../composer-editor/attachment-io";

describe("composer input availability", () => {
  it("names a blank image before validating or staging it", async () => {
    const [attachment] = await filesToAttachments([new File(["image"], "", { type: "image/png" })], {
      agentName: null, agentSupportsImage: true, modelId: null,
    });
    expect(attachment).toMatchObject({ name: "pasted-image.png", validation: { ok: true } });
    expect(attachment.sourceFile).toBeDefined();
  });
});
