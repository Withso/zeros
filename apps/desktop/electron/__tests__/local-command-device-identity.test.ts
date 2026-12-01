import { describe, expect, it } from "vitest";
import { alwaysAllowFor, cleanDeviceName, computerName, deviceIdFor, machineIdFor, setAlwaysAllowFor } from "../local-commands/device-identity";

describe("local command device identity", () => {
  it("keeps one id per account and install, and never shares it between accounts", () => {
    const values = new Map<string, string>(), store = { get: (key: string) => values.get(key) ?? "", set: (key: string, value: string) => { values.set(key, value); } };
    const a = deviceIdFor(store, "account-a"), again = deviceIdFor(store, "account-a"), b = deviceIdFor(store, "account-b");
    expect(again).toBe(a); expect(b).not.toBe(a);
    for (const key of values.keys()) expect(key).not.toContain("account");
  });

  it("keeps Always allow per account, and gives an ownerless pre-upgrade device-wide consent to no account", () => {
    const values = new Map<string, string>([["localCommandsAlwaysAllow", "true"]]);
    const store = { get: (key: string) => values.get(key) ?? "", set: (key: string, value: string) => { if (value) values.set(key, value); else values.delete(key); } };
    // Nobody can tell which account granted it, so the first reader is asked again.
    expect(alwaysAllowFor(store, "account-a")).toBe(false);
    expect(values.has("localCommandsAlwaysAllow")).toBe(false);
    expect(alwaysAllowFor(store, "account-b")).toBe(false);
    setAlwaysAllowFor(store, "account-b", true);
    setAlwaysAllowFor(store, "account-a", false);
    expect([alwaysAllowFor(store, "account-a"), alwaysAllowFor(store, "account-b")]).toEqual([false, true]);
    for (const key of values.keys()) expect(key).not.toContain("account");
  });

  it("names the Mac by ComputerName, falling back to its host name, within the wire's bounds", async () => {
    expect(await computerName({ platform: "darwin", run: async () => "Alex's MacBook Pro\n", host: () => "ignored" })).toBe("Alex's MacBook Pro");
    expect(await computerName({ platform: "darwin", run: async () => { throw new Error("no scutil"); }, host: () => "studio.local" })).toBe("studio");
    expect(await computerName({ platform: "linux", run: async () => "unused", host: () => "builder" })).toBe("builder");
    expect(cleanDeviceName(" a\u0007b ")).toBe("ab");
    expect(cleanDeviceName("x".repeat(200))!.length).toBe(128);
    expect(cleanDeviceName("\u0001")).toBeUndefined();
  });

  it("hashes the hardware UUID per account, so every install on one Mac shares it and accounts cannot be linked", async () => {
    const ioreg = (uuid: string) => async (file: string, args: string[]) => {
      expect([file, args]).toEqual(["/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]]);
      return `+-o J314sAP  <class IOPlatformExpertDevice>\n    "IOPlatformSerialNumber" = "SERIAL"\n    "IOPlatformUUID" = "${uuid}"\n`;
    };
    const uuid = "0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9";
    const a = await machineIdFor("account-a", { platform: "darwin", run: ioreg(uuid) });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toContain(uuid.toLowerCase().replaceAll("-", ""));
    expect(await machineIdFor("account-a", { platform: "darwin", run: ioreg(uuid.toLowerCase()) })).toBe(a);
    expect(await machineIdFor("account-b", { platform: "darwin", run: ioreg(uuid) })).not.toBe(a);
    expect(await machineIdFor("account-a", { platform: "darwin", run: ioreg("1A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9") })).not.toBe(a);
    expect(await machineIdFor("account-a", { platform: "darwin", run: async () => { throw new Error("no ioreg"); } })).toBeNull();
    expect(await machineIdFor("account-a", { platform: "darwin", run: async () => "no uuid here" })).toBeNull();
    expect(await machineIdFor("account-a", { platform: "linux", run: ioreg(uuid) })).toBeNull();
  });
});
