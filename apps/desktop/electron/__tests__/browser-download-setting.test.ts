import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BrowserDownloadSetting } from "../browser/download-setting";

let root: string;
let home: string;
let downloads: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zeros-download-setting-"));
  home = join(root, "home");
  downloads = join(home, "Downloads");
  await mkdir(downloads, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Stands in for the keychain: only this process can seal and open. */
function keychain() {
  return {
    available: vi.fn(async () => true),
    seal: vi.fn(async (text: string) => Buffer.from(`sealed:${Buffer.from(text).toString("hex")}`)),
    unseal: vi.fn(async (sealed: Buffer) => {
      const text = sealed.toString();
      if (!text.startsWith("sealed:")) throw new Error("not sealed here");
      return { plainText: Buffer.from(text.slice(7), "hex").toString(), shouldReEncrypt: false };
    }),
  };
}

const setting = (sealing = keychain(), waitMs = 1_000) => ({
  sealing,
  setting: new BrowserDownloadSetting({ root, home, sealing, downloadsFolder: () => downloads, waitMs }),
});
const file = () => join(root, "browser-downloads.json");

describe("the setting for downloads", () => {
  it("starts with a question every time and the Downloads folder, without asking the keychain", async () => {
    const { setting: fresh, sealing } = setting();
    expect(await fresh.read()).toEqual({ permission: "ask", folder: downloads });
    expect(await fresh.shown()).toEqual({ permission: "ask", folder: "Downloads folder" });
    expect(sealing.available).not.toHaveBeenCalled();
    expect(sealing.unseal).not.toHaveBeenCalled();
  });

  it("reads nothing at start", () => {
    const { sealing } = setting();
    expect(sealing.available).not.toHaveBeenCalled();
  });

  it("keeps what the person chose for the next start", async () => {
    const exports = join(home, "Work", "exports");
    await mkdir(exports, { recursive: true });
    const first = setting().setting;
    await first.setPermission("always");
    await first.setFolder(exports);
    expect(await setting().setting.read()).toEqual({ permission: "always", folder: exports });
    expect(await setting().setting.shown()).toEqual({ permission: "always", folder: "~/Work/exports" });
    expect((await stat(file())).mode & 0o777).toBe(0o600);
    // Neither the choice nor the folder can be read from the file.
    expect(await readFile(file(), "utf8")).not.toMatch(/always|exports/);
  });

  it("goes back to the Downloads folder when the person chooses it", async () => {
    const { setting: chosen } = setting();
    await chosen.setFolder(join(root));
    expect((await chosen.shown()).folder).toBe(root);
    await chosen.setFolder(downloads);
    expect(await chosen.shown()).toEqual({ permission: "ask", folder: "Downloads folder" });
  });

  it("follows a Downloads folder that moves", async () => {
    const { setting: chosen } = setting();
    await chosen.setPermission("never");
    downloads = join(home, "New downloads");
    expect((await setting().setting.read()).folder).toBe(downloads);
  });

  it("isn't loosened by a file that wasn't sealed on this Mac", async () => {
    for (const text of [
      JSON.stringify({ permission: "always", folder: "/tmp" }),
      JSON.stringify({ version: 1, sealed: Buffer.from(JSON.stringify({ version: 1, permission: "always", folder: null })).toString("base64") }),
      "{",
      "",
    ]) {
      await writeFile(file(), text, { mode: 0o600 });
      expect(await setting().setting.read()).toEqual({ permission: "ask", folder: downloads });
    }
  });

  it("isn't loosened by a file that others can write to", async () => {
    await setting().setting.setPermission("always");
    const { chmod } = await import("node:fs/promises");
    await chmod(file(), 0o666);
    expect((await setting().setting.read()).permission).toBe("ask");
  });

  it("asks every time when the keychain refuses or doesn't answer", async () => {
    await setting().setting.setPermission("always");
    const locked = keychain();
    locked.available.mockResolvedValue(false);
    expect((await setting(locked).setting.read()).permission).toBe("ask");
    const refused = keychain();
    refused.unseal.mockRejectedValue(new Error("denied"));
    expect((await setting(refused).setting.read()).permission).toBe("ask");
    const silent = keychain();
    silent.unseal.mockReturnValue(new Promise(() => undefined));
    expect((await setting(silent, 20).setting.read()).permission).toBe("ask");
  });

  it("asks a keychain that didn't answer again, once, for the next download", async () => {
    await setting().setting.setPermission("always");
    const slow = keychain();
    let open: () => void = () => undefined;
    const answer = new Promise<void>((resolve) => { open = resolve; });
    const real = slow.unseal.getMockImplementation()!;
    slow.unseal.mockImplementation(async (sealed: Buffer) => { await answer; return real(sealed); });
    const { setting: waiting } = setting(slow, 20);
    expect((await waiting.read()).permission).toBe("ask");
    expect((await waiting.read()).permission).toBe("ask");
    expect(slow.unseal).toHaveBeenCalledTimes(1);
    open();
    await vi.waitFor(async () => expect((await waiting.read()).permission).toBe("always"));
  });

  it("keeps the old value when the new one can't be kept", async () => {
    const sealing = keychain();
    const { setting: chosen } = setting(sealing);
    await chosen.setPermission("never");
    sealing.seal.mockRejectedValueOnce(new Error("denied"));
    await expect(chosen.setPermission("always")).rejects.toThrow();
    expect((await chosen.read()).permission).toBe("never");
    expect((await setting().setting.read()).permission).toBe("never");
    sealing.available.mockResolvedValue(false);
    await expect(chosen.setPermission("always")).rejects.toThrow();
    expect((await chosen.read()).permission).toBe("never");
  });

  it("waits for a locked keychain before a change, so the folder isn't lost", async () => {
    const exports = join(home, "exports");
    await mkdir(exports);
    await setting().setting.setFolder(exports);
    const sealing = keychain();
    let unlock = () => {};
    const locked = new Promise<void>((done) => { unlock = done; });
    const { unseal } = keychain();
    sealing.unseal.mockImplementation(async (sealed) => { await locked; return unseal(sealed); });
    const { setting: slow } = setting(sealing, 10);
    expect(await slow.read()).toEqual({ permission: "ask", folder: downloads });
    const changed = slow.setPermission("always");
    setTimeout(unlock, 50);
    await changed;
    expect(await setting().setting.read()).toEqual({ permission: "always", folder: exports });
  });

  it("saves no folder when the keychain refuses to say what else was chosen", async () => {
    await setting().setting.setPermission("never");
    const refused = keychain();
    refused.unseal.mockRejectedValue(new Error("denied"));
    const { setting: chosen } = setting(refused);
    expect((await chosen.read()).permission).toBe("ask");
    await expect(chosen.setFolder(root)).rejects.toThrow();
    expect(await setting().setting.read()).toEqual({ permission: "never", folder: downloads });
    // Refused once, it opens again, and the folder joins what was chosen before.
    refused.unseal.mockImplementation(keychain().unseal.getMockImplementation()!);
    await chosen.setFolder(root);
    expect(await setting().setting.read()).toEqual({ permission: "never", folder: root });
  });

  it("saves what the person chooses to allow, also when the old choice never opens again", async () => {
    await setting().setting.setPermission("never");
    const lost = keychain();
    lost.unseal.mockRejectedValue(new Error("other key"));
    const { setting: chosen } = setting(lost);
    const heard: string[] = [];
    chosen.onChange((value) => heard.push(value.permission));
    await chosen.setPermission("ask");
    expect((await setting().setting.read()).permission).toBe("ask");
    // It may have been another one.
    expect(heard).toEqual(["ask"]);
  });

  it("makes two changes at once one after the other", async () => {
    const { setting: chosen } = setting();
    await Promise.all([chosen.setPermission("always"), chosen.setFolder(root), chosen.setPermission("never")]);
    expect(await setting().setting.read()).toEqual({ permission: "never", folder: root });
  });

  it("tells who listens when the permission changes", async () => {
    const { setting: chosen } = setting();
    const heard: string[] = [];
    chosen.onChange((value) => heard.push(value.permission));
    await chosen.setPermission("never");
    await chosen.setPermission("never");
    await chosen.setFolder(root);
    expect(heard).toEqual(["never"]);
  });

  it("takes no unknown value and no relative folder", async () => {
    const { setting: chosen } = setting();
    await expect(chosen.setPermission("yes" as never)).rejects.toThrow();
    await expect(chosen.setFolder("exports")).rejects.toThrow();
    expect(await chosen.read()).toEqual({ permission: "ask", folder: downloads });
  });
});
