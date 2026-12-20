import { FILE_MEDIA_CHUNK_BYTES } from "@zeros/protocol/file-media";
import { createWorkspaceMediaReader, type ReadFileResult } from "@/renderer/platform/files";

/** The bytes behind a media read: its inline data URL, or the streamed source
 *  read in ranges (Local and cloud both serve them). Null when the read has
 *  neither or is larger than `maxBytes`. */
export async function workspaceMediaBytes(
  cwd: string,
  result: ReadFileResult,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (result.bytes > maxBytes) return null;
  const inline = result.dataUrl ? /^data:[^,]*;base64,(.*)$/s.exec(result.dataUrl)?.[1] : undefined;
  if (inline !== undefined) return decodeBase64(inline);
  if (!result.media || !Number.isSafeInteger(result.bytes) || result.bytes < 0) return null;
  const read = createWorkspaceMediaReader(cwd);
  const data = new Uint8Array(result.bytes);
  for (let offset = 0; offset < data.length; offset += FILE_MEDIA_CHUNK_BYTES) {
    const length = Math.min(FILE_MEDIA_CHUNK_BYTES, data.length - offset);
    const chunk = await read({ path: result.path, version: result.media.version, offset, length });
    const bytes = decodeBase64(chunk.base64);
    if (bytes.length !== length) throw new Error("The file changed while reading.");
    data.set(bytes, offset);
  }
  return data;
}

function decodeBase64(value: string): Uint8Array {
  const decoded = atob(value);
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}
