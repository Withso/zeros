import { execFile } from "node:child_process";

const XATTR = "/usr/bin/xattr";
const MARK = "com.apple.quarantine";

type Run = (args: string[]) => Promise<string>;

const xattr: Run = (args) =>
  new Promise((done, fail) => {
    execFile(XATTR, args, { timeout: 10_000 }, (error, stdout) => (error ? fail(error) : done(stdout)));
  });

/** Puts the Mac's mark for files from the internet on a file, so that macOS
 * checks it before it opens. One that has it keeps its own. False when the
 * disk doesn't take it. */
export async function markFromInternet(
  file: string,
  { platform = process.platform, run = xattr, now = Date.now }: { platform?: NodeJS.Platform; run?: Run; now?: () => number } = {},
): Promise<boolean> {
  if (platform !== "darwin") return false;
  const marked = () => run(["-p", MARK, file]).then((value) => value.trim() !== "", () => false);
  if (await marked()) return true;
  const seconds = Math.floor(now() / 1_000).toString(16);
  await run(["-w", MARK, `0081;${seconds};Zeros;`, file]).catch(() => undefined);
  return marked();
}
