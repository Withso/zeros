/** Common representations in provider replies and setup output. */
export function secretForms(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  const base64 = bytes.toString("base64");
  return [value, base64, bytes.toString("base64url"), encodeURIComponent(value), base64.replace(/={1,2}$/, "")];
}
