import { OPEN_CODE_MINIMUM_VERSION } from "@zeros/protocol/opencode-providers";
import type { AcpRuntimeManifest, AcpRuntimeTarget } from "../acp/descriptor";

const version = "2.4.4";

/** `archiveBytes` and `executableBytes`: what a host needs room for before it downloads. */
type OpenCodeTarget = AcpRuntimeTarget & { executableSha256: string; archiveBytes: number; executableBytes: number };

function target(platform: string, integrity: string, executableSha256: string, archiveBytes: number, executableBytes: number, executable = "opencode"): OpenCodeTarget {
  return {
    archiveUrl: `https://registry.npmjs.org/@opencode/cli-${platform}/-/cli-${platform}-${version}.tgz`,
    executablePath: `package/bin/${executable}`,
    integrity,
    executableSha256,
    archiveBytes,
    executableBytes,
  };
}

interface OpenCodeManifest extends AcpRuntimeManifest {
  targets: Readonly<Record<string, OpenCodeTarget>>;
}

export const openCodeRuntime: OpenCodeManifest = {
  version,
  minimumVersion: OPEN_CODE_MINIMUM_VERSION,
  parseVersion(stdout) {
    const version = /^(?:opencode\s+)?v?(\d+\.\d+\.\d+)(?:[+-][\w.+-]+)?$/i.exec(stdout.trim())?.[1];
    if (!version) throw new Error("OpenCode did not report a valid version.");
    return version;
  },
  targets: {
    "darwin-arm64": target("darwin-arm64", "sha512-byY+VGC4mANHudXNcEqlqh9AIXoZahlf+FcfAIPF59JLSw+rwjn1U8tTIzusQg0FgnZ5C2qRnLeMvqkSMgpGpw==",
      "851e507346b7c90b3ec50b3b7034bef03f70980f3f52dc38db3a9561856013c5", 115_524_048, 231_611_392),
    "darwin-x64": target("darwin-x64", "sha512-5IDzfo90/5q5I5hNK7imwEpblVyigdS1y0rk2FHemlgKfNxWnB8wAEQa5RwNCVmxsFFftVUUeozSpPD/iaXwhg==",
      "783a1c1cb6460db518dd6c3bd2202616478b6516de13a3fa16d3dad2e11fdab2", 115_637_613, 234_326_240),
    "linux-arm64": target("linux-arm64", "sha512-gPmiO1m5jQS7efiF8x+3PfwueW6HCS94uC1cN5VLgTjH8GsQG3C5SbVdVZFFoZ704sV8Xjhj8xT3NdHeNDiPLQ==",
      "e723c791a60d354708fffa446f2201548f0841fb62687dc30662bfdda44e761a", 128_630_228, 261_082_104),
    "linux-x64": target("linux-x64", "sha512-INPN459nna3+9qIsYpbUHL/lNRNFJG8xO6F80FGoVThDp/zsuLTdMpFRvzTvAp0qjA0q4Ob5b/ZJFopyEViYRQ==",
      "fcd03c183ab007679b84b4d0ade27cc8d71c009db5a1f5f306c87b2380c0bb40", 130_485_529, 266_795_184),
  },
};

// Keep the Windows target specific to the standalone host.
export const openCodeHostRuntime: OpenCodeManifest = {
  ...openCodeRuntime,
  targets: {
    ...openCodeRuntime.targets,
    "win32-x64": target("windows-x64", "sha512-8Hvn4pQEMA3eomp4q9yh6JARa2erqI0ViOWVSUWSvIZfG/4+8tujsbpsG/dcmMfzX7FzoX940xQMHTzR7sjkjg==",
      "09325decbff4915a45a2ec626b32eccfdee5579db088a6e8271c3d3ec11db824", 132_981_893, 270_011_272, "opencode.exe"),
  },
};
