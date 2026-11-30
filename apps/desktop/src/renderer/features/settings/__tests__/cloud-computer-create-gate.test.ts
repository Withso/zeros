import { afterEach, expect, it, vi } from "vitest";
import { getCloudV2InstalledRepositories } from "../../../platform/cloud-v2";
import { cloudComputerRepositoriesCache, cloudComputerRepositoriesKey,
  prefetchCloudComputerRepositories, refreshCloudComputerRepositories } from "../cloud-computer-v2-create-gate";

const state = vi.hoisted(() => ({ userId: "original" }));
vi.mock("../../team/team-store", async (original) => ({
  ...(await original<typeof import("../../team/team-store")>()),
  getTeamStoreState: () => ({ me: { user: { id: state.userId } } }),
}));
vi.mock("../../../platform/cloud-v2", async (original) => ({
  ...(await original<typeof import("../../../platform/cloud-v2")>()),
  getCloudV2InstalledRepositories: vi.fn(),
}));

afterEach(() => cloudComputerRepositoriesCache.clear());

it("does not reload a previous account's create-gate key after an in-flight read", async () => {
  let settle!: (rows: []) => void;
  vi.mocked(getCloudV2InstalledRepositories).mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
  const current = prefetchCloudComputerRepositories("original", "org");
  await vi.waitFor(() => expect(getCloudV2InstalledRepositories).toHaveBeenCalledExactlyOnceWith("org"));

  refreshCloudComputerRepositories("original", "org");
  state.userId = "next";
  settle([]);
  await current;

  const key = cloudComputerRepositoriesKey("original", "org");
  await vi.waitFor(() => expect(cloudComputerRepositoriesCache.peekSnapshot(key).error?.message).toContain("Your account changed"));
  expect(getCloudV2InstalledRepositories).toHaveBeenCalledTimes(1);
});
