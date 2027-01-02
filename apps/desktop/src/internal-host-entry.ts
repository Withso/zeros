import { runCliAccount } from "./cli-account";
import { runCloudCli } from "./cli-cloud";
import { runMachineCli } from "./cli-device";
import { machineCommand, withLastPreview } from "./cli-last-preview";
import { runFileLinkCli } from "./cli-file-link";
import { agentCli, hostDoctor } from "./engine/host/agent-cli";
import { appEngineCli } from "./engine/host/app-engine";
import { runHostAttach } from "./engine/host/attach";
import { runDeviceCli } from "./engine/host/cli";
import { REMOVED_HERE, removedHere } from "./engine/host/computer-here";
import { enrollmentCommand, runEnrollment } from "./engine/host/enrollment-cli";
import { fileProblem } from "./engine/host/file-problem";
import { runInternalHost } from "./engine/host/internal-launch";
import { runInstalledRelay } from "./engine/host/installed-relay";
import { manageMirrorService } from "./engine/host/mirror-service";
import { runSetup } from "./engine/host/setup";
import { pathWithGit } from "./engine/host/system-git";
import { inviteRelayDevice, removeRelayRoom, runRelayHost } from "./engine/host/relay-host";
import { nameCommands } from "./cli-name";
import { wordsHere } from "./cli-place";

async function main(args: string[]) {
  const [action, ...options] = args;
  if (action === "host") {
    if (options[0] === "relay" && options.length === 1) return runInstalledRelay();
    if (options[0] === "start" && options.includes("--relay")) return runRelayHost(options.slice(1));
    if (options[0] === "remove-room") return removeRelayRoom(options.slice(1));
    if (options[0] === "invite") return inviteRelayDevice(options.slice(1));
    if (options[0] === "doctor") return hostDoctor(options.slice(1));
    if (options[0] === "attach") return runHostAttach(options.slice(1), process);
    if (enrollmentCommand(options)) return runEnrollment(options);
    return runInternalHost(options);
  }
  if (action === "setup") return runSetup(options);
  if (action === "agents") return agentCli(options);
  if (action === "engine") return appEngineCli(options);
  if (action === "mirror" && options[0] === "service") return manageMirrorService(options.slice(1));
  if (action === "link") return runFileLinkCli(options);
  if (action === "login" || action === "logout" || action === "whoami") return runCliAccount(args);
  if (machineCommand(args)) return runMachineCli(args);
  if ((action === "connect" || action === "disconnect") && options[0] === "--cloud") return runCloudCli(args);
  if (action === "connect" || action === "devices" || action === "disconnect") return runDeviceCli(args);
  if (action === undefined && removedHere()) console.error(REMOVED_HERE);
  console.error(wordsHere("Zeros internal CLI. Use setup, login, whoami, logout, connect, disconnect, devices, machine, agents or host.\n" +
    "zeros setup adds this computer to your account and connects your Mac to it.\n" +
    "zeros login --preview <slot>/<lease> names the preview once; later commands use it unless they name another.\n" +
    "To pair this computer from a Cloud chat, use connect zc-<code>, then connect serves its commands; host pair <code> --profile <folder> approves a device.\n" +
    "For a direct host, use host init --profile <new-folder>, then host start --profile <folder> [--terminal] [--stored-unlock].\n" +
    "For a Relay host, run host start --relay <origin> --profile <folder> after host init, and host remove-room to free its room.\n" +
    "To pair another Mac, run host invite on the serving computer. Choose --app for this Mac’s app or --profile <folder> for a separate host.\n" +
    "After its room was registered again, host invite --reentry --profile <folder> lets a paired device back in.\n" +
    "To say who may use a host, use host enroll --personal|--organization <id> --preview <slot>/<lease> --profile <folder>, then host people and host projects; host release undoes it.\n" +
    "To store a profile's unlock key with the platform's secret store, use host unlock-key store|status|remove --profile <folder>.\n" +
    "To start a host at sign-in or boot, use host service enable|status|start|stop|disable --profile <folder>.\n" +
    "For Linux terminals with a private Bubblewrap, use host bubblewrap set|status|clear --profile <folder>.\n" +
    "To keep a Cloud mirror running across sign-ins and reboots, use mirror service enable|status|start|stop|disable --cloud <id> --folder <folder>.\n" +
    "To check, start or stop the engine of the Zeros app on this Mac, use engine status|start|stop.\n" +
    "To copy files between your own Cloud workspaces on the server, use link create|list|status|pause|resume|paths|remove --preview <slot>/<lease>."));
  return action === "--help" ? 0 : 2;
}

nameCommands();
const path = pathWithGit();
if (path !== undefined && path !== process.env.PATH) process.env.PATH = path;
void withLastPreview(process.argv.slice(2), main).then(code => { process.exitCode = code; }, error => {
  console.error(fileProblem(error) ?? "Internal host command failed.");
  process.exitCode = 1;
});
