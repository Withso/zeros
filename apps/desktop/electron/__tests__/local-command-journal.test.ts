import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertWindowsStorage, createPrivateWindowsProfile } from "../../src/engine/host/windows-profile";
import { LocalCommandJournal } from "../local-commands/journal";

vi.mock("node:fs/promises", async original => { const real = await original<typeof import("node:fs/promises")>(); return { ...real, rename: vi.fn(real.rename) }; });
const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function directory() { const value = await mkdtemp(join(tmpdir(), "local-command-journal-")); directories.push(value); return value; }
const A = "55555555-5555-4555-8555-555555555555", B = "66666666-6666-4666-8666-666666666666";

describe("local command journal", () => {
  it("keeps a paired machine's challenge with its prompted request across a restart, and drops it once decided", async () => {
    const root = await directory(), challenge = "c".repeat(43);
    const journal = await LocalCommandJournal.open(root, A);
    expect(await journal.begin("r-machine", challenge)).toBe(true);
    // A second sight never replaces it.
    expect(await journal.begin("r-machine", "d".repeat(43))).toBe(false);
    await journal.begin("r-mac");
    const reopened = await LocalCommandJournal.open(root, A);
    expect([reopened.challenge("r-machine"), reopened.challenge("r-mac")]).toEqual([challenge, undefined]);
    await reopened.mark("r-machine", "approved");
    expect(reopened.challenge("r-machine")).toBeUndefined();
    await expect(reopened.begin("r-short", "c".repeat(42))).rejects.toThrow();
    // The Mac's file is as it always was: no challenge field where none was given.
    const [file] = await readdir(join(root, "local-commands"));
    const entries = JSON.parse(await readFile(join(root, "local-commands", file!), "utf8")).entries;
    expect(Object.keys(entries["r-mac"]).sort()).toEqual(["at", "state"]);
    // A challenge that isn't 32 bytes of base64url makes the journal unreadable rather than trusted.
    await writeFile(join(root, "local-commands", file!), JSON.stringify({ version: 1, entries: { x: { state: "prompted", at: 1, challenge: "short" } } }));
    await expect(LocalCommandJournal.open(root, A)).rejects.toThrow("unreadable");
  });

  it("keeps the later of two steps written at once, and says when the last write is over, also a failed one", async () => {
    const root = await directory(), journal = await LocalCommandJournal.open(root, A);
    const real = vi.mocked(rename).getMockImplementation()!;
    let write!: () => void;
    vi.mocked(rename).mockImplementationOnce(async (...paths) => { await new Promise<void>(resolve => { write = resolve; }); return real(...paths); });
    const first = journal.begin("r-1");
    await vi.waitFor(() => expect(write).toBeTruthy());
    const second = journal.begin("r-2");
    await Promise.race([second, new Promise(resolve => setTimeout(resolve, 200))]);
    write(); await Promise.all([first, second]);
    expect((await LocalCommandJournal.open(root, A)).size).toBe(2);
    vi.mocked(rename).mockRejectedValueOnce(new Error("disk full"));
    const failed = journal.begin("r-3").catch((error: Error) => error.message), third = journal.begin("r-4");
    await journal.settled();
    expect(await failed).toBe("disk full");
    expect(await third).toBe(true);
    expect((await LocalCommandJournal.open(root, A)).size).toBe(4);
  });

  it("never lets a request that was approved or running start again after a restart", async () => {
    const root = await directory();
    const journal = await LocalCommandJournal.open(root, A);
    expect(await journal.begin("r-prompted")).toBe(true);
    expect(await journal.begin("r-prompted")).toBe(false);
    for (const id of ["r-approved", "r-running", "r-done"]) await journal.begin(id);
    await journal.mark("r-approved", "approved");
    await journal.mark("r-running", "approved"); await journal.mark("r-running", "running");
    await journal.mark("r-done", "approved"); await journal.mark("r-done", "running"); await journal.finish("r-done", "completed");
    const reopened = await LocalCommandJournal.open(root, A);
    expect(reopened.recover()).toEqual([{ requestId: "r-approved", outcome: "interrupted", state: "approved" }, { requestId: "r-running", outcome: "interrupted", state: "running" }]);
    expect(reopened.state("r-prompted")).toBe("prompted");
    expect(reopened.state("r-done")).toEqual("done");
    expect(reopened.outcome("r-done")).toBe("completed");
    expect(await reopened.begin("r-running")).toBe(false);
    expect(await reopened.begin("r-done")).toBe(false);
    expect(reopened.recover()).toEqual([{ requestId: "r-approved", outcome: "interrupted", state: "approved" }, { requestId: "r-running", outcome: "interrupted", state: "running" }]);
  });

  it("keeps each signed-in account's requests apart, holds no command or output, and stays private", async () => {
    // Windows has no mode bits: there the journal inherits its folder's access list,
    // so the test starts from a private folder and checks the journal kept it private.
    const windows = process.platform === "win32";
    const root = windows ? join(await directory(), "private") : await directory();
    if (windows) createPrivateWindowsProfile(root);
    const a = await LocalCommandJournal.open(root, A);
    await a.begin("shared-id"); await a.mark("shared-id", "approved");
    const b = await LocalCommandJournal.open(root, B);
    expect(b.state("shared-id")).toBeUndefined();
    expect(await b.begin("shared-id")).toBe(true);
    const files = await readdir(join(root, "local-commands"));
    expect(files).toHaveLength(2);
    for (const name of files) {
      expect(name).not.toContain(A); expect(name).not.toContain(B);
      if (!windows) expect((await stat(join(root, "local-commands", name))).mode & 0o777).toBe(0o600);
    }
    if (windows) assertWindowsStorage(root, [join(root, "local-commands"), ...files.map(name => join(root, "local-commands", name))]);
    else expect((await stat(join(root, "local-commands"))).mode & 0o777).toBe(0o700);
    await expect(LocalCommandJournal.open(root, "not-an-account/../x")).rejects.toThrow();
  });

  it("treats an unreadable journal as fail-closed: nothing it might have started runs again", async () => {
    const root = await directory();
    const journal = await LocalCommandJournal.open(root, A);
    await journal.begin("r1");
    const [name] = await readdir(join(root, "local-commands"));
    await writeFile(join(root, "local-commands", name!), "{not json");
    await expect(LocalCommandJournal.open(root, A)).rejects.toThrow();
    expect(await readFile(join(root, "local-commands", name!), "utf8")).toBe("{not json");
  });

  it("forgets finished requests after a week and bounds what it keeps", async () => {
    const root = await directory();
    let now = 1_000_000;
    const journal = await LocalCommandJournal.open(root, A, () => now);
    for (let i = 0; i < 600; i++) { await journal.begin(`r${i}`); await journal.mark(`r${i}`, "approved"); await journal.finish(`r${i}`, "completed"); }
    expect(journal.size).toBeLessThanOrEqual(500);
    now += 8 * 24 * 3600_000;
    await journal.begin("fresh");
    expect(journal.size).toBe(1);
  });
});
