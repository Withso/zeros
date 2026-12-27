import { codeFontFamilySchema } from "@zeros/protocol/personal-preferences";
import { nativeInvoke } from "./runtime";

const reads = new Map<string | null, Promise<string[]>>();

export function readCodeFonts(selected: string | null): Promise<string[]> {
  const pending = reads.get(selected);
  if (pending) return pending;
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Font discovery timed out")), 6000);
  });
  const request = Promise.race([nativeInvoke("list_code_fonts", { selected }), timeout])
    .then(value => codeFontFamilySchema.array().max(257).parse(value))
    .finally(() => {
      clearTimeout(timer);
      reads.delete(selected);
    });
  reads.set(selected, request);
  return request;
}
