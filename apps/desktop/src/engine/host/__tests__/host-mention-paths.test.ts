import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { RemoteCheckoutPathSchema } from "@zeros/protocol/remote-operation-catalog";
import { agentWorld } from "./agent-people";
import { git } from "./people-fixtures";

it("lists project files relative to the directory the chat's agent actually opens", async () => {
  const host = await agentWorld(["ada"]);
  const workspace = await host.workspace("ada"), chatId = await host.chat("ada", workspace);
  const root = host.checkout(workspace), file = "packages/store/src/order-total.ts";
  mkdirSync(join(root, "packages/store/src"), { recursive: true });
  writeFileSync(join(root, file), "nested");
  if (process.platform !== "win32") writeFileSync(join(root, "bad\nname.md"), "hidden");
  git(root, "add", "--", ".");
  const { paths } = await host.must<{ paths: string[] }>(host.read("ada", "checkout.list", workspace, {}));
  expect(paths).toContain(file);
  expect(paths).not.toContain("bad\nname.md");
  const prompt = "See `" + file + "`";
  await host.must(host.operate("ada", "AGENT_PROMPT", workspace, { chatId, prompt }));
  await vi.waitFor(() => expect(host.told).toEqual([prompt]), { timeout: 5_000 });
  expect(readFileSync(join(host.opened[0]!.cwd, file), "utf8")).toBe("nested");
}, 30_000);

it("permits literal punctuation but excludes absolute paths and line breaks from checkout listings", () => {
  for (const name of ["@x.md", "a b.md", '"q".md', "-flag.md", "one` @two.md", "東京.md"]) {
    expect(RemoteCheckoutPathSchema.safeParse(name).success).toBe(true);
  }
  for (const name of ["/compact", "a\n/compact", "../outside"]) {
    expect(RemoteCheckoutPathSchema.safeParse(name).success).toBe(false);
  }
});
