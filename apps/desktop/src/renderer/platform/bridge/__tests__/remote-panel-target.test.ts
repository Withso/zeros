import { expect, it } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { REMOTE_HOSTS_ARGS } from "../../../../../electron/ipc/commands/remote-hosts-args";
import { remotePanelAction, type PanelActions } from "../remote-panel-actions";
import { remotePanelRequest } from "../remote-panel-requests";

const target = { hostId: "33333333-3333-4333-8333-333333333333", workspaceId: "44444444-4444-4444-8444-444444444444" }, workspaceId = remoteWorkspaceKey(target);
function device(options: { supports?: boolean; capabilities?: string[]; published?: string } = {}) {
  let base = "main";
  const sent: unknown[] = [];
  const host = {
    target, supports: async () => options.supports ?? true, access: async () => ({ may: { capabilities: options.capabilities ?? ["read", "commit-local"] } }),
    read: async (operation: string) => operation === "git.target" ? { base, published: options.published } : { names: ["origin/HEAD", "origin/main", "origin/release/2", "origin/fix-login", `origin/zeros/${target.workspaceId}`, "zeros/one"], truncated: false },
    change: async (operation: string, params: { base: string; expectedBase: string }) => {
      REMOTE_HOSTS_ARGS.remote_hosts_operate!.parse({ hostId: target.hostId, operation, destination: { kind: "workspace", ...target }, params });
      sent.push(params);
      return { base: base = params.base };
    },
  } as unknown as PanelActions;
  return { sent, pick: (newTarget: string) => remotePanelAction({ type: "WORKSPACE_REQUEST", op: "git.changeTarget", params: { workspaceId, newTarget, rebase: false } } as never)!(host),
    list: () => remotePanelRequest({ type: "WORKSPACE_REQUEST", op: "git.remoteBranches", params: { workspaceId } } as never)!(host) };
}

it("offers the remote's branches by their own names, and changes the target from the one it saw", async () => {
  const mac = device();
  expect(await mac.list()).toMatchObject({ result: { branches: [{ name: "main" }, { name: "release/2" }, { name: "fix-login" }] } });
  // Its own branch isn't one of them.
  expect(await device({ published: "fix-login" }).list()).toEqual({ type: "WORKSPACE_RESPONSE", op: "git.remoteBranches", result: { branches: [{ name: "main" }, { name: "release/2" }] } });
  expect(await mac.pick("release/2")).toMatchObject({ result: { baseBranch: "release/2", conflicts: [] } });
  expect(mac.sent).toEqual([{ base: "release/2", expectedBase: "main" }]);
});

it("sends nothing to an older computer or without permission to commit", async () => {
  for (const mac of [device({ supports: false }), device({ capabilities: ["read"] })]) {
    await expect(mac.pick("release/2")).rejects.toThrow();
    expect(mac.sent).toEqual([]);
  }
});
