import { written, type Names } from "../db/workspace-names";

/**
 * Each call names the workspaces whose names or status moved since the last one. A chat gets its name with its first message
 * and its workspace takes it over, somebody renames one or says where the work stands, and nothing else tells a device that shows them.
 */
export function watchNames(read: () => Map<string, Names>, renamed: (id: string) => void): () => void {
  let at = written(), known = read();
  return () => {
    const now = written();
    if (now === at) return;
    const before = known;
    known = read();
    at = now;
    for (const [id, { title, chats, status }] of known) {
      const was = before.get(id);
      // A new workspace was told of without a name and as work in progress, and may have moved on by now.
      if (was ? was.title !== title || was.chats !== chats || was.status !== status : title !== null || status !== "in-progress") renamed(id);
    }
  };
}
