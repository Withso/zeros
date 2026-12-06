import { beforeAll, describe, expect, it } from "vitest";
import { READ_OPERATIONS, cloudClientReadFrame } from "../execution/clients.js";
import { DIRECT_READS_FEATURE } from "./contract.js";

let protocol: { DIRECT_READS_FEATURE: string; READ_OPERATIONS: readonly string[]; isDirectReadFrame(frame: unknown): boolean };
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../../packages/protocol/src/", import.meta.url);
  protocol = await import(new URL("cloud-v2-reads.ts", root).href);
});

describe("direct-reads-v1: the protocol's read list and the control plane's", () => {
  it("name the same feature and the same operations", () => {
    expect(protocol.DIRECT_READS_FEATURE).toBe(DIRECT_READS_FEATURE);
    expect([...protocol.READ_OPERATIONS].sort()).toEqual([...READ_OPERATIONS].sort());
  });

  it("admit on the read socket exactly what the relay counts as a read, less a resource watch", () => {
    const request = (op: string, params?: Record<string, unknown>) => ({ type: "WORKSPACE_REQUEST", id: "r1", op, ...(params ? { params } : {}) });
    const frames: unknown[] = [
      ...[...READ_OPERATIONS].map(op => request(op)),
      request("workspace.get", { archiveCheck: true }), request("git.status", { includeFirstPush: true }),
      request("git.repoBranchCatalog", { fetch: true }), request("workspace.resources", { watch: true }), request("workspace.resources", { watch: false }),
      request("file.write", { path: "a" }), request("git.commit"), request("sync.read"), { type: "PTY_WRITE", id: "r1" }, { type: "AGENT_PROMPT" },
      { type: "WORKSPACE_REQUEST", op: "file.read" }, null, [], "file.read",
    ];
    for (const frame of frames) {
      const watch = (frame as { params?: { watch?: unknown } } | null)?.params?.watch === true;
      expect(protocol.isDirectReadFrame(frame), JSON.stringify(frame)).toBe(cloudClientReadFrame(frame) && !watch);
    }
  });
});
