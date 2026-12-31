import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { cloudV2Document, type CloudV2Workspace } from "../../../platform/cloud-v2";
import { CloudWorkspaceDetailsCard, cloudStartOperation } from "../cloud-workspace-details";

const failed = (errorCode: string, extra: Record<string, unknown> = {}) => cloudV2Document({
  id: "22222222-2222-4222-8222-222222222222", organizationId: "11111111-1111-4111-8111-111111111111",
  creatorUserId: "33333333-3333-4333-8333-333333333333", name: "w", repository: "Withso/zeros",
  branch: "zeros/w", baseBranch: "main", state: "failed", errorCode, archivedAt: null,
  createdAt: "2026-10-22T00:00:00Z", updatedAt: "2026-10-22T00:00:00Z", version: 2,
  capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["codex"] },
  ...extra,
} as CloudV2Workspace);

const card = (workspace: ReturnType<typeof cloudV2Document>) => renderToStaticMarkup(createElement(CloudWorkspaceDetailsCard,
  { workspace, statusLabel: "Failed", resources: null, changing: false, onChange: vi.fn() }));

const IDLE_HINT = "Sleeps after 5 minutes without activity. Waiting servers and terminals stop.";

it("explains idle sleep in Cloud status", () => {
  expect(card({ ...failed(""), status: "stopped", error: null })).toContain(IDLE_HINT);
});

// w-33: a wake whose checkout failed showed the idle hint under "Needs attention" and nothing about why.
describe("a failed cloud workspace's status line", () => {
  it("says why it failed and that Start tries again, when the server marks it recoverable", () => {
    const html = card(failed("cloud_source_checkout_failed", { recoverable: true }));
    expect(html).toContain("The checkout couldn&#x27;t be prepared and your files were kept. Start it to try again.");
    expect(html).not.toContain(IDLE_HINT);
    expect(html).toContain("Start workspace");
  });

  it.each([
    ["cloud_source_review_required", "Zeros can't confirm that this is still the same GitHub repository. The work is kept. Start it to try again."],
    ["mcp_repository_identity_required", "Zeros can't confirm that this is still the same GitHub repository. The work is kept. Start it to try again."],
    ["cloud_repository_setup_review_required", "Zeros can't tell which setup script belongs to this workspace. The work is kept. Start it to try again."],
    ["cloud_environment_not_found", "This workspace's saved environment is missing. The work is kept. Start it to try again."],
    ["mcp_limit", "More than 128 MCP servers are set up. The work is kept. Remove some in Customize → MCP, then start it again."],
    ["worker_configuration_failed", "This workspace couldn't start right now. The work is kept. Start it to try again."],
  ])("shows the recovery guidance for %s only after a failed wake", (code, sentence) => {
    const wake = failed(code, { recoverable: true });
    expect(card(wake)).toContain(sentence.replaceAll("'", "&#x27;"));
    expect(card(wake)).toContain("Start workspace");
    expect(cloudStartOperation(wake)).toBe("recover");
    const creation = card(failed(code));
    expect(creation).not.toContain("The work is kept.");
    expect(creation).not.toContain("Start workspace");
  });

  it("uses the wake's words once the server runs the sleep rules", () => {
    const html = card(failed("cloud_environment_not_found", { recoverable: true, wakesOnUseUntil: null }));
    expect(html).toContain("The work is kept. Wake it to try again.");
    expect(html).toContain("Wake workspace");
    expect(html).not.toContain("Start workspace");
  });

  it("keeps the create wording and offers no Start when it is not recoverable", () => {
    const html = card(failed("cloud_source_checkout_failed"));
    expect(html).toContain("Check repository access and the base branch before creating a new workspace.");
    expect(html).not.toContain(IDLE_HINT);
    expect(html).not.toContain("Start workspace");
  });

  it("shows no idle hint for a failure without a reason", () => {
    expect(card(failed(""))).not.toContain(IDLE_HINT);
  });
});

it("warns when the Cloud disk reaches 90 percent used", () => {
  const usage = (usedPercent: number) => renderToStaticMarkup(createElement(CloudWorkspaceDetailsCard, {
    workspace: { ...failed(""), status: "ready" }, statusLabel: "Running", changing: false, onChange: vi.fn(),
    resources: {
      sampledAt: 0,
      cpu: { cores: 4, usedPercent: 12 },
      memory: { totalBytes: 8 * 2 ** 30, usedPercent: 50 },
      disk: { totalBytes: 64 * 2 ** 30, usedPercent },
    },
  }));
  expect(usage(89)).not.toContain("Disk almost full");
  expect(usage(90)).toContain("Disk almost full. Agents may fail soon.");
  expect(usage(98)).toMatch(/text-yellow-text[^>]*>64 GB · 98% used/);
});

describe("a failed cloud workspace's details", () => {
  it("offers Start for a workspace the server marks recoverable, and Start recovers it", () => {
    const recoverable = failed("worker_boot_timeout", { recoverable: true });
    expect(card(recoverable)).toContain("Start workspace");
    expect(cloudStartOperation(recoverable)).toBe("recover");
    // A restore failure the desktop already retries, and a stopped workspace, still wake.
    expect(cloudStartOperation(failed("checkpoint_restore_failed"))).toBe("wake");
    expect(cloudStartOperation({ ...recoverable, status: "stopped" })).toBe("wake");
  });

  it("offers no Start for a failure the server does not mark, such as a create that never ran", () => {
    expect(card(failed("worker_boot_timeout"))).not.toContain("Start workspace");
    expect(card(failed("sandbox_missing"))).not.toContain("Start workspace");
  });
});

it("links a cloud workspace's setup result to its saved output only when it can be read", () => {
  const workspace = { ...failed(""), status: "ready" as const, setup: { state: "failed" as const, startedAt: 1, finishedAt: 2, exitCode: 1 } };
  const render = (onViewSetupLog?: () => void) => renderToStaticMarkup(createElement(CloudWorkspaceDetailsCard,
    { workspace, statusLabel: "Running", resources: null, changing: false, onChange: vi.fn(), onViewSetupLog }));
  expect(render(vi.fn())).toMatch(/Failed<\/span><button[^>]*>View setup log<\/button>/);
  expect(render()).not.toContain("View setup log");
  expect(render()).toContain("Failed");
});
