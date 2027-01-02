// Records what a computer answers a device, as the plain files other programs build against.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import { expect, vi } from "vitest";
import { canonicalRemoteOperationInput, type RemoteDestination, type RemotePrincipal } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { signReply } from "@zeros/protocol/relay/replies";
import { encodeRemoteFrame, RemoteFrameDecoder, type ControllerListener, type ControllerSessionHost } from "../../transport/remote-host";

type Frame = { type?: string; id?: string; [field: string]: unknown };
type Example = { name: string; call: string; right: boolean; sends?: Frame; gets: Frame[] };

/** A picture of one pixel. */
export const LOGO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const WIDTH = 200;
const sha256 = (...parts: (string | Buffer)[]) => parts.reduce((hash, part) => hash.update(part), createHash("sha256")).digest();

/**
 * Stands still until the recording moves it, so that every time in a frame is the same in every run. In the past: a computer
 * compares it with the time that the disk gave a half sent file, and one that seems days old has to be sent again.
 */
export const clock = {
  at: Date.UTC(2026, 0, 5, 9, 0, 0),
  tick(ms = 1_000) { vi.setSystemTime(clock.at += ms); },
};

/** The Relay's place on a computer: it hands over each device that it let in. */
export function standInRelay(signer: () => RemoteDeviceSigner) {
  let host!: ControllerSessionHost;
  const listener: ControllerListener = {
    localOptional: true, listen: async served => { host = served; }, stop: async () => {}, offer: async () => null, recoveryPass: async () => "current",
  };
  return { listener, device: (principal: RemotePrincipal, recorder: Recorder) => new Device(host, principal, signer(), recorder) };
}

export class Recorder {
  readonly examples: Example[] = [];
  /** Counted over the whole file, so that no two frames in it have the same id. */
  sent = 0;
  private readonly about: string;
  constructor(computer: string, recordedBy: string, missing = "") {
    this.about = `What ${computer} answers a device, written down by ${recordedBy} from the real program: only the agents (also which ones are installed) and the Relay are stand-ins. ` +
      "`sends` and `gets` are whole frames, in the order they went through the encrypted channel, so an event can stand before the answer. " +
      "What the computer says by itself has no `sends`. " +
      "`call` is the operation, or what kind of frame it is. `right` is false where the device doesn't get what it asked for. " +
      `Ids that begin with 00000000 were chosen by the recording.${missing} An \`accessRevision\` is a name made up by the recording, a device only compares it. The signature of \`access-ended\` belongs to a connection that doesn't exist.`;
  }

  /** What these steps say is said elsewhere already. */
  async unshown(steps: () => Promise<unknown>) {
    const kept = this.examples.length;
    await steps();
    this.examples.length = kept;
  }

  /**
   * The file as it is kept: what fits stays on one line. An `accessRevision` gets a name in the order they appear: a device only
   * compares it, and a scan for secrets takes the 64 digits beside the word "access" for one.
   */
  async matches(name: string) {
    const revisions: string[] = [];
    const examples = JSON.parse(JSON.stringify(this.examples), (key, value: unknown) => {
      if (key !== "accessRevision") return value;
      if (!revisions.includes(value as string)) revisions.push(value as string);
      return `access-${revisions.indexOf(value as string) + 1}`;
    }) as Example[];
    const print = (value: unknown, indent: string): string => {
      const line = JSON.stringify(value);
      if (typeof value !== "object" || value === null || line.length + indent.length <= WIDTH) return line;
      const inner = `${indent}  `, lines: string[] = [];
      if (Array.isArray(value)) lines.push(...value.map(item => print(item, inner)));
      else for (const [key, item] of Object.entries(value)) {
        const field = `${JSON.stringify(key)}: ${print(item, inner)}`, last = lines.at(-1);
        // Short fields share a line: a frame's type and number stand beside each other.
        if (last && !`${last}${field}`.includes("\n") && inner.length + last.length + field.length + 2 <= WIDTH) lines[lines.length - 1] = `${last}, ${field}`;
        else lines.push(field);
      }
      const [open, close] = Array.isArray(value) ? "[]" : "{}";
      return `${open}\n${inner}${lines.join(`,\n${inner}`)}\n${indent}${close}`;
    };
    await expect(`${print({ about: this.about, examples }, "")}\n`).toMatchFileSnapshot(
      path.resolve(import.meta.dirname, "../../../../../../packages/protocol/src/__tests__/fixtures/computers", `${name}.json`));
  }
}

/** What a frame is: a signed one says so inside. */
const shown = (frame: Frame) => frame.type === "event" ? `event.${(frame.event as { kind: string }).kind}` : frame.type ?? (frame.body as Frame).type;

export const turnOf = (frame: Frame) => (frame.event as { turnId: string }).turnId;

/** One device's line to a computer. Each frame that comes ends in an example, in the order they came, so nothing it says is left out. */
export class Device {
  private readonly came: Frame[] = [];
  private readonly woken = new EventEmitter();
  private readonly send: (frame: unknown) => void;
  readonly close: () => void;

  constructor(host: ControllerSessionHost, readonly principal: RemotePrincipal, signer: RemoteDeviceSigner, private readonly recorder: Recorder) {
    const decoder = new RemoteFrameDecoder(), events = new EventEmitter();
    const write = (data: Buffer) => {
      this.came.push(...decoder.push(data) as Frame[]);
      this.woken.emit("came");
    };
    const socket = Object.assign(events, {
      destroyed: false, writableEnded: false, writableLength: 0, write, writeControl: write,
      destroy() { if (!socket.destroyed) { socket.destroyed = true; events.emit("close"); } },
      end(last?: Buffer) { if (last) write(last); socket.writableEnded = true; socket.destroy(); },
    });
    // A computer signs its last word over the connection it was said on. There is none here, so this stands for one.
    const line = sha256("the line of this example").toString("base64url");
    const take = host.admitted(socket, principal, reason => signReply(signer, line, { type: "access-ended", reason }));
    this.close = () => socket.destroy();
    // As text, like over a real line, so nothing gets through that JSON can't carry.
    this.send = frame => { for (const read of new RemoteFrameDecoder().push(encodeRemoteFrame(frame))) take(read); };
  }

  private async next(): Promise<Frame> {
    if (!this.came.length) await new Promise<void>((resolve, reject) => {
      const late = setTimeout(() => reject(new Error("Nothing came")), 10_000);
      this.woken.once("came", () => { clearTimeout(late); resolve(); });
    });
    return this.came.shift()!;
  }
  private async nextIs(kind: string): Promise<Frame> {
    const frame = await this.next();
    expect(shown(frame), JSON.stringify(frame)).toBe(kind);
    return frame;
  }

  /** Sends one frame and writes down its answer, with what came before it and the frames that come along with it. */
  private async ask(right: boolean, name: string, call: string, body: Omit<Frame, "id">, along: string[] = []): Promise<unknown> {
    clock.tick();
    const { type, ...rest } = body as Frame, sends: Frame = { type, id: `request-${++this.recorder.sent}`, ...rest }, gets: Frame[] = [];
    this.send(sends);
    do gets.push(await this.next()); while (gets.at(-1)!.id !== sends.id);
    const { ok, result } = gets.at(-1)!.result as { ok: boolean; result?: unknown };
    for (const kind of along) gets.push(await this.nextIs(kind));
    this.recorder.examples.push({ name, call, right, sends: JSON.parse(JSON.stringify(sends)) as Frame, gets });
    if (ok !== right) throw new Error(`${name}: ${JSON.stringify(gets)}`);
    return result;
  }

  frame(name: string, body: Omit<Frame, "id">, along?: string[]) { return this.ask(true, name, body.type as string, body, along); }
  refusedFrame(name: string, body: Omit<Frame, "id">) { return this.ask(false, name, body.type as string, body); }

  private reading(operation: string, params: unknown, workspaceId?: string): Omit<Frame, "id"> {
    return { type: "read", request: { principal: this.principal, operation, ...(workspaceId && { destination: this.at(workspaceId) }), params } };
  }
  read(name: string, operation: string, params: unknown, workspaceId?: string, along?: string[]) {
    return this.ask(true, name, operation, this.reading(operation, params, workspaceId), along);
  }
  refusedRead(name: string, operation: string, params: unknown, workspaceId?: string) {
    return this.ask(false, name, operation, this.reading(operation, params, workspaceId));
  }

  private operating(operation: string, operationId: string, params: unknown, workspaceId: string): Omit<Frame, "id"> {
    const unsigned = { operationId, principal: this.principal, destination: this.at(workspaceId), operation };
    return { type: "operate", request: { ...unsigned, payloadDigest: sha256(canonicalRemoteOperationInput(unsigned, params)).toString("hex") }, params };
  }
  operate(name: string, operation: string, operationId: string, params: unknown, workspaceId: string, along?: string[]) {
    return this.ask(true, name, operation, this.operating(operation, operationId, params, workspaceId), along);
  }
  refusedOperate(name: string, operation: string, operationId: string, params: unknown, workspaceId: string) {
    return this.ask(false, name, operation, this.operating(operation, operationId, params, workspaceId));
  }

  private answering(asked: Frame, response: unknown): Omit<Frame, "id"> {
    const { workspaceId, requestId, resolverEpoch, turnId, kind } = asked.event as Record<string, unknown>;
    return { type: "answer", request: { principal: this.principal, answer: { destination: { hostId: this.principal.hostId, workspaceId }, requestId, resolverEpoch, turnId, kind }, response } };
  }
  answer(name: string, asked: Frame, response: unknown) { return this.ask(true, name, "answer", this.answering(asked, response)); }
  refusedAnswer(name: string, asked: Frame, response: unknown) { return this.ask(false, name, "answer", this.answering(asked, response)); }

  /** What the computer says by itself. The last of these frames is the one the example is about. */
  async hears(name: string, ...kinds: string[]): Promise<Frame> {
    const gets: Frame[] = [];
    for (const kind of kinds) gets.push(await this.nextIs(kind));
    this.recorder.examples.push({ name, call: kinds.at(-1)!, right: true, gets });
    return gets.at(-1)!;
  }

  /** For an answer that says yes, without what was asked for. */
  async withoutIt(name: string, operation: string, params: unknown, workspaceId: string) {
    const result = await this.read(name, operation, params, workspaceId);
    this.recorder.examples.at(-1)!.right = false;
    expect(result).toMatchObject({ reset: true });
  }

  /** Nothing came that no example shows. */
  async done() {
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(this.came).toEqual([]);
  }

  private at(workspaceId: string): RemoteDestination { return { kind: "workspace", hostId: this.principal.hostId, workspaceId }; }
}
