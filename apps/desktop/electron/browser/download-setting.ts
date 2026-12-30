// Settings › Browser › Downloads: where files of pages go and whether they
// may. It belongs to this Mac, and only the person changes it: main opens the
// folder dialog itself, no path comes from the renderer, and the file is
// sealed by the OS, so one that an agent or a script writes is not believed.
// Anything that can't be read counts as "Ask every time" and the Downloads
// folder, and only the person's own choice ever replaces what is saved.

import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { readPrivateFile, writePrivateFile } from "../../src/engine/host/private-file";
import {
  isDownloadPermission,
  type BrowserDownloadSettings,
  type DownloadPermission,
} from "../../shared/browser-downloads";
import type { DeviceKeySealing } from "../remote-hosts/controller-identity";

const FILE = "browser-downloads.json";
const MAX_BYTES = 64 * 1024;
const KEYCHAIN_WAIT_MS = 5_000;
/** Long enough to type the password of a locked keychain. */
const CHANGE_WAIT_MS = 60_000;

interface Choice {
  permission: DownloadPermission;
  /** Null: the Mac's Downloads folder, wherever it is. */
  folder: string | null;
}

const DEFAULT: Choice = { permission: "ask", folder: null };

export interface BrowserDownloadSettingOptions {
  /** The app's private profile folder. */
  root: string;
  home: string;
  sealing: DeviceKeySealing;
  downloadsFolder: () => string;
  /** How long a download waits for a locked keychain. */
  waitMs?: number;
}

export class BrowserDownloadSetting {
  private choice: Choice | null = null;
  /** Null: the keychain doesn't open what is saved. */
  private reading: Promise<Choice | null> | null = null;
  private changes: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(value: { permission: DownloadPermission }) => void>();

  constructor(private readonly options: BrowserDownloadSettingOptions) {}

  /** What counts now. Read on the first use, never at start, so a locked
   * keychain doesn't ask for a password then. */
  async read(): Promise<{ permission: DownloadPermission; folder: string }> {
    const { permission, folder } = (await this.current()) ?? DEFAULT;
    return { permission, folder: folder ?? this.options.downloadsFolder() };
  }

  async shown(): Promise<BrowserDownloadSettings> {
    const { permission, folder } = (await this.current()) ?? DEFAULT;
    return { permission, folder: folder === null ? "Downloads folder" : this.short(folder) };
  }

  setPermission(permission: DownloadPermission): Promise<void> {
    return this.change((choice) => {
      if (!isDownloadPermission(permission)) throw new Error("Unknown choice for downloads.");
      return { ...(choice ?? DEFAULT), permission };
    });
  }

  setFolder(folder: string): Promise<void> {
    return this.change((choice) => {
      if (!isAbsolute(folder)) throw new Error("The folder for downloads must be a full path.");
      // Saved with a guess, "Never allow" would be lost.
      if (!choice) throw new Error("The keychain doesn't open the other choice.");
      const chosen = resolve(folder);
      return { ...choice, folder: chosen === resolve(this.options.downloadsFolder()) ? null : chosen };
    });
  }

  onChange(listener: (value: { permission: DownloadPermission }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async current(waitMs = this.options.waitMs ?? KEYCHAIN_WAIT_MS): Promise<Choice | null> {
    if (this.choice) return this.choice;
    // One question to the keychain at a time: a download that stopped waiting
    // for it leaves it open, and the next one waits for the same answer.
    this.reading ??= this.load()
      .then((loaded) => (this.choice ??= loaded))
      .catch(() => null)
      .finally(() => {
        this.reading = null;
      });
    return within(this.reading, waitMs, null);
  }

  /** Throws when the file can't be opened now but may be later. */
  private async load(): Promise<Choice> {
    let text: string | null;
    try {
      text = readPrivateFile(this.options.root, FILE, MAX_BYTES);
    } catch {
      return DEFAULT;
    }
    if (text === null) return DEFAULT;
    const sealed = parseRecord(text);
    if (!sealed) return DEFAULT;
    const { sealing } = this.options;
    if (!(await sealing.available())) throw new Error("The keychain isn't available.");
    return parseChoice((await sealing.unseal(sealed)).plainText);
  }

  private change(next: (choice: Choice | null) => Choice): Promise<void> {
    const change = this.changes.then(async () => {
      // A choice that is only locked is worth a longer wait.
      const before = await this.current(CHANGE_WAIT_MS);
      const choice = next(before);
      const { sealing, root } = this.options;
      const sealed = await within(
        sealing.available().then((available) =>
          available ? sealing.seal(JSON.stringify({ version: 1, ...choice })) : null,
        ),
        CHANGE_WAIT_MS,
        null,
      );
      if (!sealed) throw new Error("The keychain isn't available.");
      writePrivateFile(root, FILE, JSON.stringify({ version: 1, sealed: sealed.toString("base64") }), { exclusive: false });
      this.choice = choice;
      if (choice.permission !== before?.permission) {
        for (const listener of this.listeners) listener({ permission: choice.permission });
      }
    });
    this.changes = change.catch(() => undefined);
    return change;
  }

  private short(folder: string): string {
    const inHome = relative(this.options.home, folder);
    if (inHome === "") return "~";
    if (inHome === ".." || inHome.startsWith(`..${sep}`) || isAbsolute(inHome)) return folder;
    return join("~", inHome);
  }
}

function parseRecord(text: string): Buffer | null {
  try {
    const record = JSON.parse(text) as { version?: unknown; sealed?: unknown };
    return record?.version === 1 && typeof record.sealed === "string" && record.sealed
      ? Buffer.from(record.sealed, "base64")
      : null;
  } catch {
    return null;
  }
}

function parseChoice(text: string): Choice {
  try {
    const value = JSON.parse(text) as { version?: unknown; permission?: unknown; folder?: unknown };
    if (
      value?.version === 1 &&
      isDownloadPermission(value.permission) &&
      (value.folder === null || (typeof value.folder === "string" && isAbsolute(value.folder)))
    ) {
      return { permission: value.permission, folder: value.folder };
    }
  } catch {
    // Falls through to the careful choice.
  }
  return DEFAULT;
}

function within<T>(promise: Promise<T>, ms: number, otherwise: T): Promise<T> {
  return new Promise((done, fail) => {
    const timer = setTimeout(() => done(otherwise), ms);
    timer.unref?.();
    promise.then(done, fail).finally(() => clearTimeout(timer));
  });
}
