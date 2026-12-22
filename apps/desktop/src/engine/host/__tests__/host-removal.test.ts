import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, vi } from "vitest";
import { operation, workspaceDestination } from "../../transport/__tests__/remote-host-fixtures";
import { git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const CHUNK = 64 * 1024;
const world = () => peopleOnOneHost(["arun", "priya"], clean => cleanups.push(clean));
type World = Awaited<ReturnType<typeof world>>;

/** Every way someone loses a workspace they are using, and what they hear from then on. */
const WAYS: Array<[string, (w: World, id: string) => unknown, string]> = [
  ["taken off the organization", w => w.plane.publish({ members: [w.member("arun")] }), "not-a-member"],
  ["with their device taken off", w => w.plane.publish({ members: [w.member("arun"), w.member("priya", { devices: [] })] }), "not-a-member"],
  ["taken off the project", w => w.plane.publish({ members: [w.member("arun"), w.member("priya", { projects: [] })] }), "unknown-workspace"],
  ["left with only their own work", w => w.plane.publish({ members: [w.member("arun"), w.member("priya", { projects: [{ ...w.member("priya").projects[0]!, revision: 2, otherWorkspaces: false }] })] }), "unknown-workspace"],
  ["no longer shared with", (w, id) => w.share("arun", id, "private"), "unknown-workspace"],
];

describe("someone using a workspace who is", () => {
  itDirectHost.each(WAYS)("%s gets nothing more of it within two seconds", async (_way, lose, reason) => {
    const w = await world(), id = await w.workspace("arun"), at = w.checkout(id);
    await w.share("arun", id, "shared", ["priya"]);
    fs.writeFileSync(path.join(at, "big.bin"), Buffer.alloc(2 * CHUNK, 1));
    git(at, "add", "big.bin");
    git(at, "commit", "-q", "-m", "big");
    const priya = await w.connect("priya"), principal = w.principals.priya, destination = { ...workspaceDestination(id), hostId: w.hostId };
    expect(await priya.call("snapshot", {})).toMatchObject({ ok: true });

    const chunk = (offset: number) => priya.call("read", { request: { principal, operation: "checkout.read", destination, params: { path: "big.bin", encoding: "base64", maxBytes: CHUNK, offset } } });
    expect(await chunk(0)).toMatchObject({ ok: true });
    const bytes = Buffer.from("two halves"), uploadId = randomUUID();
    const half = (offset: number) => operation(principal, "checkout.upload", destination, {
      uploadId, path: "up.txt", size: bytes.length, digest: createHash("sha256").update(bytes).digest("hex"), offset, encoding: "base64", base64: bytes.subarray(offset, offset + 5).toString("base64"),
    });
    const first = half(0);
    expect(await priya.call("operate", first)).toMatchObject({ ok: true });

    await lose(w, id);
    await vi.waitFor(async () => expect(await chunk(CHUNK)).toEqual({ ok: false, reason }), { timeout: 2_000, interval: 20 });
    expect(await priya.call("operate", half(5))).toMatchObject({ ok: false, reason });
    expect(fs.existsSync(path.join(at, "up.txt"))).toBe(false);
    // What it already sent is no way back in either.
    expect(await priya.call("operate", first)).toMatchObject({ ok: false, reason });
    expect(await priya.call("status", first)).toMatchObject({ ok: false, reason });
    const all = await priya.call("snapshot", {});
    if (reason === "not-a-member") expect(all).toMatchObject({ ok: false });
    expect(await w.read("arun", "workspace.get", id, {})).toMatchObject({ ok: true });
  }, 60_000);
});
