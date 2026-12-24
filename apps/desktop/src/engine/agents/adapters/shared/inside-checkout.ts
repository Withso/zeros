type Files = Pick<typeof import("node:fs"), "lstatSync" | "realpathSync">;
type Paths = Pick<typeof import("node:path"), "dirname" | "isAbsolute" | "relative" | "resolve" | "sep">;

/**
 * Whether reading `name` stays inside `root` once every link is followed: the
 * one read an agent on a host makes without a question. OpenCode's plugin
 * carries this function's own source, so it uses nothing but its parameters.
 */
export function insideCheckout(files: Files, paths: Paths, root: string, name: string): boolean {
  let at = paths.resolve(root, name);
  for (;;) {
    try {
      const relative = paths.relative(files.realpathSync(root), files.realpathSync(at));
      return relative !== ".." && !relative.startsWith(".." + paths.sep) && !paths.isAbsolute(relative);
    } catch (error) {
      // A name that isn't there reads nothing: its folder decides. A link to nothing may lead anywhere.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || at === paths.dirname(at) || files.lstatSync(at, { throwIfNoEntry: false })) return false;
      at = paths.dirname(at);
    }
  }
}
