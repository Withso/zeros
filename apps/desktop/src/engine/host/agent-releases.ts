import { openCodeHostRuntime } from "../agents/adapters/opencode/runtime";

/** The agents Zeros can install on a host, each into a folder of its own that nobody's own installation shares. */
export const INSTALLABLE_AGENTS = ["claude", "codex", "opencode"] as const;
export type InstallableAgent = (typeof INSTALLABLE_AGENTS)[number];

/** One exact version for one system, from its maker's own address, with the maker's own checksum. */
export interface AgentRelease {
  version: string;
  /** Its folder's name below the version's. */
  system: string;
  url: string;
  bytes: number;
  /** `sha256` or `sha512` and the digest in hex. */
  digest: readonly ["sha256" | "sha512", string];
  /** What is taken out of the archive. Absent: the download is the program itself. */
  members?: readonly string[];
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

const CODEX = "0.179.0";
/** `codex-package_SHA256SUMS` of the maker's release `rust-v0.179.0`, and the program each of its packages holds. */
const codex: Record<string, readonly [target: string, bytes: number, sha256: string, unpacked: number, executableSha256: string]> = {
  "darwin-arm64": ["aarch64-apple-darwin", 175_895_402, "f5ddaf7d46079c0129c96a7f338aaa45720dc01ff0c27354c211e7beeecc9333", 430_198_049, "dff4bebb18d09865a49a8175b4872cbeebeef752e60cdce0d061fa94ad5ab7bf"],
  "darwin-x64": ["x86_64-apple-darwin", 190_376_738, "5010d99ff76640592280ef1a9af4b784ea7dd035baddca03894bc32892c03f61", 458_491_088, "0dc1100426aba1eaa168a979a71940ee48cdae25e7faa22d1ab2513b70eefc7b"],
  "linux-arm64": ["aarch64-unknown-linux-musl", 199_794_820, "2e03124a73bd05e332fca1d82beccdcdc05890ec3629fba919aa4044bec7d179", 453_219_471, "ee3d5dc0b4aa3dd3ad758d580b91dac0e88a464d24e49c4e506d965969bbf6ac"],
  "linux-x64": ["x86_64-unknown-linux-musl", 197_932_681, "415bdd1152999b6d54c36986fb8f0b6fcf0ed6dfd1fdeab6f3137273cf1eb3cf", 457_838_526, "edfc602904a8b44824d8741ee1c38574ba880734157e17181de72aa56deac316"],
  "win32-arm64": ["aarch64-pc-windows-msvc", 191_446_397, "0e5247554fdec87255c6c3d660e9f73ed5ed2d5728480d93fc808a7c3778ce6c", 493_552_518, "324271badd93dfeec8e27adf65f393e9d8a9b8def4bc6ffacfae9635f81dc10c"],
  "win32-x64": ["x86_64-pc-windows-msvc", 207_424_517, "8de841b1c6a3615a95f573ea20825d8b1f7f3c545a8dc6ebc5c1e0fcb0c1cf16", 575_167_209, "a6820f2e507da17ca63f7d27b0ab1dae8481895f99f8f3192924c6c0fddd2213"],
};

/** The size of each archive that `openCodeHostRuntime` names, and of the program in it. */
const openCodeBytes: Record<string, readonly [bytes: number, unpacked: number]> = {
  "darwin-arm64": [115_524_048, 231_611_392], "darwin-x64": [115_637_613, 234_326_240], "linux-arm64": [128_630_228, 261_082_104],
  "linux-x64": [130_485_529, 266_795_184], "win32-x64": [132_981_893, 270_011_272],
};

/** The program and what it starts beside itself. Its voice parts stay out: no host uses them. */
function codexMembers(system: string): string[] {
  const windows = system.startsWith("win32"), name = (file: string) => windows ? `${file}.exe` : file;
  return [name("bin/codex"), name("bin/codex-code-mode-host"), name("bin/codex-exec-server"), "codex-package.json", name("codex-path/rg"),
    ...(windows ? ["codex-resources/codex-command-runner.exe", "codex-resources/codex-windows-sandbox-setup.exe"]
      : system.startsWith("linux") ? ["codex-resources/bwrap"] : [])];
}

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
export function agentReleases(provider: InstallableAgent, system = agentSystem()): readonly AgentRelease[] {
  const plain = system.replace(/-musl$/, "");
  if (provider === "claude") {
    const found = claude[system];
    if (!found) return [];
    const [bytes, sha256] = found, executable = system.startsWith("win32") ? "claude.exe" : "claude";
    return [{ version: CLAUDE, system, url: `https://downloads.claude.ai/claude-code-releases/${CLAUDE}/${system}/${executable}`, bytes, digest: ["sha256", sha256],
      unpackedBytes: 0, executable, executableSha256: sha256, hosts: ["downloads.claude.ai"], macosTeamId: "Q6L2SF6YDW" }];
  }
  if (provider === "codex") {
    const found = codex[plain];
    if (!found) return [];
    const [target, bytes, sha256, unpackedBytes, executableSha256] = found, members = codexMembers(plain);
    return [{ version: CODEX, system: plain, url: `https://github.com/openai/codex/releases/download/rust-v${CODEX}/codex-package-${target}.tar.gz`, bytes, digest: ["sha256", sha256],
      members, unpackedBytes, executable: members[0]!, executableSha256, hosts: ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"] }];
  }
  const target = openCodeHostRuntime.targets[plain], size = openCodeBytes[plain];
  if (!target || !size) return [];
  return [{ version: openCodeHostRuntime.version, system: plain, url: target.archiveUrl, bytes: size[0], digest: ["sha512", Buffer.from(target.integrity.replace(/^sha512-/, ""), "base64").toString("hex")],
    members: [target.executablePath], unpackedBytes: size[1], executable: target.executablePath, executableSha256: target.executableSha256, hosts: ["registry.npmjs.org"] }];
}
