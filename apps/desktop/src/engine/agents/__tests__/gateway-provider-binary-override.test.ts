import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentGateway } from "../gateway";
import { clearVersionCache } from "../probes";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";

let dir: string;
let gateway: AgentGateway;
type Internals = {
  executionToAgent: Map<string, string>;
  executionConnectionSources: Map<string, { cwd: string; env: Record<string, string>; cliBinary?: string }>;
};

beforeEach(() => {
  // The gateway resolves the Settings executable through links, and macOS /tmp is a link to /private/tmp.
  dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "zeros-gateway-binary-")));
  clearVersionCache();
  gateway = new AgentGateway({
    projectRoot: dir,
    executionBoundary: testExecutionBoundary(),
    events: {
      onSessionUpdate: () => {},
      onPermissionRequest: () => {},
      onQuestionRequest: () => {},
      onAgentStderr: () => {},
      onAgentExit: () => {},
    },
  });
});
afterEach(async () => {
  await gateway.dispose();
  rmSync(dir, { recursive: true, force: true });
});

function live(agentId: string, cliBinary?: string) {
  const internals = gateway as unknown as Internals;
  internals.executionToAgent.set("live", agentId);
  internals.executionConnectionSources.set("live", { cwd: dir, env: { PATH: "/usr/bin:/bin" }, ...(cliBinary ? { cliBinary } : {}) });
}

describe("Local provider binary override", () => {
  it.each(["claude", "codex"])("reports the %s Settings executable path the execution runs", agentId => {
    const binary = path.join(dir, agentId);
    writeFileSync(binary, "#!/bin/sh\necho 1.0.10\n");
    chmodSync(binary, 0o755);
    live(agentId, binary);
    expect(gateway.providerBinaryOverridePath(agentId, "live")).toBe(binary);
  });

  it("reports nothing for the bundled runtime, Cursor, or an execution it does not own", () => {
    const binary = path.join(dir, "cursor-agent");
    writeFileSync(binary, "");
    chmodSync(binary, 0o755);
    live("claude");
    expect(gateway.providerBinaryOverridePath("claude", "live")).toBeNull();
    live("cursor", binary);
    expect(gateway.providerBinaryOverridePath("cursor", "live")).toBeNull();
    live("claude", binary);
    expect(gateway.providerBinaryOverridePath("codex", "live")).toBeNull();
    // Cloud executions keep their admitted credential and have no Local source.
    expect(gateway.providerBinaryOverridePath("claude", "cloud-execution")).toBeNull();
  });
});
