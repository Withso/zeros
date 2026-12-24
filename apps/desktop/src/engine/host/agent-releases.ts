import { join } from "node:path";
import { openCodeHostRuntime } from "../agents/adapters/opencode/runtime";
import { compareVersions } from "../agents/probes";

/** The agents Zeros can install on a host, each into a folder of its own that nobody's own installation shares. */
export const INSTALLABLE_AGENTS = ["claude", "codex", "cursor", "opencode"] as const;
export type InstallableAgent = (typeof INSTALLABLE_AGENTS)[number];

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

const CLAUDE = "2.1.353";
/**
 * `platforms` of https://downloads.claude.ai/claude-code-releases/2.1.353/manifest.json. Its signature was checked with
 * the maker's key 31DD DE24 DDFA B679 F42D 7BD2 BAA9 29FF 1A7E CACE when these were taken over.
 */
const claude: Record<string, readonly [bytes: number, sha256: string]> = {
  "darwin-arm64": [337_297_328, "c4b5965ddbc5a048f030e4a4ffc7afe572c85de113ecaf26f1ed1dbe2b125de5"],
  "darwin-x64": [316_101_392, "3584f9a715d2de3bdcd79a77b593cf44031df376fca2add271a1bb6c1ecfa8f7"],
  "linux-arm64": [348_186_184, "c0a351036fc325af165946ea617f801764388bfa24adf211f778fcbcefb5b75c"],
  "linux-x64": [324_371_120, "6c8bbf41f69362e84ab62bfc261cd6d191de8c8c004fe4c4a93774e4c08df399"],
  "linux-arm64-musl": [339_571_736, "1a7a3e4d4031ab7509dc022bb997682e517eb7ec98ea66e5bfc78ef7c63f8e49"],
  "linux-x64-musl": [314_995_920, "c9d8ec0b92b337fa34e2ee6a4baebb2f4bef29b0f9ba414ae0257765842a4482"],
  "win32-arm64": [346_491_040, "13a63afc3a56f497cd1a3b02504a49d8e0462a61ae24ea12da434a95e5fca5ce"],
  "win32-x64": [326_468_768, "133e0a0bcd1da2ce0184474e050d8976e76b8697e499b46b537adb4af905c9db"],
};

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

/** The program and what it starts beside itself. Its voice parts stay out: no host uses them. */
function codexMembers(system: string): string[] {
  const windows = system.startsWith("win32"), name = (file: string) => windows ? `${file}.exe` : file;
  return [name("bin/codex"), name("bin/codex-code-mode-host"), name("bin/codex-exec-server"), "codex-package.json", name("codex-path/rg"),
    ...(windows ? ["codex-resources/codex-command-runner.exe", "codex-resources/codex-windows-sandbox-setup.exe"]
      : system.startsWith("linux") ? ["codex-resources/bwrap"] : [])];
}

const CURSOR = "1.6.1", CURSOR_FILES = "node_modules/@cursor/sdk", CURSOR_ENTRY = "9b628425928aaac62598c2dd3400f50c33d3bf7ce4a1948de9ee09ab46c0a001";
const npm = (name: string, version: string, bytes: number, sha512: string, files: RegExp): AgentDownload => ({
  url: `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`, bytes, digest: ["sha512", Buffer.from(sha512, "base64").toString("hex")],
  npm: { files, into: `node_modules/${name}` },
});
/** Cursor's SDK as npm has it, with the one package it asks for. Its sandbox helper and command parser stay out: no host uses them. */
const cursorSdk = npm("@cursor/sdk", CURSOR, 6_101_687, "O89phXQoxJYW1r+l/r9lvw00HrrUL0GQ3o4v2C29CchZxZ+zgyK7XC3iYGp0Y1+sd0xy3syqOxWK/7mOLnuEVA==",
  /^(?:package\.json|LICENSE\.md|dist\/cjs\/(?:package\.json|(?:index|\d+)\.js))$/);
const cursorZod = npm("zod", "4.6.7", 1_141_941, "g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg==",
  /^(?:package\.json|LICENSE|index\.cjs|v[34](?:-mini)?\/(?:[\w-]+\/)*(?:package\.json|[\w-]+\.cjs))$/);
const cursor: Record<string, readonly [bytes: number, sha512: string, unpackedBytes: number, filesSha256: string]> = {
  "darwin-arm64": [3_898_843, "4l0AqMjGQ6Fi6VOpdC9OzF0gJcMO/7jtGwVI4HgMolQkEmmyEXBVljc8nikYdp4LMCo6sW9EOdgjPn89C8IXmA==", 14_132_893, "1eb11d7b7de44516ed0afef63469a6ea97d0e4c956bb2778d8fa2ea48bac7bdb"],
  "darwin-x64": [4_400_653, "9QEZ9eGkFT+9UI6JKZ7LZ1XHkTTwFKkJhtuCf7JIY41weTNTtrJcqm2P6/jRoHv5cwjTvDlPtLB3+Jb0pr5xvg==", 14_710_391, "3a3c94315f0d431818b7793cf79eeddd3a3ef14737608d67502ccb5e44691a59"],
  "linux-arm64": [5_488_899, "PM4ncl9gndM5Sp5HGJ04i0H6Sas1PRHU5MBtyKRWhxtuzuH5xHqWdNlghxpjY/8cV9dbUqimul7F71/yVAYKbw==", 14_826_418, "8f1c7593c22ebbe759288b86f74ab70b2e0b83842b7a6a43c0cb1e01ca60f07e"],
  "linux-x64": [6_115_501, "NoWHr6tfBpay3IxZ8NCD12Mr5I0uGZhBCSHUxXKOWegpZwbmCma1rei8KrvFPsUySQMqFB1UfXWow9pJ9OWvLQ==", 16_039_860, "4528dc414468cef36bca9d7bdd44f3f1740e91ad2fb96a8cc8adb21d2ee1873b"],
};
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
    const found = claude[system];
    if (!found) return [];
    const [bytes, sha256] = found, executable = system.startsWith("win32") ? "claude.exe" : "claude";
    return [{ version: CLAUDE, system, url: `https://downloads.claude.ai/claude-code-releases/${CLAUDE}/${system}/${executable}`, bytes, digest: ["sha256", sha256],
      unpackedBytes: 0, executable, executableSha256: sha256, hosts: ["downloads.claude.ai"], macosTeamId: "Q6L2SF6YDW" }];
  }
  if (provider === "codex") {
    const members = codexMembers(plain);
    return codex.flatMap(([version, systems]) => {
      const found = systems[plain];
      if (!found) return [];
      const [target, bytes, sha256, unpackedBytes, executableSha256] = found;
      return [{ version, system: plain, url: `https://github.com/openai/codex/releases/download/rust-v${version}/codex-package-${target}.tar.gz`, bytes, digest: ["sha256", sha256] as const,
        members, unpackedBytes, executable: members[0]!, executableSha256, hosts: ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"] }];
    });
  }
  if (provider === "cursor") {
    const found = cursor[plain];
    // Its package asks for this Node, and the host's own runs it.
    if (!found || compareVersions(node, "22.13.0") < 0) return [];
    const [bytes, sha512, unpackedBytes, filesSha256] = found;
    return [{ ...cursorSdk, version: CURSOR, system: plain, also: [npm(`@cursor/sdk-${plain}`, CURSOR, bytes, sha512, /^(?:package\.json|bin\/rg)$/), cursorZod],
      unpackedBytes, executable: `${CURSOR_FILES}/dist/cjs/index.js`, executableSha256: CURSOR_ENTRY, filesSha256, hosts: ["registry.npmjs.org"] }];
  }
  const target = openCodeHostRuntime.targets[plain];
  if (!target) return [];
  return [{ version: openCodeHostRuntime.version, system: plain, url: target.archiveUrl, bytes: target.archiveBytes, digest: ["sha512", Buffer.from(target.integrity.replace(/^sha512-/, ""), "base64").toString("hex")],
    members: [target.executablePath], unpackedBytes: target.executableBytes, executable: target.executablePath, executableSha256: target.executableSha256, hosts: ["registry.npmjs.org"] }];
}

export const isInstallableAgent = (provider: string): provider is InstallableAgent => (INSTALLABLE_AGENTS as readonly string[]).includes(provider);

/** An OpenCode whose commands this host knows: one it would install, or would have before. */
export const knowsOpenCode = (version: string | null) => version !== null && agentReleases("opencode").some(release => release.version === version);
