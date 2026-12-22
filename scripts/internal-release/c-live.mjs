import { randomUUID } from "node:crypto";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { RemoteHostSession } from "../../apps/desktop/electron/remote-hosts/controller";
import { RemoteTranscripts } from "../../apps/desktop/src/renderer/platform/bridge/remote-transcripts";
import { result } from "../../apps/desktop/electron/remote-hosts/__tests__/shared-host-cases";

const windows = process.platform === "win32";
const wait = { timeout: 60_000, interval: 150 };

export function liveChat({ first, dest, bindingGeneration, read, change, host, commands, running, mark }) {
  const chatId = randomUUID(), prompts = [];
  const transcripts = new RemoteTranscripts({ follows: id => id === dest.hostId, now: Date.now });
  const requests = vi.spyOn(RemoteHostSession.prototype, "read");
  const reads = () => requests.mock.calls.filter(([op, , params]) => op === "messages.window" && params?.chatId === chatId).length;
  const show = () => transcripts.latest({
    target: dest, bindingGeneration: async () => bindingGeneration,
    read,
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
    const launch = windows ? "cmd.exe /d /c check.cmd" : "sh check.sh";
    const script = windows ? '@echo off\r\n"' + host.gitBin.replaceAll("%", "%%") + '" ' + command.slice(4) +
      ' || exit /b 1\r\n"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "Start-Sleep -Seconds 2"\r\n'
      : "set -e\n" + command + "\nsleep 2\n";
    const at = join(host.cwd, file);
    writeFileSync(at, script, { flag: "wx" });
    try {
      prompts.push(prompt);
      commands.push({ command: launch, lines: prompts.length === 4 ? 512 : 0 });
      const { turnId } = await change("AGENT_PROMPT", { chatId, prompt });
      expect(turnId).toBeTruthy();
      const activity = () => first.events().filter(row => row.chatId === chatId && row.turnId === turnId);
      const permission = () => activity().find(e => e.kind === "permission");
      const done = () => activity().find(e => e.kind === "done");
      await expect.poll(() => !!permission() || !!done(), wait).toBe(true);
      expect(permission()?.title).toContain(launch);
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
    } finally { unlinkSync(at); }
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
    const messages = await show();
    const response = messages.filter(row => row.role === "agent").map(row => row.text).join("");
    const lines = Array.from({ length: 512 }, (_, n) => "line-" + n + " " + ".".repeat(128)).join("\n");
    expect(response.includes(lines)).toBe(true);
    expect(response.indexOf(lines)).toBe(response.lastIndexOf(lines));
    expect(reads()).toBe(1);
    mark("liveHistory");
  }
  return { receive, open, agent, branches };
}
