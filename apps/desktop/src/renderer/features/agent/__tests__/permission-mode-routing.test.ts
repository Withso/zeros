import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

function agentChatSource(): string {
  return readFileSync(
    resolve(
      process.cwd(),
      "apps/desktop/src/renderer/features/agent/agent-chat.tsx",
    ),
    "utf8",
  );
}

describe("permission-mode UI routing", () => {
  it("routes /plan through the durable enter/exit helpers", () => {
    const source = agentChatSource();
    const start = source.indexOf('case "plan": {');
    const end = source.indexOf('case "fast": {', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const planCase = source.slice(start, end);
    expect(planCase).toContain("if (isPlanMode) exitPlanMode();");
    expect(planCase).toContain("else enterPlan();");
    expect(planCase).not.toContain("session.setMode");
  });

  it("records every user-driven exit and direct native-mode pick, and leaves Plan with its chat", () => {
    const source = agentChatSource();
    expect(source).not.toContain("rememberPermissionMode(chatAgentId, planAgentModeId)");
    expect(source).toContain("rememberPermissionMode(chatAgentId, backId);");
    expect(source).toContain("rememberPermissionMode(chatAgentId, modeId);");
  });

  it("implements a Codex plan here only through the checked Plan exit", () => {
    const source = agentChatSource();
    const start = source.indexOf("codexPlan={");
    const end = source.indexOf("onImplementInNewChat", start);
    expect(start).toBeGreaterThan(0);
    const card = source.slice(start, end);
    expect(card).toContain("implementCodexPlanHere({");
    expect(card).toContain("exitPlanMode,");
    expect(card).not.toContain("await exitPlanMode()");
  });

  it("keeps exact permission ids across /clear chat creation", () => {
    const source = agentChatSource();
    expect(source).toContain("lastModeId: chatThread.lastModeId,");
    expect(source).toContain("prePlanModeId: chatThread.prePlanModeId,");
  });
});
