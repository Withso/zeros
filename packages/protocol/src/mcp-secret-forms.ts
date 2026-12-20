/** The forms a secret may take in what an MCP server returns or prints, so a
 * redactor that matches only literal values does not miss it:
 * - the value itself, and its credential without an auth scheme
 *   (`Bearer x`, `Basic x`, `Token x` → `x`);
 * - a credential that is base64 of readable text (Basic auth, or a saved
 *   value stored encoded): that text, and for `user:password` the password;
 * - base64 and base64url of each of those, alone or inside other encoded data
 *   at any byte alignment.
 * Forms shorter than `minLength` are left out so ordinary words stay readable. */
export function mcpSecretForms(values: Iterable<string>, minLength = 8): string[] {
  const plain = new Set<string>();
  const add = (value: string) => { if (value.length >= minLength) plain.add(value); };
  for (const value of values) {
    add(value);
    const credential = /^[A-Za-z][\w.~+/-]*\s+(\S+)$/.exec(value.trim())?.[1];
    for (const part of credential ? [value.trim(), credential] : [value.trim()]) {
      add(part);
      const decoded = decodedText(part);
      if (decoded === null) continue;
      add(decoded);
      const password = /^[^:]*:(.+)$/s.exec(decoded)?.[1];
      if (password) add(password);
    }
  }
  const forms = new Set(plain);
  for (const value of plain) {
    for (const encoded of base64Cores(Buffer.from(value, "utf8"))) {
      if (encoded.length < minLength) continue;
      forms.add(encoded);
      forms.add(encoded.replaceAll("+", "-").replaceAll("/", "_"));
    }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/** Readable text a base64 or base64url credential encodes, if it is one. */
function decodedText(value: string): string | null {
  if (value.length < 8 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null;
  const text = Buffer.from(value.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("utf8");
  // Printable ASCII only: a random token decodes to bytes, not text.
  return /^[\x20-\x7e]+$/.test(text) ? text : null;
}

/** The base64 characters `bytes` always encode to, at each of the three byte
 * offsets it can start at inside longer data: the characters that mix in
 * neighbouring bytes and the padding are dropped. */
function base64Cores(bytes: Buffer): string[] {
  const cores: string[] = [];
  for (const offset of [0, 1, 2]) {
    // Base64 pads with at most two "=".
    const padded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    const encoded = padded.endsWith("==") ? padded.slice(0, -2) : padded.endsWith("=") ? padded.slice(0, -1) : padded;
    const start = [0, 2, 3][offset]!;
    const end = Math.floor(((offset + bytes.length) * 8) / 6);
    cores.push(encoded.slice(start, end));
  }
  return cores;
}
