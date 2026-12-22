import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, expect, vi } from "vitest";
import { git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

itDirectHost("tells Zeros nothing about a repository, workspace, chat, branch or file", async () => {
  const w = await peopleOnOneHost(["arun"], clean => cleanups.push(clean));
  const id = await w.workspace("arun"), at = w.checkout(id), chatId = randomUUID(), head = git(at, "rev-parse", "HEAD");
  await w.must(w.operate("arun", "chats.upsert", id, { chat: { chatId, title: "planted-chat" } }));
  await w.must(w.operate("arun", "git.createBranch", id, { name: "planted-branch", expectedHead: head }));
  await w.must(w.operate("arun", "checkout.create", id, { path: "planted-file.md", text: "planted-text" }));
  await w.share("arun", id, "project");
  const before = w.plane.received.length;
  for (let revision = 2; revision < 5; revision++) { w.plane.publish({ members: [w.member("arun")] }); await w.heard(); }
  await vi.waitFor(() => expect(w.plane.received.length).toBeGreaterThan(before + 2));
  const said = w.plane.received.join("\n");
  const signed = w.plane.received.map(text => (JSON.parse(text.slice(text.lastIndexOf('{"'))) as { payload: string }).payload).join("\n");
  for (const word of ["planted", id, chatId, head, path.basename(at), w.parent, git(at, "branch", "--show-current"), fs.realpathSync(at)]) {
    expect(said.includes(word) || signed.includes(word), word).toBe(false);
  }
  expect(Object.keys(JSON.parse(signed.split("\n")[0]!) as object).sort()).toEqual(["after", "at", "formats", "hostId", "keySequence", "nonce", "profileId"]);
}, 60_000);
