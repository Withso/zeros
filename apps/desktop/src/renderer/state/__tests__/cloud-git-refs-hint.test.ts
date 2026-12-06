import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { refreshCloudGitRefsFromHint, registerCloudGitRefsRefresher } from "../cloud-git-refs-hint";

it("forwards a hint to the refresher the shell registered, and to nothing once it unregisters", () => {
  const refresh = vi.fn();
  refreshCloudGitRefsFromHint("cloud://org/before");
  const off = registerCloudGitRefsRefresher(refresh);
  refreshCloudGitRefsFromHint("cloud://org/ws");
  off();
  refreshCloudGitRefsFromHint("cloud://org/after");
  expect(refresh.mock.calls).toEqual([["cloud://org/ws"]]);
});

it("keeps a newer registration when an older one unregisters", () => {
  const older = vi.fn(), newer = vi.fn();
  const offOlder = registerCloudGitRefsRefresher(older);
  const offNewer = registerCloudGitRefsRefresher(newer);
  offOlder();
  refreshCloudGitRefsFromHint("cloud://org/ws");
  expect(older).not.toHaveBeenCalled();
  expect(newer).toHaveBeenCalledOnce();
  offNewer();
});

// The lifecycle is bundled with stubbed runtime boundaries (cloud-workspace-interaction); a shell import pulls the
// bridge and app modules into that bundle.
it("keeps the cloud workspace lifecycle free of shell imports", () => {
  const source = readFileSync(new URL("../cloud-workspace-lifecycle.tsx", import.meta.url), "utf8");
  expect(source).not.toMatch(/from\s+["']\.\.\/shell\//);
});
