import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/** For zsh and bash: puts a folder that is on the PATH in front of it again. A login shell reads the system's files, which
 * put the system's folders first, and then the person's own. `folder` is shell code for the folder, in double quotes.
 * `always`: also when those files have thrown it out, as the ones of Debian and Arch do. */
export function pathFrontCommand(folder: string, always = false): string {
  return `__zeros_path_front() { local d="${folder}" p=":$PATH:"; case "$p" in ":$d:"*) ;; *":$d:"*) p="\${p/":$d:"/:}"; p="\${p#:}"; PATH="$d:\${p%:}";;${always ? ' *) PATH="$d:$PATH";;' : ""} esac; }; __zeros_path_front; unset -f __zeros_path_front`;
}

/** Where the person's own zsh files lie, for the files below. Empty is the home folder, as zsh has it. */
const PERSON_ZDOTDIR = "ZEROS_GIT_AUTH_USER_ZDOTDIR";

/** A zsh folder (ZDOTDIR) in `parent`, a folder that `parent`'s programs are found in. Its files read the person's own
 * ones, which see their own ZDOTDIR, and then put `parent` in front. Codex also reads .zshrc after .zlogin, and starts a
 * last shell that reads only .zshenv, so the line stands in each of them. */
export async function writeZshFolder(parent: string, always = false): Promise<void> {
  const own = zshFolder(parent), quoted = "'" + own.replaceAll("'", "'\\''") + "'";
  const front = pathFrontCommand(parent.replace(/["$`\\]/g, "\\$&"), always);
  const person = (name: string) => `if [[ -n "\${${PERSON_ZDOTDIR}-}" ]]; then export ZDOTDIR="$${PERSON_ZDOTDIR}"; else unset ZDOTDIR; fi
[[ -f "\${ZDOTDIR:-$HOME}/${name}" ]] && source "\${ZDOTDIR:-$HOME}/${name}"
`;
  // Any of their files may set a ZDOTDIR, and zsh reads the next ones there.
  const back = `export ${PERSON_ZDOTDIR}="\${ZDOTDIR-}" ZDOTDIR=${quoted}`;
  const files: Record<string, string> = {
    // A shell that reads no other file, such as a command's last one, keeps the person's: what it starts may write to their
    // files.
    ".zshenv": `${person(".zshenv")}if [[ -o login || -o interactive ]]; then ${back}; fi\n${front}\n`,
    ".zprofile": `${person(".zprofile")}${back}\n`,
    ".zshrc": `${person(".zshrc")}${back}\n${front}\n`,
    ".zlogin": `${person(".zlogin")}${back}\n${front}\n`,
  };
  await mkdir(own, { mode: 0o700 });
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(own, name), body, { flag: "wx", mode: 0o600 });
}

/** `parent` is on the PATH, so this isn't named like a program. */
const zshFolder = (parent: string) => path.join(parent, "zsh-files");

/** `env` for a program that starts login shells itself, so that they use the folder above. */
export function withZshFolder(env: Record<string, string>, parent: string): Record<string, string> {
  return { ...withoutZshFolder(env), [PERSON_ZDOTDIR]: withoutZshFolder(env).ZDOTDIR ?? "", ZDOTDIR: zshFolder(parent) };
}

/** `env` with the person's own ZDOTDIR again: what such a program starts may be another Zeros. */
export function withoutZshFolder(env: Record<string, string>): Record<string, string> {
  const { [PERSON_ZDOTDIR]: person, ...out } = env;
  if (person) out.ZDOTDIR = person;
  else if (person !== undefined) delete out.ZDOTDIR;
  return out;
}
