import { describe, expect, it } from "vitest";
import { gatewayToolMode, gatewayToolPermissionsFromCloud, isReadOnlyTool } from "../tool-permissions";

const read = { name: "list_issues", annotations: { readOnlyHint: true } };
const write = { name: "create_issue", annotations: { readOnlyHint: false } };
const unmarked = { name: "sync" };

describe("gatewayToolMode", () => {
  it("allows every tool when nothing is set", () => {
    expect(gatewayToolMode({}, write)).toBe("allow");
  });

  it("applies the group default by the server's read-only hint; an unmarked tool can make changes", () => {
    const backend = { toolPermissions: { defaults: { read: "allow" as const, write: "ask" as const } } };
    expect(gatewayToolMode(backend, read)).toBe("allow");
    expect(gatewayToolMode(backend, write)).toBe("ask");
    expect(gatewayToolMode(backend, unmarked)).toBe("ask");
    expect(isReadOnlyTool(unmarked)).toBe(false);
  });

  it("lets a tool's own rule beat its group, and the older Off list beat both", () => {
    const backend = { disabledTools: ["list_issues"], toolPermissions: { defaults: { write: "ask" as const }, tools: { create_issue: "allow" as const, list_issues: "allow" as const } } };
    expect(gatewayToolMode(backend, write)).toBe("allow");
    expect(gatewayToolMode(backend, read)).toBe("off");
  });

  it("applies a member's own rules beside the admin's, the stricter mode winning, never looser (U9)", () => {
    const backend = {
      disabledTools: ["drop"],
      toolPermissions: { defaults: { write: "ask" as const }, tools: { create_issue: "allow" as const } },
      memberToolPermissions: { defaults: { read: "ask" as const }, tools: { create_issue: "off" as const, sync: "allow" as const, drop: "allow" as const } },
    };
    expect(gatewayToolMode(backend, read)).toBe("ask");
    expect(gatewayToolMode(backend, write)).toBe("off");
    // The member's Allow can't loosen the admin's Ask, or the admin's Off list.
    expect(gatewayToolMode(backend, unmarked)).toBe("ask");
    expect(gatewayToolMode(backend, { name: "drop" })).toBe("off");
    expect(gatewayToolMode({ memberToolPermissions: { tools: { sync: "maybe" as never } } }, unmarked)).toBe("off");
  });

  it("reads only own rules and treats an unknown stored mode as Off", () => {
    expect(gatewayToolMode({ toolPermissions: { tools: {} } }, { name: "constructor" })).toBe("allow");
    expect(gatewayToolMode({ toolPermissions: { tools: { sync: "maybe" as never } } }, unmarked)).toBe("off");
  });
});

describe("gatewayToolPermissionsFromCloud", () => {
  it("maps the control plane's group names and drops an empty set", () => {
    expect(gatewayToolPermissionsFromCloud({ defaults: { read_only: "allow", changes: "ask" }, tools: { sync: "off" } }))
      .toEqual({ defaults: { read: "allow", write: "ask" }, tools: { sync: "off" } });
    expect(gatewayToolPermissionsFromCloud({})).toBeUndefined();
    expect(gatewayToolPermissionsFromCloud(undefined)).toBeUndefined();
  });
});
