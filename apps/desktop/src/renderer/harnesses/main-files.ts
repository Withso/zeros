import { ATTACHMENT_CHUNK_BYTES } from "@zeros/protocol/attachment-policy";
import type { RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import type { AttachmentPiece, AttachmentProgress, DeviceFileAction, FileSource, MessageFile } from "../../../shared/remote-attachment-contract";
import type { FileMoved, FileStanding } from "../platform/bridge/remote-attachments";

type Answer = { ok: boolean; reason?: string; error?: { code: string; message: string }; result?: unknown };
interface Kept { place: RemoteWorkspaceTarget; file: MessageFile; source?: FileSource; parts: string[]; whole: boolean }

/**
 * Main's part with the files of a message box, for pages and tests that have no main process: it keeps what a window hands
 * over, brings it to its computer while that one is connected, and says how far it is.
 */
export function mainFiles({ connected, operate, tell }: {
  connected(): boolean;
  /** What that computer answers. */
  operate(place: RemoteWorkspaceTarget, operation: "chats.attach" | "chats.detach", params: AttachmentPiece | { attachmentId: string }): Promise<Answer>;
  tell(moved: { kind: "file" } & FileMoved): void;
}) {
  const kept = new Map<string, Kept>(), there = new Set<string>(), going = new Map<string, Promise<Answer>>();
  const refuse = (reason: string): Answer => ({ ok: false, reason });
  const bytesOf = ({ parts }: Kept) => parts.map(atob).join("");

  async function upload(one: Kept): Promise<Answer> {
    const { place, file } = one, { attachmentId, size } = file;
    const show = (standing: FileStanding) => tell({ kind: "file", ...place, attachmentId, ...standing });
    for (let at: number | undefined; ;) {
      if (kept.get(attachmentId) !== one) return refuse("superseded");
      if (!connected()) return show({}), refuse("not-connected");
      show({ percent: size ? Math.min(99, Math.floor((at ?? 0) / size * 100)) : 0 });
      const answer = await operate(place, "chats.attach", { ...file, digest: "d".repeat(64), offset: at ?? 0, encoding: "base64", base64: at === undefined ? "" : one.parts[at / ATTACHMENT_CHUNK_BYTES] ?? "" });
      const progress = answer.result as AttachmentProgress | undefined;
      if (!answer.ok || !progress) {
        const problem = answer.error?.code ?? answer.reason ?? "file-not-sent";
        if (kept.get(attachmentId) === one) show({ problem });
        return refuse(problem);
      }
      if (progress.state === "attached") return there.add(attachmentId), show({}), { ok: true };
      at = progress.state === "receiving" ? progress.received : 0;
    }
  }
  function send(attachmentId: string): Promise<Answer> {
    const one = kept.get(attachmentId);
    if (!one?.whole || there.has(attachmentId)) return Promise.resolve({ ok: true });
    const flight = going.get(attachmentId) ?? upload(one).finally(() => going.delete(attachmentId));
    going.set(attachmentId, flight);
    return flight;
  }

  async function files(place: RemoteWorkspaceTarget, action: DeviceFileAction): Promise<Answer> {
    if (action.do === "bring") {
      const answers = connected() ? await Promise.all(action.files.map(file => send(file.attachmentId))) : [refuse("not-connected")];
      return answers.find(answer => !answer.ok) ?? { ok: true, result: {} };
    }
    const attachmentId = action.do === "begin" ? action.file.attachmentId : action.attachmentId, one = kept.get(attachmentId), here = !!one?.whole;
    if (action.do === "begin" && !here) kept.set(attachmentId, { place, file: action.file, source: action.source, parts: [], whole: false });
    else if (action.do === "write") one!.parts.push(action.base64);
    else if (action.do === "finish") one!.whole = true;
    else if (action.do === "read") return { ok: true, result: { base64: here ? btoa(bytesOf(one).slice(action.offset, action.offset + action.maxBytes)) : null, size: one?.file.size ?? 0 } };
    else if (action.do === "remove") {
      kept.delete(attachmentId);
      there.delete(attachmentId);
      if (connected()) void operate(place, "chats.detach", { attachmentId });
      return { ok: true, result: {} };
    }
    if (action.do !== "write") void send(attachmentId);
    return { ok: true, result: action.do === "begin" || action.do === "have" ? { here, ...(here && one.source && { source: one.source }) } : {} };
  }

  return {
    files, bytes: (attachmentId: string) => { const one = kept.get(attachmentId); return one?.whole ? bytesOf(one) : undefined; },
    /** The app was quit: what a window had only half handed over is gone. */
    restart: () => { for (const [attachmentId, one] of kept) if (!one.whole) kept.delete(attachmentId); },
    /** Its computer is there again. */
    back: () => { for (const attachmentId of kept.keys()) void send(attachmentId); },
  };
}
