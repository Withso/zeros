import { codeFontFamilySchema } from "@zeros/protocol/personal-preferences";
import { nativeInvoke } from "./runtime";

export function readCodeFonts(selected: string | null): Promise<string[]> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Font discovery timed out")), 16_000);
  });
  return Promise.race([nativeInvoke("list_code_fonts", { selected }), timeout])
    .then(value => codeFontFamilySchema.array().max(257).parse(value))
    .finally(() => clearTimeout(timer));
}
