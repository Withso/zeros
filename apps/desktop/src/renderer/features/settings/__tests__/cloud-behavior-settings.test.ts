import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { CloudBehaviorSettings, useCloudRepositoryPrompts } from "../cloud-behavior-settings";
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
    return { data: { settings: { review: key.includes("personal-cloud") ? "legacy-personal" : "legacy-team" },
      prompts: { create_pr: "Start titles with JIRA-1" } } };
  },
}));
vi.mock("../../../shared/ui/primitives/select", () => ({
  Select: ({ value, children }: { value: string; children: ReactNode }) => createElement("div", { "data-selected": value }, children),
  SelectTrigger: () => null, SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => children,
  SelectItem: ({ value, disabled, children }: { value: string; disabled?: boolean; children: ReactNode }) =>
    createElement("option", { value, disabled }, children),
}));
beforeEach(() => { fixture.personal = false; fixture.reads.length = 0; });
it("retains each Cloud owner's unavailable review model and scopes the common catalog to its connections", () => {
  const render = () => renderToStaticMarkup(createElement(CloudBehaviorSettings, { repository: "fixtures/repo", part: "git", active: true }));
  for (const personal of [false, true, false]) {
    fixture.personal = personal;
    const owner = personal ? "personal-cloud" : "team-cloud", id = personal ? "legacy-personal" : "legacy-team";
    const html = render();
    expect(html).toContain('data-selected="' + id + '"');
    expect(html).toContain('<option value="' + id + '" disabled=""');
    expect(html).not.toContain(personal ? "legacy-team" : "legacy-personal");
    for (const agent of ["claude", "codex"]) {
      const first = modelsForAgent(agent, null)[0]!;
      expect(html).toContain('<option value="' + first.value + '" disabled=""');
    }
    expect(fixture.reads.at(-2)).toBe(JSON.stringify([JSON.stringify(["current-user", owner]), "fixtures/repo"]));
  }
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
