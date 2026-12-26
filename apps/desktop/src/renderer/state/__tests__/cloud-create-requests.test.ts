// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { beginCloudCreate, cloudCreatePending, endCloudCreate } from "../cloud-create-requests";
import { createComposerDraftKey, createComposerDrafts } from "../create-composer-drafts";

const key = (owner: string, project: string) => createComposerDraftKey({ owner, placement: "cloud", project });
const page = {}, laterPage = {};
let owner: string, draft: string, run = 0;
const write = (text: string) => createComposerDrafts.set(draft, { text, json: null, attachments: [] });

beforeEach(() => {
  owner = `cloud:organization-${++run}`;
  draft = key(owner, "example/project");
  write("Repair the checkout page");
});

describe("Cloud Create requests", () => {
  it("lets one request run for a draft, whatever page or words ask", () => {
    const sent = beginCloudCreate(draft, "a", page)!;
    expect(sent).toMatch(/^[a-f0-9-]{36}$/);
    expect(cloudCreatePending(draft)).toBe(true);
    expect(beginCloudCreate(draft, "a", laterPage)).toBeNull();
    expect(beginCloudCreate(draft, "b", page)).toBeNull();
    endCloudCreate(draft, sent, true);
    expect(cloudCreatePending(draft)).toBe(false);
  });

  it("keeps other projects and organizations independent", () => {
    beginCloudCreate(draft, "a", page);
    expect(beginCloudCreate(key(owner, "example/second"), "a", page)).not.toBeNull();
    expect(beginCloudCreate(key(`${owner}-other`, "example/project"), "a", page)).not.toBeNull();
    expect(cloudCreatePending(null)).toBe(false);
  });

  it("retries an unconfirmed request as the same one, also from a later page", () => {
    const sent = beginCloudCreate(draft, "a", page)!;
    endCloudCreate(draft, sent, false);
    expect(beginCloudCreate(draft, "a", laterPage)).toBe(sent);
  });

  it("starts a new request after success, a refusal, or a different source", () => {
    const first = beginCloudCreate(draft, "a", page)!;
    endCloudCreate(draft, first, true);
    const second = beginCloudCreate(draft, "a", page)!;
    expect(second).not.toBe(first);
    endCloudCreate(draft, second, false);
    expect(beginCloudCreate(draft, "b", page)).not.toBe(second);
  });

  it("does not take a later page's cleared and rewritten draft for a retry", () => {
    const sent = beginCloudCreate(draft, "a", page)!;
    endCloudCreate(draft, sent, false);
    createComposerDrafts.delete(draft);
    write("Something else");
    expect(beginCloudCreate(draft, "a", laterPage)).not.toBe(sent);
  });

  it("ignores the answer of a request that is no longer the draft's", () => {
    const first = beginCloudCreate(draft, "a", page)!;
    endCloudCreate(draft, first, false);
    const second = beginCloudCreate(draft, "b", page)!;
    endCloudCreate(draft, first, true);
    expect(cloudCreatePending(draft)).toBe(true);
    endCloudCreate(draft, second, true);
  });
});
