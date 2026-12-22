import { localWindowsPath } from "./windows-profile";

export class HostRepositoryError extends Error {
  readonly code = "HOST_REPOSITORY_REFUSED";
}

// Version 2 stores absolute paths starting with "/". Encode a local drive
// like the pathname of a file URL (/C:/repo). POSIX paths remain byte-for-byte.
export function storedPath(value: string): string {
  if (process.platform !== "win32") return value;
  if (!localWindowsPath(value)) throw new HostRepositoryError("Expected a local Windows drive path.");
  return "/" + value.replaceAll("\\", "/");
}

export function nativePath(value: string): string {
  if (process.platform !== "win32") return value;
  const native = value.slice(1).replaceAll("/", "\\");
  if (storedPath(native) !== value) throw new HostRepositoryError("Invalid recorded Windows path.");
  return native;
}
