import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { git, peopleOnOneHost } from "./people-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

/** The random texts of a signed question, by their exact length. A name as short as "w-1" turns up in them by chance. */
const RANDOM: Record<string, number> = { nonce: 43, signature: 86, keyId: 16 };
const bodyAt = (text: string) => text.lastIndexOf('{"');
const payloadOf = (text: string) => (JSON.parse(text.slice(bodyAt(text))) as { payload: string }).payload;

/** Which of these words the requests hold: their path, headers and body as sent, and what is signed in them. */
function told(received: string[], words: string[]) {
  const all = [...received, ...received.map(payloadOf)].join("\n");
  const named = all.replace(/(\\?"(nonce|signature|keyId)\\?":\\?")([\w-]+)(?=\\?")/g, (whole, start: string, name: string, value: string) => value.length === RANDOM[name] ? start : whole);
  // Seven characters or more never turn up by chance, so they are looked for everywhere.
  // A Windows path has its backslashes doubled in JSON, and once more where that is signed as a text.
  return words.filter(word => [word, word.replaceAll("\\", "\\\\"), word.replaceAll("\\", "\\\\\\\\")].some(form => (word.length < 7 ? named : all).includes(form)));
}

it("tells Zeros nothing about a repository, workspace, chat, branch or file", async () => {
  const w = await peopleOnOneHost(["arun"], clean => cleanups.push(clean));
  const id = await w.workspace("arun"), at = w.checkout(id), chatId = randomUUID(), head = git(at, "rev-parse", "HEAD");
  await w.must(w.operate("arun", "chats.upsert", id, { chat: { chatId, title: "planted-chat" } }));
  await w.must(w.operate("arun", "git.createBranch", id, { name: "planted-branch", expectedHead: head }));
  await w.must(w.operate("arun", "checkout.create", id, { path: "planted-file.md", text: "planted-text" }));
  await w.share("arun", id, "project");
  const before = w.plane.received.length;
  for (let revision = 2; revision < 5; revision++) { w.plane.publish({ members: [w.member("arun")] }); await w.heard(); }
  await vi.waitFor(() => expect(w.plane.received.length).toBeGreaterThan(before + 2));
  const { received } = w.plane, folder = path.basename(at);
  const words = ["planted", id, chatId, head, folder, w.parent, git(at, "branch", "--show-current"), fs.realpathSync(at)];
  expect(told(received, words)).toEqual([]);
  for (const text of received) expect(Object.keys(JSON.parse(payloadOf(text)) as object).sort()).toEqual(["after", "at", "formats", "hostId", "keySequence", "nonce", "profileId"]);

  // The same question with one of the words really in it is found, wherever it stands.
  const [real] = received, body = JSON.parse(real!.slice(bodyAt(real!))) as Record<string, string>, payload = JSON.parse(body.payload!) as object;
  const sent = (change: object, signed: object = {}) => real!.slice(0, bodyAt(real!)) + JSON.stringify({ ...body, payload: JSON.stringify({ ...payload, ...signed }), ...change });
  for (const word of words) for (const text of [`/${word} ${real}`, real!.replace('{"host"', `{"x-name":"${word}","host"`), sent({ name: word }), sent({ keyId: word }), sent({ signature: word }),
    sent({}, { name: word }), sent({}, { workspaces: [{ name: `my ${word}` }] }), sent({}, { nonce: word })]) expect(told([text], words), text).toContain(word);
  // Three characters of a random text are not a name.
  const chance = (length: number) => folder.padStart(length - 9, "x").padEnd(length, "y");
  expect(told([sent({ signature: chance(86), keyId: chance(16) }, { nonce: chance(43) })], words)).toEqual([]);
}, 60_000);
