import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { runGit, saysNoRepository } from "../../../git/git-exec";

/** File names OpenCode 2.4.4 loads as instructions, matched in any case since a filesystem may ignore it. */
const INSTRUCTION_NAME = /^(agents|claude)\.md$/i;

/**
 * The first instruction file in a checkout that is a link resolving outside
 * it, relative to the checkout; undefined when there is none. OpenCode 2.4.4
 * loads `AGENTS.md` and `CLAUDE.md` from the project and from each folder a
 * tool reads, through links and regardless of its permission rules, so such a
 * link would hand the model a file the person never shared. Checked: the
 * checkout's root and every committed link, in initialized submodules too
 * (Git 2.35 and later). A link made later in the session needs a command,
 * which asks first.
 */
export async function openCodeOutsideInstructionLink(cwd: string): Promise<string | undefined> {
  const root = await realpath(cwd);
  const rootFiles = (await readdir(cwd)).filter(name => INSTRUCTION_NAME.test(name)).sort();
  for (const name of [...rootFiles, ...await committedLinks(cwd)]) {
    if (await resolvesOutside(path.join(cwd, name), root)) return name;
  }
  return undefined;
}

/** Why an agent that loads these files itself can't run in a checkout, for a person to read; undefined when it can. */
export async function outsideInstructionRefusal(agent: string, cwd: string): Promise<string | undefined> {
  const link = await openCodeOutsideInstructionLink(cwd);
  return link && `${agent} can't run in this checkout: ${shownPath(link)} links outside it, and ${agent} would read that file as instructions. Replace the link with a plain file.`;
}

/** Committed links named like an instruction file, at any depth. */
async function committedLinks(cwd: string): Promise<string[]> {
  let listing: string;
  try {
    listing = await list(cwd, true).catch(error => {
      // Git before 2.35 lists links in initialized submodules only without --stage.
      if (/unsupported mode/i.test(stderr(error))) return list(cwd, false);
      throw error;
    });
  } catch (error) {
    // A folder that isn't a repository has no committed links.
    if (failure(error).reason === "not_a_repository" || saysNoRepository(stderr(error))) return [];
    throw error;
  }
  return listing.split("\0").flatMap(entry => {
    const match = /^120000 [0-9a-f]+ \d\t(.+)$/s.exec(entry);
    return match && INSTRUCTION_NAME.test(path.basename(match[1]!)) ? [match[1]!] : [];
  });
}

async function list(cwd: string, submodules: boolean): Promise<string> {
  const args = ["ls-files", "--stage", "-z", ...(submodules ? ["--recurse-submodules"] : []), "--", ":(glob,icase)**/agents.md", ":(glob,icase)**/claude.md"];
  return (await runGit(cwd, args, { readOnly: true, maxBufferBytes: 16 * 1024 * 1024 })).stdout;
}

function failure(error: unknown): { stderr?: string; reason?: string } {
  return (error as { context?: { stderr?: string; reason?: string } }).context ?? {};
}

function stderr(error: unknown): string {
  return failure(error).stderr ?? "";
}

/** A checkout path as a message can show it: quoted, with every control, format and separator character escaped. */
export function shownPath(name: string): string {
  return JSON.stringify(name).replace(/[\u007F-\u009F\u2028\u2029]|\p{Cf}/gu,
    character => `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`);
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
