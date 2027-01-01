import { setDrivePlatform } from "./drive-platform";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { openZerosDb } from "../db/database";
import { prepareGithubRemoteIdentities, projectForRoot, upsertRepoByRoot } from "../db/projects";
import { driveFolders } from "../drive/folders";
import { DriveRuntime } from "../drive/runtime";
import { handleDrive } from "../drive/window";
import { setStateRootForTesting } from "../git/state";

// The Mac's part of a shared Drive is in the source, but people only have the Local Drive.
let root: string | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setStateRootForTesting(null);
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

it("is not imported by the engine, the window or Electron", () => {
  const desktop = fileURLToPath(new URL("../../../", import.meta.url));
  const own =
    /(^|\/)(engine\/drive\/(mac|mac-catalog|mac-table|pipe)|electron\/drive-control|shared\/drive-control)\.ts$/;
  const used = /["'](@zeros\/drive-machine|[^"']*(drive\/(mac|mac-catalog|mac-table|pipe)|\/drive-control))["']/;
  const beside = /["']\.\/(mac|mac-catalog|mac-table|pipe)["']/;
  let read = 0;
  const callers = ["src", "electron", "shared"].flatMap((folder) =>
    readdirSync(join(desktop, folder), { recursive: true, encoding: "utf8" })
      .map((path) => join(folder, path))
      .filter((path) => /\.tsx?$/.test(path) && !path.includes("__tests__") && !own.test(path))
      .filter((path) => {
        read++;
        const text = readFileSync(join(desktop, path), "utf8");
        return (
          used.test(text) ||
          (path.startsWith("src/engine/drive/") && beside.test(text)) ||
          /\bdrive_rooms\b|["']drive\.request["']|\/v1\/drive\//.test(text)
        );
      }),
  );
  expect(read).toBeGreaterThan(1000);
  expect(callers).toEqual([]);
});

it("leaves a started Local Drive without a question to the server, a table or a folder of its own", async () => {
  root = mkdtempSync(join(tmpdir(), "drive-unused-"));
  const repo = join(root, "one"),
    data = join(root, "data/.appdata");
  mkdirSync(repo);
  mkdirSync(data, { recursive: true });
  setStateRootForTesting(join(root, "data"));
  vi.stubEnv("ZEROS_DATA_DIR", data);
  setDrivePlatform("darwin");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  upsertRepoByRoot({ repoRoot: repo, originUrl: "https://github.com/org/one" });
  const project = projectForRoot(repo)!;
  prepareGithubRemoteIdentities(project, [
    { remote: "origin", url: project.originUrl!, repositoryId: "123", nodeId: "node", owner: "org", repo: "one" },
  ]);
  const asked = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("No network in this test"));
  const connected = vi.spyOn(net.Socket.prototype, "connect");
  const runtime = new DriveRuntime();
  runtime.start(() => {});
  try {
    const folders = driveFolders()!;
    await folders.open(null, repo);
    const finish = await folders.begin(null, repo, { chatId: "chat" });
    writeFileSync(join(repo, ".context/drive/MEMORY.md"), "a fact");
    await finish?.();
    expect(await folders.opening(undefined, repo)).toContain("Read .context/drive/MEMORY.md first");
    expect(await handleDrive("drive.list", { repoRoot: repo }, true)).toMatchObject({ available: true });
  } finally {
    await runtime.stop();
  }
  expect(readFileSync(join(root, "data/drive/one/MEMORY.md"), "utf8")).toBe("a fact");
  expect(asked).not.toHaveBeenCalled();
  expect(connected).not.toHaveBeenCalled();
  expect(openZerosDb().prepare("SELECT name FROM sqlite_master WHERE name='drive_rooms'").all()).toEqual([]);
  expect(existsSync(join(data, "drive-machines"))).toBe(false);
  expect(existsSync(join(repo, ".context/drive-private"))).toBe(false);
});
