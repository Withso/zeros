import { resolve } from "node:path";
import type { BuildOptions } from "esbuild";
import type { BuiltPlace } from "../../src/cli-place";
import type { TestRelayTarget } from "./relay-target";

// The staging Worker origin relayEndpoint accepts for an account target; a
// build never pins a loopback Relay this way. The build config cannot load
// relay-target's crypto dependencies, and internalController checks the
// pinned target again at runtime.
const STAGING_ORIGIN = /^https:\/\/zeros-relay-staging\.[a-z0-9-]+\.workers\.dev$/;

/**
 * Never let a runtime environment variable enable network admission in a shipped build. `place`: that of Alpha or of
 * Production, from files in the repository (scripts/internal-release/place.mjs), never from the build's environment.
 */
export function controllerBuild(channel?: string, port?: string, origin?: string, direct?: string, place: BuiltPlace | null = null): Pick<BuildOptions, "plugins" | "define"> {
  if (place) {
    if ((channel || "stable") !== (place.place === "production" ? "stable" : place.place) || port !== undefined || origin !== undefined || direct !== undefined) throw new Error("A released app reaches its own Relay only.");
    return build({ account: { origin: place.relay } }, { __ZEROS_CLI_PLACE__: JSON.stringify(place) });
  }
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
  return build(target);
}

function build(target?: TestRelayTarget, define?: Record<string, string>): Pick<BuildOptions, "plugins" | "define"> {
  return {
    ...(target && { define: { __ZEROS_INTERNAL_RELAY_TARGET__: JSON.stringify(target), ...define } }),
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
