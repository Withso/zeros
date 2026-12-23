import { vi } from "vitest";
import { REMOTE_HOSTS_ARGS } from "../../../../../electron/ipc/commands/remote-hosts-args";
import { nativeRemoteHostCommands } from "../../../features/remote-hosts/remote-workspaces-sync";
import type { RemoteHostCommands } from "../remote-host-bridge";
import * as runtime from "../../runtime";

/**
 * A test's own commands, behind what main checks first in the installed app:
 * each call as the app sends it, copied as Electron copies it (a field left
 * undefined stays a field), against main's rule for that command.
 */
export function gated<T extends Partial<RemoteHostCommands>>(commands: T): T {
  return new Proxy(commands, {
    get(target, key, receiver) {
      const own = Reflect.get(target, key, receiver) as unknown, native = nativeRemoteHostCommands[key as keyof RemoteHostCommands] as ((...args: unknown[]) => unknown) | undefined;
      if (typeof own !== "function" || !native) return own;
      return (...args: unknown[]) => {
        const sent: [string, unknown][] = [];
        const spy = vi.spyOn(runtime, "nativeInvoke").mockImplementation((async (command: string, value?: unknown) => { sent.push([command, value]); }) as typeof runtime.nativeInvoke);
        try { void native(...args); } finally { spy.mockRestore(); }
        for (const [command, value] of sent) {
          const rule = REMOTE_HOSTS_ARGS[command], checked = rule?.safeParse(structuredClone(value));
          if (!checked?.success) throw new Error(`Main refuses ${command} ${JSON.stringify(value, (_, field) => field === undefined ? "undefined" : field)}: ${checked?.error.message ?? "it has no rule"}`);
        }
        return Reflect.apply(own, target, args);
      };
    },
  });
}
