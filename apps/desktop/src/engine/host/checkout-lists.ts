const MAX_WORKSPACES = 8;
const MAX_BYTES = 8 * 1024 * 1024;

type Entry = { version: string; files: Promise<string[]>; bytes: number };

/** One per engine port. Only the tracked names are shared. Each page still
 * verifies access, worktree registration and the Git index on both sides. */
export class CheckoutLists {
  private readonly entries = new Map<string, Entry>();

  async get(root: string, version: string, scan: () => Promise<string[]>) {
    const previous = this.entries.get(root);
    this.entries.delete(root);
    if (previous?.version === version) {
      this.entries.set(root, previous);
      return previous.files;
    }

    // A filename can be a slice of the entire Git output, including skipped
    // records. Serialize once per scan so the shared strings own their storage.
    const entry = { version, files: scan().then(names => structuredClone(names)), bytes: 0 };
    this.entries.set(root, entry);
    if (this.entries.size > MAX_WORKSPACES) this.entries.delete(this.entries.keys().next().value!);
    try {
      const files = await entry.files;
      if (this.entries.get(root) !== entry) return files;
      // Budget two bytes per character plus the string and array slot.
      entry.bytes = files.reduce((sum, name) => sum + 48 + name.length * 2, 0);
      if (entry.bytes > MAX_BYTES) this.entries.delete(root);
      let bytes = 0;
      for (const item of this.entries.values()) bytes += item.bytes;
      for (const [key, item] of this.entries) {
        if (bytes <= MAX_BYTES) break;
        this.entries.delete(key);
        bytes -= item.bytes;
      }
      return files;
    } catch (error) {
      if (this.entries.get(root) === entry) this.entries.delete(root);
      throw error;
    }
  }
}
