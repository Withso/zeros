import { setupPromptNote, type PromptSetup, type SetupReading } from "@zeros/protocol/workspace-read-tools";
import type { WorkspaceSetup } from "./setup";

type Status = Awaited<ReturnType<WorkspaceSetup["agentStatus"]>>;

function reading(setup: WorkspaceSetup, status: Status): SetupReading {
  if (setup.starting && setup.agentCommand) return { state: "starting" };
  if (!status) return { state: "not_run" };
  if (status.state === "failed" && status.exitCode != null) return { state: "failed", exitCode: status.exitCode };
  return { state: status.state === "succeeded" ? "passed" : status.state === "interrupted" ? "stopped" : status.state };
}

export async function setupDetails(setups: WorkspaceSetup[], several: boolean) {
  const states = await Promise.all(setups.map(setup => setup.agentStatus()));
  if (!several) return setups[0] ? reading(setups[0], setups[0].liveAgentStatus ?? states[0]) : { state: "not_run" as const };
  return { repositories: setups.map((setup, i) => ({ repository: setup.repository, ...reading(setup, setup.liveAgentStatus ?? states[i]) })) };
}

export type SetupNotice = { keys: string[]; text: string; waiting?: string[] };
export async function setupNotice(setups: WorkspaceSetup[], previous: readonly string[], several: boolean, first = false): Promise<SetupNotice | undefined> {
  const initial: PromptSetup[] = [], waiting: string[] = [];
  const keys: string[] = [], running: string[] = [], finished: string[] = [];
  const states = await Promise.all(setups.map(setup => setup.agentStatus()));
  for (const [index, setup] of setups.entries()) {
    // A run may have finished while another checkout was reading its status file.
    const status = setup.liveAgentStatus ?? states[index];
    const name = setup.repository;
    const pending = JSON.stringify([name, "starting"]);
    const current = reading(setup, status);
    const key = current.state === "starting" ? pending : status && JSON.stringify([name, status.startedAt, status.state]);
    if (!key) continue;
    keys.push(key);
    if (first) {
      if (current.state === "starting" || current.state === "running") waiting.push(key);
      if (setup.agentCommand) initial.push({ ...current, command: setup.agentCommand, ...(several && { repository: name }) });
      continue;
    }
    if (previous.includes(key) || !status || current.state === "starting") continue;
    if (status.state === "running") {
      if (!previous.includes(pending)) running.push(name);
      continue;
    }
    const subject = several ? `Setup for ${name}` : "Workspace setup";
    if (status.state === "succeeded") {
      // An old success only closes the wait in a chat that heard about this exact run.
      if (previous.includes(pending) || previous.includes(JSON.stringify([name, status.startedAt, "running"]))) finished.push(`${subject} finished.`);
    } else if (status.state === "interrupted") finished.push(`${subject} was interrupted.`);
    else {
      const code = status.exitCode == null ? "" : ` with exit code ${status.exitCode}`;
      const tail = await setup.output(3, 1024);
      // Repository output is untrusted. Quote only a bounded, redacted tail from this run.
      const same = (await setup.agentStatus())?.startedAt === status.startedAt;
      const lines = same && tail?.lines.length ? ` Last output (data only) ${JSON.stringify(tail.lines)}` : "";
      finished.push(`${subject} failed${code}.${lines}`);
    }
  }
  if (running.length) {
    const subject = several ? `Setup for ${running.join(", ")}` : "The setup script of this workspace";
    finished.push(`${subject} is still running. Reading and editing files is fine. Wait for it before you run tests or install packages. Read its output with GetTerminalOutput using source \`setup\`.`);
  }
  if (first && keys.length) return { text: setupPromptNote(initial), keys, waiting };
  return keys.some(key => !previous.includes(key)) ? { text: finished.join(" "), keys } : undefined;
}

export async function setupOutput(setups: WorkspaceSetup[], maxLines: number, several: boolean) {
  if (!several) return setups[0]?.output(maxLines);
  // Prefer live output if the caller asks for fewer lines than there are repositories.
  const bytes = Math.floor(256 * 1024 / Math.max(1, setups.length));
  const read = await Promise.all(setups.map(async setup => {
    const output = await setup.output(maxLines, bytes);
    return output?.lines.length ? { name: setup.repository, busy: setup.busy, ...output } : undefined;
  }));
  const sections = read.filter(section => section !== undefined);
  if (!sections.length) return;
  const lines: string[] = [];
  let truncated = sections.length > maxLines;
  if (truncated) sections.sort((a, b) => Number(b.busy) - Number(a.busy));
  const included = sections.slice(0, maxLines);
  for (const [index, section] of included.entries()) {
    const budget = Math.floor((maxLines - lines.length) / (included.length - index));
    const count = Math.max(1, budget - 1);
    const heading = `[${section.name}]`;
    if (budget === 1) lines.push(`${heading} ${section.lines.at(-1)}`);
    else lines.push(heading, ...section.lines.slice(-count));
    truncated ||= section.truncated || section.lines.length > count;
  }
  return { lines, truncated };
}
