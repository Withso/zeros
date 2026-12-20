import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { CloudBehaviorSettings, cloudReviewProviders, useCloudRepositoryPrompts } from "../cloud-behavior-settings";
import { modelsForAgent } from "../../agent/model-catalog";

const fixture = vi.hoisted(() => ({ personal: false, reads: [] as string[] }));
vi.mock("../../team/team-store", () => ({
  useTeams: () => ({ me: { user: { id: "current-user" } } }),
  getTeamStoreState: () => ({ me: { user: { id: "current-user" } } }),
  subscribeOrganizationSnapshots: () => () => {},
  useActiveOrganization: () => fixture.personal
    ? { isPersonal: true, seat: "pro", id: "personal-cloud", workspaceCapabilities: { local: true, cloud: true } }
    : { isPersonal: false, id: "team-cloud" },
}));
vi.mock("../../../state/use-recovering-read", () => ({
  useRecoveringRead: (_cache: unknown, key: string) => {
    fixture.reads.push(key);
    if (!key.includes("fixtures/repo")) return { data: { connections: [] } };
    return { data: { settings: { review: key.includes("personal-cloud") ? "legacy-personal" : "legacy-team",
      run_actions: [{ id: "dev", name: "Dev server", command: "pnpm dev" }] },
      prompts: { create_pr: "Start titles with JIRA-1" } } };
  },
}));
beforeEach(() => { fixture.personal = false; fixture.reads.length = 0; });
it("retains each Cloud owner's unavailable review model and scopes the common catalog to its connections", () => {
  const render = () => renderToStaticMarkup(createElement(CloudBehaviorSettings, { repository: "fixtures/repo", part: "git", active: true }));
  for (const personal of [false, true, false]) {
    fixture.personal = personal;
    const owner = personal ? "personal-cloud" : "team-cloud", id = personal ? "legacy-personal" : "legacy-team";
    const html = render();
    expect(html).toContain(">" + id + "</span>");
    expect(html).not.toContain(personal ? "legacy-team" : "legacy-personal");
    for (const { models } of cloudReviewProviders([])) expect(models.every(model => model.selectable === false)).toBe(true);
    expect(fixture.reads.at(-2)).toBe(JSON.stringify([JSON.stringify(["current-user", owner]), "fixtures/repo"]));
  }
});

it("scopes the review catalog to the owner's connected models", () => {
  const allowed = modelsForAgent("codex", null)[0]!.value;
  const [claude, codex] = cloudReviewProviders([{ provider: "codex", connected: true, models: [allowed] }]);
  expect(claude!.models.every(model => model.selectable === false)).toBe(true);
  expect(codex!.models.filter(model => model.selectable !== false).map(model => model.value)).toEqual([allowed]);
});

it("shows saved cloud action prompts and reads them with the settings document's key", () => {
  const actions = renderToStaticMarkup(createElement(CloudBehaviorSettings, { repository: "fixtures/repo", part: "actions", active: true }));
  expect(actions).not.toContain("Create PR");
  const html = renderToStaticMarkup(createElement(CloudBehaviorSettings, { repository: "fixtures/repo", part: "prompts", active: true }));
  for (const label of ["Create PR", "Review", "Fix errors", "Resolve conflicts"]) expect(html).toContain(label);
  expect(html).not.toContain("General preferences");
  expect(html).toContain(">Start titles with JIRA-1</textarea>");
  let read: unknown;
  function Probe() { read = useCloudRepositoryPrompts("team-cloud", "fixtures/repo", true); return null; }
  renderToStaticMarkup(createElement(Probe));
  expect(read).toEqual({ create_pr: "Start titles with JIRA-1" });
  expect(fixture.reads.at(-1)).toBe(JSON.stringify([JSON.stringify(["current-user", "team-cloud"]), "fixtures/repo"]));
});

it("edits the person's cloud run actions for the repository beside auto-run", () => {
  const html = renderToStaticMarkup(createElement(CloudBehaviorSettings, { repository: "fixtures/repo", part: "actions", active: true }));
  expect(html).toContain("Private to you, in every cloud workspace you create or open.");
  expect(html).toContain('value="Dev server"');
  expect(html).toContain("Auto-run after setup");
  // No folder of this repository on this Mac, so nothing to copy.
  expect(html).not.toContain("Copy from this Mac");
});
