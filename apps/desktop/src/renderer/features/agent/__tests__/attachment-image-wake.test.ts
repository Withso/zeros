// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useAttachmentImageSource } from "../attachment-image-source";
import { readAgentAttachmentFile } from "../attachment-file-reader";

const catalog = vi.hoisted(() => ({ status: "stopped", notify: new Set<() => void>() }));
vi.mock("../../../state/cloud-workspace-catalog", () => ({
  canReadCloudWorkspace: () => true,
  cloudWorkspaceDocument: () => ({ status: catalog.status, generation: { number: 1 } }),
  subscribeCloudWorkspaces: (listener: () => void) => {
    catalog.notify.add(listener);
    return () => catalog.notify.delete(listener);
  },
}));
vi.mock("../attachment-file-reader", () => ({
  isAgentAttachmentDiskPath: () => true,
  readAgentAttachmentFile: vi.fn(),
}));

it("retries a failed cloud image in the same mounted chat when its machine wakes", async () => {
  const read = vi.mocked(readAgentAttachmentFile);
  read.mockResolvedValueOnce(null).mockResolvedValueOnce({
    kind: "image", path: "a.png", bytes: 1, dataUrl: "data:image/png;base64,YQ==",
  });
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: () => "blob:ready", revokeObjectURL: vi.fn(),
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  function Thumb() {
    return useAttachmentImageSource({
      cwd: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
      diskPath: ".context/attachments/att/a.png",
    });
  }
  const status = (value: string) => {
    catalog.status = value;
    for (const notify of catalog.notify) notify();
  };
  try {
    await act(async () => root.render(createElement(Thumb)));
    expect(host.textContent).toBe("");
    await act(async () => status("starting"));
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => status("ready"));
    expect(host.textContent).toBe("blob:ready");
    await act(async () => status("busy"));
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
