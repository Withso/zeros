/** Encoded pictures only. The owner supplies the complete workspace, document
 * and frame key. A hit is a candidate for verification, never proof of freshness. */
export class DesignPictureCache<T extends { png: string }> {
  private readonly entries = new Map<string, { value: T; bytes: number }>();
  private used = 0;

  constructor(private readonly budget = 8 * 1024 * 1024, private readonly capacity = 8) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  delete(key: string) {
    const old = this.entries.get(key);
    if (old) {
      this.used -= old.bytes;
      this.entries.delete(key);
    }
  }

  put(key: string, value: T, metadataBytes = 0) {
    this.delete(key);
    const bytes = value.png.length + 2 * key.length + metadataBytes;
    if (bytes > this.budget || this.capacity < 1) return;
    for (const [id, entry] of this.entries) {
      if (this.used + bytes <= this.budget && this.entries.size < this.capacity) break;
      this.used -= entry.bytes;
      this.entries.delete(id);
    }
    this.entries.set(key, { value, bytes });
    this.used += bytes;
  }

  clear() {
    this.entries.clear();
    this.used = 0;
  }
}
