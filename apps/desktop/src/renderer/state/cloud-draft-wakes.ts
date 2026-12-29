// An emptied composer drops its saved document. Keep its wake alongside the
// drafts so it survives clearing the field, changing chats and restarting.
const KEY = "zeros:composer-drafts:cloud-wakes:v1";
const HOUR = 60 * 60_000;
let memory = new Map<string, number>();
let stored: string | null = null;

function read(now: number) {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw !== stored) {
      const entries: unknown = JSON.parse(raw ?? "{}");
      if (entries && typeof entries === "object") memory = new Map(Object.entries(entries));
      stored = raw;
    }
  } catch { /* Private windows can disable storage. Keep this window's clock. */ }
  for (const [key, time] of memory) {
    if (!Number.isFinite(time) || time > now || now - time >= HOUR) memory.delete(key);
  }
}

function save() {
  try {
    const raw = memory.size ? JSON.stringify(Object.fromEntries(memory)) : null;
    if (raw) localStorage.setItem(KEY, raw);
    else localStorage.removeItem(KEY);
    stored = raw;
  } catch { /* A wake must never interrupt the edit. */ }
}

export function claimDraftWake(folder: string, chatId: string, now: number): boolean {
  read(now);
  const key = JSON.stringify([folder, chatId]);
  if (memory.has(key)) return false;
  memory.set(key, now);
  save();
  return true;
}

export function sentCloudDraft(folder: string, chatId: string): void {
  read(Date.now());
  if (memory.delete(JSON.stringify([folder, chatId]))) save();
}
