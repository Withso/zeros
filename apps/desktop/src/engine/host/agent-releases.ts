import { join } from "node:path";
import { openCodeHostRuntime } from "../agents/adapters/opencode/runtime";
import { compareVersions } from "../agents/probes";

/** The agents Zeros can install on a host, each into a folder of its own that nobody's own installation shares. */
export const INSTALLABLE_AGENTS = ["claude", "codex", "cursor", "opencode"] as const;
export type InstallableAgent = (typeof INSTALLABLE_AGENTS)[number];
/** What lies in a folder of its own below `agent-runtimes`. */
export type InstalledPart = InstallableAgent | "claude-library" | "gh";

export interface AgentDownload {
  url: string;
  bytes: number;
  /** `sha256` or `sha512` and the digest in hex. */
  digest: readonly ["sha256" | "sha512", string];
  /** What is taken out of the archive. Absent: the download is the program itself. */
  members?: readonly string[];
  /** For an npm package: which of its files are taken, by their names in it, and the folder they go into. */
  npm?: { files: RegExp; into: string };
}

/** One exact version for one system, from its maker's own address, with the maker's own checksum. */
export interface AgentRelease extends AgentDownload {
  version: string;
  /** Its folder's name below the version's. */
  system: string;
  /** What it needs beside the first download. */
  also?: readonly AgentDownload[];
  /** For a program that is many files: one checksum of all of them, as `filesDigest` makes it. Only those its maker marked can be started. */
  filesSha256?: string;
  /** What it takes on disk once unpacked, the download not counted. */
  unpackedBytes: number;
  /** The program, inside the release's own folder. */
  executable: string;
  executableSha256: string;
  /** Where the maker's address may redirect to. */
  hosts: readonly string[];
  /** Who must have signed the program on a Mac. */
  macosTeamId?: string;
}

/**
 * The newest first, each with `platforms` of https://downloads.claude.ai/claude-code-releases/<version>/manifest.json. Its
 * signature was checked with the maker's key 31DD DE24 DDFA B679 F42D 7BD2 BAA9 29FF 1A7E CACE when these were taken over.
 */
const claude: readonly (readonly [version: string, systems: Record<string, readonly [bytes: number, sha256: string]>])[] = [
  ["2.1.356", {
    "darwin-arm64": [339_644_816, "6e3536ff43e92a74117c7cd83fabdcbc48e9cabdc95eec742eb73c231e262f7d"],
    "darwin-x64": [318_165_392, "7ea2cced258ba38229d4dc640c134ab3b3b31e93bb848445cc8509f7544873a6"],
    "linux-arm64": [350_611_016, "2efbdee23bb8df854289dd31c3a52cb898038fc076142d737e514508b56842b2"],
    "linux-x64": [326_394_544, "556830751c7013615cc6a1effdffc6fa8b6f7e851ac618426c58cc319fff68bc"],
    "linux-arm64-musl": [341_931_032, "ba2b2a2b1841fe15bf178e6423c6cd9db467d63d53e482d6bfde2bd7e4433739"],
    "linux-x64-musl": [317_019_344, "badcee8f86505d1f5a1b98fe6ed9dbdb4a2f8d973ba70c3b9610216e26e00cb1"],
    "win32-arm64": [348_821_664, "08b3bfa851845718f23ac4a7c1c7fbb945c457002783ab0a968c9ddd78afc948"],
    "win32-x64": [328_457_888, "3b0d13887fd48acda609da307745b241e334b613016ac55eb976f87202e48bd5"],
  }],
  ["2.1.353", {
    "darwin-arm64": [337_297_328, "c4b5965ddbc5a048f030e4a4ffc7afe572c85de113ecaf26f1ed1dbe2b125de5"],
    "darwin-x64": [316_101_392, "3584f9a715d2de3bdcd79a77b593cf44031df376fca2add271a1bb6c1ecfa8f7"],
    "linux-arm64": [348_186_184, "c0a351036fc325af165946ea617f801764388bfa24adf211f778fcbcefb5b75c"],
    "linux-x64": [324_371_120, "6c8bbf41f69362e84ab62bfc261cd6d191de8c8c004fe4c4a93774e4c08df399"],
    "linux-arm64-musl": [339_571_736, "1a7a3e4d4031ab7509dc022bb997682e517eb7ec98ea66e5bfc78ef7c63f8e49"],
    "linux-x64-musl": [314_995_920, "c9d8ec0b92b337fa34e2ee6a4baebb2f4bef29b0f9ba414ae0257765842a4482"],
    "win32-arm64": [346_491_040, "13a63afc3a56f497cd1a3b02504a49d8e0462a61ae24ea12da434a95e5fca5ce"],
    "win32-x64": [326_468_768, "133e0a0bcd1da2ce0184474e050d8976e76b8697e499b46b537adb4af905c9db"],
  }],
];
export const CLAUDE = claude[0]![0];

/** The newest first, each with `codex-package_SHA256SUMS` of the maker's release `rust-v<version>`, and the program each of its packages holds. */
const codex: readonly (readonly [version: string, systems: Record<string, readonly [target: string, bytes: number, sha256: string, unpacked: number, executableSha256: string]>])[] = [
  ["0.180.0", {
    "darwin-arm64": ["aarch64-apple-darwin", 177_929_905, "5f97f7d00c22de7823bfd2da5561a0f76c444749b7b0917fd6ffaa33831934b1", 434_636_625, "80203a1d83c9e8ec14ae4089f33adc3cd0d9df1007498cb129f14b2fe811316c"],
    "darwin-x64": ["x86_64-apple-darwin", 192_443_768, "e3f772f590c2faf3bfee44c96b3c24f6491cc5b142356a32a567110afede27de", 463_583_120, "7ce6b3eb5897d4606b5640a6ebafd35ff8dc991108843feff05ce29abb081eaa"],
    "linux-arm64": ["aarch64-unknown-linux-musl", 201_463_014, "bb96fb69894e0047233cb116a231cb14048c48245dd3a78cc4133925e5c580d8", 456_758_543, "d18547f82cd1c96d6610efd397cf313a64da3803bc2ee037fe20002ff65d624e"],
    "linux-x64": ["x86_64-unknown-linux-musl", 199_672_769, "2cb8bcc392ab7d5a18e767bbd7350fbd88d499ada25d6ba7baaf33dc10b70cb2", 461_948_182, "046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b"],
    "win32-arm64": ["aarch64-pc-windows-msvc", 193_367_123, "9cffd269f31e71f7910ce3f1517a272a931cd9a57fedc087a6e31dbae67130bd", 499_355_894, "f2e2da1d579b6e5793345761d3344b82fabd907974ce3bc8e5764f2c80ea6e8b"],
    "win32-x64": ["x86_64-pc-windows-msvc", 209_374_184, "d2a45511115ca306fe7827d55e202af3ac25a200962a6ac4cdbb35a621dcfa8b", 582_959_861, "1ced3037c27ab68bd7e53e7ef5801293fea743ec7474b6318d2788c8d0bbf9a2"],
  }],
  ["0.179.0", {
    "darwin-arm64": ["aarch64-apple-darwin", 175_895_402, "f5ddaf7d46079c0129c96a7f338aaa45720dc01ff0c27354c211e7beeecc9333", 430_198_049, "dff4bebb18d09865a49a8175b4872cbeebeef752e60cdce0d061fa94ad5ab7bf"],
    "darwin-x64": ["x86_64-apple-darwin", 190_376_738, "5010d99ff76640592280ef1a9af4b784ea7dd035baddca03894bc32892c03f61", 458_491_088, "0dc1100426aba1eaa168a979a71940ee48cdae25e7faa22d1ab2513b70eefc7b"],
    "linux-arm64": ["aarch64-unknown-linux-musl", 199_794_820, "2e03124a73bd05e332fca1d82beccdcdc05890ec3629fba919aa4044bec7d179", 453_219_471, "ee3d5dc0b4aa3dd3ad758d580b91dac0e88a464d24e49c4e506d965969bbf6ac"],
    "linux-x64": ["x86_64-unknown-linux-musl", 197_932_681, "415bdd1152999b6d54c36986fb8f0b6fcf0ed6dfd1fdeab6f3137273cf1eb3cf", 457_838_526, "edfc602904a8b44824d8741ee1c38574ba880734157e17181de72aa56deac316"],
    "win32-arm64": ["aarch64-pc-windows-msvc", 191_446_397, "0e5247554fdec87255c6c3d660e9f73ed5ed2d5728480d93fc808a7c3778ce6c", 493_552_518, "324271badd93dfeec8e27adf65f393e9d8a9b8def4bc6ffacfae9635f81dc10c"],
    "win32-x64": ["x86_64-pc-windows-msvc", 207_424_517, "8de841b1c6a3615a95f573ea20825d8b1f7f3c545a8dc6ebc5c1e0fcb0c1cf16", 575_167_209, "a6820f2e507da17ca63f7d27b0ab1dae8481895f99f8f3192924c6c0fddd2213"],
  }],
];

/** Where GitHub's own addresses for a release redirect to. */
const GITHUB_RELEASES = ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"];

/**
 * GitHub's `gh`, the newest first, each with `gh_<version>_checksums.txt` of https://github.com/cli/cli/releases/tag/v<version>, and
 * the program each of its archives holds. It needs no library of the system, so one of them runs on every Linux.
 */
const githubCli: readonly (readonly [version: string, systems: Record<string, readonly [archive: string, bytes: number, sha256: string, unpacked: number, executableSha256: string]>])[] = [
  ["2.108.0", {
    "darwin-arm64": ["macOS_arm64.zip", 14_320_655, "1d64e18a3b08c9c22109179b4c7e71efee59851afdcf36a67f0dbedbb77dc509", 39_519_776, "c4e10bba44aa5b8cc93233174b03479b85c9bb312c415d9757bac1dfbc51ad70"],
    "darwin-x64": ["macOS_amd64.zip", 15_944_025, "6cbee34b495083414c5d24539741b1cd0628ac96f8ee1007ca205f1a4a3f50c4", 42_798_192, "d5c3af438b5d64bb440b6c170f27b5d7c9e8bdec9d0528fa6124e35de6c42d19"],
    "linux-arm64": ["linux_arm64.tar.gz", 13_866_349, "46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02", 38_731_936, "d7f9fa5505fb353d7d9f885a63d5a5e18aa537a85311139a3d4f4e60c1437c36"],
    "linux-x64": ["linux_amd64.tar.gz", 15_257_291, "09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e", 41_722_016, "2b97bfda7384af0f6015b4dbe90e5179e85d875e0f074d83b29a38c62ac11bba"],
  }],
];
export const githubCliReleases = (system = agentSystem()): readonly AgentRelease[] => githubCli.flatMap(([version, systems]) => {
  const plain = system.replace(/-musl$/, ""), found = systems[plain];
  if (!found) return [];
  const [archive, bytes, sha256, unpackedBytes, executableSha256] = found, executable = `gh_${version}_${archive.replace(/\.(?:zip|tar\.gz)$/, "")}/bin/gh`;
  return [{ version, system: plain, url: `https://github.com/cli/cli/releases/download/v${version}/gh_${version}_${archive}`, bytes, digest: ["sha256", sha256] as const,
    members: [executable], unpackedBytes, executable, executableSha256, hosts: GITHUB_RELEASES, macosTeamId: "VEKTX9H2N7" }];
});

/** The program and what it starts beside itself. Its voice parts stay out: no host uses them. */
function codexMembers(system: string): string[] {
  const windows = system.startsWith("win32"), name = (file: string) => windows ? `${file}.exe` : file;
  return [name("bin/codex"), name("bin/codex-code-mode-host"), name("bin/codex-exec-server"), "codex-package.json", name("codex-path/rg"),
    ...(windows ? ["codex-resources/codex-command-runner.exe", "codex-resources/codex-windows-sandbox-setup.exe"]
      : system.startsWith("linux") ? ["codex-resources/bwrap"] : [])];
}

const CURSOR_FILES = "node_modules/@cursor/sdk";
const npm = (name: string, version: string, bytes: number, sha512: string, files: RegExp): AgentDownload => ({
  url: `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`, bytes, digest: ["sha512", Buffer.from(sha512, "base64").toString("hex")],
  npm: { files, into: `node_modules/${name}` },
});
const claudeLibrary = (version: string, bytes: number, sha512: string, unpackedBytes: number, executableSha256: string, filesSha256: string): AgentRelease => ({
  ...npm("@anthropic-ai/claude-agent-sdk", version, bytes, sha512, /^(?:package\.json|LICENSE\.md|sdk\.mjs)$/),
  version, system: "any", unpackedBytes, executable: "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs", executableSha256, filesSha256, hosts: ["registry.npmjs.org"],
});
/**
 * Claude's library, which starts and drives its program: the release of it that names `CLAUDE` as its own program, so the
 * two move together. A public package holds nothing of an agent's maker, so it loads this from npm. The one before stays
 * usable, as with the programs.
 */
export const claudeLibraries: readonly AgentRelease[] = [
  claudeLibrary("0.3.356", 1_716_730, "bklWFtQNAgtB0ugbsD26PPWIdPSSZ/MErVbVgeQFtErEfYbBE9rl5U/Y0+9iCcBqPn7jDSUgQexOOsnXMbGa9Q==", 1_556_346,
    "40304e5e9115a3ce35e6ff45ae16b9119d7477ee57bb7af3881a79e296632fe6", "1a70c57191d87560d9c314328f38c98438bfad22c6d0cafaac51911f92f62a9c"),
  claudeLibrary("0.3.353", 1_648_154, "hdFaGUX33nWSO+jr3wkwv48JOYfmWsyetA6u6HB5P9ig925ImL1qh613YZDW0Ut/dF5Qi1MX9kyrYA5s/fJ6qw==", 1_492_392,
    "a6db9677d0a8a90e454565944644b2b6f1ae039a765d357157bcbf2be24abb58", "8406ee59a1ca46f637884eaae42014035149e1a3240368c33260c8cf9596abc1"),
];
/** Cursor's SDK as npm has it, with the one package it asks for. Its sandbox helper and command parser stay out: no host uses them. */
const cursorSdk = (version: string, bytes: number, sha512: string) => npm("@cursor/sdk", version, bytes, sha512,
  /^(?:package\.json|LICENSE\.md|dist\/cjs\/(?:package\.json|(?:index|\d+)\.js))$/);
const cursorZod = npm("zod", "4.6.7", 1_141_941, "g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg==",
  /^(?:package\.json|LICENSE|index\.cjs|v[34](?:-mini)?\/(?:[\w-]+\/)*(?:package\.json|[\w-]+\.cjs))$/);
interface CursorRelease {
  version: string;
  sdk: AgentDownload;
  entrySha256: string;
  systems: Record<string, readonly [bytes: number, sha512: string, unpackedBytes: number, filesSha256: string]>;
}
const cursor: readonly CursorRelease[] = [{
  version: "1.7.0",
  sdk: cursorSdk("1.7.0", 6_205_234, "Okn8tzugWVbHpGp3FQSr/uQ2UInG7GN/aZeACIttKdYHUutRRCKxPH+Jqn45OuZWOYkibN448ycFibzuQRa8Dw=="),
  entrySha256: "0387b402aaf3a379afe2cb8896a03da066723b7fcd7b0f8ab237dc828088ba4f",
  systems: {
    "darwin-arm64": [4_004_166, "LNPveqfN+F+kti1qEkMAY2hpnWRSjEPDnocV+EZl5ItM6ZpYgMNGnJFvuTENzjg/OhSKmn3GIQMptz6danwZHw==", 14_269_093, "fa307bc7b4789bb9548d923580d72dfb694170dec18dfdbc020c74b05c6ff998"],
    "darwin-x64": [4_517_078, "3dGn/gh3tnE/NGnuv1jvqmUWONXdC+Rn/cMAmAP7rTXJkWK42Duh+KZC91Vw9m+LQtHb4+HURJGzZrgdnFm6uA==", 14_846_591, "a20666c8e4e66c5c632efc0770ef7a3b16c3a27ac97edc785b16556328f1c137"],
    "linux-arm64": [5_488_896, "iSNMTlUNm/Ibh82WA8bpYMHgFqJ36ZGLhgmYkiwUzort6IOn0oMOljvwyyh7zoQVOtcogqe+PZZQdZz0zvWZNQ==", 14_962_618, "d9840f5d019f2bdb40ff6ca1c8a69e6e0b021a441ea7c9b4e4bc969c77102340"],
    "linux-x64": [6_115_499, "zEVKicGNLAEDbeAKXMbX8NFOzQHaxEHLQkCuIe8oq49rh6AeAZNCfMqGcbaEqzI51Z4suPDVLGV4B2UHn2k7pw==", 16_176_060, "ddc3d0fca3394c7c7ce6ddae04e8349809d7254df8955cd8ae6b0863e641dd60"],
  },
}, {
  version: "1.6.1",
  sdk: cursorSdk("1.6.1", 6_101_687, "O89phXQoxJYW1r+l/r9lvw00HrrUL0GQ3o4v2C29CchZxZ+zgyK7XC3iYGp0Y1+sd0xy3syqOxWK/7mOLnuEVA=="),
  entrySha256: "9b628425928aaac62598c2dd3400f50c33d3bf7ce4a1948de9ee09ab46c0a001",
  systems: {
    "darwin-arm64": [3_898_843, "4l0AqMjGQ6Fi6VOpdC9OzF0gJcMO/7jtGwVI4HgMolQkEmmyEXBVljc8nikYdp4LMCo6sW9EOdgjPn89C8IXmA==", 14_132_893, "1eb11d7b7de44516ed0afef63469a6ea97d0e4c956bb2778d8fa2ea48bac7bdb"],
    "darwin-x64": [4_400_653, "9QEZ9eGkFT+9UI6JKZ7LZ1XHkTTwFKkJhtuCf7JIY41weTNTtrJcqm2P6/jRoHv5cwjTvDlPtLB3+Jb0pr5xvg==", 14_710_391, "3a3c94315f0d431818b7793cf79eeddd3a3ef14737608d67502ccb5e44691a59"],
    "linux-arm64": [5_488_899, "PM4ncl9gndM5Sp5HGJ04i0H6Sas1PRHU5MBtyKRWhxtuzuH5xHqWdNlghxpjY/8cV9dbUqimul7F71/yVAYKbw==", 14_826_418, "8f1c7593c22ebbe759288b86f74ab70b2e0b83842b7a6a43c0cb1e01ca60f07e"],
    "linux-x64": [6_115_501, "NoWHr6tfBpay3IxZ8NCD12Mr5I0uGZhBCSHUxXKOWegpZwbmCma1rei8KrvFPsUySQMqFB1UfXWow9pJ9OWvLQ==", 16_039_860, "4528dc414468cef36bca9d7bdd44f3f1740e91ad2fb96a8cc8adb21d2ee1873b"],
  },
}];
/** The `rg` beside the Cursor SDK that Zeros installed at `entry`. */
export const installedCursorRipgrep = (entry: string, system = `${process.platform}-${process.arch}`) => join(entry, "../../../..", `sdk-${system}`, "bin", "rg");

/**
 * The system as the makers name their downloads: `linux-x64-musl` where Linux has no glibc, which only Claude Code's
 * programs tell apart.
 */
export function agentSystem(platform: NodeJS.Platform = process.platform, arch: string = process.arch, glibc = hasGlibc()): string {
  return `${platform}-${arch}${platform === "linux" && !glibc ? "-musl" : ""}`;
}
function hasGlibc(): boolean {
  if (process.platform !== "linux") return true;
  const { header } = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
  return !!header?.glibcVersionRuntime;
}

/**
 * What Zeros accepts of an agent it installed itself, the newest first. An earlier one stays usable until the newest is
 * there, so taking over a new version means moving the last one down, not replacing it.
 */
export function agentReleases(provider: InstallableAgent, system = agentSystem(), node = process.versions.node): readonly AgentRelease[] {
  const plain = system.replace(/-musl$/, "");
  if (provider === "claude") {
    const executable = system.startsWith("win32") ? "claude.exe" : "claude";
    return claude.flatMap(([version, systems]) => {
      const found = systems[system];
      if (!found) return [];
      const [bytes, sha256] = found;
      return [{ version, system, url: `https://downloads.claude.ai/claude-code-releases/${version}/${system}/${executable}`, bytes, digest: ["sha256", sha256] as const,
        unpackedBytes: 0, executable, executableSha256: sha256, hosts: ["downloads.claude.ai"], macosTeamId: "Q6L2SF6YDW" }];
    });
  }
  if (provider === "codex") {
    const members = codexMembers(plain);
    return codex.flatMap(([version, systems]) => {
      const found = systems[plain];
      if (!found) return [];
      const [target, bytes, sha256, unpackedBytes, executableSha256] = found;
      return [{ version, system: plain, url: `https://github.com/openai/codex/releases/download/rust-v${version}/codex-package-${target}.tar.gz`, bytes, digest: ["sha256", sha256] as const,
        members, unpackedBytes, executable: members[0]!, executableSha256, hosts: GITHUB_RELEASES }];
    });
  }
  if (provider === "cursor") {
    // Its package asks for this Node, and the host's own runs it.
    if (compareVersions(node, "22.13.0") < 0) return [];
    return cursor.flatMap(({ version, sdk, entrySha256, systems }) => {
      const found = systems[plain];
      if (!found) return [];
      const [bytes, sha512, unpackedBytes, filesSha256] = found;
      return [{ ...sdk, version, system: plain, also: [npm(`@cursor/sdk-${plain}`, version, bytes, sha512, /^(?:package\.json|bin\/rg)$/), cursorZod],
        unpackedBytes, executable: `${CURSOR_FILES}/dist/cjs/index.js`, executableSha256: entrySha256, filesSha256, hosts: ["registry.npmjs.org"] }];
    });
  }
  const target = openCodeHostRuntime.targets[plain];
  if (!target) return [];
  return [{ version: openCodeHostRuntime.version, system: plain, url: target.archiveUrl, bytes: target.archiveBytes, digest: ["sha512", Buffer.from(target.integrity.replace(/^sha512-/, ""), "base64").toString("hex")],
    members: [target.executablePath], unpackedBytes: target.executableBytes, executable: target.executablePath, executableSha256: target.executableSha256, hosts: ["registry.npmjs.org"] }];
}

export const isInstallableAgent = (provider: string): provider is InstallableAgent => (INSTALLABLE_AGENTS as readonly string[]).includes(provider);

/** An OpenCode whose commands this host knows: one it would install, or would have before. */
export const knowsOpenCode = (version: string | null) => version !== null && agentReleases("opencode").some(release => release.version === version);
