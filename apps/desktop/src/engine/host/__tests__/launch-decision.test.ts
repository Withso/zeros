import { describe, expect, it } from "vitest";
import type { RemoteDirectory } from "@zeros/protocol/remote-directory";
import type { RemoteCapability } from "@zeros/protocol/remote-host";
import { decideLaunch, HOST_LAUNCHES, mayActFreely, untrustedCanEdit, type HostLaunch, type LaunchFacts } from "../launch-decision";

const ALL: RemoteCapability[] = ["read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal"];

/** One letter for each launch, in the order of HOST_LAUNCHES: agent, mcp, terminal, setup, run. */
const LETTERS: Record<string, string> = {
  full: "F", isolated: "I", space: "S", "isolation-unavailable": "x", "full-terminal-required": "c", "not-a-member": "m",
};
const row = (facts: Partial<LaunchFacts>) => HOST_LAUNCHES.map(launch => {
  const answer = decideLaunch(launch, {
    capabilities: ALL, machine: "organization", person: { trusted: false, fullTerminal: false },
    fullTerminalAccepted: false, isolatedTerminal: "anyone", owns: true, untrustedCanEdit: false, ...facts,
  });
  return LETTERS[answer.ok ? answer.shell : answer.reason] ?? "?";
}).join("");

const untrusted = { trusted: false, fullTerminal: false };
const trusted = { trusted: true, fullTerminal: false };
const trustedFull = { trusted: true, fullTerminal: true };

describe("an agent that acts without asking", () => {
  const facts: LaunchFacts = { capabilities: ALL, machine: "organization", person: trustedFull, fullTerminalAccepted: true, isolatedTerminal: "anyone", owns: true, untrustedCanEdit: false };

  it("is for whoever gets this account's own shell for a script, and may run agents", () => {
    expect([mayActFreely(facts), mayActFreely({ ...facts, machine: "personal", person: untrusted }), mayActFreely({ ...facts, isolatedTerminal: "none" })]).toEqual([true, true, true]);
    const refused: Partial<LaunchFacts>[] = [
      { person: trusted }, { fullTerminalAccepted: false }, { person: null }, { untrustedCanEdit: true }, { isolatedRan: true }, { person: untrusted },
      { capabilities: ["read", "edit", "terminal"] }, { capabilities: ["read", "edit", "run-agent"] }, { machine: "personal", person: untrusted, fullTerminalAccepted: false },
    ];
    for (const change of refused) expect(mayActFreely({ ...facts, ...change }), JSON.stringify(change)).toBe(false);
  });
});

describe("every launch, for everyone who may use all of a repository", () => {
  it.each([
    // machine, person, accepted on the host, isolated terminal proven, an untrusted person can edit → agent mcp terminal setup run
    [null, null, false, "anyone", false, "FFIcc"],
    [null, null, false, "none", false, "FFxcc"],
    [null, null, true, "anyone", false, "FFFFF"],
    [null, null, true, "none", false, "FFFFF"],

    ["personal", untrusted, false, "anyone", false, "FFIcc"],
    ["personal", untrusted, false, "none", false, "FFxcc"],
    ["personal", untrusted, true, "anyone", false, "FFFFF"],
    ["personal", untrusted, true, "none", false, "FFFFF"],

    ["organization", untrusted, false, "anyone", false, "xxSSS"],
    ["organization", untrusted, false, "none", false, "xxxxx"],
    ["organization", untrusted, true, "anyone", false, "xxSSS"],
    ["organization", untrusted, true, "none", false, "xxxxx"],
    ["organization", untrusted, true, "anyone", true, "xxSSS"],
    ["organization", untrusted, true, "none", true, "xxxxx"],

    ["organization", trusted, false, "anyone", false, "FFIcc"],
    ["organization", trusted, false, "none", false, "FFxcc"],
    ["organization", trusted, true, "anyone", false, "FFIcc"],
    ["organization", trusted, true, "anyone", true, "FxIxx"],
    ["organization", trusted, false, "none", true, "Fxxxx"],

    ["organization", trustedFull, false, "anyone", false, "FFIcc"],
    ["organization", trustedFull, false, "none", false, "FFxcc"],
    ["organization", trustedFull, true, "anyone", false, "FFFFF"],
    ["organization", trustedFull, true, "none", false, "FFFFF"],
    ["organization", trustedFull, true, "anyone", true, "FxIxx"],
    ["organization", trustedFull, true, "none", true, "Fxxxx"],

    // A shell that runs, but isn't proved to keep people apart on this system.
    [null, null, false, "trusted", false, "FFIcc"],
    ["personal", untrusted, false, "trusted", false, "FFIcc"],
    ["organization", trusted, false, "trusted", false, "FFIcc"],
    ["organization", trusted, true, "trusted", true, "FxIxx"],
    ["organization", untrusted, true, "trusted", false, "xxxxx"],

    ["organization", null, true, "anyone", false, "mmmmm"],
    ["personal", null, true, "anyone", false, "mmmmm"],
  ] as const)("%s machine, %o, accepted %s, isolated %s, untrusted editor %s: %s",
    (machine, person, fullTerminalAccepted, isolatedTerminal, editor, expected) => {
      expect(row({ machine, person, fullTerminalAccepted, isolatedTerminal, owns: true, untrustedCanEdit: editor })).toBe(expected);
    });

  it("never gives a full shell to someone not trusted, or where someone not trusted can edit", () => {
    const either = [true, false];
    for (const launch of HOST_LAUNCHES) for (const fullTerminal of either) for (const fullTerminalAccepted of either)
      for (const isolatedTerminal of ["none", "trusted", "anyone"] as const) for (const editor of either) for (const isTrusted of either) {
        if (isTrusted && (!editor || launch === "agent")) continue;
        const answer = decideLaunch(launch, {
          capabilities: ALL, machine: "organization", person: { trusted: isTrusted, fullTerminal },
          fullTerminalAccepted, isolatedTerminal, owns: true, untrustedCanEdit: editor,
        });
        expect(answer.ok && answer.shell === "full", `${launch} ${JSON.stringify(answer)}`).toBe(false);
      }
  });
});

it("opens a space for someone isolated only in a workspace of their own, and only where it is proven", () => {
  const facts = (isolatedTerminal: LaunchFacts["isolatedTerminal"], owns: boolean) => ({ person: untrusted, capabilities: ALL.filter(name => name !== "run-agent"), isolatedTerminal, owns, untrustedCanEdit: true });
  expect([row(facts("anyone", true)), row(facts("anyone", false)), row(facts("trusted", true)), row(facts("none", true))]).toEqual(["??SSS", "??xxx", "??xxx", "??xxx"]);
  // A trusted person's closed terminal doesn't depend on whose it is.
  expect(row({ person: trusted, isolatedTerminal: "anyone", owns: false })).toBe(row({ person: trusted, isolatedTerminal: "anyone", owns: true }));
});

it("keeps a workspace closed for good once somebody isolated ran something in it", () => {
  for (const person of [trusted, trustedFull]) for (const untrustedCanEdit of [true, false]) {
    const facts = { person, fullTerminalAccepted: true, isolatedRan: true, untrustedCanEdit };
    // Its owner, who is trusted now, goes on in the space. Nobody else runs anything there.
    expect(row({ ...facts, isolatedTerminal: "anyone", owns: true })).toBe("xxSSS");
    expect(row({ ...facts, isolatedTerminal: "anyone", owns: false })).toBe("xxxxx");
    expect(row({ ...facts, isolatedTerminal: "trusted", owns: true })).toBe("xxxxx");
  }
});

describe("what the device was granted comes first", () => {
  it.each<[HostLaunch, RemoteCapability[]]>([
    ["agent", ["read", "edit", "terminal", "run-agent"]], ["mcp", ["read", "edit", "terminal", "run-agent"]],
    ["terminal", ["read", "edit", "terminal"]], ["setup", ["read", "edit", "terminal"]], ["run", ["read", "edit", "terminal"]],
  ])("%s needs %o, each of them", (launch, needed) => {
    const facts: LaunchFacts = {
      capabilities: needed, machine: "organization", person: trustedFull, fullTerminalAccepted: true, isolatedTerminal: "anyone", owns: true, untrustedCanEdit: false,
    };
    expect(decideLaunch(launch, facts)).toEqual({ ok: true, shell: "full" });
    for (const missing of needed)
      expect(decideLaunch(launch, { ...facts, capabilities: ALL.filter(name => name !== missing) })).toEqual({ ok: false, reason: "capability-not-granted" });
  });

  it("refuses a launch it doesn't know", () => {
    expect(decideLaunch("browser" as HostLaunch, {
      capabilities: ALL, machine: null, person: null, fullTerminalAccepted: true, isolatedTerminal: "anyone", owns: true, untrustedCanEdit: false,
    })).toEqual({ ok: false, reason: "capability-not-granted" });
  });
});

describe("who can edit a workspace", () => {
  const owner = "00000000-0000-4000-8000-000000000001", other = "00000000-0000-4000-8000-000000000002", third = "00000000-0000-4000-8000-000000000003";
  const project = "00000000-0000-4000-8000-0000000000a1", elsewhere = "00000000-0000-4000-8000-0000000000a2";
  type Member = RemoteDirectory["members"][number];
  const member = (accountId: string, isTrusted: boolean, projects: Partial<Member["projects"][number]>[] = [{}]): Member => ({
    accountId, name: "A person", role: "member", trusted: isTrusted, fullTerminal: false, git: null, devices: [],
    projects: projects.map(fields => ({ projectId: project, revision: 1, capabilities: ["read", "edit"], otherWorkspaces: true, workspaceLimit: null, ...fields })),
  });
  const workspace = { projectId: project, owner, visibility: "project" as const, sharedWith: [] };

  it.each([
    ["one not trusted, in the project", [member(owner, true), member(other, false)], workspace, true],
    ["one trusted", [member(owner, true), member(other, true)], workspace, false],
    ["one not trusted who only reads", [member(owner, true), member(other, false, [{ capabilities: ["read"] }])], workspace, false],
    ["one not trusted who edits another project", [member(owner, true), member(other, false, [{ projectId: elsewhere }])], workspace, false],
    ["one not trusted who sees only their own", [member(owner, true), member(other, false, [{ otherWorkspaces: false }])], workspace, false],
    ["a private workspace", [member(owner, true), member(other, false)], { ...workspace, visibility: "private" as const }, false],
    ["a private workspace whose owner is not trusted", [member(owner, false), member(other, true)], { ...workspace, visibility: "private" as const }, true],
    ["shared with one not trusted", [member(owner, true), member(other, false)], { ...workspace, visibility: "shared" as const, sharedWith: [other] }, true],
    ["shared with someone else", [member(owner, true), member(other, false), member(third, true)], { ...workspace, visibility: "shared" as const, sharedWith: [third] }, false],
    ["shared with someone who left", [member(owner, true)], { ...workspace, visibility: "shared" as const, sharedWith: [other] }, false],
  ])("%s", (_name, members, subject, expected) => {
    expect(untrustedCanEdit({ machine: { kind: "organization" }, members }, subject)).toBe(expected);
  });

  it("counts everyone when the host doesn't know whose the workspace is", () => {
    expect(untrustedCanEdit({ machine: { kind: "organization" }, members: [member(owner, true)] }, null)).toBe(true);
  });

  it("has nobody else on a personal machine", () => {
    expect(untrustedCanEdit({ machine: { kind: "personal" }, members: [member(owner, false)] }, { ...workspace, visibility: "private" })).toBe(false);
  });
});

it.each(["agent", "mcp"] as const)("does not add command grants to %s on an unenrolled host", launch => {
  const facts: LaunchFacts = { capabilities: ["read","run-agent"], machine: null, person: null,
    fullTerminalAccepted: false, isolatedTerminal: "none", owns: true, untrustedCanEdit: false };
  expect(decideLaunch(launch, facts)).toEqual({ ok: true, shell: "full" });
  expect(decideLaunch(launch, { ...facts, machine: "personal", person: trusted })).toMatchObject({ ok: false });
});
