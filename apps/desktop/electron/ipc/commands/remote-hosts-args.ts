// What a window may ask main to read or do on another computer. The rehearsals that stand in for main check with these
// too: a call they let through and the installed app refuses is one nobody has tried.
import { RemoteDestinationSchema, remoteOperationDestination } from "@zeros/protocol/remote-host";
import { REMOTE_OPERATION_CATALOG_READ } from "@zeros/protocol/remote-operation-catalog";
import { RelayInvitationSchema } from "@zeros/protocol/relay/pairing";
import { z } from "zod";
import { PREVIEW_READS } from "@zeros/protocol/remote-previews";
import { HANDED_WORK_READS, HANDOUT_READS } from "../../../shared/agent-handout";
import { ATTACHMENT_READS, AttachmentIdSchema, FileSourceSchema, MessageFileSchema, MessageFilesSchema, saysSomething } from "../../../shared/remote-attachment-contract";
import { base64, unsignedFetch } from "../../../shared/remote-checkout-contract";
import { HOST_OPERATION_PARAMS, HOST_READ_PARAMS, HOST_WIDE_READS } from "../../../src/engine/host/operation-params";
import { RemoteAnswerResponseSchema, RemoteAnswerSchema } from "../../remote-hosts/controller";
import { SSH_PIN_ALGORITHMS, sshHostKeyValid } from "../../remote-hosts/ssh-carrier";
import { SSH_HOST_PATTERN } from "../../remote-hosts/ssh-enrollment";
import { SAVED_WORKSPACE_LIMIT, SavedNamesSchema, SavedPageSchema, SavedWorkspaceSchema } from "../../remote-hosts/workspace-storage";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const operationNames = Object.keys(HOST_OPERATION_PARAMS) as [keyof typeof HOST_OPERATION_PARAMS, ...Array<keyof typeof HOST_OPERATION_PARAMS>];
/** Only main carries work between computers: a window gets its cards from main and answers them there. */
const readNames = Object.keys(HOST_READ_PARAMS).filter(name => !(name in HANDOUT_READS) && !(name in HANDED_WORK_READS) && !(name in PREVIEW_READS)) as [keyof typeof HOST_READ_PARAMS, ...Array<keyof typeof HOST_READ_PARAMS>];

const attention = {
  focus: z.array(z.strictObject({ hostId: uuid, workspaceId: uuid, chatId: uuid })).max(64).optional(),
  hidden: z.boolean().optional(),
};
export const FeatureArgs = z.strictObject({ enabled: z.boolean(), ...attention });
export const NoArgs = z.union([z.undefined(), z.object({}).strict()]);
export const HostArgs = z.object({ hostId: uuid }).strict();
// Parameters are required and checked with the host's own schema: nothing is defaulted, so null never becomes {}.
export const OperateArgs = z.object({
  hostId: uuid, operation: z.enum(operationNames), destination: RemoteDestinationSchema, params: z.unknown(),
}).strict().superRefine((args, context) => {
  if (args.destination.kind !== remoteOperationDestination(args.operation)) context.addIssue({ code: "custom", message: "destination" });
  const params = args.operation === "git.fetch" ? unsignedFetch : HOST_OPERATION_PARAMS[args.operation];
  if (!params.safeParse(args.params).success) context.addIssue({ code: "custom", message: "params" });
});
/** Of the host itself, which answers it outside its table of reads. */
export const CatalogArgs = z.strictObject({ hostId: uuid, operation: z.literal(REMOTE_OPERATION_CATALOG_READ), params: z.strictObject({}) });
export const ReadArgs = z.object({
  hostId: uuid, operation: z.enum(readNames), destination: RemoteDestinationSchema.optional(), params: z.record(z.string(), z.unknown()),
}).strict().superRefine((args, context) => {
  const listed = args.operation === "workspace.list" || args.operation === "agents.list";
  const kind = HOST_WIDE_READS.has(args.operation) ? "host" : "workspace";
  if (listed ? args.destination !== undefined : args.destination?.kind !== kind) context.addIssue({ code: "custom", message: "destination" });
  if (!HOST_READ_PARAMS[args.operation].safeParse(args.params).success) context.addIssue({ code: "custom", message: "params" });
});
const page = z.strictObject({ tab: z.string().min(1).max(320) });
/** A page of a connected computer in a Browser tab. */
export const PageArgs = z.discriminatedUnion("do", [
  page.extend({ do: z.literal("open"), ...HostArgs.shape, workspaceId: uuid, url: z.string().min(1).max(64 * 1024) }),
  page.extend({ do: z.literal("show"), bounds: z.strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }), scale: z.number().min(0.05).max(5), aside: z.literal(true).optional() }),
  page.extend({ do: z.literal("still"), than: z.number().int().nonnegative().optional() }),
  page.extend({ do: z.enum(["hide", "cover", "picture", "back", "forward", "reload", "hard-reload", "renew", "visit", "stop", "again", "stay", "leave", "closing", "close", "inspect", "trust", "inject"]) }),
  page.extend({ do: z.literal("say"), message: z.looseObject({ type: z.string().regex(/^zeros:picker:[a-z-]{1,32}$/) }) }),
  page.extend({ do: z.literal("part"), rect: z.strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }), fit: z.boolean(), still: z.number().int().nonnegative().optional() }),
  page.extend({ do: z.literal("color"), to: z.enum(["light", "dark", "system"]) }),
  page.extend({ do: z.literal("sign-in"), origin: z.string().max(2_048), username: z.string().max(1_024), password: z.string().max(1_024) }),
  z.strictObject({ do: z.literal("permission"), id: z.string().max(128), allow: z.boolean(), kinds: z.array(z.string().max(32)).max(4) }),
]);
export const ForgetArgs = HostArgs.extend({ pairing: z.string().regex(/^[0-9a-f]{32}$/).optional() });
export const WorkspaceArgs = z.object({ hostId: uuid, workspaceId: uuid }).strict();
/** More than a message may have, so that one too long to send isn't lost. */
const DRAFT_LENGTH = 200_000;
const PromptParams = HOST_OPERATION_PARAMS.AGENT_PROMPT.shape, files = MessageFilesSchema.optional();
export const PromptsArgs = z.strictObject({ ...WorkspaceArgs.shape, chatId: uuid, action: z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("list") }),
  z.strictObject({ do: z.literal("save"), operationId: uuid, text: PromptParams.prompt, files, modeId: PromptParams.modeId, modelId: PromptParams.modelId, effort: PromptParams.effort, speed: PromptParams.speed }).refine(({ text, files }) => saysSomething(text, files)),
  z.strictObject({ do: z.enum(["cancel", "retry", "dismiss"]), operationId: uuid }),
  z.strictObject({ do: z.literal("change"), operationId: uuid, text: PromptParams.prompt, files }).refine(({ text, files }) => saysSomething(text, files)),
  z.strictObject({ do: z.literal("steer"), operationId: uuid, turnId: uuid }),
  z.strictObject({ do: z.literal("draft") }),
  z.strictObject({ do: z.literal("keep-draft"), text: z.string().max(DRAFT_LENGTH), files }),
]) });
export const FilesArgs = z.strictObject({ ...WorkspaceArgs.shape, action: z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("begin"), file: MessageFileSchema, source: FileSourceSchema.optional() }),
  z.strictObject({ do: z.literal("write"), attachmentId: AttachmentIdSchema, base64 }),
  z.strictObject({ do: z.enum(["finish", "have", "remove"]), attachmentId: AttachmentIdSchema }),
  ATTACHMENT_READS["chats.attachment"].params.extend({ do: z.literal("read") }),
  z.strictObject({ do: z.literal("bring"), files: MessageFilesSchema }),
]) });
export const HistoryArgs = z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("keep"), on: z.boolean() }),
  z.strictObject({ do: z.literal("clear") }),
  z.strictObject({ do: z.literal("state") }),
  z.strictObject({ do: z.literal("list") }),
  z.strictObject({ do: z.literal("workspaces") }),
  z.strictObject({ do: z.literal("names"), hostId: uuid, workspaces: z.array(SavedWorkspaceSchema).max(SAVED_WORKSPACE_LIMIT) }),
  z.strictObject({ do: z.literal("read"), ...WorkspaceArgs.shape, chatId: uuid }),
  z.strictObject({
    do: z.literal("save"), ...WorkspaceArgs.shape, chatId: uuid,
    accessRevision: z.string().min(1).max(256), bindingGeneration: z.int().positive(), page: SavedPageSchema, names: SavedNamesSchema.optional(),
  }),
]);
export const UncertainArgs = z.object({ hostId: uuid, operationId: uuid }).strict();
/** The computers whose work the window shows while it is visible. */
export const WatchArgs = z.strictObject({ hostIds: z.array(uuid).max(1000), ...attention });
export const AnswerArgs = z.object({ hostId: uuid, answer: RemoteAnswerSchema, response: RemoteAnswerResponseSchema }).strict();

// Add a Mac. Every SSH value reaches OpenSSH as one argument or one config value: nothing that could read as an option or a second value.
const sshHost = z.string().min(1).max(255).regex(SSH_HOST_PATTERN);
const sshPort = z.number().int().min(1).max(65_535);
const sshUser = z.string().min(1).max(64).regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/);
const publicKeyFile = z.string().min(5).max(1024).refine(value => value.startsWith("/") && value.endsWith(".pub") && !/[\0\n\r]/.test(value));
export const SshPinArgs = z.object({ algorithm: z.enum(SSH_PIN_ALGORITHMS), key: z.string().max(256) }).strict()
  .refine(pin => sshHostKeyValid(pin.algorithm, pin.key));
export const SshPairArgs = z.object({
  ssh: z.object({ user: sshUser, host: sshHost, port: sshPort, identityFile: publicKeyFile }).strict(),
  sshPin: SshPinArgs,
  // Printable text only: it is shown on the host's pairing review.
  controllerName: z.string().trim().min(1).max(64).refine(value => [...value].every(char => char >= " " && char !== "\u007f")),
}).strict();
export const PairingArgs = z.object({ pairingId: uuid }).strict();
export const PairingAnswerArgs = z.object({ pairingId: uuid, go: z.boolean() }).strict();
const pairingAlias = z.string().regex(/^zeros-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const PairArgs = z.union([
  SshPairArgs,
  z.strictObject({ carrier: z.literal("local"), profileId: uuid, controllerName: SshPairArgs.shape.controllerName }),
  z.strictObject({ carrier: z.literal("local"), discover: z.literal(true), controllerName: SshPairArgs.shape.controllerName }),
  z.strictObject({
    carrier: z.literal("relay"), invitation: RelayInvitationSchema, source: z.enum(["copied-text", "qr"]),
    label: z.string().trim().min(1).max(253).refine(value => !/\p{Cc}/u.test(value)),
    pendingAlias: pairingAlias.optional(),
  }),
  z.strictObject({ carrier: z.literal("relay"), resume: pairingAlias }),
  z.strictObject({ carrier: z.literal("relay"), machineId: uuid }),
]);
export const RecoverArgs = z.object({ alias: pairingAlias, controllerId: uuid }).strict();
export const AbandonArgs = z.object({ alias: pairingAlias }).strict();
export const ScanArgs = z.object({ host: sshHost, port: sshPort }).strict();
export const IdentityArgs = z.object({ identityFile: publicKeyFile }).strict();

// This Mac's own remote access, and what its person allows other devices.
export const MacArgs = z.union([
  z.strictObject({ action: z.enum(["read", "enable", "disable", "outcome"]) }),
  z.strictObject({ action: z.literal("select"), selection: z.union([z.literal("all"), z.array(z.uuid()).max(1000)]) }),
]);
/** GitHub for the person's own computers. `added`: the one this window just added. `shown`: they saw what that answered. */
export const GithubArgs = z.union([
  z.strictObject({ action: z.literal("read") }), z.strictObject({ action: z.literal("set"), on: z.boolean() }),
  z.strictObject({ action: z.enum(["added", "shown"]), hostId: uuid }),
]);
export const RemoveMachineArgs = z.strictObject({ machineId: uuid });
const deviceChange = z.strictObject({ key: z.string().regex(/^[a-f0-9]{64}$/), consent: z.enum(["full-terminal", "untracked-files"]), allowed: z.boolean() });
const deviceRemoval = deviceChange.pick({ key: true }).extend({ remove: z.literal(true) });
export const LocalDevicesArgs = z.union([deviceChange, deviceRemoval, z.strictObject({}).transform(() => undefined)]);
export const ConsentAnswerArgs = z.strictObject({ id: uuid, allowed: z.boolean() });
export const HandoutArgs = z.strictObject({ askId: uuid, yes: z.boolean(), always: z.boolean().optional() });

/** Each command's own, for whoever stands in for main. */
export const REMOTE_HOSTS_ARGS: Record<string, z.ZodType> = {
  remote_hosts_feature: FeatureArgs, remote_hosts_list: NoArgs, remote_hosts_connect: HostArgs, remote_hosts_disconnect: HostArgs, remote_hosts_watch: WatchArgs,
  remote_hosts_operate: OperateArgs, remote_hosts_read: z.union([CatalogArgs, ReadArgs]), remote_hosts_open_workspace: WorkspaceArgs,
  remote_hosts_prompts: PromptsArgs, remote_hosts_files: FilesArgs, remote_hosts_history: HistoryArgs, remote_hosts_answer: AnswerArgs, remote_hosts_pending: HostArgs,
  remote_hosts_pair: PairArgs, remote_hosts_pair_answer: PairingAnswerArgs, remote_hosts_pair_cancel: PairingArgs, remote_hosts_pairings: NoArgs,
  remote_hosts_pair_abandon: AbandonArgs, remote_hosts_forget: ForgetArgs, remote_hosts_resync: HostArgs, remote_hosts_uncertain: HostArgs,
  remote_hosts_uncertain_status: UncertainArgs, remote_hosts_uncertain_retry: UncertainArgs, remote_hosts_uncertain_dismiss: UncertainArgs,
  remote_hosts_ssh_identity: IdentityArgs, remote_hosts_ssh_scan: ScanArgs, remote_hosts_pair_recover: RecoverArgs,
  remote_hosts_mac_access: MacArgs, remote_hosts_mac_leave: NoArgs, remote_hosts_remove_machine: RemoveMachineArgs, remote_hosts_github: GithubArgs, remote_hosts_local_devices: LocalDevicesArgs, remote_hosts_consent_answer: ConsentAnswerArgs, remote_hosts_handout: HandoutArgs,
  remote_hosts_page: PageArgs,
};
