// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeCloudProject } from "../../../platform/cloud-github-levels";
import { ControlPlaneError } from "../../team/control-plane";
import { getOrganizationStoreGeneration } from "../../team/team-store";
import { DeleteCloudProjectSection } from "../delete-cloud-project-section";

vi.mock("../../../platform/cloud-github-levels", () => ({ removeCloudProject: vi.fn() }));
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: vi.fn() }));

const organization = { id: "org", name: "Withso" };
const project = { id: "project", name: "Zeros", level: "organization", canEdit: true } as const;
const onDeleted = vi.fn();
const onDeleteFailed = vi.fn();

let container: HTMLDivElement;
let root: Root;

function deleteButton(scope: ParentNode): HTMLButtonElement {
  const button = [...scope.querySelectorAll("button")].find(node => node.textContent === "Delete cloud project");
  expect(button).toBeDefined();
  return button!;
}

async function confirmDelete() {
  act(() => root.render(createElement(DeleteCloudProjectSection, { organization, project, active: true, onDeleted, onDeleteFailed })));
  act(() => deleteButton(container).click());
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  await act(async () => deleteButton(dialog!).click());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  vi.mocked(getOrganizationStoreGeneration).mockReturnValue(0);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("DeleteCloudProjectSection", () => {
  it("deletes the confirmed project in its organization", async () => {
    vi.mocked(removeCloudProject).mockResolvedValue(undefined);
    await confirmDelete();
    expect(removeCloudProject).toHaveBeenCalledExactlyOnceWith("org", "project");
    expect(onDeleted).toHaveBeenCalledExactlyOnceWith(project);
    expect(onDeleteFailed).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("refreshes the project list and keeps confirmation open on failure", async () => {
    vi.mocked(removeCloudProject).mockRejectedValue(new ControlPlaneError(403, "forbidden", "Permission changed."));
    await confirmDelete();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onDeleteFailed).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe("Permission changed.");
  });

  it("completes deletion when the project is already missing", async () => {
    vi.mocked(removeCloudProject).mockRejectedValue(new ControlPlaneError(404, "not_found", "Project missing."));
    await confirmDelete();
    expect(onDeleted).toHaveBeenCalledExactlyOnceWith(project);
    expect(onDeleteFailed).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("skips refresh callbacks when the account changes during DELETE", async () => {
    vi.mocked(removeCloudProject).mockImplementationOnce(async () => {
      vi.mocked(getOrganizationStoreGeneration).mockReturnValue(1);
      throw new Error("Your account changed while loading cloud workspaces");
    });
    await confirmDelete();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onDeleteFailed).not.toHaveBeenCalled();
  });
});
