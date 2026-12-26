// A second signed-in device on this machine: main's own service over its own
// files, registering itself with Zeros as the app does. Its sign-in is the
// one `zeros login` saved, renewed by the CLI's own code.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runCliAccount } from "../../../src/cli-account";
import { accountVault } from "../../../src/cli-vault";
import { OwnComputerAdding } from "../adding-client";
import { DeviceRegistrations, machineRequest, type MachineRequest } from "../device-registration";
import type { GithubDialog } from "../github-dialog";
import { internalController } from "../internal-controller";
import { RemoteHostsService, type RemoteHostsEvent } from "../service";
import { fixtureSealing } from "./controller-fixtures";
import { checkArguments } from "./fixtures/main-arguments";
import type { Window } from "./live-shared-desktop";

const caller = { contents: 1, document: 1, appWindow: true };

export function peer({ home, lease, login, account, relay, ask }: {
  home: string; lease: string; login: string; account: string; relay: string; ask?: GithubDialog;
}) {
  const token = async () => {
    if (await runCliAccount(["whoami", "--preview", lease], { home, secret: async () => login, out: () => {} }) !== 0) return null;
    const vault = accountVault(home, lease.replace("/", "-"));
    try { return (vault.open(login) as { session: { accessToken: string } }).session.accessToken; } finally { vault.release(); }
  };
  const request: MachineRequest = machineRequest({ token, base: () => `https://dev-api.zeros.build/p/${lease}`, fetch: (url, init) => fetch(url, init) });
  const identity = { account, session: randomUUID() }, events: RemoteHostsEvent[] = [];
  const userData = join(home, "app");
  mkdirSync(userData, { mode: 0o700 });
  const controller = internalController(userData, account, fixtureSealing(), { account: { origin: relay } });
  // The app's own gate is a Dev staff role, which an ordinary member has not: here the test opens it.
  let called = "";
  const adding = new OwnComputerAdding({ account, request });
  const service = new RemoteHostsService({
    deviceName: async () => called,
    controller: () => controller, identity: () => identity, authorizer: { entitled: () => true }, emit: (_, event) => events.push(event),
    registrations: new DeviceRegistrations({ identity: () => identity, request }), ownComputers: () => adding,
  });
  if (!service.setEnabled(caller, true).enabled) throw new Error("The device's service did not start");
  type Args = Record<string, never>;
  const commands: Record<string, (args: Args) => unknown> = {
    remote_hosts_list: () => service.hosts(caller),
    remote_hosts_connect: args => service.connect(caller, args.hostId!),
    remote_hosts_operate: args => service.operate(caller, args.hostId!, args.operation!, args.destination!, args.params, ask),
    remote_hosts_read: args => service.read(caller, args.hostId!, args.operation!, args.destination, args.params!),
    remote_hosts_answer: args => service.answer(caller, args.hostId!, args.answer!, args.response, ask),
    remote_hosts_pair: args => { called = args.label!; return service.startPairing(caller, args as never); },
    remote_hosts_pair_answer: args => service.answerPairing(caller, args.pairingId!, args.go!),
  };
  const window: Window = { events, invoke: async <T>(command: string, args = {}) => {
    checkArguments(command, args);
    return await commands[command]!(args) as T;
  } };
  return { ...window, ask, request, token, service, caller, close() { service.contentsEnded(caller.contents); controller.shutdown(); } };
}
