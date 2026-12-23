// The rehearsal of the live run of linked files (file-link-live-app.ts) on one
// machine: its clicks in the app's real menu, dialogs and details, over
// file-link-world.ts. Imitated here: the way between pages, the list of files
// and the terminal's window. What is typed runs in a real shell.
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawn, type IPty } from "node-pty";
import { expect, it, onTestFinished } from "vitest";
import { rehearsalWindow } from "./connect-live-window";
import { linkFilesBetweenWorkspaces } from "./file-link-live-app";
import { DATABASE, fileLinkWorld } from "./file-link-world";

it.runIf(process.platform === "linux" && process.env.ZEROS_TEST_FILE_LINK_LIVE === "1" && !!DATABASE)("links a folder, sees a change arrive and a file named, and removes the link", async () => {
  const { ids, machines, person, request, left } = await fileLinkWorld({ titles: { a: "New API", b: "Fix export" } });
  const home = mkdtempSync(join(realpathSync("/tmp"), "zlink-live-")), shells = new Map<string, { shell: IPty; shown: string }>();
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  onTestFinished(() => { for (const { shell } of shells.values()) shell.kill(); });
  mkdirSync(join(home, "app"), { mode: 0o700 });
  const page = await rehearsalWindow({ person: { ...person, session: "rehearsal", workspace: ids.a, title: "New API", other: ids.b, files: true }, folder: join(home, "app"),
    device: { deviceId: "d", registrationId: "r", instanceId: "i" } as never, agent: async () => ({ said: "" }),
    zeros: async (path, init) => request(path, { ...init, headers: { ...init.headers, "x-test-actor": person.user } }),
    native: {
      rehearsal_seen: ({ workspaceId, terminals }: { workspaceId: string; terminals: string[] }) => {
        const machine = machines.get(workspaceId)!;
        machine.used = Date.now();
        return { files: readdirSync(machine.folder, { withFileTypes: true }).filter(entry => entry.name !== ".git").map(entry => entry.name + (entry.isDirectory() ? "/" : "")),
          screens: Object.fromEntries(terminals.flatMap(id => shells.has(id) ? [[id, shells.get(id)!.shown]] : [])) };
      },
      rehearsal_type: ({ workspaceId, terminal, line }: { workspaceId: string; terminal: string; line: string }) => {
        let open = shells.get(terminal);
        if (!open) {
          const shell = spawn("bash", ["--norc"], { cwd: machines.get(workspaceId)!.folder, cols: 400, rows: 50 });
          shells.set(terminal, open = { shell, shown: "" });
          shell.onData(data => { open!.shown += data.replaceAll("\r", ""); });
        }
        open.shell.write(`${line}\r`);
      },
    } });
  const pictures = process.env.ZEROS_TEST_CONNECT_PICTURES;
  // A workspace nobody works in goes to sleep here within seconds. This journey keeps both awake.
  const awake = setInterval(() => { for (const machine of machines.values()) machine.used = Date.now(); }, 1_000);
  onTestFinished(() => clearInterval(awake));
  const outcome = await linkFilesBetweenWorkspaces({ page, workspace: "New API", other: "Fix export", stage: step => console.error(`[file-link-live] ${step}`),
    picture: async name => { if (pictures) await page.screenshot({ path: join(pictures, `links ${name}.png`) }); } });
  expect(outcome).toEqual({ ok: true, step: "done" });
  expect((await left()).links).toBe(0);
  for (const { folder } of machines.values()) expect(readdirSync(folder)).toEqual([".git"]);
}, 5 * 60_000);
