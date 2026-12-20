import { describe, expect, it } from "vitest";
import { launchdPlist, systemdUnit, windowsArg, windowsTaskXml, type ServiceSpec } from "../service-definition";
import { installedServices, serviceCommand, plistArguments, systemdArguments, windowsArguments } from "../service-inventory";

const label = "build.zeros.host.2b7e1f0c-6a4d-4c51-9a0e-3f8d2b6c1e7a";
// Characters each format escapes: spaces, quotes, ampersands, percent and dollar signs.
const posix: ServiceSpec = {
  label, description: "Zeros host", program: "/opt/node 24/bin/node",
  args: ["--no-global-search-paths", "/opt/zeros & co/zeros.cjs", "host", "service", "run", "--profile", "/srv/it's \"a\" 100% $HOME host"],
  workingDirectory: "/srv/host", logDirectory: "/srv/host/logs",
};

describe("reading back service definitions", () => {
  it("reads the arguments of the plists and units Zeros writes", () => {
    expect(plistArguments(launchdPlist(posix))).toEqual([posix.program, ...posix.args]);
    expect(systemdArguments(systemdUnit({ ...posix, mounts: ["/srv"] }))).toEqual([posix.program, ...posix.args]);
    expect(systemdArguments("[Service]\nExecStart=/bin/sh -c x\n")).toBeNull();
    expect(plistArguments("<plist/>")).toBeNull();
  });

  it("splits a Windows command line as the C runtime does", () => {
    const args = ["C:\\Program Files\\node\\node.exe", "a \"b\" c\\", "C:\\Users\\a b\\host\\", "plain"];
    expect(windowsArguments(args.map(windowsArg).join(" "))).toEqual(args);
    expect(windowsTaskXml({ ...posix, program: args[0]!, workingDirectory: "C:\\h", logDirectory: "C:\\h\\l",
      args: ["--no-global-search-paths", "C:\\z\\zeros.cjs"] }, "H\\u")).toContain("<Arguments>--no-global-search-paths C:\\z\\zeros.cjs</Arguments>");
  });

  it("lists only definitions with the prefix, and finds each host service's launcher and profile", () => {
    const files: Record<string, string> = {
      [`/home/u/.config/systemd/user/${label}.service`]: systemdUnit(posix),
      "/home/u/.config/systemd/user/build.zeros.host.broken.service": "[Service]\nExecStart=/bin/true\n",
      "/home/u/.config/systemd/user/other.service": systemdUnit(posix),
    };
    const deps = { platform: "linux" as const, home: "/home/u", readDir: () => Object.keys(files).map(f => f.split("/").pop()!),
      readFile: (file: string) => files[file]! };
    const services = installedServices("build.zeros.host.", deps);
    expect(services.map(s => s.label)).toEqual([label]);
    expect(serviceCommand(services[0]!, ["host"], ["--profile"]))
      .toEqual({ launcher: "/opt/zeros & co/zeros.cjs", selector: ["--profile", posix.args[6]] });
    expect(serviceCommand(services[0]!, ["cloud", "mirror"], ["--profile"])).toBeNull();
    expect(serviceCommand(services[0]!, ["host"], ["--profile", "--folder"])).toBeNull();
    expect(serviceCommand({ label, argv: ["/node", "/zeros.cjs", "host", "start"] }, ["host"], ["--profile"])).toBeNull();
    const mirror = ["/node", "--no-global-search-paths", "/z/zeros.cjs", "cloud", "mirror", "service", "run", "--workspace", "w1", "--folder", "/m"];
    expect(serviceCommand({ label, argv: mirror }, ["cloud", "mirror"], ["--workspace", "--folder"]))
      .toEqual({ launcher: "/z/zeros.cjs", selector: ["--workspace", "w1", "--folder", "/m"] });
  });

  it("asks Task Scheduler on Windows, by prefix and in UTF-8", () => {
    const calls: string[][] = [];
    const services = installedServices("build.zeros.host.", {
      platform: "win32", env: { SystemRoot: "C:\\Windows" },
      run: (file, args) => {
        calls.push([file, ...args]);
        return { status: 0, stdout: `${label}\t"C:\\Program Files\\node\\node.exe"\t--no-global-search-paths C:\\z\\zeros.cjs host service run --profile "C:\\Users\\a b\\host"\r\nbad line\r\n` };
      },
    });
    expect(calls[0]![0]).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(calls[0]!.at(-1)).toMatch(/UTF8.*'build\.zeros\.host\.'$/);
    expect(services).toEqual([{ label, argv: ["C:\\Program Files\\node\\node.exe", "--no-global-search-paths", "C:\\z\\zeros.cjs",
      "host", "service", "run", "--profile", "C:\\Users\\a b\\host"] }]);
  });
});
