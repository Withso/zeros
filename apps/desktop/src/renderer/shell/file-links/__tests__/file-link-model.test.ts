import { expect, it } from "vitest";
import type { FileLinkStatus } from "../../../platform/file-links";
import { fileLinkTargets, linkBetween, linkFilesRequest, linkedTitle, linkedWorkspaceLabel, linkStatus, linkThatWrites, notCopied, reasonText } from "../file-link-model";
import { fileLink, id, me, workspace } from "./fixtures";

const names = { source: "w-7", destination: "w-9" };
const words = (change: Partial<FileLinkStatus>, runs = true) => linkStatus(fileLink(1, 7, 9, change), names, runs).text;
const several = (number: number, ...repositories: Array<[string, string]>) => workspace(number, "Both", { root: "/home/user/shop", repositories: repositories.map(([repository, repositoryId]) => ({
  repository, checkoutPath: `/home/user/shop/${repository.split("/")[1]}`, branch: "work", baseBranch: "main",
  github: { repositoryId, branch: "work", baseBranch: "main", headSha: null, prNumber: null, prState: null, prUrl: null } })) });

/** What every workspace of an organization says of itself to its own creator. */
const own = { createdByUserId: me, viewerRole: "creator", readOnly: false, canManage: true, following: false, pinned: false, followerIds: [], followerCount: 0 };

it("offers the person's other workspaces with the same repository, newest first", () => {
  const github = { repositoryId: "5", branch: null, baseBranch: "main", headSha: null, prNumber: null, prState: null, prUrl: null };
  const source = workspace(7, "New API", { github });
  const docs = [source, workspace(8, "Older"), workspace(9, "Fix export", { github, status: "stopped" }), workspace(10, "Renamed", { github, repository: { forge: "github.com", owner: "example", name: "old-name", revision: "main" } }),
    workspace(11, "Another repository", { github: { ...github, repositoryId: "6" } }), workspace(12, "Archived", { status: "archived" }), workspace(13, "A teammate's", { ownerUserId: id(1) }),
    workspace(14, "Another organization", { organizationId: id(2) }), workspace(15, "Older server", { capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null } }),
    workspace(16, "The team writes in it", { sharing: { ...own, teamWriting: true, canExecute: true } }), workspace(18, "Read by the team", { github, sharing: own }),
    several(17, ["example/web", "4"], ["example/app", "5"])];
  const request = linkFilesRequest(source, "", "src/api", true)!;
  expect(request).toEqual({ source: { workspaceId: id(7) }, path: "src/api", folder: true });
  expect(fileLinkTargets(docs, me, request).map(target => target.end)).toEqual([{ workspaceId: id(18) }, { workspaceId: id(17), repository: { position: 1, repositoryId: "5", folder: "app" } },
    { workspaceId: id(10) }, { workspaceId: id(9) }, { workspaceId: id(8) }]);
  expect(fileLinkTargets(docs, me, { source: { workspaceId: id(18) } }).map(target => target.doc.number)).toEqual([17, 10, 9, 8, 7]);
  expect(fileLinkTargets(docs, null, request)).toEqual([]);
  expect(fileLinkTargets(docs, me, { source: { workspaceId: id(16) } })).toEqual([]);
});

it("names one of several repositories by its folder, wherever the menu was opened", () => {
  const doc = several(17, ["example/web", "4"], ["example/app", "5"]), source = { workspaceId: id(17), repository: { position: 1, repositoryId: "5", folder: "app" } };
  expect(linkFilesRequest(doc, "app", "src/a.ts", false)).toEqual({ source, path: "src/a.ts", folder: false });
  expect(linkFilesRequest(doc, "", "app/src/a.ts", false)).toEqual({ source, path: "src/a.ts", folder: false });
  expect(linkFilesRequest(doc, "", "app/", true)).toBeNull();
  expect(linkFilesRequest(doc, "", "notes.md", false)).toBeNull();
});

it("has no entry for a hidden file or one named like a secret", () => {
  const doc = workspace(7, "New API");
  for (const path of [".env", "src/.cache/a", "keys/server.pem", "secrets/a.txt", "node_modules/a.js", ""]) expect(linkFilesRequest(doc, "", path, false)).toBeNull();
  expect(linkFilesRequest(doc, "", "app/[id].tsx", false)?.path).toBe("app/[id].tsx");
});

it("says one thing about a link: stopped, paused, waiting, changed, not copied, copying, up to date", () => {
  const file = (path: string, reason: FileLinkStatus["files"][number]["reason"], status: FileLinkStatus["files"][number]["status"] = reason ? "skipped" : "confirmed") => ({ path, reason, status });
  const changed = [file("a.ts", "conflict"), file("b.ts", "conflict"), file("c.bin", "not_text")];
  expect(words({})).toBe("Up to date");
  expect(words({ state: "stopped", files: changed, stop: { code: "access_changed", path: null, end: "destination" } })).toBe("Stopped. You no longer have access to w-9.");
  expect(words({ state: "stopped", stop: { code: "repository_changed", path: null, end: "source" } })).toBe("Stopped. w-7 has another repository now.");
  expect(words({ state: "stopped", stop: { code: "conflict", path: "a.ts", end: null } })).toBe("Stopped");
  expect(words({ state: "paused", files: changed })).toBe("Paused");
  expect(words({ waiting: "waiting_source", waitingEnd: "source", files: changed })).toBe("Waiting for w-7");
  expect(words({ waiting: "waiting_source", waitingEnd: "source" }, false)).toBe("Waiting for w-7 and w-9");
  expect(words({ waiting: "waiting_destination", waitingEnd: "destination" }, false)).toBe("Waiting for w-9");
  expect(words({ waiting: "git_busy", waitingEnd: "destination" })).toBe("Waiting for Git in w-9");
  expect(words({ waiting: "worker_unsupported", waitingEnd: "destination" })).toBe("w-9 can’t link files yet. It can after its next start.");
  expect(words({ waiting: "worker_error", waitingEnd: "source" })).toBe("Waiting for w-7");
  expect(linkStatus(fileLink(1, 7, 9, { files: changed }), names, true)).toEqual({ text: "2 files changed in w-9", files: true });
  expect(words({ files: [file("a.ts", "conflict")] })).toBe("1 file changed in w-9");
  expect(linkStatus(fileLink(1, 7, 9, { files: [file("c.bin", "not_text")], skipped: [{ path: "src/api/big.json", reason: "too_large" }] }), names, true)).toEqual({ text: "2 files not copied", files: true });
  expect(words({ folders: [{ path: "docs", files: 0, pending: 0, reason: "too_many_files" }] })).toBe("1 folder not copied");
  expect(words({ files: [file("a.ts", null, "pending")] })).toBe("Copying");
  expect(words({ folders: [{ path: "docs", files: 4, pending: 1, reason: null }] })).toBe("Copying");
  expect(words({ lastPassAt: null })).toBe("Copying");
});

it("names what is linked, and why something isn't copied", () => {
  const link = fileLink(1, 7, 9, { files: [{ path: "a.ts", status: "skipped", reason: "missing" }, { path: "b.ts", status: "confirmed", reason: null }], skipped: [{ path: "src/api/x", reason: "symbolic_link" }] });
  expect(linkedTitle(link)).toBe("src/api and 2 more");
  expect(linkedTitle(fileLink(1, 7, 9))).toBe("src/api");
  expect(notCopied(link).map(({ path, reason }) => `${path}: ${reasonText(reason, names)}`)).toEqual(["a.ts: Not in w-7", "src/api/x: Symbolic link"]);
  expect([workspace(9, "Fix export"), workspace(9, null), undefined].map(linkedWorkspaceLabel)).toEqual(["w-9 · Fix export", "w-9", "another workspace"]);
});

it("finds the link two workspaces have, and the one that already brings a path", () => {
  const links = [fileLink(1, 7, 9), fileLink(2, 5, 9, { folders: [], files: [{ path: "docs/a.md", status: "confirmed", reason: null }] }), fileLink(3, 6, 9, { state: "stopped", folders: [{ path: "lib", files: 0, pending: 0, reason: null }] })];
  expect(linkBetween(links, { workspaceId: id(7) }, { workspaceId: id(9) })?.id).toBe(links[0]!.id);
  expect(linkBetween(links, { workspaceId: id(9) }, { workspaceId: id(7) })).toBeUndefined();
  expect(["docs", "src/api/a.ts", "lib", "src/apis"].map(path => linkThatWrites(links, { workspaceId: id(9) }, path)?.source.workspaceId)).toEqual([id(5), id(7), undefined, undefined]);
});
