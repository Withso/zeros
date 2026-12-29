import os from "node:os";
import { onTestFinished, vi } from "vitest";

export function addresses(entries: Record<string, readonly string[]>) {
  const read = vi.spyOn(os, "networkInterfaces");
  onTestFinished(() => { read.mockRestore(); });
  const set = (next: Record<string, readonly string[]>) => {
    read.mockReturnValue(Object.fromEntries(Object.entries(next).map(([name, values]) => [
      name, values.map(address => ({
        address, internal: name === "lo", family: address.includes(":") ? "IPv6" : "IPv4",
      } as os.NetworkInterfaceInfo)),
    ])));
  };
  set(entries);
  return { read, set };
}
