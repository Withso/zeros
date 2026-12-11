import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { AgentGateway } from "../gateway";
import * as registry from "../registry";
import type { AgentAdapter, AgentAdapterContext } from "../types";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";

it.each([true, false, undefined])("tells adapters a person answers permissions only when the host says so: %s", async personAnswersPermissions => {
  const root = await mkdtemp(path.join(tmpdir(), "zeros-permission-answers-"));
  vi.stubEnv("ZEROS_DATA_DIR", root);
  let context!: AgentAdapterContext;
  const entry = registry.findAgent("claude")!;
  const factory = vi.spyOn(entry, "createAdapter").mockImplementation((ctx) => {
    context = ctx;
    return { agentId: "claude", dispose: async () => {} } as AgentAdapter;
  });
  const gateway = new AgentGateway({
    projectRoot: root, executionBoundary: testExecutionBoundary(),
    ...(personAnswersPermissions === undefined ? {} : { personAnswersPermissions }),
    events: { onSessionUpdate: vi.fn(), onPermissionRequest: vi.fn(), onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() },
  });
  try {
    await (gateway as unknown as { adapterFor(id: string): Promise<AgentAdapter> }).adapterFor("claude");
    expect(context.personAnswersPermissions).toBe(personAnswersPermissions === true ? true : undefined);
  } finally {
    await gateway.dispose(); factory.mockRestore(); vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
