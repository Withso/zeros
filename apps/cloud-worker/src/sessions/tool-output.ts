import type { SessionNotification } from "@zeros/protocol/agent-events";
import type { CloudV2MessageRow } from "@zeros/protocol/cloud-v2-relay";

/** Conductor's notification target, 80% of its 1 MiB request limit. One tool row or live tool update leaving the VM stays
 * under it, which also keeps a row inside the control plane's 1,000,000-character payload limit. */
export const TOOL_OUTPUT_TARGET_BYTES = Math.floor(1024 * 1024 * 0.8);

const MIN_FIELD_CHARS = 1024;
const MAX_DEPTH = 32;
const MAX_NODES = 10_000;

type Container = Record<string, unknown> | unknown[];
interface Field { parent: Container; key: string | number; label: string; value: unknown; media?: true }

export function toolOutputMarker(label: string, originalBytes: number): string {
  return `[Zeros truncated ${label}; original was ${originalBytes} bytes.]`;
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const set = (field: Field, value: unknown) => { (field.parent as Record<string | number, unknown>)[field.key] = value; };

/** Tool output only: `content` blocks and `rawOutput`. Inputs, prompts and assistant text are never collected. */
function collect(tool: Record<string, unknown>): Field[] {
  const fields: Field[] = [];
  const add = (parent: Container, key: string | number, label: string) => {
    const value = (parent as Record<string | number, unknown>)[key];
    if (typeof value === "string" && value.length >= MIN_FIELD_CHARS) fields.push({ parent, key, label, value });
  };
  if (Array.isArray(tool.content)) tool.content.forEach((item, index) => {
    if (!object(item)) return;
    if (item.type === "diff") { add(item, "oldText", `content.${index}.oldText`); add(item, "newText", `content.${index}.newText`); return; }
    const block = item.content;
    if (item.type !== "content" || !object(block)) return;
    if ((block.type === "image" || block.type === "audio") && typeof block.data === "string" && block.data.length >= MIN_FIELD_CHARS)
      fields.push({ parent: tool.content as unknown[], key: index, label: `content.${index}.${block.type}`, value: item, media: true });
    else if (block.type === "text") add(block, "text", `content.${index}.text`);
    else if (block.type === "resource" && object(block.resource)) add(block.resource, "text", `content.${index}.resource.text`);
  });
  let nodes = 0;
  const visit = (parent: Container, key: string | number, label: string, depth: number) => {
    const value = (parent as Record<string | number, unknown>)[key];
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) return;
    if (typeof value === "string") { add(parent, key, label); return; }
    if (Array.isArray(value)) value.forEach((_, index) => visit(value, index, `${label}.${index}`, depth + 1));
    else if (object(value)) for (const name of Object.keys(value)) visit(value, name, `${label}.${name}`, depth + 1);
  };
  visit(tool, "rawOutput", "rawOutput", 0);
  return fields;
}

const highSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const lowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** The longest head and tail around the marker whose encoding fits `available`; cuts never split a surrogate pair, so the
 * result stays valid UTF-8. */
function fitString(value: string, label: string, available: number, cost: (value: unknown) => number): string {
  const marker = `\n\n${toolOutputMarker(label, Buffer.byteLength(value))}\n\n`;
  const around = (kept: number) => {
    let head = Math.ceil(kept / 2), tail = value.length - Math.floor(kept / 2);
    if (head > 0 && highSurrogate(value.charCodeAt(head - 1))) head--;
    if (tail < value.length && lowSurrogate(value.charCodeAt(tail))) tail++;
    return `${value.slice(0, head)}${marker}${value.slice(tail)}`;
  };
  let best = marker, low = 1, high = Math.min(value.length - 1, available - cost(marker));
  while (low <= high) {
    const mid = Math.floor((low + high) / 2), candidate = around(mid);
    if (cost(candidate) <= available) { best = candidate; low = mid + 1; } else high = mid - 1;
  }
  return best;
}

/** Cuts output fields of a copy of `tool` until `bytes()` of the whole fits the target. The fields share what the rest of
 * the tool leaves: smaller ones stay whole, larger ones get equal parts. */
function bound(tool: Record<string, unknown>, bytes: () => number, cost: (value: unknown) => number, target: number): boolean {
  const current = bytes();
  const original = { rawOutput: Buffer.byteLength(JSON.stringify(tool.rawOutput ?? null)), content: Buffer.byteLength(JSON.stringify(tool.content ?? null)) };
  const fields = collect(tool).map(field => ({ field, size: cost(field.value) })).sort((a, b) => a.size - b.size);
  let budget = target - (current - fields.reduce((sum, { size }) => sum + size, 0)), changed = false;
  fields.forEach(({ field, size }, index) => {
    const share = Math.floor(budget / (fields.length - index));
    if (size <= share) { budget -= size; return; }
    const next = field.media
      ? { type: "content", content: { type: "text", text: toolOutputMarker(field.label, Buffer.byteLength(JSON.stringify(field.value))) } }
      : fitString(field.value as string, field.label, share, cost);
    const nextSize = cost(next);
    if (nextSize >= size) { budget -= size; return; }
    set(field, next); budget -= nextSize; changed = true;
  });
  // Many small values (a huge structured result) leave nothing worth cutting: the whole output becomes the marker. A
  // string was already cut as a field; what remains over the target is tool input, which is never cut.
  for (const key of ["rawOutput", "content"] as const) {
    if (tool[key] == null || typeof tool[key] === "string" || bytes() <= target) continue;
    const marker = toolOutputMarker(key, original[key]);
    tool[key] = key === "content" ? [{ type: "content", content: { type: "text", text: marker } }] : marker;
    changed = true;
  }
  return changed;
}

/** The copy of a stored tool row the control plane receives. The VM's own store, and so the agent, keep the full row. */
export function boundToolRow(row: CloudV2MessageRow, target = TOOL_OUTPUT_TARGET_BYTES): CloudV2MessageRow {
  if (row.kind !== "tool") return row;
  const encode = (payload: string) => Buffer.byteLength(JSON.stringify({ ...row, payload }));
  if (encode(row.payload) <= target) return row;
  let message: unknown;
  try { message = JSON.parse(row.payload); } catch { return row; }
  if (!object(message) || message.kind !== "tool") return row;
  // The payload is a JSON string inside the row's JSON: each value is encoded twice.
  const changed = bound(message, () => encode(JSON.stringify(message)), value => Buffer.byteLength(JSON.stringify(JSON.stringify(value))), target);
  return changed ? { ...row, payload: JSON.stringify(message) } : row;
}

/** The copy of a live tool update relayed to watchers; the store folds the original. */
export function boundToolNotification(notification: SessionNotification, target = TOOL_OUTPUT_TARGET_BYTES): SessionNotification {
  const kind = notification.update.sessionUpdate;
  if (kind !== "tool_call" && kind !== "tool_call_update") return notification;
  if (Buffer.byteLength(JSON.stringify(notification)) <= target) return notification;
  const update = structuredClone(notification.update) as unknown as Record<string, unknown>;
  const copy = { ...notification, update } as unknown as SessionNotification;
  return bound(update, () => Buffer.byteLength(JSON.stringify(copy)), value => Buffer.byteLength(JSON.stringify(value)), target) ? copy : notification;
}
