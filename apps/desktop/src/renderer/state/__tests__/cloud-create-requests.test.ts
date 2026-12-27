// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  beginCloudCreate, cloudCreateChoices, cloudCreatePending, cloudCreateSection, endCloudCreate, keepCloudCreateChoices, type CloudCreateBody, type CloudCreateChoices,
} from "../cloud-create-requests";
import { createComposerDraftKey, createComposerDrafts } from "../create-composer-drafts";
import type { OwnSectionId } from "../sidebar-sections";

const key = (owner: string, project: string) => createComposerDraftKey({ owner, placement: "cloud", project });
const mac = createComposerDraftKey({ owner: "local", placement: "local", project: "/Users/me/project" });
const page = {}, laterPage = {};
const source = { kind: "branch", branch: "refs/heads/release", label: "release", source: "github" } as const;
const none: CloudCreateChoices = { owner: "project", source: null, target: null, bases: {} };
const release: CloudCreateChoices = { ...none, source, target: "next" };
const body = (extra: Partial<CloudCreateBody> = {}): CloudCreateBody =>
  ({ organizationId: "organization", repository: { owner: "example", name: "project" }, branchPrefix: "harbor", ...extra });
const releaseBody = body({ sourceBranch: "release", baseBranch: "next" });
let owner: string, draft: string, run = 0;
const write = (text: string, to = draft) => createComposerDrafts.set(to, { text, json: null, attachments: [] });
const begin = (from: object = page, sent = releaseBody, choices = release, to = draft) => beginCloudCreate(to, sent, choices, from);
const unconfirmed = () => {
  const sent = begin()!;
  endCloudCreate(draft, sent.idempotencyKey, false);
  return sent;
};

beforeEach(() => {
  owner = `cloud:organization-${++run}`;
  draft = key(owner, "example/project");
  createComposerDrafts.delete(mac);
  write("Repair the checkout page");
});

describe("Cloud Create requests", () => {
  it("lets one request run for a draft, whatever page or branch asks", () => {
    const sent = begin()!;
    expect(sent.idempotencyKey).toMatch(/^[a-f0-9-]{36}$/);
    expect(sent.body).toEqual(releaseBody);
    expect(cloudCreatePending(draft)).toBe(true);
    expect(begin(laterPage)).toBeNull();
    expect(begin(page, body(), none)).toBeNull();
    endCloudCreate(draft, sent.idempotencyKey, true);
    expect(cloudCreatePending(draft)).toBe(false);
  });

  it("keeps other projects and organizations independent", () => {
    begin();
    expect(begin(page, releaseBody, release, key(owner, "example/second"))).not.toBeNull();
    expect(begin(page, releaseBody, release, key(`${owner}-other`, "example/project"))).not.toBeNull();
    expect(cloudCreatePending(null)).toBe(false);
    expect(cloudCreateChoices(draft, "another project", page)).toBeNull();
  });

  it("retries an unconfirmed request as the same one, also from a later page", () => {
    const sent = unconfirmed();
    expect(cloudCreateChoices(draft, "project", laterPage)).toEqual(release);
    expect(begin(laterPage)).toEqual(sent);
  });

  it("repeats the first body when the branch prefix is read only after it", () => {
    const early = begin(page, { ...releaseBody, branchPrefix: undefined })!;
    endCloudCreate(draft, early.idempotencyKey, false);
    expect(begin(laterPage)).toEqual(early);
    expect(early.body.branchPrefix).toBeUndefined();
  });

  it("starts a new request after success, a refusal, or another branch", () => {
    const first = begin()!;
    endCloudCreate(draft, first.idempotencyKey, true);
    expect(cloudCreateChoices(draft, "project", page)).toBeNull();
    const second = unconfirmed();
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
    for (const sent of [body({ baseBranch: "next" }), body({ sourceBranch: "release" }), body()]) {
      const other = begin(page, sent)!;
      expect(other.idempotencyKey).not.toBe(second.idempotencyKey);
      expect(other.body).toEqual(sent);
      endCloudCreate(draft, other.idempotencyKey, false);
    }
  });

  it("shows a later page the branch chosen last, for that project only", () => {
    unconfirmed();
    keepCloudCreateChoices(draft, { ...none, owner: "another project" });
    expect(cloudCreateChoices(draft, "project", laterPage)).toEqual(release);
    keepCloudCreateChoices(draft, { ...release, target: null });
    expect(cloudCreateChoices(draft, "project", laterPage)).toEqual({ ...release, target: null });
  });

  it("does not take a later page's cleared and rewritten draft for a retry", () => {
    const sent = unconfirmed();
    createComposerDrafts.delete(draft);
    write("Something else");
    expect(cloudCreateChoices(draft, "project", laterPage)).toBeNull();
    expect(begin(laterPage)!.idempotencyKey).not.toBe(sent.idempotencyKey);
  });

  it("follows its words to This Mac and back, also when they are edited there", () => {
    const sent = unconfirmed();
    expect(createComposerDrafts.carry(draft, mac)).toBe(true);
    write("Repair the checkout page and its test", mac);
    expect(cloudCreateChoices(draft, "project", laterPage)).toBeNull();
    expect(createComposerDrafts.carry(mac, draft)).toBe(true);
    expect(cloudCreateChoices(draft, "project", laterPage)).toEqual(release);
    expect(begin(laterPage)).toEqual(sent);
  });

  it("is over for later pages when its words were used up on This Mac", () => {
    const sent = unconfirmed();
    createComposerDrafts.carry(draft, mac);
    createComposerDrafts.delete(mac);
    write("Something else", mac);
    createComposerDrafts.carry(mac, draft);
    expect(cloudCreateChoices(draft, "project", laterPage)).toBeNull();
    expect(begin(laterPage)!.idempotencyKey).not.toBe(sent.idempotencyKey);
  });

  it("ignores the answer of a request that is no longer the draft's", () => {
    const first = unconfirmed();
    const second = begin(page, body(), none)!;
    endCloudCreate(draft, first.idempotencyKey, true);
    expect(cloudCreatePending(draft)).toBe(true);
    endCloudCreate(draft, second.idempotencyKey, true);
  });

  it("follows its words into a text that is there already", () => {
    const sent = unconfirmed(), other = createComposerDraftKey({ owner: "local", placement: "local", project: "/Users/me/other" });
    write("Already here", other);
    createComposerDrafts.carry(draft, mac);
    expect(createComposerDrafts.moveInto(mac, other)).toBe(true);
    expect(createComposerDrafts.carry(other, draft)).toBe(true);
    expect(begin(laterPage)).toEqual(sent);
  });

  it("names the section it was sent with until it is answered", () => {
    const week = "section-week" as OwnSectionId;
    const sent = beginCloudCreate(draft, releaseBody, release, page, week)!;
    expect(cloudCreateSection(draft)).toBe(week);
    endCloudCreate(draft, sent.idempotencyKey, false);
    expect(cloudCreateSection(draft)).toBeUndefined();
    // The section is no part of the request: another one is still a retry.
    expect(beginCloudCreate(draft, releaseBody, release, laterPage)).toEqual(sent);
    expect(cloudCreateSection(draft)).toBeNull();
    expect(cloudCreateSection(null)).toBeUndefined();
  });
});
