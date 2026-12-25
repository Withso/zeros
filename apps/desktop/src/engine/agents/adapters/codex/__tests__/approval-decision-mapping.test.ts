// The approval decision mapper is a high-severity safety boundary
// class in the Codex adapter: it turns the user's choice (or the ABSENCE of a
// choice — timeout, no handler, dispose) into the decision codex acts on. A
// refactor here could silently mis-map a Decline into an accept and ship green.
// These lock the whole matrix AND the headline invariant — an unapproved action
// NEVER becomes a grant ("unapproved never runs").
//
// The mapper is pure and respondToPermission forwards its output verbatim to the
// runtime (app-server-adapter.ts: `mapResponseToCodexDecision(...)` →
// `pending.runtime.respondToPermission(id, codexResponse)`), so a decision
// asserted here is exactly what codex receives.

import { describe, it, expect } from "vitest";

import {
  autoEditCanAutoApprove,
  codexCommandFacts,
  codexHostFacts,
  mapApprovalToCanonical,
  mapResponseToCodexDecision,
  defaultMethodResponse,
  type PendingApproval,
} from "../app-server-adapter";
import {
  defaultDenyResponse,
  defaultCancelResponse,
  type CodexApprovalMethod,
} from "../app-server";
import type { RequestPermissionResponse } from "../../../types";

const EXEC: CodexApprovalMethod = "item/commandExecution/requestApproval";
const FILE: CodexApprovalMethod = "item/fileChange/requestApproval";
const PERMS: CodexApprovalMethod = "item/permissions/requestApproval";
const LEGACY_EXEC: CodexApprovalMethod = "execCommandApproval";
const LEGACY_PATCH: CodexApprovalMethod = "applyPatchApproval";
/** The two methods whose decision is a plain string union. */
const RUN_METHODS: CodexApprovalMethod[] = [EXEC, FILE];
const LEGACY_RUN_METHODS: CodexApprovalMethod[] = [LEGACY_EXEC, LEGACY_PATCH];

/** Minimal PendingApproval — the mapper reads only method + params. */
const pending = (
  method: CodexApprovalMethod,
  params: Record<string, unknown> = {},
): PendingApproval => ({ method, params, runtime: {} as never });

const selected = (optionId: string): RequestPermissionResponse =>
  ({ outcome: { outcome: "selected", optionId } }) as RequestPermissionResponse;
const cancelled = (): RequestPermissionResponse =>
  ({ outcome: { outcome: "cancelled" } }) as RequestPermissionResponse;

/** The "granted nothing" permissions payload — network off, no fs access. */
const EMPTY_GRANT = {
  permissions: {
    network: { enabled: false },
    fileSystem: { read: [], write: [] },
  },
  scope: "turn",
};

describe("mapResponseToCodexDecision — command & file-change (4 options × 2 methods)", () => {
  const optionToDecision: Array<[string, string]> = [
    ["accept", "accept"],
    ["acceptForSession", "acceptForSession"],
    ["decline", "decline"],
    ["cancel", "cancel"],
  ];
  for (const method of RUN_METHODS) {
    for (const [optionId, decision] of optionToDecision) {
      it(`${method} · ${optionId} → {decision:"${decision}"}`, () => {
        expect(
          mapResponseToCodexDecision(pending(method), selected(optionId)),
        ).toEqual({ decision });
      });
    }
    it(`${method} · a cancelled outcome → {decision:"cancel"}`, () => {
      expect(mapResponseToCodexDecision(pending(method), cancelled())).toEqual({
        decision: "cancel",
      });
    });
    it(`${method} · an UNKNOWN optionId falls safe to cancel (never runs)`, () => {
      expect(
        mapResponseToCodexDecision(pending(method), selected("nonsense")),
      ).toEqual({ decision: "cancel" });
    });
  }
});

describe("what a remote host is told of an approval", () => {
  const facts = (params: object, method: CodexApprovalMethod = EXEC) => codexHostFacts({ method, params: { kind: "command", command: "x", availableDecisions: ["accept", { acceptWithExecpolicyAmendment: {} }, "cancel"], ...params } } as never);

  it("says that a command stays in the sandbox only where nothing asks for more", () => {
    expect(facts({})).toEqual({ contained: true, outlastsChat: true });
    // Codex 0.180.0 sends both a step out of its sandbox and a retry without it with a reason, and nothing else.
    for (const more of [{ reason: "need it" }, { kind: "writeStdin" }, { kind: "humanCommand" }, { networkApprovalContext: { host: "a" } }, { additionalPermissions: { network: { enabled: true } } }])
      expect(facts(more).contained, JSON.stringify(more)).toBe(false);
    expect([facts({}, PERMS).contained, facts({ grantRoot: "/" }, FILE).contained, facts({}, FILE).contained]).toEqual([false, false, true]);
  });

  it("says beside a command when it leaves the sandbox, may leave it, or Codex didn't say, and then never counts it as contained", () => {
    const told = (leaves: Parameters<typeof codexCommandFacts>[1], params: object = {}, items?: string[]) => {
      const { host, contextItems } = codexCommandFacts({ method: EXEC, params: { kind: "command", command: "x", ...params } } as never, leaves, items);
      return [host!.contained, contextItems];
    };
    const out = "Runs outside the agent's sandbox.", perhaps = "May run outside the agent's sandbox.", unsaid = "Codex didn't say whether this stays in its sandbox.";
    expect([told("no"), told("yes"), told("perhaps"), told("unknown")]).toEqual([[true, undefined], [false, [out]], [false, [perhaps]], [false, [unsaid]]]);
    // A refused command that Codex tries again without its sandbox: its record holds the first, plain call.
    expect(["no", "unknown", "yes"].map(leaves => told(leaves as "no", { reason: "Try again?" }))).toEqual([[false, [perhaps]], [false, [perhaps]], [false, [out]]]);
    expect([told("no", { networkApprovalContext: { host: "a" } }, ["Network · a"]), told("yes", {}, ["Write · ../b"])]).toEqual([[false, ["Network · a"]], [false, ["Write · ../b", out]]]);
  });

  it("says that a command only shows files only where Codex reads all of it so", () => {
    const of = (...types: string[]) => facts({ commandActions: types.map(type => ({ type, command: "x" })) }).reads;
    expect([of("read", "search", "listFiles"), of("read", "unknown"), of(), facts({ commandActions: [null] }).reads, facts({ commandActions: "read" }).reads]).toEqual([true, undefined, undefined, undefined, undefined]);
  });

  it("says whether its own rule would outlast the chat", () => {
    expect([facts({ availableDecisions: ["accept", "acceptForSession", "decline"] }).outlastsChat, facts({ availableDecisions: undefined }).outlastsChat]).toEqual([undefined, undefined]);
  });
});

describe("Codex ordered command approval decisions", () => {
  it.each([
    { read: null, write: ["/repo/shared/build"] },
    { read: null, write: null, entries: [{ path: { type: "path", path: "/repo/shared/build" }, access: "write" }] },
  ])("presents a single filesystem write escalation without changing its native grant (%j)", fileSystem => {
    const params = { itemId: "write-access", command: "pnpm build --out ../shared/build", cwd: "/repo/workspace",
      additionalPermissions: { network: null, fileSystem } };
    const request = mapApprovalToCanonical({ zerosSessionId: "session", cwd: "/repo/workspace" } as never,
      { permissionId: "permission", method: EXEC, params } as never);
    expect(request.title).toBe("Do you want to allow write access outside the workspace?");
    expect(request.contextItems).toEqual(["Write · ../shared/build"]);
    expect(request.toolCall.rawInput).toMatchObject({ command: params.command, additionalPermissions: params.additionalPermissions,
      codexWriteAccessPath: "../shared/build" });
    expect(mapResponseToCodexDecision(pending(EXEC, params), selected("accept"))).toEqual({ decision: "accept" });
    expect(mapResponseToCodexDecision(pending(EXEC, params), selected("decline"))).toEqual({ decision: "decline" });
  });

  it.each([
    { additionalPermissions: { network: { enabled: true }, fileSystem: { write: ["/repo/shared/build"] } } },
    { additionalPermissions: { fileSystem: { read: ["/repo/shared/input"], write: ["/repo/shared/build"] } } },
    { additionalPermissions: { fileSystem: { write: ["/repo/shared/a", "/repo/shared/b"] } } },
    { additionalPermissions: { fileSystem: { write: ["/repo/workspace/build"] } } },
    { additionalPermissions: { fileSystem: { entries: [{ path: { type: "glob_pattern", pattern: "/repo/**" }, access: "write" }] } } },
    { kind: "writeStdin", additionalPermissions: { fileSystem: { write: ["/repo/shared/build"] } } },
  ])("keeps other command approvals on their existing presentation (%j)", extra => {
    const request = mapApprovalToCanonical({ zerosSessionId: "session", cwd: "/repo/workspace" } as never,
      { permissionId: "permission", method: EXEC, params: { itemId: "command", cwd: "/repo/workspace", command: "pnpm test", ...extra } } as never);
    expect(request.title).toBeUndefined();
    expect(request.toolCall.rawInput).toMatchObject({ command: "pnpm test" });
    expect(request.toolCall.rawInput).not.toHaveProperty("codexWriteAccessPath");
  });
  const execAmendment = {
    acceptWithExecpolicyAmendment: {
      execpolicy_amendment: ["git", "status"],
    },
  };
  const networkAmendment = {
    applyNetworkPolicyAmendment: {
      network_policy_amendment: { host: "api.example.com", action: "allow" },
    },
  };
  const params = {
    itemId: "cmd-1",
    command: "curl https://api.example.com",
    cwd: "/repo",
    reason: "Needs the API",
    networkApprovalContext: { host: "api.example.com", protocol: "https" },
    additionalPermissions: {
      network: { enabled: true },
      fileSystem: { read: ["/repo/input"], write: null },
    },
    proposedExecpolicyAmendment: ["git", "status"],
    proposedNetworkPolicyAmendments: [
      { host: "api.example.com", action: "allow" },
    ],
    availableDecisions: [
      "accept",
      execAmendment,
      networkAmendment,
      "decline",
      "cancel",
    ],
  };

  it("distinguishes write-stdin callbacks and retains their opaque approval id", () => {
    const request = mapApprovalToCanonical(
      {
        zerosSessionId: "s",
        fileEditPathsByItemId: new Map(),
      } as never,
      {
        permissionId: "permission-1",
        method: EXEC,
        params: {
          kind: "writeStdin",
          itemId: "terminal-item-1",
          approvalId: "stdin-callback-1",
          reason: "The command is waiting for confirmation",
          availableDecisions: ["accept", "decline"],
        },
      } as never,
    );

    expect(request.toolCall).toMatchObject({
      toolCallId: "terminal-item-1",
      title: "Send input to running terminal",
      kind: "execute",
      rawInput: {
        approvalKind: "writeStdin",
        approvalId: "stdin-callback-1",
        reason: "The command is waiting for confirmation",
      },
    });
  });

  it("presents every native decision in provider order and preserves escalation context", () => {
    const request = mapApprovalToCanonical(
      {
        zerosSessionId: "s",
        fileEditPathsByItemId: new Map(),
      } as never,
      { permissionId: "p", method: EXEC, params } as never,
    );

    expect(request.useOptionNames).toBe(true);
    expect(
      request.options.map(({ optionId, name, kind }) => ({
        optionId,
        name,
        kind,
      })),
    ).toEqual([
      { optionId: "accept", name: "Approve once", kind: "allow_once" },
      {
        optionId: "acceptWithExecpolicyAmendment:1",
        name: "Approve and remember command rule",
        kind: "allow_always",
      },
      {
        optionId: "applyNetworkPolicyAmendment:2",
        name: "Approve and allow api.example.com",
        kind: "allow_always",
      },
      { optionId: "decline", name: "Decline", kind: "reject_once" },
      { optionId: "cancel", name: "Cancel", kind: "reject_always" },
    ]);
    // Provider-ordered amendments are the reason local policies are off: a
    // tool-title rule could auto-select the wrong one on a later request.
    expect(request.allowLocalPolicies).toBe(false);
    expect(request.contextItems).toEqual([
      "Network · https://api.example.com",
      "Extra network access",
      "Read · /repo/input",
    ]);
    expect(request.toolCall.rawInput).toMatchObject({
      networkApprovalContext: params.networkApprovalContext,
      additionalPermissions: params.additionalPermissions,
      proposedExecpolicyAmendment: params.proposedExecpolicyAmendment,
      proposedNetworkPolicyAmendments: params.proposedNetworkPolicyAmendments,
    });
  });

  it("leaves saved chat policies working on gates that carry no amendments", () => {
    const session = {
      zerosSessionId: "s",
      fileEditPathsByItemId: new Map(),
    } as never;
    // Edit and permission gates have no `availableDecisions`, so the
    // wrong-amendment risk that disables local policies does not exist there —
    // rules a user already saved with "don't ask again" must keep resolving.
    for (const method of [FILE, PERMS, LEGACY_PATCH, LEGACY_EXEC]) {
      const request = mapApprovalToCanonical(session, {
        permissionId: "p",
        method,
        params: { itemId: "item-1" },
      } as never);
      expect(request.useOptionNames).toBeUndefined();
      expect(request.allowLocalPolicies).toBeUndefined();
    }
    // A command gate whose app-server sent no ordered list behaves the same.
    const untyped = mapApprovalToCanonical(session, {
      permissionId: "p",
      method: EXEC,
      params: { itemId: "cmd-1", command: "ls" },
    } as never);
    expect(untyped.allowLocalPolicies).toBeUndefined();
  });

  it("round-trips only the exact offered amendment object", () => {
    expect(
      mapResponseToCodexDecision(
        pending(EXEC, params),
        selected("acceptWithExecpolicyAmendment:1"),
      ),
    ).toEqual({ decision: execAmendment });
    expect(
      mapResponseToCodexDecision(
        pending(EXEC, params),
        selected("applyNetworkPolicyAmendment:2"),
      ),
    ).toEqual({ decision: networkAmendment });
  });

  it("rejects forged, stale, or unavailable decision ids", () => {
    expect(
      mapResponseToCodexDecision(
        pending(EXEC, { availableDecisions: ["decline"] }),
        selected("accept"),
      ),
    ).toEqual({ decision: "cancel" });
    expect(
      mapResponseToCodexDecision(
        pending(EXEC, params),
        selected("acceptWithExecpolicyAmendment:99"),
      ),
    ).toEqual({ decision: "cancel" });
    expect(
      mapResponseToCodexDecision(
        pending(EXEC, params),
        selected("applyNetworkPolicyAmendment:1"),
      ),
    ).toEqual({ decision: "cancel" });
  });

  it("does not silently auto-approve when direct acceptance is not offered", () => {
    expect(
      autoEditCanAutoApprove({
        permissionId: "p",
        method: EXEC,
        params: { availableDecisions: [execAmendment, "decline"] },
      } as never),
    ).toBe(false);
    expect(
      autoEditCanAutoApprove({
        permissionId: "p",
        method: EXEC,
        params: { availableDecisions: ["accept", "decline"] },
      } as never),
    ).toBe(true);
  });

  it.each([
    { additionalPermissions: { fileSystem: { write: ["/outside"] } } },
    { networkApprovalContext: { host: "example.test", protocol: "https" } },
    { grantRoot: "/outside" },
    { sandboxPermissions: "require_escalated" },
  ])("requires explicit consent for expanded authority: %j", (params) => {
    for (const method of [EXEC, "execCommandApproval", "item/fileChange/requestApproval", "applyPatchApproval"]) {
      expect(autoEditCanAutoApprove({ method, params } as never)).toBe(false);
    }
  });
});

describe("mapResponseToCodexDecision — permissions request (mirror-on-accept)", () => {
  const REQUESTED = {
    network: { enabled: true },
    fileSystem: { read: ["/repo/a"], write: ["/repo/b"] },
  };

  it("accept mirrors the agent's requested profile, scope=turn", () => {
    expect(
      mapResponseToCodexDecision(
        pending(PERMS, { permissions: REQUESTED }),
        selected("accept"),
      ),
    ).toEqual({ permissions: REQUESTED, scope: "turn" });
  });

  it("acceptForSession mirrors the profile, scope=session", () => {
    expect(
      mapResponseToCodexDecision(
        pending(PERMS, { permissions: REQUESTED }),
        selected("acceptForSession"),
      ),
    ).toEqual({ permissions: REQUESTED, scope: "session" });
  });

  it("preserves entry-based filesystem grants and nullable permission fields", () => {
    const extended = {
      network: { enabled: null },
      fileSystem: {
        read: null,
        write: ["/repo/output"],
        globScanMaxDepth: 4,
        entries: [
          {
            path: { type: "glob_pattern", pattern: "/repo/data/**" },
            access: "read",
          },
        ],
      },
    };
    expect(
      mapResponseToCodexDecision(
        pending(PERMS, { permissions: extended }),
        selected("accept"),
      ),
    ).toEqual({ permissions: extended, scope: "turn" });
  });

  it("accept with NO requested profile grants nothing (safe defaults, no undefined leak)", () => {
    expect(
      mapResponseToCodexDecision(pending(PERMS, {}), selected("accept")),
    ).toEqual(EMPTY_GRANT);
  });

  it("decline grants nothing", () => {
    expect(
      mapResponseToCodexDecision(
        pending(PERMS, { permissions: REQUESTED }),
        selected("decline"),
      ),
    ).toEqual(EMPTY_GRANT);
  });

  it("cancel grants nothing", () => {
    expect(
      mapResponseToCodexDecision(
        pending(PERMS, { permissions: REQUESTED }),
        selected("cancel"),
      ),
    ).toEqual(EMPTY_GRANT);
  });

  it("cancelled grants nothing", () => {
    expect(
      mapResponseToCodexDecision(
        pending(PERMS, { permissions: REQUESTED }),
        cancelled(),
      ),
    ).toEqual(EMPTY_GRANT);
  });

  it("an unknown option id grants nothing", () => {
    expect(
      mapResponseToCodexDecision(
        pending(PERMS, { permissions: REQUESTED }),
        selected("forged-grant"),
      ),
    ).toEqual(EMPTY_GRANT);
  });
});

describe("mapResponseToCodexDecision — legacy approval compatibility", () => {
  const optionToDecision: Array<[string, unknown]> = [
    ["accept", "approved"],
    ["acceptForSession", "approved_for_session"],
    ["decline", { denied: { rejection: "User declined this action." } }],
    ["cancel", "abort"],
  ];
  for (const method of LEGACY_RUN_METHODS) {
    for (const [optionId, decision] of optionToDecision) {
      it(`${method} · ${optionId} maps to the legacy ReviewDecision`, () => {
        expect(
          mapResponseToCodexDecision(pending(method), selected(optionId)),
        ).toEqual({ decision });
      });
    }
    it(`${method} · an unknown option fails closed to abort`, () => {
      expect(
        mapResponseToCodexDecision(pending(method), selected("unknown")),
      ).toEqual({ decision: "abort" });
    });
  }
});

describe("SAFETY invariant — an unapproved action NEVER becomes a grant", () => {
  const NON_APPROVALS = [selected("decline"), selected("cancel"), cancelled()];
  const RUNS = new Set(["accept", "acceptForSession"]);

  for (const method of RUN_METHODS) {
    for (const resp of NON_APPROVALS) {
      const label =
        resp.outcome.outcome === "cancelled"
          ? "cancelled"
          : resp.outcome.optionId;
      it(`${method} · "${label}" never maps to an accepting decision`, () => {
        const out = mapResponseToCodexDecision(pending(method), resp) as {
          decision: string;
        };
        expect(RUNS.has(out.decision)).toBe(false);
      });
    }
  }

  for (const method of LEGACY_RUN_METHODS) {
    for (const resp of NON_APPROVALS) {
      const label =
        resp.outcome.outcome === "cancelled"
          ? "cancelled"
          : resp.outcome.optionId;
      it(`${method} · "${label}" never maps to a legacy approval`, () => {
        const out = mapResponseToCodexDecision(pending(method), resp) as {
          decision: unknown;
        };
        expect(out.decision).not.toBe("approved");
        expect(out.decision).not.toBe("approved_for_session");
      });
    }
  }

  for (const resp of NON_APPROVALS) {
    const label =
      resp.outcome.outcome === "cancelled"
        ? "cancelled"
        : resp.outcome.optionId;
    it(`permissions · "${label}" grants no network and no filesystem access`, () => {
      const out = mapResponseToCodexDecision(
        pending(PERMS, {
          permissions: {
            network: { enabled: true },
            fileSystem: { read: ["/x"], write: ["/y"] },
          },
        }),
        resp,
      ) as {
        permissions: {
          network: { enabled: boolean };
          fileSystem: { read: string[]; write: string[] };
        };
      };
      expect(out.permissions.network.enabled).toBe(false);
      expect(out.permissions.fileSystem.read).toEqual([]);
      expect(out.permissions.fileSystem.write).toEqual([]);
    });
  }
});

describe("defaultMethodResponse", () => {
  for (const method of RUN_METHODS) {
    it(`${method} · cancel/decline pass through as {decision}`, () => {
      expect(defaultMethodResponse(method, "cancel")).toEqual({
        decision: "cancel",
      });
      expect(defaultMethodResponse(method, "decline")).toEqual({
        decision: "decline",
      });
    });
  }
  it("permissions · empty grant regardless of the decision word", () => {
    expect(defaultMethodResponse(PERMS, "cancel")).toEqual(EMPTY_GRANT);
    expect(defaultMethodResponse(PERMS, "decline")).toEqual(EMPTY_GRANT);
  });
  for (const method of LEGACY_RUN_METHODS) {
    it(`${method} · cancel aborts and decline carries an explicit rejection`, () => {
      expect(defaultMethodResponse(method, "cancel")).toEqual({
        decision: "abort",
      });
      expect(defaultMethodResponse(method, "decline")).toEqual({
        decision: { denied: { rejection: "User declined this action." } },
      });
    });
  }
});

describe("app-server fallbacks — no-handler auto-deny & timeout/dispose", () => {
  it("no-handler AUTO-DENY declines exec & file-change, grants nothing for permissions", () => {
    // The path wireApproval takes when the adapter never set onApprovalRequest.
    expect(defaultDenyResponse(EXEC)).toEqual({ decision: "decline" });
    expect(defaultDenyResponse(FILE)).toEqual({ decision: "decline" });
    expect(defaultDenyResponse(PERMS)).toEqual(EMPTY_GRANT);
  });

  it("TIMEOUT / dispose cancels exec & file-change, grants nothing for permissions", () => {
    // The path taken on APPROVAL_TIMEOUT_MS and during dispose.
    expect(defaultCancelResponse(EXEC)).toEqual({ decision: "cancel" });
    expect(defaultCancelResponse(FILE)).toEqual({ decision: "cancel" });
    expect(defaultCancelResponse(PERMS)).toEqual(EMPTY_GRANT);
  });

  it("answers deprecated approval names with their legacy ReviewDecision shape", () => {
    for (const method of LEGACY_RUN_METHODS) {
      expect(defaultDenyResponse(method)).toEqual({
        decision: {
          denied: { rejection: "No approval handler is available." },
        },
      });
      expect(defaultCancelResponse(method)).toEqual({ decision: "abort" });
    }
  });
});

it("requires a fresh human decision even under auto-edit and rejects stale persistent choices", () => {
  const params = { kind: "humanCommand", itemId: "i", command: "pwd", availableDecisions: ["acceptForSession", "accept", "decline"] };
  expect(autoEditCanAutoApprove({ method: EXEC, params })).toBe(false);
  const gate = mapApprovalToCanonical({ zerosSessionId: "s", cwd: "/repo" } as never, { method: EXEC, params } as never);
  expect(gate).toMatchObject({ requiresExplicitApproval: true, approveOnce: true, allowLocalPolicies: false, title: "Your organization requires your approval for this command" });
  expect(gate.options.map(option => option.name)).toEqual(["Approve once", "No"]);
  expect(mapResponseToCodexDecision(pending(EXEC, params), selected("acceptForSession"))).toEqual({ decision: "cancel" });
});
