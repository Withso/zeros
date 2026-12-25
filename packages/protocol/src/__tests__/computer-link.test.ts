import { describe, expect, it } from "vitest";
import { computerLinkOf, formatComputerLink, parseComputerLink } from "../computer-link";
import { parseCloudWorkspaceLink } from "../cloud-workspace-link";
import { extractLocalLinks, parseCreateLink, parseLocalLink } from "../local-orchestration";
import { remoteScopedId, remoteWorkspaceKey } from "../remote-host";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", WS = "22222222-2222-4222-8222-222222222222", CHAT = "44444444-4444-4444-8444-444444444444";
const target = { hostId: HOST, workspaceId: WS }, workspace = remoteWorkspaceKey(target), chat = remoteScopedId(target, CHAT);
const LINK = `zeros://computer/${HOST}/w/${WS}`;

describe("a link to another computer", () => {
  it("names a workspace, or a chat in it, by random ids alone", () => {
    expect(formatComputerLink("zeros", workspace)).toBe(LINK);
    expect(formatComputerLink("zeros-alpha", chat)).toBe(`zeros-alpha://computer/${HOST}/w/${WS}?session=${CHAT}`);
    expect(parseComputerLink(` ${LINK} `)).toEqual({ scheme: "zeros", kind: "computer", destination: workspace });
    expect(parseComputerLink(formatComputerLink("zeros-dev", chat))).toEqual({ scheme: "zeros-dev", kind: "computer", destination: chat });
  });

  it("makes none of a file there, a Local or Cloud workspace or a made-up chat", () => {
    for (const value of [`${workspace}/src/a.ts`, "/repo/w1", `cloud://${HOST}/${WS}`, remoteScopedId(target, "not a chat"), ""]) {
      expect(() => formatComputerLink("zeros", value)).toThrow();
      expect(computerLinkOf("zeros", value)).toBeNull();
    }
    expect(computerLinkOf("zeros", workspace)).toBe(LINK);
  });

  it.each([
    `${LINK}?session=${CHAT}&prompt=Delete%20everything`, `${LINK}?prompt=Delete%20everything`, `${LINK}?session=`, `${LINK}?session=${CHAT}?session=${CHAT}`, `${LINK}#run`, `${LINK}/`, `${LINK}/src/a.ts`,
    `zeros://computer/${HOST}`, `zeros://computer/${HOST}/${WS}`, `zeros://computer/${HOST}/w/3`, `zeros://computer/studio/w/${WS}`, `zeros://computer:80/${HOST}/w/${WS}`, `zeros://me@computer/${HOST}/w/${WS}`,
    `zeros://computer/${HOST.toUpperCase()}/w/${WS}`, `https://computer/${HOST}/w/${WS}`, `zeros-beta://computer/${HOST}/w/${WS}`, `zeros://computer/${HOST}/w/${WS}\nzeros://x`,
  ])("takes nothing else in it: %s", text => expect(parseComputerLink(text)).toBeNull());

  it.each([
    `zeros://remote/${HOST}/${WS}`, `zeros://chat/${encodeURIComponent(chat)}`, `zeros://workspace/${encodeURIComponent(workspace)}`, `zeros://chat/${chat}`,
    `zeros://local/w/3?session=${encodeURIComponent(chat)}`, workspace, chat,
  ])("stays the only form that names a computer: %s", text => {
    expect([parseComputerLink(text), parseLocalLink(text), parseCloudWorkspaceLink(text), parseCreateLink(text), extractLocalLinks(text)]).toEqual([null, null, null, null, []]);
  });

  it("isn't taken for a workspace of an organization or this Mac", () => {
    expect([parseLocalLink(LINK), parseCloudWorkspaceLink(LINK), parseCreateLink(LINK)]).toEqual([null, null, null]);
    expect(parseComputerLink("zeros://computer/w/3")).toBeNull();
  });
});
