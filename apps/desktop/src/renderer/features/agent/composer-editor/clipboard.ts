import type { JSONContent } from "@tiptap/core";
import { Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { parse as parseHtml, type DefaultTreeAdapterTypes } from "parse5";
import {
  contextAttachmentPath,
  safeAttachmentFilename,
  validateAttachmentFile,
  ATTACHMENT_CLIPBOARD_MIME,
} from "@zeros/protocol/attachment-policy";
import type { ComposerAttachment } from "../composer-attachments";
import { parseComputerLink } from "@zeros/protocol/computer-link";
import { isRetiredLocalLink, parseLocalLink } from "@zeros/protocol/local-orchestration";
import { linkNeedsSpaceBefore, textNeedsSpaceAfterLink } from "./local-link-node";
import { attachmentOwner, sameAttachmentOwner } from "../attachment-owner";
import { rememberAttachmentClipboardSources } from "../attachment-source-retention";
import { attachmentNodeIds } from "./attachment-group";
import {
  prepareAttachmentSource,
  supplyLegacyAttachmentBytes,
} from "../attachment-sources";
import { cloudAttachmentSourceKey } from "../cloud-attachment-copy";

const MIME = ATTACHMENT_CLIPBOARD_MIME;
const HTML_ATTRIBUTE = "data-zeros-composer";
type Owner = NonNullable<ComposerAttachment["owner"]>;
interface ClipboardSlice {
  content: JSONContent[];
  openStart: number;
  openEnd: number;
}
interface ClipboardPayload {
  version: 1;
  owner: Owner;
  slice: ClipboardSlice;
  attachments: ComposerAttachment[];
  text: string;
}
/** A chip pasted into another cloud workspace lands as its source path text;
 * the composer swaps that text for fresh uploads once the bytes are read. */
export interface CloudAttachmentTransfer {
  text: string;
  attachments: ComposerAttachment[];
  groupName?: string;
}
export interface PlacedCloudAttachmentTransfer extends CloudAttachmentTransfer {
  from: number;
  to: number;
}

export function unavailableAttachment(
  attrs: Record<string, unknown>,
): ComposerAttachment {
  return {
    id: String(attrs.attachmentId ?? ""),
    name: String(attrs.name ?? "Attachment"),
    mimeType: String(attrs.mimeType ?? "application/octet-stream"),
    kind: "file",
    size: 0,
    data: "",
    delivery: "reference",
    validation: { ok: true },
    unavailable: true,
  };
}

function referenceMetadata(
  a: ComposerAttachment,
  owner: Owner,
): ComposerAttachment {
  return {
    id: a.id,
    contextAttachmentId: a.contextAttachmentId ?? a.id,
    name: a.name,
    mimeType: a.mimeType,
    kind: a.kind,
    size: a.size,
    data: "",
    delivery: "reference",
    validation: validateAttachmentFile(a),
    diskPath: a.diskPath,
    absolutePath: a.absolutePath,
    owner: a.owner ?? owner,
    sourceRecoveryId: a.sourceRecoveryId,
    sourcePortable: a.sourcePortable,
    sourceKey: a.sourceKey,
    preview: a.preview,
    unavailable: a.unavailable,
  };
}

const onComputer = (owner: Owner) => owner.runtime === "remote";

function sourcePath(a: ComposerAttachment, owner: Owner): string {
  const source = a.owner ?? owner;
  // Nothing here or in Cloud can open a path on another computer.
  if (onComputer(source)) return a.name;
  const relative =
    a.diskPath ??
    contextAttachmentPath(
      a.contextAttachmentId ?? a.id,
      safeAttachmentFilename(a.name),
    );
  const absolute =
    a.absolutePath ?? `${source.cwd.replace(/\/$/, "")}/${relative}`;
  return source.runtime.startsWith("local")
    ? absolute
    : `[${source.runtime}] ${absolute}`;
}

export function clipboardPayload(
  slice: ClipboardSlice,
  getAttachment: (id: string) => ComposerAttachment | undefined,
  owner: Owner,
): ClipboardPayload {
  const attachments = new Map<string, ComposerAttachment>();
  const textOf = (node: JSONContent): string => {
    if (node.type === "attachment") {
      return attachmentNodeIds(node.attrs ?? {}).map(id => {
        const a = getAttachment(id) ?? unavailableAttachment({ ...node.attrs, attachmentId: id });
        if (a.delivery !== "reference" && a.validation.ok) {
          supplyLegacyAttachmentBytes(a);
          if (a.sourceFile && !a.sourceRecoveryId) void prepareAttachmentSource(a).catch(() => {});
        }
        attachments.set(a.id, referenceMetadata(a, owner));
        return sourcePath(a, owner);
      }).join("\n");
    }
    if (node.type === "mention")
      return node.attrs?.token || node.attrs?.label || "";
    if (node.type === "skill") return `/${node.attrs?.name ?? ""}`;
    if (node.type === "localLink") return String(node.attrs?.href ?? "");
    if (node.type === "hardBreak") return "\n";
    return node.text ?? (node.content ? joinInline(node.content) : "");
  };
  // As on the wire: text never runs into a link atom's URL.
  const joinInline = (children: JSONContent[]): string => {
    let out = "";
    let afterLink = false;
    for (const child of children) {
      const part = textOf(child);
      if (child.type === "localLink") {
        if (linkNeedsSpaceBefore(out)) out += " ";
        out += part;
        afterLink = true;
        continue;
      }
      out += afterLink && textNeedsSpaceAfterLink(part) ? " " + part : part;
      afterLink = false;
    }
    return out;
  };
  const text = slice.content.map(textOf).join("\n");
  return {
    version: 1,
    owner,
    slice,
    attachments: [...attachments.values()],
    text,
  };
}

function validOwner(value: unknown): value is Owner {
  const owner = value as Owner | null;
  return (
    !!owner &&
    typeof owner.runtime === "string" &&
    typeof owner.cwd === "string" &&
    owner.cwd.length > 0
  );
}

/** Clipboard metadata is untrusted. Reconstruct only whitelisted reference
 * fields; the engine resolves ids inside the authorized destination root. */
export function prepareClipboardPaste(
  input: unknown,
  owner: Owner,
): {
  slice: ClipboardSlice;
  attachments: ComposerAttachment[];
  transfers: CloudAttachmentTransfer[];
} | null {
  const payload = input as ClipboardPayload | null;
  if (
    !payload ||
    payload.version !== 1 ||
    !validOwner(payload.owner) ||
    !Array.isArray(payload.attachments) ||
    payload.attachments.length > 1000 ||
    !Array.isArray(payload.slice?.content)
  )
    return null;
  const refs = new Map<string, ComposerAttachment>();
  for (const a of payload.attachments) {
    if (
      !a ||
      typeof a.id !== "string" ||
      typeof a.name !== "string" ||
      typeof a.mimeType !== "string" ||
      !["file", "text", "image"].includes(a.kind) ||
      !Number.isSafeInteger(a.size) ||
      a.size < 0 ||
      (a.owner && !validOwner(a.owner))
    )
      return null;
    for (const field of [
      a.contextAttachmentId,
      a.diskPath,
      a.absolutePath,
      a.sourceRecoveryId,
      a.sourceKey,
    ])
      if (field !== undefined && typeof field !== "string") return null;
    if (a.preview) {
      const preview = a.preview;
      if (
        (preview.agentId !== null && typeof preview.agentId !== "string") ||
        (preview.agentName !== null && typeof preview.agentName !== "string") ||
        !Number.isSafeInteger(preview.userMessageCount) ||
        preview.userMessageCount < 0 ||
        !Number.isFinite(preview.lastMessageAt)
      )
        return null;
    }
    refs.set(a.id, referenceMetadata(a, payload.owner));
  }
  const attachments: ComposerAttachment[] = [];
  const transfers: CloudAttachmentTransfer[] = [];
  let count = 0;
  const visit = (node: JSONContent, depth = 0): JSONContent => {
    if (!node || depth > 32 || ++count > 50_000)
      throw new Error("Invalid clipboard document");
    if (node.type === "localLink") {
      const href = node.attrs?.href;
      // A copied link of a retired channel stays readable but inert.
      if (typeof href === "string" && isRetiredLocalLink(href)) return { type: "text", text: href.trim() };
      if (typeof href !== "string" || !(parseLocalLink(href) || parseComputerLink(href))) throw new Error("Invalid Local link");
      return owner.runtime.startsWith("local")
        ? { type: "localLink", attrs: { href } }
        : { type: "text", text: href };
    }
    if (node.type === "skill" && !sameAttachmentOwner(payload.owner, owner))
      return { type: "text", text: `/${node.attrs?.name ?? ""}` };
    if (node.type === "attachment") {
      const members = attachmentNodeIds(node.attrs ?? {}).map(id =>
        refs.get(id) ?? unavailableAttachment({ ...node.attrs, attachmentId: id }));
      if (!members.length) throw new Error("Missing attachment");
      if (members.some(a => !sameAttachmentOwner(a.owner ?? payload.owner, owner))) {
        const text = members.map(a => onComputer(owner) ? a.name : sourcePath(a, payload.owner)).join("\n");
        const sources = members.map(a => ({ ...a, owner: a.owner ?? payload.owner }));
        if (cloudAttachmentSourceKey(owner) && sources.every(a => !a.unavailable && cloudAttachmentSourceKey(a.owner)))
          transfers.push({
            text,
            attachments: sources,
            ...(sources.length > 1 && typeof node.attrs?.name === "string" ? { groupName: node.attrs.name.slice(0, 512) } : {}),
          });
        return { type: "text", text };
      }
      const copies = members.map(a => ({ ...a, id: `att-paste-${crypto.randomUUID()}`, owner }));
      attachments.push(...copies);
      const pasted = copies[0];
      return {
        type: "attachment",
        attrs: {
          attachmentId: pasted.id,
          name: copies.length > 1 && typeof node.attrs?.name === "string" ? node.attrs.name.slice(0, 512) : pasted.name,
          mimeType: pasted.mimeType,
          kind: pasted.kind,
          sourceKey: pasted.sourceKey ?? "",
          label: copies.length === 1 && typeof node.attrs?.label === "string" ? node.attrs.label.slice(0, 512) : "",
          ...(copies.length > 1 ? { attachmentIds: copies.map(a => a.id), groupId: `group-${crypto.randomUUID()}` } : {}),
        },
      };
    }
    if (node.type === "mention" && !sameAttachmentOwner(payload.owner, owner)) {
      const path = String(node.attrs?.path ?? "");
      return {
        type: "text",
        text: path && !onComputer(owner) && !onComputer(payload.owner)
          ? `${payload.owner.runtime.startsWith("local") ? "" : `[${payload.owner.runtime}] `}${path.startsWith("/") ? path : `${payload.owner.cwd}/${path}`}`
          : String(node.attrs?.token || node.attrs?.label || "@selection"),
      };
    }
    return {
      ...node,
      ...(node.content
        ? { content: node.content.map((child) => visit(child, depth + 1)) }
        : {}),
    };
  };
  try {
    const slice = {
      ...payload.slice,
      openStart: payload.slice.openStart ?? 0,
      openEnd: payload.slice.openEnd ?? 0,
      content: payload.slice.content.map((node) => visit(node)),
    };
    if (
      !Number.isInteger(slice.openStart) ||
      !Number.isInteger(slice.openEnd) ||
      slice.openStart < 0 ||
      slice.openStart > 32 ||
      slice.openEnd < 0 ||
      slice.openEnd > 32
    )
      return null;
    return { slice, attachments, transfers };
  } catch {
    return null;
  }
}

export function copyComposerSelection(
  view: EditorView,
  event: ClipboardEvent,
  cwd: string | null,
  getAttachment: (id: string) => ComposerAttachment | undefined,
): boolean {
  if (!event.clipboardData || view.state.selection.empty || !cwd) return false;
  const { dom, slice } = view.serializeForClipboard(
    view.state.selection.content(),
  );
  const payload = clipboardPayload(
    slice.toJSON(),
    getAttachment,
    attachmentOwner(cwd),
  );
  const encoded = JSON.stringify(payload);
  dom.setAttribute(HTML_ATTRIBUTE, encoded);
  event.clipboardData.setData(MIME, encoded);
  event.clipboardData.setData("text/html", dom.outerHTML);
  event.clipboardData.setData("text/plain", payload.text);
  rememberAttachmentClipboardSources(payload);
  event.preventDefault();
  if (event.type === "cut" && view.editable)
    view.dispatch(
      view.state.tr
        .deleteSelection()
        .scrollIntoView()
        .setMeta("uiEvent", "cut"),
    );
  return true;
}

export function readComposerClipboardHtml(html: string): string {
  if (html.length > 2_000_000 || !html.includes(HTML_ATTRIBUTE)) return "";
  // Read only the serialized attribute from a data-only HTML tree. Clipboard
  // markup must never enter a browser DOM or load its embedded resources.
  const pending: DefaultTreeAdapterTypes.ChildNode[] = [];
  const appendChildren = (children: DefaultTreeAdapterTypes.ChildNode[]) => {
    for (let index = children.length - 1; index >= 0; index -= 1) {
      pending.push(children[index]);
    }
  };
  appendChildren(parseHtml(html, { scriptingEnabled: false }).childNodes);
  while (pending.length) {
    const node = pending.pop()!;
    if (!("attrs" in node)) continue;
    const attribute = node.attrs.find((attr) => attr.name === HTML_ATTRIBUTE);
    if (attribute) return attribute.value;
    appendChildren(node.childNodes);
  }
  return "";
}

/** Locate each transfer's path text, in paste order, at or after `from`. */
export function placeCloudAttachmentTransfers(
  doc: ProseMirrorNode,
  from: number,
  transfers: readonly CloudAttachmentTransfer[],
): PlacedCloudAttachmentTransfer[] {
  const placed: PlacedCloudAttachmentTransfer[] = [];
  let next = 0;
  let after = from;
  doc.nodesBetween(from, doc.content.size, (node, pos) => {
    if (next >= transfers.length) return false;
    if (!node.isText || !node.text) return true;
    let index = Math.max(0, after - pos);
    while (next < transfers.length) {
      const transfer = transfers[next];
      const found = node.text.indexOf(transfer.text, index);
      if (found < 0) break;
      placed.push({ ...transfer, from: pos + found, to: pos + found + transfer.text.length });
      index = found + transfer.text.length;
      after = pos + index;
      next++;
    }
    return false;
  });
  return placed;
}

export function pasteComposerClipboard(
  view: EditorView,
  event: ClipboardEvent,
  cwd: string | null,
  attachments: Map<string, ComposerAttachment>,
  onCloudTransfers?: (placed: PlacedCloudAttachmentTransfer[]) => void,
): boolean {
  if (!event.clipboardData || !cwd) return false;
  let encoded = event.clipboardData.getData(MIME);
  if (!encoded) {
    encoded = readComposerClipboardHtml(
      event.clipboardData.getData("text/html"),
    );
  }
  if (!encoded || encoded.length > 2_000_000) return false;
  try {
    const pasted = prepareClipboardPaste(
      JSON.parse(encoded),
      attachmentOwner(cwd),
    );
    if (!pasted) return false;
    const slice = Slice.fromJSON(view.state.schema, pasted.slice);
    const pasteFrom = view.state.selection.from;
    const transaction = view.state.tr
      .replaceSelection(slice)
      .scrollIntoView()
      .setMeta("paste", true)
      .setMeta("uiEvent", "paste");
    // Side metadata must exist before onUpdate schedules saves and staging.
    for (const a of pasted.attachments) attachments.set(a.id, a);
    view.dispatch(transaction);
    event.preventDefault();
    if (pasted.transfers.length && onCloudTransfers) {
      const placed = placeCloudAttachmentTransfers(
        view.state.doc,
        transaction.mapping.map(pasteFrom, -1),
        pasted.transfers,
      );
      if (placed.length) onCloudTransfers(placed);
    }
    return true;
  } catch {
    return false;
  }
}
