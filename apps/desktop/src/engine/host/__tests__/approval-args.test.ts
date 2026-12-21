import { expect, it } from "vitest";
import { hostApprovalCode } from "../approval-args";

it("recognizes only a host approval and keeps all other connect commands under the installation lock", () => {
  expect(hostApprovalCode(["connect", "Abc-123", "--profile", "/private folder"])).toBe("Abc-123");
  expect(hostApprovalCode(["connect", "--profile", "/private folder", "Abc123"])).toBe("Abc123");
  expect(hostApprovalCode(["connect", "Abc123", "--own-workspaces", "--profile", "folder"])).toBe("Abc123");
  expect(hostApprovalCode(["connect", "--profile", "folder", "Abc123", "--own-workspaces"])).toBe("Abc123");
  for (const rest of [
    ["Abc123", "--profile", "--own-workspaces", "folder"], ["Abc123", "--own-workspaces", "--own-workspaces", "--profile", "folder"],
    ["--own-workspaces", "zc-test", "--profile", "folder"], ["--cloud", "--own-workspaces", "--profile", "folder"],
    ["--cloud", "project", "--preview", "lease"], ["zc-example", "--preview", "lease"],
    ["--preview", "lease", "zc-example"], ["--cloud", "--profile", "folder"], ["zc-test", "--profile", "folder"],
    ["Abc123", "--profile", "--preview"], ["Abc123", "--profile", "folder", "--once"], ["Abc123", "--profile", ""],
  ]) expect(hostApprovalCode(["connect", ...rest])).toBeNull();
});
