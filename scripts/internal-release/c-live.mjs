import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { RemoteHostSession } from "../../apps/desktop/electron/remote-hosts/controller";
import { RemoteMessageFiles } from "../../apps/desktop/src/renderer/platform/bridge/remote-message-files";
import { RemoteTranscripts } from "../../apps/desktop/src/renderer/platform/bridge/remote-transcripts";
import { result } from "../../apps/desktop/electron/remote-hosts/__tests__/shared-host-cases";

const windows = process.platform === "win32";
const wait = { timeout: 60_000, interval: 150 };

export function liveChat({ first, dest, bindingGeneration, read, change, host, commands, running, mark, trace }) {
  const chatId = randomUUID(), prompts = [];
  const transcripts = new RemoteTranscripts({ follows: id => id === dest.hostId, now: Date.now, files: new RemoteMessageFiles() });
  const requests = vi.spyOn(RemoteHostSession.prototype, "read");
  const reads = () => requests.mock.calls.filter(([op, , params]) => op === "messages.window" && params?.chatId === chatId).length;
  const show = () => transcripts.latest({
    target: dest, bindingGeneration: async () => bindingGeneration,
    read, supports: async () => true,
  }, chatId);
  const receive = frame => {
    if (frame.kind === "sync" && frame.mode === "resynced") transcripts.forget(dest.hostId);
    if (frame.kind === "event" && frame.hostId === dest.hostId && frame.event.chatId === chatId)
      transcripts.receive(dest.hostId, frame.event);
  };
  async function open() {
    await change("chats.upsert", { chat: { chatId, title: "Native work", agentId: "opencode" } });
    expect(await show()).toEqual([]);
    expect(reads()).toBe(1);
  }
  async function agent(prompt, command) {
    const file = windows ? "check.cmd" : "check.sh";
    const launch = windows ? "./check.cmd" : "sh check.sh";
    const marker = "check-" + randomUUID() + ".txt";
    const script = windows ? [
      '@echo started>"%~dp0' + marker + '"', "@echo fixture-started", "@echo off", 'cd /d "%~dp0" || exit /b 1',
      '"' + host.gitBin.replaceAll("%", "%%") + '" ' + command.slice(4),
      "if errorlevel 1 (", "  >" + marker + " echo git-failed", "  exit /b 1", ")",
      ">" + marker + " echo git-ok",
      '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "Start-Sleep -Seconds 2"', "",
    ].join("\r\n") : `set -e\necho started > ${marker}\necho fixture-started\n${command} || { echo git-failed > ${marker}; exit 1; }\necho git-ok > ${marker}\nsleep 2\n`;
    const at = join(host.cwd, file), proof = join(host.cwd, marker);
    const effect = () => existsSync(proof) ? readFileSync(proof, "utf8").trim() : "not-started";
    writeFileSync(at, script, { flag: "wx" });
    try {
      prompts.push(prompt);
      commands.push({ command: launch, lines: 0, onTool: content => trace.tool(content) });
      const { turnId } = await change("AGENT_PROMPT", { chatId, prompt });
      expect(turnId).toBeTruthy();
      const activity = () => first.events().filter(row => row.chatId === chatId && row.turnId === turnId);
      const permission = () => activity().find(e => e.kind === "permission");
      const done = () => activity().find(e => e.kind === "done");
      await expect.poll(() => !!permission() || !!done(), wait).toBe(true);
      const name = command.startsWith("git checkout --theirs ") ? "resolve-conflict" :
        command.startsWith("git switch -c ") ? "create-branch" : command.startsWith("git branch -m ") ? "rename-branch" : "switch-branch";
      trace.command(permission()?.title.includes(launch) ? name : "unexpected");
      expect(permission()?.title.includes(launch)).toBe(true);
      expect(running.provider()).toBe(true);
      expect(result(await first.answer(permission()))).toMatchObject({ answered: true });
      await expect.poll(async () => {
        const messages = await show();
        expect(messages.filter(row => row.role === "user").map(row => row.text)).toEqual(prompts);
        return done()?.stopReason;
      }, wait).toBe("end_turn");
      expect(reads()).toBe(1);
      expect(commands).toHaveLength(0);
      expect(host.model.seen).toMatchObject({ accountSelected: true, modelSelected: true });
      expect(effect() === "git-ok").toBe(true);
    } finally {
      trace.effect(effect());
      rmSync(proof, { force: true });
      unlinkSync(at);
    }
  }
  async function branches(git) {
    const original = git("branch", "--show-current");
    expect(original).toMatch(/^[a-zA-Z0-9_][a-zA-Z0-9._/-]*$/);
    for (const [action, branch] of [["switch -c", "agent-topic"], ["branch -m", "agent-renamed"], ["switch", original]]) {
      await agent("Run branch check " + action, "git " + action + " " + branch);
      expect(git("branch", "--show-current")).toBe(branch);
      expect((await read("git.status")).files).toEqual([]);
    }
    mark("agentBranch");
  }
  async function history() {
    const prompt = "Return the long history fixture";
    prompts.push(prompt);
    commands.push({ command: "", lines: 512 });
    const { turnId } = await change("AGENT_PROMPT", { chatId, prompt });
    expect(turnId).toBeTruthy();
    await expect.poll(() => first.events().find(e => e.kind === "done" && e.turnId === turnId)?.stopReason, wait).toBe("end_turn");
    const messages = await show();
    expect(messages.filter(row => row.role === "user").map(row => row.text)).toEqual(prompts);
    expect(host.model.seen).toMatchObject({ accountSelected: true, modelSelected: true });
    const response = messages.filter(row => row.role === "agent").map(row => row.text).join("");
    const lines = Array.from({ length: 512 }, (_, n) => "line-" + n + " " + ".".repeat(128)).join("\n");
    expect(response.includes(lines)).toBe(true);
    expect(response.indexOf(lines)).toBe(response.lastIndexOf(lines));
    // The window hides it when a computer doesn't say which files a message has.
    const files = await Promise.all(requests.mock.results.filter((_, n) => requests.mock.calls[n][0] === "chats.attachments").map(asked => asked.value));
    expect(files.length).toBeGreaterThan(0);
    expect(files.every(answer => answer.ok)).toBe(true);
    expect(reads()).toBe(1);
    mark("liveHistory");
  }
  return { receive, open, agent, branches, history };
}
