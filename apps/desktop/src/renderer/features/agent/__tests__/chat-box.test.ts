import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(`../${file}.tsx`, import.meta.url), "utf8");
const card = read("chat-box-card");

describe("the message box", () => {
  it.each(["chat-box", "chat-box-card"])("never asks which place its chat is in, and reads nothing by itself (%s)", (file) => {
    const box = read(file);
    expect(box).not.toMatch(/cloud|remote|machine|isLocal|chatThread|useSessionsStore|useWorkspaceStore/i);
    const from = [...box.matchAll(/from "([^"]+)"/g)].map(([, path]) => path!);
    expect(from.length).toBeGreaterThan(10);
    // Drawing only: no bridge, no store, no other feature. The keys in its tooltips are the person's.
    for (const path of from) expect(path).toMatch(/^(react|lucide-react|@\/renderer\/shared\/ui\/.+|\.\.\/\.\.\/shared\/ui|\.\.\/\.\.\/state\/shortcuts|\.\/[a-z-]+)$/);
  });

  it("draws only what the chat's place answers", () => {
    for (const part of ["directories", "ports", "context"]) expect(card).toContain(`{place.${part} && <`);
    for (const part of ["attach", "tools"]) expect(card).toContain(`{${part} && <`);
  });
});
