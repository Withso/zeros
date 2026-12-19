import { afterEach, describe, expect, it } from "vitest";
import { clearTeamContext, getLocalChatMcpOrganizationId, setTeamContext } from "../team-context";

const ORG = "0fab8b12-b6da-4cc8-b7b5-316af03225a0";
const OTHER = "bdf387ea-d119-40f4-bcf3-34ef29879038";

describe("the selected organization for Local chats' MCP servers", () => {
  afterEach(() => clearTeamContext());

  it("is the selection's own cloud organization", () => {
    setTeamContext({ teamId: ORG, doc: null, mcpOrganizationId: ORG });
    expect(getLocalChatMcpOrganizationId()).toBe(ORG);
  });

  it("is none for a selection without a cloud, another owner's id, or no selection", () => {
    setTeamContext({ teamId: ORG, doc: null });
    expect(getLocalChatMcpOrganizationId()).toBeNull();
    setTeamContext({ teamId: ORG, doc: null, mcpOrganizationId: OTHER });
    expect(getLocalChatMcpOrganizationId()).toBeNull();
    setTeamContext({ teamId: null, doc: null, mcpOrganizationId: ORG });
    expect(getLocalChatMcpOrganizationId()).toBeNull();
  });

  it("clears with the context, as on sign-out or an owner change", () => {
    setTeamContext({ teamId: ORG, doc: null, mcpOrganizationId: ORG });
    clearTeamContext();
    expect(getLocalChatMcpOrganizationId()).toBeNull();
  });
});
