import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { mergePreview } from "../merge-preview";
import { GitService } from "../git";
import { repositoryFixture } from "./repository-fixture";

async function divergence(count = 1, extra: string[] = []) {
  const { scope, git, root } = await repositoryFixture();
  const files = Array.from({ length: count }, (_, i) => `both ${i}.txt`).concat(extra);
  const commit = async (text: string) => {
    await Promise.all(files.map(file => writeFile(join(root, file), text)));
    await git("add", ".");
    await git("commit", "-m", text);
    return git("rev-parse", "HEAD");
  };
  const ancestor = await git("rev-parse", "HEAD"), headSha = await commit("topic");
  await git("switch", "main");
  const baseSha = await commit("base");
  const service = new GitService(scope);
  const preview = (params = {}) => service.handle("git.mergePreview", { headSha, baseSha, ...params });
  return { git, root, headSha, baseSha, preview, ancestor };
}

it("compares two commits without using checkout drivers, refs, index, files or object writes", async () => {
  const { git, root, preview, baseSha, headSha, ancestor } = await divergence();
  await git("config", "merge.custom.driver", "true");
  await writeFile(join(root, ".gitattributes"), "*.txt merge=custom\n");
  await writeFile(join(root, "both 0.txt"), "staged");
  await git("add", ".");
  await writeFile(join(root, "both 0.txt"), "local");
  const state = async () => [await git("show-ref"), await git("count-objects", "-v"),
    await readFile(join(root, ".git/index")), await readFile(join(root, "both 0.txt"))];
  const before = await state();
  expect(await preview()).toEqual({ state: "conflicts", baseSha, headSha, files: ["both 0.txt"], truncated: false });
  expect(await preview({ baseSha: ancestor })).toEqual({ state: "clean", baseSha: ancestor, headSha, files: [], truncated: false });
  expect(await state()).toEqual(before);
});

it.each(["binary", "union"])("honors the committed %s merge rule from the base alone", async rule => {
  const { root, git } = await repositoryFixture();
  const save = async (text: string) => {
    await writeFile(join(root, "readme.txt"), text);
    await git("add", ".");
    await git("commit", "-m", text);
    return git("rev-parse", "HEAD");
  };
  const headSha = await save("initial\ntopic\n");
  await git("switch", "main");
  await writeFile(join(root, ".gitattributes"), `*.txt merge=${rule}\n`);
  const baseSha = await save(rule === "binary" ? "base\ninitial\n" : "initial\nbase\n");
  await git("switch", "workspace/fixture");
  expect(await mergePreview(root, { baseSha, headSha })).toEqual({
    baseSha, headSha, truncated: false, state: rule === "binary" ? "conflicts" : "clean",
    files: rule === "binary" ? ["readme.txt"] : [],
  });
});

it("returns unknown instead of Git's temporary name for a file/directory conflict", async () => {
  const { root, git } = await repositoryFixture();
  await writeFile(join(root, "collision"), "file");
  await git("add", ".");
  await git("commit", "-m", "file");
  const headSha = await git("rev-parse", "HEAD");
  await git("switch", "main");
  await mkdir(join(root, "collision"));
  await writeFile(join(root, "collision", "child"), "child");
  await git("add", ".");
  await git("commit", "-m", "directory");
  const baseSha = await git("rev-parse", "HEAD");
  expect(await mergePreview(root, { baseSha, headSha })).toEqual({ state: "unknown" });
  expect(await mergePreview(root, { baseSha: headSha, headSha: baseSha })).toEqual({ state: "unknown" });
});

it("reports unknown for a missing object, a tree, a tag or a symbolic revision", async () => {
  const { git, preview } = await divergence();
  await git("tag", "-a", "release", "-m", "release");
  for (const headSha of ["f".repeat(40), await git("rev-parse", "HEAD^{tree}"), await git("rev-parse", "release"), "HEAD"])
    expect(await preview({ headSha })).toEqual({ state: "unknown" });
});

it("keeps actual names that look like conflict descriptions", async () => {
  const name = "CONFLICT (contents)";
  const { preview } = await divergence(0, [name]);
  expect(await preview()).toMatchObject({ state: "conflicts", files: [name] });
});

it.each(["line\nbreak", "back\\slash"])("reports unknown for a list containing %j", async name => {
  const { preview } = await divergence(1, [name]);
  expect(await preview()).toEqual({ state: "unknown" });
});

it("reports a bounded list of conflict names", async () => {
  const { preview } = await divergence(103);
  const result = await preview() as { files: string[] };
  expect(result).toMatchObject({ state: "conflicts", truncated: true });
  expect(result.files).toHaveLength(100);
});

it("answers unknown on deadline or while the same repository is already comparing", async () => {
  const { root, preview, baseSha, headSha } = await divergence();
  expect(await mergePreview(root, { baseSha, headSha }, 0)).toEqual({ state: "unknown" });
  const running = preview();
  expect(await preview()).toEqual({ state: "unknown" });
  expect(await running).toMatchObject({ state: "conflicts" });
});
