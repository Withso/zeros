import { expect, it } from "vitest";
import type { GuardianApprovalReviewAction } from "../generated/v2/GuardianApprovalReviewAction";
import { codexCheckFailed, codexDeniedAction } from "../safety-review";

const cwd = "/repo", review = { status: "denied", riskLevel: "high", userAuthorization: "low", rationale: "fileSystem" } as const;
const action = (of: GuardianApprovalReviewAction) => (codexDeniedAction({ threadId: "t", turnId: "u", startedAtMs: 1, completedAtMs: 2, reviewId: "r", targetItemId: null, decisionSource: "agent", review, action: of }) as { action: object }).action;

it("gives Codex a refused action back in the form Codex 0.180.0 reads, with its texts as they were", () => {
  expect(codexDeniedAction({ threadId: "t", turnId: "u", startedAtMs: 1, completedAtMs: 2, reviewId: "r", targetItemId: null, decisionSource: "agent", review, action: { type: "command", source: "unifiedExec", command: "echo unifiedExec", cwd } }))
    .toEqual({ id: "r", turn_id: "u", started_at_ms: 1, completed_at_ms: 2, target_item_id: null, decision_source: "agent", status: "denied", risk_level: "high", user_authorization: "low", rationale: "fileSystem",
      action: { type: "command", source: "unified_exec", command: "echo unifiedExec", cwd } });
  expect(action({ type: "execve", source: "shell", program: "/bin/a", argv: ["aB"], cwd })).toEqual({ type: "execve", source: "shell", program: "/bin/a", argv: ["aB"], cwd });
  expect(action({ type: "writeStdin", approvalId: "1", processId: "2", stdin: "yY", cwd: "/a b" })).toEqual({ type: "write_stdin", approval_id: "1", process_id: "2", stdin: "yY", cwd: "file:///a%20b" });
  expect(action({ type: "applyPatch", cwd, files: ["/A.ts"] })).toEqual({ type: "apply_patch", cwd, files: ["/A.ts"] });
  expect(action({ type: "networkAccess", target: "a", host: "a", protocol: "socks5Tcp", port: 1 })).toEqual({ type: "network_access", target: "a", host: "a", protocol: "socks5_tcp", port: 1 });
  expect(action({ type: "mcpToolCall", server: "s", toolName: "doIt", connectorId: null, connectorName: null, toolTitle: null }))
    .toEqual({ type: "mcp_tool_call", server: "s", tool_name: "doIt", connector_id: null, connector_name: null, tool_title: null });
  const asks = (fileSystem: Extract<GuardianApprovalReviewAction, { type: "requestPermissions" }>["permissions"]["fileSystem"]) => (action({ type: "requestPermissions", reason: null, permissions: { network: null, fileSystem } }) as { permissions: object }).permissions;
  expect(asks(null)).toEqual({ network: null, file_system: null });
  expect(asks({ read: ["/a"], write: null })).toEqual({ network: null, file_system: { read: ["/a"] } });
  expect(asks({ read: null, write: ["/a"], globScanMaxDepth: 2, entries: [{ path: { type: "path", path: "/a" }, access: "write" }] }))
    .toEqual({ network: null, file_system: { glob_scan_max_depth: 2, entries: [{ path: { type: "path", path: "/a" }, access: "write" }] } });
});

it("tells a check that broke from a no", () => {
  const of = (status: "approved" | "denied" | "timedOut" | "aborted", riskLevel: "low" | null) => codexCheckFailed({ status, riskLevel, userAuthorization: null, rationale: null });
  expect([of("denied", null), of("timedOut", null), of("denied", "low"), of("approved", "low"), of("aborted", null)]).toEqual([true, true, false, false, false]);
});
