import { machines, type Setup } from "./machines";

let group: Awaited<ReturnType<typeof machines>>;
export type Request =
  | { setup: Setup }
  | { run: [number, number, number] }
  | { close: true }
  | { open: string }
  | { finish: number };
export type Report = Awaited<ReturnType<typeof group.finish>>;
process.on("message", async (message: Request) => {
  if ("setup" in message) group = await machines(message.setup);
  else if ("run" in message) await group.run(...message.run);
  else if ("close" in message) await group.close();
  else if ("open" in message) await group.open(message.open);
  else return process.send!(await group.finish(message.finish));
  process.send!(true);
});
