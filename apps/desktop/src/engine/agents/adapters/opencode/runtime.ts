import type { AcpRuntimeManifest, AcpRuntimeTarget } from "../acp/descriptor";

const version = "2.4.4";

function target(platform: string, integrity: string): AcpRuntimeTarget {
  return {
    archiveUrl: `https://registry.npmjs.org/@opencode/cli-${platform}/-/cli-${platform}-${version}.tgz`,
    executablePath: "package/bin/opencode",
    integrity,
  };
}

export const openCodeRuntime: AcpRuntimeManifest = {
  version,
  minimumVersion: "1.16.2",
  targets: {
    "darwin-arm64": target("darwin-arm64", "sha512-byY+VGC4mANHudXNcEqlqh9AIXoZahlf+FcfAIPF59JLSw+rwjn1U8tTIzusQg0FgnZ5C2qRnLeMvqkSMgpGpw=="),
    "darwin-x64": target("darwin-x64", "sha512-5IDzfo90/5q5I5hNK7imwEpblVyigdS1y0rk2FHemlgKfNxWnB8wAEQa5RwNCVmxsFFftVUUeozSpPD/iaXwhg=="),
    "linux-arm64": target("linux-arm64", "sha512-gPmiO1m5jQS7efiF8x+3PfwueW6HCS94uC1cN5VLgTjH8GsQG3C5SbVdVZFFoZ704sV8Xjhj8xT3NdHeNDiPLQ=="),
    "linux-x64": target("linux-x64", "sha512-INPN459nna3+9qIsYpbUHL/lNRNFJG8xO6F80FGoVThDp/zsuLTdMpFRvzTvAp0qjA0q4Ob5b/ZJFopyEViYRQ=="),
  },
};
