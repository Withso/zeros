import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect } from "vitest";
import { git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("two people in one workspace", () => {
  itDirectHost("never write over each other's version of a file", async () => {
    const w = await peopleOnOneHost(["arun", "priya"], clean => cleanups.push(clean));
    const id = await w.workspace("arun"), file = path.join(w.checkout(id), "README.md");
    await w.share("arun", id, "shared", ["priya"]);
    const save = (who: "arun" | "priya", text: string, over: string) => w.operate(who, "checkout.write", id, { path: "README.md", text, expectedDigest: sha(over) });
    const both = await Promise.all([save("arun", "his\n", "shared\n"), save("priya", "hers\n", "shared\n")]);
    expect(both.filter(reply => reply.ok)).toHaveLength(1);
    const kept = both[0]!.ok ? "his\n" : "hers\n", late = both[0]!.ok ? "priya" : "arun";
    expect(fs.readFileSync(file, "utf8")).toBe(kept);
    expect(await save(late, "again\n", "shared\n")).toMatchObject({ ok: false });
    expect(await w.operate(late, "checkout.delete", id, { path: "README.md", expectedDigest: sha("shared\n") })).toMatchObject({ ok: false });
    expect(fs.readFileSync(file, "utf8")).toBe(kept);
    // Whoever was late reads the newer version and saves over that.
    expect(await w.read(late, "checkout.read", id, { path: "README.md" })).toMatchObject({ ok: true, result: { text: kept } });
    expect(await save(late, "both\n", kept)).toMatchObject({ ok: true });
    expect(fs.readFileSync(file, "utf8")).toBe("both\n");
  }, 60_000);

  itDirectHost("never commit what the other staged since they looked", async () => {
    const w = await peopleOnOneHost(["arun", "priya"], clean => cleanups.push(clean));
    const id = await w.workspace("arun"), at = w.checkout(id);
    await w.share("arun", id, "shared", ["priya"]);
    fs.writeFileSync(path.join(at, "README.md"), "his\n");
    await w.must(w.operate("arun", "git.stage", id, { paths: ["README.md"] }));
    const { indexFingerprint } = await w.must<{ indexFingerprint: string }>(w.read("arun", "git.status", id, {}));
    await w.must(w.operate("priya", "checkout.create", id, { path: "hers.md", text: "hers\n" }));
    await w.must(w.operate("priya", "git.stage", id, { paths: ["hers.md"] }));
    const head = git(at, "rev-parse", "HEAD");
    expect(await w.operate("arun", "git.commit", id, { message: "mine", expectedIndexFingerprint: indexFingerprint })).toMatchObject({ ok: false });
    expect(git(at, "rev-parse", "HEAD")).toBe(head);
    expect(git(at, "diff", "--cached", "--name-only").split("\n")).toEqual(["README.md", "hers.md"]);
  }, 60_000);
});
