import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { spawn } from "node-pty";
import { expect, it, onTestFinished } from "vitest";
import { relayIssuer } from "../../../../control-plane/src/remote-hosts/relay-issuer";
import { previewServer } from "./fixtures/preview-server";
import { installedDirectHost } from "./installed-direct-host";

const LEASE = "zd-1/0123456789ab";

it.runIf(process.env.ZEROS_TEST_INSTALLED_LOCAL === "1")("signs in, enrolls, is told who may use it, and is released, all with the installed host", async () => {
  const preview = await previewServer(relayIssuer(randomBytes(32), "staging"), LEASE);
  onTestFinished(() => preview.close());
  const host = await installedDirectHost({ env: { NODE_OPTIONS: `--import=${join(__dirname, "fixtures/preview-fetch.mjs")}`, ZEROS_JOURNEY_PREVIEW: preview.url } });
  onTestFinished(() => host.cleanup());
  const login = randomBytes(24).toString("hex");
  /** Types each answer when its question shows, and returns what the person would have read. */
  const run = (args: string[], answers: [string, string][] = [], seen: (log: string) => void = () => undefined) => new Promise<{ code: number; log: string }>(resolve => {
    const child = spawn(host.node, ["--no-global-search-paths", host.script, ...args], { cwd: host.folder, env: host.env, cols: 240 });
    let log = "";
    child.onData(chunk => {
      log += chunk;
      seen(log);
      if (answers.length && log.includes(answers[0]![0])) child.write(answers.shift()![1] + "\r");
    });
    child.onExit(({ exitCode }) => resolve({ code: exitCode, log }));
  });
  const unlock: [string, string] = ["Host unlock phrase", host.phrase], signedIn: [string, string] = ["CLI unlock phrase", login];
  const enrollment = () => JSON.parse(host.cli("host", "enrollment", "--json")) as { enrollment: { kind: string | null; origin: string; repositories: unknown[] } | null };

  const signIn = await run(["login", "--preview", LEASE], [["Choose a CLI unlock phrase", login], ["Confirm the phrase", login]],
    log => { const code = /enter ([A-Z]{4}-[A-Z]{4})/.exec(log)?.[1]; if (code) preview.approve(code); });
  expect(signIn.code, signIn.log).toBe(0);
  expect(enrollment()).toEqual({ enrollment: null });
  host.cli("host", "stop");
  expect(await host.host.exit).toBe(0);

  const enrolled = await run(["host", "enroll", "--personal", "--preview", LEASE, ...host.profileArgs], [unlock, signedIn]);
  expect(enrolled.code, enrolled.log).toBe(0);
  expect(preview.enrolled()).toBe(true);
  for (const secret of [host.phrase, login]) expect(enrolled.log).not.toContain(secret);
  expect(enrollment().enrollment).toMatchObject({ kind: null, origin: `https://dev-api.zeros.build/p/${LEASE}` });

  const running = await host.start();
  await expect.poll(() => enrollment().enrollment?.kind, { timeout: 10_000 }).toBe("personal");
  const busy = await run(["host", "release", "--preview", LEASE, ...host.profileArgs]);
  expect(busy).toMatchObject({ code: 1, log: expect.stringContaining("This host is running") });
  host.cli("host", "stop");
  expect(await running.exit).toBe(0);

  const released = await run(["host", "release", "--preview", LEASE, ...host.profileArgs], [signedIn]);
  expect(released.code, released.log).toBe(0);
  expect(preview.enrolled()).toBe(false);
  expect(enrollment()).toEqual({ enrollment: null });
  const again = await run(["host", "enroll", "--personal", "--preview", LEASE, ...host.profileArgs], [unlock, signedIn]);
  expect(again.code, again.log).toBe(0);
}, 180_000);
