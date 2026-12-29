// The worker runtime: the cloud worker bundle with the agents' binaries, kept
// in object storage by its sha256. Like Conductor's runtime, a VM downloads the
// version the control plane names, caches it by that sha256 and runs it, so
// shipping a new worker never needs an image rebuild. Cloud Computer builds
// cache the current runtime in the org snapshot, so a new workspace rarely
// downloads anything.
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { createPublicKey } from "node:crypto";
import { cloudStorageClient, presignCloudStorage, type CloudStorage, type StaticCloudStorage } from "./storage-credentials.js";

const SHA256 = /^[0-9a-f]{64}$/;
const URL_TTL_SECONDS = 15 * 60;
const RUNTIMES = "/opt/zeros/runtime";
/** The stable path the unit, PATH and the worker's own wrappers use. */
const CURRENT = "/opt/zeros/worker";
// Node's compiled code for the current runtime only. It is cleared before a
// restart onto another runtime: Node never recreates a removed directory at
// exit, so the old worker cannot write its entries back.
const COMPILE_CACHE = "/home/user/.cache/zeros/node-compile-cache";

export type CloudV2RuntimeStore = StaticCloudStorage;
/** The pinned runtime. `url` presigns it, or another published runtime by its sha256. */
export type CloudV2Runtime = { sha256: string; url(sha256?: string): Promise<string> };

export const cloudV2RuntimeKey = (sha256: string, previewScope?: string) =>
  `cloud-v2/runtime/${previewScope ? `${previewScope}/` : ""}${sha256}.tar.gz`;

export function cloudV2Runtime(sha256: string, store: CloudStorage, previewScope?: string): CloudV2Runtime {
  if (!SHA256.test(sha256)) throw new Error("Invalid runtime sha256");
  const client = cloudStorageClient(store);
  return {
    sha256,
    url: async (target = sha256) => {
      if (!SHA256.test(target)) throw new Error("Invalid runtime sha256");
      return presignCloudStorage(client, new GetObjectCommand({ Bucket: store.bucket, Key: cloudV2RuntimeKey(target, previewScope) }), URL_TTL_SECONDS, store);
    },
  };
}

export const WORKER_UNIT = `[Unit]
Description=Zeros cloud workspace worker
After=network-online.target
Wants=network-online.target
# A worker that keeps exiting stays down after five starts in five minutes, as
# in Conductor. Token delivery and activation reset the count before they start it.
StartLimitIntervalSec=300
StartLimitBurst=5
# The control plane writes the credential after boot and then starts the unit.
ConditionPathExists=/home/user/.config/zeros/worker-token
ConditionPathExists=/opt/zeros/worker-auth.json

[Service]
Type=simple
User=user
WorkingDirectory=/home/user
EnvironmentFile=-/home/user/.config/zeros/worker.env
EnvironmentFile=-/opt/zeros/worker-runtime.env
Environment=PATH=${CURRENT}/bin:/usr/local/bin:/usr/bin:/bin
# Compiled code persists on the VM disk, so a resumed worker skips most parsing.
Environment=NODE_COMPILE_CACHE=${COMPILE_CACHE}
ExecStart=/usr/bin/env node ${CURRENT}/worker.mjs
Restart=always
RestartSec=2
OOMPolicy=continue

[Install]
WantedBy=multi-user.target
`;
// Agents' login shells use the same git and gh wrappers as the service.
const PROFILE = `export PATH="${CURRENT}/bin:$PATH"\n`;

export const WATCHDOG_SERVICE_PATH = "/etc/systemd/system/zeros-worker-watchdog.service";
export const WATCHDOG_TIMER_PATH = "/etc/systemd/system/zeros-worker-watchdog.timer";
const WATCHDOG_STATE = "/run/zeros-worker-watchdog";
/** Restarts a worker whose event loop stopped (apps/cloud-worker/src/heartbeat.ts). The heartbeat is the
 * workspace user's file, so root reads it only as that user, bounded, and parses it strictly. Boat's resume
 * jumps the clocks, so a stall is counted in runs at least 20 s of uptime apart, never by the heartbeat's
 * age: a resumed worker beats within 10 s, long before a fourth run. State on tmpfs starts clean at boot. */
const WATCHDOG_SCRIPT = [
  `st=${WATCHDOG_STATE}; hd=/home/user/.local/share/zeros/cloud-worker/heartbeat; hb=$hd/beat; lock=${RUNTIMES}/.install.lock;`,
  `reset() { rm -f "$st"; exit 0; };`,
  // setpriv opens no PAM session, so it logs nothing each run; runuser is the fallback. Neither present: never kill.
  `as_user() { u=$(id -u user) && g=$(id -g user) || return 1; case "$u.$g" in *[!0-9.]*|.*|*.) return 1;; esac;`
  + ` if command -v setpriv >/dev/null; then timeout 5 setpriv --reuid="$u" --regid="$g" --clear-groups -- "$@";`
  + ` elif command -v runuser >/dev/null; then timeout 5 runuser -u user -- "$@"; else return 1; fi; };`,
  // An older runtime never beats, and a starting or deliberately stopped worker is not the one that beat. A worker
  // removes a beat it cannot replace; one it can neither replace nor remove is no evidence of a stall.
  `observe() { [ "$(systemctl is-active zeros-worker.service 2>/dev/null)" = active ] || return 1;`
  + ` main=$(systemctl show -p MainPID --value zeros-worker.service 2>/dev/null) || return 1;`
  + ` case "$main" in ""|0|*[!0-9]*) return 1;; esac;`
  + ` beat=$(as_user head -c 64 -- "$hb" 2>/dev/null) || return 1;`
  + ` case "$beat" in "pid=$main seq="*) seq=\${beat#"pid=$main seq="};; *) return 1;; esac;`
  + ` case "$seq" in ""|*[!0-9]*) return 1;; esac; as_user test -w "$hd" || return 1; };`,
  `observe || reset;`,
  `read -r up _ < /proc/uptime || exit 0; up=\${up%.*};`,
  `case "$up" in ""|*[!0-9]*) exit 0;; esac;`,
  `opid=; oseq=; runs=; last=; if [ -f "$st" ]; then read -r opid oseq runs last < "$st" || true; fi;`,
  `ok=1; for v in "$opid" "$oseq" "$runs" "$last"; do case "$v" in ""|*[!0-9]*) ok=;; esac; done;`,
  `if [ -z "$ok" ] || [ "$opid" != "$main" ] || [ "$oseq" != "$seq" ] || [ "$last" -gt "$up" ]; then echo "$main $seq 0 $up" > "$st"; exit 0; fi;`,
  `[ $((up - last)) -ge 20 ] || exit 0;`,
  `runs=$((runs + 1));`,
  `if [ "$runs" -lt 4 ]; then echo "$main $seq $runs $up" > "$st"; exit 0; fi;`,
  // Token delivery, installs and activation restart the unit holding the install lock, and a crash restarts it
  // at any time: under the lock, the stalled process must still be the unit's main process with the same beat,
  // and only that process is signalled. A stop that began during the observation's reads (each up to 5 s) leaves
  // the same main process deactivating, so the unit is checked again just before the signal.
  // Restart=always restarts it; the start limit still applies.
  `fire() { flock -n 9 || exit 0; pid=$main; old=$seq; observe || exit 0; [ "$main" = "$pid" ] && [ "$seq" = "$old" ] || exit 0;`
  + ` [ -d "/proc/$pid" ] && [ "$(systemctl is-active zeros-worker.service 2>/dev/null)" = active ]`
  + ` && [ "$(systemctl show -p MainPID --value zeros-worker.service 2>/dev/null)" = "$pid" ] || exit 0;`
  + ` rm -f "$st"; kill -KILL "$pid" || exit 1; echo "zeros-worker-watchdog: restarted stalled worker runs=$runs"; };`,
  `[ -f "$lock" ] || exit 0;`,
  `fire 9< "$lock"`,
].join(" ");
// systemd expands `$` and `%` in ExecStart; the script has no single quote or backslash.
const systemdLiteral = (value: string) => value.replace(/[$%]/g, "$&$&");

export const WORKER_WATCHDOG_SERVICE = `[Unit]
Description=Zeros cloud workspace worker watchdog

[Service]
Type=oneshot
TimeoutStartSec=20s
ExecStart=/bin/sh -c '${systemdLiteral(WATCHDOG_SCRIPT)}'
`;

export const WORKER_WATCHDOG_TIMER = `[Unit]
Description=Zeros cloud workspace worker watchdog

[Timer]
OnBootSec=60s
OnUnitActiveSec=30s
AccuracySec=5s

[Install]
WantedBy=timers.target
`;

const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");

/** Installs, starts and repairs the worker watchdog, or removes it. For a script that runs under `set -eu`. */
function watchdogSteps(on: boolean): string[] {
  return on ? [
    `wd_service=$(printf %s ${quote(b64(WORKER_WATCHDOG_SERVICE))} | base64 -d)`,
    `wd_timer=$(printf %s ${quote(b64(WORKER_WATCHDOG_TIMER))} | base64 -d)`,
    `if [ "$(cat ${WATCHDOG_SERVICE_PATH} 2>/dev/null || true)" != "$wd_service" ] || [ "$(cat ${WATCHDOG_TIMER_PATH} 2>/dev/null || true)" != "$wd_timer" ]; then`,
    `  printf '%s\\n' "$wd_service" | sudo -n tee ${WATCHDOG_SERVICE_PATH} >/dev/null`,
    `  printf '%s\\n' "$wd_timer" | sudo -n tee ${WATCHDOG_TIMER_PATH} >/dev/null`,
    "  sudo -n systemctl daemon-reload",
    "  sudo -n systemctl try-restart zeros-worker-watchdog.timer || true",
    "fi",
    // A watchdog that cannot start never fails the wake; the next install tries again.
    "if ! systemctl is-enabled --quiet zeros-worker-watchdog.timer || ! systemctl is-active --quiet zeros-worker-watchdog.timer; then",
    "  sudo -n systemctl enable --now zeros-worker-watchdog.timer >/dev/null 2>&1 || true",
    "fi",
  ] : [
    `if [ -e ${WATCHDOG_SERVICE_PATH} ] || [ -e ${WATCHDOG_TIMER_PATH} ]; then`,
    "  sudo -n systemctl disable --now zeros-worker-watchdog.timer >/dev/null 2>&1 || true",
    "  sudo -n systemctl stop zeros-worker-watchdog.service >/dev/null 2>&1 || true",
    `  sudo -n rm -f ${WATCHDOG_TIMER_PATH} ${WATCHDOG_SERVICE_PATH} ${WATCHDOG_STATE}`,
    "  sudo -n systemctl daemon-reload",
    "fi",
  ];
}

/** A shell function: whether the worker runs. `activating` is one that systemd is about to start again. */
export const WORKER_RUNNING = 'running() { case "$(systemctl is-active zeros-worker.service 2>/dev/null || true)" in active|activating|reloading) ;; *) return 1 ;; esac; }';
/** An earlier start left its services unfinished: this sign-in prints it for the log and tries again. */
export const SERVICES_UNFINISHED = "zeros-services-unfinished";
/** Launches what a wake leaves until its worker has started: switching the worker's unit and the watchdog on. Each
 * waits for systemd, which Boat reloads just then: 3 to 4 s of a wake after a long sleep (Alpha, 2026-12-29).
 * Nobody waits for it: a child that holds the command's output would hold Boat's answer. Runs inside the sign-in
 * command, whose install lock (fd 9) it inherits and keeps until the unit is settled, so no other start gets between.
 *
 * A stop switches the worker off, but waits for that lock at most five seconds, or not at all without the watchdog's
 * units, and it leaves the sign-in file. So this asks whether the worker still runs, before and after switching it on:
 * a stop ends the worker before it switches it off, so whichever of the two comes last leaves a stopped worker off.
 * `pending` stays behind when it did not finish. */
export function switchOnLater(pending: string, watchdog: boolean): string {
  const script = [
    "set -eu",
    WORKER_RUNNING,
    "on=",
    "if running; then",
    // Bounded, because the next sign-in waits for the lock.
    "  systemctl is-enabled --quiet zeros-worker.service || sudo -n timeout 60s systemctl enable zeros-worker.service || true",
    "  if ! running; then sudo -n timeout 60s systemctl disable zeros-worker.service || true",
    "  elif systemctl is-enabled --quiet zeros-worker.service; then on=1; fi",
    "fi",
    "exec 9<&-",
    ...watchdogSteps(watchdog),
    ...(watchdog ? ["systemctl is-active --quiet zeros-worker-watchdog.timer || on="] : []),
    `if [ -n "$on" ]; then rm -f ${pending}; fi`,
  ].join("\n");
  return `{ setsid nohup bash -c ${quote(script)} >/dev/null 2>&1 </dev/null & }`;
}

/** Boat prioritizes a file on open. Ask for just one page each, without executing anything from
 * the runtime. Start before taking the install lock so a slow reader cannot inherit it. */
export function readWorkerEarly(): string {
  const read = 'bs=4096 count=1 iflag=nonblock';
  const script = [
    `dd if=${CURRENT}/worker.mjs ${read} &`,
    `find ${COMPILE_CACHE} -maxdepth 2 -type f -exec dd 'if={}' ${read} ';' -quit &`,
    `node=$(PATH=${CURRENT}/bin:/usr/local/bin:/usr/bin:/bin command -v node) && dd if="$node" ${read}`,
    "wait",
  ].join("\n");
  return `{ setsid nohup timeout -k 1s 8s bash -c ${quote(script)} >/dev/null 2>&1 </dev/null & }`;
}

/** What an installed runtime is compared by, as shell variables: the unit, the login shells' profile and the keys. */
function expectedInstall(publicKeys?: readonly string[]): string[] {
  if (publicKeys && (!publicKeys.length || publicKeys.length > 4 || publicKeys.some(key => key.length > 4096 || createPublicKey(key).asymmetricKeyType !== "ed25519")))
    throw new Error("Invalid worker verification keys");
  return [
    `unit=$(printf %s ${quote(b64(WORKER_UNIT))} | base64 -d)`,
    `profile=$(printf %s ${quote(b64(PROFILE))} | base64 -d)`,
    ...(publicKeys ? [`keys=$(printf %s ${quote(b64(JSON.stringify(publicKeys)))} | base64 -d)`] : []),
  ];
}
/** Whether the worker would start runtime `sha` exactly as an install leaves it. `pin`: the release, when `sha` is the one
 * before it, which may be kept only until the release is staged beside it: the next wake switches. */
function runtimeInPlace(sha: string, keys: boolean, pin?: string): string {
  return `[ -f ${RUNTIMES}/${sha}/.complete ] && [ "$(readlink ${CURRENT} 2>/dev/null || true)" = ${RUNTIMES}/${sha} ] \\\n`
    + "  && [ ! -e /opt/zeros/worker-runtime.env ] \\\n"
    + '  && [ "$(cat /etc/systemd/system/zeros-worker.service 2>/dev/null || true)" = "$unit" ] \\\n'
    + '  && [ "$(cat /etc/profile.d/zeros-worker.sh 2>/dev/null || true)" = "$profile" ]'
    + (keys ? ' \\\n  && [ "$(cat /opt/zeros/worker-auth.json 2>/dev/null || true)" = "$keys" ]' : "")
    + (pin ? ` \\\n  && [ ! -f ${RUNTIMES}/${pin}/.complete ]` : "");
}

/** The start of a wake's one command (lifecycle.ts wakeWorkerCommand): takes the install lock and names the runtime the
 * worker would start in `version`, `pin` or `kept`. `leave` runs instead when neither is in place, or without a lock. */
export function runtimeVersionSteps(input: { sha256: string; keep?: string; publicKeys?: readonly string[] }, leave: string): { lock: string[]; version: string[] } {
  for (const sha of [input.sha256, ...(input.keep ? [input.keep] : [])]) if (!SHA256.test(sha)) throw new Error("Invalid runtime sha256");
  const keys = !!input.publicKeys;
  return {
    lock: [`if [ ! -f ${RUNTIMES}/.install.lock ]; then ${leave}; fi`, `exec 9<${RUNTIMES}/.install.lock; flock -x 9`],
    version: [...expectedInstall(input.publicKeys), `if ${runtimeInPlace(input.sha256, keys)}; then version=pin`,
      ...(input.keep ? [`elif ${runtimeInPlace(input.keep, keys, input.sha256)}; then version=kept`] : []), `else ${leave}; fi`],
  };
}

/** Installs the runtime if this VM does not have it, points the worker at it
 * and restarts a running worker onto it. Prints `runtime-changed` when it
 * switched versions. Root owns the runtime, so agents cannot modify it.
 * `keep` names an older supported runtime the VM may keep running instead
 * (prints `runtime-kept`); `restart: false` leaves the restart to the caller.
 * `watchdog` (CLOUD_V2_WORKER_WATCHDOG_ENABLED) installs and starts the worker
 * watchdog; without it the watchdog is removed, so every caller must pass it.
 * "later" leaves it to the sign-in that starts the worker (switchOnLater). */
export function installRuntimeCommand(runtime: { sha256: string; url: string; publicKeys?: readonly string[] },
  options: { keep?: string; identify?: boolean; restart?: boolean; watchdog?: boolean | "later" } = {}): string {
  if (options.keep !== undefined && (!SHA256.test(options.keep) || options.keep === runtime.sha256)) throw new Error("Invalid kept runtime");
  const prepare = runtimePreparation(runtime);
  const keys = runtime.publicKeys, expected = expectedInstall(keys);
  const script = [
    "set -eu",
    // A resumed VM usually has everything already. Comparing first skips the
    // lock, the download check and every privileged rewrite on a slow restored disk.
    ...expected,
    // The watchdog converges before the runtime fast path, so a VM keeping its runtime never downloads the pin for it.
    ...(options.watchdog === "later" ? [] : watchdogSteps(options.watchdog === true)),
    // On a new machine the base can be several releases behind. Report the link only
    // after the same checks as a wake. No worker starts before the server approves it.
    ...(options.identify ? [
      `found=$(readlink ${CURRENT} 2>/dev/null) || found=; found=\${found##*/}`,
      `if [[ "$found" =~ ^[a-f0-9]{64}$ ]] && [ "$found" != ${runtime.sha256} ] && ${runtimeInPlace("$found", !!keys, runtime.sha256)}; then echo "runtime-selected $found"; exit 0; fi`,
      `echo runtime-selected ${runtime.sha256}`,
    ] : []),
    ...[runtime.sha256, ...(options.keep ? [options.keep] : [])].map(sha =>
      `if ${runtimeInPlace(sha, !!keys, sha === runtime.sha256 ? undefined : runtime.sha256)}; then ${sha === runtime.sha256 ? "" : "echo runtime-kept; "}exit 0; fi`),
    ...prepare,
    // Every step below is its own command, never part of an `&&` list: under set -e, bash goes on past a failure there.
    "sudo -n rm -f /opt/zeros/worker-runtime.env",
    ...(keys ? [
      `printf %s ${quote(b64(JSON.stringify(keys)))} | base64 -d | sudo -n tee /opt/zeros/worker-auth.json.next >/dev/null`,
      "sudo -n chown root:root /opt/zeros/worker-auth.json.next; sudo -n chmod 0644 /opt/zeros/worker-auth.json.next; sudo -n mv -T /opt/zeros/worker-auth.json.next /opt/zeros/worker-auth.json",
    ] : []),
    `if [ "$(cat /etc/systemd/system/zeros-worker.service 2>/dev/null)" != "$unit" ]; then`,
    `  printf '%s\\n' "$unit" | sudo -n tee /etc/systemd/system/zeros-worker.service >/dev/null`,
    "  sudo -n systemctl daemon-reload; sudo -n systemctl enable zeros-worker.service >/dev/null 2>&1",
    "fi",
    `printf %s ${quote(b64(PROFILE))} | base64 -d | sudo -n tee /etc/profile.d/zeros-worker.sh >/dev/null`,
    `previous=$(readlink ${CURRENT} 2>/dev/null || true)`,
    `if [ "$previous" != "$dir" ]; then`,
    `  if [ -n "$previous" ]; then sudo -n ln -sfn "$previous" /opt/zeros/worker-previous; fi`,
    `  if [ -e ${CURRENT} ] && [ ! -L ${CURRENT} ]; then sudo -n rm -rf ${CURRENT}; fi`,
    `  sudo -n ln -sfn "$dir" ${CURRENT}.next; sudo -n mv -T ${CURRENT}.next ${CURRENT}`,
    `  rm -rf ${COMPILE_CACHE} 2>/dev/null || true`,
    ...(options.restart === false ? [] : ["  sudo -n systemctl try-restart zeros-worker.service || true"]),
    `  for old in ${RUNTIMES}/*; do [ "$old" = "$dir" ] || [ "$old" = "$previous" ] || sudo -n rm -rf "$old"; done`,
    "  echo runtime-changed",
    "fi",
  ].join("\n");
  return `bash -c ${quote(script)}`;
}

/** Preparation cannot move the active link or touch the unit's credentials. */
export function prepareRuntimeCommand(runtime: { sha256: string; url: string }): string {
  return `bash -c ${quote(runtimePreparation(runtime).join("\n"))}`;
}

function runtimePreparation(runtime: { sha256: string; url: string }): string[] {
  if (!SHA256.test(runtime.sha256)) throw new Error("Invalid runtime sha256");
  const url = new URL(runtime.url);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid runtime URL");
  const dir = `${RUNTIMES}/${runtime.sha256}`;
  // Each step its own command, never part of an `&&` list: under set -e, bash goes on past a failure there.
  return [
    "set -eu",
    `sudo -n mkdir -p ${RUNTIMES}`,
    `sudo -n touch ${RUNTIMES}/.install.lock; sudo -n chmod 0644 ${RUNTIMES}/.install.lock`,
    `exec 9<${RUNTIMES}/.install.lock; flock -x 9`,
    `dir=${dir}`,
    `if [ ! -f "$dir/.complete" ]; then`,
    `  tmp=$(mktemp -d); trap 'rm -rf "$tmp"; sudo -n rm -rf "$dir.partial"' EXIT`,
    `  curl -fsS --retry 3 --retry-delay 2 --connect-timeout 10 --max-time 300 -o "$tmp/runtime.tar.gz" ${quote(url.href)}`,
    `  printf '%s  %s\\n' ${runtime.sha256} "$tmp/runtime.tar.gz" | sha256sum -c --status`,
    `  sudo -n rm -rf "$dir.partial"; sudo -n mkdir -p "$dir.partial"`,
    `  sudo -n tar -xzf "$tmp/runtime.tar.gz" -C "$dir.partial" --no-same-owner`,
    `  sudo -n chown -R root:root "$dir.partial"; sudo -n chmod -R a+rX,go-w "$dir.partial"`,
    `  sudo -n touch "$dir.partial/.complete"; sudo -n rm -rf "$dir"; sudo -n mv "$dir.partial" "$dir"`,
    "fi",
    `current=$(readlink ${CURRENT} 2>/dev/null || true); previous=$(readlink /opt/zeros/worker-previous 2>/dev/null || true)`,
    `for old in ${RUNTIMES}/*; do [ "$old" = "$dir" ] || [ "$old" = "$current" ] || [ "$old" = "$previous" ] || sudo -n rm -rf "$old"; done`,
  ];
}

export function activateRuntimeCommand(input: { sha256: string; previousSha256: string; id: string; bootId: string; instanceId: string;
  tokenSha256: string; expectedBootIds: readonly string[]; rollback?: boolean }): string {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (![input.sha256, input.previousSha256, input.tokenSha256].every(value => SHA256.test(value)) ||
      ![input.id, input.bootId, input.instanceId, ...input.expectedBootIds].every(value => uuid.test(value)) ||
      !input.expectedBootIds.length || input.expectedBootIds.length > 3) throw new Error("Invalid runtime handoff");
  const environment = `CLOUD_V2_RUNTIME_SHA256=${input.sha256}\nZEROS_RUNTIME_HANDOFF=${input.id}\nZEROS_RUNTIME_BOOT=${input.bootId}\nZEROS_RUNTIME_INSTANCE=${input.instanceId}\n`;
  const marker = `/opt/zeros/runtime-activation-${input.id}-${input.bootId}`;
  const permits = "/home/user/.local/share/zeros/cloud-worker/runtime-handoffs";
  return `bash -c ${quote([
    "set -eu",
    `exec 9<${RUNTIMES}/.install.lock; flock -x 9`,
    `test -f ${RUNTIMES}/${input.sha256}/.complete`,
    `current=$(readlink ${CURRENT})`,
    `test "$current" = ${RUNTIMES}/${input.previousSha256} || test "$current" = ${RUNTIMES}/${input.sha256}`,
    // The marker precedes restart. An uncertain provider reply may inspect it,
    // but must not restart the same boot again and consume its one-use identity.
    `if [ -f ${marker} ]; then echo activation-recorded; exit 0; fi`,
    // Each step below its own command, never part of an `&&` list: under set -e, bash goes on past a failure there.
    `printf %s ${quote(Buffer.from(environment).toString("base64"))} | base64 -d | sudo -n tee /opt/zeros/worker-runtime.env.next >/dev/null`,
    "sudo -n chown root:root /opt/zeros/worker-runtime.env.next; sudo -n chmod 0644 /opt/zeros/worker-runtime.env.next",
    `test "$(sha256sum /home/user/.config/zeros/worker-token | cut -d ' ' -f 1)" = ${input.tokenSha256}`,
    `boot=$(cat /home/user/.local/share/zeros/cloud-worker/runtime-boot)`,
    input.expectedBootIds.map(boot => `test "$boot" = ${boot}`).join(" || "),
    ...(input.rollback ? [`test -f ${permits}/consumed-${input.id}`] : [
      `mv -T ${permits}/permit-${input.id}-${input.expectedBootIds[0]} ${permits}/consumed-${input.id}`,
    ]),
    "sudo -n mv -T /opt/zeros/worker-runtime.env.next /opt/zeros/worker-runtime.env",
    `sudo -n ln -sfn ${RUNTIMES}/${input.previousSha256} /opt/zeros/worker-previous`,
    `sudo -n ln -sfn ${RUNTIMES}/${input.sha256} ${CURRENT}.next; sudo -n mv -T ${CURRENT}.next ${CURRENT}`,
    `sudo -n touch ${marker}`,
    `sync -f /opt/zeros; sync -f ${permits}`,
    `rm -rf ${COMPILE_CACHE} 2>/dev/null || true`,
    // A rollback restarts a target that may have used up its start limit.
    "sudo -n systemctl reset-failed zeros-worker.service || true",
    "sudo -n systemctl restart zeros-worker.service",
    "echo activation-recorded",
  ].join("\n"))}`;
}

export function pruneRuntimeCommand(current: string, previous: string): string {
  if (![current, previous].every(value => SHA256.test(value))) throw new Error("Invalid runtime pins");
  return `bash -c ${quote(["set -eu", `exec 9<${RUNTIMES}/.install.lock; flock -x 9`, `test "$(readlink ${CURRENT})" = ${RUNTIMES}/${current}`,
    `for old in ${RUNTIMES}/*; do [ "$old" = ${RUNTIMES}/${current} ] || [ "$old" = ${RUNTIMES}/${previous} ] || sudo -n rm -rf "$old"; done`].join("\n"))}`;
}

export function completeRuntimeCommand(input: { id: string; bootId: string; instanceId: string; sha256: string; previousSha256: string; tokenSha256: string }): string {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (![input.id, input.bootId, input.instanceId].every(value => uuid.test(value)) ||
      ![input.sha256, input.previousSha256, input.tokenSha256].every(value => SHA256.test(value))) throw new Error("Invalid runtime completion.");
  const root = "/home/user/.local/share/zeros/cloud-worker/runtime-handoffs";
  const environment = `CLOUD_V2_RUNTIME_SHA256=${input.sha256}\nZEROS_RUNTIME_HANDOFF=${input.id}\nZEROS_RUNTIME_BOOT=${input.bootId}\nZEROS_RUNTIME_INSTANCE=${input.instanceId}`;
  return `bash -c ${quote([
    "set -eu", `exec 9<${RUNTIMES}/.install.lock; flock -x 9`,
    `test "$(readlink ${CURRENT})" = ${RUNTIMES}/${input.sha256}`,
    `test "$(sha256sum /home/user/.config/zeros/worker-token | cut -d ' ' -f 1)" = ${input.tokenSha256}`,
    `override=$(cat /opt/zeros/worker-runtime.env 2>/dev/null || true)`,
    `if [ "$override" = ${quote(environment)} ]; then`,
    `  mkdir -p ${root}; touch ${root}/completed-${input.id}-${input.bootId}; sync -f ${root}`,
    `  printf '%s\\n' CLOUD_V2_RUNTIME_SHA256=${input.sha256} | sudo -n tee /opt/zeros/worker-runtime.env.next >/dev/null`,
    "  sudo -n chown root:root /opt/zeros/worker-runtime.env.next; sudo -n chmod 0644 /opt/zeros/worker-runtime.env.next",
    "  sudo -n mv -T /opt/zeros/worker-runtime.env.next /opt/zeros/worker-runtime.env; sync -f /opt/zeros",
    `else test -z "$override" || test "$override" = CLOUD_V2_RUNTIME_SHA256=${input.sha256}; fi`,
    `for old in ${RUNTIMES}/*; do [ "$old" = ${RUNTIMES}/${input.sha256} ] || [ "$old" = ${RUNTIMES}/${input.previousSha256} ] || sudo -n rm -rf "$old"; done`,
    `for old in ${root}/* /opt/zeros/runtime-activation-*; do case "$old" in *${input.id}*) ;; *) sudo -n rm -f "$old" ;; esac; done`,
  ].join("\n"))}`;
}

/** Revocation shares activation's lock and consumes no runtime. An ambiguous
 * provider reply can repeat this observation without another restart. */
export function retireRuntimePermitCommand(id: string, bootId: string): string {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (![id, bootId].every(value => uuid.test(value))) throw new Error("Invalid runtime handoff.");
  const root = "/home/user/.local/share/zeros/cloud-worker/runtime-handoffs";
  return `bash -c ${quote(["set -eu", `exec 9<${RUNTIMES}/.install.lock; flock -x 9`,
    `if [ -f ${root}/consumed-${id} ]; then echo started; else rm -f ${root}/permit-${id}-${bootId}; echo not-started; fi`].join("\n"))}`;
}
