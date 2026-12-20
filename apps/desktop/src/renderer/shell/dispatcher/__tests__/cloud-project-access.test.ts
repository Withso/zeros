// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudProject, CloudProjects } from "../../../platform/cloud-github-levels";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../../../state/store", () => ({ useWorkspaceDispatch: () => vi.fn() }));
vi.mock("../../../features/settings/settings-navigation", () => ({ requestUserSettingsSection: vi.fn() }));

import { ControlPlaneError } from "../../../features/team/control-plane";
import {
  cloudProjectDeniedRepository, deniedRepositoryOf, forgetCloudProjectAccess, isNoRepositoryAccessReason, noRepositoryAccessReason,
  recordCloudProjectAccess,
} from "../cloud-project-access";
import { createTrayState } from "../create-tray";
import { CloudProjectPicker } from "../cloud-project-picker";

const org = "11111111-1111-4111-8111-111111111111", project = "88888888-8888-4888-8888-888888888881";
const denial = (repository: unknown, status = 404) =>
  Object.assign(new ControlPlaneError(status, "github_repository_not_found", "You can't read it"), { details: { repository } });

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});
beforeEach(() => forgetCloudProjectAccess());

describe("a cloud project's repository access on Create", () => {
  it("keeps a named denial until a later check passes; unnamed failures leave what was known", () => {
    expect(cloudProjectDeniedRepository(org, project)).toBeNull();
    recordCloudProjectAccess(org, project, { error: new Error("offline") });
    recordCloudProjectAccess(org, project, { error: new ControlPlaneError(403, "github_cloud_access_denied", "denied") });
    expect(cloudProjectDeniedRepository(org, project)).toBeNull();
    recordCloudProjectAccess(org, project, { error: denial("acme/web") });
    expect(cloudProjectDeniedRepository(org, project)).toBe("acme/web");
    expect(cloudProjectDeniedRepository("22222222-2222-4222-8222-222222222222", project)).toBeNull();
    recordCloudProjectAccess(org, project, { error: new Error("offline") });
    expect(cloudProjectDeniedRepository(org, project)).toBe("acme/web");
    recordCloudProjectAccess(org, project, { ok: true });
    expect(cloudProjectDeniedRepository(org, project)).toBeNull();
  });

  it("reads only a well-formed repository from a 403 or 404", () => {
    expect(deniedRepositoryOf(denial("acme/web", 403))).toBe("acme/web");
    expect(deniedRepositoryOf(denial("acme/web", 409))).toBeNull();
    expect(deniedRepositoryOf(denial("not a repository"))).toBeNull();
    expect(deniedRepositoryOf(denial(42))).toBeNull();
  });

  it("explains the disabled Create with the way to GitHub settings", () => {
    const reason = noRepositoryAccessReason("acme/web");
    expect(reason).toBe("Your GitHub access doesn't include acme/web.");
    expect(isNoRepositoryAccessReason(reason)).toBe(true);
    expect(createTrayState({ notice: null, reason, checking: false, computerRequired: false, computerReason: null, canManageComputer: false }))
      .toEqual({ message: reason, action: "github-settings" });
  });

  it("says which repository is out of reach on the project's row", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);
    const row = (id: string, name: string) => ({ id, name, level: "organization", repositories: [] }) as unknown as CloudProject;
    act(() => root.render(createElement(CloudProjectPicker, {
      projects: { projects: [row(project, "Web"), row("p2", "Docs")], personalAllowed: true, canCreateOrganization: true } as unknown as CloudProjects,
      selected: null, rememberedId: null, organizationName: "Acme", active: true, open: true, onOpenChange: vi.fn(), disabled: false,
      onSelect: vi.fn(), warm: vi.fn(), onNewProject: null, deniedRepositoryFor: id => id === project ? "acme/web" : null,
    })));
    const rows = [...document.querySelectorAll('[role="menuitem"]')].map(node => node.textContent);
    expect(rows).toContain("WebNo access to acme/web");
    expect(rows).toContain("Docs");
    act(() => root.unmount());
    host.remove();
  });
});
