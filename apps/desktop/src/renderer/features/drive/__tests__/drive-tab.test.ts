import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ files: 0 }));
vi.mock("../../settings/internal-features", () => ({ useInternalFeatureActive: () => true }));
const everywhere = vi.hoisted(() => vi.fn(() => false));
vi.mock("../../team/organization-capabilities", () => ({ localWorkShowsEverywhere: everywhere }));
vi.mock("../../team/organization-switcher", () => ({ LOCAL_ORGANIZATION_LABEL: "Local" }));
vi.mock("../../../state/use-projects", () => ({ useProjects: () => ({ projects: [] }) }));
vi.mock("../../../shell/add-project-provider", () => ({ useAddProject: () => ({ openProject: () => {} }) }));
vi.mock("../drive-data", async (original) => ({
  ...(await original<typeof import("../drive-data")>()),
  useDrives: () => ({
    data: {
      drives: [
        { id: "a", kind: "project", name: "Lantern", owner: "Lantern", files: state.files, bytes: 0, changed: null },
      ],
    },
    refresh: () => {},
  }),
}));

const { useDriveTab } = await import("../drive-page");
const page = (personal: boolean | undefined) =>
  renderToStaticMarkup(createElement(() => useDriveTab(true, personal).page));

beforeEach(() => Object.assign(state, { files: 0 }));

it("explains the tab until the first file", () => {
  expect(page(true)).toContain("Agents keep their notes here too.");
  state.files = 1;
  expect(page(true)).not.toContain("Agents keep their notes here too.");
});

it("shows this Mac's drives whichever workspace was open last", () => {
  expect(page(true)).toContain("data-drive-entry");
});

it("says in an organization that its drives come later", () => {
  expect(page(false)).toContain("Drives for organizations come later. Your own are under Local.");
  expect(page(false)).not.toContain("data-drive-entry");
  expect(page(undefined)).toBe("");
});

it("shows them in an organization that lists this Mac's projects", () => {
  everywhere.mockReturnValue(true);
  for (const personal of [false, undefined]) expect(page(personal)).toContain("data-drive-entry");
  everywhere.mockReturnValue(false);
});
