import { afterEach, describe, expect, it, vi } from "vitest";
import { filesToAttachments } from "../composer-editor/attachment-io";

describe("composer input availability", () => {
  it("names a blank image before validating or staging it", async () => {
    const [attachment] = await filesToAttachments([new File(["image"], "", { type: "image/png" })], {
      agentName: null, agentSupportsImage: true, modelId: null,
    });
    expect(attachment).toMatchObject({ name: "pasted-image.png", validation: { ok: true } });
    expect(attachment.sourceFile).toBeDefined();
  });

  describe("pasted files", () => {
    const opts = { agentName: null, agentSupportsImage: true, modelId: null, pasted: true };
    afterEach(() => vi.useRealTimers());

    it("names unnamed clipboard images with the paste time and a counter", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 11, 15, 14, 31, 22));
      const atts = await filesToAttachments([
        new File(["a"], "image.png", { type: "image/png" }),
        new File(["b"], "", { type: "image/jpeg" }),
      ], opts);
      vi.setSystemTime(new Date(2026, 11, 15, 14, 31, 23));
      const [later] = await filesToAttachments([new File(["c"], "image.png", { type: "image/png" })], opts);
      expect([...atts, later].map((a) => a.name)).toEqual([
        "Pasted image 14.31.22.png",
        "Pasted image 14.31.22 (2).jpg",
        "Pasted image 14.31.23.png",
      ]);
      expect(atts[0]!.validation.ok).toBe(true);
    });

    it("keeps real names from Finder and generic names outside a paste", async () => {
      const [finder] = await filesToAttachments([new File(["a"], "design review.png", { type: "image/png" })], opts);
      const [text] = await filesToAttachments([new File(["a"], "notes.txt", { type: "text/plain" })], opts);
      const [picked] = await filesToAttachments([new File(["a"], "image.png", { type: "image/png" })], { ...opts, pasted: false });
      expect([finder.name, text.name, picked.name]).toEqual(["design review.png", "notes.txt", "image.png"]);
    });
  });
});
