import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { describeFileLink, FILE_LINK_USAGE, parseFileLinkArgs, runFileLinkCli, runFileLinkCommand, type FileLinkAccount } from "../../../cli-file-link";

const LEASE = "zd-1/0123456789ab", A = randomUUID(), B = randomUUID(), LINK = randomUUID();
const view = (patch: Record<string, unknown> = {}) => ({ id: LINK, state: "active", waiting: null, stop: null,
  source: { workspaceId: A, repository: null }, destination: { workspaceId: B, repository: { position: 1, repositoryId: "43", folder: "api" } },
  paths: [{ path: "docs/plan.md", status: "confirmed" }, { path: "notes.md", status: "pending" }],
  lastPassAt: "2026-12-20T10:00:00.000Z", createdAt: "2026-12-20T09:00:00.000Z", ...patch });

/** A verified login whose requests are recorded and answered in order. */
function account(replies: Array<{ status: number; data?: unknown; code?: string }>, repositories?: unknown) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const login: FileLinkAccount = {
    async fileLinkRequest(method, path, body) {
      calls.push({ method, path, ...(body === undefined ? {} : { body }) });
      const reply = replies.shift()!;
      return { status: reply.status, data: reply.data ?? null, ...(reply.code ? { code: reply.code } : {}) };
    },
    async get(path: string) {
      calls.push({ method: "GET", path });
      return repositories === undefined ? { status: 409, data: null, code: "sync_repositories_single" } : { status: 200, data: repositories };
    },
  };
  return { login, calls };
}
const lines = () => { const out: string[] = []; return { out, write: (line: string) => { out.push(line); } }; };

it("parses each verb strictly, and refuses anything else with the usage", async () => {
  expect(parseFileLinkArgs(["create", "--from", A.toUpperCase(), "--to", B, "--to-repository", "api", "docs/plan.md", "notes.md", "--preview", LEASE]))
    .toEqual({ lease: LEASE, command: { verb: "create", from: { workspaceId: A }, to: { workspaceId: B, folder: "api" }, paths: ["docs/plan.md", "notes.md"], folders: [] } });
  expect(parseFileLinkArgs(["create", "--from", A, "--to", B, "--folder", "src/(shop)", "--folder", "docs/", "--preview", LEASE])!.command)
    .toEqual({ verb: "create", from: { workspaceId: A }, to: { workspaceId: B }, paths: [], folders: ["src/(shop)", "docs"] });
  expect(parseFileLinkArgs(["list", "--preview", LEASE])).toEqual({ lease: LEASE, command: { verb: "list" } });
  expect(parseFileLinkArgs(["pause", LINK, "--preview", LEASE])).toEqual({ lease: LEASE, command: { verb: "pause", id: LINK } });
  expect(parseFileLinkArgs(["paths", LINK, "--add", "a.md", "--add", "b.md", "--remove", "c.md", "--preview", LEASE]))
    .toEqual({ lease: LEASE, command: { verb: "paths", id: LINK, add: ["a.md", "b.md"], remove: ["c.md"], addFolders: [], removeFolders: [] } });
  expect(parseFileLinkArgs(["paths", LINK, "--add-folder", "docs", "--remove-folder", "src", "--preview", LEASE])!.command)
    .toEqual({ verb: "paths", id: LINK, add: [], remove: [], addFolders: ["docs"], removeFolders: ["src"] });
  for (const args of [[], ["list"], ["list", "--preview", "zd-1"], ["list", "extra", "--preview", LEASE], ["status", "--preview", LEASE],
    ["status", "not-a-uuid", "--preview", LEASE], ["create", "--from", A, "--to", B, "--preview", LEASE],
    ["create", "--from", A, "--to", B, "../up.md", "--preview", LEASE], ["create", "--from", A, "--to", B, ".env", "--preview", LEASE],
    ["create", "--from", A, "--from", B, "--to", B, "a.md", "--preview", LEASE], ["create", "--from", A, "--to", B, "a.md", "a.md", "--preview", LEASE],
    ["paths", LINK, "--preview", LEASE], ["create", "--from", A, "--to", B, "--folder", ".git", "--preview", LEASE],
    ["create", "--from", A, "--to", B, "--folder", "docs", "--folder", "docs", "--preview", LEASE], ["paths", LINK, "--add-folder", "a\u001bb", "--preview", LEASE],
    ["paths", LINK, "--folder", "docs", "--preview", LEASE], ["paths", LINK, "--add", "x/.git/config", "--preview", LEASE], ["pause", LINK, "--add", "a.md", "--preview", LEASE],
    ["list", "--force", "--preview", LEASE], ["copy", "--preview", LEASE]])
    expect(parseFileLinkArgs(args), args.join(" ")).toBeNull();
  const printed = lines();
  expect(await runFileLinkCli(["list"], { out: printed.write })).toBe(2);
  expect(printed.out).toEqual([FILE_LINK_USAGE]);
});

it("creates a link, naming a repository of several by its folder, and shows it", async () => {
  const { login, calls } = account([{ status: 201, data: view() }], { repositories: [
    { position: 0, repository: "example/web", repositoryId: "42", folder: "web" }, { position: 1, repository: "example/api", repositoryId: "43", folder: "api" }] });
  const printed = lines();
  expect(await runFileLinkCommand(login, { verb: "create", from: { workspaceId: A }, to: { workspaceId: B, folder: "api" }, paths: ["docs/plan.md", "notes.md"], folders: [] },
    printed.write)).toBe(0);
  expect(calls).toEqual([{ method: "GET", path: `/v1/cloud-v2/workspaces/${B}/sync/repositories` },
    { method: "POST", path: "/v1/cloud-v2/file-links", body: { source: { workspaceId: A },
      destination: { workspaceId: B, repository: { position: 1, repositoryId: "43", folder: "api" } }, paths: ["docs/plan.md", "notes.md"] } }]);
  expect(printed.out).toEqual([`${LINK} copying`, `  from ${A}`, `  to   ${B} (api)`, "  copied  docs/plan.md", "  pending notes.md",
    "  last copied 2026-12-20T10:00:00.000Z"]);
});

it("refuses a repository folder that is not there, or one named for a workspace of one, before creating anything", async () => {
  const several = account([], { repositories: [{ position: 0, repository: "example/web", repositoryId: "42", folder: "web" },
    { position: 1, repository: "example/new", repositoryId: null, folder: null }] });
  const printed = lines();
  expect(await runFileLinkCommand(several.login, { verb: "create", from: { workspaceId: A, folder: "api" }, to: { workspaceId: B }, paths: ["a.md"], folders: [] },
    printed.write)).toBe(1);
  expect(printed.out).toEqual(["That workspace has no such repository."]);
  const single = account([]);
  expect(await runFileLinkCommand(single.login, { verb: "create", from: { workspaceId: A, folder: "web" }, to: { workspaceId: B }, paths: ["a.md"], folders: [] },
    printed.write)).toBe(1);
  expect(printed.out.at(-1)).toBe("That workspace has one repository. Leave out its folder.");
  expect([...several.calls, ...single.calls].every(call => call.method === "GET")).toBe(true);
});

it("pauses, resumes, changes paths, removes and lists, through exactly the link's routes", async () => {
  const { login, calls } = account([{ status: 200, data: view({ state: "paused" }) }, { status: 200, data: view() },
    { status: 200, data: view() }, { status: 204 }, { status: 200, data: { links: [] } }, { status: 200, data: view() }]);
  const printed = lines();
  expect(await runFileLinkCommand(login, { verb: "pause", id: LINK }, printed.write)).toBe(0);
  expect(printed.out[0]).toBe(`${LINK} paused`);
  await runFileLinkCommand(login, { verb: "resume", id: LINK }, printed.write);
  await runFileLinkCommand(login, { verb: "paths", id: LINK, add: ["c.md"], remove: [], addFolders: [], removeFolders: [] }, printed.write);
  await runFileLinkCommand(login, { verb: "remove", id: LINK }, printed.write);
  expect(printed.out.at(-1)).toBe("File link removed. Files already copied stay as they are.");
  await runFileLinkCommand(login, { verb: "list" }, printed.write);
  expect(printed.out.at(-1)).toBe("No file links.");
  await runFileLinkCommand(login, { verb: "status", id: LINK }, printed.write);
  expect(calls).toEqual([{ method: "POST", path: `/v1/cloud-v2/file-links/${LINK}/pause` }, { method: "POST", path: `/v1/cloud-v2/file-links/${LINK}/resume` },
    { method: "POST", path: `/v1/cloud-v2/file-links/${LINK}/paths`, body: { add: ["c.md"] } }, { method: "DELETE", path: `/v1/cloud-v2/file-links/${LINK}` },
    { method: "GET", path: "/v1/cloud-v2/file-links" }, { method: "GET", path: `/v1/cloud-v2/file-links/${LINK}` }]);
});

it("links folders and shows what isn't copied, with the reason", async () => {
  const status = { ...view(), waitingEnd: null, paths: undefined, files: [{ path: "[id].tsx", status: "confirmed", reason: null }, { path: "notes.md", status: "skipped", reason: "conflict" }],
    folders: [{ path: "docs", files: 12, pending: 0, reason: null }, { path: "large", files: 0, pending: 0, reason: "too_many_files" }, { path: "new", files: 1, pending: 1, reason: null }],
    skipped: [{ path: "docs/image.png", reason: "not_text" }, { path: "docs/away", reason: "symbolic_link" }] };
  delete (status as { paths?: unknown }).paths;
  const { login, calls } = account([{ status: 201, data: status }, { status: 200, data: { links: [status] } }, { status: 200, data: status }]), printed = lines();
  expect(await runFileLinkCommand(login, { verb: "create", from: { workspaceId: A }, to: { workspaceId: B }, paths: [], folders: ["docs"] }, printed.write)).toBe(0);
  expect(calls[0]!.body).toEqual({ source: { workspaceId: A }, destination: { workspaceId: B }, folders: ["docs"] });
  const shown = [`${LINK} copying`, `  from ${A}`, `  to   ${B} (api)`, "  copied  [id].tsx", "  skipped notes.md (changed at the destination)", "  copied  docs/ (12 files)",
    "  skipped large/ (more than 500 files)", "  pending new/ (0 of 1 file)", "  skipped docs/image.png (not a text file)", "  skipped docs/away (a symbolic link)",
    "  last copied 2026-12-20T10:00:00.000Z"];
  expect(printed.out).toEqual(shown);
  await runFileLinkCommand(login, { verb: "list" }, printed.write);
  expect(printed.out.slice(shown.length)).toEqual(shown);
  await runFileLinkCommand(login, { verb: "paths", id: LINK, add: [], remove: [], addFolders: ["src"], removeFolders: ["docs"] }, printed.write);
  expect(calls.at(-1)!.body).toEqual({ addFolders: ["src"], removeFolders: ["docs"] });
});

it("says why a link waits or stopped, and why the control plane refused, in fixed words", async () => {
  expect(describeFileLink(view({ waiting: "git_busy" }) as never)[0]).toBe(`${LINK} waiting for a merge, rebase or conflict to finish`);
  expect(describeFileLink(view({ state: "stopped", stop: { code: "unsupported_file", path: "notes.md" } }) as never)[0])
    .toBe(`${LINK} stopped: the file is a link, a folder or a special file (notes.md)`);
  expect(describeFileLink(view({ state: "stopped", stop: { code: "access_changed", path: null } }) as never)[0])
    .toBe(`${LINK} stopped: a workspace is no longer yours to link`);
  // A login without the file link routes (an older CLI) reaches nothing.
  const older = lines();
  expect(await runFileLinkCommand({}, { verb: "list" }, older.write)).toBe(1);
  expect(older.out).toEqual(["File links are unavailable. Check the Dev preview and try again."]);
  for (const [reply, message] of [
    [{ status: 409, code: "file_link_destination_in_use" }, "Another link already writes one of these destination files."],
    [{ status: 409, code: "file_link_exists" }, "These workspaces are already linked. Add paths to that link with zeros link paths."],
    [{ status: 404, code: "not_found" }, "No such file link or workspace for this login. Both workspaces must be your own personal workspaces."],
    [{ status: 429 }, "Too many file link changes. Try again in a few minutes."],
    [{ status: 500, code: "internal" }, "File links are unavailable. Check the Dev preview and try again."],
    // A reply outside the contract is never shown.
    [{ status: 200, data: { id: LINK, injected: "\u001b[2J" } }, "File links are unavailable. Check the Dev preview and try again."],
  ] as const) {
    const printed = lines();
    expect(await runFileLinkCommand(account([reply]).login, { verb: "status", id: LINK }, printed.write)).toBe(1);
    expect(printed.out).toEqual([message]);
  }
});
