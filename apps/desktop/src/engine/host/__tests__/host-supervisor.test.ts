import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeState, insertWorkspace, setStateRootForTesting } from "../../git/state";
import type { HostAgentEvent } from "../adapter";
import { HOST_SUPERVISOR_FILE, hostSessions, hostSupervisorScript, HostSupervisorMissingError } from "../agent-gateway";
import { HostAgentSessions } from "../agent-sessions";
import { CredentialTripwire } from "../credential-tripwire";
import type { HostCredentialTripwire } from "../credential-sources";

/**
 * Every provider process of a host's sessions starts under the agent process
 * supervisor. A host package ships it beside its engine; the host names that
 * file, and doesn't start without it.
 */
let root: string;
const stops: Array<() => Promise<void>> = [];
const tripwire = () => new CredentialTripwire(() => {}) as unknown as HostCredentialTripwire;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-host-supervisor-")));
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", path.join(root, "settings"));
  vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "data"));
  // Not what the host names: a supervisor found through the environment would hide a missing file.
  vi.stubEnv("ZEROS_HOST_SUPERVISOR_SCRIPT", path.join(root, "elsewhere", HOST_SUPERVISOR_FILE));
  setStateRootForTesting(path.join(root, "state"));
});

afterEach(async () => {
  await Promise.all(stops.splice(0).map(stop => stop()));
  closeState();
  setStateRootForTesting(null);
  vi.unstubAllEnvs();
  await writable(root);
  await rm(root, { recursive: true, force: true });
});

/** The OpenCode adapter installs its permission defaults read-only; without CAP_DAC_OVERRIDE, rm needs its folders writable again. */
async function writable(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(dir, entry.name));
}

/** One OpenCode turn on a host whose package folder holds `supervisor`, against a local ACP agent. */
async function turn(supervisor: string) {
  const checkout = path.join(root, "checkout");
  await mkdir(checkout, { recursive: true });
  insertWorkspace({
    id: "ws-1", organizationId: null, placement: "local", repoSlug: "repo", repoRoot: checkout, branch: "zeros/a", baseBranch: "main",
    path: checkout, status: "in-progress", createdAt: Date.now(), lastActiveAt: Date.now(), archivedAt: null, stashRef: null,
    prNumber: null, prState: null, prUrl: null, agentId: "fixture",
  });
  // The runtime is this Node, which the adapter starts as `<runtime> acp` in the checkout: Node runs the checkout's `acp` file.
  const agent = new URL("../../agents/adapters/acp/__tests__/fake-agent.mjs", import.meta.url);
  await writeFile(path.join(checkout, "acp"), `import(${JSON.stringify(agent.href)});\n`);
  const executable = realpathSync.native(process.execPath);
  const runtime = { provider: "opencode", source: "installed", executable, version: "2.4.4",
    sha256: createHash("sha256").update(await readFile(executable)).digest("hex") } as const;
  const { gateway } = hostSessions(tripwire(), supervisor);
  const published: HostAgentEvent[] = [];
  const sessions = new HostAgentSessions(events => gateway({
    profileRoot: path.join(root, "profile"), privateRoots: () => [path.join(root, "profile"), checkout], events,
  }), () => runtime, event => published.push(event), undefined, undefined, new CredentialTripwire(() => {}));
  stops.push(() => sessions.stop());
  const turnId = randomUUID();
  expect(sessions.start({ chatId: "chat-1", turnId, provider: "opencode", cwd: checkout, nativeWorkspaceId: "ws-1", prompt: "hello", authorize: () => true }))
    .toBe(true);
  return vi.waitFor(() => {
    const done = published.find(event => event.kind === "done" && event.turnId === turnId);
    expect(done).toBeDefined();
    return done;
  }, { timeout: 15_000 });
}

it("runs a checkout's host on the supervisor's source", () => {
  expect(existsSync(hostSupervisorScript())).toBe(true);
  expect(path.basename(hostSupervisorScript())).toBe(HOST_SUPERVISOR_FILE);
});

it("doesn't start a host whose package has no supervisor, and says why", () => {
  const missing = path.join(root, "package", HOST_SUPERVISOR_FILE);
  expect(() => hostSessions(tripwire(), missing)).toThrow(HostSupervisorMissingError);
  expect(() => hostSessions(tripwire(), missing)).toThrow(
    "This host package has no agent process supervisor, so it can't run agents. Install the host package again.");
  // A folder by that name isn't the file either.
  expect(() => hostSessions(tripwire(), root)).toThrow(HostSupervisorMissingError);
});

it("starts each session's provider under the supervisor in the package folder, not one beside the gateway's own file", async () => {
  const shipped = path.join(root, "package", HOST_SUPERVISOR_FILE);
  await mkdir(path.dirname(shipped), { recursive: true });
  copyFileSync(hostSupervisorScript(), shipped);
  expect(await turn(shipped)).toMatchObject({ stopReason: "end_turn" });
}, 30_000);

it("fails a session whose named supervisor isn't one, so the host can't fall back to another", async () => {
  const fake = path.join(root, "package", HOST_SUPERVISOR_FILE);
  await mkdir(path.dirname(fake), { recursive: true });
  await writeFile(fake, "process.exit(3);\n");
  expect(await turn(fake)).toMatchObject({ stopReason: "failed" });
}, 30_000);
