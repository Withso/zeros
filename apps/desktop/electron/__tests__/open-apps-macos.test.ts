import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { chooseOpenApp, detectOpenApps, openInApp } from "../ipc/commands/open-apps";

const picker = vi.hoisted(() => vi.fn());
const receiver = vi.hoisted(() => ({ bundle: "", searches: 0 }));
// A detection launches Spotlight searches for every missing built-in app in parallel.
// Only the droplet's query needs the shared index during its bounded lookup.
vi.mock("node:child_process", async original => {
  const child = await original<typeof import("node:child_process")>();
  return {
    ...child,
    execFile(file: string, args: string[], options: import("node:child_process").ExecFileOptions, done: (error: Error | null, output: string) => void) {
      if (file === "mdfind") {
        if (!args[0]?.includes(receiver.bundle)) return queueMicrotask(() => done(null, ""));
        receiver.searches++;
      }
      return child.execFile(file, args, options, (error, output) => done(error, String(output)));
    },
  };
});
vi.mock("electron", () => ({ shell: {}, dialog: { showOpenDialog: picker } }));

it.skipIf(process.platform !== "darwin")("opens a folder in a moved Mac droplet, then forgets the unavailable row", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zeros-open-")));
  const originalFolder = join(root, "Original");
  const path = join(originalFolder, "Receiver.app");
  const moved = join(originalFolder, "Moved.app");
  const folder = join(root, "A workspace");
  const receipt = join(root, "received");
  const event = { sender: { id: 1 } } as never;
  const register = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
  vi.stubEnv("ZEROS_DATA_DIR", root);
  try {
    mkdirSync(folder);
    mkdirSync(originalFolder);
    execFileSync("/usr/bin/osacompile", ["-o", path, "-e", `on open theItems
      set output to open for access POSIX file "${receipt}" with write permission
      repeat with theItem in theItems
        write (POSIX path of theItem) to output
      end repeat
      close access output
    end open`]);
    receiver.bundle = "org.example.receiver-" + randomUUID();
    execFileSync("/usr/bin/plutil", ["-replace", "CFBundleIdentifier", "-string", receiver.bundle, join(path, "Contents/Info.plist")]);
    execFileSync("/usr/bin/codesign", ["-f", "-s", "-", path]);
    picker.mockResolvedValue({ canceled: false, filePaths: [path] });
    const choice = await chooseOpenApp({}, event) as { app: { id: string }; unsaved?: boolean };
    expect(choice.unsaved).not.toBe(true);
    const { app } = choice;
    renameSync(path, moved);
    execFileSync(register, ["-f", moved]);
    const find = async () => (await detectOpenApps({}, event) as { id: string; name: string }[]).find(row => row.id === app.id);
    await vi.waitFor(async () => expect((await find())?.name).toBe("Moved"), { timeout: 10_000, interval: 500 });
    await openInApp({ appId: app.id, path: folder }, event);
    await vi.waitFor(() => expect(readFileSync(receipt, "utf8").replace(/\/$/, "")).toBe(folder), { timeout: 15000 });
    // The chosen copy returns while the fallback is still registered.
    cpSync(moved, path, { recursive: true });
    expect((await find())?.name).toBe("Receiver");
    rmSync(path, { recursive: true });
    execFileSync(register, ["-u", moved]);
    rmSync(moved, { recursive: true });
    expect(await find()).toBeUndefined();
    expect(receiver.searches).toBeGreaterThan(0);
    rmSync(originalFolder, { recursive: true });
    expect(await find()).toBeUndefined();
    await expect(openInApp({ appId: app.id, path: folder }, event)).rejects.toMatchObject({ code: "appGone" });
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
