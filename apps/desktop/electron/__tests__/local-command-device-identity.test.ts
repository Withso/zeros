import { describe, expect, it } from "vitest";
import { RemoteDeviceNameSchema } from "@zeros/protocol/remote-pairing";
import { alwaysAllowFor, cleanDeviceName, computerName, deviceIdFor, deviceNameFor, machineIdFor, pairingName, setAlwaysAllowFor } from "../local-commands/device-identity";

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

  // Run 13: a VM's ComputerName became its EC2 host name after a reboot, and the Mac was renamed to it everywhere.
  it("keeps the registered name when the Mac's name becomes its network host name, and follows a person's rename", async () => {
    const values = new Map<string, string>(), store = { get: (key: string) => values.get(key) ?? "", set: (key: string, value: string) => { values.set(key, value); } };
    // scutil answers the ComputerName, and a HostName only when one is set; host() is the network host name.
    const mac = (computer: string | null, host: string, hostName?: string) => ({ platform: "darwin" as const, host: () => host,
      run: async (_file: string, args: string[]) => {
        const value = args[1] === "ComputerName" ? computer : args[1] === "HostName" ? hostName : undefined;
        if (value == null) throw new Error("not set");
        return `${value}\n`;
      } });
    const vm = "ip-172-16-255-2.us-west-2.compute.internal";
    expect(await deviceNameFor(store, mac("Apple Virtual Machine 1", vm))).toBe("Apple Virtual Machine 1");
    // Run 13: a reboot set the VM's ComputerName to its network host name.
    expect(await deviceNameFor(store, mac(vm, vm))).toBe("Apple Virtual Machine 1");
    expect(await deviceNameFor(store, mac(`${vm.toUpperCase()}.`, vm))).toBe("Apple Virtual Machine 1");
    expect(await deviceNameFor(store, mac("builder.example.internal", "other.internal", "builder.example.internal"))).toBe("Apple Virtual Machine 1");
    // No ComputerName: the network host name it falls back to keeps the registered name too.
    expect(await deviceNameFor(store, mac(null, "builder.example.internal"))).toBe("Apple Virtual Machine 1");
    // A person's renames show, dotted or not, unless the name is this machine's own network host name.
    expect(await deviceNameFor(store, mac("Alex's MacBook Pro", vm))).toBe("Alex's MacBook Pro");
    expect(await deviceNameFor(store, mac("Alex.MBP", vm))).toBe("Alex.MBP");
    expect(await deviceNameFor(store, mac("alex-mbp.lan", "ip-10-0-0-1.ec2.internal"))).toBe("alex-mbp.lan");
    // Bonjour's .local name is derived from the ComputerName itself, so it never makes a rename a host name.
    expect(await deviceNameFor(store, mac("alexmbp", "alexmbp.local"))).toBe("alexmbp");
    expect(await deviceNameFor(store, mac("ip-10-0-0-1.ec2.internal", "ip-10-0-0-1.ec2.internal"))).toBe("alexmbp");
    // With no name registered before, a host name is still better than none.
    const fresh = new Map<string, string>(), empty = { get: (key: string) => fresh.get(key) ?? "", set: (key: string, value: string) => { fresh.set(key, value); } };
    expect(await deviceNameFor(empty, mac(vm, vm))).toBe(vm);
  });

  it.each([
    ["Alex\u2019s MacBook Pro", "Alex\u2019s MacBook Pro"], ["  Studio\u202e\n Mac\u2028 ", "Studio Mac"],
    ["\u{1F4BB}".repeat(70), "\u{1F4BB}".repeat(64)], [`${"x".repeat(63)} y`, "x".repeat(63)], ["\u200b \n", "Mac"],
  ])("gives a computer it asks to be added to a name that it accepts", (own, given) => {
    expect(pairingName(own)).toBe(given);
    expect(RemoteDeviceNameSchema.parse(given)).toBe(given);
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
