import { createHash } from "node:crypto";

type Input = { path: string; limit: number; digest: string | null };
type Read = (path: string, limit: number) => Promise<Buffer | null>;

function fingerprint(bytes: Buffer | null) {
  return bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
}

/** Keep names and hashes, never checkout contents or the reader. A missing
 * file becoming readable can affect output just as much as a stylesheet edit. */
export class PreviewDependencies {
  private readonly inputs: Input[] = [];
  private size = 0;

  get metadataBytes() { return this.size; }

  record(path: string, limit: number, bytes: Buffer | null) {
    this.size += 2 * path.length + 192;
    this.inputs.push({ path, limit, digest: fingerprint(bytes) });
  }

  async matches(read: Read) {
    for (const input of this.inputs) {
      if (fingerprint(await read(input.path, input.limit)) !== input.digest) return false;
    }
    return true;
  }
}
