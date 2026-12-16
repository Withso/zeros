import { describe, expect, it } from "vitest";
import { mcpOwnerNames } from "../composer-tool-owners";

const mine = "11111111-1111-4111-8111-111111111111", acme = "22222222-2222-4222-8222-222222222222";
const row = (name: string, id: string) => ({ id: `${name}_${id.replaceAll("-", "")}`, name, status: "connected" as const });
const extension = (id: string, owner: "user" | "organization") => ({ id, owner });

describe("MCP servers named by owner (D21)", () => {
  it("names the organization's copy of a same-named server by the organization", () => {
    const names = mcpOwnerNames([row("Linear", mine), row("Linear", acme), row("GitHub", "33333333-3333-4333-8333-333333333333")],
      [extension(mine, "user"), extension(acme, "organization")], "Acme");
    expect([...names]).toEqual([[`Linear_${acme.replaceAll("-", "")}`, "Linear · Acme"]]);
  });

  it("names the organization's copy delivered under a generated name by its configured name and organization", () => {
    const named = (id: string, owner: "user" | "organization", name: string) => ({ id, owner, config: { name } });
    const names = mcpOwnerNames([row("Linear", mine), row("Linear-acme", acme)],
      [named(mine, "user", "Linear"), named(acme, "organization", "Linear")], "Acme");
    expect([...names]).toEqual([[`Linear-acme_${acme.replaceAll("-", "")}`, "Linear · Acme"]]);
    // Your own server keeps its name; an organization server under its own name needs no label.
    expect(mcpOwnerNames([row("Notes", acme)], [named(acme, "organization", "Notes")], "Acme").size).toBe(0);
  });

  it("leaves a name alone when it is the only one, or the owner is unknown", () => {
    expect(mcpOwnerNames([row("Linear", acme)], [extension(acme, "organization")], "Acme").size).toBe(0);
    expect(mcpOwnerNames([row("Linear", mine), row("Linear", acme)], [], "Acme").size).toBe(0);
    expect(mcpOwnerNames([row("Linear", mine), row("Linear", acme)], [extension(acme, "organization")], null).size).toBe(0);
  });
});
