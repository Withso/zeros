import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { runGit } from "../../../git/git-exec";

/** File names OpenCode 2.4.4 loads as instructions, matched in any case since a filesystem may ignore it. */
const INSTRUCTION_NAME = /^(agents|claude)\.md$/i;

/**
 * The first instruction file in a checkout that is a link resolving outside
 * it, relative to the checkout; undefined when there is none. OpenCode 2.4.4
 * loads `AGENTS.md` and `CLAUDE.md` from the project and from each folder a
 * tool reads, through links and regardless of its permission rules, so such a
 * link would hand the model a file the person never shared. Checked: the
 * checkout's root and every committed link. A link made later in the session
 * needs a command, which asks first.
 */
export async function openCodeOutsideInstructionLink(cwd: string): Promise<string | undefined> {
  const root = await realpath(cwd);
  const rootFiles = (await readdir(cwd)).filter(name => INSTRUCTION_NAME.test(name)).sort();
  for (const name of [...rootFiles, ...await committedLinks(cwd)]) {
    if (await resolvesOutside(path.join(cwd, name), root)) return name;
  }
  return undefined;
}

/** Committed links named like an instruction file, at any depth. */
async function committedLinks(cwd: string): Promise<string[]> {
  let listing: string;
  try {
    listing = (await runGit(cwd, ["ls-files", "--stage", "-z", "--", ":(glob,icase)**/agents.md", ":(glob,icase)**/claude.md"],
      { readOnly: true, maxBufferBytes: 16 * 1024 * 1024 })).stdout;
  } catch (error) {
    // A folder that isn't a repository has no committed links.
    if (/not a git repository/i.test((error as { context?: { stderr?: string } }).context?.stderr ?? "")) return [];
    throw error;
  }
  return listing.split("\0").flatMap(entry => {
    const match = /^120000 [0-9a-f]+ \d\t(.+)$/s.exec(entry);
    return match && INSTRUCTION_NAME.test(path.basename(match[1]!)) ? [match[1]!] : [];
  });
}

async function resolvesOutside(file: string, root: string): Promise<boolean> {
  try {
    if (!(await lstat(file)).isSymbolicLink()) return false;
    const target = await realpath(file);
    const relative = path.relative(root, target);
    return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  } catch {
    // A missing file or a link to nothing loads nothing.
    return false;
  }
}
