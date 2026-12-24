// `zeros connect zc-…` pairs this computer with a Cloud workspace from a chat; `zeros machine status|forget` shows and
// removes the pairing. Dev previews only (`--preview zd-<id>/<lease>`), like the rest of the CLI login.
//
// The pairing: redeem the code with this computer's machine key, which returns the app's approver key and its
// commitment to a nonce; send this computer's own nonce; wait for the app to reveal its nonce and check it against the
// commitment; then show a comparison code over the pairing, both keys and both nonces, and ask the person to check it
// against the Zeros app. The code is short, so this order matters: each side's code is fixed before the other side's
// random value is known, and a relay that substitutes a key matches the two codes with chance 2^-30. Only after the
// person types "yes" does this computer confirm, and only after the app confirmed too, with a signature over this
// computer's key and both nonces that this computer verifies itself, is the app's approver key pinned.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { homedir, hostname } from "node:os";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DevicePairingAboutSchema, DevicePairingDeviceViewSchema, deviceApproverProofMessage, devicePairingCommitmentMessage, deviceMachineProofMessage, devicePairingComparisonCode, normalizeDevicePairingCode,
} from "@zeros/protocol/device-commands";
import { CliLoginEnded, CliLoginPending, previewCalls, runCliAccount, type CliAccountDependencies, type VerifiedCliAccount } from "./cli-account";
import { APPROVER_USAGE, runDevApprover } from "./cli-dev-approver";
import { builtPlace, isPlace, wordsHere } from "./cli-place";
import { alwaysAllowed, alwaysAllowFile } from "./cli-device-approvals";
import { vaultRoot } from "./cli-vault";
import { alwaysAllowText, machineRuntime, removedInZeros, REMOVED_IN_ZEROS, serveMachineCommands, type ApprovalTerminal, type CommandAccount, type ServeDeps } from "./cli-device-commands";
import { shownText } from "../shared/machine-text";
import type { MachineIdentity } from "./cli-machine-pass";
import { keptServing, openPassAccount } from "./cli-pass-account";
import { MachineBusyError, openMachineStore, readMachineIdentity, type MachineRecord, type MachineSigner, type MachineStore } from "./cli-machine-store";
import { SealedKeyStoreError, type SealedKeyStoreDeps } from "./engine/host/sealed-key-store";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MACHINE_USAGE = wordsHere([
  "Usage: zeros connect zc-<code> [--name <name>]",
  "       zeros connect [--name <name>]   (serve commands on this paired computer; pairing with a code goes on to it)",
  "       zeros machine status",
  "       zeros machine forget [--local-only]",
  "       zeros machine always-allow off",
  ...APPROVER_USAGE,
  "Add --preview zd-<id>/<lease> for another preview than your last zeros login.",
].join("\n"));
const CONNECT_USAGE = wordsHere([
  "Usage: zeros connect                                             Run commands for your Cloud chats here. Asks for a code first if needed.",
  "       zeros connect zc-<code>                                   Pair this computer with a Cloud chat first.",
  "       zeros connect --cloud <workspace-id> --folder <folder>    Copy a Cloud workspace's files to this computer.",
  "       zeros connect <comparison-code> --profile <folder>        Approve a device for a host on this computer.",
  "Add --preview zd-<id>/<lease> for another preview than your last zeros login.",
].join("\n"));

/** The login's paired-machine access (cli-account.ts). */
export type MachineAccount = Pick<VerifiedCliAccount, "accountId" | "sessionId" | "deviceRequest">
  & Partial<Pick<VerifiedCliAccount, "deviceEvents" | "serverNow" | "base" | "approverRequest">>;
export type DeviceCliDeps = CliAccountDependencies & {
  /** Asks the person at this terminal; absent without one. */
  prompt?: (question: string) => Promise<string>;
  /** Platform storage of the Dev approver's key; tests pass a Linux user-file store. */
  approverStore?: SealedKeyStoreDeps;
  /** Opens the CLI login and runs `step` with it (cli-account.ts); tests pass a fake. */
  account?: (preview: string, step: (account: MachineAccount) => Promise<number>, signedOut?: () => Promise<number | null>) => Promise<number>;
  platform?: NodeJS.Platform;
  computerName?: () => string;
  pollMs?: number;
  /** Serving commands: the approval terminal, when to stop, and the runner and journal; tests pass fakes. */
  /** `terminal: null`: no terminal, as without a TTY. */
  serve?: Partial<Pick<ServeDeps, "stopped" | "interrupt" | "run" | "journal" | "sleep" | "clock" | "localNow" | "alwaysAllow">>
    & { terminal?: ApprovalTerminal | null };
};

const sha256 = (data: Uint8Array) => new Uint8Array(createHash("sha256").update(data).digest());
const keyId = (publicKey: string) => createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex");
/** Names shown verbatim from the server, with control and bidirectional characters made visible and nothing else changed. */
const shown = shownText;
const fingerprint = (publicKey: string) => keyId(publicKey).slice(0, 16).replace(/(.{4})(?!$)/g, "$1 ");

const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
/** An Ed25519 signature check over raw base64url key and signature; anything malformed fails. */
function verifies(publicKey: string, message: Uint8Array, signature: string): boolean {
  try {
    const raw = Buffer.from(publicKey, "base64url"), signed = Buffer.from(signature, "base64url");
    if (raw.length !== 32 || signed.length !== 64) return false;
    return verify(null, message, createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: "der", type: "spki" }), signed);
  } catch { return false; }
}

/** The computer's name as the pairing shows it, bounded and printable; the platform's name when it has none. */
export function machineName(raw: string, platform: "darwin" | "linux" | "win32"): string {
  const cleaned = [...raw.normalize("NFC")].filter(character => character.charCodeAt(0) >= 32 && character !== "\u007f").join("").trim().slice(0, 128).trim();
  return cleaned || { darwin: "Mac", linux: "Linux computer", win32: "Windows computer" }[platform];
}

function terminalPrompt(question: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return lines.question(question).finally(() => lines.close());
}

const REDEEM_REFUSED: Record<string, string> = {
  not_found: "This code isn't valid for this account. It may have expired, been replaced by a newer code or been cancelled. Ask for a new code in the Cloud chat.",
  pairing_used: "This code was already used. Ask for a new code in the Cloud chat.",
  machine_proof_invalid: "Zeros didn't accept this computer's machine key. Run zeros machine forget, then pair again with a new code.",
  machine_session_changed: "This computer's pairing belongs to another login. Run zeros machine status to see it.",
  rate_limited: "Too many pairing attempts. Wait a few minutes, then try again.",
  invalid_request: "That isn't a pairing code. Copy the zc- code from the Cloud chat.",
};

export async function runMachineCli(args: readonly string[], deps: DeviceCliDeps = {}): Promise<number> {
  const out = deps.out ?? console.log;
  const [command, ...rest] = args;
  const take = (flag: string) => {
    const index = rest.indexOf(flag);
    if (index < 0) return undefined;
    const value = rest[index + 1];
    rest.splice(index, 2);
    return value ?? "";
  };
  const has = (flag: string) => {
    const index = rest.indexOf(flag);
    if (index >= 0) rest.splice(index, 1);
    return index >= 0;
  };
  if (command === "connect" && rest.length === 1 && rest[0] === "--help") { out(CONNECT_USAGE); return 0; }
  const preview = take("--preview");
  if (preview === undefined) out("No preview yet. Run zeros login --preview zd-<id>/<lease> first.");
  if (!preview || !isPlace(preview)) { out(MACHINE_USAGE); return 2; }
  const lease = preview.replace("/", "-"), home = deps.home ?? homedir();
  const account = deps.account ?? ((value, step, signedOut) =>
    runCliAccount(["whoami", "--preview", value], deps, step, signedOut ? { signedOut } : {}));
  const open = () => {
    try { return openMachineStore(home, lease, deps.machineStore); } catch (error) {
      if (error instanceof MachineBusyError) { out(error.message); return null; }
      throw error;
    }
  };
  const ask = () => deps.prompt ?? (process.stdin.isTTY && process.stdout.isTTY ? terminalPrompt : undefined);
  /** Read without its lock and before any sign-in; a store that can't be read is serve's to explain. */
  const unpaired = async () => {
    const state = await readMachineIdentity(home, lease, deps.machineStore);
    return state.kind === "none" || state.kind === "ready" && !state.record.machineId;
  };
  /** Pairs this computer, then serves it. */
  const pairing = async (code: string, name: string | undefined, prompt: (question: string) => Promise<string>) => {
    if (!normalizeDevicePairingCode(code)) { out(REDEEM_REFUSED.invalid_request!); return 1; }
    const platform = deps.platform ?? process.platform;
    if (platform !== "darwin" && platform !== "linux" && platform !== "win32") { out("Pairing needs macOS, Linux or Windows."); return 1; }
    return account(preview, async login => {
      const store = open();
      if (!store) return 1;
      let refused: number;
      try { refused = await pair(login, store, lease, code, machineName(name ?? (deps.computerName ?? hostname)(), platform), platform, prompt, deps); }
      finally { store.release(); }
      // On the login that paired it: its phrase is asked once.
      return refused || serve(deps, preview, lease, name, open, (_preview, step) => step(login), out);
    });
  };
  try {
    // Without a code, a paired computer serves its commands.
    if (command === "connect" && (rest.length === 0 || rest.length === 2 && rest[0] === "--name")) {
      const name = take("--name");
      if (name === "") { out(MACHINE_USAGE); return 2; }
      const prompt = ask();
      if (prompt && await unpaired()) return await pairing((await prompt("Paste the code from your Cloud chat: ")).trim(), name, prompt);
      return await serve(deps, preview, lease, name, open, account, out);
    }
    if (command === "connect") {
      const name = take("--name");
      if (rest.length !== 1 || !normalizeDevicePairingCode(rest[0]!) || name === "") { out(MACHINE_USAGE); return 2; }
      const prompt = ask();
      if (!prompt) { out("Pairing needs a person at this terminal to compare codes. Run zeros connect in an interactive terminal."); return 2; }
      return await pairing(rest[0]!, name, prompt);
    }
    if (command === "machine" && rest[0] === "status" && rest.length === 1) {
      const store = open();
      if (!store) return 1;
      try {
        const state = await store.read();
        if (state.kind === "none") { out(`This computer isn't paired${builtPlace ? "" : " in this preview"}.`); return 0; }
        if (state.kind !== "ready") { out(state.message); return 1; }
        const { record } = state;
        out(record.machineId ? `Paired machine ${record.machineId}.` : "This computer has a machine key but no completed pairing.");
        out(`Machine key ${fingerprint(record.publicKey)}, sealed: ${store.storage() ?? "unknown"}. ${store.storage() ? store.protection[store.storage()!] : ""}`.trim());
        for (const approver of record.approvers)
          out(`Approves commands: Zeros app key ${fingerprint(approver.publicKey)}, pinned ${approver.pinnedAt} for workspace ${approver.workspaceId}.`);
        const always = alwaysAllowFile(store.root, lease, { platform: deps.platform ?? process.platform }).read(record.machineId);
        const allowed = alwaysAllowed(always, record);
        out(allowed.length ? `${alwaysAllowText(allowed.length)} Last changed ${always!.enabledAt}, from ${always!.via === "app" ? "the Zeros app" : "this terminal"}. zeros machine always-allow off turns it off.`
          : "Always allow is off: each command is approved here or in the Zeros app.");
        out("zeros logout keeps this pairing. The next zeros login moves it to the new login.");
        return 0;
      } finally { store.release(); }
    }
    // The Dev approver (cli-dev-approver.ts): the Zeros app's approver role for live checks, Dev previews only.
    if (command === "machine" && rest[0] === "approver") {
      const prompt = ask();
      return await account(preview, login => runDevApprover(rest.slice(1), preview, lease, login, { out, home,
        ...(prompt && { prompt }), ...(deps.approverStore && { approverStore: deps.approverStore }),
        ...(deps.computerName && { computerName: deps.computerName }), ...(deps.pollMs !== undefined && { pollMs: deps.pollMs }),
        ...(deps.wait && { wait: deps.wait }) }));
    }
    if (command === "machine" && rest[0] === "always-allow" && rest[1] === "off" && rest.length === 2) {
      // Needs no login, no network and not the machine's lock, so it works while zeros connect serves: turning it off
      // is always this computer's own choice, and serving reads the file again for each request.
      const { root, check } = vaultRoot(home);
      check();
      out(alwaysAllowFile(root, lease).disable() ? "Always allow is off. Each command is approved here or in the Zeros app again."
        : "Always allow was already off.");
      return 0;
    }
    if (command === "machine" && rest[0] === "forget") {
      rest.shift();
      const localOnly = has("--local-only");
      if (rest.length) { out(MACHINE_USAGE); return 2; }
      const forget = (store: MachineStore) => {
        alwaysAllowFile(store.root, lease).disable();
        out(store.forget() ? "Removed this computer's machine key and pairing record." : `This computer had no machine identity${builtPlace ? "" : " in this preview"}.`);
        return 0;
      };
      const local = async () => {
        const store = open();
        if (!store) return 1;
        try {
          const state = await store.read();
          if (state.kind === "ready" && state.record.machineId && !localOnly) return null;
          if (localOnly && state.kind === "ready" && state.record.machineId)
            out("The pairing still shows in Zeros until you remove it there, under the account's machines.");
          return forget(store);
        } finally { store.release(); }
      };
      const done = await local();
      if (done !== null) return done;
      // Revoke first: a computer that forgot its key could never remove its pairing in Zeros again.
      return await account(preview, async login => {
        const store = open();
        if (!store) return 1;
        try {
          const state = await store.read();
          if (state.kind === "ready" && state.record.machineId) {
            const reply = await login.deviceRequest("DELETE", `/v1/cloud-v2/machines/${state.record.machineId}`);
            if (reply.status !== 204 && reply.status !== 404) {
              out("Zeros didn't confirm removing this computer's pairing, so nothing was removed here. Retry, or use --local-only.");
              return 1;
            }
            out("Removed this computer's pairing in Zeros.");
          }
          return forget(store);
        } finally { store.release(); }
      });
    }
  } catch (error) {
    out(error instanceof SealedKeyStoreError ? error.message : `The machine command failed. Check ${builtPlace ? "your connection" : "the preview"} and retry.`);
    return 1;
  }
  out(MACHINE_USAGE);
  return 2;
}

/** The raw-key terminal approvals are typed at; restores the terminal on close. */
function rawTerminal(): ApprovalTerminal {
  return {
    write: text => { process.stdout.write(text); },
    keys(listener) {
      // A closed terminal window fails every later read and write; serving still ends in order.
      for (const stream of [process.stdin, process.stdout]) stream.on("error", () => {});
      process.stdin.setRawMode(true); process.stdin.setEncoding("utf8"); process.stdin.resume();
      process.stdin.on("data", listener);
      return () => { process.stdin.off("data", listener); process.stdin.setRawMode(false); process.stdin.pause(); };
    },
  };
}

/** `zeros connect --preview …` on a paired computer: serve its commands in the foreground until Ctrl-C. */
async function serve(deps: DeviceCliDeps, preview: string, lease: string, name: string | undefined, open: () => MachineStore | null,
  account: NonNullable<DeviceCliDeps["account"]>, out: (line: string) => void): Promise<number> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") { out("Serving commands needs macOS, Linux or Windows."); return 1; }
  // Without a terminal, only an approver (the Zeros app) and Always allow decide; serving says which at its start.
  const terminal = deps.serve?.terminal === null ? undefined : deps.serve?.terminal ?? (process.stdin.isTTY && process.stdout.isTTY ? rawTerminal() : undefined);
  const now = deps.now ?? Date.now;
  /** `login`: absent when no CLI login is left here. Null: this computer isn't paired, so only a new login helps. */
  const served = async (login?: MachineAccount): Promise<number | null> => {
    const store = open();
    if (!store) return 1;
    try {
      const state = await store.read();
      if (state.kind === "none" || state.kind === "ready" && !state.record.machineId) {
        if (!login) return null;
        out(`This computer isn't paired${builtPlace ? "" : " in this preview"}. Pair it from a Cloud chat with zeros connect zc-<code> first.`);
        return 1;
      }
      if (state.kind !== "ready") { out(state.message); return 1; }
      const identity: MachineIdentity = state;
      if (login && identity.record.boundSessionId !== login.sessionId) {
        const moved = await rebind(login, identity, out);
        if (moved === "gone") { out(REMOVED_IN_ZEROS); return 1; }
        if (moved !== "moved") return 1;
        store.save(identity.record);
      }
      const calls = previewCalls(preview, deps);
      if (login && !login.deviceEvents || !calls) { out("This CLI can't serve commands. Update Zeros and retry."); return 1; }
      const passes = (skew = 0) => openPassAccount(calls, identity, out, now, skew);
      let serving: CommandAccount;
      if (login) {
        const signedIn = { ...(login as CommandAccount), serverNow: () => login.serverNow?.() ?? now() };
        serving = keptServing(signedIn, () => passes(signedIn.serverNow() - now()));
      } else try { serving = await passes(); } catch (error) {
        if (!(error instanceof CliLoginEnded || error instanceof CliLoginPending)) throw error;
        out(error.message);
        return 1;
      }
      let interrupt!: () => void;
      const stopped = deps.serve?.stopped ?? new Promise<void>(resolve => { interrupt = resolve; });
      const stop = deps.serve?.interrupt ?? (() => interrupt());
      const onSignal = () => stop();
      process.once("SIGINT", onSignal); process.once("SIGTERM", onSignal); process.once("SIGHUP", onSignal);
      try {
        return await serveMachineCommands(serving, identity, { out, ...(terminal ? { terminal } : {}), platform, vault: store.root, lease,
          stopped, interrupt: stop, saveRecord: record => store.save(record),
          ...(name === undefined ? { name: machineName((deps.computerName ?? hostname)(), platform) } : { name: machineName(name, platform) }),
          ...(deps.serve?.run ? { run: deps.serve.run } : {}), ...(deps.serve?.journal ? { journal: deps.serve.journal } : {}),
          ...(deps.serve?.sleep ? { sleep: deps.serve.sleep } : {}), ...(deps.serve?.clock ? { clock: deps.serve.clock } : {}),
          ...(deps.serve?.localNow ? { localNow: deps.serve.localNow } : {}), ...(deps.serve?.alwaysAllow ? { alwaysAllow: deps.serve.alwaysAllow } : {}) });
      } finally { process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal); process.off("SIGHUP", onSignal); }
    } finally { store.release(); }
  };
  return account(preview, async login => await served(login) ?? 1, () => served());
}

async function pair(login: MachineAccount, store: MachineStore, lease: string, typed: string, name: string, platform: "darwin" | "linux" | "win32",
  prompt: (question: string) => Promise<string>, deps: DeviceCliDeps): Promise<number> {
  const out = deps.out ?? console.log, wait = deps.wait ?? sleep, pollMs = deps.pollMs ?? 2_000;
  const { shell, label } = machineRuntime[platform];
  const state = await store.read();
  if (state.kind === "damaged" || state.kind === "retry") { out(state.message); return 1; }
  let identity: { record: MachineRecord; signer: MachineSigner };
  if (state.kind === "none") {
    const created = await store.create();
    out(`Created a machine key for this computer. ${created.storage === "user-file" ? store.protection["user-file"] : ""}`.trim());
    identity = created;
  } else identity = state;
  // A paired computer signed in again: move its pairing to this login first, with a proof naming the login it leaves.
  if (identity.record.machineId && identity.record.boundSessionId !== login.sessionId) {
    const moved = await rebind(login, identity, out);
    if (moved === "gone") {
      out("This computer's pairing was removed in Zeros. Pairing it again as a new machine.");
      store.forget();
      identity = await store.create();
    } else if (moved !== "moved") return 1;
    else store.save(identity.record);
  }
  const code = normalizeDevicePairingCode(typed)!;
  const redeem = () => {
    const requestId = crypto.randomUUID(), machineKey = identity.signer.publicKey, machineId = identity.record.machineId;
    const signature = identity.signer.sign(deviceMachineProofMessage({ action: "redeem", userId: login.accountId, sessionId: login.sessionId,
      code, requestId, machineKey, name, platform, shell, hardwareHash: null, machineId }));
    return login.deviceRequest("POST", "/v1/cloud-v2/device-pairings/redeem",
      { code: typed, requestId, machineKey, name, platform, shell, hardwareHash: null, machineId, signature });
  };
  let redeemed = await redeem();
  // A paired computer whose pairing was removed in Zeros gets the same 404 as a bad code: check which, and pair the
  // computer again as a new machine with the same, still unused, code.
  if (redeemed.status === 404 && identity.record.machineId && await removedInZeros(login, identity.record.machineId)) {
    out("This computer's pairing was removed in Zeros. Pairing it again as a new machine.");
    store.forget();
    identity = await store.create();
    redeemed = await redeem();
  }
  if (redeemed.status !== 200) {
    out(REDEEM_REFUSED[redeemed.code ?? ""] ?? (redeemed.status === 429 ? REDEEM_REFUSED.rate_limited! : "Zeros couldn't check this code. Retry shortly."));
    return 1;
  }
  const machineId = identity.record.machineId;
  const first = DevicePairingDeviceViewSchema.safeParse(redeemed.data);
  if (!first.success) { out("Zeros sent an unexpected pairing reply. Nothing was paired."); return 1; }
  const view = first.data, { pairingId, approverKey, approverCommitment } = view, machineKey = identity.signer.publicKey;
  const path = `/v1/cloud-v2/device-pairings/${pairingId}`;
  const cancel = async () => { await login.deviceRequest("DELETE", path).catch(() => undefined); };
  // Commit-reveal: this computer holds the app's commitment before its own nonce leaves it, and the app reveals its
  // nonce only after this one is in. Neither side's code can then be chosen after the other's random value is known.
  if (view.machineNonce !== null || view.approverNonce !== null) { await cancel(); out("Zeros sent an unexpected pairing reply. Nothing was paired."); return 1; }
  const machineNonce = randomBytes(32).toString("base64url");
  const sent = await login.deviceRequest("POST", `${path}/nonce`, { nonce: machineNonce });
  if (sent.status !== 200) {
    // A lost reply may still have set it; only this computer's own nonce counts.
    const again = await login.deviceRequest("GET", path);
    const read = again.status === 200 ? DevicePairingDeviceViewSchema.safeParse(again.data) : undefined;
    if (!read?.success || read.data.machineNonce !== machineNonce) { await cancel(); out(confirmRefused(sent.code)); return 1; }
  }
  out(`Pair "${shown(name)}" on ${label} with the Cloud workspace "${shown(view.workspace.name)}"?`);
  out("Waiting for the Zeros app to show its code for this pairing…");
  const unchanged = (current: typeof view) => current.pairingId === pairingId && current.approverKey === approverKey && current.chatId === view.chatId
    && current.approverCommitment === approverCommitment && current.machineNonce === machineNonce && current.workspace.id === view.workspace.id;
  const deadline = Date.parse(view.expiresAt);
  /** Reads the pairing until `done` holds; null after it ended, changed or expired, having said why. */
  const until = async (done: (current: typeof view) => boolean, waiting: string) => {
    for (;;) {
      const read = await login.deviceRequest("GET", path);
      const current = read.status === 200 ? DevicePairingDeviceViewSchema.safeParse(read.data) : undefined;
      if (current?.success && !unchanged(current.data)) { await cancel(); out("The pairing changed while it waited. Nothing was paired."); return null; }
      if (current?.success && done(current.data)) return current.data;
      if (current?.success && (current.data.state === "cancelled" || current.data.state === "expired") || read.status === 404) {
        out(current?.success && current.data.state === "expired" ? `The code expired before ${waiting}. Ask for a new code.`
          : "The pairing was cancelled. Nothing was paired.");
        return null;
      }
      if (Date.now() > deadline + 5_000) { await cancel(); out(`The code expired before ${waiting}. Ask for a new code.`); return null; }
      await wait(read.retryAfter ?? pollMs);
    }
  };
  const revealed = await until(current => current.approverNonce !== null, "the app showed its code");
  if (!revealed) return 1;
  const approverNonce = revealed.approverNonce!;
  if (createHash("sha256").update(devicePairingCommitmentMessage(approverKey, approverNonce)).digest("hex") !== approverCommitment) {
    await cancel();
    out("The app's nonce doesn't match what it committed to, so this pairing was cancelled. Ask for a new code.");
    return 1;
  }
  const comparison = devicePairingComparisonCode({ sha256 }, { pairingId, approverKey, machineKey, approverNonce, machineNonce });
  out(`Comparison code: ${comparison}`);
  out("The Zeros app shows a code for this pairing. Pair only if it is the same code, and you asked for it.");
  const about = await login.deviceRequest("GET", `${path}/about`).catch(() => undefined);
  const named = about?.status === 200 ? DevicePairingAboutSchema.safeParse(about.data).data : undefined;
  if (named) out(`Account:       ${shown(named.account)}\nOrganization:  ${shown(named.organization)}`);
  out(`Workspace:     ${shown(view.workspace.name)}`);
  // Always allow never comes with a pairing: only this workspace's own, from an earlier one, counts.
  const always = alwaysAllowed(alwaysAllowFile(store.root, lease, { platform }).read(machineId), identity.record).some(entry => entry.workspaceId === view.workspace.id);
  out("After you say yes, agents in this workspace can ask to run commands here. "
    + (always ? "Always allow is on for it, so they run without asking." : "You approve each one."));
  let answer: string;
  try { answer = (await prompt("Type yes if the codes match: ")).trim(); } catch { answer = ""; }
  if (answer !== "yes") { await cancel(); out("Pairing cancelled. Nothing was paired."); return 1; }
  const confirm = await login.deviceRequest("POST", `${path}/confirm`, {
    signature: identity.signer.sign(deviceMachineProofMessage({ action: "confirm", userId: login.accountId, pairingId,
      sessionId: login.sessionId, approverKey, approverNonce, machineNonce })) });
  if (confirm.status !== 200) { out(confirmRefused(confirm.code)); return 1; }
  out("Confirmed on this computer. Waiting for the Zeros app to confirm the same code…");
  const done = await until(current => current.approverNonce === approverNonce && current.state === "confirmed", "the app confirmed");
  if (!done) return 1;
  const { appSignature, machineId: paired } = done;
  // Pin only what this computer verified itself: the app's signature over this computer's key and both nonces, under the
  // key it compared, rebuilt here from the fields this computer holds.
  if (!appSignature || !paired || !UUID.test(paired) || (machineId && paired !== machineId) || !verifies(approverKey, deviceApproverProofMessage({
    action: "confirm", userId: login.accountId, pairingId, workspaceId: view.workspace.id, chatId: view.chatId, machineKey, approverNonce,
    machineNonce }), appSignature)) {
    out("The app's confirmation didn't verify, so this computer pinned nothing. Ask for a new code and pair again.");
    return 1;
  }
  // One app has one key for all its workspaces, so one entry each: a full list never drops another app that may still answer.
  const approvers = identity.record.approvers.filter(entry => entry.keyId !== keyId(approverKey));
  identity.record = { ...identity.record, machineId: paired, boundSessionId: login.sessionId,
    approvers: [...approvers, { keyId: keyId(approverKey), publicKey: approverKey, pairingId, workspaceId: view.workspace.id,
      pinnedAt: new Date().toISOString() }].slice(-32) };
  store.save(identity.record);
  out(`Paired with "${shown(view.workspace.name)}". zeros logout keeps this pairing; zeros machine forget removes it.`);
  return 0;
}

function confirmRefused(code: string | undefined): string {
  if (code === "pairing_expired") return "The code expired. Ask for a new code.";
  if (code === "pairing_cancelled") return "The pairing was cancelled in the Zeros app. Nothing was paired.";
  if (code === "machine_session_changed") return "Sign in on this computer again, then ask for a new code.";
  return "Zeros didn't accept this computer's confirmation. Ask for a new code and pair again.";
}

async function rebind(login: MachineAccount, identity: { record: MachineRecord; signer: MachineSigner }, out: (line: string) => void):
  Promise<"moved" | "gone" | "refused"> {
  const { machineId, boundSessionId: from } = identity.record;
  if (!machineId || !from) return "refused";
  const requestId = crypto.randomUUID();
  const reply = await login.deviceRequest("POST", `/v1/cloud-v2/machines/${machineId}/session`, { requestId, from,
    signature: identity.signer.sign(deviceMachineProofMessage({ action: "session", userId: login.accountId, machineId, from,
      sessionId: login.sessionId, requestId })) });
  if (reply.status === 200) {
    identity.record = { ...identity.record, boundSessionId: login.sessionId };
    out("Moved this computer's pairing to the current login.");
    return "moved";
  }
  if (reply.status === 404) return "gone";
  out(reply.status === 403 || reply.code === "machine_session_changed"
    ? "Zeros has this computer's pairing under another login or key than the one recorded here. Run zeros machine forget, then pair again."
    : "Zeros couldn't move this computer's pairing to the current login. Retry shortly.");
  return "refused";
}
