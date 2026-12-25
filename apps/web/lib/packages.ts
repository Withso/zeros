/** The GitHub release with the packages of Zeros for other computers. */
const RELEASE = "https://github.com/Withso/zeros/releases/download/zeros/";

/**
 * Where `https://zeros.build/packages/<name>` lies today. Each installed program has that address built in for good
 * (scripts/internal-release/place.mjs), so it has to answer for as long as any of them is out. A program follows up to five
 * steps from here, and takes only what our key has signed. `name` is a list's, such as `zeros-linux-x64`, or a file's checksum.
 */
export function packageLocation(pathname: string): string | null {
  const name = /^\/packages\/([a-z0-9-]{1,80})$/.exec(pathname)?.[1];
  return name ? RELEASE + name : null;
}

/** Production's install lines, `curl -fsSL https://zeros.build/install.sh | sh` and the one for PowerShell (scripts/packages/installers.mjs). */
export const INSTALLERS: ReadonlySet<string> = new Set(["/install.sh", "/install.ps1"]);
