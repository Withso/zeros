import { resolve } from "node:path";
import type { BuildOptions } from "esbuild";

/** Never let a runtime environment variable enable network admission in a shipped build. */
export function controllerBuild(channel?: string, port?: string): Pick<BuildOptions, "plugins" | "define"> {
  if (port === undefined) return {};
  if (channel !== "dev" || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)
    throw new Error("The internal controller requires a Dev build and a loopback port.");
  return {
    define: { __ZEROS_INTERNAL_RELAY_PORT__: port },
    plugins: [{
      name: "internal-host-controller",
      setup(builder) {
        builder.onResolve({ filter: /^\.\.\/\.\.\/remote-hosts\/application-controller$/ }, () => ({
          path: resolve("apps/desktop/electron/remote-hosts/dev-controller.ts"),
        }));
      },
    }],
  };
}
