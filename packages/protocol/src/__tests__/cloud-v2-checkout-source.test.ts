import { expect, it } from "vitest";
import * as worker from "../cloud-v2-relay";
import * as server from "../../../../apps/control-plane/src/cloud/contract";

const config = (workspace: Record<string, unknown>) => ({
  t: "config", agents: {}, loginRevision: "0",
  workspace: { id: "00000000-0000-4000-8000-000000000001", organizationId: "00000000-0000-4000-8000-000000000002",
    checkoutPath: "/home/user/project", repository: "example/project", branch: "feature/topic", baseBranch: "main", ...workspace },
});

it("names the same checkout-source feature on both sides of the standalone boundary", () => {
  expect(worker.CHECKOUT_SOURCE_FEATURE).toBe(server.CHECKOUT_SOURCE_FEATURE);
});

it.each([
  [{}, true], [{ sourceExisting: true }, true],
  [{ sourceExisting: false }, false], [{ sourceExisting: 1 }, false], [{ sourceExisting: "true" }, false], [{ sourceExisting: null }, false],
])("accepts and refuses the same continued-branch config %j", (workspace, accepted) => {
  const frame = config(workspace);
  const [left, right] = [worker.CloudV2ControlFrameSchema.safeParse(frame), server.CloudV2ControlFrameSchema.safeParse(frame)];
  expect(left.success).toBe(accepted); expect(right.success).toBe(accepted);
  if (accepted) expect(left.data).toEqual(right.data);
});
