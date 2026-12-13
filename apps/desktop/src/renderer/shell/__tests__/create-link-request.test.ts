import { beforeEach, describe, expect, it } from "vitest";

import {
  consumeCreateLinkRequest,
  peekCreateLinkRequest,
  requestCreateLink,
  resetCreateLinkRequestForTests,
  resolveCreateLinkRequest,
} from "../dispatcher/create-link-request";
import type { CloudProjects } from "../../platform/cloud-github-levels";

beforeEach(() => resetCreateLinkRequestForTests());

const web = { id: "web", originUrl: "git@github.com:Acme/Web.git" };
const other = { id: "other", originUrl: "https://github.com/acme/other.git" };
const webClone = { id: "web-2", originUrl: "https://github.com/acme/web" };

function request(repository = "acme/web") {
  requestCreateLink({ repository, branch: null });
  return peekCreateLinkRequest()!;
}

function resolve(overrides: Partial<Parameters<typeof resolveCreateLinkRequest>[0]> = {}) {
  return resolveCreateLinkRequest({
    request: request(),
    placement: "local",
    canSwitch: true,
    localProjects: [other, web],
    selectedProjectId: null,
    cloud: { repositoryIds: [], projects: null },
    ...overrides,
  });
}

describe("Create link request", () => {
  it("publishes one request per link and consumes only the one it settles", () => {
    requestCreateLink({ repository: "acme/web", branch: "main" });
    const stale = peekCreateLinkRequest()!;
    requestCreateLink({ repository: "acme/web", branch: "main" });
    expect(peekCreateLinkRequest()!.id).toBeGreaterThan(stale.id);
    consumeCreateLinkRequest(stale.id);
    expect(peekCreateLinkRequest()).not.toBeNull();
    consumeCreateLinkRequest(peekCreateLinkRequest()!.id);
    expect(peekCreateLinkRequest()).toBeNull();
  });

  it("chooses the Local project with that GitHub repository, preferring the selected clone", () => {
    expect(resolve()).toEqual({ kind: "local", projectId: "web" });
    expect(resolve({ localProjects: [web, webClone], selectedProjectId: "web-2" })).toEqual({ kind: "local", projectId: "web-2" });
  });

  it("switches to Cloud once when This Mac doesn't have it, and notes it when neither side does", () => {
    expect(resolve({ localProjects: [other] })).toEqual({ kind: "switch-to-cloud" });
    expect(resolve({ localProjects: [other], canSwitch: false })).toEqual({ kind: "missing" });
    expect(resolve({ localProjects: [other], placement: "cloud", canSwitch: false })).toEqual({ kind: "missing" });
  });

  it("waits for the cloud lists, then chooses the repository or its one-repository project", () => {
    expect(resolve({ placement: "cloud", cloud: null })).toEqual({ kind: "wait" });
    expect(resolve({ placement: "cloud", cloud: { repositoryIds: ["acme/web"], projects: null } }))
      .toEqual({ kind: "cloud-repository", repositoryId: "acme/web" });
    const projects = {
      projects: [
        { id: "several", level: "organization", repositories: [{ repository: "acme/web" }, { repository: "acme/api" }] },
        { id: "one", level: "organization", repositories: [{ repository: "acme/web" }] },
      ],
    } as unknown as CloudProjects;
    expect(resolve({ placement: "cloud", cloud: { repositoryIds: ["acme/web"], projects } }))
      .toEqual({ kind: "cloud-project", projectId: "one" });
  });

  it("falls back to This Mac from Cloud, and never back again", () => {
    expect(resolve({ placement: "cloud" })).toEqual({ kind: "local", projectId: "web" });
    expect(resolve({ placement: "cloud", canSwitch: false })).toEqual({ kind: "missing" });
  });
});
