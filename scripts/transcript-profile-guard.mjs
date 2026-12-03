import fs from "node:fs";
import path from "node:path";

export function assertNoLinkedProfileEntries(root) {
  const profileRoot = path.resolve(root);
  const rootStat = fs.lstatSync(profileRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("[Zeros] isolated profile root must be a real directory without links.");
  }

  const pending = [profileRoot];
  let directories = 0;
  let files = 0;
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) {
        throw new Error("[Zeros] isolated profile contains symbolic links; recreate it as an independent copy.");
      }
      if (stat.isDirectory()) {
        directories += 1;
        pending.push(target);
      } else if (stat.isFile()) {
        if (stat.nlink > 1) {
          throw new Error("[Zeros] isolated profile contains hard-linked files; recreate it as an independent copy.");
        }
        files += 1;
      } else {
        throw new Error("[Zeros] isolated profile contains a non-regular filesystem entry.");
      }
    }
  }
  return { directories, files };
}
