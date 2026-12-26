import { expect, it } from "vitest";
import { REMOTE_HOSTS_ARGS } from "../../../../../electron/ipc/commands/remote-hosts-args";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { remotePanelAction, type PanelActions } from "../remote-panel-actions";
import { PendingPanelChange } from "../remote-unavailable";

const target = { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: "22222222-2222-4222-8222-222222222222" };
const project = "acme/web", branch = `zeros/${target.workspaceId}`;

/** One checkout on another computer, its branch on GitHub, and the devices that use them. Main and the computer keep their own rules. */
function world(own?: string) {
  const parents = new Map<string, string[]>();
  let next = 0;
  const commit = (...from: string[]) => { const sha = String(++next).padStart(40, "0"); parents.set(sha, from); return sha; };
  const within = (sha: string, tip: string): boolean => sha === tip || parents.get(tip)!.some(parent => within(sha, parent));
  const at = { here: commit(), github: null as string | null, dirty: false, conflicts: false, rejects: false };
  const sent: string[] = [], named: (string | undefined)[] = [];
  function device(capabilities = ["read", "edit", "commit-local", "push-publish"]) {
    /** What was asked and never answered. */
    const lost: { on?: string; pending?: PendingPanelChange } = {};
    const host = {
      target, publication: {}, logs: new Map(), supports: async () => true,
      access: async () => ({ github: project, may: { capabilities } }),
      read: async (operation: string) => operation === "git.target" ? { base: "main", published: own } : { commits: [{ sha: at.here }] },
      checkPending: async () => { if (lost.pending) throw lost.pending; },
      change: async (operation: string, params: Record<string, string | null>) => {
        await host.checkPending(operation);
        REMOTE_HOSTS_ARGS.remote_hosts_operate!.parse({ hostId: target.hostId, operation, destination: { kind: "workspace", ...target }, params });
        sent.push(operation);
        named.push(params.branch ?? undefined);
        const result = run(operation, params);
        if (lost.on !== operation) return result;
        lost.on = undefined;
        lost.pending = new PendingPanelChange("op", async () => { lost.pending = undefined; return "succeeded"; }, async () => {});
        throw lost.pending;
      },
    } as unknown as PanelActions;
    const ask = (op: string) => remotePanelAction({ type: "WORKSPACE_REQUEST", op, params: { workspaceId: remoteWorkspaceKey(target) } } as never)!(host).then(reply => (reply as { result: unknown }).result);
    return { host, lost, push: () => ask("git.push"), pull: () => ask("git.pull") };
  }
  function run(operation: string, { expectedHead, expectedRemote, expectedTarget }: Record<string, string | null>) {
    const report = { project, branch: own ?? branch };
    if (operation === "git.fetch") return at.github ? { ...report, state: "fetched", sha: at.github } : { ...report, state: "missing", sha: null };
    if (operation === "git.push") {
      if (expectedRemote !== at.github || (at.github && !within(at.github, expectedHead!))) return { ...report, state: "conflict", sha: at.github };
      if (at.rejects) return { ...report, state: "rejected" };
      return { ...report, state: "published", sha: at.github = expectedHead };
    }
    if (at.dirty) return { state: "dirty", sha: at.here };
    if (within(at.here, expectedTarget!)) return { state: "merged", sha: at.here = expectedTarget! };
    if (at.conflicts) return { state: "conflicted", sha: at.here, conflicts: ["README.md"], truncated: false };
    return { state: "merged", sha: at.here = commit(at.here, expectedTarget!) };
  }
  return { at, commit, within, sent, named, device };
}

it("pushes and pulls under the name the computer gives the branch, and names it each time", async () => {
  for (const own of ["fix-login", undefined]) {
    const w = world(own), mac = w.device();
    expect(await mac.push()).toMatchObject({ remoteRef: own ?? branch });
    w.at.github = w.commit(w.at.here);
    w.at.here = w.commit(w.at.here);
    await mac.pull();
    expect([w.sent, w.named]).toEqual([["git.fetch", "git.push", "git.fetch", "git.merge"], [own, own, own, own]]);
  }
});

it("lets two devices take turns on one workspace, without either having to pull", async () => {
  const w = world(), mac = w.device(), studio = w.device();
  await mac.push();
  w.at.here = w.commit(w.at.here);
  await studio.push();
  w.at.here = w.commit(w.at.here);
  // The Mac last heard of its own push, two commits ago.
  await mac.push();
  expect(w.at.github).toBe(w.at.here);
  expect(mac.host.publication).toMatchObject({ sha: w.at.here, newer: false });
});

it("takes a commit made on GitHub with none made here", async () => {
  const w = world(), mac = w.device();
  await mac.push();
  const theirs = w.at.github = w.commit(w.at.github!);
  expect(await mac.pull()).toEqual({ applied: 1, conflicts: [] });
  expect(w.at.here).toBe(theirs);
  expect(await mac.pull()).toEqual({ applied: 0, conflicts: [] });
});

it("refuses a push that lacks a commit from GitHub, and loses neither once it is pulled", async () => {
  const w = world(), mac = w.device();
  await mac.push();
  const theirs = w.at.github = w.commit(w.at.github!), ours = w.at.here = w.commit(w.at.here);
  await expect(mac.push()).rejects.toThrow("GitHub has newer commits. Pull them first.");
  expect([w.at.github, mac.host.publication.newer]).toEqual([theirs, true]);
  expect(await mac.pull()).toEqual({ applied: 1, conflicts: [] });
  expect(mac.host.publication.newer).toBe(false);
  await mac.push();
  expect([w.within(theirs, w.at.github!), w.within(ours, w.at.github!)]).toEqual([true, true]);
});

it("says which files conflict, and pulls nothing over changes that aren't committed", async () => {
  const w = world(), mac = w.device();
  await mac.push();
  w.at.github = w.commit(w.at.github!);
  const ours = w.at.here = w.commit(w.at.here);
  w.at.dirty = true;
  await expect(mac.pull()).rejects.toThrow("Commit or discard your changes, then pull again.");
  Object.assign(w.at, { dirty: false, conflicts: true });
  expect(await mac.pull()).toEqual({ applied: 1, conflicts: ["README.md"] });
  expect(w.at.here).toBe(ours);
});

it("sends no second pull while the first has no answer", async () => {
  const w = world(), mac = w.device();
  await mac.push();
  w.at.github = w.commit(w.at.github!);
  mac.lost.on = "git.merge";
  const pending = await mac.pull().catch(error => error) as PendingPanelChange;
  expect(pending).toBeInstanceOf(PendingPanelChange);
  const before = w.sent.length;
  await expect(mac.pull()).rejects.toBe(pending);
  expect(w.sent.slice(before)).toEqual([]);
  expect(await pending.check()).toBe("succeeded");
  expect(await mac.pull()).toEqual({ applied: 0, conflicts: [] });
  expect(w.sent.filter(operation => operation === "git.merge")).toHaveLength(1);
});

it("sends nothing for someone who may not publish, and says so when GitHub itself refuses", async () => {
  const w = world(), reader = w.device(["read", "edit", "commit-local"]);
  await expect(reader.push()).rejects.toThrow();
  await expect(reader.pull()).rejects.toThrow();
  expect(w.sent).toEqual([]);
  w.at.rejects = true;
  await expect(w.device().push()).rejects.toThrow("GitHub refused this push. Check the branch’s rules on GitHub.");
  expect(w.at.github).toBeNull();
});
