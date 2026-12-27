import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentGateway } from "../gateway";
import { hostSessionPath, type AgentHostPolicy } from "../host-policy";
import type { AgentAdapter, AgentAdapterContext } from "../types";
import type { PreparedBoundary } from "../containment/types";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";
import { getLoginShellPath, resetLoginShellPathForTests } from "../adapters/shared/login-shell-path";
import { closeState, insertWorkspace, setStateRootForTesting } from "../../git/state";

const exec = promisify(execFile);
const gateways: AgentGateway[] = [];
let root: string;
let bin: string;
let shellPath: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "zeros-host-policy-"));
  bin = path.join(root, "user-bin");
  await mkdir(bin);
  await mkdir(path.join(root, "profile", "bin"), { recursive: true });
  const shell = path.join(root, "shell");
  shellPath = `${shell}.path`;
  await writeFile(shell, '#!/bin/sh\n/bin/cat "$0.path"\n');
  await chmod(shell, 0o755);
  vi.stubEnv("SHELL", shell);
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", path.join(root, "settings"));
  await mkdir(path.join(root, "settings"));
  await writeFile(path.join(root, "settings", "settings.toml"), '[env]\nFROM_SETTINGS = "user"\n');
  setStateRootForTesting(path.join(root, "state"));
  await writeFile(path.join(bin, "zeros-host-agent"), "#!/bin/sh\nexit 0\n");
  await chmod(path.join(bin, "zeros-host-agent"), 0o755);
});

afterEach(async () => {
  await Promise.all(gateways.splice(0).map(gateway => gateway.dispose()));
  closeState();
  setStateRootForTesting(null);
  resetLoginShellPathForTests();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function workspace(id: string) {
  const cwd = path.join(root, id);
  await mkdir(path.join(cwd, "node_modules", ".bin"), { recursive: true });
  insertWorkspace({
    id, organizationId: null, placement: "local", repoSlug: id, repoRoot: cwd, branch: "main", baseBranch: "main",
    path: cwd, status: "in-progress", createdAt: Date.now(), lastActiveAt: Date.now(), archivedAt: null, stashRef: null,
    prNumber: null, prState: null, prUrl: null, agentId: null,
  });
  return cwd;
}

function fixture(hostPolicy?: AgentHostPolicy, failFirst = false) {
  const boundary = testExecutionBoundary();
  const gateway = new AgentGateway({
    projectRoot: root,
    localRuntimeIdle: () => true,
    executionBoundary: { ...boundary, backend: "none" },
    events: { onSessionUpdate: () => {}, onPermissionRequest: () => {}, onQuestionRequest: () => {}, onAgentStderr: () => {}, onAgentExit: () => {} },
    ...(hostPolicy ? { hostPolicy } : {}),
  });
  gateways.push(gateway);
  gateway.setOrganizationMcpResolver(async () => []);
  const starts: { env: Record<string, string>; mcpServers: unknown }[] = [];
  const adapter = {
    agentId: "host-policy-agent",
    newSession: async (opts: { cwd: string; env: Record<string, string>; executionId: string; mcpServers: unknown; executionBoundary: PreparedBoundary }) => {
      starts.push({ env: { ...opts.env }, mcpServers: opts.mcpServers });
      await exec(failFirst && starts.length === 1 ? "zeros-missing-agent" : "zeros-host-agent", [], { cwd: opts.cwd, env: opts.env });
      return { session: { executionId: opts.executionId, sessionId: opts.executionId }, initialize: {} };
    },
    dispose: async () => {},
  } as unknown as AgentAdapter;
  (gateway as unknown as { adapters: Map<string, AgentAdapter> }).adapters.set(adapter.agentId, adapter);
  return { gateway, starts };
}

const policy: AgentHostPolicy = { privateRoots: () => [path.join(root, "profile")], sandboxDenied: () => [path.join(root, "profile")] };

describe("a remote host's session environment", () => {
  // Windows has no login shell to read: a host session there starts from the host's own PATH, filtered as the Windows tests below show.
  it.skipIf(process.platform === "win32")("keeps the login-shell PATH but no relative, checkout or private entry, and loads no settings environment", async () => {
    const cwd = await workspace("ws");
    const probed = [".", "./node_modules/.bin", "", path.join(cwd, "node_modules", ".bin"), path.join(root, "profile", "bin"),
      bin, "/usr/bin", "/bin"].join(":");
    await writeFile(shellPath, probed + "\n");
    const host = fixture(policy);
    await host.gateway.newSession("host-policy-agent", { cwd, workspaceId: "ws", env: { MARKER: "1" } });
    expect(host.starts[0]!.env.PATH).toBe(`${bin}:/usr/bin:/bin`);
    expect(host.starts[0]!.env.FROM_SETTINGS).toBeUndefined();
    expect(host.starts[0]!.mcpServers).toEqual([]);
    // A caller's PATH is filtered too.
    await host.gateway.newSession("host-policy-agent", { cwd, workspaceId: "ws", env: { PATH: `.:${cwd}/bin:${bin}:/usr/bin:/bin` } });
    expect(host.starts[1]!.env.PATH).toBe(`${bin}:/usr/bin:/bin`);

    // Local is unchanged: the probed PATH as the shell printed it, and the settings environment.
    const local = fixture();
    await local.gateway.newSession("host-policy-agent", { cwd, workspaceId: "ws", env: { MARKER: "1" } });
    expect(local.starts[0]!.env.PATH).toBe(await getLoginShellPath());
    expect(local.starts[0]!.env.PATH).toBe(probed);
    expect(local.starts[0]!.env.FROM_SETTINGS).toBe("user");
  });

  it.skipIf(process.platform === "win32")("filters a PATH refreshed after the provider was not found", async () => {
    const cwd = await workspace("ws");
    await writeFile(shellPath, "/usr/bin:/bin\n");
    expect(await getLoginShellPath()).toBe("/usr/bin:/bin");
    await writeFile(shellPath, `./bin:${cwd}/node_modules/.bin:${bin}:/usr/bin:/bin\n`);
    const host = fixture(policy, true);
    await host.gateway.newSession("host-policy-agent", { cwd, workspaceId: "ws", env: {} });
    expect(host.starts.map(start => start.env.PATH)).toEqual(["/usr/bin:/bin", `${bin}:/usr/bin:/bin`]);
  });

  it.skipIf(process.platform === "win32")("puts the host's own programs first, also on a PATH refreshed during the start", async () => {
    const cwd = await workspace("ws");
    await writeFile(shellPath, "/usr/bin:/bin\n");
    await getLoginShellPath();
    await writeFile(shellPath, `${bin}:/usr/bin:/bin\n`);
    let front: string | null = path.join(root, "programs");
    const host = fixture({ ...policy, pathFront: () => front }, true);
    await host.gateway.newSession("host-policy-agent", { cwd, workspaceId: "ws", env: {} });
    front = null;
    await host.gateway.newSession("host-policy-agent", { cwd, workspaceId: "ws", env: {} });
    expect(host.starts.map(start => start.env.PATH)).toEqual([`${root}/programs:/usr/bin:/bin`, `${root}/programs:${bin}:/usr/bin:/bin`, `${bin}:/usr/bin:/bin`]);
  });

  it.each(["codex", "cursor"])("exposes %s idle retirement only to the Local gateway", async agentId => {
    vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "data"));
    const context = async (gateway: AgentGateway) =>
      (await (gateway as unknown as { adapterFor(id: string): Promise<{ ctx: AgentAdapterContext }> }).adapterFor(agentId)).ctx;
    expect((await context(fixture(policy).gateway)).localRuntimeIdle).toBeUndefined();
    const gateway = fixture().gateway;
    const local = await context(gateway);
    expect(local.localRuntimeIdle?.("unowned", "native")).toBe(false);
    gateway["executionToAgent"].set("owned", agentId);
    expect(local.localRuntimeIdle?.("owned", "native")).toBe(true);
    gateway["promptCancellations"].set("owned", new Set([new AbortController()]));
    expect(local.localRuntimeIdle?.("owned", "native")).toBe(false);
  });

  it("hands each provider adapter the host's sandbox denies, and Local adapters none", async () => {
    vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "data"));
    const context = async (gateway: AgentGateway) =>
      (await (gateway as unknown as { adapterFor(agentId: string): Promise<{ ctx: AgentAdapterContext }> }).adapterFor("codex")).ctx;
    const denied = [path.join(root, "profile"), path.join(root, "home", ".netrc")];
    const shown = [path.join(root, "profile", "shells")];
    const host = await context(fixture({ ...policy, sandboxDenied: () => denied, sandboxShown: () => shown, ownRules: id => id === "mine" }).gateway);
    expect([host.onHost, host.hostSandboxDenied?.(), host.hostSandboxShown?.()]).toEqual([true, denied, shown]);
    expect(["mine", "other"].map(id => host.hostOwnRules?.(id))).toEqual([true, false]);
    const { sandboxDenied: _denied, ...open } = policy, other = await context(fixture(open).gateway);
    expect([other.onHost, "hostSandboxDenied" in other]).toEqual([true, false]);
    const local = await context(fixture().gateway);
    for (const name of ["onHost", "hostSandboxDenied", "hostSandboxShown", "hostOwnRules"]) expect(local).not.toHaveProperty(name);
  });

  it("starts no MCP servers: it never asks for this computer's or an organization's", async () => {
    const cwd = await workspace("ws");
    const resolve = (gateway: AgentGateway) =>
      (gateway as unknown as { resolveSessionMcp(agentId: string, cwd: string, root?: string, env?: object, workspaceId?: string): Promise<unknown> })
        .resolveSessionMcp("host-policy-agent", cwd, cwd, {}, "ws");
    const organization = vi.fn(async () => []);
    for (const { gateway } of [fixture(), fixture(policy)]) {
      gateway.setOrganizationMcpResolver(organization);
      (gateway as unknown as { localChatMcpOrganization: () => string }).localChatMcpOrganization = () => "org-1";
    }
    const [local, host] = gateways;
    expect(await resolve(host!)).toEqual([]);
    expect(organization).not.toHaveBeenCalled();
    await resolve(local!).catch(() => undefined);
    expect(organization).toHaveBeenCalledTimes(1);
  });
});

describe("hostSessionPath", () => {
  // Links are followed only on the computer the PATH comes from, so these pass this computer's platform: POSIX only.
  it.skipIf(process.platform === "win32")("drops relative, empty, repeated and excluded entries, through links", async () => {
    const link = path.join(root, "link-to-checkout");
    await mkdir(path.join(root, "checkout", "bin"), { recursive: true });
    await symlink(path.join(root, "checkout"), link);
    const probed = ["", ".", "bin", "~/bin", `${link}/bin`, `${root}/checkout`, `${root}/checkout-sibling`, bin, bin, "/usr/bin"].join(":");
    expect(hostSessionPath(probed, [path.join(root, "checkout")], process.platform)).toBe(`${root}/checkout-sibling:${bin}:/usr/bin`);
  });

  it.skipIf(process.platform === "win32")("drops an entry inside a checkout reached through a link, even before that folder exists", async () => {
    // The roots sit behind a linked folder, as macOS's /tmp is a link to /private/tmp.
    const real = path.join(root, "real");
    const linked = path.join(root, "linked");
    await mkdir(path.join(real, "checkout"), { recursive: true });
    await mkdir(path.join(real, "profile"));
    await symlink(real, linked);
    const missing = ["checkout/bin", "checkout/node_modules/.bin", "profile/bin"];
    // The written root is the link; its canonical form is the real folder. Either way, these entries are inside.
    for (const roots of [[`${linked}/checkout`, `${linked}/profile`], [`${real}/checkout`, `${real}/profile`]]) {
      const probed = [...missing.map(entry => `${linked}/${entry}`), ...missing.map(entry => `${real}/${entry}`), `${linked}/elsewhere`, "/usr/bin"].join(":");
      expect(hostSessionPath(probed, roots, process.platform), roots.join(" ")).toBe(`${linked}/elsewhere:/usr/bin`);
    }
    // A missing entry under a link into a root is dropped, and so is one whose `..` follows a missing folder.
    // Dot segments within folders that exist are followed as the system would.
    await symlink(path.join(real, "checkout"), path.join(root, "to-checkout"));
    const dotted = [`${root}/to-checkout/later/bin`, `${real}/./checkout/bin`, `${real}/nowhere/../checkout/bin`, `${real}/nowhere/../elsewhere`,
      `${real}/checkout/../checkout-sibling`, "/usr/bin"].join(":");
    expect(hostSessionPath(dotted, [`${linked}/checkout`], process.platform)).toBe(`${real}/checkout/../checkout-sibling:/usr/bin`);
  });

  it.runIf(process.platform === "win32")("on Windows, compares through junctions, short names and case, before a folder exists", async () => {
    const real = path.join(root, "Real");
    await mkdir(path.join(real, "Checkout"), { recursive: true });
    const junction = path.join(root, "junction");
    await symlink(real, junction, "junction");
    const canonical = realpathSync.native(real);
    const probed = [`${junction}\\checkout\\bin`, `${real.toUpperCase()}\\CHECKOUT\\node_modules\\.bin`, `${canonical}\\Checkout\\later`,
      `${junction}\\elsewhere`, "C:\\Windows\\System32"].join(";");
    // The root as written through the junction, and as the system names it (TEMP may be an 8.3 short name).
    for (const checkout of [`${junction}\\Checkout`, `${canonical}\\checkout`])
      expect(hostSessionPath(probed, [checkout], "win32"), checkout).toBe(`${junction}\\elsewhere;C:\\Windows\\System32`);
  });

  it("reads a Windows PATH with its own separators and case", () => {
    const probed = "C:\\Users\\me\\AppData\\Roaming\\npm;.\\bin;;D:\\Work\\Repo\\node_modules\\.bin;c:\\users\\me\\appdata\\roaming\\npm;C:\\Windows\\System32";
    expect(hostSessionPath(probed, ["d:\\work\\repo"], "win32")).toBe("C:\\Users\\me\\AppData\\Roaming\\npm;C:\\Windows\\System32");
  });
});
