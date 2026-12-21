import { resolve } from "node:path";
import type { BuildOptions } from "esbuild";
import type { TestRelayTarget } from "./relay-target";

// The staging Worker origin relayEndpoint accepts for an account target; a
// build never pins a loopback Relay this way. The build config cannot load
// relay-target's crypto dependencies, and internalController checks the
// pinned target again at runtime.
const STAGING_ORIGIN = /^https:\/\/zeros-relay-staging\.[a-z0-9-]+\.workers\.dev$/;

/** Never let a runtime environment variable enable network admission in a shipped build. */
export function controllerBuild(channel?: string, port?: string, origin?: string, direct?: string): Pick<BuildOptions, "plugins" | "define"> {
  if (port === undefined && origin === undefined && direct === undefined) return {};
  if (channel !== "dev" || [port, origin, direct].filter(value => value !== undefined).length !== 1)
    throw new Error("Choose one internal host configuration for a Dev build.");
  let target: TestRelayTarget | undefined;
  if (direct !== undefined) {
    if (direct !== "1") throw new Error("Set ZEROS_INTERNAL_DIRECT_HOSTS to 1 to enable Local and SSH.");
  } else if (port !== undefined) {
    if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)
      throw new Error("The internal controller requires a Dev build and a loopback port.");
    target = { port: Number(port) };
  } else {
    if (!STAGING_ORIGIN.test(origin!)) throw new Error("The internal controller requires the staging Relay's HTTPS origin.");
    target = { account: { origin: origin! } };
  }
  return {
    ...(target && { define: { __ZEROS_INTERNAL_RELAY_TARGET__: JSON.stringify(target) } }),
    plugins: [{
      name: "internal-host-controller",
      setup(builder) {
        builder.onResolve({ filter: /^\.\.\/\.\.\/remote-hosts\/application-controller$/ }, () => ({
          path: resolve("apps/desktop/electron/remote-hosts", target ? "dev-controller.ts" : "dev-direct-controller.ts"),
        }));
      },
    }],
  };
}
