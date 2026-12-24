import { randomBytes, randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import * as mirror from "./directory-contract.js";
import { directorySigner } from "./directory-signer.js";

let protocol: Record<string, unknown>;
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  protocol = await import(new URL("remote-directory.ts", root).href);
});

const key = (letter: string) => letter.repeat(43);
const project = randomUUID(), owner = randomUUID();
const directory = (): mirror.RemoteDirectory => ({
  format: 1, audience: { hostId: randomUUID(), profileId: randomUUID(), hostKey: key("A") }, revision: 1, nonce: key("n"), issuedAt: 1, maxAgeMs: 86_400_000,
  machine: { machineId: randomUUID(), kind: "organization", ownerId: owner, trustedPeople: true, offlineHistory: "allowed" },
  projects: [{ projectId: project, name: "Web" }],
  members: [{ accountId: randomUUID(), name: "Priya", role: "admin", trusted: true, fullTerminal: true, git: null, devices: [key("B")],
    projects: [{ projectId: project, revision: 1, capabilities: ["read", "run-agent"], otherWorkspaces: false, workspaceLimit: null }] }],
});

describe("the directory contract", () => {
  it("has the same names, limits and fields as the host's", () => {
    expect(Object.keys(mirror).sort()).toEqual(Object.keys(protocol).sort());
    for (const [name, value] of Object.entries(mirror)) {
      const theirs = protocol[name];
      if (typeof value === "function") continue;
      if (value instanceof z.ZodType) expect([name, z.toJSONSchema(value)]).toEqual([name, z.toJSONSchema(theirs as z.ZodType)]);
      else expect([name, value]).toEqual([name, theirs]);
    }
  });

  it.each<[string, boolean, (value: mirror.RemoteDirectory) => void]>([
    ["as it is", true, () => {}],
    ["two people with one device", false, value => { value.members.push({ ...value.members[0]!, accountId: randomUUID() }); }],
    ["an unknown project", false, value => { value.members[0]!.projects[0]!.projectId = randomUUID(); }],
    ["agents without Read", false, value => { value.members[0]!.projects[0]!.capabilities = ["run-agent"]; }],
    ["trust the machine forbids", false, value => { value.machine.trustedPeople = false; }],
    ["a full terminal without trust", false, value => { value.members[0]!.trusted = false; }],
    ["no age limit", false, value => { value.maxAgeMs = null; }],
    ["a stranger on a personal machine", false, value => { value.machine.kind = "personal"; value.projects = []; value.members[0]!.projects = []; }],
    ["format 2 with nothing new", true, value => { value.format = 2; }],
    ["updates in format 2", true, value => { value.format = 2; value.machine.automaticUpdates = false; }],
    ["updates in format 1", false, value => { value.machine.automaticUpdates = false; }],
    ["agents from elsewhere in format 3", true, value => { value.format = 3; value.machine.agentsFromElsewhere = false; value.machine.automaticUpdates = false; }],
    ["agents from elsewhere in format 2", false, value => { value.format = 2; value.machine.agentsFromElsewhere = false; }],
    ["agents from elsewhere on a personal machine", false, value => { Object.assign(value, { format: 3, maxAgeMs: null, projects: [] });
      Object.assign(value.machine, { kind: "personal", ownerId: value.members[0]!.accountId, agentsFromElsewhere: false }); Object.assign(value.members[0]!, { projects: [] }); }],
    ["agents per project", true, value => { value.format = 2; value.members[0]!.projects[0]!.agentsMayControl = true; }],
    ["agents per project in format 1", false, value => { value.members[0]!.projects[0]!.agentsMayControl = true; }],
    ["agents per person on an organization machine", false, value => { value.format = 2; value.members[0]!.agentsMayControl = true; }],
    ["agents of a personal machine's owner", true, value => { Object.assign(value, { format: 2, maxAgeMs: null, projects: [] });
      Object.assign(value.machine, { kind: "personal", ownerId: value.members[0]!.accountId }); Object.assign(value.members[0]!, { projects: [], agentsMayControl: true }); }],
    ["a personal machine with projects", false, value => { value.machine.kind = "personal"; value.machine.ownerId = value.members[0]!.accountId; }],
  ])("agrees with the host about %s", (_, valid, change) => {
    const value = directory();
    change(value);
    expect(mirror.RemoteDirectorySchema.safeParse(value).success).toBe(valid);
    expect((protocol.RemoteDirectorySchema as z.ZodType).safeParse(value).success).toBe(valid);
  });
});

describe("the directory signer", () => {
  it("keeps one key for one secret, and refuses a short secret, a gap or a repeated number", () => {
    const secret = randomBytes(32);
    expect(directorySigner([{ sequence: 1, secret }]).publicKey).toBe(directorySigner([{ sequence: 7, secret: Buffer.from(secret) }]).publicKey);
    expect(directorySigner([{ sequence: 1, secret }]).publicKey).not.toBe(directorySigner([{ sequence: 1, secret: randomBytes(32) }]).publicKey);
    for (const secrets of [[], [{ sequence: 1, secret: randomBytes(31) }], [{ sequence: 0, secret }], [{ sequence: 1, secret }, { sequence: 3, secret: randomBytes(32) }],
      [{ sequence: 1, secret }, { sequence: 1, secret: randomBytes(32) }]]) expect(() => directorySigner(secrets)).toThrow();
  });
});
