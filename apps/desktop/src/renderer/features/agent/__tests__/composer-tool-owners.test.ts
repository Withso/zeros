import { describe, expect, it } from "vitest";
import { mcpCustomizeOrder, mcpOwnerNames, mcpOwnerWords, mcpRowLogos, mcpRowUrls } from "../composer-tool-owners";
import { pngLogo } from "../../agent-extensions/__tests__/mcp-custom-logo-fixture";
import { mcpChatLogoServer } from "../mcp-chat-logo";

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

describe("Tools popover rows (Cust-MCP-Chat #3, Edit-flows #4)", () => {
  it("words both owners of a same-named server, and nothing for a lone or This computer copy", () => {
    const words = mcpOwnerWords([
      { id: "a", shown: "Linear" }, { id: "b", shown: "Linear · Acme" },
      { id: "c", shown: "GitHub" },
      { id: "d", shown: "Notion" }, { id: "e", shown: "Notion · This computer" },
    ]);
    expect([...words]).toEqual([["a", "yours"], ["b", "shared"], ["d", "yours"]]);
  });

  it("finds a cloud row's URL from the organization's list, for its logo", () => {
    const urls = mcpRowUrls([row("Linear", acme), row("Local", mine)], [{ id: acme, config: { url: "https://mcp.linear.app/mcp" } }]);
    expect([...urls]).toEqual([[`Linear_${acme.replaceAll("-", "")}`, "https://mcp.linear.app/mcp"]]);
  });

  it("finds a cloud row's chosen logo from the organization's list (Cust-MCP-Add-flows #2)", () => {
    const logos = mcpRowLogos([row("Linear", acme), row("Local", mine)], [{ id: acme, logo: pngLogo() }, { id: mine, logo: "https://example.test/a.png" }]);
    expect([...logos]).toEqual([[`Linear_${acme.replaceAll("-", "")}`, pngLogo()]]);
  });

  it("gives a known product's server its catalog logo by name, and anything else its letter", () => {
    expect(mcpChatLogoServer("Linear")).toEqual({ name: "Linear", transport: "http", url: "https://linear.app/" });
    expect(mcpChatLogoServer("figma")).toEqual({ name: "figma", transport: "http", url: "https://figma.com/" });
    expect(mcpChatLogoServer("linear-dev")).toEqual({ name: "linear-dev" });
    expect(mcpChatLogoServer("Linear", "https://example.test/mcp")).toEqual({ name: "Linear", transport: "http", url: "https://example.test/mcp" });
  });
});

describe("Customize order for a cloud chat's servers", () => {
  it("numbers each row by its server's place in the list Customize reads", () => {
    const github = "33333333-3333-4333-8333-333333333333";
    const order = mcpCustomizeOrder([row("GitHub", github), row("Linear", mine), row("local-tool", "x")],
      [extension(mine, "user"), extension(github, "user"), extension(acme, "organization")]);
    expect([...order]).toEqual([[`GitHub_${github.replaceAll("-", "")}`, 1], [`Linear_${mine.replaceAll("-", "")}`, 0]]);
  });
});
