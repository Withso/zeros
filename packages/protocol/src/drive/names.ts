import { isSensitiveWorkspacePath } from "../workspace-paths";

const encoder = new TextEncoder();
const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
export const maxBytes = 100_000_000;
export const maxFiles = 10_000;

export class DriveError extends Error {}
export type RefusalCode = "name" | "key" | "size" | "taken" | "reused" | "gone" | "full" | "text";
const explanations: Partial<Record<RefusalCode, string>> = {
  text: "Choose a UTF-8 text file without binary data.",
  name: "Choose a visible, portable name and a regular file without links.",
  key: "It seems to contain a key or password. Remove it and save again.",
  taken: "Another file or folder uses this name. Choose another name.",
  reused: "This save identifier has already been used. Start a new save.",
  gone: "This version is no longer available. Check the file history.",
};
export function explanation(reason: string, { files, bytes } = { files: maxFiles, bytes: maxBytes }) {
  if (reason === "full")
    return `The Drive holds up to ${files.toLocaleString("en-US")} files. Remove unused files and try again.`;
  if (reason === "size" || reason === "large") {
    const size = bytes >= 1_000_000 ? `${bytes / 1_000_000} MB` : `${bytes / 1024} KB`;
    return `Drive files can be at most ${size}. Split the file and save again.`;
  }
  return Object.hasOwn(explanations, reason) ? explanations[reason as RefusalCode]! : reason;
}
export class Refusal extends DriveError {
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(message);
  }
}

export function pathKey(path: string): string {
  // Uppercasing expands ligatures and sharp s, but must not turn dotless i into ASCII i.
  return path
    .normalize("NFC")
    .split("ı")
    .map((part) => part.toUpperCase().toLowerCase())
    .join("ı")
    .replace(/ς/g, "σ")
    .replace(/ß/g, "ss")
    .normalize("NFC");
}

function fits(part: string): boolean {
  return encoder.encode(part).length <= 255 && part.normalize("NFD").length <= 255;
}

export function checkPath(path: string): string {
  const name = path.normalize("NFC");
  if (
    encoder.encode(name).length > 1023 ||
    name
      .split("/")
      .some(
        (part) =>
          !part ||
          part.startsWith(".") ||
          /[ .]$/.test(part) ||
          !fits(part) ||
          reserved.test(part) ||
          /[\p{Cc}\p{Cs}<>:"\\|?*]/u.test(part) ||
          part.toLowerCase() === "node_modules",
      )
  )
    throw new Refusal("name", "Choose a visible, portable file name inside the Drive.");
  if (isSensitiveWorkspacePath(name, (value) => value))
    throw new Refusal("key", "Private configuration and key files cannot be saved to Drive.");
  return name;
}

export function finderName(name: string, taken: (key: string) => boolean): string {
  let stem = Array.from(
    name
      .trim()
      .normalize("NFC")
      .replace(/[\p{Cc}\p{Cs}<>:"/\\|?*]/gu, "-"),
  )
    .slice(0, 56)
    .join("")
    .replace(/^[.]+|[ .]+$/g, "");
  if (!stem || reserved.test(stem) || stem.toLowerCase() === "node_modules") stem = "Project";
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? stem : stem + " " + n;
    if (fits(candidate) && !taken(pathKey(candidate))) return candidate;
  }
}

export function beside(path: string, author: string, time: number, taken: (path: string) => boolean): string {
  const date = new Date(time);
  const label = Array.from(finderName(author, () => false))
    .slice(0, 24)
    .join("");
  const day = date.getUTCDate() + " " + date.toLocaleString("en", { month: "short", timeZone: "UTC" });
  const slash = path.lastIndexOf("/") + 1;
  const dot = path.lastIndexOf(".");
  const ext = dot > slash && path.length - dot <= 24 ? path.slice(dot) : "";
  const stem = Array.from(path.slice(slash, path.length - ext.length));
  for (let i = 1; ; i++) {
    const suffix = " (from " + label + ", " + day + ")" + (i === 1 ? "" : " " + i) + ext;
    while (stem.length && !fits(stem.join("") + suffix)) stem.pop();
    const candidate = checkPath(path.slice(0, slash) + stem.join("") + suffix);
    if (!taken(candidate)) return candidate;
  }
}

// Credential shapes from protocol/scrub plus provider tokens. Keep matches bounded
// so adjacent scan blocks can overlap without losing a key at a boundary.
const keys = [
  /-----BEGIN (?:[A-Z0-9 ]{1,64} )?PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[\w-]{16}|ghs_[\w-]{4,128}\.[\w-]{8}|github_pat_\w{20}|zghrb_v1\.[\w-]{1,128}\.[\w-]{1,128})/,
  /\b(?:(?:z0d|zws|zwh|zwb|zwp|zsh|zgw|zgp|zgn|zwa)_[\w-]{43}|zeros-cloud-token\.[\w-]{63})/,
  /\b(?:sk-(?=[\w-]{0,255}\d)[\w-]{20}|xox[a-z]-[a-zA-Z0-9-]{10}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35}|(?:pk|sk|rk)_(?:live|test)_[a-zA-Z0-9]{16})/,
  /\bnpm_(?=[a-zA-Z0-9]{0,35}\d)[a-zA-Z0-9]{36}\b/,
  /\bhf_(?=[a-zA-Z0-9]{0,33}\d)[a-zA-Z0-9]{34}\b/,
  /\bglpat-(?=[\w-]{0,19}\d)[\w-]{20}(?![\w-])/,
  /\bpscale_(?:tkn|pw|oauth)_(?=[\w-]{0,42}\d)[\w-]{43}(?![\w-])/,
  /\b(?:Bearer|Basic)\s{1,16}(?=[A-Za-z0-9._~+/=-]{0,255}\d)(?=[A-Za-z0-9._~+/=-]{0,255}[a-z])[A-Za-z0-9._~+/=-]{20,256}/i,
  /\beyJ[\w-]{8,256}\.[\w-]{8,128}\.[\w-]{4}/,
  /\b(?:password|passwd|secret|token|access_token|refresh_token|refresh_?binding|id_token|api_?key|authorization|client_secret|private_key|session_key)(?:\\?")?\s{0,16}[=:]\s{0,16}(?:\\?")?(?!\/)(?=[A-Za-z0-9+/=_]{0,255}\d)(?=[A-Za-z0-9+/=_]{0,255}[a-z])[A-Za-z0-9+/=_]{20,256}(?=$|[\s"',;&]|\\")/i,
];

export function checkContent(bytes: Uint8Array): void {
  if (bytes.length > maxBytes) throw new Refusal("size", "Drive files can be at most 100 MB.");
  const text = new TextDecoder().decode(bytes);
  if (keys.some((pattern) => pattern.test(text)))
    throw new Refusal("key", "Remove the private key or access token before saving.");
}
