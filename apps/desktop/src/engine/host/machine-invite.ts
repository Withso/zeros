import { hostname } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { RemoteCapabilitySchema, type RemoteGrant } from "@zeros/protocol/remote-host";
import { RemoteDeviceNameSchema, REMOTE_READ_SCOPE_NOTICE } from "@zeros/protocol/remote-pairing";
import { RelayInvitationSchema } from "@zeros/protocol/relay/pairing";
import { askFullTerminal } from "./full-terminal";
import { callHostAdmin } from "./admin-channel";
import { normalizeCode } from "./cli";
import { runningDirectHosts } from "./direct-registration";
import { readPrivateFile, writePrivateFile } from "./private-file";
import { canonicalHostPath } from "./profile";
import { hostServiceLabel } from "./service-definition";
import { installedServices, serviceCommand } from "./service-inventory";

type Prompt = (question: string) => Promise<string>;
type IO = { out(line: string): void; err(line: string): void; prompt?: Prompt };
const chooseProfile = "Name one host with zeros host invite --profile <absolute-folder>.";
const directoryExpired = "This computer hasn't reached Zeros for too long. Reconnect it and try again.";
const lastChoice = "invite-choices.json";
const choices = z.strictObject({
  profileId: z.uuid(), repositories: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/)).min(1),
  capabilities: z.array(RemoteCapabilitySchema).min(1),
});

function onlyHost() {
  const profiles = new Map<string, string>();
  const add = (id: string, root?: string) => {
    if (!root || !isAbsolute(root) || resolve(root) !== root || !z.uuid().safeParse(id).success ||
        (profiles.has(id) && profiles.get(id) !== root)) throw Error();
    profiles.set(id, root);
  };
  const prefix = hostServiceLabel("");
  for (const service of installedServices(prefix))
    add(service.label.slice(prefix.length), serviceCommand(service, ["host"], ["--profile"])?.selector[1]);
  if (process.platform !== "win32") for (const live of runningDirectHosts()) add(live.profileId, live.profileRoot);
  if (profiles.size !== 1) throw Error();
  const [profileId, root] = profiles.entries().next().value!;
  return { profileId, root };
}

async function permissions(root: string, profileId: string, enrolled: boolean, ask: Prompt) {
  const result = await callHostAdmin(root, { op: "repositories.list" });
  if (!result.ok || !("repositories" in result)) return;
  const names = result.repositories.filter(r => !r.retired && r.state === "approved").map(r => r.repositoryId);
  if (!names.length) return;
  let last: z.infer<typeof choices> | undefined;
  try {
    const row = choices.parse(JSON.parse(readPrivateFile(root, lastChoice, 16384) ?? "null"));
    if (row.profileId === profileId && row.repositories.every(id => names.includes(id))) last = row;
  } catch { /* A suggestion is optional and never grants anything. */ }
  const choose = async (question: string, previous?: string[]) => {
    const value = (await ask(question + (previous ? " Last: " + previous.join(", ") + " (= to repeat)" : "") + " ")).trim();
    return value === "=" && previous ? previous : [...new Set(value.split(/[\s,]+/).filter(Boolean))];
  };
  const repositories = await choose("Which repositories? (" + names.join(", ") + ")", last?.repositories);
  if (!repositories.length || !repositories.every(id => names.includes(id))) return;
  const capabilities = await choose("What may this device do? (" + RemoteCapabilitySchema.options.join(", ") + ")", last?.capabilities);
  const parsed = choices.safeParse({ profileId, repositories, capabilities });
  if (!parsed.success || (capabilities.includes("run-agent") && (!capabilities.includes("read") ||
      (enrolled && (!capabilities.includes("edit") || !capabilities.includes("terminal")))))) return;
  return parsed.data;
}

export async function inviteMachine(requested: string | undefined, { out, err, prompt }: IO): Promise<number> {
  const fail = (message: string) => { err(message); return 1; };
  let target: { root: string; profileId?: string };
  try { target = requested ? { root: canonicalHostPath(requested) } : onlyHost(); }
  catch { return fail(chooseProfile); }
  const { root } = target;
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const terminal = prompt ? undefined : createInterface({ input: process.stdin, output: process.stderr });
  const ask = (signal: AbortSignal): Prompt => async question => {
    signal.throwIfAborted();
    if (!prompt) return terminal!.question(question, { signal });
    let cancel!: () => void;
    const ended = new Promise<never>((_, reject) => { cancel = () => reject(new Error()); });
    signal.addEventListener("abort", cancel, { once: true });
    try { return await Promise.race([ended, prompt(question)]); }
    finally { signal.removeEventListener("abort", cancel); }
  };
  terminal?.on("close", cancel);
  terminal?.on("SIGINT", cancel);
  process.once("SIGINT", cancel);
  let invitationId: string | undefined;
  const expiresAt = Date.now() + 600_000;
  const timer = setTimeout(cancel, 600_000);
  try {
    const state = await callHostAdmin(root, { op: "status" });
    if (!state.ok || !("status" in state) || !state.status.services.relay ||
        (target.profileId && state.status.profileId !== target.profileId)) return fail(chooseProfile);
    const { profileId, hostId, bootId } = state.status;
    const before = await callHostAdmin(root, { op: "enrollment.show" });
    if (!before.ok || !("enrollment" in before) || before.enrollment?.kind === null)
      return fail("This computer needs to reach Zeros before you can invite a device.");
    if (before.enrollment?.directoryExpired) return fail(directoryExpired);
    const issued = await callHostAdmin(root, { op: "relay.invite", mode: "pair" });
    if (!issued.ok || !("invitation" in issued)) return fail("The host could not issue an invitation.");
    const invitation = RelayInvitationSchema.parse(issued.invitation);
    if (invitation.mode !== "pair" || invitation.profileId !== profileId || invitation.hostId !== hostId) return fail(chooseProfile);
    invitationId = invitation.invitationId;
    stop.signal.throwIfAborted();
    out(JSON.stringify({ name: RemoteDeviceNameSchema.parse(hostname().slice(0, 64)), expiresAt, invitation }));
    while (!stop.signal.aborted) {
      const review = await callHostAdmin(root, { op: "relay.review", invitationId });
      if (!review.ok || !("offer" in review)) break;
      const offer = review.offer;
      if (!offer || offer.invitationId !== invitationId || offer.state !== "connected" || !offer.confirmed) {
        await sleep(500, undefined, { signal: stop.signal });
        continue;
      }
      const org = before.enrollment?.kind === "organization";
      err(`Pairing request from "${offer.name}".`);
      if (!org) err(REMOTE_READ_SCOPE_NOTICE);

      const watch = new AbortController();
      const signal = AbortSignal.any([watch.signal, stop.signal]);
      const monitor = async () => {
        while (!signal.aborted) {
          await sleep(500, undefined, { signal });
          const current = await callHostAdmin(root, { op: "relay.review", invitationId: offer.invitationId });
          if (signal.aborted) return;
          if (!current.ok || !("offer" in current)) return cancel();
          if (current.offer?.state !== "connected" || current.offer.pairingId !== offer.pairingId) return watch.abort();
        }
      };
      void monitor().catch(() => { if (!signal.aborted) cancel(); });
      let selected: z.infer<typeof choices> | undefined;
      let code: string;
      try {
        const question = ask(signal);
        selected = org ? undefined : await permissions(root, profileId, !!before.enrollment, question);
        if (!org && !selected) return fail("Pairing refused. Choose approved repositories and valid permissions.");
        code = normalizeCode(await question("Type the code from the Mac (Enter to refuse): "));
      } catch (error) {
        if (watch.signal.aborted) continue;
        throw error;
      } finally { watch.abort(); }
      if (stop.signal.aborted || code.length !== 6) break;
      const repositories: RemoteGrant["repositories"] = selected
        ? Object.fromEntries(selected.repositories.map(id => [id, selected.capabilities])) : {};
      const current = await callHostAdmin(root, { op: "status" });
      const after = await callHostAdmin(root, { op: "enrollment.show" });
      if (!current.ok || !("status" in current) || current.status.bootId !== bootId ||
          !after.ok || !("enrollment" in after) || before.enrollment?.machineId !== after.enrollment?.machineId ||
          before.enrollment?.kind !== after.enrollment?.kind || stop.signal.aborted) break;
      if (after.enrollment?.directoryExpired) return fail(directoryExpired);
      invitationId = undefined;
      const result = await callHostAdmin(root, {
        op: "relay.approve", pairingId: offer.pairingId, code, repositories,
        ...(org && { organizationMachine: before.enrollment!.machineId }),
      });
      if (!result.ok && result.reason === "not-confirmed") {
        invitationId = offer.invitationId;
        continue;
      }
      if (!result.ok && result.reason === "outdated-controller") return fail("Update Zeros on that Mac.");
      if (!result.ok || !("paired" in result)) return fail("Pairing refused. Check the code and try again.");
      if (selected) {
        try { writePrivateFile(root, lastChoice, JSON.stringify(selected), { exclusive: false }); }
        catch { err("Could not save the choices for next time."); }
      }
      err("Device approved.");
      await askFullTerminal({
        device: `"${offer.name}"`, capabilities: selected?.capabilities ?? [], enrolled: !!before.enrollment,
        ask: question => ask(stop.signal)(question).catch(() => null), out: err,
        allow: async () => (await callHostAdmin(root, { op: "grants.full-terminal", controllerId: result.paired.controllerId, allowed: true })).ok,
      });
      return 0;
    }
    return fail("Pairing cancelled or expired.");
  } catch {
    return fail(stop.signal.aborted ? "Pairing cancelled or expired." : "Check that the Relay host is online and try again.");
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", cancel);
    terminal?.close();
    if (invitationId) await callHostAdmin(root, { op: "relay.refuse", invitationId }).catch(() => {});
  }
}
