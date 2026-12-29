import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { RemoteCapabilitySchema, type RemoteGrant } from "@zeros/protocol/remote-host";
import { RemoteDeviceNameSchema, REMOTE_READ_SCOPE_NOTICE } from "@zeros/protocol/remote-pairing";
import { RelayInvitationSchema } from "@zeros/protocol/relay/pairing";
import { enrolledName } from "./enrolled-name";
import { REMOVAL_NOTICE } from "./named-room";
import { SERVICE_EXIT } from "./service-exit";
import { readServiceMarker, SERVICE_MARKER_FILE } from "./service-marker";
import { inspectWindowsFile } from "./windows-profile";
import { askFullTerminal } from "./full-terminal";
import { callHostAdmin } from "./admin-channel";
import { normalizeCode } from "./cli";
import { MAC_REFUSALS } from "../../../shared/mac-access";
import { macAdminRoot, refusedMacHost, runningDirectHosts, runningMacHosts } from "./direct-registration";
import { readPrivateFile, writePrivateFile } from "./private-file";
import { canonicalHostPath } from "./profile";
import { hostServiceLabel } from "./service-definition";
import { installedServices, serviceCommand } from "./service-inventory";

type Prompt = (question: string) => Promise<string>;
type IO = {
  out(line: string): void; err(line: string): void; prompt?: Prompt;
  /** For one's own device on one's own computer: every repository, now and later, with every permission. Nothing of that is asked. */
  everything?: boolean;
  /** What its owner calls this computer. Otherwise its name in Zeros, or the system's. */
  name?: string;
  called?: typeof enrolledName;
};
export const RELAY_INVITE_USAGE = "Expected host invite [--app | --profile <folder>] or host invite --reentry --profile <folder>";
const chooseProfile = "Choose the Zeros app with zeros host invite --app or a separate host with zeros host invite --profile <absolute-folder>.";
const directoryExpired = "This computer hasn't reached Zeros for too long. Reconnect it and try again.";
/** Nobody came in time, or whoever waited here stopped it. */
export const PAIRING_ENDED = "Pairing cancelled or expired.";
/** A host that has only just started has its first answer from Zeros a few seconds later. */
const FIRST_ANSWER_MS = 15_000, SAY_SO_MS = 2_000;
const lastChoice = "invite-choices.json";
const choices = z.strictObject({
  profileId: z.uuid(), repositories: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/)).min(1),
  capabilities: z.array(RemoteCapabilitySchema).min(1),
});

type App = ReturnType<typeof runningMacHosts>[number];
type Target = { root: string; profileId?: string; app?: App };
class NotReachable extends Error {}

function onlyHost(appOnly: boolean): Target {
  const apps = runningMacHosts(), refused = refusedMacHost();
  if (appOnly && !apps.length && refused) throw new NotReachable(MAC_REFUSALS[refused]);
  if (apps.length > 1 || (appOnly && !apps.length)) throw Error();
  const app = apps[0];
  if (appOnly && app) return { root: macAdminRoot(app.profileRoot), app };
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
  if (app && !profiles.size) return { root: macAdminRoot(app.profileRoot), app };
  if (!profiles.size && refused) throw new NotReachable(MAC_REFUSALS[refused]);
  if (app || profiles.size !== 1) throw Error();
  const [profileId, root] = profiles.entries().next().value!;
  return { profileId, root };
}

/** The app only just switched on isn't reachable for its first seconds. Any other reason, or none, ends the wait. */
async function reachableApp(waiting: () => void) {
  for (const from = performance.now(); refusedMacHost() === "other" && !runningMacHosts().length;) {
    const waited = performance.now() - from;
    if (waited >= FIRST_ANSWER_MS) return;
    if (waited >= SAY_SO_MS) {
      waiting();
      waiting = () => {};
    }
    await sleep(500);
  }
}

async function permissions(root: string, profileId: string, enrolled: boolean, ask: Prompt, everything = false) {
  const result = await callHostAdmin(root, { op: "repositories.list" });
  if (!result.ok || !("repositories" in result)) return;
  const names = result.repositories.filter(r => !r.retired && r.state === "approved").map(r => r.repositoryId);
  if (!names.length) return;
  if (everything) return { profileId, repositories: names, capabilities: [...RemoteCapabilitySchema.options] };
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

async function inviteTarget({ root, profileId, app }: Target) {
  if (app) {
    const live = runningMacHosts().find(row => row.profileRoot === app.profileRoot);
    if (live?.writerBootId !== app.writerBootId || live.profileId !== app.profileId || live.hostId !== app.hostId) return;
    return { profileId: app.profileId, hostId: app.hostId, bootId: app.writerBootId };
  }
  const state = await callHostAdmin(root, { op: "status" });
  if (state.ok && "status" in state && state.status.services.relay && (!profileId || state.status.profileId === profileId))
    return state.status;
}

/** The supervisor writes the stop reason just after the host closes its admin socket. */
async function removedWhileWaiting(root: string, profileId: string, since: number, signal: AbortSignal) {
  const waiting = AbortSignal.any([signal, AbortSignal.timeout(3_000)]), file = join(root, SERVICE_MARKER_FILE);
  while (!waiting.aborted) {
    if (existsSync(file)) {
      const windowsStorage = process.platform === "win32" ? await inspectWindowsFile(root, file, waiting) : undefined;
      const marker = readServiceMarker(root, profileId, windowsStorage ? { windowsStorage } : {});
      if (marker && Date.parse(marker.at) > since) return marker.code === SERVICE_EXIT.ended;
    }
    await sleep(100, undefined, { signal: waiting });
  }
  return false;
}

async function enrollment(root: string, signal: AbortSignal, waiting?: () => void) {
  for (const from = performance.now();;) {
    const result = await callHostAdmin(root, { op: "enrollment.show" });
    if (!result.ok || !("enrollment" in result)) return undefined;
    if (result.enrollment?.kind !== null) return result.enrollment;
    const waited = performance.now() - from;
    if (!waiting || waited >= FIRST_ANSWER_MS) return undefined;
    if (waited >= SAY_SO_MS) {
      waiting();
      waiting = () => {};
    }
    await sleep(500, undefined, { signal });
  }
}

/** The device names itself to Zeros right after it was approved, and the next list has it. */
const NAMED_MS = 10_000;
async function offersFullTerminal(root: string, controllerId: string, signal: AbortSignal): Promise<boolean> {
  for (const from = performance.now(); performance.now() - from < NAMED_MS; await sleep(500, undefined, { signal })) {
    const result = await callHostAdmin(root, { op: "grants.list" });
    const grant = result.ok && "grants" in result ? result.grants.find(row => row.controllerId === controllerId) : undefined;
    if (!grant) return false;
    if (grant.offersFullTerminal !== undefined) return grant.offersFullTerminal;
  }
  return false;
}

/** `yes`: a device that asked through Zeros first asks its person whether this computer says "Connected." Then the wait lasts until the end. */
async function allPersonalProjects(root: string, controllerId: string, signal: AbortSignal, yes?: () => void): Promise<boolean> {
  for (const from = performance.now(); yes !== undefined || performance.now() - from < NAMED_MS; await sleep(500, undefined, { signal })) {
    if (yes && performance.now() - from >= SAY_SO_MS) {
      yes();
      yes = () => {};
    }
    const view = await callHostAdmin(root, { op: "devices.projects", controllerId });
    if (!view.ok || !("projects" in view)) continue;
    const choice = { capabilities: [...RemoteCapabilitySchema.options], preview: view.projects.preview };
    if ((await callHostAdmin(root, { op: "devices.projects", controllerId, choice })).ok) return true;
  }
  return false;
}

export async function inviteMachine(args: readonly string[], { out, err, prompt, everything, name, called = enrolledName }: IO): Promise<number> {
  const appOnly = args.length === 1 && args[0] === "--app";
  const requested = args.length === 2 && args[0] === "--profile" && args[1] && isAbsolute(args[1]) ? args[1] : undefined;
  if ((args.length && !requested && !appOnly) || (!prompt && (!process.stdin.isTTY || !process.stdout.isTTY))) {
    err(RELAY_INVITE_USAGE);
    return 2;
  }
  const fail = (message: string) => { err(message); return 1; };
  const waiting = () => err("Waiting for Zeros…");
  let target: Target;
  try {
    if (appOnly) await reachableApp(waiting);
    target = requested ? { root: canonicalHostPath(requested) } : onlyHost(appOnly);
  } catch (error) { return fail(error instanceof NotReachable ? error.message : chooseProfile); }
  const { root, app } = target;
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
  /** The invitations to end when nobody used them. */
  const open = new Set<string>();
  const expiresAt = Date.now() + 600_000;
  const timer = setTimeout(cancel, 600_000);
  try {
    const state = await inviteTarget(target);
    if (!state) return fail(chooseProfile);
    const { profileId, hostId, bootId } = state;
    if (!everything) err(app ? "Using the Zeros app on this Mac." : `Using the separate host ${profileId}.`);
    const before = app ? null : await enrollment(root, stop.signal, waiting);
    if (before === undefined) return fail("This computer needs to reach Zeros before you can invite a device.");
    if (before?.directoryExpired) return fail(directoryExpired);
    const shown = name ?? (before ? await called(before.machineId) : undefined) ?? hostname();
    const issued = await callHostAdmin(root, { op: "relay.invite", mode: "pair" });
    if (!issued.ok || !("invitation" in issued)) return fail("The host could not issue an invitation.");
    const invitation = RelayInvitationSchema.parse(issued.invitation);
    if (invitation.mode !== "pair" || invitation.profileId !== profileId || invitation.hostId !== hostId) return fail(chooseProfile);
    const line = invitation.invitationId;
    open.add(line);
    stop.signal.throwIfAborted();
    const waitingSince = Date.now();
    out(JSON.stringify({ name: RemoteDeviceNameSchema.parse(shown.slice(0, 64)), expiresAt, invitation }));
    // A device of this computer's owner can also ask through Zeros, beside the line, until one of them is in.
    let listens = !!everything && before?.kind === "personal";
    while (!stop.signal.aborted) {
      if (listens) {
        // A service that is still an earlier version closes the connection at a question it doesn't know.
        const heard = await callHostAdmin(root, { op: "relay.listen" }).catch(() => null);
        listens = !!heard?.ok && "adding" in heard;
        if (heard?.ok && "adding" in heard && heard.adding.state === "asked") open.add(heard.adding.invitationId);
      }
      let review;
      try { review = await callHostAdmin(root, { op: "relay.review", invitationId: line }); }
      catch (error) {
        if (app || !await removedWhileWaiting(root, profileId, waitingSince, stop.signal)) throw error;
        err(REMOVAL_NOTICE);
        return everything ? SERVICE_EXIT.ended : 1;
      }
      if (!review.ok || !("offer" in review)) break;
      const offer = review.offer;
      if (!offer || !open.has(offer.invitationId) || offer.state !== "connected" || !offer.confirmed) {
        await sleep(500, undefined, { signal: stop.signal });
        continue;
      }
      const org = before?.kind === "organization";
      err(`Pairing request from "${offer.name}", ${new Date().toTimeString().slice(0, 5)}.`);
      if (!org && !app) err(everything ? "It may use every repository Zeros has on this computer, also those you add later." : REMOTE_READ_SCOPE_NOTICE);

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
        selected = org || app ? undefined : await permissions(root, profileId, !!before, question, everything);
        if (!org && !app && !selected) return fail("Pairing refused. Choose approved repositories and valid permissions.");
        code = normalizeCode(await question("Type the code from the Mac (Enter to refuse): "));
      } catch (error) {
        if (watch.signal.aborted) continue;
        throw error;
      } finally { watch.abort(); }
      if (stop.signal.aborted || code.length !== 6) break;
      const repositories: RemoteGrant["repositories"] = selected
        ? Object.fromEntries(selected.repositories.map(id => [id, selected.capabilities])) : {};
      const current = await inviteTarget(target);
      const after = app ? null : await enrollment(root, stop.signal);
      if (after === undefined || current?.bootId !== bootId || before?.machineId !== after?.machineId ||
          before?.kind !== after?.kind || stop.signal.aborted) break;
      if (after?.directoryExpired) return fail(directoryExpired);
      open.delete(offer.invitationId);
      const result = await callHostAdmin(root, {
        op: "relay.approve", pairingId: offer.pairingId, code, repositories,
        ...(org && { organizationMachine: before!.machineId }),
      });
      if (!result.ok && result.reason === "not-confirmed") {
        open.add(offer.invitationId);
        continue;
      }
      if (!result.ok && result.reason === "outdated-controller") return fail("Update Zeros on that Mac.");
      if (!result.ok || !("paired" in result)) return fail("Pairing refused. Check the code and try again.");
      if (selected && !everything) {
        try { writePrivateFile(root, lastChoice, JSON.stringify(selected), { exclusive: false }); }
        catch { err("Could not save the choices for next time."); }
      }
      err(everything ? "Connected." : "Device approved.");
      if (app) return 0;
      // As long again for what is asked now, here and on the Mac.
      timer.refresh();
      const { controllerId } = result.paired;
      await askFullTerminal({
        device: `"${offer.name}"`, enrolled: !!before,
        // On an organization's computer nothing was chosen here: its list of people says who this is, and what they may do.
        // The device is approved by now, so an end of the wait only leaves the question out.
        capabilities: selected?.capabilities ?? (org && await offersFullTerminal(root, controllerId, stop.signal).catch(() => false) ? ["terminal"] : []),
        ask: question => ask(stop.signal)(question).catch(() => null), out: err,
        allow: async () => (await callHostAdmin(root, { op: "grants.full-terminal", controllerId, allowed: true })).ok,
      });
      if (!everything || org) return 0;
      const throughZeros = offer.invitationId !== line;
      if (await allPersonalProjects(root, controllerId, stop.signal, throughZeros ? () => err("Now press Yes on your Mac.") : undefined).catch(() => false)) return 0;
      if (throughZeros) {
        // Otherwise setup would find a device here the next time, and be done.
        await callHostAdmin(root, { op: "grants.revoke", controllerId }).catch(() => {});
        return fail("Your Mac didn't say Yes, so it isn't connected.");
      }
      err(`For repositories you add later, run zeros host devices projects ${controllerId} --all-personal --profile ${root}`);
      return 0;
    }
    return fail(PAIRING_ENDED);
  } catch {
    return fail(stop.signal.aborted ? PAIRING_ENDED : "Check that the Relay host is online and try again.");
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", cancel);
    terminal?.close();
    for (const invitationId of open) await callHostAdmin(root, { op: "relay.refuse", invitationId }).catch(() => {});
  }
}
